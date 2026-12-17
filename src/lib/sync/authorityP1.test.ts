// Mobile Parity Fix Wave, Session 1 — protocol v2's expanded mobile update
// matrix, driven through the REAL engine on two real baseline stores.
//
// Every opened table/field is exercised by the repository a phone editor
// calls, applied to the desktop with `origin: "mobile"`, and checked on the
// desktop row. Negative pins keep unopened fields and local-only tables out.

import assert from "node:assert/strict";
import { test } from "node:test";
import { createBudgetRepo } from "../budget.ts";
import { createHabitsRepo } from "../habits.ts";
import { createInboxRepo } from "../inbox.ts";
import { createJournalRepo } from "../journal.ts";
import { createMemoriesRepo } from "../memories.ts";
import { createNotesRepo } from "../notes.ts";
import { createShoppingRepo } from "../shopping.ts";
import { createTasksRepo } from "../tasks.ts";
import { applyOps, type PeerOp } from "./engine.ts";
import { readOutbox, readState, registerPeerStatements } from "./store.ts";
import { openBaselineStore, type SyncFixture } from "./testSchema.ts";

const DESKTOP = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PHONE = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

interface Pair {
  desktop: SyncFixture;
  phone: SyncFixture;
}

/** Two real baseline stores, pinned to each other under distinct identities. */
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
    registerPeerStatements({ deviceId: PHONE, generation: 1 }),
  );
  await phone.driver.batch(
    registerPeerStatements({ deviceId: DESKTOP, generation: 1 }),
  );
  return { desktop, phone };
}

async function deviceOf(store: SyncFixture): Promise<string> {
  return (await readState(store.driver)).deviceId;
}

async function opsOf(store: SyncFixture): Promise<PeerOp[]> {
  return readOutbox(store.driver);
}

async function applyFrom(
  target: SyncFixture,
  source: SyncFixture,
  options: { origin?: "desktop" | "mobile"; ops?: readonly PeerOp[] } = {},
): Promise<void> {
  const ops = options.ops ?? (await opsOf(source));
  if (ops.length === 0) return;
  const statements = await applyOps(target.driver, {
    peerId: await deviceOf(source),
    origin: options.origin ?? "mobile",
    ops,
  });
  await target.driver.batch(statements);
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

function withoutId(store: SyncFixture, sql: string, params: unknown[] = []) {
  return store.driver.query<{ id: number }>(sql, params);
}

test("mobile notes edits (title, content, pin, archive) land on the desktop", async () => {
  const { desktop, phone } = await openPair();
  const notesPhone = createNotesRepo(phone.driver);
  await notesPhone.createNote({ title: "Draft", content: "one" });
  await applyFrom(desktop, phone, { origin: "mobile" });

  const [row] = await withoutId(phone, "SELECT id FROM notes");
  assert.ok(row);
  await notesPhone.updateNote(row.id, { title: "Final", content: "two" });
  await notesPhone.setPinned(row.id, true);
  await notesPhone.setArchived(row.id, true);
  await applyFrom(desktop, phone, { origin: "mobile" });

  const onDesktop = await one<{
    title: string;
    content: string;
    pinned: number;
    archived: number;
    updated_at: string;
  }>(desktop, "SELECT title, content, pinned, archived, updated_at FROM notes");
  const onPhone = await one<{ updated_at: string }>(
    phone,
    "SELECT updated_at FROM notes",
  );
  assert.ok(onDesktop && onPhone);
  assert.equal(onDesktop.title, "Final");
  assert.equal(onDesktop.content, "two");
  assert.equal(onDesktop.pinned, 1);
  assert.equal(onDesktop.archived, 1);
  assert.equal(onDesktop.updated_at, onPhone.updated_at);
});

test("mobile task edits and the repeating roll land on the desktop", async () => {
  const { desktop, phone } = await openPair();
  const tasksPhone = createTasksRepo(phone.driver);
  const id = await tasksPhone.createTask({
    title: "Plan",
    dueDate: "2026-12-20",
    repeat: "weekly",
  });
  await applyFrom(desktop, phone, { origin: "mobile" });

  await tasksPhone.updateTask(id, {
    title: "Plan A",
    dueDate: "2026-12-22",
    repeat: "daily",
    note: "bring notes",
  });
  await tasksPhone.completeTask(id, "2026-12-17");
  await applyFrom(desktop, phone, { origin: "mobile" });

  const onDesktop = await one<{
    title: string;
    due_date: string;
    repeat: string;
    note: string;
    done: number;
  }>(
    desktop,
    "SELECT title, due_date, repeat, note, done FROM tasks WHERE uid IS NOT NULL",
  );
  assert.ok(onDesktop);
  assert.equal(onDesktop.title, "Plan A");
  assert.equal(onDesktop.due_date, "2026-12-23");
  assert.equal(onDesktop.repeat, "daily");
  assert.equal(onDesktop.note, "bring notes");
  assert.equal(onDesktop.done, 0);

  // A one-off completion travels as a toggle of `done`.
  const oneOff = await tasksPhone.createTask({ title: "Call" });
  await applyFrom(desktop, phone, { origin: "mobile" });
  await tasksPhone.completeTask(oneOff, "2026-12-17");
  await applyFrom(desktop, phone, { origin: "mobile" });
  const done = await one<{ done: number }>(
    desktop,
    "SELECT done FROM tasks WHERE title = 'Call'",
  );
  assert.equal(done?.done, 1);
});

test("mobile shopping list rename and item toggle land on the desktop", async () => {
  const { desktop, phone } = await openPair();
  const shoppingPhone = createShoppingRepo(phone.driver);
  const listId = await shoppingPhone.createList("Home");
  const itemId = await shoppingPhone.addItem(listId, "Soap");
  await applyFrom(desktop, phone, { origin: "mobile" });

  await shoppingPhone.renameList(listId, "House");
  await shoppingPhone.toggleItem(itemId, true);
  await applyFrom(desktop, phone, { origin: "mobile" });

  const list = await one<{ name: string }>(
    desktop,
    "SELECT name FROM shopping_lists",
  );
  const item = await one<{ done: number; text: string }>(
    desktop,
    "SELECT done, text FROM shopping_items",
  );
  assert.equal(list?.name, "House");
  assert.equal(item?.done, 1);
  assert.equal(item?.text, "Soap");
});

test("mobile reminder edits and settles land on the creator's reminder", async () => {
  const { desktop, phone } = await openPair();
  const tasksPhone = createTasksRepo(phone.driver);
  const id = await tasksPhone.createReminder({
    title: "Stand up",
    remindAt: "2026-12-20T09:00",
  });
  await applyFrom(desktop, phone, { origin: "mobile" });

  await tasksPhone.updateReminder(id, {
    title: "Stand tall",
    remindAt: "2026-12-21T09:00",
    repeat: "daily",
  });
  await applyFrom(desktop, phone, { origin: "mobile" });

  const updated = await one<{
    title: string;
    remind_at: string;
    repeat: string;
    fired: number;
  }>(desktop, "SELECT title, remind_at, repeat, fired FROM reminders");
  assert.ok(updated);
  assert.equal(updated.title, "Stand tall");
  assert.equal(updated.remind_at, "2026-12-21T09:00");
  assert.equal(updated.repeat, "daily");
  assert.equal(updated.fired, 0);

  await tasksPhone.settleReminders([{ id, nextRemindAt: null }]);
  await applyFrom(desktop, phone, { origin: "mobile" });
  const settled = await one<{ fired: number }>(
    desktop,
    "SELECT fired FROM reminders",
  );
  assert.equal(settled?.fired, 1);
});

test("a mobile measurable habit-log amount update lands on the desktop", async () => {
  const { desktop, phone } = await openPair();
  const habitsDesktop = createHabitsRepo(desktop.driver);
  await habitsDesktop.createHabit("Water", undefined, 8);
  await applyFrom(phone, desktop, { origin: "desktop" });

  const [habit] = await withoutId(phone, "SELECT id FROM habits");
  assert.ok(habit);
  const habitsPhone = createHabitsRepo(phone.driver);
  await habitsPhone.toggleLog(habit.id, "2026-12-17");
  await applyFrom(desktop, phone, { origin: "mobile" });

  await habitsPhone.logAmount(habit.id, "2026-12-17", 5);
  await applyFrom(desktop, phone, { origin: "mobile" });

  const log = await one<{ done: number; skipped: number; amount: number }>(
    desktop,
    "SELECT done, skipped, amount FROM habit_logs",
  );
  assert.equal(log?.done, 1);
  assert.equal(log?.skipped, 0);
  assert.equal(log?.amount, 5, "the phone's amount correction is not refused");
});

test("a mobile capture conversion lands without a dangling converted_id", async () => {
  const { desktop, phone } = await openPair();
  const inboxPhone = createInboxRepo(phone.driver);

  // Convert to a note: the note create and the capture update both travel.
  const noteCapture = await inboxPhone.create("buy milk");
  await applyFrom(desktop, phone, { origin: "mobile" });
  const beforeNote = (await opsOf(phone)).length;
  await inboxPhone.convert(noteCapture, "note");
  const noteOps = (await opsOf(phone)).slice(beforeNote);
  const conversionOp = noteOps.find(
    (op) => op.entity_table === "inbox_items" && op.op === "update",
  );
  assert.ok(conversionOp);
  const payload = JSON.parse(conversionOp.payload) as Record<string, unknown>;
  assert.equal(payload.status, "converted");
  assert.equal(payload.converted_type, "note");
  assert.equal("converted_id" in payload, false);

  // The phone's own row keeps its real local target id.
  const phoneRow = await one<{ converted_id: number }>(
    phone,
    "SELECT converted_id FROM inbox_items WHERE id = ?",
    [noteCapture],
  );
  assert.ok((phoneRow?.converted_id ?? 0) > 0);

  await applyFrom(desktop, phone, { origin: "mobile", ops: noteOps });
  const desktopRow = await one<{
    status: string;
    converted_type: string;
    converted_id: number;
  }>(
    desktop,
    "SELECT status, converted_type, converted_id FROM inbox_items WHERE body = 'buy milk'",
  );
  assert.ok(desktopRow);
  assert.equal(desktopRow.status, "converted");
  assert.equal(desktopRow.converted_type, "note");
  assert.equal(desktopRow.converted_id, 0, "no phone row id is recorded");
  assert.equal(
    await count(desktop, "SELECT count(*) AS n FROM notes"),
    1,
    "the converted note itself arrived",
  );

  // Convert to the phone-local journal: only the capture update travels and
  // the desktop holds no journal entry from the phone.
  const journalCapture = await inboxPhone.create("private day");
  await applyFrom(desktop, phone, { origin: "mobile" });
  const beforeJournal = (await opsOf(phone)).length;
  await inboxPhone.convert(journalCapture, "journal");
  const journalOps = (await opsOf(phone)).slice(beforeJournal);
  assert.deepEqual(
    journalOps.map((op) => op.entity_table),
    ["inbox_items"],
    "journal entries never enter the outbox",
  );
  await applyFrom(desktop, phone, { origin: "mobile", ops: journalOps });
  const journalRow = await one<{
    converted_type: string;
    converted_id: number;
  }>(
    desktop,
    "SELECT converted_type, converted_id FROM inbox_items WHERE body = 'private day'",
  );
  assert.equal(journalRow?.converted_type, "journal");
  assert.equal(journalRow?.converted_id, 0);
  assert.equal(
    await count(desktop, "SELECT count(*) AS n FROM journal_entries"),
    0,
    "journal stays phone-local",
  );
});

test("a batch with a phone note edit, money create and task edit applies whole and is idempotent", async () => {
  const { desktop, phone } = await openPair();
  const budgetDesktop = createBudgetRepo(desktop.driver);
  await budgetDesktop.createWallet("Wave Wallet");
  await budgetDesktop.createExpenseCategory("Wave Food");
  await applyFrom(phone, desktop, { origin: "desktop" });

  const notesPhone = createNotesRepo(phone.driver);
  const noteId = await notesPhone.createNote({ title: "Before", content: "" });
  const tasksPhone = createTasksRepo(phone.driver);
  const taskId = await tasksPhone.createTask({ title: "Old task" });
  await applyFrom(desktop, phone, { origin: "mobile" });

  const [wallet] = await withoutId(
    phone,
    "SELECT id FROM wallets WHERE name = 'Wave Wallet'",
  );
  const [category] = await withoutId(
    phone,
    "SELECT id FROM expense_categories WHERE name = 'Wave Food'",
  );
  assert.ok(wallet && category);
  const delivered = (await opsOf(phone)).length;

  await notesPhone.updateNote(noteId, { title: "After", content: "edited" });
  await createBudgetRepo(phone.driver).createExpenseEntry({
    amountCents: 2500,
    categoryId: category.id,
    walletId: wallet.id,
    entryDate: "2026-12-17",
    note: "tea",
  });
  await tasksPhone.updateTask(taskId, { title: "New task" });

  const batch = (await opsOf(phone)).slice(delivered);
  assert.equal(batch.length, 3);
  await applyFrom(desktop, phone, { origin: "mobile", ops: batch });

  const note = await one<{ title: string; content: string }>(
    desktop,
    "SELECT title, content FROM notes",
  );
  const task = await one<{ title: string }>(desktop, "SELECT title FROM tasks");
  const entries = await count(
    desktop,
    "SELECT count(*) AS n FROM expense_entries",
  );
  assert.equal(note?.title, "After");
  assert.equal(note?.content, "edited");
  assert.equal(task?.title, "New task");
  assert.equal(entries, 1, "the money create landed in the same batch");
  const maxSeq = Math.max(...batch.map((op) => op.seq));
  const peer = await one<{ cursor_in: number }>(
    desktop,
    "SELECT cursor_in FROM sync_peers WHERE device_id = ?",
    [PHONE],
  );
  assert.equal(
    peer?.cursor_in,
    maxSeq,
    "the cursor advanced to the batch's end",
  );

  // Re-delivery of the same batch is a no-op.
  await applyFrom(desktop, phone, { origin: "mobile", ops: batch });
  assert.equal(
    await count(desktop, "SELECT count(*) AS n FROM expense_entries"),
    1,
    "re-delivery created no second entry",
  );
  const peerAgain = await one<{ cursor_in: number }>(
    desktop,
    "SELECT cursor_in FROM sync_peers WHERE device_id = ?",
    [PHONE],
  );
  assert.equal(peerAgain?.cursor_in, maxSeq);
});

test("negative pins: ocr_text is refused by name and local-only modules emit no ops", async () => {
  const { desktop, phone } = await openPair();
  await createNotesRepo(phone.driver).createNote({
    title: "Pinned",
    content: "",
  });
  await applyFrom(desktop, phone, { origin: "mobile" });
  const note = await one<{ uid: string }>(desktop, "SELECT uid FROM notes");
  assert.ok(note?.uid);
  // applyOps throws during validation (before any statements are returned).
  await assert.rejects(
    () =>
      applyOps(desktop.driver, {
        peerId: PHONE,
        origin: "mobile",
        ops: [
          {
            device_id: PHONE,
            seq: 99,
            op_id: "phone-op-99",
            entity_table: "notes",
            entity_uid: note.uid,
            op: "update",
            base_counter: 1,
            counter: 2,
            field_stamps: "{}",
            payload: JSON.stringify({ ocr_text: "phone ocr" }),
          },
        ],
      }),
    /cannot change ocr_text on notes/,
  );

  // Journal and Memories are phone-local and emit no outbox ops at all.
  const fresh = openBaselineStore();
  await fresh.driver.execute(
    "UPDATE sync_state SET device_id = ? WHERE id = 1",
    [PHONE],
  );
  await createJournalRepo(fresh.driver).upsertEntry("2026-12-17", "private");
  const memories = createMemoriesRepo(fresh.driver);
  const memoryId = await memories.createMemory({
    title: "A day",
    memoryDate: "2026-12-17",
    note: "note",
  });
  await memories.updateMemory(memoryId, { title: "A day, edited" });
  assert.deepEqual(await opsOf(fresh), [], "no journal or memory op exists");
});
