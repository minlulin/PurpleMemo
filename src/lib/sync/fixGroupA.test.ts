/**
 * Fix group A (sync S1+S2) — wedges and silent loss, end to end.
 *
 * Every case drives a real repository emitter on one store and ferries its
 * outbox ops (or its snapshot rows) into the real receiver on the other,
 * so stamp order, constraint checks and fold behaviour are the shipped
 * ones, not hand-built approximations.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { backfillPaymentUid } from "../backup.ts";
import { createBudgetRepo } from "../budget.ts";
import { createBusinessRepo } from "../business.ts";
import { createInboxRepo } from "../inbox.ts";
import { createTasksRepo } from "../tasks.ts";
import { createTrashRepo } from "../trash.ts";
import { applyOps, type PeerOp } from "./engine.ts";
import { readLocalRows } from "./mobilePairing.ts";
import type { Origin } from "./protocol.ts";
import {
  droppedOpCopyStatements,
  readOutbox,
  registerPeerStatements,
  type SnapshotOp,
  snapshotApplyStatements,
} from "./store.ts";
import { openBaselineStore, type SyncFixture } from "./testSchema.ts";

const PHONE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const DESKTOP = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const PAIRING = "pair-1";

function openDevice(deviceId: string): SyncFixture {
  const store = openBaselineStore();
  store.db.exec(
    "DELETE FROM wallets; DELETE FROM expense_categories; DELETE FROM income_categories;",
  );
  store.db
    .prepare(
      "UPDATE sync_state SET device_id = ?, lamport = 0, last_seq = 0 WHERE id = 1",
    )
    .run(deviceId);
  return store;
}

async function pair(): Promise<{ phone: SyncFixture; desktop: SyncFixture }> {
  const phone = openDevice(PHONE);
  const desktop = openDevice(DESKTOP);
  await phone.driver.batch([
    ...registerPeerStatements({
      deviceId: DESKTOP,
      generation: 1,
      pairingId: PAIRING,
    }),
  ]);
  await desktop.driver.batch([
    ...registerPeerStatements({
      deviceId: PHONE,
      generation: 1,
      pairingId: PAIRING,
    }),
  ]);
  return { phone, desktop };
}

async function opsOf(store: SyncFixture): Promise<PeerOp[]> {
  return readOutbox(store.driver);
}

async function opsFrom(
  store: SyncFixture,
  fromIndex: number,
): Promise<PeerOp[]> {
  return (await opsOf(store)).slice(fromIndex);
}

async function applyFrom(
  target: SyncFixture,
  source: SyncFixture,
  origin: Origin,
  ops?: readonly PeerOp[],
): Promise<void> {
  const sending = ops ?? (await opsOf(source));
  if (sending.length === 0) return;
  const statements = await applyOps(target.driver, {
    peerId: sending[0]?.device_id ?? "",
    origin,
    ops: sending,
  });
  await target.driver.batch(statements);
}

async function count(store: SyncFixture, sql: string, params: unknown[] = []) {
  const [row] = await store.driver.query<{ n: number }>(sql, params);
  return row?.n ?? 0;
}

async function onlyId(store: SyncFixture, table: string): Promise<number> {
  const [row] = await store.driver.query<{ id: number }>(
    `SELECT id FROM "${table}" ORDER BY id LIMIT 1`,
  );
  assert.ok(row, `${table} holds a row`);
  return row.id;
}

// ---------------------------------------------------------------------------
// S1.1 Inbox convert is terminal, whatever the stamp order
// ---------------------------------------------------------------------------

test("a conversion beats a higher-stamped archive on both devices", async () => {
  const { phone, desktop } = await pair();
  const phoneInbox = createInboxRepo(phone.driver);
  const desktopInbox = createInboxRepo(desktop.driver);
  const captureId = await phoneInbox.create("buy milk");
  await applyFrom(desktop, phone, "mobile");
  const desktopBefore = (await opsOf(desktop)).length;

  // Desktop converts first (low stamps)…
  await desktopInbox.convert(await onlyId(desktop, "inbox_items"), "note");
  // …then the phone writes enough to archive under a HIGHER stamp.
  await phoneInbox.create("one");
  await phoneInbox.create("two");
  await phoneInbox.create("three");
  const phoneBefore = (await opsOf(phone)).length;
  await phoneInbox.archive(captureId);
  const [archive] = await opsFrom(phone, phoneBefore);
  const convert = (await opsFrom(desktop, desktopBefore)).at(-1);
  assert.ok(archive && convert);
  assert.ok(
    archive.counter > convert.counter,
    "the archive really does outrank the conversion",
  );

  // The conversion reaches the archived phone: converted wins anyway.
  await applyFrom(
    phone,
    desktop,
    "desktop",
    await opsFrom(desktop, desktopBefore),
  );
  // The archive reaches the converted desktop: still a no-op.
  await applyFrom(desktop, phone, "mobile", [archive]);

  for (const store of [phone, desktop]) {
    const [row] = await store.driver.query<{
      status: string;
      converted_type: string | null;
      converted_id: number | null;
    }>(
      "SELECT status, converted_type, converted_id FROM inbox_items WHERE body = 'buy milk'",
    );
    assert.equal(row?.status, "converted");
    assert.equal(row?.converted_type, "note");
    assert.notEqual(row?.converted_id, null);
  }
});

// ---------------------------------------------------------------------------
// S1.2 Category delete vs fee transfer; desktop-only FK references
// ---------------------------------------------------------------------------

test("a category delete unlinks a fee transfer instead of wedging on the CHECK", async () => {
  const { phone, desktop } = await pair();
  const desktopBudget = createBudgetRepo(desktop.driver);
  const walletA = await desktopBudget.createWallet("Cash");
  const walletB = await desktopBudget.createWallet("Bank");
  const feeCategory = await desktopBudget.createExpenseCategory("Fees");
  await applyFrom(phone, desktop, "desktop");

  // Phone records a transfer with a fee in that category…
  const phoneBudget = createBudgetRepo(phone.driver);
  const [phoneA, phoneB] = await phone.driver.query<{ id: number }>(
    "SELECT id FROM wallets ORDER BY id",
  );
  const phoneCategory = await onlyId(phone, "expense_categories");
  assert.ok(phoneA && phoneB);
  const phoneBefore = (await opsOf(phone)).length;
  await phoneBudget.createTransfer({
    fromWalletId: phoneA.id,
    toWalletId: phoneB.id,
    amountCents: 10_000,
    feeCents: 500,
    feeCategoryId: phoneCategory,
    transferDate: "2026-12-06",
  });
  // …while the desktop, which has not seen it, deletes the category.
  const desktopBefore = (await opsOf(desktop)).length;
  await desktopBudget.deleteExpenseCategory(feeCategory);
  void walletA;
  void walletB;

  // The phone's transfer + fee entry arrive on the desktop: the transfer
  // lands with its fee explanation dropped, the fee entry is trace-dropped,
  // and the batch does not wedge.
  await applyFrom(desktop, phone, "mobile", await opsFrom(phone, phoneBefore));
  const [desktopTransfer] = await desktop.driver.query<{
    amount_cents: number;
    fee_cents: number;
    fee_category_id: number | null;
  }>("SELECT amount_cents, fee_cents, fee_category_id FROM transfers");
  assert.equal(desktopTransfer?.amount_cents, 10_000);
  assert.equal(desktopTransfer?.fee_cents, 0);
  assert.equal(desktopTransfer?.fee_category_id, null);
  assert.equal(
    await count(desktop, "SELECT count(*) AS n FROM expense_entries"),
    0,
  );

  // The delete arrives on the phone, which holds the fee transfer and its
  // fee entry: the entry cascades with a trace, the transfer unlinks and
  // zeroes its fee in the same statement — no CHECK violation.
  await applyFrom(
    phone,
    desktop,
    "desktop",
    await opsFrom(desktop, desktopBefore),
  );
  assert.equal(
    await count(phone, "SELECT count(*) AS n FROM expense_categories"),
    0,
  );
  const [phoneTransfer] = await phone.driver.query<{
    amount_cents: number;
    fee_cents: number;
    fee_category_id: number | null;
  }>("SELECT amount_cents, fee_cents, fee_category_id FROM transfers");
  assert.equal(phoneTransfer?.amount_cents, 10_000, "the transfer survives");
  assert.equal(phoneTransfer?.fee_cents, 0);
  assert.equal(phoneTransfer?.fee_category_id, null);
});

test("desktop-only recurring payments and payables unlink when their parent is deleted by sync", async () => {
  const { phone, desktop } = await pair();
  const desktopBudget = createBudgetRepo(desktop.driver);
  const desktopBusiness = createBusinessRepo(desktop.driver);
  const walletId = await desktopBudget.createWallet("Cash");
  const categoryId = await desktopBudget.createExpenseCategory("Bills");
  const shopId = await desktopBusiness.createShop({ name: "Corner shop" });
  await applyFrom(phone, desktop, "desktop");

  // Desktop-only rows referencing the synced parents.
  await desktopBudget.createRecurring({
    title: "Rent",
    amountCents: 50_000,
    categoryId,
    walletId,
    frequency: "monthly",
    nextDueDate: "2027-01-01",
  });
  await desktopBusiness.createPayable({
    title: "Stock",
    amountCents: 20_000,
    shopId,
  });

  // The phone deletes all three parents (unused there) and the deletes
  // ferry over: the desktop-only rows survive, unlinked.
  const phoneBudget = createBudgetRepo(phone.driver);
  const phoneBusiness = createBusinessRepo(phone.driver);
  const phoneBefore = (await opsOf(phone)).length;
  await phoneBusiness.deleteShop(await onlyId(phone, "shops"));
  await phoneBudget.deleteExpenseCategory(
    await onlyId(phone, "expense_categories"),
  );
  await phoneBudget.deleteWallet(await onlyId(phone, "wallets"));
  await applyFrom(desktop, phone, "mobile", await opsFrom(phone, phoneBefore));

  const [recurring] = await desktop.driver.query<{
    title: string;
    category_id: number | null;
    wallet_id: number | null;
  }>("SELECT title, category_id, wallet_id FROM recurring_payments");
  assert.equal(recurring?.title, "Rent");
  assert.equal(recurring?.category_id, null);
  assert.equal(recurring?.wallet_id, null);
  const [payable] = await desktop.driver.query<{
    title: string;
    shop_id: number | null;
  }>("SELECT title, shop_id FROM payables");
  assert.equal(payable?.title, "Stock");
  assert.equal(payable?.shop_id, null);
  assert.equal(await count(desktop, "SELECT count(*) AS n FROM wallets"), 0);
  assert.equal(
    await count(desktop, "SELECT count(*) AS n FROM expense_categories"),
    0,
  );
  assert.equal(await count(desktop, "SELECT count(*) AS n FROM shops"), 0);
});

test("a snapshot tombstone unlinks desktop-only and fee references instead of wedging", async () => {
  const { desktop } = await pair();
  const budget = createBudgetRepo(desktop.driver);
  const walletA = await budget.createWallet("Cash");
  const walletB = await budget.createWallet("Bank");
  const categoryId = await budget.createExpenseCategory("Fees");
  await budget.createTransfer({
    fromWalletId: walletA,
    toWalletId: walletB,
    amountCents: 10_000,
    feeCents: 500,
    feeCategoryId: categoryId,
    transferDate: "2026-12-06",
  });
  await budget.createRecurring({
    title: "Rent",
    amountCents: 50_000,
    categoryId,
    walletId: walletA,
    frequency: "monthly",
    nextDueDate: "2027-01-01",
  });
  const [category] = await desktop.driver.query<{ uid: string }>(
    "SELECT uid FROM expense_categories",
  );
  assert.ok(category);
  const applied = await snapshotApplyStatements(
    desktop.driver,
    [],
    [
      {
        table: "expense_categories",
        uid: category.uid,
        stamp: { counter: 99, deviceId: PHONE, opId: "phone#99" },
      },
    ],
    new Date("2026-12-20T10:00:00Z"),
    PHONE,
  );
  await desktop.driver.batch(applied.statements);
  assert.equal(
    await count(desktop, "SELECT count(*) AS n FROM expense_categories"),
    0,
  );
  const [transfer] = await desktop.driver.query<{
    fee_cents: number;
    fee_category_id: number | null;
  }>("SELECT fee_cents, fee_category_id FROM transfers");
  assert.equal(transfer?.fee_cents, 0);
  assert.equal(transfer?.fee_category_id, null);
  const [recurring] = await desktop.driver.query<{
    category_id: number | null;
  }>("SELECT category_id FROM recurring_payments");
  assert.equal(recurring?.category_id, null);
});

// ---------------------------------------------------------------------------
// S1.3 Money trace restore
// ---------------------------------------------------------------------------

test("a split-expense trace copy restores as a whole expense", async () => {
  const { phone, desktop } = await pair();
  const desktopBudget = createBudgetRepo(desktop.driver);
  const walletId = await desktopBudget.createWallet("Cash");
  const categoryId = await desktopBudget.createExpenseCategory("Food");
  await applyFrom(phone, desktop, "desktop");
  const phoneBudget = createBudgetRepo(phone.driver);
  const phoneWallet = await onlyId(phone, "wallets");
  const phoneCategory = await onlyId(phone, "expense_categories");
  const phoneBefore = (await opsOf(phone)).length;
  await phoneBudget.createExpenseEntry({
    amountCents: 3_000,
    categoryId: phoneCategory,
    walletId: phoneWallet,
    entryDate: "2026-12-06",
    note: "lunch",
  });
  await applyFrom(desktop, phone, "mobile", await opsFrom(phone, phoneBefore));
  const desktopEntry = await onlyId(desktop, "expense_entries");
  await desktop.driver.batch([
    {
      sql: `INSERT INTO entry_splits (uid, entry_id, category_id, amount_cents, created_at)
            VALUES ('split-1', ?, ?, 3000, '2026-12-06')`,
      params: [desktopEntry, categoryId],
    },
  ]);
  const phoneEdit = (await opsOf(phone)).length;
  await phoneBudget.updateExpenseEntry(await onlyId(phone, "expense_entries"), {
    amountCents: 4_000,
    categoryId: phoneCategory,
    walletId: phoneWallet,
    entryDate: "2026-12-06",
    note: "changed",
  });
  await applyFrom(desktop, phone, "mobile", await opsFrom(phone, phoneEdit));

  // The dropped edit is in Trash; restoring it must work (it used to die
  // on `created_at` NOT NULL with a raw SQLite error).
  const traceId = await onlyId(desktop, "trash_items");
  await createTrashRepo(desktop.driver).restore(traceId);
  const restored = await desktop.driver.query<{
    amount_cents: number;
    note: string;
    created_at: string;
    wallet_id: number;
  }>(
    "SELECT amount_cents, note, created_at, wallet_id FROM expense_entries ORDER BY id",
  );
  assert.equal(restored.length, 2, "the trace came back as its own expense");
  assert.equal(restored[1]?.amount_cents, 4_000);
  assert.equal(restored[1]?.note, "changed");
  assert.ok(restored[1]?.created_at, "created_at is filled");
  assert.equal(restored[1]?.wallet_id, walletId);
  assert.equal(
    await count(desktop, "SELECT count(*) AS n FROM trash_items"),
    0,
  );
});

test("an incomplete money trace refuses plainly instead of a raw SQLite error", async () => {
  const { desktop } = await pair();
  const statements = await droppedOpCopyStatements(
    desktop.driver,
    "expense_entries",
    "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
    { note: "only a note survived" },
  );
  await desktop.driver.batch(statements);
  const traceId = await onlyId(desktop, "trash_items");
  await assert.rejects(
    createTrashRepo(desktop.driver).restore(traceId),
    (error: unknown) =>
      error instanceof Error &&
      !/NOT NULL|CHECK|constraint/i.test(error.message),
    "a keyed refusal, not the database's own words",
  );
  assert.equal(
    await count(desktop, "SELECT count(*) AS n FROM trash_items"),
    1,
    "the trace stays in Trash",
  );
});

// ---------------------------------------------------------------------------
// S1.4 Repeating-reminder settle is creator-only in the engine
// ---------------------------------------------------------------------------

test("a non-creator repeating settle is refused; definition edits and the creator's settle apply", async () => {
  const { phone, desktop } = await pair();
  const desktopTasks = createTasksRepo(desktop.driver);
  const reminderId = await desktopTasks.createReminder({
    title: "Stand up",
    remindAt: "2026-12-06T09:00",
    repeat: "daily",
  });
  await applyFrom(phone, desktop, "desktop");
  const phoneReminder = await onlyId(phone, "reminders");
  const phoneTasks = createTasksRepo(phone.driver);

  // A definition edit (move the time) from the non-creator applies.
  let phoneBefore = (await opsOf(phone)).length;
  await phoneTasks.updateReminder(phoneReminder, {
    remindAt: "2026-12-06T11:00",
  });
  await applyFrom(desktop, phone, "mobile", await opsFrom(phone, phoneBefore));
  const [edited] = await desktop.driver.query<{ remind_at: string }>(
    "SELECT remind_at FROM reminders",
  );
  assert.equal(edited?.remind_at, "2026-12-06T11:00");

  // The phone's ticker settling the repeating reminder to its next
  // occurrence is refused by the engine, not merely filtered in the UI.
  phoneBefore = (await opsOf(phone)).length;
  await phoneTasks.settleReminders([
    { id: phoneReminder, nextRemindAt: "2026-12-07T11:00" },
  ]);
  await assert.rejects(
    applyFrom(desktop, phone, "mobile", await opsFrom(phone, phoneBefore)),
    /settles and fires only the reminders it created/,
  );
  const [unsettled] = await desktop.driver.query<{ remind_at: string }>(
    "SELECT remind_at FROM reminders",
  );
  assert.equal(unsettled?.remind_at, "2026-12-06T11:00");

  // The creator's own settle of the same occurrence applies on the phone.
  const desktopBefore = (await opsOf(desktop)).length;
  await desktopTasks.settleReminders([
    { id: reminderId, nextRemindAt: "2026-12-07T11:00" },
  ]);
  await applyFrom(
    phone,
    desktop,
    "desktop",
    await opsFrom(desktop, desktopBefore),
  );
  const [settled] = await phone.driver.query<{ remind_at: string }>(
    "SELECT remind_at FROM reminders",
  );
  assert.equal(settled?.remind_at, "2026-12-07T11:00");
});

// ---------------------------------------------------------------------------
// S1.5 Rename loser children repoint (real emitters, both directions)
// ---------------------------------------------------------------------------

test("a rename fold repoints the loser row's children, desktop-only ones included", async () => {
  const { phone, desktop } = await pair();
  // Phone: wallet Alpha with an entry on it; ferry to the desktop.
  const phoneBudget = createBudgetRepo(phone.driver);
  const alpha = await phoneBudget.createWallet("Alpha");
  const phoneCategory = await phoneBudget.createExpenseCategory("Food");
  await phoneBudget.createExpenseEntry({
    amountCents: 1_000,
    categoryId: phoneCategory,
    walletId: alpha,
    entryDate: "2026-12-06",
    note: "on Alpha",
  });
  await applyFrom(desktop, phone, "mobile");

  // Desktop: wallet Beta renamed to Shared under a higher stamp, with its
  // own entry, plus a desktop-only recurring payment on Alpha.
  const desktopBudget = createBudgetRepo(desktop.driver);
  const beta = await desktopBudget.createWallet("Beta");
  await desktopBudget.renameWallet(beta, "Shared");
  const desktopCategory = await onlyId(desktop, "expense_categories");
  await desktopBudget.createExpenseEntry({
    amountCents: 2_000,
    categoryId: desktopCategory,
    walletId: beta,
    entryDate: "2026-12-06",
    note: "on Shared",
  });
  const [desktopAlpha] = await desktop.driver.query<{ id: number }>(
    "SELECT id FROM wallets WHERE name = 'Alpha'",
  );
  assert.ok(desktopAlpha);
  await desktopBudget.createRecurring({
    title: "Rent",
    amountCents: 50_000,
    walletId: desktopAlpha.id,
    frequency: "monthly",
    nextDueDate: "2027-01-01",
  });

  // Phone renames Alpha to Shared under a lower stamp: on the desktop
  // Alpha is the loser, and its entry + recurring payment must repoint
  // onto Shared rather than wedge or vanish with the deleted row.
  const phoneBefore = (await opsOf(phone)).length;
  await phoneBudget.renameWallet(alpha, "Shared");
  await applyFrom(desktop, phone, "mobile", await opsFrom(phone, phoneBefore));
  assert.equal(await count(desktop, "SELECT count(*) AS n FROM wallets"), 1);
  const desktopEntries = await desktop.driver.query<{ note: string }>(
    `SELECT e.note FROM expense_entries e JOIN wallets w ON w.id = e.wallet_id
      WHERE w.name = 'Shared' ORDER BY e.note`,
  );
  assert.deepEqual(
    desktopEntries.map((row) => row.note),
    ["on Alpha", "on Shared"],
    "both entries ride the surviving wallet",
  );
  const [recurring] = await desktop.driver.query<{ wallet_id: number }>(
    "SELECT wallet_id FROM recurring_payments",
  );
  const [shared] = await desktop.driver.query<{ id: number; uid: string }>(
    "SELECT id, uid FROM wallets",
  );
  assert.equal(recurring?.wallet_id, shared?.id);

  // The desktop's Beta/Shared rows ferry back: the phone folds Alpha
  // onto the same uid and both devices converge.
  await applyFrom(phone, desktop, "desktop");
  assert.equal(await count(phone, "SELECT count(*) AS n FROM wallets"), 1);
  const [phoneWallet] = await phone.driver.query<{ uid: string }>(
    "SELECT uid FROM wallets",
  );
  assert.equal(phoneWallet?.uid, shared?.uid);
  assert.equal(
    await count(
      phone,
      `SELECT count(*) AS n FROM expense_entries e
        JOIN wallets w ON w.id = e.wallet_id WHERE w.name = 'Shared'`,
    ),
    2,
  );
});

// ---------------------------------------------------------------------------
// S2 Backfill dedup: synthetic + real payment, then the synthetic again
// ---------------------------------------------------------------------------

test("an unstamped synthetic payment beside a real one is deduped, not doubled", async () => {
  const { phone, desktop } = await pair();
  const desktopBudget = createBudgetRepo(desktop.driver);
  const desktopBusiness = createBusinessRepo(desktop.driver);
  await desktopBudget.createWallet("Cash");
  await desktopBudget.createIncomeCategory("Business");
  const jobId = await desktopBusiness.createJob({
    title: "Fix roof",
    totalCents: 10_000,
    jobDate: "2026-12-01",
  });
  await applyFrom(phone, desktop, "desktop");
  const [job] = await desktop.driver.query<{ uid: string }>(
    "SELECT uid FROM jobs WHERE id = ?",
    [jobId],
  );
  assert.ok(job);

  // Both devices migrated: each holds the synthetic 4000 child, unstamped,
  // under the deterministic uid.
  for (const store of [phone, desktop]) {
    const [held] = await store.driver.query<{ id: number }>(
      "SELECT id FROM jobs",
    );
    assert.ok(held);
    store.db
      .prepare(
        `INSERT INTO job_payments (uid, job_id, amount_cents, paid_date, created_at)
         VALUES (?, ?, 4000, '2026-12-01', '2026-12-01')`,
      )
      .run(backfillPaymentUid(job.uid), held.id);
  }

  // A real 1000 payment is recorded on the phone through the real repo
  // and ferried over: total 5000 on both sides.
  const phoneBusiness = createBusinessRepo(phone.driver);
  const phoneBefore = (await opsOf(phone)).length;
  await phoneBusiness.recordJobPayment({
    jobId: await onlyId(phone, "jobs"),
    amountCents: 1_000,
    walletId: await onlyId(phone, "wallets"),
    date: "2026-12-02",
  });
  await applyFrom(desktop, phone, "mobile", await opsFrom(phone, phoneBefore));
  const [paid] = await desktop.driver.query<{ paid_cents: number }>(
    "SELECT paid_cents FROM jobs",
  );
  assert.equal(paid?.paid_cents, 5_000);

  // The phone's snapshot rows (real emitter) still carry the unstamped
  // synthetic 4000. Applying it must dedupe — the total stays 5000,
  // never 9000.
  const rows = await readLocalRows(phone.driver);
  const synthetic = rows.filter(
    (row) =>
      row.table === "job_payments" && row.uid === backfillPaymentUid(job.uid),
  );
  assert.equal(synthetic.length, 1);
  assert.equal(
    synthetic[0]?.stamp.counter,
    0,
    "the synthetic row is unstamped",
  );
  const ops: SnapshotOp[] = synthetic.map((row) => ({
    table: row.table,
    uid: row.uid,
    stamp: row.stamp,
    fields: row.fields,
  }));
  const applied = await snapshotApplyStatements(
    desktop.driver,
    ops,
    [],
    new Date("2026-12-20T10:00:00Z"),
    PHONE,
  );
  await desktop.driver.batch(applied.statements);
  assert.equal(
    await count(desktop, "SELECT count(*) AS n FROM job_payments"),
    2,
    "synthetic + real, no second synthetic",
  );
  const [after] = await desktop.driver.query<{ paid_cents: number }>(
    "SELECT paid_cents FROM jobs",
  );
  assert.equal(after?.paid_cents, 5_000);
});
