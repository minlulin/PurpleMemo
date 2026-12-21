import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { DataDriver } from "../data/driver.ts";
import type { MockDriver } from "../data/mock-driver.ts";
import { createMockDriver } from "../data/mock-driver.ts";
import { at, first, gatedQueryDriver, tick } from "../test-utils.ts";
import {
  createBusinessRepo,
  inWarranty,
  payableDueStatus,
  shopReceivableRows,
  warrantyEndDate,
} from "./business.ts";

/** Args of the first recorded call to `method` (tests always call it once). */
function argsOf(driver: MockDriver, method: keyof DataDriver): unknown[] {
  const call = driver.callsTo(method)[0];
  assert.ok(call, `expected a ${method} call`);
  return call.args;
}

/** The uid a job row carries in the payment tests, so its op can be asserted. */
const JOB_UID = "11111111-1111-4111-8111-111111111111";

test("updateJob refuses a part-cent total (M14)", async () => {
  const driver = createMockDriver();
  await assert.rejects(
    () => createBusinessRepo(driver).updateJob(1, { totalCents: 12.5 }),
    /whole number of cents/,
  );
  assert.deepEqual(driver.callsTo("query"), [], "no read on refusal");
  assert.deepEqual(driver.callsTo("batch"), [], "nothing written on refusal");
});

test("recordJobPayment: partial payment keeps the job open and records income (cash basis)", async () => {
  const driver = createMockDriver({
    results: [
      [
        {
          id: 1,
          uid: JOB_UID,
          title: "Fix roof",
          total_cents: 100_000,
          paid_cents: 0,
          status: "open",
        },
      ],
      [{ paid_cents: 0 }],
      [{ id: 4, name: "Business" }],
    ],
  });
  const business = createBusinessRepo(driver);
  const result = await business.recordJobPayment({
    jobId: 1,
    amountCents: 40_000,
    walletId: 2,
    date: "2026-10-10",
  });
  assert.deepEqual(result, { fullyPaid: false, appliedCents: 40_000 });
  const batch = argsOf(driver, "batch")[0] as {
    sql: string;
    params: unknown[];
  }[];
  const paymentInsert = at(batch, 0, "batch");
  assert.match(paymentInsert.sql, /INSERT INTO job_payments/);
  assert.equal(paymentInsert.params[1], 1);
  assert.equal(paymentInsert.params[2], 40_000);
  assert.equal(paymentInsert.params[3], "2026-10-10");
  const income = at(batch, 1, "batch");
  assert.match(income.sql, /INSERT INTO income_entries/);
  // Minted at creation, so the uid is checked by shape only.
  assert.match(String(income.params[0]), /^[0-9a-f-]{36}$/);
  assert.deepEqual(income.params.slice(1), [
    40_000,
    4,
    2,
    "2026-10-10",
    "Job: Fix roof",
    income.params[6],
  ]);
  // §6.1: the payment's own fields and the booked income each record.
  const ops = batch.filter((statement) =>
    /INSERT INTO sync_outbox/.test(statement.sql),
  );
  assert.equal(ops.length, 2, "one payment create op + one entry create op");
  const paymentPayload = JSON.parse(String(ops[0]?.params[6])) as Record<
    string,
    unknown
  >;
  assert.equal(paymentPayload.job_uid, JOB_UID);
  assert.equal(paymentPayload.amount_cents, 40_000);
  assert.equal(paymentPayload.paid_date, "2026-10-10");
  assert.equal(typeof paymentPayload.created_at, "string");
});

test("recordJobPayment: paid in full -> status paid + Business income entry", async () => {
  const driver = createMockDriver({
    results: [
      [
        {
          id: 1,
          uid: JOB_UID,
          title: "Fix roof",
          total_cents: 100_000,
          paid_cents: 60_000,
          status: "open",
        },
      ],
      [{ paid_cents: 60_000 }],
      [{ id: 4, name: "Business" }],
    ],
  });
  const business = createBusinessRepo(driver);
  const result = await business.recordJobPayment({
    jobId: 1,
    amountCents: 40_000,
    walletId: 2,
    date: "2026-10-10",
  });
  assert.deepEqual(result, { fullyPaid: true, appliedCents: 40_000 });
  const batch = argsOf(driver, "batch")[0] as {
    sql: string;
    params: unknown[];
  }[];
  assert.match(at(batch, 0, "batch").sql, /INSERT INTO job_payments/);
  assert.equal(at(batch, 0, "batch").params[2], 40_000);
  const incomeInsert = at(batch, 1, "batch");
  assert.match(incomeInsert.sql, /INSERT INTO income_entries/);
  assert.match(String(incomeInsert.params[0]), /^[0-9a-f-]{36}$/);
  assert.deepEqual(incomeInsert.params.slice(1), [
    40_000,
    4,
    2,
    "2026-10-10",
    "Job: Fix roof",
    incomeInsert.params[6],
  ]);
});

test("recordJobPayment: overpayment is clamped — outstanding never negative", async () => {
  const driver = createMockDriver({
    results: [
      [
        {
          id: 1,
          title: "Small job",
          total_cents: 10_000,
          paid_cents: 8_000,
          status: "open",
        },
      ],
      [{ paid_cents: 8_000 }],
      [{ id: 4, name: "Business" }],
    ],
  });
  const business = createBusinessRepo(driver);
  const result = await business.recordJobPayment({
    jobId: 1,
    amountCents: 50_000,
    walletId: 1,
    date: "2026-10-10",
  });
  assert.deepEqual(result, { fullyPaid: true, appliedCents: 2_000 });
  const batch = argsOf(driver, "batch")[0] as {
    sql: string;
    params: unknown[];
  }[];
  assert.match(at(batch, 0, "batch").sql, /INSERT INTO job_payments/);
  assert.equal(at(batch, 0, "batch").params[2], 2_000);
  assert.equal(
    at(batch, 1, "batch").params[1],
    2_000,
    "income counts only the cash that arrived",
  );
});

test("recordJobPayment: unknown job throws", async () => {
  const driver = createMockDriver();
  const business = createBusinessRepo(driver);
  await assert.rejects(
    business.recordJobPayment({
      jobId: 999,
      amountCents: 100,
      walletId: 1,
      date: "2026-10-10",
    }),
    /no longer exists/,
  );
});

test("listReceivable computes remaining per open job", async () => {
  const driver = createMockDriver({
    results: [
      [
        // remaining_cents is computed by the repo's SQL, so the mock supplies it.
        {
          id: 1,
          title: "A",
          total_cents: 100_000,
          paid_cents: 30_000,
          status: "open",
          shop_id: 5,
          remaining_cents: 70_000,
        },
        {
          id: 2,
          title: "B",
          total_cents: 50_000,
          paid_cents: 50_000,
          status: "open",
          shop_id: 5,
          remaining_cents: 0,
        },
      ],
    ],
  });
  const business = createBusinessRepo(driver);
  const rows = await business.listReceivable();
  assert.equal(rows.length, 2);
  assert.equal(first(rows, "receivable").remaining_cents, 70_000);
  assert.equal(
    at(rows, 1, "receivable").remaining_cents,
    0,
    "fully-paid open job shows 0, never negative",
  );
});

test("voucherText is plain text: shop, date, unpaid jobs, total", async () => {
  const driver = createMockDriver({
    results: [
      [{ id: 5, name: "Moe Shop" }],
      [
        {
          id: 1,
          title: "Fix roof",
          total_cents: 100_000,
          paid_cents: 30_000,
          status: "open",
          shop_id: 5,
          remaining_cents: 70_000,
        },
        {
          id: 2,
          title: "Paint",
          total_cents: 50_000,
          paid_cents: 0,
          status: "open",
          shop_id: 5,
          remaining_cents: 50_000,
        },
        {
          id: 3,
          title: "Gone",
          total_cents: 10_000,
          paid_cents: 0,
          status: "open",
          shop_id: 9,
          remaining_cents: 10_000,
        },
      ],
    ],
  });
  const business = createBusinessRepo(driver);
  const voucher = await business.voucherText(5);
  const lines = voucher.split("\n");
  assert.equal(lines[0], "PURPLE MEMO — PAYMENT VOUCHER");
  assert.equal(lines[1], "Shop: Moe Shop");
  assert.match(at(lines, 2, "voucher lines"), /^Date: \d{4}-\d{2}-\d{2}$/);
  assert.ok(voucher.includes("1. Fix roof — 700.00"), voucher);
  assert.ok(voucher.includes("2. Paint — 500.00"), voucher);
  assert.ok(!voucher.includes("Gone"), "other shops' jobs are excluded");
  assert.ok(voucher.includes("Total due: 1,200.00"), voucher);
});

test("markPayablePaid creates the expense entry", async () => {
  const driver = createMockDriver({
    results: [[{ id: 3, title: "Wood", amount_cents: 80_000 }]],
  });
  const business = createBusinessRepo(driver);
  await business.markPayablePaid({
    payableId: 3,
    walletId: 1,
    categoryId: 7,
    date: "2026-10-10",
  });
  const batch = argsOf(driver, "batch")[0] as {
    sql: string;
    params: unknown[];
  }[];
  assert.match(at(batch, 0, "batch").sql, /UPDATE payables SET paid = 1/);
  const expenseInsert = at(batch, 1, "batch");
  assert.match(expenseInsert.sql, /INSERT INTO expense_entries/);
  assert.match(String(expenseInsert.params[0]), /^[0-9a-f-]{36}$/);
  assert.deepEqual(expenseInsert.params.slice(1), [
    80_000,
    7,
    1,
    "2026-10-10",
    "Wood",
    expenseInsert.params[6],
  ]);
});

test("markPayablePaid is idempotent: re-paying writes no duplicate expense", async () => {
  const driver = createMockDriver({
    results: [[{ id: 3, title: "Wood", amount_cents: 80_000, paid: 1 }]],
  });
  const business = createBusinessRepo(driver);
  await business.markPayablePaid({
    payableId: 3,
    walletId: 1,
    categoryId: 7,
    date: "2026-10-10",
  });
  assert.equal(driver.callsTo("batch").length, 0);
  assert.equal(driver.callsTo("execute").length, 0);
});

test("recordJobPayment: concurrent double-submit creates only one income entry", async () => {
  const openJob = {
    id: 1,
    title: "Fix roof",
    total_cents: 100_000,
    paid_cents: 0,
    status: "open",
  };
  const paidJob = { ...openJob, paid_cents: 100_000, status: "paid" };
  const driver = createMockDriver({
    // call 1: getJob -> open; businessCategoryId; the two parent-uid reads;
    // call 2: getJob -> paid (so the second submit applies nothing)
    results: [
      [openJob],
      [{ paid_cents: 0 }],
      [{ id: 9 }],
      [],
      [],
      [paidJob],
      [{ paid_cents: 100_000 }],
    ],
  });
  const business = createBusinessRepo(driver);
  const pay = {
    jobId: 1,
    amountCents: 100_000,
    walletId: 2,
    date: "2026-10-10",
  };
  const [r1, r2] = await Promise.all([
    business.recordJobPayment(pay),
    business.recordJobPayment(pay),
  ]);
  assert.deepEqual(r1, { fullyPaid: true, appliedCents: 100_000 });
  assert.deepEqual(r2, { fullyPaid: true, appliedCents: 0 });
  const batches = driver.callsTo("batch");
  assert.equal(batches.length, 1);
  const statements = batches[0]?.args[0] as { sql: string }[];
  const incomeInserts = statements.filter((s) =>
    /INSERT INTO income_entries/.test(s.sql),
  );
  assert.equal(
    incomeInserts.length,
    1,
    "one payment INSERT + one income INSERT",
  );
});

test("shopReceivableRows joins totals onto shops; deleted shop's total survives under a label", () => {
  const shops = [
    {
      id: 1,
      uid: null,
      name: "Alpha",
      phone: "",
      address: "",
      notes: "",
      created_at: "2026-10-10",
    },
    {
      id: 2,
      uid: null,
      name: "Beta",
      phone: "",
      address: "",
      notes: "",
      created_at: "2026-10-10",
    },
  ];
  const rows = shopReceivableRows(shops, [
    { shop_id: 1, remaining_cents: 5_000 },
    { shop_id: 3, remaining_cents: 900 },
  ]);
  assert.equal(rows.length, 3);
  const alpha = rows.find((r) => r.name === "Alpha");
  assert.equal(alpha?.remaining_cents, 5_000);
  const beta = rows.find((r) => r.name === "Beta");
  assert.equal(beta?.remaining_cents, 0, "shop without totals is 0");
  const orphan = rows.find((r) => r.remaining_cents === 900);
  // Synthetic row: no hardcoded English name — the UI renders the key.
  assert.equal(orphan?.name, "", "orphaned total carries no English name");
  assert.equal(orphan?.nameKey, "business.shops.deletedShop");
  assert.equal(alpha?.nameKey, null, "a real shop carries its own name");
  // Deterministic order: with a balance first (largest first), then no-balance alphabetically.
  assert.deepEqual(
    rows.map((r) => r.name),
    ["Alpha", "", "Beta"],
  );
  assert.deepEqual(
    rows.map((r) => r.nameKey),
    [null, "business.shops.deletedShop", null],
  );
});

test("warrantyEndDate: null without warranty, else job_date + warranty_days", () => {
  assert.equal(
    warrantyEndDate({ job_date: "2026-10-10", warranty_days: null }),
    null,
  );
  assert.equal(
    warrantyEndDate({ job_date: "2026-10-10", warranty_days: 0 }),
    null,
  );
  assert.equal(
    warrantyEndDate({ job_date: "2026-10-10", warranty_days: 30 }),
    "2026-11-09",
  );
  assert.equal(
    warrantyEndDate({ job_date: "2026-12-20", warranty_days: 30 }),
    "2027-01-19",
  );
  assert.equal(
    warrantyEndDate({ job_date: "2026-02-28", warranty_days: 1 }),
    "2026-03-01",
  );
});

test("inWarranty: true while today is on or before the warranty end", () => {
  const job = { job_date: "2026-10-10", warranty_days: 30 as number | null };
  assert.equal(inWarranty(job, "2026-11-09"), true, "end day still covered");
  assert.equal(inWarranty(job, "2026-11-10"), false);
  assert.equal(
    inWarranty({ job_date: "2026-10-10", warranty_days: null }, "2026-10-11"),
    false,
  );
});

test("payableDueStatus: overdue past due date, due on the day, none without", () => {
  assert.equal(payableDueStatus(null, "2026-10-11"), "none");
  assert.equal(payableDueStatus("2026-10-10", "2026-10-11"), "overdue");
  assert.equal(payableDueStatus("2026-10-11", "2026-10-11"), "due");
  assert.equal(payableDueStatus("2026-10-12", "2026-10-11"), "upcoming");
});

test("shopReceivableRows: jobs without a shop group under 'No shop', not an orphan", () => {
  const shops = [
    {
      id: 1,
      uid: null,
      name: "Alpha",
      phone: "",
      address: "",
      notes: "",
      created_at: "2026-10-10",
    },
  ];
  const rows = shopReceivableRows(shops, [
    { shop_id: null, remaining_cents: 700 },
    { shop_id: 1, remaining_cents: 100 },
  ]);
  assert.equal(rows.length, 2);
  const loose = rows.find((r) => r.nameKey === "business.shops.noShop");
  assert.equal(loose?.remaining_cents, 700, "shopless jobs get a sane label");
  assert.equal(loose?.name, "", "synthetic row carries no English name");
  assert.equal(
    rows.find((r) => r.nameKey === "business.shops.deletedShop"),
    undefined,
    "null shop_id must never become a deleted-shop row",
  );
});

test("deleteShop: nulls out job/payable references before deleting", async () => {
  const driver = createMockDriver({ results: [] });
  const business = createBusinessRepo(driver);
  await business.deleteShop(7);
  const batch = argsOf(driver, "batch")[0] as {
    sql: string;
    params: unknown[];
  }[];
  assert.equal(batch.length, 3);
  assert.match(at(batch, 0, "batch").sql, /UPDATE jobs SET shop_id = NULL/);
  assert.deepEqual(at(batch, 0, "batch").params, [7]);
  assert.match(at(batch, 1, "batch").sql, /UPDATE payables SET shop_id = NULL/);
  assert.deepEqual(at(batch, 1, "batch").params, [7]);
  assert.match(at(batch, 2, "batch").sql, /DELETE FROM shops/);
  assert.deepEqual(at(batch, 2, "batch").params, [7]);
});

// -- P2-9: the edit/delete escape hatches --------------------------------------------
// Without these, a mistyped amount or a test row is permanent: a job inflates
// Total Receivable and every customer voucher forever, a payable sits on the
// supplier list forever. The money rules below are the reason these are not just
// an UPDATE statement each.

test("updateJob: writes only the provided fields", async () => {
  const driver = createMockDriver();
  const business = createBusinessRepo(driver);
  await business.updateJob(4, { title: "Fix inverter", warrantyDays: 30 });
  const update = at(
    argsOf(driver, "batch")[0] as { sql: string; params: unknown[] }[],
    0,
    "batch",
  );
  assert.match(
    update.sql,
    /UPDATE jobs SET title = \?, warranty_days = \? WHERE id = \?/,
  );
  assert.deepEqual(update.params, ["Fix inverter", 30, 4]);
});

test("updateJob: an explicit null clears a nullable column", async () => {
  const driver = createMockDriver();
  await createBusinessRepo(driver).updateJob(4, { warrantyDays: null });
  const update = at(
    argsOf(driver, "batch")[0] as { sql: string; params: unknown[] }[],
    0,
    "batch",
  );
  assert.match(update.sql, /warranty_days = \?/);
  assert.deepEqual(
    update.params,
    [null, 4],
    "null clears; undefined would leave it",
  );
});

test("updateJob: changing the total re-derives status from what is paid", async () => {
  // `status` is a stored column with no trigger, so an edit that changed
  // total_cents without recomputing it would leave a fully-paid job sitting in
  // the open list, or a paid one still owing money.
  const open = {
    id: 4,
    title: "t",
    shop_id: null,
    total_cents: 100_000,
    paid_cents: 100_000,
    status: "paid",
    job_date: "2026-10-01",
    warranty_days: null,
    note: "",
    created_at: "2026-10-01",
  };
  const raises = createMockDriver({
    results: [[open], [{ paid_cents: 100_000 }]],
  });
  await createBusinessRepo(raises).updateJob(4, { totalCents: 200_000 });
  const raiseUpdate = at(
    argsOf(raises, "batch")[0] as { sql: string; params: unknown[] }[],
    0,
    "batch",
  );
  assert.match(raiseUpdate.sql, /total_cents = \?/);
  assert.doesNotMatch(
    raiseUpdate.sql,
    /status = \?/,
    "the trigger re-derives status from the child sum and new total",
  );
  assert.deepEqual(raiseUpdate.params, [200_000, 4]);

  const lowers = createMockDriver({
    results: [[open], [{ paid_cents: 100_000 }]],
  });
  await createBusinessRepo(lowers).updateJob(4, { totalCents: 100_000 });
  const lowerUpdate = at(
    argsOf(lowers, "batch")[0] as { sql: string; params: unknown[] }[],
    0,
    "batch",
  );
  assert.deepEqual(lowerUpdate.params, [100_000, 4]);
});

test("updateJob: the total may not drop below what is already paid", async () => {
  // The schema only checks total_cents > 0, so a lower total would leave
  // paid_cents > total_cents and remaining_cents — on the Dashboard and every
  // customer voucher — would go negative. Refused, not clamped: a clamp would
  // make the books agree with themselves and lie about the job.
  const paid = {
    id: 4,
    title: "t",
    shop_id: null,
    total_cents: 100_000,
    paid_cents: 60_000,
    status: "open",
    job_date: "2026-10-01",
    warranty_days: null,
    note: "",
    created_at: "2026-10-01",
  };
  const driver = createMockDriver({
    results: [[paid], [{ paid_cents: 60_000 }]],
  });
  await assert.rejects(
    () => createBusinessRepo(driver).updateJob(4, { totalCents: 50_000 }),
    /already been paid/,
  );
  assert.deepEqual(driver.callsTo("execute"), [], "nothing written on refusal");
});

test("updateJob: a non-positive total is refused before any write", async () => {
  const driver = createMockDriver();
  await assert.rejects(
    () => createBusinessRepo(driver).updateJob(4, { totalCents: 0 }),
    /greater than zero/,
  );
  assert.deepEqual(driver.callsTo("execute"), []);
});

test("updateJob: an unknown job is refused rather than silently updating nothing", async () => {
  const driver = createMockDriver({ results: [[]] });
  await assert.rejects(
    () => createBusinessRepo(driver).updateJob(99, { totalCents: 100 }),
    /no longer exists/,
  );
});

test("deleteJob: removes the job and its photo links in one batch", async () => {
  // photo_refs cascades on photo_id but nothing cascades its polymorphic
  // (entity_type, entity_id) pair, so the same helper a note or memory delete
  // uses applies here — the audit named this case when it was written.
  const driver = createMockDriver();
  await createBusinessRepo(driver).deleteJob(4);
  const statements = first(driver.callsTo("batch"), "batch").args[0] as {
    sql: string;
    params: unknown[];
  }[];
  assert.equal(statements.length, 2);
  assert.match(statements[0]?.sql ?? "", /DELETE FROM photo_refs/);
  assert.deepEqual(statements[0]?.params, ["job", 4]);
  assert.match(statements[1]?.sql ?? "", /DELETE FROM jobs WHERE id = \?/);
  assert.deepEqual(statements[1]?.params, [4]);
});

test("deleteJob: leaves the income the job produced alone", async () => {
  // Cash basis: the money was received and is in the Budget as income.
  // Removing the job does not un-receive it, so there is no income_entries
  // delete here — only the row and its links.
  const driver = createMockDriver();
  await createBusinessRepo(driver).deleteJob(4);
  for (const call of driver.calls) {
    assert.doesNotMatch(
      JSON.stringify(call.args),
      /income_entries/,
      "a job delete must never touch the Budget",
    );
  }
});

test("updatePayable: writes only the provided fields", async () => {
  const driver = createMockDriver();
  await createBusinessRepo(driver).updatePayable(9, {
    title: "Rice",
    dueDate: null,
  });
  const [sql, params] = argsOf(driver, "execute") as [string, unknown[]];
  assert.match(
    sql,
    /UPDATE payables SET title = \?, due_date = \? WHERE id = \?/,
  );
  assert.deepEqual(params, ["Rice", null, 9]);
});

test("updatePayable: the amount is frozen once the payable is paid", async () => {
  // markPayablePaid booked the expense at that moment, so a later amount edit
  // would leave the Budget and the payable disagreeing with no way to tell
  // which is right — and the Budget is where the money actually is.
  const driver = createMockDriver({ results: [[{ id: 9, paid: 1 }]] });
  await assert.rejects(
    () => createBusinessRepo(driver).updatePayable(9, { amountCents: 50_000 }),
    /already paid/,
  );
  assert.deepEqual(driver.callsTo("execute"), []);
});

test("updatePayable: the amount may still change while it is unpaid", async () => {
  const driver = createMockDriver({ results: [[{ id: 9, paid: 0 }]] });
  await createBusinessRepo(driver).updatePayable(9, { amountCents: 50_000 });
  const [sql, params] = argsOf(driver, "execute") as [string, unknown[]];
  assert.match(sql, /amount_cents = \?/);
  assert.deepEqual(params, [50_000, 9]);
});

test("updatePayable: the paid-guard reads one column, typed to the projection (J1)", async () => {
  const driver = createMockDriver({ results: [[{ paid: 0 }]] });
  await createBusinessRepo(driver).updatePayable(9, { amountCents: 50_000 });
  const guard = first(driver.callsTo("query"), "paid-guard read");
  assert.equal(guard.args[0], "SELECT paid FROM payables WHERE id = ?");
  assert.deepEqual(guard.args[1], [9]);
  // The row is a ONE-column projection, and the cast must say so (a source
  // pin: `rows[0]?.paid` compiles under either type, so tsc cannot catch a
  // regression to the full-row cast that left seven columns undefined).
  const src = readFileSync(new URL("./business.ts", import.meta.url), "utf8");
  assert.match(
    src,
    /query<Pick<PayableRow, "paid">>/,
    "the guard must read `paid` as a one-column projection, not a full PayableRow",
  );
});

test("updatePayable: a non-positive amount is refused", async () => {
  const driver = createMockDriver();
  await assert.rejects(
    () => createBusinessRepo(driver).updatePayable(9, { amountCents: -1 }),
    /greater than zero/,
  );
  assert.deepEqual(driver.callsTo("execute"), []);
});

test("deletePayable: deletes the row, and no photo links (there are none to clear)", async () => {
  const driver = createMockDriver();
  await createBusinessRepo(driver).deletePayable(9);
  const [sql, params] = argsOf(driver, "execute") as [string, unknown[]];
  assert.equal(sql, "DELETE FROM payables WHERE id = ?");
  assert.deepEqual(params, [9]);
  assert.deepEqual(driver.callsTo("batch"), []);
});

test("deleteJob: queues behind an in-flight recordJobPayment on the job:<id> key (J3)", async () => {
  // Without the shared `job:${id}` lock a delete landing between the
  // payment's `getJob` read and its batch removes the job first — the
  // UPDATE affects 0 rows silently while the INSERT still books a phantom
  // income entry. The gate parks the payment mid-critical-section so the
  // racing delete is observable.
  const openJob = {
    id: 1,
    title: "Fix roof",
    total_cents: 100_000,
    paid_cents: 0,
    status: "open",
  };
  const base = createMockDriver({
    results: [[openJob], [{ paid_cents: 0 }], [{ id: 9 }]],
  });
  const { driver, release } = gatedQueryDriver(base);
  const business = createBusinessRepo(driver);
  const payment = business.recordJobPayment({
    jobId: 1,
    amountCents: 40_000,
    walletId: 2,
    date: "2026-10-10",
  });
  await tick();
  const deletion = business.deleteJob(1);
  await tick();
  assert.equal(
    base.callsTo("batch").length,
    0,
    "deleteJob must queue behind job:1, not race the payment's read-modify-write",
  );
  release();
  await Promise.all([payment, deletion]);
  const batches = base
    .callsTo("batch")
    .map((call) => call.args[0] as { sql: string }[]);
  assert.equal(batches.length, 2, "the payment commits first, then the delete");
  assert.match(
    at(batches, 0, "batch")[0]?.sql ?? "",
    /INSERT INTO job_payments/,
  );
  assert.match(
    at(batches, 1, "batch")[1]?.sql ?? "",
    /DELETE FROM jobs WHERE id = \?/,
  );
});

test("deletePayable: queues behind an in-flight markPayablePaid on the payable:<id> key (J3)", async () => {
  // Same shape as the job case: the mark reads the payable, then batches
  // the UPDATE plus the expense INSERT; an unlocked delete in that window
  // books an expense for a payable that no longer exists.
  const payable = {
    id: 9,
    title: "Cement",
    amount_cents: 7000,
    shop_id: null,
    due_date: null,
    paid: 0,
    note: "",
    created_at: "2026-10-01",
  };
  const base = createMockDriver({ results: [[payable]] });
  const { driver, release } = gatedQueryDriver(base);
  const business = createBusinessRepo(driver);
  const marking = business.markPayablePaid({
    payableId: 9,
    categoryId: 3,
    walletId: 2,
    date: "2026-10-10",
  });
  await tick();
  const deletion = business.deletePayable(9);
  await tick();
  assert.equal(
    base.callsTo("execute").length,
    0,
    "deletePayable must queue behind payable:9, not interleave with the mark",
  );
  release();
  await Promise.all([marking, deletion]);
  assert.deepEqual(
    base.calls
      .map((call) => call.method)
      .filter((method) => method !== "query"),
    ["batch", "execute"],
    "the mark reads, batches its paid+expense write, and only then the delete runs",
  );
  const statements = at(base.callsTo("batch"), 0, "batch").args[0] as {
    sql: string;
  }[];
  assert.match(statements[0]?.sql ?? "", /UPDATE payables SET paid = 1/);
  assert.match(statements[1]?.sql ?? "", /INSERT INTO expense_entries/);
  const [deleteSql] = at(base.callsTo("execute"), 0, "execute").args as [
    string,
  ];
  assert.equal(deleteSql, "DELETE FROM payables WHERE id = ?");
});
