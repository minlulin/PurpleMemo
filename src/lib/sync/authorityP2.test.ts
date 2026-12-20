// Mobile Parity Fix Wave, Session 2 — money and definitions authorities,
// additive payments, split-expense refusal and first-pairing aftermath, driven
// through the REAL engine and repositories on real baseline stores.

import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  UploadOutcomeInput,
  UploadTakeResult,
} from "../../data/driver.ts";
import { createBudgetRepo } from "../budget.ts";
import { createBusinessRepo } from "../business.ts";
import { createHabitsRepo } from "../habits.ts";
import { createHealthRepo } from "../health.ts";
import { createLoansRepo } from "../loans.ts";
import { createNotesRepo } from "../notes.ts";
import { createTasksRepo } from "../tasks.ts";
import { planBootstrap } from "./bootstrap.ts";
import { applyOps, type PeerOp } from "./engine.ts";
import { readLocalRows } from "./mobilePairing.ts";
import { applyStagedUpload, type PairingTransport } from "./pairingPanel.ts";
import type { SyncTable } from "./protocol.ts";
import {
  readOutbox,
  readOutboxWatermark,
  registerPeerStatements,
  retireAdoptedOutboxStatements,
} from "./store.ts";
import { runSync } from "./syncSession.ts";
import { DESKTOP, ferry, SYNC_INPUT as input, PHONE } from "./testFerry.ts";
import { openBaselineStore, type SyncFixture } from "./testSchema.ts";

interface Pair {
  desktop: SyncFixture;
  phone: SyncFixture;
}

async function openPair(): Promise<Pair> {
  const desktop = openBaselineStore();
  const phone = openBaselineStore();
  await desktop.driver.execute(
    "UPDATE sync_state SET device_id = ? WHERE id = 1",
    [DESKTOP],
  );
  await phone.driver.execute(
    "UPDATE sync_state SET device_id = ? WHERE id = 1",
    [PHONE],
  );
  await desktop.driver.batch(
    registerPeerStatements({
      deviceId: PHONE,
      generation: 1,
      pairingId: "pair-1",
    }),
  );
  await phone.driver.batch(
    registerPeerStatements({
      deviceId: DESKTOP,
      generation: 1,
      pairingId: "pair-1",
    }),
  );
  return { desktop, phone };
}

async function deviceOf(store: SyncFixture): Promise<string> {
  const rows = await store.driver.query<{ device_id: string }>(
    "SELECT device_id FROM sync_state WHERE id = 1",
  );
  return rows[0]?.device_id ?? "";
}

async function applyFrom(
  target: SyncFixture,
  source: SyncFixture,
  options: { origin?: "desktop" | "mobile"; ops?: readonly PeerOp[] } = {},
): Promise<void> {
  const ops = options.ops ?? (await readOutbox(source.driver));
  if (ops.length === 0) return;
  const statements = await applyOps(target.driver, {
    peerId: await deviceOf(source),
    origin: options.origin ?? "mobile",
    ops,
  });
  await target.driver.batch(statements);
}

function syntheticOp(
  deviceId: string,
  seq: number,
  table: SyncTable,
  uid: string,
  op: PeerOp["op"],
  fields: Record<string, unknown>,
  counter: number,
): PeerOp {
  return {
    device_id: deviceId,
    seq,
    op_id: `op-${seq}`,
    entity_table: table,
    entity_uid: uid,
    op,
    base_counter: 0,
    counter,
    field_stamps: "{}",
    payload: JSON.stringify(fields),
  };
}

async function one<T extends object>(
  store: SyncFixture,
  sql: string,
  params: unknown[] = [],
): Promise<T | undefined> {
  const rows = await store.driver.query<T>(sql, params);
  return rows[0];
}

async function count(
  store: SyncFixture,
  sql: string,
  params: unknown[] = [],
): Promise<number> {
  const row = await one<{ n: number }>(store, sql, params);
  return row?.n ?? 0;
}

test("mobile money edits and deletes land on the desktop", async () => {
  const { desktop, phone } = await openPair();
  const budgetDesktop = createBudgetRepo(desktop.driver);
  const walletId = await budgetDesktop.createWallet("P2 Cash");
  const otherWalletId = await budgetDesktop.createWallet("P2 Bank");
  const expenseCat = await budgetDesktop.createExpenseCategory("P2 Food");
  const incomeCat = await budgetDesktop.createIncomeCategory("P2 Salary");
  await budgetDesktop.createExpenseEntry({
    amountCents: 1_500,
    categoryId: expenseCat,
    walletId,
    entryDate: "2026-12-01",
    note: "lunch",
  });
  await budgetDesktop.createIncomeEntry({
    amountCents: 50_000,
    categoryId: incomeCat,
    walletId,
    entryDate: "2026-12-01",
    note: "pay",
  });
  const transferId = await budgetDesktop.createTransfer({
    fromWalletId: walletId,
    toWalletId: otherWalletId,
    amountCents: 1,
    transferDate: "2026-12-01",
  });
  assert.equal(transferId > 0, true);
  await applyFrom(phone, desktop, { origin: "desktop" });

  const budgetPhone = createBudgetRepo(phone.driver);
  const [phoneExpense] = await phone.driver.query<{
    id: number;
    category_id: number;
    wallet_id: number;
  }>(
    "SELECT id, category_id, wallet_id FROM expense_entries WHERE uid IS NOT NULL",
  );
  assert.ok(phoneExpense);
  await budgetPhone.updateExpenseEntry(phoneExpense.id, {
    amountCents: 2_000,
    walletId: phoneExpense.wallet_id,
    categoryId: phoneExpense.category_id,
    entryDate: "2026-12-02",
    note: "lunch for two",
  });
  const [phoneIncome] = await phone.driver.query<{
    id: number;
    category_id: number;
    wallet_id: number;
  }>(
    "SELECT id, category_id, wallet_id FROM income_entries WHERE uid IS NOT NULL",
  );
  assert.ok(phoneIncome);
  await budgetPhone.updateIncomeEntry(phoneIncome.id, {
    amountCents: 55_000,
    note: "pay bump",
  });
  // Transfers have no phone editor yet; the opened matrix is exercised with
  // the wire shape a phone edit emits.
  const [transfer] = await phone.driver.query<{ uid: string }>(
    "SELECT uid FROM transfers WHERE uid IS NOT NULL",
  );
  assert.ok(transfer?.uid);
  const phoneId = await deviceOf(phone);
  await applyFrom(desktop, phone, {
    origin: "mobile",
    ops: await readOutbox(phone.driver),
  });
  // The synthetic transfer update/delete in the same batch as the phone's
  // own repository edits: one batch, one transaction.
  const transferUpdate = syntheticOp(
    phoneId,
    900,
    "transfers",
    transfer.uid,
    "update",
    { amount_cents: 7_000, note: "moved" },
    900,
  );
  await desktop.driver.batch(
    await applyOps(desktop.driver, {
      peerId: phoneId,
      origin: "mobile",
      ops: [transferUpdate],
    }),
  );

  const expense = await one<{ amount_cents: number; note: string }>(
    desktop,
    "SELECT amount_cents, note FROM expense_entries ORDER BY id LIMIT 1",
  );
  assert.equal(expense?.amount_cents, 2_000);
  assert.equal(expense?.note, "lunch for two");
  const income = await one<{ amount_cents: number; note: string }>(
    desktop,
    "SELECT amount_cents, note FROM income_entries ORDER BY id LIMIT 1",
  );
  assert.equal(income?.amount_cents, 55_000);
  assert.equal(income?.note, "pay bump");
  const moved = await one<{ amount_cents: number; note: string }>(
    desktop,
    "SELECT amount_cents, note FROM transfers ORDER BY id LIMIT 1",
  );
  assert.equal(moved?.amount_cents, 7_000);
  assert.equal(moved?.note, "moved");

  // Mobile deletes land for both ledger tables and for the transfer.
  await budgetPhone.deleteExpenseEntry(phoneExpense.id);
  await budgetPhone.deleteIncomeEntry(phoneIncome.id);
  const transferDelete = syntheticOp(
    phoneId,
    901,
    "transfers",
    transfer.uid,
    "delete",
    {},
    901,
  );
  const deleteOps = (await readOutbox(phone.driver)).filter(
    (op) => op.entity_table !== "transfers",
  );
  for (const op of deleteOps) {
    await desktop.driver.batch(
      await applyOps(desktop.driver, {
        peerId: phoneId,
        origin: "mobile",
        ops: [op],
      }),
    );
  }
  await desktop.driver.batch(
    await applyOps(desktop.driver, {
      peerId: phoneId,
      origin: "mobile",
      ops: [transferDelete],
    }),
  );
  assert.equal(
    await count(desktop, "SELECT count(*) AS n FROM expense_entries"),
    0,
  );
  assert.equal(
    await count(desktop, "SELECT count(*) AS n FROM income_entries"),
    0,
  );
  assert.equal(await count(desktop, "SELECT count(*) AS n FROM transfers"), 0);
});

test("mobile definition edits and deletes land on the desktop", async () => {
  const { desktop, phone } = await openPair();
  const desktopBudget = createBudgetRepo(desktop.driver);
  const desktopWallet = await desktopBudget.createWallet("P2 Desk Wallet");
  const desktopExpenseCat =
    await desktopBudget.createExpenseCategory("P2 Desk Food");
  const desktopIncomeCat =
    await desktopBudget.createIncomeCategory("P2 Desk Pay");
  const shopId = await createBusinessRepo(desktop.driver).createShop({
    name: "P2 Desk Shop",
    phone: "0900",
  });
  const jobId = await createBusinessRepo(desktop.driver).createJob({
    title: "P2 Desk Job",
    shopId,
    totalCents: 20_000,
    jobDate: "2026-12-01",
  });
  const loanId = await createLoansRepo(desktop.driver).createLoan({
    counterparty: "P2 Desk Friend",
    direction: "lent",
    amountCents: 10_000,
  });
  const habitId = await createHabitsRepo(desktop.driver).createHabit(
    "P2 Desk Habit",
  );
  const medUid = await createHealthRepo(desktop.driver).createMedication({
    name: "P2 Desk Medicine",
    dose: "1 tablet",
    times: ["08:00"],
    startDate: "",
    endDate: "",
    notes: "",
  });
  await applyFrom(phone, desktop, { origin: "desktop" });

  const phoneBudget = createBudgetRepo(phone.driver);
  const phoneBusiness = createBusinessRepo(phone.driver);
  const phoneLoans = createLoansRepo(phone.driver);
  const phoneHabits = createHabitsRepo(phone.driver);
  const phoneHealth = createHealthRepo(phone.driver);

  const [phoneWallet] = await phone.driver.query<{ id: number }>(
    "SELECT id FROM wallets WHERE name = 'P2 Desk Wallet'",
  );
  const [phoneExpenseCat] = await phone.driver.query<{ id: number }>(
    "SELECT id FROM expense_categories WHERE name = 'P2 Desk Food'",
  );
  const [phoneIncomeCat] = await phone.driver.query<{ id: number }>(
    "SELECT id FROM income_categories WHERE name = 'P2 Desk Pay'",
  );
  const [phoneShop] = await phone.driver.query<{ id: number }>(
    "SELECT id FROM shops WHERE name = 'P2 Desk Shop'",
  );
  const [phoneJob] = await phone.driver.query<{ id: number }>(
    "SELECT id FROM jobs WHERE title = 'P2 Desk Job'",
  );
  const [phoneLoan] = await phone.driver.query<{ id: number }>(
    "SELECT id FROM loans WHERE counterparty = 'P2 Desk Friend'",
  );
  const [phoneHabit] = await phone.driver.query<{ id: number }>(
    "SELECT id FROM habits WHERE name = 'P2 Desk Habit'",
  );
  assert.ok(
    phoneWallet &&
      phoneExpenseCat &&
      phoneIncomeCat &&
      phoneShop &&
      phoneJob &&
      phoneLoan &&
      phoneHabit,
  );

  await phoneBudget.renameWallet(phoneWallet.id, "P2 Phone Wallet");
  await phoneBudget.renameExpenseCategory(phoneExpenseCat.id, "P2 Phone Food");
  await phoneBudget.renameIncomeCategory(phoneIncomeCat.id, "P2 Phone Pay");
  await phoneBusiness.updateShop(phoneShop.id, {
    name: "P2 Phone Shop",
    phone: "0999",
    notes: "edited",
  });
  await phoneBusiness.updateJob(phoneJob.id, {
    title: "P2 Phone Job",
    note: "phone note",
  });
  await phoneLoans.updateLoan(phoneLoan.id, {
    counterparty: "P2 Phone Friend",
    note: "phone loan note",
  });
  await phoneLoans.recordRepayment(phoneLoan.id, 2_500);
  await phoneHabits.updateTargetAmount(phoneHabit.id, 8);
  await phoneHealth.updateMedication(medUid, {
    name: "P2 Phone Medicine",
    dose: "2 tablets",
    times: ["09:00"],
    startDate: "",
    endDate: "",
    notes: "updated",
  });
  await applyFrom(desktop, phone, { origin: "mobile" });

  assert.equal(
    (
      await one<{ name: string }>(
        desktop,
        "SELECT name FROM wallets WHERE id = ?",
        [desktopWallet],
      )
    )?.name,
    "P2 Phone Wallet",
  );
  assert.equal(
    (
      await one<{ name: string }>(
        desktop,
        "SELECT name FROM expense_categories WHERE id = ?",
        [desktopExpenseCat],
      )
    )?.name,
    "P2 Phone Food",
  );
  assert.equal(
    (
      await one<{ name: string }>(
        desktop,
        "SELECT name FROM income_categories WHERE id = ?",
        [desktopIncomeCat],
      )
    )?.name,
    "P2 Phone Pay",
  );
  const shop = await one<{ name: string; phone: string; notes: string }>(
    desktop,
    "SELECT name, phone, notes FROM shops WHERE id = ?",
    [shopId],
  );
  assert.equal(shop?.name, "P2 Phone Shop");
  assert.equal(shop?.phone, "0999");
  assert.equal(shop?.notes, "edited");
  const job = await one<{ title: string; note: string; status: string }>(
    desktop,
    "SELECT title, note, status FROM jobs WHERE id = ?",
    [jobId],
  );
  assert.equal(job?.title, "P2 Phone Job");
  assert.equal(job?.note, "phone note");
  assert.equal(job?.status, "open");
  const loan = await one<{
    counterparty: string;
    repaid_cents: number;
    note: string;
  }>(
    desktop,
    "SELECT counterparty, repaid_cents, note FROM loans WHERE id = ?",
    [loanId],
  );
  assert.equal(loan?.counterparty, "P2 Phone Friend");
  assert.equal(loan?.repaid_cents, 2_500);
  assert.equal(loan?.note, "phone loan note");
  assert.equal(
    (
      await one<{ target_amount: number }>(
        desktop,
        "SELECT target_amount FROM habits WHERE id = ?",
        [habitId],
      )
    )?.target_amount,
    8,
  );
  const med = await one<{ name: string; dose: string; notes: string }>(
    desktop,
    "SELECT name, dose, notes FROM medications WHERE uid = ?",
    [medUid],
  );
  assert.equal(med?.name, "P2 Phone Medicine");
  assert.equal(med?.dose, "2 tablets");
  assert.equal(med?.notes, "updated");

  // Deletes land for every definition table opened in this session.
  await phoneBusiness.deleteShop(phoneShop.id);
  await applyFrom(desktop, phone, { origin: "mobile" });
  assert.equal(
    await count(desktop, "SELECT count(*) AS n FROM shops WHERE id = ?", [
      shopId,
    ]),
    0,
    "mobile shop delete lands",
  );
  await phoneBusiness.deleteJob(phoneJob.id);
  await phoneLoans.deleteLoan(phoneLoan.id);
  await phoneHabits.deleteHabit(phoneHabit.id);
  await phoneHealth.removeMedication(medUid);
  await phoneBudget.deleteExpenseCategory(phoneExpenseCat.id);
  await phoneBudget.deleteIncomeCategory(phoneIncomeCat.id);
  await phoneBudget.deleteWallet(phoneWallet.id);
  await applyFrom(desktop, phone, { origin: "mobile" });
  assert.equal(await count(desktop, "SELECT count(*) AS n FROM jobs"), 0);
  assert.equal(await count(desktop, "SELECT count(*) AS n FROM loans"), 0);
  assert.equal(await count(desktop, "SELECT count(*) AS n FROM habits"), 0);
  assert.equal(
    await count(
      desktop,
      "SELECT count(*) AS n FROM medications WHERE uid = ?",
      [medUid],
    ),
    0,
  );
  assert.equal(
    await count(
      desktop,
      "SELECT count(*) AS n FROM expense_categories WHERE id = ?",
      [desktopExpenseCat],
    ),
    0,
  );
  assert.equal(
    await count(
      desktop,
      "SELECT count(*) AS n FROM income_categories WHERE id = ?",
      [desktopIncomeCat],
    ),
    0,
  );
  assert.equal(
    await count(desktop, "SELECT count(*) AS n FROM wallets WHERE id = ?", [
      desktopWallet,
    ]),
    0,
  );
});

test("additive payments: concurrent job payments and loan repayments both survive and add up", async () => {
  const { desktop, phone } = await openPair();
  const desktopBudget = createBudgetRepo(desktop.driver);
  const walletId = await desktopBudget.createWallet("P2 Cash");
  const businessDesktop = createBusinessRepo(desktop.driver);
  const jobId = await businessDesktop.createJob({
    title: "P2 Roof",
    totalCents: 10_000,
    jobDate: "2026-12-01",
  });
  const loansDesktop = createLoansRepo(desktop.driver);
  const loanId = await loansDesktop.createLoan({
    counterparty: "P2 Daw Mya",
    direction: "borrowed",
    amountCents: 30_000,
  });
  await applyFrom(phone, desktop, { origin: "desktop" });

  const businessPhone = createBusinessRepo(phone.driver);
  const loansPhone = createLoansRepo(phone.driver);
  const [phoneWallet] = await phone.driver.query<{ id: number }>(
    "SELECT id FROM wallets WHERE name = 'P2 Cash'",
  );
  const [phoneJob] = await phone.driver.query<{ id: number }>(
    "SELECT id FROM jobs WHERE title = 'P2 Roof'",
  );
  const [phoneLoan] = await phone.driver.query<{ id: number }>(
    "SELECT id FROM loans WHERE counterparty = 'P2 Daw Mya'",
  );
  assert.ok(phoneWallet && phoneJob && phoneLoan);
  // Both stores carry a seeded `Business` category with its own uid; the
  // adoption fold is what makes them one row. Align the phon's seed onto the
  // desktop's uid, as first pairing does, so both devices' payment receipts
  // name the same parent.
  const [desktopBusiness] = await desktop.driver.query<{ uid: string }>(
    "SELECT uid FROM income_categories WHERE name = 'Business'",
  );
  assert.ok(desktopBusiness?.uid);
  await phone.driver.execute(
    "UPDATE income_categories SET uid = ? WHERE name = 'Business'",
    [desktopBusiness.uid],
  );

  // Concurrent: desktop pays 5,000, phone pays 3,000; desktop repays 10,000,
  // phone repays 4,000. Neither device has seen the other's write.
  await businessDesktop.recordJobPayment({
    jobId,
    amountCents: 5_000,
    walletId,
    date: "2026-12-02",
  });
  await businessPhone.recordJobPayment({
    jobId: phoneJob.id,
    amountCents: 3_000,
    walletId: phoneWallet.id,
    date: "2026-12-02",
  });
  await loansDesktop.recordRepayment(loanId, 10_000);
  await loansPhone.recordRepayment(phoneLoan.id, 4_000);
  assert.equal(
    (await one<{ id: number }>(phone, "SELECT id FROM income_entries LIMIT 1"))
      ?.id,
    1,
    "the phone created its own receipt row",
  );

  // Exchange both outboxes. Payment and repayment ops are mobile-origin on
  // the desktop and desktop-origin on the phone.
  await applyFrom(desktop, phone, { origin: "mobile" });
  await applyFrom(phone, desktop, { origin: "desktop" });

  for (const [name, store] of [
    ["desktop", desktop],
    ["phone", phone],
  ] as const) {
    const job = await one<{ paid_cents: number; status: string }>(
      store,
      "SELECT paid_cents, status FROM jobs",
    );
    assert.equal(
      job?.paid_cents,
      8_000,
      `${name}: concurrent job payments add up (5,000 + 3,000)`,
    );
    assert.equal(job?.status, "open", `${name}: 8,000 of 10,000 is still open`);
    const jobPaymentCount = await count(
      store,
      "SELECT count(*) AS n FROM job_payments",
    );
    assert.equal(
      jobPaymentCount,
      2,
      `${name}: both job payments are kept as child rows`,
    );
    const loan = await one<{ repaid_cents: number }>(
      store,
      "SELECT repaid_cents FROM loans",
    );
    assert.equal(
      loan?.repaid_cents,
      14_000,
      `${name}: concurrent repayments add up (10,000 + 4,000)`,
    );
    const loanRepaymentCount = await count(
      store,
      "SELECT count(*) AS n FROM loan_repayments",
    );
    assert.equal(
      loanRepaymentCount,
      2,
      `${name}: both loan repayments are kept as child rows`,
    );
    assert.equal(
      await count(store, "SELECT count(*) AS n FROM income_entries"),
      2,
      `${name}: both job payments' receipts are kept`,
    );
  }

  // Derived parent fields sent by a peer are ignored, never overwrite the sum.
  const phoneId = await deviceOf(phone);
  const jobUid =
    (await one<{ uid: string }>(desktop, "SELECT uid FROM jobs LIMIT 1"))
      ?.uid ?? "";
  const backwards = syntheticOp(
    phoneId,
    950,
    "jobs",
    jobUid,
    "update",
    { paid_cents: 1_000, status: "paid" },
    950,
  );
  await desktop.driver.batch(
    await applyOps(desktop.driver, {
      peerId: phoneId,
      origin: "mobile",
      ops: [backwards],
    }),
  );
  const held = await one<{ paid_cents: number; status: string }>(
    desktop,
    "SELECT paid_cents, status FROM jobs",
  );
  assert.equal(held?.paid_cents, 8_000, "a parent counter update is ignored");
  assert.equal(held?.status, "open", "a parent status update is ignored");

  // A total edit is ordinary LWW; the trigger re-derives status from the sum.
  const settle = syntheticOp(
    phoneId,
    951,
    "jobs",
    jobUid,
    "update",
    { total_cents: 8_000 },
    951,
  );
  await desktop.driver.batch(
    await applyOps(desktop.driver, {
      peerId: phoneId,
      origin: "mobile",
      ops: [settle],
    }),
  );
  const settled = await one<{ paid_cents: number; status: string }>(
    desktop,
    "SELECT paid_cents, status FROM jobs",
  );
  assert.equal(settled?.paid_cents, 8_000);
  assert.equal(
    settled?.status,
    "paid",
    "status is derived from the child sum against the new total",
  );

  // The phone's paid total can also grow above the desktop's without the
  // desktop counter being tested only by synthetic rows.
  await loansPhone.recordRepayment(phoneLoan.id, 20_000);
  await applyFrom(desktop, phone, { origin: "mobile" });
  assert.equal(
    (
      await one<{ repaid_cents: number }>(
        desktop,
        "SELECT repaid_cents FROM loans",
      )
    )?.repaid_cents,
    30_000,
    "a later, larger phone repayment lands on the desktop",
  );
});

test("a losing total_cents op cannot mark an underpaid job paid", async () => {
  const { desktop, phone } = await openPair();
  const business = createBusinessRepo(desktop.driver);
  const jobId = await business.createJob({
    title: "Stale total job",
    totalCents: 10_000,
    jobDate: "2026-12-01",
  });
  const budget = createBudgetRepo(desktop.driver);
  const walletId = await budget.createWallet("Stale Total Cash");
  await business.recordJobPayment({
    jobId,
    amountCents: 6_000,
    walletId,
    date: "2026-12-02",
  });
  const job = await one<{ uid: string }>(
    desktop,
    "SELECT uid FROM jobs WHERE id = ?",
    [jobId],
  );
  assert.ok(job?.uid);

  const phoneId = await deviceOf(phone);
  const stale = syntheticOp(
    phoneId,
    960,
    "jobs",
    job.uid,
    "update",
    { total_cents: 5_000 },
    0,
  );
  await desktop.driver.batch(
    await applyOps(desktop.driver, {
      peerId: phoneId,
      origin: "mobile",
      ops: [stale],
    }),
  );

  const after = await one<{
    total_cents: number;
    paid_cents: number;
    status: string;
  }>(desktop, "SELECT total_cents, paid_cents, status FROM jobs WHERE id = ?", [
    jobId,
  ]);
  assert.equal(after?.total_cents, 10_000, "the stale total loses");
  assert.equal(after?.paid_cents, 6_000);
  assert.equal(
    after?.status,
    "open",
    "6,000 of the held 10,000 is still open, not paid against the stale 5,000",
  );
});

test("a phone edit of a split expense is refused in plain words and writes no op", async () => {
  const { desktop, phone } = await openPair();
  const desktopBudget = createBudgetRepo(desktop.driver);
  const walletId = await desktopBudget.createWallet("P2 Split Cash");
  const foodId = await desktopBudget.createExpenseCategory("P2 Split Food");
  const rentId = await desktopBudget.createExpenseCategory("P2 Split Rent");
  const entryId = await desktopBudget.createExpenseEntry(
    {
      amountCents: 3_000,
      categoryId: foodId,
      walletId,
      entryDate: "2026-12-01",
      note: "split shop",
    },
    [
      { categoryId: foodId, amountCents: 2_000 },
      { categoryId: rentId, amountCents: 1_000 },
    ],
  );
  assert.equal(entryId > 0, true);
  await applyFrom(phone, desktop, { origin: "desktop" });

  const phoneBudget = createBudgetRepo(phone.driver);
  const [phoneEntry] = await phone.driver.query<{ id: number }>(
    "SELECT id FROM expense_entries WHERE uid IS NOT NULL",
  );
  assert.ok(phoneEntry);
  assert.equal(
    await count(phone, "SELECT count(*) AS n FROM entry_splits"),
    2,
    "the phone received the split parts",
  );
  const beforeOps = (await readOutbox(phone.driver)).length;

  await assert.rejects(
    () =>
      phoneBudget.updateExpenseEntry(phoneEntry.id, {
        amountCents: 4_000,
        note: "edited on phone",
      }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(
        (error as { messageKey?: string }).messageKey,
        "refusal.splitExpenseEdit",
      );
      assert.match(error.message, /split into parts/);
      return true;
    },
  );
  assert.equal(
    (await readOutbox(phone.driver)).length,
    beforeOps,
    "no outbox op was recorded for the refused edit",
  );
  const held = await one<{
    amount_cents: number;
    split_sum: number;
  }>(
    desktop,
    `SELECT e.amount_cents,
            (SELECT SUM(s.amount_cents) FROM entry_splits s WHERE s.entry_id = e.id) AS split_sum
       FROM expense_entries e`,
  );
  assert.equal(held?.amount_cents, 3_000);
  assert.equal(held?.split_sum, 3_000, "the row and its parts still agree");

  // A non-split expense on the same phone still edits normally.
  const plainId = await desktopBudget.createExpenseEntry({
    amountCents: 500,
    categoryId: foodId,
    walletId,
    entryDate: "2026-12-01",
  });
  assert.ok(plainId > 0);
  await applyFrom(phone, desktop, {
    origin: "desktop",
    ops: (await readOutbox(desktop.driver)).slice(-1),
  });
  const [plain] = await phone.driver.query<{ id: number }>(
    "SELECT id FROM expense_entries WHERE amount_cents = 500",
  );
  assert.ok(plain);
  await phoneBudget.updateExpenseEntry(plain.id, { amountCents: 600 });
  await applyFrom(desktop, phone, { origin: "mobile" });
  assert.equal(
    await count(
      desktop,
      "SELECT count(*) AS n FROM expense_entries WHERE amount_cents = 600",
    ),
    1,
  );
});

test("wedge regression: a phone note edit, money edit and later op apply whole, cursor advances, re-delivery is a no-op", async () => {
  const { desktop, phone } = await openPair();
  const phoneBudget = createBudgetRepo(phone.driver);
  const walletId = await phoneBudget.createWallet("P2 Wedge Cash");
  const catId = await phoneBudget.createExpenseCategory("P2 Wedge Food");
  const entryId = await phoneBudget.createExpenseEntry({
    amountCents: 1_000,
    categoryId: catId,
    walletId,
    entryDate: "2026-12-01",
  });
  await phoneBudget.updateExpenseEntry(entryId, { amountCents: 1_100 });
  const notesPhone = createNotesRepo(phone.driver);
  const noteId = await notesPhone.createNote({ title: "Wedge", content: "" });
  await notesPhone.updateNote(noteId, { content: "edited" });
  await createTasksRepo(phone.driver).createTask({ title: "Later op" });

  const ops = await readOutbox(phone.driver);
  assert.ok(ops.length >= 6);
  await applyFrom(desktop, phone, { origin: "mobile", ops });

  const phoneId = await deviceOf(phone);
  const highestSeq = ops.reduce((max, op) => Math.max(max, op.seq), 0);
  const cursor = await one<{ cursor_in: number }>(
    desktop,
    "SELECT cursor_in FROM sync_peers WHERE device_id = ?",
    [phoneId],
  );
  assert.equal(
    cursor?.cursor_in,
    highestSeq,
    "the cursor advanced with the batch",
  );
  assert.equal(
    await count(
      desktop,
      "SELECT count(*) AS n FROM notes WHERE content = 'edited'",
    ),
    1,
  );
  assert.equal(
    await count(
      desktop,
      "SELECT count(*) AS n FROM tasks WHERE title = 'Later op'",
    ),
    1,
  );
  assert.equal(
    await count(
      desktop,
      "SELECT count(*) AS n FROM expense_entries WHERE amount_cents = 1100",
    ),
    1,
  );

  const beforeStamps = await count(
    desktop,
    "SELECT count(*) AS n FROM sync_row_stamps",
  );
  await applyFrom(desktop, phone, { origin: "mobile", ops });
  assert.equal(
    await count(desktop, "SELECT count(*) AS n FROM notes"),
    1,
    "re-delivery created nothing",
  );
  assert.equal(
    await count(desktop, "SELECT count(*) AS n FROM tasks"),
    1,
    "re-delivery created nothing later",
  );
  assert.equal(
    await count(
      desktop,
      "SELECT count(*) AS n FROM expense_entries WHERE amount_cents = 1100",
    ),
    1,
  );
  assert.equal(
    await count(desktop, "SELECT count(*) AS n FROM sync_row_stamps"),
    beforeStamps,
    "re-delivery rewrote no stamp",
  );
});

test("first-pairing aftermath: phone-only edits → adoption → ongoing sync applies cleanly and re-delivery is a no-op", async () => {
  const { desktop, phone } = await openPair();
  const phoneBudget = createBudgetRepo(phone.driver);
  const walletId = await phoneBudget.createWallet("P2 Phone-only Wallet");
  const catId = await phoneBudget.createExpenseCategory("P2 Phone-only Food");
  const entryId = await phoneBudget.createExpenseEntry({
    amountCents: 2_500,
    categoryId: catId,
    walletId,
    entryDate: "2026-12-03",
    note: "before pairing",
  });
  await phoneBudget.updateExpenseEntry(entryId, {
    amountCents: 2_700,
    note: "edited before pairing",
  });
  await phoneBudget.renameWallet(walletId, "P2 Phone-only Cash");
  assert.ok((await readOutbox(phone.driver)).length >= 4);

  // First pairing: the snapshot plan offers the phone-only records.
  const plan = planBootstrap(
    await readLocalRows(desktop.driver),
    await readLocalRows(phone.driver),
  );
  const uploaded = plan.upload.map((row) => `${row.table}\u0000${row.uid}`);
  assert.ok(
    uploaded.includes(
      `wallets\u0000${(await one<{ uid: string }>(phone, "SELECT uid FROM wallets WHERE id = ?", [walletId]))?.uid}`,
    ),
    "the phone-only wallet is offered",
  );

  // The desktop applies the staged upload exactly as the pairing panel does.
  const staged: UploadTakeResult = {
    pairingId: "pair-1",
    ops: [...plan.upload],
  };
  const outcomes: UploadOutcomeInput[] = [];
  const transport: PairingTransport = {
    pairingLocal: async () => {
      throw new Error("not used");
    },
    pairingOpen: async () => {
      throw new Error("not used");
    },
    pairingClose: async () => {
      throw new Error("not used");
    },
    pairingStatus: async () => {
      throw new Error("not used");
    },
    batch: (statements) => desktop.driver.batch(statements),
    peers: async () => [],
    pendingFor: async () => 0,
    discardPendingFor: async () => 0,
    pairingUploadTake: async () => staged,
    pairingUploadOutcome: async (outcome) => {
      outcomes.push(outcome);
    },
    existingUids: async (table: SyncTable, uids) => {
      if (uids.length === 0) return [];
      const marks = uids.map(() => "?").join(", ");
      const rows = await desktop.driver.query<{ uid: string }>(
        `SELECT uid FROM "${table}" WHERE uid IN (${marks})`,
        [...uids],
      );
      return rows.map((row) => row.uid);
    },
  };
  const applied = await applyStagedUpload(transport);
  assert.equal(applied?.error, null);
  assert.equal(outcomes[0]?.error, null);
  assert.equal(
    await count(desktop, "SELECT count(*) AS n FROM expense_entries"),
    1,
    "the adoption upload carried the entry",
  );
  assert.equal(
    await count(
      desktop,
      "SELECT count(*) AS n FROM expense_entries WHERE amount_cents = 2700",
    ),
    1,
    "with the phone's final edited value",
  );

  // A confirmed upload retires the phone's ops for the uploaded records.
  await phone.driver.batch(
    retireAdoptedOutboxStatements(
      plan.upload,
      await readOutboxWatermark(phone.driver),
    ),
  );
  assert.equal(
    (await readOutbox(phone.driver)).length,
    0,
    "no pre-pairing op for an adopted record is left to re-deliver",
  );

  // The first ongoing session applies cleanly; sending again is a no-op.
  const wire = ferry(phone, desktop);
  const first = await runSync(phone.driver, wire.phone, input, {
    sleep: async () => undefined,
  });
  assert.equal(first.state, "applied");
  assert.equal(first.confirmed, true);
  assert.equal(first.pushed, 0);
  const rowsAfterFirst = {
    wallets: await count(desktop, "SELECT count(*) AS n FROM wallets"),
    categories: await count(
      desktop,
      "SELECT count(*) AS n FROM expense_categories",
    ),
    entries: await count(desktop, "SELECT count(*) AS n FROM expense_entries"),
  };
  assert.ok(rowsAfterFirst.wallets >= 1);

  wire.newWindow();
  const second = await runSync(phone.driver, wire.phone, input, {
    sleep: async () => undefined,
  });
  assert.equal(second.state, "applied");
  assert.equal(second.pushed, 0);
  assert.deepEqual(
    {
      wallets: await count(desktop, "SELECT count(*) AS n FROM wallets"),
      categories: await count(
        desktop,
        "SELECT count(*) AS n FROM expense_categories",
      ),
      entries: await count(
        desktop,
        "SELECT count(*) AS n FROM expense_entries",
      ),
    },
    rowsAfterFirst,
    "re-delivery changed nothing on the desktop",
  );
});

test("retiring adopted ops removes only the uploaded records and leaves other pending ops", async () => {
  const { phone } = await openPair();
  const notes = createNotesRepo(phone.driver);
  const adopted = await notes.createNote({ title: "Adopted", content: "" });
  const pending = await notes.createNote({
    title: "Still pending",
    content: "",
  });
  const [adoptedRow] = await phone.driver.query<{ uid: string }>(
    "SELECT uid FROM notes WHERE id = ?",
    [adopted],
  );
  const [pendingRow] = await phone.driver.query<{ uid: string }>(
    "SELECT uid FROM notes WHERE id = ?",
    [pending],
  );
  assert.ok(adoptedRow?.uid && pendingRow?.uid);
  await phone.driver.batch(
    retireAdoptedOutboxStatements(
      [{ table: "notes", uid: adoptedRow.uid }],
      await readOutboxWatermark(phone.driver),
    ),
  );
  const left = await readOutbox(phone.driver);
  assert.equal(left.length, 1);
  assert.equal(left[0]?.entity_uid, pendingRow.uid);
});
