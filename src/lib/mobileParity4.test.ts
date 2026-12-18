// Mobile parity batch P4: Journal, Inbox, Memories and the Vault's phone CRUD,
// over the shared repos on real SQLite, plus source pins for the screens, the
// shared capture dialog on the Android branch, and the phone-local rules.

import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createBudgetRepo } from "./budget.ts";
import { createInboxRepo } from "./inbox.ts";
import { createJournalRepo } from "./journal.ts";
import { createMemoriesRepo } from "./memories.ts";
import { createSettingsRepo } from "./settings.ts";
import { EXCLUDED_MODULE_TABLES } from "./sync/protocol.ts";
import { openBaselineStore } from "./sync/testSchema.ts";
import { createVaultRepo, VAULT_GENERATION_KEY } from "./vault.ts";

const read = (path: string) =>
  readFileSync(new URL(path, import.meta.url), "utf8");

test("journal write, read, month dates and delete over the shared repo", async () => {
  const { driver } = openBaselineStore();
  const journal = createJournalRepo(driver);
  const date = "2026-12-17";

  await journal.upsertEntry(date, "first draft");
  assert.equal((await journal.getEntry(date))?.content, "first draft");

  await journal.upsertEntry(date, "second draft");
  assert.equal((await journal.getEntry(date))?.content, "second draft");
  assert.deepEqual(await journal.datesInMonth("2026-12"), [date]);

  await journal.deleteEntry(date);
  assert.equal(await journal.getEntry(date), undefined);
  assert.deepEqual(await journal.datesInMonth("2026-12"), []);
});

test("journal_entries and memories stay out of sync", () => {
  assert.ok(EXCLUDED_MODULE_TABLES.includes("journal_entries"));
  assert.ok(EXCLUDED_MODULE_TABLES.includes("memories"));
});

test("inbox conversion is idempotent, including the expense form path", async () => {
  const { driver } = openBaselineStore();
  const inbox = createInboxRepo(driver);
  const budget = createBudgetRepo(driver);

  const noteCapture = await inbox.create("call the bank");
  const first = await inbox.convert(noteCapture, "note");
  const second = await inbox.convert(noteCapture, "note");
  assert.equal(first.type, "note");
  assert.equal(second.id, first.id);
  assert.equal(second.type, first.type);
  assert.equal((await inbox.listOpen()).length, 0);

  const walletId = await budget.createWallet("P4 Inbox Wallet", "cash", 50_000);
  const categoryId = await budget.createExpenseCategory("P4 Inbox Food");
  const expenseCapture = await inbox.create("lunch 3000");
  const form = {
    amountCents: 3_000,
    categoryId,
    walletId,
    entryDate: "2026-12-17",
    note: "lunch",
  };
  const e1 = await inbox.convertExpense(expenseCapture, form);
  const e2 = await inbox.convertExpense(expenseCapture, form);
  assert.equal(e1.type, "expense");
  assert.equal(e2.id, e1.id);
  assert.equal(
    (await budget.listDayEntries("2026-12-17")).filter(
      (entry) => entry.kind === "expense",
    ).length,
    1,
  );
  assert.equal((await inbox.listOpen()).length, 0);
});

test("memories add, edit and delete over the shared repo", async () => {
  const { driver } = openBaselineStore();
  const memories = createMemoriesRepo(driver);
  const id = await memories.createMemory({
    title: "First day",
    memoryDate: "2026-12-17",
    note: "start",
  });
  assert.equal((await memories.getMemory(id))?.title, "First day");
  await memories.updateMemory(id, { title: "First day edited", note: "new" });
  const row = await memories.getMemory(id);
  assert.equal(row?.title, "First day edited");
  assert.equal(row?.note, "new");
  await memories.updateMemory(id, { note: "" });
  assert.equal((await memories.getMemory(id))?.note, "");
  await memories.deleteMemory(id);
  assert.equal(await memories.getMemory(id), undefined);
});

test("phone vault setup, add, edit, delete and password change move the generation", async () => {
  const { driver } = openBaselineStore();
  const vault = createVaultRepo(driver, "mobile");
  const settings = createSettingsRepo(driver);

  assert.equal(await vault.isSetUp(), false);
  await vault.setupVault("old-pass");
  assert.equal(await vault.isSetUp(), true);
  assert.equal(
    JSON.parse((await settings.getRaw(VAULT_GENERATION_KEY)) ?? "null"),
    1,
  );

  const addId = await vault.addItem("Bank", "card digits", "old-pass");
  const keepId = await vault.addItem("Gate", "1234", "old-pass");
  assert.equal(
    (await vault.getItem(addId, "old-pass"))?.plaintext,
    "card digits",
  );
  assert.equal((await vault.listItems()).length, 2);

  await vault.updateItem(
    addId,
    { title: "Bank edited", plaintext: "new digits" },
    "old-pass",
  );
  const edited = await vault.getItem(addId, "old-pass");
  assert.equal(edited?.title, "Bank edited");
  assert.equal(edited?.plaintext, "new digits");

  await vault.deleteItem(keepId);
  assert.equal((await vault.listItems()).length, 1);
  assert.equal(await vault.getItem(keepId, "old-pass"), undefined);

  await vault.unlock("old-pass");
  await vault.changePassword("old-pass", "new-pass");
  assert.equal(
    JSON.parse((await settings.getRaw(VAULT_GENERATION_KEY)) ?? "null"),
    2,
  );
  assert.equal(
    (await vault.getItem(addId, "new-pass"))?.plaintext,
    "new digits",
  );
  await assert.rejects(() => vault.getItem(addId, "old-pass"));
  await vault.lockVault();
});

test("the phone screens call the shared repos and keep phone-local wording", () => {
  const journal = read("../components/mobile/journal.tsx");
  assert.match(journal, /journalRepo\s*\.upsertEntry/);
  assert.match(journal, /journalRepo\s*\.getEntry/);
  assert.match(journal, /journalRepo\s*\.deleteEntry/);
  assert.match(journal, /datesInMonth/);
  assert.match(journal, /buildMonthGrid/);
  assert.match(journal, /mobile\.journal\.localHint/);

  const inbox = read("../components/mobile/inbox.tsx");
  assert.match(inbox, /inboxRepo\s*\.convertExpense/);
  assert.match(inbox, /inboxRepo\.convert\(/);
  assert.match(inbox, /inboxRepo\s*\.deleteItem/);
  assert.match(inbox, /mobile\.inbox\.deleteWhat/);

  const vault = read("../components/mobile/vault.tsx");
  for (const call of [
    "vaultRepo.setupVault",
    "vaultRepo.addItem",
    "vaultRepo.updateItem",
    "vaultRepo.deleteItem",
    "vaultRepo.changePassword",
    "vaultRepo.lockVault",
  ]) {
    assert.ok(vault.includes(call), call);
  }
  assert.match(vault, /mobile\.vault\.setupWarning/);

  const memories = read("../components/mobile/memories.tsx");
  assert.match(memories, /memoriesRepo\s*\.createMemory/);
  assert.match(memories, /memoriesRepo\s*\.updateMemory/);
  assert.match(memories, /memoriesRepo\s*\.deleteMemory/);
  assert.ok(!memories.includes("contactsRepo"));
  assert.ok(!/birthday/i.test(memories));
  assert.match(memories, /mobile\.memories\.localHint/);
});

test("Windows-free source pins: More sheet lists the P4 modules and the Android branch mounts the capture dialog", () => {
  const shell = read("./mobileShell.ts");
  assert.match(shell, /page: "journal"/);
  assert.match(shell, /page: "inbox"/);
  assert.match(shell, /page: "memories"/);

  const app = read("../App.tsx");
  const androidStart = app.indexOf("if (isAndroidPlatform()) {");
  const desktopStart = app.indexOf('<div className="app-shell">', androidStart);
  assert.ok(androidStart > 0 && desktopStart > androidStart);
  const androidBranch = app.slice(androidStart, desktopStart);
  assert.ok(androidBranch.includes("<MobileShell"));
  assert.ok(androidBranch.includes("<CaptureDialog"));
  assert.match(app, /if \(outcome === "capture"\) \{\s*openCapture\(\);/);

  const pairing = read("../components/MobilePairingCard.tsx");
  assert.match(pairing, /mobile\.vault\.pairWarning/);
});
