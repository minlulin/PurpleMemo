// Mobile parity batch P2: real-SQLite paths the phone's new edit, delete,
// search and Trash screens use, plus source pins for the wiring the Node test
// runner cannot mount.

import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createHealthRepo } from "./health.ts";
import { createNotesRepo } from "./notes.ts";
import { createShoppingRepo } from "./shopping.ts";
import { openBaselineStore } from "./sync/testSchema.ts";
import { createTasksRepo } from "./tasks.ts";
import { createTrashRepo } from "./trash.ts";

const read = (rel: string) =>
  readFileSync(new URL(rel, import.meta.url), "utf8");

test("Notes edit, pin, archive and delete-to-Trash work through the shared repos on real SQLite", async () => {
  const { driver } = openBaselineStore();
  const trash = createTrashRepo(driver);
  const notes = createNotesRepo(driver, trash);

  const id = await notes.createNote({ title: "Market list", content: "milk" });
  await notes.updateNote(id, { title: "Market", content: "milk and rice" });
  let note = await notes.getNote(id);
  assert.equal(note?.title, "Market");
  assert.equal(note?.content, "milk and rice");

  await notes.setPinned(id, true);
  await notes.setArchived(id, true);
  note = await notes.getNote(id);
  assert.equal(note?.pinned, 1);
  assert.equal(note?.archived, 1);
  assert.equal(
    (await notes.listNotes()).some((row) => row.id === id),
    false,
    "an archived note leaves the default browse list",
  );

  await notes.setArchived(id, false);
  await notes.setPinned(id, false);
  note = await notes.getNote(id);
  assert.equal(note?.pinned, 0);
  assert.equal(note?.archived, 0);

  await notes.deleteNote(id);
  const trashed = (await trash.list()).find(
    (item) => item.entity_type === "note" && item.title === "Market",
  );
  assert.ok(trashed, "the note is in Trash, restorable");
  assert.equal(await notes.getNote(id), undefined);

  await trash.restore(trashed.id);
  const restored = await notes.getNote(id);
  assert.equal(restored?.title, "Market");
  assert.equal(restored?.content, "milk and rice");
});

test("the phone's task completion rolls a repeating task forward and reopens the desktop way", async () => {
  const { driver } = openBaselineStore();
  const trash = createTrashRepo(driver);
  const tasks = createTasksRepo(driver, trash);

  const repeatId = await tasks.createTask({
    title: "Water plants",
    dueDate: "2026-12-17",
    repeat: "daily",
  });
  await tasks.completeTask(repeatId, "2026-12-15");
  let repeatTask = await tasks.getTask(repeatId);
  assert.equal(repeatTask?.due_date, "2026-12-18");
  assert.equal(
    repeatTask?.done,
    0,
    "a repeating task stays open instead of closing",
  );

  await tasks.updateTask(repeatId, {
    title: "Water the plants",
    dueDate: "2026-12-20",
    repeat: "weekly",
    note: "back row too",
  });
  repeatTask = await tasks.getTask(repeatId);
  assert.equal(repeatTask?.title, "Water the plants");
  assert.equal(repeatTask?.due_date, "2026-12-20");
  assert.equal(repeatTask?.repeat, "weekly");
  assert.equal(repeatTask?.note, "back row too");

  const onceId = await tasks.createTask({ title: "Call the shop" });
  await tasks.completeTask(onceId, "2026-12-17");
  assert.equal((await tasks.getTask(onceId))?.done, 1);
  await tasks.toggleTask(onceId, false);
  assert.equal((await tasks.getTask(onceId))?.done, 0);

  await tasks.deleteTask(repeatId);
  const trashed = (await trash.list()).find(
    (item) => item.entity_type === "task" && item.title === "Water the plants",
  );
  assert.ok(trashed, "deleted task goes to Trash");
  assert.equal(await tasks.getTask(repeatId), undefined);
  await tasks.getTask(repeatId);
  await trash.restore(trashed.id);
  assert.equal((await tasks.getTask(repeatId))?.note, "back row too");
});

test("task editor and reminder editor write new fields on real SQLite", async () => {
  const { driver } = openBaselineStore();
  const tasks = createTasksRepo(driver);

  const taskId = await tasks.createTask({
    title: "Draft",
    dueDate: "2026-12-17",
  });
  await tasks.updateTask(taskId, {
    title: "Final",
    dueDate: null,
    repeat: "monthly",
    note: "checked",
  });
  const task = await tasks.getTask(taskId);
  assert.equal(task?.title, "Final");
  assert.equal(task?.due_date, null);
  assert.equal(task?.repeat, "monthly");
  assert.equal(task?.note, "checked");

  const reminderId = await tasks.createReminder({
    title: "Take medicine",
    remindAt: "2026-12-18T08:00",
    repeat: "daily",
    note: "",
  });
  await tasks.updateReminder(reminderId, {
    title: "Take tablets",
    remindAt: "2026-12-19T09:30",
    repeat: "weekly",
    note: "",
  });
  const pending = await tasks.listReminders(false);
  const edited = pending.find((row) => row.id === reminderId);
  assert.equal(edited?.title, "Take tablets");
  assert.equal(edited?.remind_at, "2026-12-19T09:30");
  assert.equal(edited?.repeat, "weekly");
  assert.equal(edited?.fired, 0);

  await tasks.deleteReminder(reminderId);
  assert.equal(
    (await tasks.listReminders(true)).some((row) => row.id === reminderId),
    false,
  );
});

test("shopping rename, delete item and delete list use the shared repo", async () => {
  const { driver } = openBaselineStore();
  const shopping = createShoppingRepo(driver);

  const listId = await shopping.createList("Market");
  await shopping.renameList(listId, "Weekend market");
  const lists = await shopping.listLists();
  assert.equal(
    lists.find((list) => list.id === listId)?.name,
    "Weekend market",
  );

  const itemId = await shopping.addItem(listId, "Milk");
  await shopping.addItem(listId, "Rice");
  await shopping.deleteItem(itemId);
  const items = await shopping.listItems(listId);
  assert.deepEqual(
    items.map((item) => item.text),
    ["Rice"],
  );

  await shopping.deleteList(listId);
  assert.equal(
    (await shopping.listLists()).some((list) => list.id === listId),
    false,
    "the shared shopping repo deletes the list and its items",
  );
  assert.equal((await shopping.listItems(listId)).length, 0);
});

test("health entry delete and Trash restore/permanent delete work on real SQLite", async () => {
  const { db, driver } = openBaselineStore();
  const health = createHealthRepo(driver);
  const uid = await health.addHealthEntry({
    date: "2026-12-17",
    kind: "symptom",
    note: "headache",
  });
  assert.equal((await health.healthEntriesForDay("2026-12-17")).length, 1);
  await health.removeHealthEntry(uid);
  assert.equal((await health.healthEntriesForDay("2026-12-17")).length, 0);

  const trash = createTrashRepo(driver);
  const notes = createNotesRepo(driver, trash);
  const id = await notes.createNote({ title: "Throwaway", content: "" });
  await notes.deleteNote(id);
  const item = (await trash.list()).find(
    (row) => row.entity_type === "note" && row.title === "Throwaway",
  );
  assert.ok(item);

  await trash.removePermanently(item.id);
  assert.equal(
    (await trash.list()).some((row) => row.id === item.id),
    false,
    "permanent delete removes the Trash row",
  );
  const left = db
    .prepare("SELECT COUNT(*) AS n FROM notes WHERE id = ?")
    .get(id) as { n: number };
  assert.equal(left.n, 0);
});

// ---------------------------------------------------------------------------
// Source pins for the wiring `node --test` cannot mount
// ---------------------------------------------------------------------------

test("the phone Tasks screen completes through completeTask, never toggleTask(true)", () => {
  const tasks = read("../components/mobile/tasks.tsx");
  assert.match(tasks, /tasksRepo\.completeTask\(task\.id, todayLocal\(\)\)/);
  assert.match(tasks, /tasksRepo\.toggleTask\(task\.id, false\)/);
  assert.doesNotMatch(
    tasks,
    /tasksRepo\.toggleTask\([^)]*,\s*true\)/,
    "a repeating task must not be closed with toggleTask(true)",
  );
  assert.match(tasks, /tasksRepo\.updateTask\(/);
  assert.match(tasks, /tasksRepo\.deleteTask\(/);
});

test("the phone screens offer the new edit/delete controls", () => {
  const notes = read("../components/mobile/notes.tsx");
  for (const call of [
    "notesRepo.updateNote(",
    "notesRepo.deleteNote(",
    "notesRepo.setPinned(",
    "notesRepo.setArchived(",
  ]) {
    assert.ok(notes.includes(call), call);
  }
  assert.match(notes, /onClick=\{\(\) => onOpenNote\(note\.id\)\}/);

  const shopping = read("../components/mobile/shopping.tsx");
  for (const call of [
    "shoppingRepo.renameList(",
    "shoppingRepo.deleteList(",
    "shoppingRepo.deleteItem(",
  ]) {
    assert.ok(shopping.includes(call), call);
  }

  const health = read("../components/mobile/health.tsx");
  assert.match(health, /healthRepo\.removeHealthEntry\(/);
  assert.match(health, /mobile\.health\.medsSyncNote/);
  assert.match(health, /mobile\.health\.medsSyncHint/);

  const reminders = read("../components/mobile/reminders.tsx");
  assert.match(reminders, /tasksRepo\.updateReminder\(/);
  assert.match(reminders, /tasksRepo\.deleteReminder\(/);
});

test("the phone Trash screen restores and permanently deletes through the repo", () => {
  const trash = read("../components/mobile/trash.tsx");
  assert.match(trash, /trashRepo\.list\(/);
  assert.match(trash, /trashRepo\.restore\(/);
  assert.match(trash, /trashRepo\.removePermanently\(/);
  assert.match(trash, /<ConfirmButton/);
  assert.match(trash, /mobile\.trash\.deviceOnly/);
  assert.match(trash, /mobile\.trash\.deviceOnly/);
});

test("the phone search screen offers filters and tappable results", () => {
  const search = read("../components/mobile/search.tsx");
  assert.match(search, /<select/);
  assert.match(search, /MOBILE_SEARCH_TYPES\.map/);
  assert.match(search, /onClick=\{\(\) => onOpenResult\?\.\(result\)\}/);
  assert.match(search, /search\.from/);
  assert.match(search, /search\.through/);
  assert.match(search, /search\.includeInactive/);
  const shell = read("../components/MobileShell.tsx");
  assert.match(shell, /routeForSearchResult\(result\)/);
});
