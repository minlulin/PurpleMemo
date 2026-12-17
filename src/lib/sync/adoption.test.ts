/**
 * C1: first-pairing adoption carries phone-created definitions.
 *
 * Plan decision C1 relies on three existing pieces, chained here end to end
 * over real SQLite: `readLocalRows` reads every `SYNC_TABLES` row, including
 * desktop-owned definitions; `planBootstrap` offers every phone row the
 * desktop does not hold as an upload; and the desktop's `applyStagedUpload`
 * inserts those uploads, without any authority filter. This is a pin only —
 * no sync authority or protocol code changes.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  UploadOutcomeInput,
  UploadTakeResult,
} from "../../data/driver.ts";
import { createBudgetRepo } from "../budget.ts";
import { createHabitsRepo } from "../habits.ts";
import { createHealthRepo } from "../health.ts";
import { planBootstrap } from "./bootstrap.ts";
import { readLocalRows } from "./mobilePairing.ts";
import { applyStagedUpload, type PairingTransport } from "./pairingPanel.ts";
import type { SyncTable } from "./protocol.ts";
import { openBaselineStore } from "./testSchema.ts";

test("phone-created wallet, category, habit and medicine upload at first pairing and land on the desktop with their UIDs", async () => {
  const phone = openBaselineStore();
  const desktop = openBaselineStore();

  // Definitions a phone-only user creates before ever pairing.
  const walletId = await createBudgetRepo(phone.driver).createWallet(
    "Phone Adoption Wallet",
    "cash",
    25_000,
  );
  const categoryId = await createBudgetRepo(phone.driver).createExpenseCategory(
    "Phone Adoption Food",
  );
  await createHabitsRepo(phone.driver).createHabit(
    "Phone Adoption Habit",
    { kind: "daily", days: [], timesPerWeek: 1 },
    0,
  );
  const medicationUid = await createHealthRepo(phone.driver).createMedication({
    name: "Phone Adoption Medicine",
    dose: "1 tablet",
    times: ["08:00"],
    startDate: "",
    endDate: "",
    notes: "",
  });

  const phoneWallet = await phone.driver.query<{ uid: string }>(
    "SELECT uid FROM wallets WHERE id = ?",
    [walletId],
  );
  const phoneCategory = await phone.driver.query<{ uid: string }>(
    "SELECT uid FROM expense_categories WHERE id = ?",
    [categoryId],
  );
  const phoneHabit = await phone.driver.query<{ uid: string }>(
    "SELECT uid FROM habits WHERE name = 'Phone Adoption Habit'",
  );
  assert.ok(phoneWallet[0]?.uid && phoneCategory[0]?.uid && phoneHabit[0]?.uid);
  assert.ok(medicationUid.length > 0);

  const plan = planBootstrap(
    await readLocalRows(desktop.driver),
    await readLocalRows(phone.driver),
  );

  // Every definition the phone created is offered for upload — not filtered
  // out as desktop-owned.
  const uploadedKeys = new Set(
    plan.upload.map((row) => `${row.table}\u0000${row.uid}`),
  );
  for (const [table, uid] of [
    ["wallets", phoneWallet[0].uid],
    ["expense_categories", phoneCategory[0].uid],
    ["habits", phoneHabit[0].uid],
    ["medications", medicationUid],
  ] as const) {
    assert.ok(
      uploadedKeys.has(`${table}\u0000${uid}`),
      `${table} ${uid} must be offered by planBootstrap`,
    );
  }

  // The desktop panel receives the plan's upload as staged ops and applies it.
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
    pairingUploadOutcome: async (input) => {
      outcomes.push(input);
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
  assert.equal(applied?.error, null, "the upload applies without refusal");
  assert.equal(applied?.inserted, plan.upload.length);
  assert.equal(outcomes[0]?.error, null);

  for (const [table, uid] of [
    ["wallets", phoneWallet[0].uid],
    ["expense_categories", phoneCategory[0].uid],
    ["habits", phoneHabit[0].uid],
    ["medications", medicationUid],
  ] as const) {
    const rows = await desktop.driver.query<{ uid: string }>(
      `SELECT uid FROM "${table}" WHERE uid = ?`,
      [uid],
    );
    assert.equal(
      rows.length,
      1,
      `${table} landed on the desktop under the phone's uid`,
    );
  }

  // And the desktop's real repos read the adopted rows by name.
  const wallets = await createBudgetRepo(desktop.driver).listWallets();
  assert.ok(wallets.some((wallet) => wallet.name === "Phone Adoption Wallet"));
  const categories = await createBudgetRepo(
    desktop.driver,
  ).listExpenseCategories();
  assert.ok(
    categories.some((category) => category.name === "Phone Adoption Food"),
  );
  const habits = await createHabitsRepo(desktop.driver).listHabits();
  assert.ok(habits.some((habit) => habit.name === "Phone Adoption Habit"));
  const medications = await createHealthRepo(desktop.driver).listMedications();
  assert.ok(
    medications.some(
      (medication) => medication.name === "Phone Adoption Medicine",
    ),
  );
});
