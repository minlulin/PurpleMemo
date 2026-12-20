/**
 * FixWave Session 1 — sync wedges from normal use, end to end on the shipped
 * schema.
 *
 * Every case drives a real repository's outbox emitter through the real
 * receiver validation (`applyOps` or `snapshotApplyStatements`), so a payload
 * a peer would refuse, a constraint that would wedge the batch for ever, or a
 * fold that does not converge shows up here.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createBudgetRepo } from "../budget.ts";
import { createBusinessRepo } from "../business.ts";
import { createHabitsRepo } from "../habits.ts";
import { createHealthRepo } from "../health.ts";
import { createInboxRepo } from "../inbox.ts";
import { createShoppingRepo } from "../shopping.ts";
import { createTasksRepo } from "../tasks.ts";
import { applyOps, type PeerOp } from "./engine.ts";
import { readLocalRows } from "./mobilePairing.ts";
import type { Origin } from "./protocol.ts";
import {
  ackStatements,
  collectTombstonesStatements,
  readOutbox,
  registerPeerStatements,
  type SnapshotOp,
  snapshotApplyStatements,
  vaultCarriageStatements,
} from "./store.ts";
import { openBaselineStore, type SyncFixture } from "./testSchema.ts";

const PHONE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const DESKTOP = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const PAIRING = "pair-1";

/** A store on the real baseline with seeded names cleared and a chosen id. */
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

/** Two devices, each pinned to the other. */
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

/** Apply `source`'s ops to `target` through the real receiver validation. */
async function applyFrom(
  target: SyncFixture,
  source: SyncFixture,
  origin: Origin,
  ops?: readonly PeerOp[],
): Promise<void> {
  const sending = ops ?? (await opsOf(source));
  if (sending.length === 0) return;
  const peerId = sending[0]?.device_id ?? "";
  const statements = await applyOps(target.driver, {
    peerId,
    origin,
    ops: sending,
  });
  await target.driver.batch(statements);
}

/** Phone → desktop snapshot adoption for every row the phone holds. */
async function snapshotPhoneTo(
  target: SyncFixture,
  phone: SyncFixture,
): Promise<number> {
  const rows = await readLocalRows(phone.driver);
  const ops: SnapshotOp[] = rows.map((row) => ({
    table: row.table,
    uid: row.uid,
    stamp: row.stamp,
    fields: row.fields,
  }));
  const applied = await snapshotApplyStatements(target.driver, ops);
  await target.driver.batch(applied.statements);
  return ops.length;
}

async function count(store: SyncFixture, sql: string, params: unknown[] = []) {
  const [row] = await store.driver.query<{ n: number }>(sql, params);
  return row?.n ?? 0;
}

async function uids(store: SyncFixture, table: string): Promise<string[]> {
  const rows = await store.driver.query<{ uid: string }>(
    `SELECT uid FROM "${table}" ORDER BY uid`,
  );
  return rows.map((row) => row.uid);
}

// ---------------------------------------------------------------------------
// 1. Mood / dose / schedule ops sync
// ---------------------------------------------------------------------------

test("a phone mood check-in create and update apply on the desktop and upload", async () => {
  const { phone, desktop } = await pair();
  const health = createHealthRepo(phone.driver);
  const date = "2026-12-06";
  await health.saveCheckin({ date, mood: 4, energy: 3, sleepHours: 7 });
  await health.saveCheckin({ date, mood: 5, energy: 4, sleepHours: 6 });

  await applyFrom(desktop, phone, "mobile");
  const [row] = await desktop.driver.query<{
    mood: number;
    energy: number;
    created_at: string;
  }>("SELECT mood, energy, created_at FROM mood_logs WHERE log_date = ?", [
    date,
  ]);
  assert.equal(row?.mood, 5, "the update outranks the create");
  assert.equal(row?.energy, 4);
  assert.ok(row?.created_at, "created_at landed (NOT NULL on the receiver)");

  // The same rows cross a snapshot upload (phone → desktop).
  const fresh = openDevice(DESKTOP);
  await snapshotPhoneTo(fresh, phone);
  assert.equal(await count(fresh, "SELECT count(*) AS n FROM mood_logs"), 1);
});

test("a phone dose create and update apply on the desktop and upload", async () => {
  const { phone, desktop } = await pair();
  const health = createHealthRepo(phone.driver);
  const medicationUid = await health.createMedication({
    name: "Aspirin",
    dose: "1 tablet",
  });
  await health.logDose({
    medicationUid,
    dueAt: "2026-12-06T08:00",
    status: "taken",
  });
  await health.logDose({
    medicationUid,
    dueAt: "2026-12-06T08:00",
    status: "missed",
  });

  await applyFrom(desktop, phone, "mobile");
  const [row] = await desktop.driver.query<{
    status: string;
    medication_uid: string;
  }>("SELECT status, medication_uid FROM medication_doses");
  assert.equal(row?.status, "missed");
  assert.equal(row?.medication_uid, medicationUid);

  const fresh = openDevice(DESKTOP);
  await snapshotPhoneTo(fresh, phone);
  assert.equal(
    await count(fresh, "SELECT count(*) AS n FROM medication_doses"),
    1,
  );
});

test("desktop schedules and drafts sync to the phone, including approval", async () => {
  const { phone, desktop } = await pair();
  const budget = createBudgetRepo(desktop.driver);
  const walletId = await budget.createWallet("Cash");
  const categoryId = await budget.createExpenseCategory("Bills");
  await budget.createSchedule({
    name: "Rent",
    amountCents: 50_000,
    categoryId,
    walletId,
    dayKind: "monthly",
    dayOfMonth: 1,
    startDate: "2026-12-01",
  });
  await budget.draftDueSchedules("2026-12-10");
  const [draft] = await budget.listPendingDrafts();
  assert.ok(draft);
  await budget.approveDraft(draft.id);

  await applyFrom(phone, desktop, "desktop");
  assert.equal(await count(phone, "SELECT count(*) AS n FROM schedules"), 1);
  const [approved] = await phone.driver.query<{
    status: string;
    entry_uid: string | null;
  }>("SELECT status, entry_uid FROM schedule_drafts");
  assert.equal(approved?.status, "approved");
  assert.ok(approved?.entry_uid, "entry_uid travelled as a plain uid column");

  const fresh = openDevice(PHONE);
  await snapshotPhoneTo(fresh, desktop);
  assert.equal(await count(fresh, "SELECT count(*) AS n FROM schedules"), 1);
  assert.equal(
    await count(fresh, "SELECT count(*) AS n FROM expense_entries"),
    1,
  );
});

// ---------------------------------------------------------------------------
// 2. Concurrent same-day habit check-in folds
// ---------------------------------------------------------------------------

test("two devices checking in the same habit on the same day converge on one row", async () => {
  const { phone, desktop } = await pair();
  const phoneHabits = createHabitsRepo(phone.driver);
  const desktopHabits = createHabitsRepo(desktop.driver);
  const phoneHabitId = await phoneHabits.createHabit("Stretch");
  await applyFrom(desktop, phone, "mobile");
  const desktopHabit = await desktop.driver.query<{ id: number }>(
    "SELECT id FROM habits",
  );
  const desktopHabitId = desktopHabit[0]?.id;
  assert.ok(desktopHabitId);
  const phoneBefore = (await opsOf(phone)).length;
  const desktopBefore = (await opsOf(desktop)).length;
  void phoneHabitId;

  await phoneHabits.toggleLog(phoneHabitId, "2026-12-06");
  await desktopHabits.toggleLog(desktopHabitId, "2026-12-06");

  await applyFrom(desktop, phone, "mobile", await opsFrom(phone, phoneBefore));
  await applyFrom(
    phone,
    desktop,
    "desktop",
    await opsFrom(desktop, desktopBefore),
  );

  assert.equal(await count(phone, "SELECT count(*) AS n FROM habit_logs"), 1);
  assert.equal(await count(desktop, "SELECT count(*) AS n FROM habit_logs"), 1);
  assert.deepEqual(
    await uids(phone, "habit_logs"),
    await uids(desktop, "habit_logs"),
  );
});

test("a same-day habit check-in folds during a snapshot merge", async () => {
  const { phone } = await pair();
  const habits = createHabitsRepo(phone.driver);
  await habits.createHabit("Stretch");
  await habits.toggleLog(1, "2026-12-06");
  const rows = await readLocalRows(phone.driver);
  const habitOp = rows.find((row) => row.table === "habits");
  const logOp = rows.find((row) => row.table === "habit_logs");
  assert.ok(habitOp && logOp);

  // Another device already holds the habit and its OWN check-in for that day.
  const target = openDevice(DESKTOP);
  const habitSnap: SnapshotOp = {
    table: habitOp.table,
    uid: habitOp.uid,
    stamp: habitOp.stamp,
    fields: habitOp.fields,
  };
  const logSnap: SnapshotOp = {
    table: logOp.table,
    uid: logOp.uid,
    stamp: logOp.stamp,
    fields: logOp.fields,
  };
  const habitApplied = await snapshotApplyStatements(target.driver, [
    habitSnap,
  ]);
  await target.driver.batch(habitApplied.statements);
  const habitId = (
    await target.driver.query<{ id: number }>("SELECT id FROM habits")
  )[0]?.id;
  assert.ok(habitId);
  await target.driver.batch([
    {
      sql: `INSERT INTO habit_logs (uid, habit_id, log_date, done, skipped, amount)
            VALUES ('local-log', ?, '2026-12-06', 1, 0, 0)`,
      params: [habitId],
    },
  ]);

  const applied = await snapshotApplyStatements(target.driver, [logSnap]);
  await target.driver.batch(applied.statements);
  assert.equal(await count(target, "SELECT count(*) AS n FROM habit_logs"), 1);
  assert.deepEqual(await uids(target, "habit_logs"), [logOp.uid]);
});

// ---------------------------------------------------------------------------
// 3. Inbox archive vs convert
// ---------------------------------------------------------------------------

test("archive and convert converge: convert wins, a later archive is a no-op", async () => {
  const { phone, desktop } = await pair();
  const phoneInbox = createInboxRepo(phone.driver);
  const desktopInbox = createInboxRepo(desktop.driver);
  const captureId = await phoneInbox.create("buy milk");
  await applyFrom(desktop, phone, "mobile");
  const phoneBefore = (await opsOf(phone)).length;
  const desktopBefore = (await opsOf(desktop)).length;

  // Each device answers the same open capture: desktop converts it, phone
  // archives it.
  const desktopRow = await desktop.driver.query<{ id: number }>(
    "SELECT id FROM inbox_items",
  );
  const desktopId = desktopRow[0]?.id;
  assert.ok(desktopId);
  await desktopInbox.convert(desktopId, "note");
  await phoneInbox.archive(captureId);

  // The conversion reaches the phone (archived → converted wins).
  await applyFrom(
    phone,
    desktop,
    "desktop",
    await opsFrom(desktop, desktopBefore),
  );
  // The archive reaches the desktop (converted → no-op drop).
  await applyFrom(desktop, phone, "mobile", await opsFrom(phone, phoneBefore));

  for (const store of [phone, desktop]) {
    const [row] = await store.driver.query<{
      status: string;
      converted_type: string | null;
      converted_id: number | null;
    }>("SELECT status, converted_type, converted_id FROM inbox_items");
    assert.equal(row?.status, "converted");
    assert.equal(row?.converted_type, "note");
    assert.notEqual(row?.converted_id, null);
  }
});

test("unarchiving a converted capture records no op and changes nothing", async () => {
  const { phone, desktop } = await pair();
  const phoneInbox = createInboxRepo(phone.driver);
  const desktopInbox = createInboxRepo(desktop.driver);
  await phoneInbox.create("buy milk");
  await applyFrom(desktop, phone, "mobile");
  const desktopBefore = (await opsOf(desktop)).length;
  const [desktopRow] = await desktop.driver.query<{ id: number }>(
    "SELECT id FROM inbox_items",
  );
  assert.ok(desktopRow);
  await desktopInbox.convert(desktopRow.id, "note");
  await applyFrom(
    phone,
    desktop,
    "desktop",
    await opsFrom(desktop, desktopBefore),
  );
  const before = (await opsOf(phone)).length;
  const [phoneRow] = await phone.driver.query<{ id: number }>(
    "SELECT id FROM inbox_items",
  );
  assert.ok(phoneRow);
  await phoneInbox.unarchive(phoneRow.id);
  assert.equal((await opsOf(phone)).length, before, "no op recorded");
  const [row] = await phone.driver.query<{ status: string }>(
    "SELECT status FROM inbox_items",
  );
  assert.equal(row?.status, "converted");
});

// ---------------------------------------------------------------------------
// 4. Phone edits a desktop-created reminder
// ---------------------------------------------------------------------------

test("a phone definition edit of a desktop reminder applies; a settle is still refused", async () => {
  const { phone, desktop } = await pair();
  const desktopTasks = createTasksRepo(desktop.driver);
  await desktopTasks.createReminder({
    title: "Stand up",
    remindAt: "2026-12-06T09:00",
  });
  await applyFrom(phone, desktop, "desktop");
  const [phoneRow] = await phone.driver.query<{
    id: number;
    created_by_device_id: string;
  }>("SELECT id, created_by_device_id FROM reminders");
  assert.ok(phoneRow);
  assert.equal(phoneRow.created_by_device_id, DESKTOP);
  const desktopBefore = (await opsOf(desktop)).length;
  const phoneBefore = (await opsOf(phone)).length;

  const phoneTasks = createTasksRepo(phone.driver);
  await phoneTasks.updateReminder(phoneRow.id, {
    title: "Stand up and walk",
    remindAt: "2026-12-06T10:00",
  });
  await applyFrom(desktop, phone, "mobile", await opsFrom(phone, phoneBefore));
  const [edited] = await desktop.driver.query<{
    title: string;
    remind_at: string;
  }>("SELECT title, remind_at FROM reminders");
  assert.equal(edited?.title, "Stand up and walk");
  assert.equal(edited?.remind_at, "2026-12-06T10:00");

  await phoneTasks.markReminderFired(phoneRow.id);
  await assert.rejects(
    applyFrom(desktop, phone, "mobile", await opsFrom(phone, phoneBefore + 1)),
    /settles and fires only the reminders it created/,
  );
  void desktopBefore;

  // Delete follows Edit: the phone may delete the desktop's reminder.
  const phoneAfter = (await opsOf(phone)).length;
  await phoneTasks.deleteReminder(phoneRow.id);
  await applyFrom(desktop, phone, "mobile", await opsFrom(phone, phoneAfter));
  assert.equal(await count(desktop, "SELECT count(*) AS n FROM reminders"), 0);
});

test("a desktop settle of a phone reminder is refused; a definition edit is allowed", async () => {
  const { phone, desktop } = await pair();
  const phoneTasks = createTasksRepo(phone.driver);
  await phoneTasks.createReminder({
    title: "Phone reminder",
    remindAt: "2026-12-06T09:00",
  });
  await applyFrom(desktop, phone, "mobile");
  const [desktopRow] = await desktop.driver.query<{ id: number }>(
    "SELECT id FROM reminders",
  );
  assert.ok(desktopRow);
  const desktopBefore = (await opsOf(desktop)).length;
  const desktopTasks = createTasksRepo(desktop.driver);
  await desktopTasks.markReminderFired(desktopRow.id);
  await assert.rejects(
    applyFrom(phone, desktop, "desktop", await opsFrom(desktop, desktopBefore)),
    /settles and fires only the reminders it created/,
  );
  const desktopAfter = (await opsOf(desktop)).length;
  await desktopTasks.updateReminder(desktopRow.id, { title: "New title" });
  await applyFrom(
    phone,
    desktop,
    "desktop",
    await opsFrom(desktop, desktopAfter),
  );
  const [row] = await phone.driver.query<{ title: string }>(
    "SELECT title FROM reminders",
  );
  assert.equal(row?.title, "New title");
});

// ---------------------------------------------------------------------------
// 5. Parent delete vs concurrent child create
// ---------------------------------------------------------------------------

test("a parent delete cascades over a child the receiver still holds", async () => {
  const { phone, desktop } = await pair();
  const desktopBudget = createBudgetRepo(desktop.driver);
  const walletId = await desktopBudget.createWallet("Cash");
  await desktopBudget.createExpenseCategory("Food");
  await applyFrom(phone, desktop, "desktop");
  const phoneBudget = createBudgetRepo(phone.driver);
  const [phoneWallet] = await phone.driver.query<{ id: number }>(
    "SELECT id FROM wallets",
  );
  const [phoneCategory] = await phone.driver.query<{ id: number }>(
    "SELECT id FROM expense_categories",
  );
  assert.ok(phoneWallet && phoneCategory);
  const phoneBefore = (await opsOf(phone)).length;
  await phoneBudget.createExpenseEntry({
    amountCents: 1_500,
    categoryId: phoneCategory.id,
    walletId: phoneWallet.id,
    entryDate: "2026-12-06",
    note: "lunch",
  });
  const desktopBefore = (await opsOf(desktop)).length;
  await desktopBudget.deleteWallet(walletId);

  // Phone's entry create arrives first on the desktop (after the local
  // delete): it is dropped, not a batch failure.
  await applyFrom(desktop, phone, "mobile", await opsFrom(phone, phoneBefore));
  assert.equal(
    await count(desktop, "SELECT count(*) AS n FROM expense_entries"),
    0,
  );
  const [desktopTrace] = await desktop.driver.query<{
    entity_type: string;
    snapshot: string;
  }>("SELECT entity_type, snapshot FROM trash_items");
  assert.equal(desktopTrace?.entity_type, "expense_entry");
  const desktopSnapshot = JSON.parse(desktopTrace?.snapshot ?? "{}") as {
    entity: { amount_cents: number; wallet_id: number | null; note: string };
    conflict: { table: string; label: string };
  };
  assert.equal(desktopSnapshot.entity.amount_cents, 1_500);
  assert.equal(desktopSnapshot.entity.note, "lunch");
  assert.equal(
    desktopSnapshot.entity.wallet_id,
    null,
    "the missing wallet is stored as null",
  );
  assert.equal(desktopSnapshot.conflict.table, "expense_entries");
  assert.match(desktopSnapshot.conflict.label, /parent record is gone/);

  // The wallet delete arrives on the phone while the entry is still there:
  // the delete cascades with a tombstone instead of failing the FK.
  await applyFrom(
    phone,
    desktop,
    "desktop",
    await opsFrom(desktop, desktopBefore),
  );
  assert.equal(await count(phone, "SELECT count(*) AS n FROM wallets"), 0);
  assert.equal(
    await count(phone, "SELECT count(*) AS n FROM expense_entries"),
    0,
  );
  assert.equal(
    await count(
      phone,
      "SELECT count(*) AS n FROM sync_tombstones WHERE entity_table = 'expense_entries'",
    ),
    1,
  );
  const [phoneTrace] = await phone.driver.query<{
    entity_type: string;
    snapshot: string;
  }>("SELECT entity_type, snapshot FROM trash_items");
  assert.equal(phoneTrace?.entity_type, "expense_entry");
  const phoneSnapshot = JSON.parse(phoneTrace?.snapshot ?? "{}") as {
    entity: { amount_cents: number; wallet_id: number | null; note: string };
    conflict: { table: string };
  };
  assert.equal(phoneSnapshot.entity.amount_cents, 1_500);
  assert.equal(phoneSnapshot.entity.note, "lunch");
  assert.equal(phoneSnapshot.conflict.table, "expense_entries");
  assert.equal(
    phoneSnapshot.entity.wallet_id,
    phoneWallet.id,
    "the cascaded child keeps the parent id it had before the delete",
  );
});

test("a shop delete unlinks a concurrent job instead of deleting it", async () => {
  const { phone, desktop } = await pair();
  const desktopBusiness = createBusinessRepo(desktop.driver);
  const shopId = await desktopBusiness.createShop({ name: "Corner shop" });
  await applyFrom(phone, desktop, "desktop");
  const [phoneShop] = await phone.driver.query<{ id: number }>(
    "SELECT id FROM shops",
  );
  assert.ok(phoneShop);
  const phoneBusiness = createBusinessRepo(phone.driver);
  const phoneBefore = (await opsOf(phone)).length;
  await phoneBusiness.createJob({
    title: "Repair",
    shopId: phoneShop.id,
    totalCents: 10_000,
    jobDate: "2026-12-06",
  });
  const desktopBefore = (await opsOf(desktop)).length;
  await desktopBusiness.deleteShop(shopId);

  await applyFrom(
    phone,
    desktop,
    "desktop",
    await opsFrom(desktop, desktopBefore),
  );
  const [job] = await phone.driver.query<{
    shop_id: number | null;
    title: string;
  }>("SELECT shop_id, title FROM jobs");
  assert.equal(job?.title, "Repair", "the job survives");
  assert.equal(job?.shop_id, null, "the nullable shop link is unlinked");
  assert.equal(await count(phone, "SELECT count(*) AS n FROM shops"), 0);
  void phoneBefore;
});

test("a create naming a deleted shop still lands, unlinked", async () => {
  const { phone, desktop } = await pair();
  const desktopBusiness = createBusinessRepo(desktop.driver);
  const shopId = await desktopBusiness.createShop({ name: "Corner shop" });
  await applyFrom(phone, desktop, "desktop");
  const [phoneShop] = await phone.driver.query<{ id: number }>(
    "SELECT id FROM shops",
  );
  assert.ok(phoneShop);
  const phoneBusiness = createBusinessRepo(phone.driver);
  const phoneBefore = (await opsOf(phone)).length;
  await phoneBusiness.createJob({
    title: "Repair",
    shopId: phoneShop.id,
    totalCents: 10_000,
    jobDate: "2026-12-06",
  });
  // Desktop deletes the shop first and does not have the job yet.
  await desktopBusiness.deleteShop(shopId);
  await applyFrom(desktop, phone, "mobile", await opsFrom(phone, phoneBefore));
  const [job] = await desktop.driver.query<{ shop_id: number | null }>(
    "SELECT shop_id FROM jobs",
  );
  assert.equal(job?.shop_id, null);
});

// ---------------------------------------------------------------------------
// 6. Rename collision folds
// ---------------------------------------------------------------------------

test("a phone rename to a name the desktop created folds both rows and repoints children", async () => {
  const { phone, desktop } = await pair();
  const desktopBudget = createBudgetRepo(desktop.driver);
  const walletA = await desktopBudget.createWallet("Alpha");
  const categoryId = await desktopBudget.createExpenseCategory("Food");
  await applyFrom(phone, desktop, "desktop");
  const phoneBudget = createBudgetRepo(phone.driver);
  const [phoneWallet] = await phone.driver.query<{ id: number }>(
    "SELECT id FROM wallets",
  );
  assert.ok(phoneWallet);
  const desktopBefore = (await opsOf(desktop)).length;
  const walletB = await desktopBudget.createWallet("Shared");
  await desktopBudget.createExpenseEntry({
    amountCents: 2_000,
    categoryId,
    walletId: walletB,
    entryDate: "2026-12-06",
    note: "from B",
  });
  const phoneBefore = (await opsOf(phone)).length;
  await phoneBudget.renameWallet(phoneWallet.id, "Shared");
  void walletA;

  // The rename lands on the desktop, which already holds "Shared".
  await applyFrom(desktop, phone, "mobile", await opsFrom(phone, phoneBefore));
  // The desktop's B rows reach the phone, which just renamed A.
  await applyFrom(
    phone,
    desktop,
    "desktop",
    await opsFrom(desktop, desktopBefore),
  );

  assert.equal(await count(phone, "SELECT count(*) AS n FROM wallets"), 1);
  assert.equal(await count(desktop, "SELECT count(*) AS n FROM wallets"), 1);
  const phoneUid = await uids(phone, "wallets");
  const desktopUid = await uids(desktop, "wallets");
  assert.deepEqual(phoneUid, desktopUid, "both devices converge on one uid");
  for (const store of [phone, desktop]) {
    const [entry] = await store.driver.query<{ wallet_uid: string }>(
      `SELECT w.uid AS wallet_uid FROM expense_entries e JOIN wallets w ON w.id = e.wallet_id`,
    );
    assert.equal(
      entry?.wallet_uid,
      phoneUid[0],
      "the child entry stays attached",
    );
  }
});

test("a snapshot rename collision folds the other row and repoints its children", async () => {
  const { phone } = await pair();
  const budget = createBudgetRepo(phone.driver);
  const walletA = await budget.createWallet("Alpha");
  const walletB = await budget.createWallet("Shared");
  const categoryId = await budget.createExpenseCategory("Food");
  await budget.createExpenseEntry({
    amountCents: 1_000,
    categoryId,
    walletId: walletB,
    entryDate: "2026-12-06",
    note: "on B",
  });
  const uidA = (
    await phone.driver.query<{ uid: string }>(
      "SELECT uid FROM wallets WHERE id = ?",
      [walletA],
    )
  )[0]?.uid;
  assert.ok(uidA);
  const op: SnapshotOp = {
    table: "wallets",
    uid: uidA,
    stamp: { counter: 99, deviceId: DESKTOP, opId: "desktop#99" },
    fields: {
      name: "Shared",
      kind: "cash",
      opening_balance_cents: 0,
      created_at: "2026-12-06",
    },
  };
  const applied = await snapshotApplyStatements(phone.driver, [op]);
  await phone.driver.batch(applied.statements);
  assert.equal(await count(phone, "SELECT count(*) AS n FROM wallets"), 1);
  assert.deepEqual(await uids(phone, "wallets"), [uidA]);
  const [entry] = await phone.driver.query<{ uid: string }>(
    `SELECT w.uid AS uid FROM expense_entries e JOIN wallets w ON w.id = e.wallet_id`,
  );
  assert.equal(entry?.uid, uidA);
});

// ---------------------------------------------------------------------------
// 7. Toggle validation, split guard, vault carriage, tombstone GC
// ---------------------------------------------------------------------------

test("a toggle op is checked against the same field matrix as an update", async () => {
  const { phone, desktop } = await pair();
  const tasks = createTasksRepo(phone.driver);
  const id = await tasks.createTask({ title: "Walk" });
  await applyFrom(desktop, phone, "mobile");
  const before = (await opsOf(phone)).length;
  await tasks.toggleTask(id, true);
  const [toggle] = await opsFrom(phone, before);
  assert.ok(toggle);
  await assert.rejects(
    applyFrom(desktop, phone, "mobile", [
      {
        ...toggle,
        payload: JSON.stringify({ created_at: "renamed by a toggle" }),
      },
    ]),
    /cannot change created_at on tasks/,
  );
  await applyFrom(desktop, phone, "mobile", [toggle]);
  const [task] = await desktop.driver.query<{ done: number }>(
    "SELECT done FROM tasks",
  );
  assert.equal(task?.done, 1);
});

test("a phone expense edit is dropped when the receiver holds splits for it", async () => {
  const { phone, desktop } = await pair();
  const desktopBudget = createBudgetRepo(desktop.driver);
  const walletId = await desktopBudget.createWallet("Cash");
  const categoryId = await desktopBudget.createExpenseCategory("Food");
  await applyFrom(phone, desktop, "desktop");
  const phoneBudget = createBudgetRepo(phone.driver);
  const [phoneWallet] = await phone.driver.query<{ id: number }>(
    "SELECT id FROM wallets",
  );
  const [phoneCategory] = await phone.driver.query<{ id: number }>(
    "SELECT id FROM expense_categories",
  );
  assert.ok(phoneWallet && phoneCategory);
  const phoneBefore = (await opsOf(phone)).length;
  await phoneBudget.createExpenseEntry({
    amountCents: 3_000,
    categoryId: phoneCategory.id,
    walletId: phoneWallet.id,
    entryDate: "2026-12-06",
    note: "lunch",
  });
  await applyFrom(desktop, phone, "mobile", await opsFrom(phone, phoneBefore));
  // Desktop adds a split to the entry.
  const [desktopEntry] = await desktop.driver.query<{ id: number }>(
    "SELECT id FROM expense_entries",
  );
  assert.ok(desktopEntry);
  await desktop.driver.batch([
    {
      sql: `INSERT INTO entry_splits (uid, entry_id, category_id, amount_cents, created_at)
            VALUES ('split-1', ?, ?, 3000, '2026-12-06')`,
      params: [desktopEntry.id, categoryId],
    },
  ]);
  const phoneEdit = (await opsOf(phone)).length;
  const [phoneEntry] = await phone.driver.query<{ id: number }>(
    "SELECT id FROM expense_entries",
  );
  assert.ok(phoneEntry);
  await phoneBudget.updateExpenseEntry(phoneEntry.id, {
    amountCents: 4_000,
    categoryId: phoneCategory.id,
    walletId: phoneWallet.id,
    entryDate: "2026-12-06",
    note: "changed",
  });
  await applyFrom(desktop, phone, "mobile", await opsFrom(phone, phoneEdit));
  const [row] = await desktop.driver.query<{
    amount_cents: number;
    note: string;
  }>("SELECT amount_cents, note FROM expense_entries");
  assert.equal(row?.amount_cents, 3_000, "the edit was dropped");
  assert.equal(row?.note, "lunch");
  const [splitTrace] = await desktop.driver.query<{
    entity_type: string;
    snapshot: string;
  }>("SELECT entity_type, snapshot FROM trash_items");
  assert.equal(splitTrace?.entity_type, "expense_entry");
  const splitSnapshot = JSON.parse(splitTrace?.snapshot ?? "{}") as {
    entity: {
      amount_cents: number;
      note: string;
      category_id: number;
      wallet_id: number;
    };
    conflict: { table: string; label: string };
  };
  assert.equal(splitSnapshot.entity.amount_cents, 4_000);
  assert.equal(splitSnapshot.entity.note, "changed");
  assert.equal(splitSnapshot.entity.wallet_id, walletId);
  assert.equal(
    splitSnapshot.conflict.label,
    "Conflict copy — this expense has splits and was edited on the other device; kept on this device only",
  );
});

test("a stale vault carriage is ignored when the local vault is provenance-stamped", async () => {
  const { phone } = await pair();
  await phone.driver.batch([
    {
      sql: "INSERT INTO settings (key, value) VALUES ('vault_generation', '2'), ('vault_verify', 'local-verifier')",
    },
    {
      sql: `INSERT INTO vault_items (uid, title, ciphertext, salt, iv, created_at, updated_at)
            VALUES ('vault-1', 'Secret', 'cipher', 'salt', 'iv', '2026-12-06', '2026-12-06')`,
    },
    {
      sql: `INSERT INTO sync_row_stamps (entity_table, entity_uid, counter, device_id, op_id, field_stamps, updated_at)
            VALUES ('vault_items', 'vault-1', 5, ?, 'op', '{}', '2026-12-06')`,
      params: [DESKTOP],
    },
  ]);
  const statements = await vaultCarriageStatements(phone.driver, {
    generation: 1,
    verifier: "old-verifier",
  });
  assert.deepEqual(statements, [], "the older carriage is ignored");
  const kept = await phone.driver.query<{ value: string }>(
    "SELECT value FROM settings WHERE key = 'vault_verify'",
  );
  assert.equal(kept[0]?.value, "local-verifier");
});

test("an ack collects tombstones every peer has acknowledged", async () => {
  const { phone, desktop } = await pair();
  const shopping = createShoppingRepo(phone.driver);
  const listId = await shopping.createList("Groceries");
  await applyFrom(desktop, phone, "mobile");
  const before = (await opsOf(phone)).length;
  await shopping.deleteList(listId);
  await applyFrom(desktop, phone, "mobile", await opsFrom(phone, before));
  assert.equal(
    await count(phone, "SELECT count(*) AS n FROM sync_tombstones"),
    1,
  );
  const lastSeq = (await readOutbox(phone.driver)).at(-1)?.seq ?? 0;
  await phone.driver.batch([
    ...ackStatements(DESKTOP, lastSeq),
    ...collectTombstonesStatements(),
  ]);
  assert.equal(
    await count(phone, "SELECT count(*) AS n FROM sync_tombstones"),
    0,
  );
  assert.equal(
    await count(phone, "SELECT count(*) AS n FROM sync_tombstone_gc_log"),
    1,
  );
});
