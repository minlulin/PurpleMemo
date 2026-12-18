// Mobile parity batch P3: money writes newly reachable from the phone, over
// the shared repos on real SQLite, plus the pure habit month grid and source
// pins that the screens call those shared paths.

import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createBudgetRepo, monthSummaryDisplay } from "./budget.ts";
import { createBusinessRepo } from "./business.ts";
import { createHabitsRepo } from "./habits.ts";
import { isMessageKeyError } from "./i18n.ts";
import { createLoansRepo } from "./loans.ts";
import { habitMonthGrid } from "./mobileHabits.ts";
import { openBaselineStore } from "./sync/testSchema.ts";

const read = (path: string) =>
  readFileSync(new URL(path, import.meta.url), "utf8");

test("entry edit and delete change day and month totals over the shared repo", async () => {
  const { driver } = openBaselineStore();
  const budget = createBudgetRepo(driver);
  const walletId = await budget.createWallet("P3 Edit Wallet", "cash", 100_000);
  const expenseCat = await budget.createExpenseCategory("P3 Edit Expense");
  const incomeCat = await budget.createIncomeCategory("P3 Edit Income");
  const date = "2026-12-10";

  const expenseId = await budget.createExpenseEntry({
    amountCents: 12_000,
    categoryId: expenseCat,
    walletId,
    entryDate: date,
    note: "first",
  });
  await budget.createIncomeEntry({
    amountCents: 30_000,
    categoryId: incomeCat,
    walletId,
    entryDate: date,
    note: "pay",
  });

  let totals = await budget.dayTotals(date);
  assert.deepEqual(totals, { incomeCents: 30_000, expenseCents: 12_000 });

  await budget.updateExpenseEntry(expenseId, {
    amountCents: 15_000,
    note: "corrected",
  });
  totals = await budget.dayTotals(date);
  assert.deepEqual(totals, { incomeCents: 30_000, expenseCents: 15_000 });
  const dayRows = await budget.listDayEntries(date);
  assert.equal(dayRows.length, 2);
  assert.equal(dayRows.find((r) => r.kind === "expense")?.note, "corrected");

  const month = await budget.monthlySummary("2026-12");
  const display = monthSummaryDisplay(
    month,
    await budget.listIncomeCategories(),
    await budget.listExpenseCategories(),
  );
  assert.equal(display.incomeCents, 30_000);
  assert.equal(display.expenseCents, 15_000);
  assert.equal(display.netCents, 15_000);

  await budget.deleteExpenseEntry(expenseId);
  totals = await budget.dayTotals(date);
  assert.deepEqual(totals, { incomeCents: 30_000, expenseCents: 0 });
  const balances = await budget.listWalletBalances();
  assert.equal(
    balances.find((w) => w.id === walletId)?.balanceCents,
    100_000 + 30_000,
  );
});

test("transfer write is one batch: transfer row, fee expense row and both wallet balances", async () => {
  const { driver } = openBaselineStore();
  const budget = createBudgetRepo(driver);
  const from = await budget.createWallet("P3 From", "cash", 100_000);
  const to = await budget.createWallet("P3 To", "mobile", 5_000);
  const feeCat = await budget.createExpenseCategory("P3 Fee Cat");

  const before = new Map(
    (await budget.listWalletBalances()).map((w) => [w.id, w.balanceCents]),
  );
  await budget.createTransfer({
    fromWalletId: from,
    toWalletId: to,
    amountCents: 20_000,
    feeCents: 500,
    feeCategoryId: feeCat,
    transferDate: "2026-12-11",
    note: "move",
  });

  const transfers = await budget.listTransfers();
  assert.equal(transfers.length, 1);
  assert.equal(transfers[0]?.amount_cents, 20_000);
  assert.equal(transfers[0]?.fee_cents, 500);
  assert.equal(transfers[0]?.fee_category_id, feeCat);

  const feeRows = await budget.listDayEntries("2026-12-11");
  const feeRow = feeRows.find(
    (r) => r.kind === "expense" && r.category_id === feeCat,
  );
  assert.ok(feeRow, "the fee is written as an expense row in the same batch");
  assert.equal(feeRow?.amount_cents, 500);
  assert.equal(feeRow?.wallet_id, from);

  const after = new Map(
    (await budget.listWalletBalances()).map((w) => [w.id, w.balanceCents]),
  );
  assert.equal(after.get(from), (before.get(from) ?? 0) - 20_000 - 500);
  assert.equal(after.get(to), (before.get(to) ?? 0) + 20_000);

  // Refusals write nothing and keep their keyed messages.
  const countRows = async (table: string) =>
    (await driver.query<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`))[0]
      ?.n ?? 0;
  const transferCount = await countRows("transfers");
  const expenseCount = await countRows("expense_entries");
  await assert.rejects(
    () =>
      budget.createTransfer({
        fromWalletId: from,
        toWalletId: from,
        amountCents: 1_000,
        transferDate: "2026-12-11",
      }),
    (e: unknown) =>
      isMessageKeyError(e) && e.messageKey === "refusal.transferSameWallet",
  );
  await assert.rejects(
    () =>
      budget.createTransfer({
        fromWalletId: from,
        toWalletId: to,
        amountCents: 1_000,
        feeCents: 100,
        transferDate: "2026-12-11",
      }),
    (e: unknown) =>
      isMessageKeyError(e) &&
      e.messageKey === "budget.transferFeeNeedsCategory",
  );
  assert.equal(await countRows("transfers"), transferCount);
  assert.equal(await countRows("expense_entries"), expenseCount);
});

test("loan repayment caps at the remaining balance, and edit/delete and note work", async () => {
  const { driver } = openBaselineStore();
  const loans = createLoansRepo(driver);
  const id = await loans.createLoan({
    counterparty: "P3 Borrower",
    direction: "lent",
    amountCents: 10_000,
    note: "initial",
  });

  assert.equal(await loans.recordRepayment(id, 6_000), 6_000);
  assert.equal(
    await loans.recordRepayment(id, 9_000),
    4_000,
    "capped at the rest",
  );
  assert.equal(
    await loans.recordRepayment(id, 1_000),
    0,
    "nothing left to apply",
  );

  let row = (await loans.listLoansWithState("2026-12-17")).find(
    (l) => l.id === id,
  );
  assert.equal(row?.repaid_cents, 10_000);
  assert.equal(row?.state, "closed");

  await loans.updateLoan(id, { note: "updated note" });
  row = (await loans.listLoansWithState("2026-12-17")).find((l) => l.id === id);
  assert.equal(row?.note, "updated note");

  await assert.rejects(
    () => loans.updateLoan(id, { amountCents: 5_000 }),
    (e: unknown) =>
      isMessageKeyError(e) && e.messageKey === "refusal.totalBelowRepaid",
  );

  await loans.deleteLoan(id);
  assert.equal(
    (await loans.listLoansWithState("2026-12-17")).some((l) => l.id === id),
    false,
  );
});

test("job payment reaches Paid and writes the Business income exactly once", async () => {
  const { driver } = openBaselineStore();
  const business = createBusinessRepo(driver);
  const budget = createBudgetRepo(driver);
  const walletId = await budget.createWallet("P3 Job Wallet", "cash", 0);
  const shopId = await business.createShop({ name: "P3 Shop", phone: "0911" });
  const jobId = await business.createJob({
    title: "P3 Repair",
    shopId,
    totalCents: 25_000,
    jobDate: "2026-12-12",
  });

  const partial = await business.recordJobPayment({
    jobId,
    amountCents: 10_000,
    walletId,
    date: "2026-12-13",
  });
  assert.deepEqual(partial, { fullyPaid: false, appliedCents: 10_000 });
  assert.equal((await business.listReceivable()).length, 1);
  assert.equal(await business.receivableTotal(), 15_000);

  const full = await business.recordJobPayment({
    jobId,
    amountCents: 20_000,
    walletId,
    date: "2026-12-14",
  });
  assert.deepEqual(full, { fullyPaid: true, appliedCents: 15_000 });
  assert.equal((await business.listReceivable()).length, 0);
  assert.equal(await business.receivableTotal(), 0);
  const paid = await business.listJobs("paid");
  assert.equal(paid.length, 1);
  assert.equal(paid[0]?.paid_cents, 25_000);

  // A second submit for the already-paid job writes no second income row.
  const again = await business.recordJobPayment({
    jobId,
    amountCents: 5_000,
    walletId,
    date: "2026-12-14",
  });
  assert.deepEqual(again, { fullyPaid: true, appliedCents: 0 });

  const income = await driver.query<{ amount_cents: number }>(
    "SELECT amount_cents FROM income_entries WHERE wallet_id = ? ORDER BY id",
    [walletId],
  );
  assert.deepEqual(
    income.map((r) => r.amount_cents),
    [10_000, 15_000],
  );
  const balances = await budget.listWalletBalances();
  assert.equal(balances.find((w) => w.id === walletId)?.balanceCents, 25_000);

  // Job and shop edits and deletes over the shared repo.
  await business.updateJob(jobId, { title: "P3 Repair edited", note: "n" });
  await business.updateShop(shopId, {
    name: "P3 Shop edited",
    address: "Street",
  });
  const jobs = await business.listJobs("paid");
  assert.equal(jobs[0]?.title, "P3 Repair edited");
  assert.equal((await business.listShops())[0]?.name, "P3 Shop edited");
  await business.deleteJob(jobId);
  await business.deleteShop(shopId);
  assert.equal((await business.listJobs("paid")).length, 0);
  assert.equal((await business.listShops()).length, 0);
});

test("habit skip does not break the streak and shows as skipped in the week", async () => {
  const { driver } = openBaselineStore();
  const habits = createHabitsRepo(driver);
  const today = "2026-12-17";
  const id = await habits.createHabit(
    "P3 Habit",
    { kind: "daily", days: [], timesPerWeek: 1 },
    0,
  );
  await habits.toggleLog(id, "2026-12-15");
  await habits.toggleLog(id, "2026-12-16");
  assert.equal(await habits.skipDay(id, today), true);

  const progress = (await habits.habitProgressList(today)).find(
    (p) => p.habit.id === id,
  );
  assert.ok(progress);
  assert.equal(
    progress?.current,
    2,
    "the skip steps over today and keeps the streak",
  );
  assert.equal(progress?.week.at(-1)?.date, today);
  assert.equal(progress?.week.at(-1)?.skipped, true);
  assert.equal(progress?.week.at(-1)?.done, false);

  // Tapping a skipped day again clears the skip.
  assert.equal(await habits.skipDay(id, today), false);
  const after = (await habits.habitProgressList(today)).find(
    (p) => p.habit.id === id,
  );
  assert.equal(after?.week.at(-1)?.skipped, false);
});

test("habitMonthGrid marks done, skipped and missed days from the log rows", async () => {
  const daily = {
    schedule_kind: "daily",
    schedule_days: "",
    weekly_target: null,
  };
  const grid = habitMonthGrid(
    daily,
    ["2026-12-15"],
    ["2026-12-16"],
    "2026-12",
    "2026-12-17",
  );
  const cells = grid.flat().filter((c) => c !== null);
  const byDate = new Map(cells.map((c) => [c?.date, c?.status]));
  assert.equal(byDate.get("2026-12-15"), "done");
  assert.equal(byDate.get("2026-12-16"), "skipped");
  assert.equal(byDate.get("2026-12-14"), "missed");
  assert.equal(byDate.get("2026-12-17"), "none", "today is not missed yet");
  assert.equal(byDate.get("2026-12-18"), "none");

  const weekly = {
    schedule_kind: "weekly",
    schedule_days: "",
    weekly_target: 2,
  };
  const weeklyGrid = habitMonthGrid(
    weekly,
    ["2026-12-14", "2026-12-15"],
    [],
    "2026-12",
    "2026-12-17",
  );
  const weeklyByDate = new Map(
    weeklyGrid
      .flat()
      .filter((c) => c !== null)
      .map((c) => [c?.date, c?.status]),
  );
  assert.equal(
    weeklyByDate.get("2026-12-16"),
    "none",
    "a satisfied week does not mark its unanswered days missed",
  );
  assert.equal(
    weeklyByDate.get("2026-12-11"),
    "missed",
    "an earlier week with too few answers marks the day missed",
  );

  const created = habitMonthGrid(
    { ...daily, created_at: "2026-12-15" },
    ["2026-12-15"],
    [],
    "2026-12",
    "2026-12-17",
  );
  const createdByDate = new Map(
    created
      .flat()
      .filter((c) => c !== null)
      .map((c) => [c?.date, c?.status]),
  );
  assert.equal(
    createdByDate.get("2026-12-14"),
    "none",
    "a day before the habit existed is never missed",
  );
  assert.equal(createdByDate.get("2026-12-16"), "missed");

  const reachable = habitMonthGrid(
    { ...weekly, weekly_target: 3 },
    ["2026-12-14"],
    [],
    "2026-12",
    "2026-12-17",
  );
  const reachableByDate = new Map(
    reachable
      .flat()
      .filter((c) => c !== null)
      .map((c) => [c?.date, c?.status]),
  );
  assert.equal(
    reachableByDate.get("2026-12-15"),
    "none",
    "the current week is not marked missed while the target is reachable",
  );
  assert.equal(reachableByDate.get("2026-12-16"), "none");

  const hopeless = habitMonthGrid(
    { ...weekly, weekly_target: 7 },
    [],
    [],
    "2026-12",
    "2026-12-17",
  );
  const hopelessByDate = new Map(
    hopeless
      .flat()
      .filter((c) => c !== null)
      .map((c) => [c?.date, c?.status]),
  );
  assert.equal(
    hopelessByDate.get("2026-12-16"),
    "missed",
    "an unreachable weekly target still marks past days missed",
  );
});

test("mobile money screens call the shared repo paths, never parallel ledger logic", () => {
  const budget = read("../components/mobile/budget.tsx");
  for (const call of [
    "monthSummaryDisplay(",
    "walletMoneySummary(",
    "budgetRepo.updateExpenseEntry(",
    "budgetRepo.updateIncomeEntry(",
    "budgetRepo.deleteExpenseEntry(",
    "budgetRepo.deleteIncomeEntry(",
    "budgetRepo.createTransfer(",
    "budgetRepo.listTransfers(",
    "budgetRepo.listDayEntries(",
    "budgetRepo.dayTotals(",
  ]) {
    assert.ok(budget.includes(call), `budget.tsx must call ${call}`);
  }
  assert.ok(!budget.includes("INSERT INTO"), "no inline ledger writes");
  assert.match(budget, /amountInputText\(entry\.amount_cents\)/);
  assert.match(budget, /key=\{`expense-\$\{row\.categoryId\}`\}/);
  assert.match(budget, /key=\{`income-\$\{row\.categoryId\}`\}/);
  assert.ok(
    budget.includes("const [refreshVersion, setRefreshVersion] = useState(0)"),
  );
  assert.ok(budget.includes("[displayMonth, refreshVersion]"));
  assert.ok(budget.includes("[selectedId, refreshVersion]"));
  assert.match(budget, /onBudgetChanged\(\(\) => void refreshAll\(\)\)/);
  assert.ok(
    !budget.includes("onChanged={() => void refreshAll()}"),
    "BudgetScreen relies on the budget event, so a write refreshes once",
  );

  const loans = read("../components/mobile/loans.tsx");
  for (const call of [
    "loansRepo.recordRepayment(",
    "loansRepo.updateLoan(",
    "loansRepo.deleteLoan(",
    "mobile.loan.appliedCapped",
  ]) {
    assert.ok(loans.includes(call), `loans.tsx must call ${call}`);
  }

  const business = read("../components/mobile/business.tsx");
  for (const call of [
    "businessRepo.recordJobPayment(",
    "businessRepo.updateJob(",
    "businessRepo.updateShop(",
    "businessRepo.deleteJob(",
    "businessRepo.deleteShop(",
    "businessRepo.listReceivable(",
    "businessRepo.receivableTotal(",
  ]) {
    assert.ok(business.includes(call), `business.tsx must call ${call}`);
  }

  const habits = read("../components/mobile/habits.tsx");
  for (const call of [
    "habitsRepo.skipDay(",
    "habitsRepo.toggleLog(",
    "habitsRepo.logAmount(",
    "habitMonthGrid(",
    "habits.showMonth",
  ]) {
    assert.ok(habits.includes(call), `habits.tsx must call ${call}`);
  }
  assert.match(habits, /!doneToday && \(habitState\.due \|\| skippedToday\)/);
  assert.match(habits, /weekTarget > 0 && !d\.done && !d\.skipped/);
  assert.match(habits, /setWeekAmountFor\(/);
});
