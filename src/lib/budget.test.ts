import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { DataDriver } from "../data/driver.ts";
import type { MockDriver } from "../data/mock-driver.ts";
import { createMockDriver } from "../data/mock-driver.ts";
import { at, gatedQueryDriver, tick } from "../test-utils.ts";
import {
  bestRule,
  cleanName,
  createBudgetRepo,
  ledgerInsertStatement,
  limitDisplayRows,
  limitStatus,
  monthSummaryDisplay,
  moveTargets,
  nextDueOnOrAfter,
  prospectiveStatus,
  recurringDisplay,
  resolveEntryDate,
  ruleMatches,
  splitProblem,
  splitsTotalCents,
  targetStatuses,
  walkDueCycles,
  yearDisplay,
} from "./budget.ts";
import { onBudgetChanged } from "./budgetEvents.ts";
import { isMessageKeyError } from "./i18n.ts";
import { openSyncStore } from "./sync/testSchema.ts";
import type { CategoryTargetRow } from "./types.ts";

/** Args of the first recorded call to `method` (tests always call it once). */
function argsOf(driver: MockDriver, method: keyof DataDriver): unknown[] {
  const call = driver.callsTo(method)[0];
  assert.ok(call, `expected a ${method} call`);
  return call.args;
}

test("limitStatus: ok under 80%, warn at 80%, exceeded at 100%", () => {
  assert.equal(limitStatus(0, 10_000), "ok");
  assert.equal(limitStatus(7_999, 10_000), "ok");
  assert.equal(limitStatus(8_000, 10_000), "warn");
  assert.equal(limitStatus(9_999, 10_000), "warn");
  assert.equal(limitStatus(10_000, 10_000), "exceeded");
  assert.equal(limitStatus(12_000, 10_000), "exceeded");
  assert.equal(limitStatus(5_000, null), "ok", "no limit set -> always ok");
  assert.equal(limitStatus(5_000, 0), "ok", "zero limit -> ok");
});

test("walletBalanceCents sums opening, entries and transfers for the wallet", async () => {
  // Schema v20's whole arithmetic in one statement: what the wallet was
  // counted at, money in, money out, transfers in, transfers out. A transfer's
  // fee needs no term here — it is an ordinary expense row.
  const driver = createMockDriver({ results: [[{ balance_cents: 23_500 }]] });
  const budget = createBudgetRepo(driver);
  assert.equal(await budget.walletBalanceCents(1), 23_500);
  const [sql, params] = argsOf(driver, "query") as [string, unknown[]];
  assert.match(sql, /opening_balance_cents/);
  assert.match(sql, /SUM\(amount_cents\)/);
  assert.match(sql, /income_entries/);
  assert.match(sql, /expense_entries/);
  assert.match(sql, /FROM transfers\s+WHERE to_wallet_id = \?/);
  assert.match(sql, /FROM transfers\s+WHERE from_wallet_id = \?/);
  assert.deepEqual(params, [1, 1, 1, 1, 1], "one wallet, bound five times");
});

test("a transfer writes its fee as an expense row, beside the transfer", async () => {
  // Five uid lookups — the transfer names three parents, the fee's expense
  // row names its category and its wallet again — then the id read back.
  const driver = createMockDriver({
    results: [
      [{ uid: "wallet-a" }],
      [{ uid: "wallet-b" }],
      [{ uid: "fee-category" }],
      [{ uid: "fee-category" }],
      [{ uid: "wallet-a" }],
      [{ id: 9 }],
    ],
  });
  const budget = createBudgetRepo(driver);
  const id = await budget.createTransfer({
    fromWalletId: 1,
    toWalletId: 2,
    amountCents: 100_000,
    feeCents: 2_000,
    feeCategoryId: 7,
    transferDate: "2026-12-05",
    note: "to cash",
  });
  assert.equal(id, 9);
  const batch = argsOf(driver, "batch")[0] as {
    sql: string;
    params: unknown[];
  }[];
  const transfer = at(batch, 0, "batch");
  assert.match(transfer.sql, /INSERT INTO transfers/);
  assert.deepEqual(transfer.params.slice(1, 7), [
    1,
    2,
    100_000,
    2_000,
    7,
    "2026-12-05",
  ]);
  const fee = at(batch, 1, "batch");
  assert.match(
    fee.sql,
    /INSERT INTO expense_entries/,
    "the fee is an ordinary expense row in the sending wallet",
  );
  assert.equal(fee.params[1], 2_000, "the fee's own amount");
  assert.equal(fee.params[2], 7, "the fee's category");
  assert.equal(fee.params[3], 1, "the sending wallet");
  const ops = batch.filter((statement) =>
    /INSERT INTO sync_outbox/.test(statement.sql),
  );
  assert.equal(
    ops.length,
    2,
    "the transfer and the fee each record their create (§6.1)",
  );
});

test("a transfer with no fee writes only the transfer row", async () => {
  const driver = createMockDriver({
    results: [[{ uid: "wallet-a" }], [{ uid: "wallet-b" }], [{ id: 4 }]],
  });
  const budget = createBudgetRepo(driver);
  await budget.createTransfer({
    fromWalletId: 1,
    toWalletId: 2,
    amountCents: 5_000,
    transferDate: "2026-12-05",
  });
  const batch = argsOf(driver, "batch")[0] as { sql: string }[];
  assert.equal(
    batch.filter((statement) =>
      /INSERT INTO expense_entries/.test(statement.sql),
    ).length,
    0,
    "no fee means no expense row",
  );
});

test("a transfer the ledger could not explain is refused before a write", async () => {
  const cases: {
    what: string;
    input: Parameters<ReturnType<typeof createBudgetRepo>["createTransfer"]>[0];
    message: RegExp;
  }[] = [
    {
      what: "the same wallet twice",
      input: {
        fromWalletId: 1,
        toWalletId: 1,
        amountCents: 5_000,
        transferDate: "2026-12-05",
      },
      message: /two different wallets/,
    },
    {
      what: "a zero amount",
      input: {
        fromWalletId: 1,
        toWalletId: 2,
        amountCents: 0,
        transferDate: "2026-12-05",
      },
      message: /greater than zero/,
    },
    {
      what: "a negative fee",
      input: {
        fromWalletId: 1,
        toWalletId: 2,
        amountCents: 5_000,
        feeCents: -1,
        transferDate: "2026-12-05",
      },
      message: /zero or more/,
    },
    {
      what: "a fee with no category",
      input: {
        fromWalletId: 1,
        toWalletId: 2,
        amountCents: 5_000,
        feeCents: 500,
        transferDate: "2026-12-05",
      },
      message: /needs the expense category/,
    },
    {
      what: "a fee category with no fee",
      input: {
        fromWalletId: 1,
        toWalletId: 2,
        amountCents: 5_000,
        feeCategoryId: 7,
        transferDate: "2026-12-05",
      },
      message: /no fee cannot name/,
    },
  ];
  for (const { what, input, message } of cases) {
    const driver = createMockDriver({ results: [] });
    const budget = createBudgetRepo(driver);
    await assert.rejects(() => budget.createTransfer(input), message, what);
    assert.deepEqual(
      driver.callsTo("batch"),
      [],
      `${what}: nothing may be written`,
    );
  }
});

test("listWalletBalances: every wallet in ONE query, capped only on request", async () => {
  // The per-wallet form above costs one IPC round trip per wallet; the share
  // ticker and the Budget page's first paint both need every balance, and both
  // used to fan out. One grouped statement replaces N of them.
  const driver = createMockDriver({
    results: [
      [
        {
          id: 1,
          name: "Cash",
          kind: "cash",
          opening_balance_cents: 10_000,
          balance_cents: 5_000,
        },
        {
          id: 2,
          name: "Bank",
          kind: "bank",
          opening_balance_cents: 0,
          balance_cents: -1_200,
        },
      ],
    ],
  });
  const budget = createBudgetRepo(driver);
  const rows = await budget.listWalletBalances();
  assert.deepEqual(rows, [
    {
      id: 1,
      name: "Cash",
      kind: "cash",
      openingBalanceCents: 10_000,
      balanceCents: 5_000,
    },
    {
      id: 2,
      name: "Bank",
      kind: "bank",
      openingBalanceCents: 0,
      balanceCents: -1_200,
    },
  ]);
  assert.equal(
    driver.callsTo("query").length,
    1,
    "two wallets must cost one query, not two",
  );
  const [sql, params] = argsOf(driver, "query") as [string, unknown[]];
  assert.match(sql, /SUM\(amount_cents\)/);
  assert.match(
    sql,
    /opening_balance_cents/,
    "the balance starts at the opening",
  );
  assert.match(sql, /FROM transfers/, "transfers move the balance too");
  assert.doesNotMatch(sql, /LIMIT/, "uncapped means no LIMIT clause");
  assert.deepEqual(params, [], "no cap -> no bound parameter");
});

test("listWalletBalances: a cap travels as one bound parameter", async () => {
  const driver = createMockDriver({
    results: [[{ id: 1, name: "Cash", balance_cents: 0 }]],
  });
  const budget = createBudgetRepo(driver);
  await budget.listWalletBalances(20);
  const [sql, params] = argsOf(driver, "query") as [string, unknown[]];
  assert.match(sql, /LIMIT \?/);
  assert.deepEqual(params, [20]);
});

test("createExpenseEntry stores integer cents", async () => {
  // Two uid lookups (category, wallet) then the id read back after the batch.
  const driver = createMockDriver({ results: [[], [], [{ id: 3 }]] });
  const budget = createBudgetRepo(driver);
  const id = await budget.createExpenseEntry({
    amountCents: 1500,
    categoryId: 1,
    walletId: 2,
    entryDate: "2026-10-10",
    note: "lunch",
  });
  assert.equal(id, 3);
  assert.deepEqual(
    driver.callsTo("execute"),
    [],
    "the row and its op share one batch (§6.1), so nothing writes outside it",
  );
  const batch = argsOf(driver, "batch")[0] as {
    sql: string;
    params: unknown[];
  }[];
  const insert = at(batch, 0, "batch");
  assert.match(insert.sql, /INSERT INTO expense_entries/);
  assert.match(
    String(insert.params[0]),
    /^[0-9a-f-]{36}$/,
    "uid is minted here",
  );
  assert.deepEqual(insert.params.slice(1), [
    1500,
    1,
    2,
    "2026-10-10",
    "lunch",
    insert.params[6],
  ]);
  assert.equal(
    batch.filter((statement) => /INSERT INTO sync_outbox/.test(statement.sql))
      .length,
    1,
    "exactly one op records the create",
  );
});

test("a wallet write tells the sidebar the money changed", async () => {
  const driver = createMockDriver({ results: [[{ id: 1 }]] });
  const budget = createBudgetRepo(driver);
  let calls = 0;
  const stop = onBudgetChanged(() => {
    calls += 1;
  });
  try {
    await budget.createWallet("Cash");
  } finally {
    stop();
  }
  assert.equal(calls, 1);
});

test("an entry write tells the sidebar the money changed", async () => {
  const driver = createMockDriver({ results: [[], [], [{ id: 3 }]] });
  const budget = createBudgetRepo(driver);
  let calls = 0;
  const stop = onBudgetChanged(() => {
    calls += 1;
  });
  try {
    await budget.createExpenseEntry({
      amountCents: 1_500,
      categoryId: 1,
      walletId: 2,
      entryDate: "2026-10-10",
    });
  } finally {
    stop();
  }
  assert.equal(calls, 1);
});

test("category writes tell the screen to refresh too", async () => {
  const { driver } = openSyncStore();
  const budget = createBudgetRepo(driver);
  let calls = 0;
  const stop = onBudgetChanged(() => {
    calls += 1;
  });
  try {
    const incomeId = await budget.createIncomeCategory("Notify Income");
    assert.equal(calls, 1);
    await budget.renameIncomeCategory(incomeId, "Notify Income 2");
    assert.equal(calls, 2);
    await budget.deleteIncomeCategory(incomeId);
    assert.equal(calls, 3);
    const expenseId = await budget.createExpenseCategory("Notify Expense");
    assert.equal(calls, 4);
    await budget.renameExpenseCategory(expenseId, "Notify Expense 2");
    assert.equal(calls, 5);
    await budget.deleteExpenseCategory(expenseId);
    assert.equal(calls, 6);
  } finally {
    stop();
  }
});

test("a cleared entry date saves and refreshes against the same local day", async () => {
  const driver = createMockDriver({ results: [[], [], [{ id: 1 }]] });
  const budget = createBudgetRepo(driver);
  const entryDate = resolveEntryDate("", "2026-10-11");

  await budget.createExpenseEntry({
    amountCents: 1500,
    categoryId: 1,
    walletId: 2,
    entryDate,
  });
  await budget.listDayEntries(entryDate);

  const batch = argsOf(driver, "batch")[0] as {
    sql: string;
    params: unknown[];
  }[];
  assert.equal(at(batch, 0, "batch").params[4], "2026-10-11");
  const dayQuery = driver
    .callsTo("query")
    .find((call) => /UNION ALL/.test(String(call.args[0])));
  assert.ok(dayQuery);
  assert.deepEqual(dayQuery.args[1], ["2026-10-11", "2026-10-11"]);
});

test("listDayEntries UNIONs both kinds for the daily view", async () => {
  const driver = createMockDriver();
  const budget = createBudgetRepo(driver);
  await budget.listDayEntries("2026-10-10");
  const [sql, params] = argsOf(driver, "query") as [string, unknown[]];
  assert.match(sql, /UNION ALL/);
  assert.match(sql, /'income' AS kind/);
  assert.match(sql, /'expense' AS kind/);
  assert.deepEqual(params, ["2026-10-10", "2026-10-10"]);
});

test("every money entry point refuses a part-cent amount (M14)", async () => {
  // The UI parses through `parseMMK`, so these are refusals of a caller that
  // skipped it. Each one must fire before a read or a write.
  const driver = createMockDriver();
  const budget = createBudgetRepo(driver);
  await assert.rejects(() => budget.setLimit(3, 12.5), /whole number of cents/);
  await assert.rejects(
    () =>
      budget.createSchedule({
        name: "Rent",
        amountCents: 12.5,
        categoryId: 1,
        walletId: 1,
        dayKind: "monthly",
        dayOfMonth: 1,
        startDate: "2026-11-01",
      }),
    /whole number of cents/,
  );
  await assert.rejects(
    () =>
      budget.createRecurring({
        title: "Internet",
        amountCents: 12.5,
        frequency: "monthly",
        nextDueDate: "2026-11-01",
      }),
    /whole number of cents/,
  );
  await assert.rejects(
    () => budget.updateExpenseEntry(1, { amountCents: 12.5 }),
    /whole number of cents/,
  );
  await assert.rejects(
    () =>
      budget.convertEntry("expense", 1, {
        amountCents: 12.5,
        categoryId: 1,
        walletId: 1,
        entryDate: "2026-11-01",
      }),
    /whole number of cents/,
  );
  assert.deepEqual(driver.callsTo("batch"), [], "nothing written on refusal");
  assert.deepEqual(driver.callsTo("execute"), [], "nothing written on refusal");
});

test("setLimit upserts on category", async () => {
  const driver = createMockDriver();
  const budget = createBudgetRepo(driver);
  await budget.setLimit(3, 500_000);
  const [sql, params] = argsOf(driver, "execute") as [string, unknown[]];
  assert.match(sql, /INSERT INTO expense_limits/);
  assert.match(sql, /ON CONFLICT\(category_id\) DO UPDATE/);
  assert.deepEqual(params, [3, 500_000]);
});

test("occurrencesDue lists due dates oldest first", () => {
  const budget = createBudgetRepo(createMockDriver());
  const rule = { frequency: "monthly" as const, next_due_date: "2026-08-15" };
  assert.deepEqual(budget.occurrencesDue(rule, "2026-10-20"), [
    "2026-08-15",
    "2026-09-15",
    "2026-10-15",
  ]);
  assert.deepEqual(budget.occurrencesDue(rule, "2026-10-14"), [
    "2026-08-15",
    "2026-09-15",
  ]);
});

test("occurrencesDue is hard-capped — never an unbounded loop", () => {
  const budget = createBudgetRepo(createMockDriver());
  const rule = { frequency: "weekly" as const, next_due_date: "2020-01-01" };
  const dates = budget.occurrencesDue(rule, "2026-10-10");
  assert.equal(dates.length, 60);
});

test("markRecurringPaid creates one expense per occurrence + advances due, batched", async () => {
  const driver = createMockDriver({
    results: [
      [
        {
          id: 7,
          frequency: "monthly",
          amount_cents: 9000,
          category_id: 2,
          wallet_id: 3,
          next_due_date: "2026-09-10",
          title: "Net",
          note: "",
        },
      ],
    ],
  });
  const budget = createBudgetRepo(driver);
  const dates = await budget.markRecurringPaid(7, "2026-10-20", {
    categoryId: 5,
    walletId: 6,
  });
  assert.deepEqual(dates, ["2026-09-10", "2026-10-10"]);
  const batch = argsOf(driver, "batch")[0] as {
    sql: string;
    params: unknown[];
  }[];
  const booked = batch.filter((statement) =>
    /INSERT INTO expense_entries/.test(statement.sql),
  );
  assert.equal(booked.length, 2, "one expense per occurrence");
  const firstInsert = booked[0];
  assert.ok(firstInsert);
  const dueUpdate = batch.find((statement) =>
    /UPDATE recurring_payments SET next_due_date/.test(statement.sql),
  );
  assert.ok(dueUpdate);
  assert.equal(
    batch.filter((statement) => /INSERT INTO sync_outbox/.test(statement.sql))
      .length,
    2,
    "each booked entry records its own create op (§6.1)",
  );
  assert.match(firstInsert.sql, /INSERT INTO expense_entries/);
  assert.match(String(firstInsert.params[0]), /^[0-9a-f-]{36}$/);
  assert.deepEqual(firstInsert.params.slice(1), [
    9000,
    2,
    3,
    "2026-09-10",
    "Net",
    firstInsert.params[6],
  ]);
  assert.match(dueUpdate.sql, /UPDATE recurring_payments SET next_due_date/);
  assert.deepEqual(
    dueUpdate.params,
    ["2026-11-10", 7],
    "due advances past the last paid",
  );
});

test("markRecurringPaid falls back for category/wallet when the rule has none", async () => {
  const driver = createMockDriver({
    results: [
      [
        {
          id: 8,
          frequency: "weekly",
          amount_cents: 1000,
          category_id: null,
          wallet_id: null,
          next_due_date: "2026-10-05",
          title: "Bus",
          note: "",
        },
      ],
    ],
  });
  const budget = createBudgetRepo(driver);
  const dates = await budget.markRecurringPaid(8, "2026-10-05", {
    categoryId: 5,
    walletId: 6,
  });
  assert.deepEqual(dates, ["2026-10-05"]);
  const batch = argsOf(driver, "batch")[0] as {
    sql: string;
    params: unknown[];
  }[];
  const insert = at(batch, 0, "batch");
  assert.match(String(insert.params[0]), /^[0-9a-f-]{36}$/);
  assert.deepEqual(insert.params.slice(1), [
    1000,
    5,
    6,
    "2026-10-05",
    "Bus",
    insert.params[6],
  ]);
});

test("markRecurringPaid writes nothing when nothing is due", async () => {
  const driver = createMockDriver({
    results: [
      [
        {
          id: 9,
          frequency: "monthly",
          amount_cents: 1000,
          category_id: 1,
          wallet_id: 1,
          next_due_date: "2026-11-01",
          title: "Future",
          note: "",
        },
      ],
    ],
  });
  const budget = createBudgetRepo(driver);
  const dates = await budget.markRecurringPaid(9, "2026-10-10", {
    categoryId: 5,
    walletId: 6,
  });
  assert.deepEqual(dates, []);
  assert.equal(driver.callsTo("batch").length, 0);
});

test("monthlySummary keeps income/expense categories separate (ids collide)", async () => {
  const driver = createMockDriver({
    results: [
      [{ total: 500_000 }],
      [{ total: 120_000 }],
      [{ category_id: 1, total_cents: 500_000 }], // income cat 1 = "Business"
      [{ category_id: 1, total_cents: 120_000 }], // expense cat 1 = "Food"
    ],
  });
  const budget = createBudgetRepo(driver);
  const summary = await budget.monthlySummary("2026-10");
  assert.equal(summary.incomeCents, 500_000);
  assert.equal(summary.expenseCents, 120_000);
  assert.deepEqual(summary.incomeByCategory, [
    { category_id: 1, total_cents: 500_000 },
  ]);
  assert.deepEqual(summary.expenseByCategory, [
    { category_id: 1, total_cents: 120_000 },
  ]);
});

// `substr(entry_date, 1, 7) = ?` cannot use the date
// index, so the month summaries filter with a half-open range instead. The
// bounds must stay local-date strings; the sub-second 59x is in the audit.
test("monthlySummary filters with an indexed range, not substr", async () => {
  const driver = createMockDriver({
    results: [[{ total: 0 }], [{ total: 0 }], [], []],
  });
  const budget = createBudgetRepo(driver);
  await budget.monthlySummary("2026-10");
  const queries = driver.callsTo("query");
  assert.equal(queries.length, 4);
  for (const call of queries) {
    const [sql, params] = call.args as [string, unknown[]];
    assert.doesNotMatch(sql, /substr\s*\(\s*entry_date/);
    // The window is an index range in every branch (the split query filters
    // the joined entry's date, so the alias sits in front of the column).
    assert.match(sql, /entry_date >= \? AND (e\.)?entry_date < \?/);
    // The category query reads the same indexed window twice — once for the
    // rows without parts and once for their entries' parts.
    assert.deepEqual(params.slice(0, 2), ["2026-10-01", "2026-11-01"]);
  }
});

test("monthlySummary on a malformed month matches no rows", async () => {
  const driver = createMockDriver({
    results: [[{ total: 0 }], [{ total: 0 }], [], []],
  });
  const budget = createBudgetRepo(driver);
  await budget.monthlySummary("2026-13");
  // Empty range (from === to) rather than a scan of the whole table.
  const [, params] = argsOf(driver, "query") as [string, unknown[]];
  assert.equal(params[0], params[1]);
});

test("yearlySummary uses a year range, not substr", async () => {
  const driver = createMockDriver({
    results: [[{ total: 10 }], [{ total: 4 }]],
  });
  const budget = createBudgetRepo(driver);
  const totals = await budget.yearlySummary("2026");
  assert.deepEqual(totals, { incomeCents: 10, expenseCents: 4 });
  const [sql, params] = argsOf(driver, "query") as [string, unknown[]];
  assert.match(sql, /entry_date >= \? AND entry_date < \?/);
  assert.deepEqual(params, ["2026-01-01", "2027-01-01"]);
});

// The Year view used to call monthlySummary 12 times
// (48 statements). One grouped call now returns all twelve buckets.
test("yearSummary returns twelve ordered buckets from four statements", async () => {
  const driver = createMockDriver({
    results: [
      [
        { ym: "2026-01", total: 100 },
        { ym: "2026-03", total: 300 },
      ],
      [{ ym: "2026-03", total: 40 }],
      [
        { ym: "2026-01", category_id: 7, total_cents: 100 },
        { ym: "2026-03", category_id: 8, total_cents: 300 },
      ],
      [{ ym: "2026-03", category_id: 2, total_cents: 40 }],
    ],
  });
  const budget = createBudgetRepo(driver);
  const months = await budget.yearSummary("2026");
  assert.equal(months.length, 12);
  assert.equal(driver.callsTo("query").length, 4);
  assert.equal(months[0]?.incomeCents, 100);
  assert.equal(months[0]?.expenseCents, 0);
  assert.deepEqual(months[0]?.incomeByCategory, [
    { category_id: 7, total_cents: 100 },
  ]);
  assert.equal(months[2]?.incomeCents, 300);
  assert.equal(months[2]?.expenseCents, 40);
  assert.deepEqual(months[2]?.expenseByCategory, [
    { category_id: 2, total_cents: 40 },
  ]);
  // Months with no rows are zeroed, not missing.
  assert.equal(months[11]?.incomeCents, 0);
  assert.deepEqual(months[11]?.incomeByCategory, []);
});

// The Limits view fanned out to one statement per
// category (2N+1 per render). One grouped statement now covers all of them.
test("limitStatuses fetches every category in one statement", async () => {
  const driver = createMockDriver({
    results: [
      [
        { id: 1, limit_cents: 10_000, spent_cents: 9_000 },
        { id: 2, limit_cents: null, spent_cents: 0 },
      ],
    ],
  });
  const budget = createBudgetRepo(driver);
  const statuses = await budget.limitStatuses("2026-10");
  assert.deepEqual(statuses, [
    { categoryId: 1, spentCents: 9_000, limitCents: 10_000 },
    { categoryId: 2, spentCents: 0, limitCents: null },
  ]);
  const calls = driver.callsTo("query");
  assert.equal(calls.length, 1, "one statement, not 2N+1");
  const [sql, params] = argsOf(driver, "query") as [string, unknown[]];
  assert.match(sql, /LEFT JOIN expense_limits/);
  // A split entry's parts replace it, so its row is read only when it has
  // none — one statement, the same numbers as before.
  assert.match(sql, /NOT EXISTS \(SELECT 1 FROM entry_splits/);
  assert.deepEqual(params, [
    "2026-10-01",
    "2026-11-01",
    "2026-10-01",
    "2026-11-01",
  ]);
});

// Five call sites spelled out the ledger INSERT. They
// share one builder now, so `created_at` and the column list cannot drift.
test("ledgerInsertStatement is the one shape for both ledger tables", () => {
  const income = ledgerInsertStatement("income", {
    amountCents: 500,
    categoryId: 3,
    walletId: 4,
    entryDate: "2026-10-20",
    note: "job",
    createdAt: "2026-10-21",
  });
  assert.match(income.sql, /INSERT INTO income_entries/);
  // The uid is minted at creation, so the parameter is checked by shape.
  assert.match(String(income.params[0]), /^[0-9a-f-]{36}$/);
  assert.deepEqual(income.params.slice(1), [
    500,
    3,
    4,
    "2026-10-20",
    "job",
    "2026-10-21",
  ]);
  const expense = ledgerInsertStatement("expense", {
    amountCents: 100,
    categoryId: 1,
    walletId: 2,
    entryDate: "2026-10-20",
  });
  assert.match(expense.sql, /INSERT INTO expense_entries/);
  assert.equal(expense.params[5], "", "note defaults to empty, never NULL");
  assert.match(String(expense.params[6]), /^\d{4}-\d{2}-\d{2}$/);
});

test("updateIncomeEntry writes only the provided fields", async () => {
  const driver = createMockDriver();
  const budget = createBudgetRepo(driver);
  await budget.updateIncomeEntry(4, { note: "bonus" });
  const batch = argsOf(driver, "batch")[0] as {
    sql: string;
    params: unknown[];
  }[];
  const update = at(batch, 0, "batch");
  assert.match(update.sql, /UPDATE income_entries SET note = \? WHERE id = \?/);
  assert.deepEqual(update.params, ["bonus", 4]);
});

test("cleanName trims input and rejects empty/whitespace names", () => {
  assert.equal(cleanName("  Kpay  "), "Kpay");
  assert.equal(cleanName("Wave"), "Wave");
  assert.equal(cleanName(""), null);
  assert.equal(cleanName("   "), null);
});

test("prospectiveStatus warns when a new entry crosses 80%/100%", () => {
  assert.equal(prospectiveStatus(0, 10_000, 7_999), "ok");
  assert.equal(prospectiveStatus(7_500, 10_000, 500), "warn");
  assert.equal(prospectiveStatus(9_500, 10_000, 600), "exceeded");
  assert.equal(prospectiveStatus(0, null, 99_999), "ok", "no limit -> ok");
  assert.equal(
    prospectiveStatus(50_000, 10_000, 1),
    "exceeded",
    "already over",
  );
});

test("monthSummaryDisplay sorts categories by total and labels unknown ids", () => {
  const display = monthSummaryDisplay(
    {
      incomeCents: 20_000,
      expenseCents: 20_500,
      incomeByCategory: [
        { category_id: 1, total_cents: 5_000 },
        { category_id: 2, total_cents: 15_000 },
      ],
      expenseByCategory: [
        { category_id: 1, total_cents: 20_000 },
        { category_id: 9, total_cents: 500 },
      ],
    },
    [
      { id: 2, name: "Business" },
      { id: 1, name: "Salary" },
    ],
    [{ id: 1, name: "Food" }],
  );
  assert.equal(display.netCents, -500);
  assert.deepEqual(display.incomeRows, [
    { categoryId: 2, name: "Business", totalCents: 15_000 },
    { categoryId: 1, name: "Salary", totalCents: 5_000 },
  ]);
  assert.deepEqual(display.expenseRows, [
    { categoryId: 1, name: "Food", totalCents: 20_000 },
    { categoryId: 9, name: "Category #9", totalCents: 500 },
  ]);
});

test("monthSummaryDisplay with no entries yields zeroed display", () => {
  const display = monthSummaryDisplay(
    {
      incomeCents: 0,
      expenseCents: 0,
      incomeByCategory: [],
      expenseByCategory: [],
    },
    [],
    [],
  );
  assert.equal(display.netCents, 0);
  assert.deepEqual(display.incomeRows, []);
  assert.deepEqual(display.expenseRows, []);
});

test("yearDisplay aggregates monthly totals and nets each month", () => {
  const months = Array.from({ length: 12 }, () => ({
    incomeCents: 0,
    expenseCents: 0,
  }));
  months[0] = { incomeCents: 10_000, expenseCents: 4_000 };
  months[11] = { incomeCents: 5_000, expenseCents: 7_000 };
  const d = yearDisplay("2026", months);
  assert.equal(d.totalIncomeCents, 15_000);
  assert.equal(d.totalExpenseCents, 11_000);
  assert.equal(d.netCents, 4_000);
  assert.equal(d.months.length, 12);
  assert.deepEqual(d.months[0], {
    yearMonth: "2026-01",
    incomeCents: 10_000,
    expenseCents: 4_000,
    netCents: 6_000,
  });
  assert.deepEqual(d.months[11], {
    yearMonth: "2026-12",
    incomeCents: 5_000,
    expenseCents: 7_000,
    netCents: -2_000,
  });
});

test("yearDisplay with no entries yields zeroed totals", () => {
  const d = yearDisplay(
    "2026",
    Array.from({ length: 12 }, () => ({ incomeCents: 0, expenseCents: 0 })),
  );
  assert.equal(d.totalIncomeCents, 0);
  assert.equal(d.totalExpenseCents, 0);
  assert.equal(d.netCents, 0);
});

test("limitDisplayRows joins statuses, computes percent, sorts by urgency", () => {
  const rows = limitDisplayRows(
    [
      { id: 1, name: "Food" },
      { id: 2, name: "Transport" },
      { id: 3, name: "Rent" },
    ],
    [
      { categoryId: 1, spentCents: 12_000, limitCents: 10_000 },
      { categoryId: 2, spentCents: 4_000, limitCents: 10_000 },
      { categoryId: 3, spentCents: 1_000, limitCents: null },
    ],
  );
  assert.deepEqual(
    rows.map((r) => r.name),
    ["Food", "Transport", "Rent"],
  );
  assert.equal(rows[0]?.status, "exceeded");
  assert.equal(rows[0]?.percent, 120);
  assert.equal(rows[1]?.status, "ok");
  assert.equal(rows[1]?.percent, 40);
  assert.equal(rows[2]?.limitCents, null);
  assert.equal(rows[2]?.percent, null);
});

test("limitDisplayRows handles categories without status and unknown ids", () => {
  const rows = limitDisplayRows(
    [{ id: 1, name: "Food" }],
    [{ categoryId: 7, spentCents: 500, limitCents: null }],
  );
  assert.deepEqual(
    rows.map((r) => [r.name, r.spentCents, r.status]),
    [
      ["Category #7", 500, "ok"],
      ["Food", 0, "ok"],
    ],
  );
});

test("recurringDisplay reports due occurrences and overdue state", () => {
  const notDue = recurringDisplay(
    { frequency: "monthly", next_due_date: "2026-11-01" },
    "2026-10-10",
  );
  assert.deepEqual(notDue.occurrences, []);
  assert.equal(notDue.overdue, false);

  const dueToday = recurringDisplay(
    { frequency: "weekly", next_due_date: "2026-10-10" },
    "2026-10-10",
  );
  assert.deepEqual(dueToday.occurrences, ["2026-10-10"]);
  assert.equal(dueToday.overdue, false, "due today is due, not overdue");

  const behind = recurringDisplay(
    { frequency: "monthly", next_due_date: "2026-08-01" },
    "2026-10-10",
  );
  assert.deepEqual(behind.occurrences, [
    "2026-08-01",
    "2026-09-01",
    "2026-10-01",
  ]);
  assert.equal(behind.overdue, true);
});

// -- P2-9: rename/delete escape hatches, and recurring edit/delete -----------------

test("renameWallet / renameCategory: one UPDATE, id-scoped", async () => {
  const driver = createMockDriver();
  const budget = createBudgetRepo(driver);
  await budget.renameWallet(2, "Cash");
  await budget.renameExpenseCategory(3, "Food");
  // One batch per rename: the UPDATE, and the op that carries it (§6.1).
  const batches = driver.callsTo("batch");
  const wallet = at(
    at(batches, 0, "batch").args[0] as { sql: string; params: unknown[] }[],
    0,
    "batch",
  );
  assert.equal(wallet.sql, "UPDATE wallets SET name = ? WHERE id = ?");
  assert.deepEqual(wallet.params, ["Cash", 2]);
  const category = at(
    at(batches, 1, "batch").args[0] as { sql: string; params: unknown[] }[],
    0,
    "batch",
  );
  assert.equal(
    category.sql,
    "UPDATE expense_categories SET name = ? WHERE id = ?",
  );
  assert.deepEqual(category.params, ["Food", 3]);
  assert.deepEqual(driver.callsTo("execute"), [], "no write outside the batch");
});

test("deleteWallet: refused while entries reference it, and says how many", async () => {
  // The FKs have no ON DELETE action so SQLite would refuse anyway; this turns
  // that into a sentence the user can act on instead of a constraint error.
  const driver = createMockDriver({ results: [[{ uses: 7 }]] });
  await assert.rejects(
    () => createBudgetRepo(driver).deleteWallet(2),
    /7 entries recorded against it/,
  );
  assert.deepEqual(driver.callsTo("execute"), [], "nothing deleted");
});

test("deleteWallet: singular wording for one entry", async () => {
  const driver = createMockDriver({ results: [[{ uses: 1 }]] });
  await assert.rejects(
    () => createBudgetRepo(driver).deleteWallet(2),
    /1 entry recorded against it/,
  );
});

test("deleteWallet: an unused wallet is deleted", async () => {
  const driver = createMockDriver({ results: [[{ uses: 0 }]] });
  await createBudgetRepo(driver).deleteWallet(2);
  // F1: a recurring rule can be the only row referencing the wallet, and its
  // FK has no ON DELETE action — so the reference is nulled in the SAME batch,
  // ahead of the DELETE. One batch: the two statements commit or roll back as
  // one, and nothing reaches the driver outside it.
  const batch = argsOf(driver, "batch")[0] as {
    sql: string;
    params: unknown[];
  }[];
  assert.equal(
    batch.length,
    3,
    "null the recurring and rule references, then delete",
  );
  assert.equal(
    at(batch, 0, "batch").sql,
    "UPDATE recurring_payments SET wallet_id = NULL WHERE wallet_id = ?",
  );
  assert.deepEqual(at(batch, 0, "batch").params, [2]);
  assert.equal(
    at(batch, 1, "batch").sql,
    "UPDATE entry_rules SET wallet_id = NULL WHERE wallet_id = ?",
  );
  assert.deepEqual(at(batch, 1, "batch").params, [2]);
  assert.equal(at(batch, 2, "batch").sql, "DELETE FROM wallets WHERE id = ?");
  assert.deepEqual(at(batch, 2, "batch").params, [2]);
  assert.deepEqual(driver.callsTo("execute"), [], "no write outside the batch");
});

test("deleteExpenseCategory: refused while in use, allowed when not", async () => {
  const used = createMockDriver({ results: [[{ uses: 3 }]] });
  await assert.rejects(
    () => createBudgetRepo(used).deleteExpenseCategory(3),
    (e: unknown) =>
      isMessageKeyError(e) &&
      e.messageKey === "refusal.expenseCategoryInUse" &&
      e.params.count === 3,
  );
  assert.deepEqual(used.callsTo("execute"), []);
  assert.deepEqual(used.callsTo("batch"), []);

  const unused = createMockDriver({ results: [[{ uses: 0 }]] });
  await createBudgetRepo(unused).deleteExpenseCategory(3);
  // Same F1 shape as `deleteWallet`: recurring rule reference nulled, then the
  // category deleted, in one batch.
  const batch = argsOf(unused, "batch")[0] as {
    sql: string;
    params: unknown[];
  }[];
  assert.equal(batch.length, 2, "null the recurring reference, then delete");
  assert.equal(
    at(batch, 0, "batch").sql,
    "UPDATE recurring_payments SET category_id = NULL WHERE category_id = ?",
  );
  assert.deepEqual(at(batch, 0, "batch").params, [3]);
  assert.equal(
    at(batch, 1, "batch").sql,
    "DELETE FROM expense_categories WHERE id = ?",
  );
  assert.deepEqual(at(batch, 1, "batch").params, [3]);
  assert.deepEqual(unused.callsTo("execute"), [], "no write outside the batch");
});

test("deleteIncomeCategory: same usage rule on the income side", async () => {
  const used = createMockDriver({ results: [[{ uses: 2 }]] });
  await assert.rejects(
    () => createBudgetRepo(used).deleteIncomeCategory(3),
    (e: unknown) =>
      isMessageKeyError(e) &&
      e.messageKey === "refusal.incomeCategoryInUse" &&
      e.params.count === 2,
  );
  const unused = createMockDriver({ results: [[{ uses: 0 }]] });
  await createBudgetRepo(unused).deleteIncomeCategory(3);
  const batch = argsOf(unused, "batch")[0] as {
    sql: string;
    params: unknown[];
  }[];
  assert.equal(
    at(batch, 0, "batch").sql,
    "DELETE FROM income_categories WHERE id = ?",
  );
  assert.deepEqual(at(batch, 0, "batch").params, [3]);
  assert.deepEqual(unused.callsTo("execute"), [], "no write outside the batch");
});

test("expenseCategoryUsage: reported so the UI can explain itself before a click", async () => {
  const driver = createMockDriver({ results: [[{ uses: 5 }]] });
  assert.equal(await createBudgetRepo(driver).expenseCategoryUsage(3), 5);
});

test("updateRecurring: writes only the provided fields", async () => {
  const driver = createMockDriver();
  await createBudgetRepo(driver).updateRecurring(6, {
    title: "Internet",
    frequency: "monthly",
    categoryId: null,
  });
  const call = at(driver.callsTo("execute"), 0, "execute");
  assert.match(
    call.args[0] as string,
    /UPDATE recurring_payments SET title = \?, category_id = \?, frequency = \? WHERE id = \?/,
  );
  assert.deepEqual(call.args[1], ["Internet", null, "monthly", 6]);
});

test("updateRecurring: a non-positive amount is refused before any write", async () => {
  const driver = createMockDriver();
  await assert.rejects(
    () => createBudgetRepo(driver).updateRecurring(6, { amountCents: 0 }),
    /greater than zero/,
  );
  assert.deepEqual(driver.callsTo("execute"), []);
});

test("deleteRecurring: removes the rule, and nothing else", async () => {
  const driver = createMockDriver();
  await createBudgetRepo(driver).deleteRecurring(6);
  const call = at(driver.callsTo("execute"), 0, "execute");
  assert.equal(call.args[0], "DELETE FROM recurring_payments WHERE id = ?");
  assert.deepEqual(call.args[1], [6]);
  assert.deepEqual(driver.callsTo("batch"), []);
});

test("the recurring mutators queue behind an in-flight markRecurringPaid (J3)", async () => {
  // All three share `recurring:${id}` with `markRecurringPaid`: the gate
  // parks the mark mid-read-compute-write, and a pause, an edit, or a
  // delete slipping in there would be clobbered by the mark's stale
  // `advanceDate` — or would let it book occurrences for a deleted rule.
  const rule = {
    id: 7,
    frequency: "monthly",
    amount_cents: 9000,
    category_id: 2,
    wallet_id: 3,
    next_due_date: "2026-09-10",
    title: "Net",
    note: "",
  };
  const base = createMockDriver({ results: [[rule]] });
  const { driver, release } = gatedQueryDriver(base);
  const budget = createBudgetRepo(driver);
  const marking = budget.markRecurringPaid(7, "2026-10-20", {
    categoryId: 5,
    walletId: 6,
  });
  await tick();
  const edits = Promise.all([
    budget.setRecurringActive(7, false),
    budget.updateRecurring(7, { note: "edited" }),
    budget.deleteRecurring(7),
  ]);
  await tick();
  assert.equal(
    base.callsTo("execute").length,
    0,
    "no recurring mutator may write while markRecurringPaid holds recurring:7",
  );
  release();
  await Promise.all([marking, edits]);
  assert.equal(base.callsTo("batch").length, 1, "the mark's own batch");
  const writes = base.callsTo("execute").map((call) => call.args[0] as string);
  assert.equal(writes.length, 3, "the three mutators ran, in queue order");
  assert.match(writes[0] ?? "", /UPDATE recurring_payments SET active = \?/);
  assert.match(writes[1] ?? "", /UPDATE recurring_payments SET note = \?/);
  assert.match(writes[2] ?? "", /DELETE FROM recurring_payments/);
});

test("convertEntry: the delete and the insert are ONE batch, in that order", async () => {
  // The whole point of the method. `db::batch` is a single transaction, so the
  // entry is never briefly absent from the day's totals and never momentarily
  // present in both tables — either would show a total that is wrong, which is
  // the one thing a money ledger may not do. Two separate calls would allow an
  // INSERT that succeeded beside a failed DELETE, which double-counts.
  const driver = createMockDriver();
  await createBudgetRepo(driver).convertEntry("income", 7, {
    amountCents: 12_000,
    categoryId: 2,
    walletId: 1,
    entryDate: "2026-10-17",
    note: "moved by mistake",
  });
  assert.deepEqual(
    driver.callsTo("execute"),
    [],
    "no statement outside the batch",
  );
  const batch = at(driver.callsTo("batch"), 0, "batch");
  const statements = batch.args[0] as { sql: string; params: unknown[] }[];
  assert.equal(
    statements.filter((statement) =>
      /INSERT INTO expense_entries/.test(statement.sql),
    ).length,
    1,
    "one replacement row",
  );
  assert.equal(statements[0]?.sql, "DELETE FROM income_entries WHERE id = ?");
  assert.deepEqual(statements[0]?.params, [7]);
  const replacement = statements[1];
  assert.ok(replacement);
  assert.match(
    replacement.sql,
    /INSERT INTO expense_entries \(uid, amount_cents, category_id, wallet_id, entry_date, note, created_at\)/,
  );
  assert.match(
    String(replacement.params[0]),
    /^[0-9a-f-]{36}$/,
    "the replacement is a new record, with an identity of its own",
  );
  assert.deepEqual(replacement.params.slice(1, 6), [
    12_000,
    2,
    1,
    "2026-10-17",
    "moved by mistake",
  ]);
  // The stamp is the replacement's own — a conversion is a new row, not the old
  // one relabelled — and it is a local `yyyy-mm-dd`, never a UTC ISO string.
  const stamp = replacement.params[6];
  assert.match(
    String(stamp),
    /^\d{4}-\d{2}-\d{2}$/,
    `created_at must be a local date, got ${String(stamp)}`,
  );
});

test("convertEntry: the other direction moves expense -> income", async () => {
  const driver = createMockDriver();
  await createBudgetRepo(driver).convertEntry("expense", 4, {
    amountCents: 1000,
    categoryId: 3,
    walletId: 1,
    entryDate: "2026-10-17",
    note: "",
  });
  const statements = at(driver.callsTo("batch"), 0, "batch").args[0] as {
    sql: string;
  }[];
  assert.match(statements[0]?.sql ?? "", /DELETE FROM expense_entries/);
  assert.match(statements[1]?.sql ?? "", /INSERT INTO income_entries/);
});

// -- Schema v21: standing bills that DRAFT, never post (D1) -----------------
test("a monthly bill keeps its own day across a short month", () => {
  const rent = {
    day_kind: "monthly" as const,
    day_of_month: 31,
    weekday: null,
  };
  assert.equal(nextDueOnOrAfter(rent, "2026-01-31"), "2026-01-31");
  assert.equal(
    nextDueOnOrAfter(rent, "2026-02-01"),
    "2026-02-28",
    "February clamps to its own last day",
  );
  assert.equal(
    nextDueOnOrAfter(rent, "2026-03-01"),
    "2026-03-31",
    "the 31st comes back after a clamped month",
  );
  assert.equal(
    nextDueOnOrAfter(rent, "2028-02-01"),
    "2028-02-29",
    "a leap February keeps the 29th",
  );
});

test("a weekly bill asks for the next chosen weekday", () => {
  const fridays = {
    day_kind: "weekly" as const,
    day_of_month: null,
    weekday: 5,
  };
  assert.equal(nextDueOnOrAfter(fridays, "2026-12-04"), "2026-12-04");
  assert.equal(
    nextDueOnOrAfter(fridays, "2026-12-05"),
    "2026-12-11",
    "a day past Friday waits for the next one",
  );
});

test("every missed cycle owes one draft, and the schedule moves past them", () => {
  const rent = { day_kind: "monthly" as const, day_of_month: 1, weekday: null };
  const walk = walkDueCycles(rent, "2026-09-01", "2026-12-05");
  assert.deepEqual(walk.occurrences, [
    "2026-09-01",
    "2026-10-01",
    "2026-11-01",
    "2026-12-01",
  ]);
  assert.equal(walk.nextDueDate, "2027-01-01");
});

test("a schedule left alone stops at the cap and resumes exactly there", () => {
  // 2020-01-01 .. 2026-12-05 is 84 monthly cycles: the walk answers with
  // the first five and leaves `next_due_date` on the sixth, so a later open
  // continues where this one stopped instead of skipping money.
  const walk = walkDueCycles(
    { day_kind: "monthly", day_of_month: 1, weekday: null },
    "2020-01-01",
    "2026-12-05",
    null,
    5,
  );
  assert.equal(walk.occurrences.length, 5);
  assert.equal(walk.nextDueDate, "2020-06-01");
});

test("a schedule past its end date stops asking", () => {
  const walk = walkDueCycles(
    { day_kind: "monthly", day_of_month: 1, weekday: null },
    "2026-09-01",
    "2026-12-05",
    "2026-10-31",
  );
  assert.deepEqual(walk.occurrences, ["2026-09-01", "2026-10-01"]);
  assert.equal(walk.nextDueDate, "2026-11-01");
});

/** A real store with one cash wallet and one Rent category, ids 1 and 1. */
function scheduleStore(): ReturnType<typeof openSyncStore> {
  const store = openSyncStore();
  store.db.exec(`
    INSERT INTO wallets (uid, name, created_at, kind, opening_balance_cents)
      VALUES ('wallet-cash', 'Cash', '2026-12-01', 'cash', 0);
    INSERT INTO expense_categories (uid, name, created_at)
      VALUES ('cat-rent', 'Rent', '2026-12-01');
  `);
  return store;
}

function countRows(
  db: ReturnType<typeof openSyncStore>["db"],
  sql: string,
): number {
  const row = db.prepare(sql).get() as { n: number };
  return row.n;
}

async function rentSchedule(
  budget: ReturnType<typeof createBudgetRepo>,
  startDate: string,
): Promise<number> {
  return budget.createSchedule({
    name: "Rent",
    amountCents: 250_000,
    categoryId: 1,
    walletId: 1,
    dayKind: "monthly",
    dayOfMonth: 1,
    startDate,
  });
}

test("opening twice drafts one per missed month and writes no money", async () => {
  const store = scheduleStore();
  const budget = createBudgetRepo(store.driver);
  const id = await rentSchedule(budget, "2026-10-01");
  assert.equal(
    countRows(store.db, "SELECT COUNT(*) AS n FROM expense_entries"),
    0,
    "a schedule never posts money",
  );
  assert.equal(
    await budget.draftDueSchedules("2026-12-05"),
    3,
    "October, November and December each owe one draft",
  );
  assert.equal(
    countRows(store.db, "SELECT COUNT(*) AS n FROM schedule_drafts"),
    3,
  );
  assert.equal(
    await budget.draftDueSchedules("2026-12-05"),
    0,
    "a second open on the same day drafts nothing twice",
  );
  assert.equal(
    countRows(store.db, "SELECT COUNT(*) AS n FROM schedule_drafts"),
    3,
  );
  const sched = store.db
    .prepare("SELECT next_due_date FROM schedules WHERE id = ?")
    .get(id) as { next_due_date: string };
  assert.equal(sched.next_due_date, "2027-01-01");
  assert.equal(
    countRows(store.db, "SELECT COUNT(*) AS n FROM expense_entries"),
    0,
    "drafting still writes no money",
  );
});

test("approving a draft writes its expense row once, and only once", async () => {
  const store = scheduleStore();
  const budget = createBudgetRepo(store.driver);
  await rentSchedule(budget, "2026-12-01");
  await budget.draftDueSchedules("2026-12-05");
  const pending = await budget.listPendingDrafts();
  assert.equal(pending.length, 1);
  const draft = pending[0];
  assert.ok(draft);
  assert.equal(draft.schedule_name, "Rent");
  await budget.approveDraft(draft.id);
  const entries = store.db
    .prepare("SELECT amount_cents, entry_date, note FROM expense_entries")
    .all() as { amount_cents: number; entry_date: string; note: string }[];
  assert.equal(entries.length, 1);
  assert.equal(entries[0]?.amount_cents, 250_000);
  assert.equal(entries[0]?.entry_date, "2026-12-01");
  const settled = store.db
    .prepare("SELECT status, entry_uid FROM schedule_drafts WHERE id = ?")
    .get(draft.id) as { status: string; entry_uid: string | null };
  assert.equal(settled.status, "approved");
  assert.ok(settled.entry_uid, "the draft names the entry it wrote");
  await budget.approveDraft(draft.id);
  assert.equal(
    countRows(store.db, "SELECT COUNT(*) AS n FROM expense_entries"),
    1,
    "approving twice writes money once",
  );
});

test("a skip dismisses a draft without writing money", async () => {
  const store = scheduleStore();
  const budget = createBudgetRepo(store.driver);
  await rentSchedule(budget, "2026-12-01");
  await budget.draftDueSchedules("2026-12-05");
  const [draft] = await budget.listPendingDrafts();
  assert.ok(draft);
  await budget.skipDraft(draft.id);
  assert.deepEqual(await budget.listPendingDrafts(), []);
  assert.equal(
    countRows(store.db, "SELECT COUNT(*) AS n FROM expense_entries"),
    0,
    "skipping writes no money",
  );
});

test("a drafted amount can be corrected before it is approved", async () => {
  const store = scheduleStore();
  const budget = createBudgetRepo(store.driver);
  await rentSchedule(budget, "2026-12-01");
  await budget.draftDueSchedules("2026-12-05");
  const [draft] = await budget.listPendingDrafts();
  assert.ok(draft);
  await budget.updateDraft(draft.id, { amountCents: 260_000 });
  await budget.approveDraft(draft.id);
  const row = store.db
    .prepare("SELECT amount_cents FROM expense_entries")
    .get() as { amount_cents: number };
  assert.equal(
    row.amount_cents,
    260_000,
    "the approval writes the corrected amount",
  );
});

test("a schedule still owing a decision refuses deletion, then deletes", async () => {
  const store = scheduleStore();
  const budget = createBudgetRepo(store.driver);
  const id = await rentSchedule(budget, "2026-12-01");
  await budget.draftDueSchedules("2026-12-05");
  await assert.rejects(
    () => budget.deleteSchedule(id),
    /draft/,
    "a pending draft is a decision the person still has to make",
  );
  const [draft] = await budget.listPendingDrafts();
  assert.ok(draft);
  await budget.skipDraft(draft.id);
  await budget.deleteSchedule(id);
  assert.equal(countRows(store.db, "SELECT COUNT(*) AS n FROM schedules"), 0);
});

// -- Schema v22: rules suggest, splits sum (D1: one writer) -----------------
test("a rule matches its phrase regardless of case and spacing", () => {
  const rule = {
    id: 1,
    uid: null,
    match_text: "rent",
    category_id: 1,
    wallet_id: null,
    created_at: "2026-12-02",
  };
  assert.equal(ruleMatches(rule, "Rent December"), true);
  assert.equal(ruleMatches(rule, "paid the RENT"), true);
  assert.equal(ruleMatches(rule, "groceries"), false);
  assert.equal(
    ruleMatches({ ...rule, match_text: "  " }, "anything"),
    false,
    "an empty phrase matches nothing",
  );
});

test("the longest matching rule wins, and a nested phrase beats a shorter one", () => {
  const rent = {
    id: 1,
    uid: null,
    match_text: "rent",
    category_id: 1,
    wallet_id: null,
    created_at: "2026-12-02",
  };
  const kpayRent = { ...rent, id: 2, match_text: "kpay rent" };
  assert.equal(bestRule("kpay rent for march", [rent, kpayRent])?.id, 2);
  assert.equal(bestRule("rent for march", [rent, kpayRent])?.id, 1);
  assert.equal(bestRule("groceries", [rent, kpayRent]), null);
});

test("split parts must be two, positive, and exactly the entry total", () => {
  assert.deepEqual(
    splitProblem(30000, [{ categoryId: 1, amountCents: 30000 }]),
    {
      kind: "tooFew",
    },
  );
  assert.deepEqual(
    splitProblem(30000, [
      { categoryId: 1, amountCents: 20000 },
      { categoryId: 2, amountCents: 0 },
    ]),
    { kind: "part" },
    "a zero part is not a part",
  );
  assert.deepEqual(
    splitProblem(30000, [
      { categoryId: 1, amountCents: 20000 },
      { categoryId: 2, amountCents: 5000 },
    ]),
    { kind: "sum", sumCents: 25000 },
  );
  assert.equal(
    splitProblem(30000, [
      { categoryId: 1, amountCents: 20000 },
      { categoryId: 2, amountCents: 10000 },
    ]),
    null,
  );
  assert.equal(
    splitsTotalCents([
      { categoryId: 1, amountCents: 20000 },
      { categoryId: 2, amountCents: 10000 },
    ]),
    30000,
  );
});

test("a split writes its parts with the entry, and reports count them by category", async () => {
  const store = scheduleStore();
  const budget = createBudgetRepo(store.driver);
  store.db.exec(
    "INSERT INTO expense_categories (uid, name, created_at) VALUES ('cat-home', 'Home', '2026-12-01');",
  );
  const id = await budget.createExpenseEntry(
    {
      amountCents: 30_000,
      categoryId: 1,
      walletId: 1,
      entryDate: "2026-12-02",
      note: "market",
    },
    [
      { categoryId: 1, amountCents: 20_000 },
      { categoryId: 2, amountCents: 10_000 },
    ],
  );
  assert.ok(id > 0);
  const parts = store.db
    .prepare(
      "SELECT category_id, amount_cents FROM entry_splits ORDER BY category_id",
    )
    .all() as { category_id: number; amount_cents: number }[];
  assert.deepEqual(
    parts.map((p) => [p.category_id, p.amount_cents]),
    [
      [1, 20_000],
      [2, 10_000],
    ],
  );
  // The parent row names the first part's category, and the month's category
  // report counts the parts instead — once, not twice.
  const totals = await budget.monthlySummary("2026-12");
  assert.equal(
    totals.expenseCents,
    30_000,
    "the month's spending is unchanged",
  );
  assert.deepEqual(
    totals.expenseByCategory
      .map((row) => [row.category_id, row.total_cents])
      .sort((a, b) => Number(a[0]) - Number(b[0])),
    [
      [1, 20_000],
      [2, 10_000],
    ],
  );
  const limits = await budget.limitStatuses("2026-12");
  assert.equal(
    limits.find((row) => row.categoryId === 1)?.spentCents,
    20_000,
    "a share counts in the category it names",
  );
  // The parts cascade away with their entry.
  await budget.deleteExpenseEntry(id);
  assert.equal(
    countRows(store.db, "SELECT COUNT(*) AS n FROM entry_splits"),
    0,
  );
});

test("a rule is stored lowercased and deleted without touching any entry", async () => {
  const store = scheduleStore();
  const budget = createBudgetRepo(store.driver);
  const id = await budget.createRule({
    matchText: "  KPay Rent ",
    categoryId: 1,
    walletId: 1,
  });
  assert.ok(id > 0);
  const rules = await budget.listRules();
  assert.equal(rules.length, 1);
  assert.equal(rules[0]?.match_text, "kpay rent");
  await assert.rejects(
    () => budget.createRule({ matchText: "KPAY RENT", categoryId: 1 }),
    /UNIQUE|unique/,
    "two rules with the same phrase are one suggestion",
  );
  await budget.deleteRule(id);
  assert.deepEqual(await budget.listRules(), []);
  assert.equal(
    countRows(store.db, "SELECT COUNT(*) AS n FROM expense_entries"),
    0,
    "a rule writes no entry",
  );
});

// -- Schema v23: monthly plans, rollover, save-by dates, move money ---------

/** A plans row as the repo reads it, with only the fields a test cares about. */
function targetRow(over: Partial<CategoryTargetRow>): CategoryTargetRow {
  return {
    id: 1,
    uid: "target-1",
    category_id: 1,
    target_cents: null,
    rollover: 0,
    goal_cents: null,
    goal_date: null,
    created_at: "2026-12-01",
    ...over,
  };
}

/** One plan as the month measures it, from the two months' category totals. */
function planOf(
  row: CategoryTargetRow,
  spentCents = 0,
  lastMonthSpentCents = 0,
  todayMonth = "2026-12",
) {
  const status = targetStatuses(
    [row],
    spentCents ? [{ category_id: 1, total_cents: spentCents }] : [],
    lastMonthSpentCents
      ? [{ category_id: 1, total_cents: lastMonthSpentCents }]
      : [],
    todayMonth,
  )[0];
  assert.ok(status);
  return status;
}

test("a plan with rollover carries last month's difference once, never below zero", () => {
  const plan = (target: number, last: number, rollover: boolean) =>
    planOf(
      targetRow({ target_cents: target, rollover: rollover ? 1 : 0 }),
      0,
      last,
    ).planCents;
  // November: plan 1,000, spent 800, so 200 is unspent and carries.
  assert.equal(plan(100_000, 80_000, true), 120_000);
  // November: plan 1,000, spent 1,300, so the 300 overspend reduces December.
  assert.equal(plan(100_000, 130_000, true), 70_000);
  // An overspend never makes the next plan negative.
  assert.equal(plan(100_000, 400_000, true), 0);
  // Rollover off: the plan is the target itself.
  assert.equal(plan(100_000, 80_000, false), 100_000);
  // Only the month before carries: the difference is added once, not
  // compounded through the plan.
  assert.equal(plan(100_000, 100_000, true), 100_000);
  // What is still needed is measured against the carried plan.
  assert.equal(
    planOf(targetRow({ target_cents: 100_000, rollover: 1 }), 45_000, 80_000)
      .neededCents,
    75_000,
  );
  assert.equal(
    planOf(targetRow({ target_cents: 100_000, rollover: 1 }), 150_000, 80_000)
      .neededCents,
    -30_000,
  );
  // A monthly row has no goal amount to report.
  assert.equal(
    planOf(targetRow({ target_cents: 100_000 })).goalMonthlyCents,
    null,
  );
});

test("rollover across the month boundary reads last month's entries", async () => {
  const store = scheduleStore();
  const budget = createBudgetRepo(store.driver);
  await budget.setTarget({
    categoryId: 1,
    targetCents: 100_000,
    rollover: true,
  });
  const [target] = await budget.listTargets();
  assert.ok(target);
  assert.equal(target.rollover, 1, "rollover is stored as the 0/1 flag");
  // November's spending overshoots the plan, so December's plan shrinks.
  await budget.createExpenseEntry({
    amountCents: 130_000,
    categoryId: 1,
    walletId: 1,
    entryDate: "2026-11-20",
  });
  const nov = await budget.monthlySummary("2026-11");
  const dec = await budget.monthlySummary("2026-12");
  const plan = targetStatuses(
    await budget.listTargets(),
    dec.expenseByCategory,
    nov.expenseByCategory,
    "2026-12",
  )[0];
  assert.ok(plan);
  assert.equal(plan.planCents, 70_000);
  // December still needs the rest of the carried plan.
  await budget.createExpenseEntry({
    amountCents: 30_000,
    categoryId: 1,
    walletId: 1,
    entryDate: "2026-12-03",
  });
  const after = await budget.monthlySummary("2026-12");
  const needed = targetStatuses(
    await budget.listTargets(),
    after.expenseByCategory,
    nov.expenseByCategory,
    "2026-12",
  )[0];
  assert.ok(needed);
  assert.equal(needed.neededCents, 40_000);
});

test("a save-by date spreads its amount over the months left, rounded up", () => {
  const goal = (cents: number, date: string, todayMonth: string) =>
    planOf(targetRow({ goal_cents: cents, goal_date: date }), 0, 0, todayMonth);
  // Both months count: December through March is four months of saving.
  assert.equal(goal(300_000, "2027-03-31", "2026-12").planCents, 75_000);
  assert.equal(goal(300_000, "2027-03-31", "2026-12").goalMonthlyCents, 75_000);
  // Rounding up: 25,000.75 a month is not enough, so 25,001 is asked.
  assert.equal(goal(100_003, "2027-03-31", "2026-12").planCents, 25_001);
  // A date this month: the whole amount is due this month.
  assert.equal(goal(50_000, "2026-12-15", "2026-12").planCents, 50_000);
  // A past date: the whole amount is still due now, never fewer months.
  assert.equal(goal(50_000, "2026-11-30", "2026-12").planCents, 50_000);
  // Partial months count whole: November to January is three months.
  assert.equal(goal(99_000, "2027-01-28", "2026-11").planCents, 33_000);
});

test("saving a save-by date replaces the monthly target on one row", async () => {
  const store = scheduleStore();
  const budget = createBudgetRepo(store.driver);
  await budget.setTarget({ categoryId: 1, targetCents: 100_000 });
  // One plan per category: the goal replaces the monthly shape, not adds to it.
  await budget.setTarget({
    categoryId: 1,
    goalCents: 300_000,
    goalDate: "2027-03-31",
  });
  assert.equal(
    countRows(store.db, "SELECT COUNT(*) AS n FROM category_targets"),
    1,
  );
  const [row] = await budget.listTargets();
  assert.ok(row);
  assert.equal(row.target_cents, null, "the monthly shape is cleared");
  assert.equal(row.goal_cents, 300_000);
  assert.equal(row.goal_date, "2027-03-31");
  const summary = await budget.monthlySummary("2026-12");
  const plan = targetStatuses(
    [row],
    summary.expenseByCategory,
    [],
    "2026-12",
  )[0];
  assert.ok(plan);
  assert.equal(plan.planCents, 75_000);
  assert.equal(plan.neededCents, 75_000);
  await budget.deleteTarget(1);
  assert.equal(
    countRows(store.db, "SELECT COUNT(*) AS n FROM category_targets"),
    0,
  );
});

test("moving money between plans conserves the total and writes no entry", async () => {
  assert.deepEqual(moveTargets(100_000, 50_000, 30_000), {
    fromCents: 70_000,
    toCents: 80_000,
  });
  // Refused: nothing to move, the whole plan, or more than the plan.
  assert.equal(moveTargets(100_000, 50_000, 0), null);
  assert.equal(moveTargets(100_000, 50_000, 100_000), null);
  assert.equal(moveTargets(100_000, 50_000, 130_000), null);

  const store = scheduleStore();
  const budget = createBudgetRepo(store.driver);
  store.db.exec(
    "INSERT INTO expense_categories (uid, name, created_at) VALUES ('cat-food', 'Food', '2026-12-01'), ('cat-travel', 'Travel', '2026-12-01');",
  );
  await budget.setTarget({ categoryId: 1, targetCents: 100_000 });
  await budget.setTarget({ categoryId: 2, targetCents: 50_000 });
  const entriesBefore = countRows(
    store.db,
    "SELECT COUNT(*) AS n FROM expense_entries",
  );
  await budget.moveTarget(30_000, 1, 2);
  const plans = new Map(
    (await budget.listTargets()).map((row) => [
      row.category_id,
      row.target_cents,
    ]),
  );
  assert.equal(plans.get(1), 70_000);
  assert.equal(plans.get(2), 80_000);
  assert.equal(
    (plans.get(1) ?? 0) + (plans.get(2) ?? 0),
    150_000,
    "the money moves, it is not created",
  );
  assert.equal(
    countRows(store.db, "SELECT COUNT(*) AS n FROM expense_entries"),
    entriesBefore,
    "moving money writes no entry",
  );
  await assert.rejects(
    () => budget.moveTarget(70_000, 1, 2),
    /plan above zero/,
    "the first plan must stay above zero",
  );
  await assert.rejects(
    () => budget.moveTarget(10_000, 1, 1),
    /two different categories/,
    "one category cannot move to itself",
  );
  await assert.rejects(
    () => budget.moveTarget(10_000, 1, 3),
    /monthly plan/,
    "both categories need a monthly plan",
  );
  await budget.setTarget({
    categoryId: 3,
    goalCents: 30_000,
    goalDate: "2027-06-30",
  });
  await assert.rejects(
    () => budget.moveTarget(10_000, 1, 3),
    /monthly plan/,
    "a save-by date is not a monthly plan",
  );
});
