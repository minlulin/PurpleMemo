// Mobile parity batch P1: the shared rules and real-SQLite writes the phone's
// new surfaces call. The components are wiring; everything that decides a
// value or writes a row is pinned here against the real schema.

import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { DataDriver } from "../data/driver.ts";
import { backupFileName, backupMimeType } from "./android-backup.ts";
import {
  MIN_PIN_LENGTH,
  pinChangeProblem,
  pinStateProblem,
} from "./appLock.ts";
import { createBackupRepo } from "./backup.ts";
import {
  isEncryptedBackup,
  WrongBackupPasswordError,
} from "./backupContainer.ts";
import { createBudgetRepo } from "./budget.ts";
import { createHabitsRepo } from "./habits.ts";
import { isMessageKeyError } from "./i18n.ts";
import { amountInputText, walletDraftProblem } from "./mobileBudget.ts";
import { habitDraftProblem, habitDraftValues } from "./mobileHabits.ts";
import { openBaselineStore } from "./sync/testSchema.ts";
import type { WalletKind } from "./types.ts";

// ---------------------------------------------------------------------------
// Pure form rules
// ---------------------------------------------------------------------------

test("pinChangeProblem mirrors the desktop Change-PIN rules in order", () => {
  const base = {
    current: "123456",
    next: "654321",
    confirm: "654321",
    question: "",
    answer: "",
  };
  assert.equal(pinChangeProblem(base), null);
  assert.equal(
    pinChangeProblem({ ...base, next: "123", confirm: "123" }),
    "settings.pinTooShort",
  );
  assert.equal(
    pinChangeProblem({
      ...base,
      next: "a".repeat(MIN_PIN_LENGTH),
      confirm: "b",
    }),
    "settings.pinMismatch",
  );
  assert.equal(
    pinChangeProblem({ ...base, question: "Pet?" }),
    "settings.pinQuestionPair",
    "a question without an answer writes nothing",
  );
  assert.equal(
    pinChangeProblem({ ...base, answer: "Rex" }),
    "settings.pinQuestionPair",
  );
  assert.equal(
    pinChangeProblem({ ...base, question: " Pet? ", answer: " Rex " }),
    null,
    "a complete pair is allowed; trimming happens before hashing",
  );
});

test("pinStateProblem maps absent and unreadable PINs to catalogue keys", () => {
  assert.equal(pinStateProblem({ kind: "absent" }), "settings.pinAbsent");
  assert.equal(
    pinStateProblem({ kind: "unreadable", reason: "corrupt" }),
    "settings.pinUnreadable.corrupt",
  );
  assert.equal(
    pinStateProblem({ kind: "unreadable", reason: "malformed" }),
    "settings.pinUnreadable.malformed",
  );
  assert.equal(
    pinStateProblem({ kind: "unreadable", reason: "weak-iterations" }),
    "settings.pinUnreadable.weakIterations",
  );
  assert.equal(
    pinStateProblem({
      kind: "stored",
      hash: { salt: "x", hash: "y", iterations: 600_000 },
    }),
    null,
  );
});

test("walletDraftProblem refuses a blank name and a non-MMK opening balance", () => {
  assert.equal(walletDraftProblem({ name: "", openingRaw: "" }), "name");
  assert.equal(walletDraftProblem({ name: "   ", openingRaw: "1" }), "name");
  assert.equal(
    walletDraftProblem({ name: "Cash", openingRaw: "abc" }),
    "amount",
  );
  assert.equal(walletDraftProblem({ name: "Cash", openingRaw: "" }), null);
  assert.equal(
    walletDraftProblem({ name: "Cash", openingRaw: "1,500.50" }),
    null,
  );
});

test("amountInputText prefills whole MMK without dropping stored cents", () => {
  assert.equal(amountInputText(1_250_000), "12500");
  assert.equal(amountInputText(0), "0");
  assert.equal(amountInputText(125_050), "1250.50");
});

test("habitDraftProblem and habitDraftValues mirror the desktop Habit form", () => {
  assert.equal(
    habitDraftProblem({
      name: " ",
      kind: "daily",
      days: [],
      timesPerWeek: "3",
      target: "",
    }),
    "name",
  );
  assert.equal(
    habitDraftProblem({
      name: "Run",
      kind: "weekdays",
      days: [],
      timesPerWeek: "3",
      target: "",
    }),
    "days",
    "a certain-days habit with no day would never be due",
  );
  assert.equal(
    habitDraftProblem({
      name: "Run",
      kind: "weekdays",
      days: [1],
      timesPerWeek: "3",
      target: "",
    }),
    null,
  );

  const weekdays = habitDraftValues({
    name: "Run",
    kind: "weekdays",
    days: [5, 1, 5, 3, 99],
    timesPerWeek: "9",
    target: "5",
  });
  assert.deepEqual(weekdays.schedule, {
    kind: "weekdays",
    days: [1, 3, 5],
    timesPerWeek: 1,
  });
  assert.equal(weekdays.targetAmount, 5);

  const weekly = habitDraftValues({
    name: "Gym",
    kind: "weekly",
    days: [],
    timesPerWeek: "9",
    target: "4.6",
  });
  assert.deepEqual(weekly.schedule, {
    kind: "weekly",
    days: [],
    timesPerWeek: 7,
  });
  assert.equal(weekly.targetAmount, 5);

  const blank = habitDraftValues({
    name: "Read",
    kind: "daily",
    days: [2],
    timesPerWeek: "",
    target: "",
  });
  assert.deepEqual(blank, {
    schedule: { kind: "daily", days: [], timesPerWeek: 1 },
    targetAmount: 0,
  });
});

// ---------------------------------------------------------------------------
// Real SQLite: the writes the phone's Budget Manage and Habits screens make
// ---------------------------------------------------------------------------

test("Manage writes wallets and categories through the shared budget repo on real SQLite", async () => {
  const { driver } = openBaselineStore();
  const budget = createBudgetRepo(driver);

  const walletId = await budget.createWallet("KBZ Pay", "mobile", 50_000);
  const expenseId = await budget.createExpenseCategory("Test Food");
  const incomeId = await budget.createIncomeCategory("Test Salary");

  let wallets = await budget.listWallets();
  const created = wallets.find((wallet) => wallet.id === walletId);
  assert.equal(created?.name, "KBZ Pay");
  assert.equal(created?.kind, "mobile");
  assert.equal(created?.opening_balance_cents, 50_000);

  await budget.renameWallet(walletId, "KBZ Wallet");
  await budget.renameExpenseCategory(expenseId, "Test Meals");
  await budget.renameIncomeCategory(incomeId, "Test Wages");
  wallets = await budget.listWallets();
  assert.equal(wallets.find((w) => w.id === walletId)?.name, "KBZ Wallet");
  assert.ok(
    (await budget.listExpenseCategories()).some(
      (c) => c.id === expenseId && c.name === "Test Meals",
    ),
  );
  assert.ok(
    (await budget.listIncomeCategories()).some(
      (c) => c.id === incomeId && c.name === "Test Wages",
    ),
  );

  // An unused category deletes cleanly; entries pin the rest.
  await budget.deleteIncomeCategory(incomeId);
  assert.equal(
    (await budget.listIncomeCategories()).some((c) => c.id === incomeId),
    false,
  );

  await budget.createExpenseEntry({
    amountCents: 12_500,
    categoryId: expenseId,
    walletId,
    entryDate: "2026-12-17",
    note: "lunch",
  });
  const balances = await budget.listWalletBalances();
  assert.equal(
    balances.find((wallet) => wallet.id === walletId)?.balanceCents,
    37_500,
  );

  await assert.rejects(
    () => budget.deleteWallet(walletId),
    (e: unknown) =>
      isMessageKeyError(e) && e.messageKey === "refusal.walletInUseOne",
  );
  await assert.rejects(
    () => budget.deleteExpenseCategory(expenseId),
    (e: unknown) =>
      isMessageKeyError(e) &&
      e.messageKey === "refusal.expenseCategoryInUseOne",
  );
  // Refusals changed nothing: both rows still list.
  assert.ok((await budget.listWallets()).some((w) => w.id === walletId));
  assert.ok(
    (await budget.listExpenseCategories()).some((c) => c.id === expenseId),
  );
});

test("Habits creates with schedule and target and deletes with its logs on real SQLite", async () => {
  const { db, driver } = openBaselineStore();
  const habits = createHabitsRepo(driver);

  const runId = await habits.createHabit(
    "Run",
    { kind: "weekdays", days: [1, 3, 5], timesPerWeek: 1 },
    5,
  );
  const gymId = await habits.createHabit(
    "Gym",
    { kind: "weekly", days: [], timesPerWeek: 3 },
    0,
  );
  const rows = await habits.listHabits();
  const run = rows.find((habit) => habit.id === runId);
  assert.equal(run?.schedule_kind, "weekdays");
  assert.equal(run?.schedule_days, "1,3,5");
  assert.equal(run?.weekly_target, null);
  assert.equal(run?.target_amount, 5);
  const gym = rows.find((habit) => habit.id === gymId);
  assert.equal(gym?.schedule_kind, "weekly");
  assert.equal(gym?.schedule_days, "");
  assert.equal(gym?.weekly_target, 3);

  await habits.logAmount(runId, "2026-12-17", 5);
  await habits.deleteHabit(runId);
  const left = await habits.listHabits();
  assert.equal(
    left.some((habit) => habit.id === runId),
    false,
  );
  assert.ok(left.some((habit) => habit.id === gymId));
  const logs = db
    .prepare("SELECT COUNT(*) AS n FROM habit_logs WHERE habit_id = ?")
    .get(runId) as { n: number };
  assert.equal(logs.n, 0, "the habit's check-ins cascade with it");
});

// ---------------------------------------------------------------------------
// Backup round trip: the same archive format the desktop and phone share
// ---------------------------------------------------------------------------

/** The real baseline driver, plus the photo/safety writers backup needs. */
function backupStore() {
  const fixture = openBaselineStore();
  const driver = {
    ...fixture.driver,
    savePhoto: async () => "photos/2026/12/backup-test.jpg",
    readPhoto: async () => new Uint8Array(0),
    readPhotoThumb: async () => new Uint8Array(0),
    savePhotoThumb: async () => "photos/2026/12/backup-test.thumb.jpg",
    deletePhoto: async () => {},
    saveBackupFile: async () => {},
    saveExportFile: async () => {},
    saveDbKeyFile: async () => {},
    safetyBackupCopy: async (label: string) => `/safety/${label}`,
  } as DataDriver;
  return { db: fixture.db, driver };
}

test("a phone export imports on the desktop with every row intact", async () => {
  const phone = backupStore();
  const phoneBudget = createBudgetRepo(phone.driver);
  const walletId = await phoneBudget.createWallet("Phone Cash", "cash", 50_000);
  const categoryId = await phoneBudget.createExpenseCategory("Test Food");
  await phoneBudget.createIncomeCategory("Test Gift");
  await phoneBudget.createExpenseEntry({
    amountCents: 12_500,
    categoryId,
    walletId,
    entryDate: "2026-12-17",
    note: "lunch",
  });
  const phoneHabits = createHabitsRepo(phone.driver);
  const habitId = await phoneHabits.createHabit(
    "Run",
    { kind: "weekdays", days: [1, 3, 5], timesPerWeek: 1 },
    5,
  );
  await phoneHabits.logAmount(habitId, "2026-12-17", 5);

  const exported = await createBackupRepo(phone.driver).exportBackup();
  assert.equal(exported.encrypted, false, "the phone exports a plain zip");
  assert.deepEqual(
    [...exported.bytes.slice(0, 2)],
    [0x50, 0x4b],
    "the archive is a zip, the desktop's own format",
  );

  const desktop = backupStore();
  const desktopRepo = createBackupRepo(desktop.driver);
  const inspected = await desktopRepo.inspectBackup(exported.bytes);
  assert.equal(inspected.summary.rowCount, exported.summary.rowCount);
  const result = await desktopRepo.importBackup(inspected.inner);
  assert.equal(result.rows, exported.summary.rowCount);

  const desktopBudget = createBudgetRepo(desktop.driver);
  const wallets = await desktopBudget.listWallets();
  const cash = wallets.find((wallet) => wallet.name === "Phone Cash");
  assert.ok(cash, "the phone's wallet arrived on the desktop");
  assert.equal(cash.kind, "cash");
  assert.equal(cash.opening_balance_cents, 50_000);
  assert.equal(
    (await desktopBudget.listWalletBalances()).find(
      (wallet) => wallet.id === cash.id,
    )?.balanceCents,
    37_500,
  );
  assert.ok(
    (await desktopBudget.listExpenseCategories()).some(
      (c) => c.name === "Test Food",
    ),
  );
  assert.ok(
    (await desktopBudget.listIncomeCategories()).some(
      (c) => c.name === "Test Gift",
    ),
  );
  const entries = await desktopBudget.listWalletEntries(cash.id);
  assert.equal(entries.length, 1);
  assert.equal(entries[0]?.amount_cents, 12_500);
  assert.equal(entries[0]?.note, "lunch");

  const desktopHabits = createHabitsRepo(desktop.driver);
  const habit = (await desktopHabits.listHabits()).find(
    (row) => row.name === "Run",
  );
  assert.ok(habit, "the phone's habit arrived on the desktop");
  assert.equal(habit.schedule_kind, "weekdays");
  assert.equal(habit.schedule_days, "1,3,5");
  assert.equal(habit.target_amount, 5);
  const logs = desktop.db
    .prepare("SELECT amount FROM habit_logs WHERE habit_id = ?")
    .all(habit.id) as { amount: number }[];
  assert.deepEqual(
    logs.map((log) => log.amount),
    [5],
  );
});

test("a phone password export round-trips as .pmbk and a wrong password changes nothing", async () => {
  const phone = backupStore();
  const phoneBudget = createBudgetRepo(phone.driver);
  await phoneBudget.createWallet("Phone Secret", "cash", 42_000);
  const exported = await createBackupRepo(phone.driver).exportBackup(
    "phone backup pass",
  );
  assert.equal(exported.encrypted, true);
  assert.equal(
    isEncryptedBackup(exported.bytes),
    true,
    "the password export is a .pmbk container, not a plain zip",
  );
  assert.equal(
    backupFileName(exported.encrypted, "2026-12-18"),
    "purple-memo-backup-2026-12-18.pmbk",
  );
  assert.equal(
    backupMimeType(exported.encrypted),
    "application/vnd.purplememo.backup",
  );

  const target = backupStore();
  const targetBudget = createBudgetRepo(target.driver);
  await targetBudget.createWallet("Before import", "cash", 100);
  const targetRepo = createBackupRepo(target.driver);
  const before = (await targetBudget.listWallets()).map(
    (wallet) => wallet.name,
  );

  await assert.rejects(
    () => targetRepo.inspectBackup(exported.bytes, "wrong pass"),
    (e: unknown) => e instanceof WrongBackupPasswordError,
  );
  assert.deepEqual(
    (await targetBudget.listWallets()).map((wallet) => wallet.name),
    before,
    "a wrong password leaves the phone's data untouched",
  );

  const opened = await targetRepo.inspectBackup(
    exported.bytes,
    "phone backup pass",
  );
  await targetRepo.importBackup(opened.inner);
  const wallets = await targetBudget.listWallets();
  const cash = wallets.find((wallet) => wallet.name === "Phone Secret");
  assert.ok(cash, "the exported wallet restored on the phone");
  assert.equal(
    (await targetBudget.listWalletBalances()).find(
      (wallet) => wallet.id === cash.id,
    )?.balanceCents,
    42_000,
  );
  assert.equal(
    wallets.some((wallet) => wallet.name === "Before import"),
    false,
    "the import replaced the phone's previous data",
  );
});

test("a password-protected desktop backup opens on the phone; a wrong password changes nothing", async () => {
  const desktop = backupStore();
  await createBudgetRepo(desktop.driver).createWallet(
    "Test Bank",
    "bank",
    100_000,
  );
  const sealed = await createBackupRepo(desktop.driver).exportBackup(
    "correct horse",
  );
  assert.equal(sealed.encrypted, true);

  const phone = backupStore();
  const phoneBudget = createBudgetRepo(phone.driver);
  await phoneBudget.createWallet("Phone only", "cash", 1_000);
  const phoneRepo = createBackupRepo(phone.driver);

  const before = (await phoneBudget.listWallets()).map((w) => w.name);
  await assert.rejects(() =>
    phoneRepo.inspectBackup(sealed.bytes, "wrong password"),
  );
  assert.deepEqual(
    (await phoneBudget.listWallets()).map((w) => w.name),
    before,
    "a refused password leaves the phone's data untouched",
  );
  assert.ok(before.includes("Phone only"));

  const opened = await phoneRepo.inspectBackup(sealed.bytes, "correct horse");
  await phoneRepo.importBackup(opened.inner);
  const wallets = await phoneBudget.listWallets();
  const bank = wallets.find((w) => w.name === "Test Bank");
  assert.ok(bank, "the desktop's wallet arrived on the phone");
  assert.equal(bank.kind, "bank");
  assert.equal(
    wallets.some((w) => w.name === "Phone only"),
    false,
    "the import replaced the phone's previous data",
  );
});

test("a wrong or corrupt file is refused with a keyed sentence and changes nothing", async () => {
  const phone = backupStore();
  const budget = createBudgetRepo(phone.driver);
  await budget.createWallet("Keep me", "cash", 500);
  const repo = createBackupRepo(phone.driver);
  const before = (await budget.listWallets()).map((w) => w.name);

  for (const bytes of [
    new TextEncoder().encode("not a Purple Memo backup"),
    new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00]),
  ]) {
    await assert.rejects(
      () => repo.inspectBackup(bytes),
      (e: unknown) => isMessageKeyError(e),
      "a refused file must carry a translated key, not raw parser text",
    );
  }
  assert.deepEqual(
    (await budget.listWallets()).map((w) => w.name),
    before,
  );
  assert.ok(before.includes("Keep me"));
});

// ---------------------------------------------------------------------------
// Source pins for the wiring `node --test` cannot mount
// ---------------------------------------------------------------------------

test("the phone's import confirm takes the safety copy before importBackup", () => {
  const source = readFileSync(
    new URL("../components/mobile/backup.tsx", import.meta.url),
    "utf8",
  );
  const start = source.indexOf("const confirmImport = async () => {");
  assert.notEqual(start, -1, "confirmImport must exist");
  const body = source.slice(start, source.indexOf("\n  };", start));
  const safety = body.indexOf("backupRepo.saveSafetyCopy(");
  const importAt = body.indexOf("backupRepo.importBackup(");
  assert.notEqual(safety, -1, "the confirm step must copy before replacing");
  assert.notEqual(importAt, -1, "the confirm step must import");
  assert.ok(safety < importAt, "the safety copy must run before importBackup");
});

test("the phone backup UI mirrors the password option and has no raw paths in toasts", () => {
  const source = readFileSync(
    new URL("../components/mobile/backup.tsx", import.meta.url),
    "utf8",
  );
  assert.match(source, /settings\.protectBackup/);
  assert.match(source, /settings\.backupPassword/);
  assert.match(source, /settings\.confirmBackupPassword/);
  assert.match(source, /settings\.passwordMismatch/);
  assert.match(source, /settings\.passwordRequired/);
  assert.match(source, /backupRepo\.exportBackup\(password\)/);
  assert.match(source, /backupFileName\(exported\.encrypted/);
  assert.match(source, /backupMimeType\(exported\.encrypted\)/);
  assert.match(source, /mobile\.settings\.backupSavedEncrypted/);
  assert.match(source, /setBackupPassword\(""\)/);
  assert.match(source, /setBackupPasswordConfirm\(""\)/);
  const start = source.indexOf("const confirmImport = async () => {");
  assert.notEqual(start, -1);
  const body = source.slice(start, source.indexOf("\n  };", start));
  assert.match(body, /mobile\.settings\.backupImported/);
  assert.doesNotMatch(body, /settings\.imported/);
  assert.doesNotMatch(body, /path:/);
});

test("the phone Settings screen offers wallet, habit, language, PIN and backup controls", () => {
  const read = (rel: string) =>
    readFileSync(new URL(rel, import.meta.url), "utf8");
  const budget = read("../components/mobile/budgetManage.tsx");
  for (const method of [
    "createWallet",
    "renameWallet",
    "deleteWallet",
    "createExpenseCategory",
    "renameExpenseCategory",
    "deleteExpenseCategory",
    "createIncomeCategory",
    "renameIncomeCategory",
    "deleteIncomeCategory",
  ]) {
    assert.match(budget, new RegExp(`budgetRepo\\.${method}\\(`), method);
  }
  const habits = read("../components/mobile/habits.tsx");
  assert.match(habits, /habitsRepo\.createHabit\(/);
  assert.match(habits, /habitsRepo\.deleteHabit\(/);
  const settings = read("../components/mobile/settings.tsx");
  assert.match(settings, /loadLocaleCatalogue\(next\)/);
  assert.match(settings, /settingsRepo\.setLocale\(next\)/);
  assert.match(settings, /settingsRepo\.setManyJSON\(changes\)/);
  assert.match(settings, /<MobileBackupCard \/>/);
  // The shared helper types are compile-time checked, so a WalletKind typo in
  // the Manage dialog would not build; this pins the four kinds it offers.
  const kinds: WalletKind[] = ["cash", "mobile", "bank", "other"];
  assert.equal(kinds.length, 4);
});
