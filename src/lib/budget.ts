// Budget Tracker repository. Money is integer cents end to end; wallet
// balance = its opening balance + income entries − expense entries + transfers
// into it − transfers out of it. A transfer's fee is written as its own
// expense row, so it is counted once, by the ledger itself. Expense limits
// warn at 80% and again when exceeded — they never block an entry.
// Recurring payments catch up to a date with a hard cap (never an unbounded
// loop).

import type { BatchStatement, DataDriver } from "../data/driver.ts";
import { notifyBudgetChanged } from "./budgetEvents.ts";
import {
  addDays,
  advanceDate,
  isValidISODate,
  monthRange,
  todayLocal,
  yearRange,
} from "./dates.ts";
import { getLocale, translate } from "./i18n.ts";
import { assertWholeCents } from "./money.ts";
import { createKeyedMutex } from "./mutex.ts";
import { RefusalError } from "./refusal.ts";
import {
  deleteStatements,
  type OutboxEntry,
  outboxStatements,
  readRowId,
  readRowUid,
} from "./sync/store.ts";
import type {
  CategoryTargetRow,
  EntryRuleRow,
  EntrySplitRow,
  ExpenseCategoryRow,
  ExpenseEntryRow,
  ExpenseLimitRow,
  IncomeCategoryRow,
  RecurringFrequency,
  RecurringPaymentRow,
  ScheduleDayKind,
  ScheduleDraftRow,
  ScheduleRow,
  TransferRow,
  WalletKind,
  WalletRow,
} from "./types.ts";
import { newUid } from "./uid.ts";

/** Hard cap on catch-up occurrences per mark-paid call. */
export const CATCHUP_MAX_OCCURRENCES = 60;

/**
 * Trim a user-supplied wallet/category name; empty or whitespace-only input
 * is invalid (`null`) so the UI never creates a nameless row.
 */
export function cleanName(raw: string): string | null {
  const name = raw.trim();
  return name.length > 0 ? name : null;
}

/** Resolve a cleared date input to the supplied local day before saving. */
export function resolveEntryDate(entryDate: string, today: string): string {
  return entryDate || today;
}

export interface EntryInput {
  amountCents: number;
  categoryId: number;
  walletId: number;
  entryDate: string;
  note?: string;
}

/** The two ledger tables. They share one column list on purpose. */
export type LedgerKind = "income" | "expense";

/** A ledger insert, ready for `driver.execute` or a `driver.batch` array. */
export interface LedgerInsert extends BatchStatement {
  /** uid, amount, category, wallet, entry date, note, created_at. */
  params: (string | number)[];
}

/**
 * The single INSERT shape for both ledger tables.
 *
 * Five call sites used to spell this statement out separately (two entry
 * creates, recurring catch-up, job payment, payable payment). A column added to
 * one copy but not the others would silently write defaults, so all of them go
 * through here now.
 *
 * `createdAt` defaults to today's local date; batch callers pass one stamp for
 * every row they write so a multi-row catch-up cannot straddle midnight.
 *
 * The `uid` is minted here, at creation, for the same reason every other
 * creation path mints one (docs/ANDROID_DESIGN.md, UID contract): a ledger row
 * typed on the phone offline must already carry the identity it will sync
 * under. A caller that already has one (a retry, a fixture) may pass it in.
 */
export function ledgerInsertStatement(
  kind: LedgerKind,
  entry: EntryInput & { createdAt?: string; uid?: string },
): LedgerInsert {
  const table = kind === "income" ? "income_entries" : "expense_entries";
  return {
    sql: `INSERT INTO ${table} (uid, amount_cents, category_id, wallet_id, entry_date, note, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
    params: [
      entry.uid ?? newUid(),
      entry.amountCents,
      entry.categoryId,
      entry.walletId,
      entry.entryDate,
      entry.note ?? "",
      entry.createdAt ?? todayLocal(),
    ],
  };
}

/** The synced table a ledger kind writes. */
function ledgerTable(kind: LedgerKind): "income_entries" | "expense_entries" {
  return kind === "income" ? "income_entries" : "expense_entries";
}

/** The category table a ledger kind names. */
function categoryTable(
  kind: LedgerKind,
): "income_categories" | "expense_categories" {
  return kind === "income" ? "income_categories" : "expense_categories";
}

/**
 * The uid of the parent a row names, for the op's payload (§3.4).
 *
 * A payload never carries a local `*_id`: that number means a different record
 * on every device. A parent this device cannot name by uid records `null`
 * rather than a row number the peer could not resolve.
 */
async function parentUid(
  driver: DataDriver,
  table: "wallets" | "income_categories" | "expense_categories",
  id: number,
): Promise<string | null> {
  return (await readRowUid(driver, table, id)) ?? null;
}

/**
 * The create op a ledger row implies (§6.1), for EVERY path that books money:
 * this file's own entry forms, a job's payment, a payable's payment.
 *
 * Shared rather than re-spelled so the op's field list cannot drift from
 * `ledgerInsertStatement`'s column list — the two are one fact written twice,
 * once for the row and once for the wire — and so a parent is always named by
 * uid (§3.4), whichever caller booked the entry.
 */
export async function ledgerCreateEntry(
  driver: DataDriver,
  kind: LedgerKind,
  entry: EntryInput & { uid: string; createdAt: string },
): Promise<OutboxEntry> {
  return {
    table: ledgerTable(kind),
    uid: entry.uid,
    kind: "create",
    fields: {
      amount_cents: entry.amountCents,
      category_uid: await parentUid(
        driver,
        categoryTable(kind),
        entry.categoryId,
      ),
      wallet_uid: await parentUid(driver, "wallets", entry.walletId),
      entry_date: entry.entryDate,
      note: entry.note ?? "",
      created_at: entry.createdAt,
    },
  };
}

/**
 * One day's ledger row: an `expense_entries` row (the two ledger tables share
 * a column list) plus which side it came from. The row type now comes from
 * `types.ts` like every other table's.
 */
export type DayEntry = ExpenseEntryRow & { kind: LedgerKind };

/**
 * One wallet's ledger row — the same two tables, read by wallet instead of by
 * day, with the cross-device `uid` in the projection (the phone shows what the
 * record says, and identity is part of what a record has).
 */
export interface WalletEntryRow extends ExpenseEntryRow {
  kind: LedgerKind;
  uid: string | null;
}

/**
 * One day's money in and out, aggregated rather than listed (I3).
 *
 * The same two numbers `dayMoneyTotals` derives from a day's {@link DayEntry}
 * rows — for a caller that only ever publishes them, the rows themselves are
 * the waste.
 */
export interface DayTotals {
  incomeCents: number;
  expenseCents: number;
}

/**
 * One transfer's input: money out of one wallet, into another, on a day.
 *
 * `feeCents` is the cash-out cost; when it is above zero `feeCategoryId` is
 * required, because the fee is written as an ordinary expense row and that row
 * has to name a category.
 */
export interface TransferInput {
  fromWalletId: number;
  toWalletId: number;
  amountCents: number;
  feeCents?: number;
  feeCategoryId?: number | null;
  transferDate: string;
  note?: string;
}

/**
 * The balance of every wallet, in one statement, in one shape.
 *
 * `openingBalanceCents` and `balanceCents` travel together on purpose: the
 * Manage view shows what the wallet was counted at and what it holds now, and
 * a caller cannot show the second without the first.
 */
export interface WalletBalanceRow {
  id: number;
  name: string;
  kind: WalletKind;
  openingBalanceCents: number;
  balanceCents: number;
}

/**
 * The one balance sum: opening + income − expense + transfers in − transfers
 * out, for the wallet whose id is bound to every parameter.
 *
 * Kept as one fragment because three callers spell the same five terms
 * (`walletBalanceCents`, `listWalletBalances`, and their tests). A term added
 * to one copy and not the others is a balance that disagrees with itself.
 */
function balanceFor(opening: string, wallet: string): string {
  return `(${opening})
        + (SELECT COALESCE(SUM(amount_cents), 0) FROM income_entries  WHERE wallet_id = ${wallet})
        - (SELECT COALESCE(SUM(amount_cents), 0) FROM expense_entries WHERE wallet_id = ${wallet})
        + (SELECT COALESCE(SUM(amount_cents), 0) FROM transfers       WHERE to_wallet_id = ${wallet})
        - (SELECT COALESCE(SUM(amount_cents), 0) FROM transfers       WHERE from_wallet_id = ${wallet})`;
}

export interface CategoryTotal {
  category_id: number;
  total_cents: number;
}

export interface MonthSummary {
  incomeCents: number;
  expenseCents: number;
  /**
   * Per-category totals, kept separate by kind: income and expense
   * categories live in different tables with independently generated ids,
   * so merging them by id would combine unrelated categories.
   */
  incomeByCategory: CategoryTotal[];
  expenseByCategory: CategoryTotal[];
}

export type LimitStatus = "ok" | "warn" | "exceeded";

export interface SummaryCategoryRow {
  /** Category row id — unique even when two categories share a name. */
  categoryId: number;
  name: string;
  totalCents: number;
}

export interface MonthDisplay {
  incomeCents: number;
  expenseCents: number;
  netCents: number;
  /** Per-category income totals, largest first. */
  incomeRows: SummaryCategoryRow[];
  /** Per-category expense totals, largest first. */
  expenseRows: SummaryCategoryRow[];
}

function toDisplayRows(
  totals: CategoryTotal[],
  names: Map<number, string>,
): SummaryCategoryRow[] {
  return totals
    .map((t) => ({
      categoryId: t.category_id,
      name: names.get(t.category_id) ?? `Category #${t.category_id}`,
      totalCents: t.total_cents,
    }))
    .sort(
      (a, b) => b.totalCents - a.totalCents || a.name.localeCompare(b.name),
    );
}

/**
 * Turn a MonthSummary into display rows (monthly view + per-category
 * totals). Income and expense categories are labelled from their own tables
 * (independent id spaces); a category deleted after use keeps its total under
 * a `Category #<id>` label rather than disappearing from the summary.
 */
export function monthSummaryDisplay(
  summary: MonthSummary,
  incomeCategories: Pick<IncomeCategoryRow, "id" | "name">[],
  expenseCategories: Pick<ExpenseCategoryRow, "id" | "name">[],
): MonthDisplay {
  return {
    incomeCents: summary.incomeCents,
    expenseCents: summary.expenseCents,
    netCents: summary.incomeCents - summary.expenseCents,
    incomeRows: toDisplayRows(
      summary.incomeByCategory,
      new Map(incomeCategories.map((c) => [c.id, c.name])),
    ),
    expenseRows: toDisplayRows(
      summary.expenseByCategory,
      new Map(expenseCategories.map((c) => [c.id, c.name])),
    ),
  };
}

/** Warning thresholds: warn at 80%, warn again when exceeded. */
export function limitStatus(
  spentCents: number,
  limitCents: number | null,
): LimitStatus {
  if (limitCents === null || limitCents <= 0) return "ok";
  const ratio = spentCents / limitCents;
  if (ratio >= 1) return "exceeded";
  if (ratio >= 0.8) return "warn";
  return "ok";
}

/**
 * Status the limit would reach if `additionalCents` were added to the spend
 * (entry-form warning: the 80%/exceeded warnings never block an entry,
 * they only tell the user before they save).
 */
export function prospectiveStatus(
  spentCents: number,
  limitCents: number | null,
  additionalCents: number,
): LimitStatus {
  return limitStatus(spentCents + Math.max(0, additionalCents), limitCents);
}

export interface LimitStatusInput {
  categoryId: number;
  spentCents: number;
  limitCents: number | null;
}

export interface LimitDisplayRow {
  categoryId: number;
  name: string;
  spentCents: number;
  limitCents: number | null;
  status: LimitStatus;
  /** Percent of limit spent, rounded; `null` when no limit is set. */
  percent: number | null;
}

const STATUS_RANK: Record<LimitStatus, number> = {
  exceeded: 0,
  warn: 1,
  ok: 2,
};

/**
 * Join expense categories with their per-month limit status into display
 * rows (limits view). Worst-offending categories sort first; categories
 * with no limit sink below limited ones; a category deleted after use keeps
 * its row under `Category #<id>`.
 */
export function limitDisplayRows(
  categories: Pick<ExpenseCategoryRow, "id" | "name">[],
  statuses: LimitStatusInput[],
): LimitDisplayRow[] {
  const byCategory = new Map(statuses.map((s) => [s.categoryId, s]));
  const seen = new Set<number>();
  const rows: LimitDisplayRow[] = categories.map((c) => {
    const s = byCategory.get(c.id);
    const limitCents = s?.limitCents ?? null;
    seen.add(c.id);
    return {
      categoryId: c.id,
      name: c.name,
      spentCents: s?.spentCents ?? 0,
      limitCents,
      status: limitStatus(s?.spentCents ?? 0, limitCents),
      percent:
        limitCents !== null && limitCents > 0
          ? Math.round(((s?.spentCents ?? 0) / limitCents) * 100)
          : null,
    };
  });
  for (const s of statuses) {
    if (seen.has(s.categoryId)) continue;
    rows.push({
      categoryId: s.categoryId,
      name: `Category #${s.categoryId}`,
      spentCents: s.spentCents,
      limitCents: s.limitCents,
      status:
        s.limitCents === null ? "ok" : limitStatus(s.spentCents, s.limitCents),
      percent:
        s.limitCents !== null && s.limitCents > 0
          ? Math.round((s.spentCents / s.limitCents) * 100)
          : null,
    });
  }
  return rows.sort((a, b) => {
    const pa = a.percent ?? -1;
    const pb = b.percent ?? -1;
    return (
      STATUS_RANK[a.status] - STATUS_RANK[b.status] ||
      (a.limitCents === null ? 1 : 0) - (b.limitCents === null ? 1 : 0) ||
      pb - pa ||
      a.name.localeCompare(b.name)
    );
  });
}

export interface YearMonthTotals {
  yearMonth: string;
  incomeCents: number;
  expenseCents: number;
  netCents: number;
}

export interface YearDisplay {
  totalIncomeCents: number;
  totalExpenseCents: number;
  netCents: number;
  months: YearMonthTotals[];
}

/**
 * Aggregate per-month totals into the yearly view. `monthly` is
 * indexed by month (0 = January); a shorter array just means the later
 * months are not listed yet.
 */
export function yearDisplay(
  year: string,
  monthly: { incomeCents: number; expenseCents: number }[],
): YearDisplay {
  const months: YearMonthTotals[] = monthly.map((m, i) => ({
    yearMonth: `${year}-${String(i + 1).padStart(2, "0")}`,
    incomeCents: m.incomeCents,
    expenseCents: m.expenseCents,
    netCents: m.incomeCents - m.expenseCents,
  }));
  const totalIncomeCents = months.reduce((s, m) => s + m.incomeCents, 0);
  const totalExpenseCents = months.reduce((s, m) => s + m.expenseCents, 0);
  return {
    totalIncomeCents,
    totalExpenseCents,
    netCents: totalIncomeCents - totalExpenseCents,
    months,
  };
}

export interface RecurringDisplay {
  /** Due occurrences on/before `onDate`, oldest first, catch-up capped. */
  occurrences: string[];
  /** `next_due_date` is strictly before `onDate` — the same rule as  loans. */
  overdue: boolean;
}

/**
 * Display state for one recurring rule against a date: which occurrences
 * marking-paid would create (same capped walk `markRecurringPaid` performs)
 * and whether the rule is already overdue.
 */
export function recurringDisplay(
  rule: Pick<RecurringPaymentRow, "frequency" | "next_due_date">,
  onDate: string,
): RecurringDisplay {
  return {
    occurrences: dueOccurrences(rule, onDate),
    overdue: rule.next_due_date < onDate,
  };
}

/**
 * Occurrences due on/before `onDate`, oldest first, hard-capped at
 * CATCHUP_MAX_OCCURRENCES (— never an unbounded loop). Computed in
 * JS from the rule's frequency so the cap is explicit and testable.
 */
export function dueOccurrences(
  rule: Pick<RecurringPaymentRow, "frequency" | "next_due_date">,
  onDate: string,
): string[] {
  const out: string[] = [];
  let due = rule.next_due_date;
  while (due <= onDate && out.length < CATCHUP_MAX_OCCURRENCES) {
    out.push(due);
    due = advanceDate(due, rule.frequency);
  }
  return out;
}

/** Hard cap on the drafts one schedule may owe at a single open. */
export const SCHEDULE_DRAFT_MAX = 60;

/** When a schedule falls due — the same two shapes the table's CHECK allows. */
export interface SchedulePattern {
  day_kind: ScheduleDayKind;
  day_of_month: number | null;
  weekday: number | null;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** The calendar day count of `year`-`month` (`1` = January). */
function monthLength(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** ISO weekday of a local `yyyy-mm-dd` (`1` = Monday … `7` = Sunday). */
export function isoWeekday(date: string): number {
  const parts = date.split("-");
  const weekday = new Date(
    Date.UTC(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2])),
  ).getUTCDay();
  return weekday === 0 ? 7 : weekday;
}

/**
 * The first day a pattern falls due on or after `from`.
 *
 * A monthly pattern keeps its own day: the 31st is clamped to a month's last
 * day (28 or 29 in February) and is the 31st again in March, because every
 * step asks for the month's own clamp instead of walking on from the previous
 * clamped day. A weekly pattern asks for the next chosen ISO weekday.
 */
export function nextDueOnOrAfter(
  pattern: SchedulePattern,
  from: string,
): string {
  if (pattern.day_kind === "weekly") {
    const weekday = pattern.weekday ?? 1;
    return addDays(from, (weekday - isoWeekday(from) + 7) % 7);
  }
  const day = pattern.day_of_month ?? 1;
  let year = Number(from.slice(0, 4));
  let month = Number(from.slice(5, 7));
  for (let step = 0; step < 480; step += 1) {
    const candidate = `${year}-${pad2(month)}-${pad2(Math.min(day, monthLength(year, month)))}`;
    if (candidate >= from) return candidate;
    month += 1;
    if (month > 12) {
      month = 1;
      year += 1;
    }
  }
  return from;
}

export interface DueWalk {
  /** The cycles owed on or before the day asked about, oldest first. */
  occurrences: string[];
  /** The next cycle not drafted yet — where the schedule goes next. */
  nextDueDate: string;
}

/**
 * The cycles a schedule owes up to and including `today`, oldest first.
 *
 * One draft per missed cycle (owner decision D1), capped so a schedule left
 * alone for years cannot turn one open into thousands of rows: when the cap is
 * reached, `nextDueDate` is the first cycle not drafted, so a later open
 * continues exactly there.
 */
export function walkDueCycles(
  pattern: SchedulePattern,
  nextDueDate: string,
  today: string,
  endDate: string | null = null,
  cap = SCHEDULE_DRAFT_MAX,
): DueWalk {
  const occurrences: string[] = [];
  let due = nextDueDate;
  while (
    due <= today &&
    (endDate === null || due <= endDate) &&
    occurrences.length < cap
  ) {
    occurrences.push(due);
    due = nextDueOnOrAfter(pattern, addDays(due, 1));
  }
  return { occurrences, nextDueDate: due };
}

/** One standing bill's input — what a new schedule is created from. */
/** One part of a split expense: a category and a positive amount. */
export interface SplitPart {
  categoryId: number;
  amountCents: number;
}

/** What is wrong with a split's parts, for the form to say in its words. */
export type SplitProblem =
  | { kind: "tooFew" }
  | { kind: "part" }
  | { kind: "sum"; sumCents: number }
  | null;

/** Whether a rule's phrase appears in the note, ignoring case and spacing. */
export function ruleMatches(rule: EntryRuleRow, text: string): boolean {
  const needle = rule.match_text.trim().toLowerCase();
  if (needle === "") return false;
  return text.toLowerCase().includes(needle);
}

/**
 * The rule the entry form should start from, or `null` when none matches.
 *
 * The LONGEST phrase wins — "kpay rent" is more specific than "rent" — and a
 * tie goes to the newer rule (`id`). Two rules never share a phrase (the
 * table's UNIQUE), so the tie is only possible between nested phrases.
 *
 * A rule is a prefill: the form applies it only while the person has not
 * chosen a category yet, and no existing entry is ever changed.
 */
export function bestRule(
  text: string,
  rules: EntryRuleRow[],
): EntryRuleRow | null {
  let best: EntryRuleRow | null = null;
  for (const rule of rules) {
    if (!ruleMatches(rule, text)) continue;
    if (
      best === null ||
      rule.match_text.length > best.match_text.length ||
      (rule.match_text.length === best.match_text.length && rule.id > best.id)
    ) {
      best = rule;
    }
  }
  return best;
}

/** The sum of a split's parts, in cents. */
export function splitsTotalCents(splits: SplitPart[]): number {
  return splits.reduce((sum, part) => sum + part.amountCents, 0);
}

/**
 * What keeps a split from being written, or `null` when it may be.
 *
 * The parts must be at least two (one part IS the entry, and belongs in its
 * own category), each a positive whole amount, and together exactly the
 * entry's total — so the month's spending is unchanged whichever way a
 * report counts it.
 */
export function splitProblem(
  totalCents: number,
  splits: SplitPart[],
): SplitProblem {
  if (splits.length < 2) return { kind: "tooFew" };
  for (const part of splits) {
    if (!Number.isSafeInteger(part.amountCents) || part.amountCents <= 0) {
      return { kind: "part" };
    }
  }
  const sumCents = splitsTotalCents(splits);
  if (sumCents !== totalCents) return { kind: "sum", sumCents };
  return null;
}

/**
 * A category's plan as the month measures it (schema v23), and what is still
 * needed — negative means already over.
 *
 * With rollover on, only the month BEFORE carries: an unspent difference
 * adds to the plan and an overspend reduces it — once, never below zero, and
 * never compounded (last month's plan is last month's target, not last
 * month's rolled plan). A save-by date spreads its amount over the whole
 * months left and rounds UP, so the date is reached rather than nearly
 * reached; a date this month or already past is one month, never a division
 * by zero.
 */
export interface TargetStatus {
  categoryId: number;
  planCents: number;
  /** The save-by date's monthly amount, when the row is a goal; else null. */
  goalMonthlyCents: number | null;
  /** Plan minus this month's spending. */
  neededCents: number;
  /** The stored rollover switch (`0` | `1`): does the plan carry? */
  rollover: number;
}

/** Whole months from `fromMonth` through `toMonth` (`yyyy-mm`), at least 1. */
function monthsBetween(fromMonth: string, toMonth: string): number {
  const from =
    Number(fromMonth.slice(0, 4)) * 12 + Number(fromMonth.slice(5, 7));
  const to = Number(toMonth.slice(0, 4)) * 12 + Number(toMonth.slice(5, 7));
  return Math.max(1, to - from + 1);
}

/** One row's plan, and the goal's monthly amount when the row is a goal. */
function monthPlan(
  row: CategoryTargetRow,
  lastMonthSpentCents: number,
  todayMonth: string,
): { planCents: number; goalMonthlyCents: number | null } {
  if (row.target_cents !== null) {
    // Rollover carries one month's difference: target + (target - spent).
    const planCents =
      row.rollover === 1
        ? Math.max(0, row.target_cents * 2 - lastMonthSpentCents)
        : row.target_cents;
    return { planCents, goalMonthlyCents: null };
  }
  const goalMonth = row.goal_date ? row.goal_date.slice(0, 7) : null;
  if (row.goal_cents === null || goalMonth === null) {
    return { planCents: 0, goalMonthlyCents: null };
  }
  const planCents = Math.ceil(
    row.goal_cents / monthsBetween(todayMonth, goalMonth),
  );
  return { planCents, goalMonthlyCents: planCents };
}

/**
 * Every plan this month, one per category, from the month's own totals and
 * the totals of the month before (which rollover reads).
 */
export function targetStatuses(
  rows: CategoryTargetRow[],
  thisMonth: CategoryTotal[],
  lastMonth: CategoryTotal[],
  todayMonth: string,
): TargetStatus[] {
  const spentByCategory = new Map(
    thisMonth.map((row) => [row.category_id, row.total_cents]),
  );
  const lastSpentByCategory = new Map(
    lastMonth.map((row) => [row.category_id, row.total_cents]),
  );
  return rows.map((row) => {
    const plan = monthPlan(
      row,
      lastSpentByCategory.get(row.category_id) ?? 0,
      todayMonth,
    );
    return {
      categoryId: row.category_id,
      planCents: plan.planCents,
      goalMonthlyCents: plan.goalMonthlyCents,
      neededCents: plan.planCents - (spentByCategory.get(row.category_id) ?? 0),
      rollover: row.rollover,
    };
  });
}

/**
 * Moving money between two plans: the two targets after the move, or `null`.
 *
 * This changes TARGETS only — no entry and no limit is written — and the
 * amount leaves one plan and joins the other, so the two still add up to the
 * same total and neither plan is zero or below.
 */
export function moveTargets(
  fromCents: number,
  toCents: number,
  amountCents: number,
): { fromCents: number; toCents: number } | null {
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0) return null;
  if (fromCents - amountCents <= 0) return null;
  return {
    fromCents: fromCents - amountCents,
    toCents: toCents + amountCents,
  };
}

export interface ScheduleInput {
  name: string;
  amountCents: number;
  categoryId: number;
  walletId: number;
  note?: string;
  dayKind: ScheduleDayKind;
  dayOfMonth?: number | null;
  weekday?: number | null;
  startDate: string;
  endDate?: string | null;
  active?: boolean;
}

/** A pending draft with the name of the bill it belongs to. */
export interface PendingScheduleDraft extends ScheduleDraftRow {
  schedule_name: string;
}

export interface TargetInput {
  categoryId: number;
  targetCents?: number;
  rollover?: boolean;
  goalCents?: number;
  goalDate?: string;
}

export interface RecurringInput {
  title: string;
  amountCents: number;
  categoryId?: number | null;
  walletId?: number | null;
  frequency: RecurringFrequency;
  nextDueDate: string;
  note?: string;
}

export function createBudgetRepo(driver: DataDriver) {
  const mutex = createKeyedMutex();

  /**
   * Write one ledger row and its op in one batch (§6.1).
   *
   * The uid is minted here, so the create names the record it will sync under
   * before the row exists, and the parent keys travel by uid (§3.4) because the
   * receiving device's `category_id`/`wallet_id` mean different numbers.
   */
  const insertEntry = async (
    kind: LedgerKind,
    input: EntryInput,
    splits: SplitPart[] = [],
  ): Promise<number> => {
    const table = ledgerTable(kind);
    const uid = newUid();
    const created = todayLocal();
    const row = { ...input, uid, createdAt: created };
    await driver.batch([
      ledgerInsertStatement(kind, row),
      ...outboxStatements([await ledgerCreateEntry(driver, kind, row)]),
      ...(await splitStatements(uid, splits, created)),
    ]);
    notifyBudgetChanged();
    return readRowId(driver, table, uid);
  };

  /**
   * The parts of one expense, written in the SAME batch as its entry.
   *
   * One writer: the entry and its parts land together or not at all, so a
   * report can never see an amount whose parts are missing (owner decision
   * D1). The part names its entry by uid, like every other parent key (§3.4).
   */
  const splitStatements = async (
    entryUid: string,
    splits: SplitPart[],
    created: string,
  ): Promise<BatchStatement[]> => {
    const statements: BatchStatement[] = [];
    const ops: OutboxEntry[] = [];
    for (const part of splits) {
      const uid = newUid();
      statements.push({
        sql: `INSERT INTO entry_splits
                (uid, entry_id, category_id, amount_cents, created_at)
              VALUES (?, (SELECT id FROM expense_entries WHERE uid = ?), ?, ?, ?)`,
        params: [uid, entryUid, part.categoryId, part.amountCents, created],
      });
      ops.push({
        table: "entry_splits",
        uid,
        kind: "create",
        fields: {
          entry_uid: entryUid,
          category_uid: await parentUid(
            driver,
            "expense_categories",
            part.categoryId,
          ),
          amount_cents: part.amountCents,
          created_at: created,
        },
      });
    }
    return [...statements, ...outboxStatements(ops)];
  };

  /**
   * Replace an expense's parts: the old ones are deleted (with a tombstone
   * each, §5.1) and the new ones written, in the same batch as the row's own
   * update.
   */
  const replaceSplitStatements = async (
    entryUid: string,
    splits: SplitPart[],
    created: string,
  ): Promise<BatchStatement[]> => {
    const old = await driver.query<{ uid: string | null }>(
      `SELECT s.uid FROM entry_splits s
         JOIN expense_entries e ON e.id = s.entry_id
        WHERE e.uid = ?`,
      [entryUid],
    );
    const deleted = old
      .map((row) => row.uid)
      .filter((uid): uid is string => typeof uid === "string");
    return [
      {
        sql: "DELETE FROM entry_splits WHERE entry_id = (SELECT id FROM expense_entries WHERE uid = ?)",
        params: [entryUid],
      },
      ...deleteStatements(
        deleted.map((uid) => ({ table: "entry_splits" as const, uid })),
      ),
      ...(await splitStatements(entryUid, splits, created)),
    ];
  };

  /**
   * Partial update for one ledger row, recording exactly the fields it writes:
   * `undefined` leaves a column alone, and an explicit `null` clears a nullable
   * one. The op names parents by uid, like the create above.
   */
  const updateEntry = async (
    kind: LedgerKind,
    id: number,
    fields: Partial<EntryInput>,
    splits?: SplitPart[],
  ): Promise<void> => {
    const table = ledgerTable(kind);
    const sets: string[] = [];
    const params: unknown[] = [];
    const changed: Record<string, unknown> = {};
    if (fields.amountCents !== undefined) {
      assertWholeCents(fields.amountCents);
      sets.push("amount_cents = ?");
      params.push(fields.amountCents);
      changed.amount_cents = fields.amountCents;
    }
    if (fields.categoryId !== undefined) {
      sets.push("category_id = ?");
      params.push(fields.categoryId);
      changed.category_uid = await parentUid(
        driver,
        categoryTable(kind),
        fields.categoryId,
      );
    }
    if (fields.walletId !== undefined) {
      sets.push("wallet_id = ?");
      params.push(fields.walletId);
      changed.wallet_uid = await parentUid(driver, "wallets", fields.walletId);
    }
    if (fields.entryDate !== undefined) {
      sets.push("entry_date = ?");
      params.push(fields.entryDate);
      changed.entry_date = fields.entryDate;
    }
    if (fields.note !== undefined) {
      sets.push("note = ?");
      params.push(fields.note);
      changed.note = fields.note;
    }
    // A split-only change (the amount and its parts corrected together) is
    // still a write: the row itself may not move, but its parts do.
    if (sets.length === 0 && splits === undefined) return;
    // FixWave Session 2: an expense that has split parts cannot be edited
    // from a caller that is not supplying the parts (the phone editor). The
    // parts would keep the old amount/category and disagree with the row, so
    // the edit is refused in plain words instead; the desktop edit form
    // writes the parts together with the row.
    if (kind === "expense" && splits === undefined) {
      const parts = await driver.query<{ n: number }>(
        "SELECT COUNT(*) AS n FROM entry_splits WHERE entry_id = ?",
        [id],
      );
      if ((parts[0]?.n ?? 0) > 0) {
        throw new RefusalError("refusal.splitExpenseEdit");
      }
    }
    params.push(id);
    const uid = await readRowUid(driver, table, id);
    const created = todayLocal();
    await driver.batch([
      ...(sets.length > 0
        ? [
            {
              sql: `UPDATE ${table} SET ${sets.join(", ")} WHERE id = ?`,
              params,
            },
          ]
        : []),
      ...outboxStatements(
        uid ? [{ table, uid, kind: "update" as const, fields: changed }] : [],
      ),
      ...(splits !== undefined && kind === "expense" && uid
        ? await replaceSplitStatements(uid, splits, created)
        : []),
    ]);
    notifyBudgetChanged();
  };

  /** Delete one ledger row, and record the delete with it (§5.1, §6.1). */
  const deleteEntry = async (kind: LedgerKind, id: number): Promise<void> => {
    const table = ledgerTable(kind);
    const uid = await readRowUid(driver, table, id);
    await driver.batch([
      { sql: `DELETE FROM ${table} WHERE id = ?`, params: [id] },
      ...deleteStatements(uid ? [{ table, uid }] : []),
    ]);
    notifyBudgetChanged();
  };

  return {
    // -- Wallets ------------------------------------------------------
    async listWallets(): Promise<WalletRow[]> {
      return driver.query<WalletRow>("SELECT * FROM wallets ORDER BY id");
    },

    /**
     * Create a wallet, recording the create in the same batch (§6.1). Wallets
     * are desktop-owned (§2.3): the row flows down to the phone, which reads it
     * and never writes it, so a wallet the phone could not hold by uid must
     * still carry one here.
     *
     * Schema v20's `kind` and `opening_balance_cents` are written here rather
     * than defaulted: a wallet counted today is counted at what it actually
     * holds, and its type is the label the person chose for it.
     */
    async createWallet(
      name: string,
      kind: WalletKind = "cash",
      openingBalanceCents = 0,
    ): Promise<number> {
      if (!Number.isSafeInteger(openingBalanceCents)) {
        throw new RefusalError("refusal.wholeKyat");
      }
      const created = todayLocal();
      const uid = newUid();
      await driver.batch([
        {
          sql: "INSERT INTO wallets (name, kind, opening_balance_cents, created_at, uid) VALUES (?, ?, ?, ?, ?)",
          params: [name, kind, openingBalanceCents, created, uid],
        },
        ...outboxStatements([
          {
            table: "wallets",
            uid,
            kind: "create",
            fields: {
              name,
              kind,
              opening_balance_cents: openingBalanceCents,
              created_at: created,
            },
          },
        ]),
      ]);
      notifyBudgetChanged();
      return readRowId(driver, "wallets", uid);
    },

    /**
     * Rename a wallet (review P2-9). The schema has `name TEXT NOT NULL
     * UNIQUE`, so a duplicate surfaces as a constraint error — reported to the
     * user by the page's normal error path rather than pre-checked here, so the
     * check cannot race the write.
     *
     * Entries reference the wallet by id, not by name, so a rename is safe and
     * rewrites nothing: the label on every past entry follows the id.
     */
    async renameWallet(id: number, name: string): Promise<void> {
      // A rename is a write like any other: the row changes, so its op records
      // in the same batch (§6.1) and the peer's label follows the uid.
      const uid = await readRowUid(driver, "wallets", id);
      await driver.batch([
        { sql: "UPDATE wallets SET name = ? WHERE id = ?", params: [name, id] },
        ...outboxStatements(
          uid
            ? [
                {
                  table: "wallets" as const,
                  uid,
                  kind: "update",
                  fields: { name },
                },
              ]
            : [],
        ),
      ]);
      notifyBudgetChanged();
    },

    /**
     * Delete a wallet, but only while nothing uses it (review P2-9).
     *
     * `income_entries.wallet_id` and `expense_entries.wallet_id` are plain
     * `REFERENCES` with no `ON DELETE` action, so SQLite would refuse the
     * delete — correctly. Rather than surface that as an opaque foreign-key
     * error, the usage is checked and named: a wallet with entries in it is
     * history, and deleting it would strand those entries.
     *
     * `recurring_payments.wallet_id` has no ON DELETE action either; null it
     * out first so deleting a wallet with only recurring rules attached does
     * not hit a foreign-key error.
     */
    async deleteWallet(id: number): Promise<void> {
      // Every NOT NULL reference counts, not just the ledger entries: a
      // transfer or schedule naming this wallet would otherwise refuse
      // the delete with a raw foreign-key error. Nullable references
      // (recurring payments, entry rules) are unlinked below instead.
      const rows = await driver.query<{ uses: number }>(
        `SELECT (SELECT COUNT(*) FROM income_entries  WHERE wallet_id = ?)
              + (SELECT COUNT(*) FROM expense_entries WHERE wallet_id = ?)
              + (SELECT COUNT(*) FROM transfers
                  WHERE from_wallet_id = ? OR to_wallet_id = ?)
              + (SELECT COUNT(*) FROM schedules WHERE wallet_id = ?)
              + (SELECT COUNT(*) FROM schedule_drafts WHERE wallet_id = ?)
              AS uses`,
        [id, id, id, id, id, id],
      );
      const uses = rows[0]?.uses ?? 0;
      if (uses > 0) {
        throw new RefusalError(
          uses === 1 ? "refusal.walletInUseOne" : "refusal.walletInUse",
          { count: uses },
        );
      }
      const uid = await readRowUid(driver, "wallets", id);
      await driver.batch([
        {
          sql: "UPDATE recurring_payments SET wallet_id = NULL WHERE wallet_id = ?",
          params: [id],
        },
        {
          sql: "UPDATE entry_rules SET wallet_id = NULL WHERE wallet_id = ?",
          params: [id],
        },
        { sql: "DELETE FROM wallets WHERE id = ?", params: [id] },
        ...deleteStatements(uid ? [{ table: "wallets", uid }] : []),
      ]);
      notifyBudgetChanged();
    },

    /**
     * Balance = opening balance + income − expense + transfers in − out.
     *
     * The transfer fee needs no term of its own: it is an ordinary expense
     * row in the sending wallet (see `createTransfer`), so the ledger already
     * counts it once.
     */
    async walletBalanceCents(walletId: number): Promise<number> {
      const rows = await driver.query<{ balance_cents: number }>(
        `SELECT ${balanceFor("(SELECT opening_balance_cents FROM wallets WHERE id = ?)", "?")} AS balance_cents`,
        [walletId, walletId, walletId, walletId, walletId],
      );
      return rows[0]?.balance_cents ?? 0;
    },

    /**
     * Every wallet's balance in one query, optionally capped.
     *
     * `walletBalanceCents` is one IPC round-trip per wallet, which is fine for
     * the Budget page (it needs one wallet's detail) and wrong for the share
     * ticker, which wanted a list of 20 and paid 20 calls for it. Same
     * arithmetic, one statement.
     */
    async listWalletBalances(limit?: number): Promise<WalletBalanceRow[]> {
      const rows = await driver.query<{
        id: number;
        name: string;
        kind: WalletKind;
        opening_balance_cents: number;
        balance_cents: number;
      }>(
        `SELECT w.id, w.name, w.kind, w.opening_balance_cents,
                ${balanceFor("w.opening_balance_cents", "w.id")} AS balance_cents
           FROM wallets w
          ORDER BY w.id${limit !== undefined ? " LIMIT ?" : ""}`,
        limit !== undefined ? [limit] : [],
      );
      return rows.map((r) => ({
        id: r.id,
        name: r.name,
        kind: r.kind,
        openingBalanceCents: r.opening_balance_cents,
        balanceCents: r.balance_cents,
      }));
    },

    // -- Transfers -------------------------------------------------------
    /**
     * Move money between two wallets, with an optional cash-out fee.
     *
     * One batch writes the transfer, the fee's own expense row, and both
     * creates' ops (§6.1), so the two halves of the money can never land
     * without each other — a transfer that left A and never reached B would
     * be a total that is simply wrong.
     *
     * The fee is an `expense_entries` row in the sending wallet, which is
     * exactly what the cash-basis month adds up: the transfer itself is not
     * spending, but the fee is, and writing it through the one ledger insert
     * shape (`ledgerInsertStatement`) is what keeps it counted once.
     */
    async createTransfer(input: TransferInput): Promise<number> {
      if (input.fromWalletId === input.toWalletId) {
        throw new RefusalError("refusal.transferSameWallet");
      }
      if (!Number.isSafeInteger(input.amountCents) || input.amountCents <= 0) {
        throw new RefusalError("refusal.amountPositive");
      }
      const fee = input.feeCents ?? 0;
      if (!Number.isSafeInteger(fee) || fee < 0) {
        throw new RefusalError("refusal.feeWholeOrZero");
      }
      if (fee > 0 && (input.feeCategoryId ?? null) === null) {
        throw new RefusalError("budget.transferFeeNeedsCategory");
      }
      if (fee === 0 && (input.feeCategoryId ?? null) !== null) {
        throw new RefusalError("refusal.feeWithoutCategory");
      }
      const uid = newUid();
      const created = todayLocal();
      const feeCategoryId = input.feeCategoryId ?? null;
      const statement: BatchStatement = {
        sql: `INSERT INTO transfers
                (uid, from_wallet_id, to_wallet_id, amount_cents, fee_cents,
                 fee_category_id, transfer_date, note, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [
          uid,
          input.fromWalletId,
          input.toWalletId,
          input.amountCents,
          fee,
          feeCategoryId,
          input.transferDate,
          input.note ?? "",
          created,
        ],
      };
      const op: OutboxEntry = {
        table: "transfers",
        uid,
        kind: "create",
        fields: {
          from_wallet_uid: await parentUid(
            driver,
            "wallets",
            input.fromWalletId,
          ),
          to_wallet_uid: await parentUid(driver, "wallets", input.toWalletId),
          amount_cents: input.amountCents,
          fee_cents: fee,
          fee_category_uid:
            feeCategoryId === null
              ? null
              : await parentUid(driver, "expense_categories", feeCategoryId),
          transfer_date: input.transferDate,
          note: input.note ?? "",
          created_at: created,
        },
      };
      const statements: BatchStatement[] = [statement];
      const ops: OutboxEntry[] = [op];
      if (fee > 0 && feeCategoryId !== null) {
        const feeUid = newUid();
        const feeEntry = {
          amountCents: fee,
          categoryId: feeCategoryId,
          walletId: input.fromWalletId,
          entryDate: input.transferDate,
          note:
            input.note === undefined || input.note === ""
              ? translate(getLocale(), "budget.transferFeeNote")
              : translate(getLocale(), "budget.transferFeeNoteWith", {
                  note: input.note,
                }),
          uid: feeUid,
          createdAt: created,
        };
        statements.push(ledgerInsertStatement("expense", feeEntry));
        ops.push(await ledgerCreateEntry(driver, "expense", feeEntry));
      }
      await driver.batch([...statements, ...outboxStatements(ops)]);
      notifyBudgetChanged();
      return readRowId(driver, "transfers", uid);
    },

    /** The most recent transfers, newest first — the wallet card's history. */
    async listTransfers(limit = 20): Promise<TransferRow[]> {
      return driver.query<TransferRow>(
        "SELECT * FROM transfers ORDER BY transfer_date DESC, id DESC LIMIT ?",
        [limit],
      );
    },

    // -- Targets: what a category should cost this month ------------------
    async listTargets(): Promise<CategoryTargetRow[]> {
      return driver.query<CategoryTargetRow>(
        "SELECT * FROM category_targets ORDER BY category_id",
      );
    },

    /**
     * Set (or replace) one category's plan.
     *
     * Exactly one shape is written: a monthly target, or a goal-by-date whose
     * monthly amount is computed by {@link goalMonthlyCents}. A plan is the
     * category's only row (`category_id` is UNIQUE), so a second save
     * replaces the shapes it no longer uses — the row never carries both.
     */
    async setTarget(input: TargetInput): Promise<number> {
      const monthly = input.targetCents;
      const goal = input.goalCents;
      const goalDate = input.goalDate;
      const monthlySet =
        monthly !== undefined && Number.isSafeInteger(monthly) && monthly > 0;
      const goalSet =
        goal !== undefined &&
        Number.isSafeInteger(goal) &&
        goal > 0 &&
        goalDate !== undefined &&
        isValidISODate(goalDate);
      if (monthlySet === goalSet) {
        throw new RefusalError("refusal.planOneShape");
      }
      const existing = (
        await driver.query<CategoryTargetRow>(
          "SELECT * FROM category_targets WHERE category_id = ?",
          [input.categoryId],
        )
      )[0];
      const uid = existing?.uid ?? newUid();
      const created = todayLocal();
      const rollover = input.rollover === true ? 1 : 0;
      const targetCents = monthlySet ? (monthly as number) : null;
      const goalCents = goalSet ? (goal as number) : null;
      const date = goalSet ? (goalDate as string) : null;
      await driver.batch([
        {
          sql: `INSERT INTO category_targets
                  (uid, category_id, target_cents, rollover, goal_cents, goal_date, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(category_id) DO UPDATE SET
                  uid = excluded.uid,
                  target_cents = excluded.target_cents,
                  rollover = excluded.rollover,
                  goal_cents = excluded.goal_cents,
                  goal_date = excluded.goal_date`,
          params: [
            uid,
            input.categoryId,
            targetCents,
            rollover,
            goalCents,
            date,
            created,
          ],
        },
        ...outboxStatements([
          {
            table: "category_targets",
            uid,
            kind: existing ? "update" : "create",
            fields: {
              category_uid: await parentUid(
                driver,
                "expense_categories",
                input.categoryId,
              ),
              target_cents: targetCents,
              rollover,
              goal_cents: goalCents,
              goal_date: date,
              created_at: created,
            },
          },
        ]),
      ]);
      return readRowId(driver, "category_targets", uid);
    },

    async deleteTarget(categoryId: number): Promise<void> {
      const existing = (
        await driver.query<CategoryTargetRow>(
          "SELECT * FROM category_targets WHERE category_id = ?",
          [categoryId],
        )
      )[0];
      if (!existing) return;
      await driver.batch([
        {
          sql: "DELETE FROM category_targets WHERE category_id = ?",
          params: [categoryId],
        },
        ...deleteStatements(
          existing.uid
            ? [{ table: "category_targets", uid: existing.uid }]
            : [],
        ),
      ]);
    },

    /**
     * Move money between two categories' plans, writing no entry at all.
     *
     * One batch: both plans move by the same amount (see
     * {@link moveTargets}), so their sum is unchanged, and a plan never
     * reaches zero. A plan still in its goal-by-date shape is refused — its
     * amount is computed, not stored, so there is no number to move.
     */
    async moveTarget(
      amountCents: number,
      fromCategoryId: number,
      toCategoryId: number,
    ): Promise<void> {
      if (fromCategoryId === toCategoryId) {
        throw new RefusalError("refusal.sameCategory");
      }
      const rows = await driver.query<CategoryTargetRow>(
        "SELECT * FROM category_targets WHERE category_id IN (?, ?)",
        [fromCategoryId, toCategoryId],
      );
      const from = rows.find((row) => row.category_id === fromCategoryId);
      const to = rows.find((row) => row.category_id === toCategoryId);
      if (
        !from ||
        !to ||
        from.target_cents === null ||
        to.target_cents === null
      ) {
        throw new RefusalError("refusal.planRequired");
      }
      const moved = moveTargets(
        from.target_cents,
        to.target_cents,
        amountCents,
      );
      if (!moved) {
        throw new RefusalError("refusal.moveAmount");
      }
      await driver.batch([
        {
          sql: "UPDATE category_targets SET target_cents = ? WHERE category_id = ?",
          params: [moved.fromCents, fromCategoryId],
        },
        {
          sql: "UPDATE category_targets SET target_cents = ? WHERE category_id = ?",
          params: [moved.toCents, toCategoryId],
        },
        ...outboxStatements([
          ...(from.uid
            ? [
                {
                  table: "category_targets" as const,
                  uid: from.uid,
                  kind: "update" as const,
                  fields: { target_cents: moved.fromCents },
                },
              ]
            : []),
          ...(to.uid
            ? [
                {
                  table: "category_targets" as const,
                  uid: to.uid,
                  kind: "update" as const,
                  fields: { target_cents: moved.toCents },
                },
              ]
            : []),
        ]),
      ]);
    },

    // -- Rules and splits: a suggestion, and the parts of one payment -----
    /** Every rule, so the form can prefill from one without a second read. */
    async listRules(): Promise<EntryRuleRow[]> {
      return driver.query<EntryRuleRow>(
        "SELECT * FROM entry_rules ORDER BY match_text, id",
      );
    },

    /**
     * Add a rule — a phrase and where the entry form should start.
     *
     * The phrase is stored trimmed and lowercased, so the match ignores case
     * and the table's UNIQUE is a real duplicate check. Two rules with the
     * same phrase would be the same suggestion, so the second is refused.
     */
    async createRule(input: {
      matchText: string;
      categoryId: number;
      walletId?: number | null;
    }): Promise<number> {
      const matchText = input.matchText.trim().toLowerCase();
      if (matchText === "") {
        throw new RefusalError("refusal.ruleNeedsText");
      }
      const uid = newUid();
      const created = todayLocal();
      const walletId = input.walletId ?? null;
      const fields: Record<string, unknown> = {
        match_text: matchText,
        category_uid: await parentUid(
          driver,
          "expense_categories",
          input.categoryId,
        ),
        created_at: created,
      };
      if (walletId !== null) {
        fields.wallet_uid = await parentUid(driver, "wallets", walletId);
      }
      await driver.batch([
        {
          sql: `INSERT INTO entry_rules
                  (uid, match_text, category_id, wallet_id, created_at)
                VALUES (?, ?, ?, ?, ?)`,
          params: [uid, matchText, input.categoryId, walletId, created],
        },
        ...outboxStatements([
          { table: "entry_rules", uid, kind: "create", fields },
        ]),
      ]);
      return readRowId(driver, "entry_rules", uid);
    },

    /** Delete a rule; no entry ever referenced it, so no entry changes. */
    async deleteRule(id: number): Promise<void> {
      const uid = await readRowUid(driver, "entry_rules", id);
      await driver.batch([
        { sql: "DELETE FROM entry_rules WHERE id = ?", params: [id] },
        ...deleteStatements(uid ? [{ table: "entry_rules", uid }] : []),
      ]);
    },

    /** One day's split parts, so the list can expand an entry in place. */
    async listDaySplits(entryDate: string): Promise<EntrySplitRow[]> {
      return driver.query<EntrySplitRow>(
        `SELECT s.* FROM entry_splits s
           JOIN expense_entries e ON e.id = s.entry_id
          WHERE e.entry_date = ?
          ORDER BY s.id`,
        [entryDate],
      );
    },

    // -- Schedules: standing bills that draft, never post ----------------
    /** Every schedule, soonest due first; paused ones only on request. */
    async listSchedules(includeInactive = false): Promise<ScheduleRow[]> {
      return driver.query<ScheduleRow>(
        includeInactive
          ? "SELECT * FROM schedules ORDER BY next_due_date, id"
          : "SELECT * FROM schedules WHERE active = 1 ORDER BY next_due_date, id",
      );
    },

    /**
     * Create a schedule. It writes NO money — only the definition and the
     * first date a draft is owed for, which the draft job walks from.
     */
    async createSchedule(input: ScheduleInput): Promise<number> {
      assertWholeCents(input.amountCents);
      const created = todayLocal();
      const uid = newUid();
      const pattern: SchedulePattern = {
        day_kind: input.dayKind,
        day_of_month: input.dayOfMonth ?? null,
        weekday: input.weekday ?? null,
      };
      const nextDueDate = nextDueOnOrAfter(pattern, input.startDate);
      const active = input.active === false ? 0 : 1;
      await driver.batch([
        {
          sql: `INSERT INTO schedules
                  (uid, name, amount_cents, category_id, wallet_id, note,
                   day_kind, day_of_month, weekday, start_date, end_date, active,
                   next_due_date, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          params: [
            uid,
            input.name,
            input.amountCents,
            input.categoryId,
            input.walletId,
            input.note ?? "",
            pattern.day_kind,
            pattern.day_of_month,
            pattern.weekday,
            input.startDate,
            input.endDate ?? null,
            active,
            nextDueDate,
            created,
          ],
        },
        ...outboxStatements([
          {
            table: "schedules",
            uid,
            kind: "create",
            fields: {
              name: input.name,
              amount_cents: input.amountCents,
              category_uid: await parentUid(
                driver,
                "expense_categories",
                input.categoryId,
              ),
              wallet_uid: await parentUid(driver, "wallets", input.walletId),
              note: input.note ?? "",
              day_kind: pattern.day_kind,
              day_of_month: pattern.day_of_month,
              weekday: pattern.weekday,
              start_date: input.startDate,
              end_date: input.endDate ?? null,
              active,
              next_due_date: nextDueDate,
              created_at: created,
            },
          },
        ]),
      ]);
      return readRowId(driver, "schedules", uid);
    },

    /** Pause or resume a schedule; resuming drafts from the date it holds. */
    async setScheduleActive(id: number, active: boolean): Promise<void> {
      const uid = await readRowUid(driver, "schedules", id);
      await driver.batch([
        {
          sql: "UPDATE schedules SET active = ? WHERE id = ?",
          params: [active ? 1 : 0, id],
        },
        ...outboxStatements(
          uid
            ? [
                {
                  table: "schedules" as const,
                  uid,
                  kind: "update",
                  fields: { active: active ? 1 : 0 },
                },
              ]
            : [],
        ),
      ]);
    },

    /**
     * Delete a schedule — only while it owes no pending draft.
     *
     * A pending draft is money the person still has to decide about; deleting
     * the definition underneath it would either lose that decision or leave a
     * draft pointing at nothing (the FK would cascade it away). Approve or
     * skip first, then delete.
     */
    async deleteSchedule(id: number): Promise<void> {
      const pending = await driver.query<{ n: number }>(
        "SELECT COUNT(*) AS n FROM schedule_drafts WHERE schedule_id = ? AND status = 'pending'",
        [id],
      );
      const owed = pending[0]?.n ?? 0;
      if (owed > 0) {
        throw new RefusalError("refusal.scheduleHasDrafts", { count: owed });
      }
      const uid = await readRowUid(driver, "schedules", id);
      await driver.batch([
        {
          sql: "DELETE FROM schedule_drafts WHERE schedule_id = ?",
          params: [id],
        },
        { sql: "DELETE FROM schedules WHERE id = ?", params: [id] },
        ...deleteStatements(uid ? [{ table: "schedules", uid }] : []),
      ]);
    },

    /**
     * Draft every cycle the active schedules owe up to `today`.
     *
     * Called when the app opens and when the day rolls over — never by a
     * timer that posts money. One draft per missed cycle (D1), all in one
     * batch with each schedule's advanced `next_due_date`, so a half-run
     * cannot leave a schedule advanced past a draft it never made.
     *
     * A cycle that already has a draft is not drafted twice: the pairs are
     * read once and skipped, which is what makes a second open on the same
     * day a no-op rather than a duplicate.
     */
    async draftDueSchedules(today = todayLocal()): Promise<number> {
      const schedules = await driver.query<ScheduleRow>(
        "SELECT * FROM schedules WHERE active = 1 ORDER BY next_due_date, id",
      );
      if (schedules.length === 0) return 0;
      const existing = await driver.query<{
        schedule_id: number;
        due_date: string;
      }>("SELECT schedule_id, due_date FROM schedule_drafts");
      const seen = new Set(
        existing.map((row) => `${row.schedule_id}|${row.due_date}`),
      );
      const created = todayLocal();
      const statements: BatchStatement[] = [];
      const ops: OutboxEntry[] = [];
      let drafted = 0;
      for (const schedule of schedules) {
        const walk = walkDueCycles(
          schedule,
          schedule.next_due_date,
          today,
          schedule.end_date,
        );
        for (const due of walk.occurrences) {
          if (seen.has(`${schedule.id}|${due}`)) continue;
          const uid = newUid();
          statements.push({
            sql: `INSERT INTO schedule_drafts
                    (uid, schedule_id, due_date, amount_cents, category_id,
                     wallet_id, note, status, entry_uid, created_at)
                  VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?)`,
            params: [
              uid,
              schedule.id,
              due,
              schedule.amount_cents,
              schedule.category_id,
              schedule.wallet_id,
              schedule.note,
              created,
            ],
          });
          ops.push({
            table: "schedule_drafts",
            uid,
            kind: "create",
            fields: {
              schedule_uid: schedule.uid,
              due_date: due,
              amount_cents: schedule.amount_cents,
              category_uid: await parentUid(
                driver,
                "expense_categories",
                schedule.category_id,
              ),
              wallet_uid: await parentUid(
                driver,
                "wallets",
                schedule.wallet_id,
              ),
              note: schedule.note,
              status: "pending",
              entry_uid: null,
              created_at: created,
            },
          });
          drafted += 1;
        }
        // Past its end date the schedule stops asking, and it stays stopped.
        const ended =
          schedule.end_date !== null && walk.nextDueDate > schedule.end_date;
        const active = ended ? 0 : schedule.active;
        if (
          walk.nextDueDate !== schedule.next_due_date ||
          active !== schedule.active
        ) {
          statements.push({
            sql: "UPDATE schedules SET next_due_date = ?, active = ? WHERE id = ?",
            params: [walk.nextDueDate, active, schedule.id],
          });
          if (schedule.uid) {
            ops.push({
              table: "schedules",
              uid: schedule.uid,
              kind: "update",
              fields: { next_due_date: walk.nextDueDate, active },
            });
          }
        }
      }
      if (statements.length > 0) {
        await driver.batch([...statements, ...outboxStatements(ops)]);
      }
      return drafted;
    },

    /** The drafts waiting for a decision, oldest cycle first. */
    async listPendingDrafts(): Promise<PendingScheduleDraft[]> {
      return driver.query<PendingScheduleDraft>(
        `SELECT d.*, s.name AS schedule_name
           FROM schedule_drafts d
           JOIN schedules s ON s.id = d.schedule_id
          WHERE d.status = 'pending'
          ORDER BY d.due_date, d.id`,
      );
    },

    /**
     * Approve a pending draft: write an ordinary expense row through the one
     * ledger insert shape, and mark the draft approved with the uid it wrote.
     *
     * One batch, so the money and the decision that produced it land
     * together — a draft marked approved with no entry would hide a payment
     * that never happened, and an entry with the draft still pending would
     * offer to write it a second time.
     */
    async approveDraft(id: number): Promise<void> {
      return mutex.withLock(`draft:${id}`, async () => {
        const rows = await driver.query<ScheduleDraftRow>(
          "SELECT * FROM schedule_drafts WHERE id = ?",
          [id],
        );
        const draft = rows[0];
        if (!draft) throw new RefusalError("refusal.itemGone");
        if (draft.status !== "pending") return;
        const created = todayLocal();
        const entryUid = newUid();
        const entry = {
          amountCents: draft.amount_cents,
          categoryId: draft.category_id,
          walletId: draft.wallet_id,
          entryDate: draft.due_date,
          note: draft.note,
          uid: entryUid,
          createdAt: created,
        };
        await driver.batch([
          ledgerInsertStatement("expense", entry),
          {
            sql: "UPDATE schedule_drafts SET status = 'approved', entry_uid = ? WHERE id = ?",
            params: [entryUid, id],
          },
          ...outboxStatements([
            await ledgerCreateEntry(driver, "expense", entry),
            ...(draft.uid
              ? [
                  {
                    table: "schedule_drafts" as const,
                    uid: draft.uid,
                    kind: "update" as const,
                    fields: { status: "approved", entry_uid: entryUid },
                  },
                ]
              : []),
          ]),
        ]);
        notifyBudgetChanged();
      });
    },

    /**
     * Change a pending draft before approving it — the amount, or the note.
     *
     * A draft that is already approved or skipped is settled history and is
     * not edited; a settled draft is not offered for editing in the first
     * place, so this refuses rather than silently rewriting a decision.
     */
    async updateDraft(
      id: number,
      fields: { amountCents?: number; note?: string },
    ): Promise<void> {
      return mutex.withLock(`draft:${id}`, async () => {
        const rows = await driver.query<ScheduleDraftRow>(
          "SELECT * FROM schedule_drafts WHERE id = ?",
          [id],
        );
        const draft = rows[0];
        if (!draft) throw new RefusalError("refusal.itemGone");
        if (draft.status !== "pending") {
          throw new RefusalError("refusal.draftSettled");
        }
        const sets: string[] = [];
        const params: unknown[] = [];
        const changed: Record<string, unknown> = {};
        if (fields.amountCents !== undefined) {
          if (
            !Number.isSafeInteger(fields.amountCents) ||
            fields.amountCents <= 0
          ) {
            throw new RefusalError("refusal.amountPositive");
          }
          sets.push("amount_cents = ?");
          params.push(fields.amountCents);
          changed.amount_cents = fields.amountCents;
        }
        if (fields.note !== undefined) {
          sets.push("note = ?");
          params.push(fields.note);
          changed.note = fields.note;
        }
        if (sets.length === 0) return;
        params.push(id);
        await driver.batch([
          {
            sql: `UPDATE schedule_drafts SET ${sets.join(", ")} WHERE id = ?`,
            params,
          },
          ...outboxStatements(
            draft.uid
              ? [
                  {
                    table: "schedule_drafts" as const,
                    uid: draft.uid,
                    kind: "update" as const,
                    fields: changed,
                  },
                ]
              : [],
          ),
        ]);
      });
    },

    /**
     * Skip a pending draft: dismiss it without writing money, and leave the
     * schedule where it is (the skip is the decision, the next cycle is
     * already the schedule's `next_due_date`).
     */
    async skipDraft(id: number): Promise<void> {
      return mutex.withLock(`draft:${id}`, async () => {
        const rows = await driver.query<ScheduleDraftRow>(
          "SELECT * FROM schedule_drafts WHERE id = ?",
          [id],
        );
        const draft = rows[0];
        if (!draft) throw new RefusalError("refusal.itemGone");
        if (draft.status !== "pending") return;
        await driver.batch([
          {
            sql: "UPDATE schedule_drafts SET status = 'skipped' WHERE id = ?",
            params: [id],
          },
          ...outboxStatements(
            draft.uid
              ? [
                  {
                    table: "schedule_drafts" as const,
                    uid: draft.uid,
                    kind: "update" as const,
                    fields: { status: "skipped" },
                  },
                ]
              : [],
          ),
        ]);
      });
    },

    // -- Categories ---------------------------------------------------
    async listIncomeCategories(): Promise<IncomeCategoryRow[]> {
      return driver.query<IncomeCategoryRow>(
        "SELECT * FROM income_categories ORDER BY id",
      );
    },

    async createIncomeCategory(name: string): Promise<number> {
      const created = todayLocal();
      const uid = newUid();
      await driver.batch([
        {
          sql: "INSERT INTO income_categories (name, created_at, uid) VALUES (?, ?, ?)",
          params: [name, created, uid],
        },
        ...outboxStatements([
          {
            table: "income_categories",
            uid,
            kind: "create",
            fields: { name, created_at: created },
          },
        ]),
      ]);
      notifyBudgetChanged();
      return readRowId(driver, "income_categories", uid);
    },

    async listExpenseCategories(): Promise<ExpenseCategoryRow[]> {
      return driver.query<ExpenseCategoryRow>(
        "SELECT * FROM expense_categories ORDER BY id",
      );
    },

    async createExpenseCategory(name: string): Promise<number> {
      const created = todayLocal();
      const uid = newUid();
      await driver.batch([
        {
          sql: "INSERT INTO expense_categories (name, created_at, uid) VALUES (?, ?, ?)",
          params: [name, created, uid],
        },
        ...outboxStatements([
          {
            table: "expense_categories",
            uid,
            kind: "create",
            fields: { name, created_at: created },
          },
        ]),
      ]);
      notifyBudgetChanged();
      return readRowId(driver, "expense_categories", uid);
    },

    /** Rename an income category — entries follow the id, not the name. */
    async renameIncomeCategory(id: number, name: string): Promise<void> {
      const uid = await readRowUid(driver, "income_categories", id);
      await driver.batch([
        {
          sql: "UPDATE income_categories SET name = ? WHERE id = ?",
          params: [name, id],
        },
        ...outboxStatements(
          uid
            ? [
                {
                  table: "income_categories" as const,
                  uid,
                  kind: "update",
                  fields: { name },
                },
              ]
            : [],
        ),
      ]);
      notifyBudgetChanged();
    },

    /** Rename an expense category — entries follow the id, not the name. */
    async renameExpenseCategory(id: number, name: string): Promise<void> {
      const uid = await readRowUid(driver, "expense_categories", id);
      await driver.batch([
        {
          sql: "UPDATE expense_categories SET name = ? WHERE id = ?",
          params: [name, id],
        },
        ...outboxStatements(
          uid
            ? [
                {
                  table: "expense_categories" as const,
                  uid,
                  kind: "update",
                  fields: { name },
                },
              ]
            : [],
        ),
      ]);
      notifyBudgetChanged();
    },

    /**
     * Delete an expense category, only while unused (review P2-9). Its limit
     * cascades (`expense_limits.category_id ... ON DELETE CASCADE`), but
     * entries do not — an expense entry naming a deleted category would leave
     * the Budget's totals unable to explain themselves.
     *
     * `recurring_payments.category_id` has no ON DELETE action; null it out
     * first so deleting a category with only recurring rules attached does
     * not hit a foreign-key error.
     */
    async deleteExpenseCategory(id: number): Promise<void> {
      // Every reference that cannot simply unlink counts: entries, a
      // transfer's fee category (unlinking it alone would break the fee
      // CHECK), schedules, drafts, rules, splits and targets. Counting
      // only entries left the rest to refuse with a raw foreign-key or
      // CHECK error. Recurring payments unlink below; limits cascade.
      const rows = await driver.query<{ uses: number }>(
        `SELECT (SELECT COUNT(*) FROM expense_entries WHERE category_id = ?)
              + (SELECT COUNT(*) FROM transfers WHERE fee_category_id = ?)
              + (SELECT COUNT(*) FROM schedules WHERE category_id = ?)
              + (SELECT COUNT(*) FROM schedule_drafts WHERE category_id = ?)
              + (SELECT COUNT(*) FROM entry_rules WHERE category_id = ?)
              + (SELECT COUNT(*) FROM entry_splits WHERE category_id = ?)
              + (SELECT COUNT(*) FROM category_targets WHERE category_id = ?)
              AS uses`,
        [id, id, id, id, id, id, id],
      );
      const uses = rows[0]?.uses ?? 0;
      if (uses > 0) {
        throw new RefusalError(
          uses === 1
            ? "refusal.expenseCategoryInUseOne"
            : "refusal.expenseCategoryInUse",
          { count: uses },
        );
      }
      const uid = await readRowUid(driver, "expense_categories", id);
      await driver.batch([
        {
          sql: "UPDATE recurring_payments SET category_id = NULL WHERE category_id = ?",
          params: [id],
        },
        { sql: "DELETE FROM expense_categories WHERE id = ?", params: [id] },
        ...deleteStatements(uid ? [{ table: "expense_categories", uid }] : []),
      ]);
      notifyBudgetChanged();
    },

    /** Delete an income category, only while unused. */
    async deleteIncomeCategory(id: number): Promise<void> {
      const rows = await driver.query<{ uses: number }>(
        "SELECT COUNT(*) AS uses FROM income_entries WHERE category_id = ?",
        [id],
      );
      const uses = rows[0]?.uses ?? 0;
      if (uses > 0) {
        throw new RefusalError(
          uses === 1
            ? "refusal.incomeCategoryInUseOne"
            : "refusal.incomeCategoryInUse",
          { count: uses },
        );
      }
      const uid = await readRowUid(driver, "income_categories", id);
      await driver.batch([
        { sql: "DELETE FROM income_categories WHERE id = ?", params: [id] },
        ...deleteStatements(uid ? [{ table: "income_categories", uid }] : []),
      ]);
      notifyBudgetChanged();
    },

    /**
     * How many entries name this category — the page shows this next to the
     * delete control, so an in-use category explains itself before it is
     * clicked rather than only in the error afterwards.
     */
    async expenseCategoryUsage(id: number): Promise<number> {
      const rows = await driver.query<{ uses: number }>(
        "SELECT COUNT(*) AS uses FROM expense_entries WHERE category_id = ?",
        [id],
      );
      return rows[0]?.uses ?? 0;
    },

    // -- Income / expense entries --------------------------------------
    /** Create an income ledger row, its op committing in the same batch. */
    async createIncomeEntry(input: EntryInput): Promise<number> {
      return insertEntry("income", input);
    },

    /** Create an expense ledger row, its op committing in the same batch. */
    /**
     * Write one expense, with its split parts when the form has them.
     *
     * The row keeps the FIRST part's category so the NOT NULL column is
     * filled; every category report counts the parts in place of the row, so
     * that column never double counts (see {@link monthlySummary}).
     */
    async createExpenseEntry(
      input: EntryInput,
      splits: SplitPart[] = [],
    ): Promise<number> {
      const first = splits[0];
      return insertEntry(
        "expense",
        first ? { ...input, categoryId: first.categoryId } : input,
        splits,
      );
    },

    /**
     * The wallet and category the writer used last, for a form that opens
     * prefilled. `null` when no expense exists yet — the form then chooses the
     * first available rows rather than inventing one.
     */
    async lastExpenseDefaults(): Promise<{
      wallet_id: number;
      category_id: number;
    } | null> {
      const rows = await driver.query<{
        wallet_id: number;
        category_id: number;
      }>(
        "SELECT wallet_id, category_id FROM expense_entries ORDER BY id DESC LIMIT 1",
      );
      return rows[0] ?? null;
    },

    /**
     * Partial update: only the provided fields are written (`undefined`
     * leaves the column unchanged; explicit `null` clears a nullable one), and
     * the op records exactly those fields (§6.1).
     */
    async updateIncomeEntry(
      id: number,
      fields: Partial<EntryInput>,
    ): Promise<void> {
      return updateEntry("income", id, fields);
    },

    /** Partial update: only the provided fields are written (see above). */
    async updateExpenseEntry(
      id: number,
      fields: Partial<EntryInput>,
      splits?: SplitPart[],
    ): Promise<void> {
      const first = splits?.[0];
      return updateEntry(
        "expense",
        id,
        first ? { ...fields, categoryId: first.categoryId } : fields,
        splits,
      );
    },

    async deleteIncomeEntry(id: number): Promise<void> {
      return deleteEntry("income", id);
    },

    /**
     * Turn an entry into the other kind — income to expense, or back (review
     * P2-9). The Income/Expense toggle used to be disabled while editing, so an
     * entry logged as the wrong kind could only be fixed by deleting it and
     * retyping it, which loses the note and the date unless both are remembered.
     *
     * This carries them: the old row is removed and the new one inserted with
     * the amount, date, note and the newly chosen category and wallet. The two
     * tables are genuinely different facts, so the row cannot be `UPDATE`d
     * across — it has to be replaced — but "replace" here means "the same
     * transaction, counted the other way", not "a new transaction".
     *
     * **Both statements go in one `driver.batch`, and that is the whole point.**
     * `db::batch` is a single transaction, so the entry is never briefly absent
     * from the day's totals and never momentarily present in both tables —
     * either would show the user a total that is wrong, which is the one thing a
     * money ledger may not do. Two separate calls would allow exactly that: an
     * INSERT that succeeded beside a failed DELETE double-counts the
     * transaction.
     *
     * No id comes back, and deliberately: the replacement necessarily has a new
     * one, and the caller re-reads the day from the database rather than
     * tracking a row id across a kind change.
     */
    async convertEntry(
      from: "income" | "expense",
      id: number,
      input: EntryInput,
    ): Promise<void> {
      assertWholeCents(input.amountCents);
      const toKind: LedgerKind = from === "income" ? "expense" : "income";
      const fromTable = ledgerTable(from);
      const toTable = ledgerTable(toKind);
      // A conversion is one record dying and another being born, so it records
      // exactly that: a delete op for the old uid, a create op for the new row's
      // own uid. Anything less would leave the peer counting the old entry
      // forever and never seeing the replacement.
      const uid = await readRowUid(driver, fromTable, id);
      const replacementUid = newUid();
      const created = todayLocal();
      await driver.batch([
        { sql: `DELETE FROM ${fromTable} WHERE id = ?`, params: [id] },
        ledgerInsertStatement(toKind, {
          ...input,
          uid: replacementUid,
          createdAt: created,
        }),
        ...deleteStatements(uid ? [{ table: fromTable, uid }] : []),
        ...outboxStatements([
          {
            table: toTable,
            uid: replacementUid,
            kind: "create",
            fields: {
              amount_cents: input.amountCents,
              category_uid: await parentUid(
                driver,
                categoryTable(toKind),
                input.categoryId,
              ),
              wallet_uid: await parentUid(driver, "wallets", input.walletId),
              entry_date: input.entryDate,
              note: input.note ?? "",
              created_at: created,
            },
          },
        ]),
      ]);
      notifyBudgetChanged();
    },

    async deleteExpenseEntry(id: number): Promise<void> {
      return deleteEntry("expense", id);
    },

    /**
     * Both entry totals for one day, summed in SQL — one statement, always
     * one row (I3).
     *
     * `listDayEntries` returns every row of the day, which is what the Budget
     * page's list needs and what the 30-second LAN share publisher must not do:
     * the snapshot publishes two numbers, so the cost of that read used to
     * grow with the day's activity while its answer never changed size. This
     * is that sum pushed to the database; the rows stay where a list is
     * actually drawn.
     */
    async dayTotals(entryDate: string): Promise<DayTotals> {
      const rows = await driver.query<{
        income_cents: number;
        expense_cents: number;
      }>(
        `SELECT (SELECT COALESCE(SUM(amount_cents), 0) FROM income_entries  WHERE entry_date = ?)
                    AS income_cents,
                (SELECT COALESCE(SUM(amount_cents), 0) FROM expense_entries WHERE entry_date = ?)
                    AS expense_cents`,
        [entryDate, entryDate],
      );
      const row = rows[0];
      return {
        incomeCents: row?.income_cents ?? 0,
        expenseCents: row?.expense_cents ?? 0,
      };
    },

    /**
     * One wallet's entries, newest first — the phone's wallet detail.
     *
     * Read-only by construction: there is no edit or delete counterpart on the
     * mobile surface, and this method only ever SELECTs. `limit` is applied in
     * SQL so a busy wallet transfers a screenful, not its whole history.
     */
    async listWalletEntries(
      walletId: number,
      limit = 50,
    ): Promise<WalletEntryRow[]> {
      return driver.query<WalletEntryRow>(
        `SELECT 'income' AS kind, id, uid, amount_cents, category_id, wallet_id, entry_date, note, created_at
           FROM income_entries WHERE wallet_id = ?
         UNION ALL
         SELECT 'expense' AS kind, id, uid, amount_cents, category_id, wallet_id, entry_date, note, created_at
           FROM expense_entries WHERE wallet_id = ?
         ORDER BY entry_date DESC, id DESC
         LIMIT ?`,
        [walletId, walletId, limit],
      );
    },

    /** Both entry kinds for one day — the daily list view. */
    async listDayEntries(entryDate: string): Promise<DayEntry[]> {
      const rows = await driver.query<DayEntry>(
        `SELECT 'income' AS kind, id, amount_cents, category_id, wallet_id, entry_date, note, created_at
           FROM income_entries WHERE entry_date = ?
         UNION ALL
         SELECT 'expense' AS kind, id, amount_cents, category_id, wallet_id, entry_date, note, created_at
           FROM expense_entries WHERE entry_date = ?
         ORDER BY kind, id`,
        [entryDate, entryDate],
      );
      return rows;
    },

    /**
     * Money in and out over `[from, to)` — the weekly review's figures.
     * Range predicates so each ledger's `entry_date` index answers; two
     * sums, not two per day.
     */
    async rangeMoneyTotals(
      from: string,
      to: string,
    ): Promise<{ incomeCents: number; expenseCents: number }> {
      const [incomeRows, expenseRows] = await Promise.all([
        driver.query<{ total: number }>(
          "SELECT COALESCE(SUM(amount_cents), 0) AS total FROM income_entries WHERE entry_date >= ? AND entry_date < ?",
          [from, to],
        ),
        driver.query<{ total: number }>(
          "SELECT COALESCE(SUM(amount_cents), 0) AS total FROM expense_entries WHERE entry_date >= ? AND entry_date < ?",
          [from, to],
        ),
      ]);
      return {
        incomeCents: incomeRows[0]?.total ?? 0,
        expenseCents: expenseRows[0]?.total ?? 0,
      };
    },

    /**
     * Money in and out per day over `[from, to)` — the calendar's day marks.
     *
     * One grouped read per ledger rather than one read per day: a month is 31
     * cells and asking 62 questions to paint them would be the fan-out this
     * codebase already removed from habits.
     */
    async dailyMoneyTotals(
      from: string,
      to: string,
    ): Promise<{ date: string; incomeCents: number; expenseCents: number }[]> {
      const [incomeRows, expenseRows] = await Promise.all([
        driver.query<{ day: string; total: number }>(
          "SELECT entry_date AS day, COALESCE(SUM(amount_cents), 0) AS total FROM income_entries WHERE entry_date >= ? AND entry_date < ? GROUP BY entry_date",
          [from, to],
        ),
        driver.query<{ day: string; total: number }>(
          "SELECT entry_date AS day, COALESCE(SUM(amount_cents), 0) AS total FROM expense_entries WHERE entry_date >= ? AND entry_date < ? GROUP BY entry_date",
          [from, to],
        ),
      ]);
      const byDate = new Map<
        string,
        { incomeCents: number; expenseCents: number }
      >();
      for (const row of incomeRows) {
        byDate.set(row.day, { incomeCents: row.total, expenseCents: 0 });
      }
      for (const row of expenseRows) {
        const day = byDate.get(row.day);
        if (day) day.expenseCents = row.total;
        else byDate.set(row.day, { incomeCents: 0, expenseCents: row.total });
      }
      return [...byDate.entries()]
        .map(([date, totals]) => ({ date, ...totals }))
        .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    },

    // -- Summaries (monthly / yearly / per-category) --------------------
    // Range predicates (`entry_date >= from AND entry_date < to`) rather than
    // `substr(entry_date, 1, 7) = ?`: a function of the column cannot use the
    // date indexes, so the substr form was a full scan.
    async monthlySummary(yearMonth: string): Promise<MonthSummary> {
      const { from, to } = monthRange(yearMonth);
      const [incomeRows, expenseRows, incomeByCat, expenseByCat] =
        await Promise.all([
          driver.query<{ total: number }>(
            "SELECT COALESCE(SUM(amount_cents), 0) AS total FROM income_entries WHERE entry_date >= ? AND entry_date < ?",
            [from, to],
          ),
          driver.query<{ total: number }>(
            "SELECT COALESCE(SUM(amount_cents), 0) AS total FROM expense_entries WHERE entry_date >= ? AND entry_date < ?",
            [from, to],
          ),
          driver.query<CategoryTotal>(
            "SELECT category_id, SUM(amount_cents) AS total_cents FROM income_entries WHERE entry_date >= ? AND entry_date < ? GROUP BY category_id",
            [from, to],
          ),
          // The month's spending per category, with a split entry's parts in
          // place of its row (the row counts only without parts).
          driver.query<CategoryTotal>(
            `SELECT category_id, SUM(part_cents) AS total_cents FROM (
               SELECT e.category_id AS category_id, e.amount_cents AS part_cents
                 FROM expense_entries e
                WHERE e.entry_date >= ? AND e.entry_date < ?
                  AND NOT EXISTS (SELECT 1 FROM entry_splits s WHERE s.entry_id = e.id)
               UNION ALL
               SELECT s.category_id AS category_id, s.amount_cents AS part_cents
                 FROM entry_splits s
                 JOIN expense_entries e ON e.id = s.entry_id
                WHERE e.entry_date >= ? AND e.entry_date < ?
             ) GROUP BY category_id`,
            [from, to, from, to],
          ),
        ]);
      return {
        incomeCents: incomeRows[0]?.total ?? 0,
        expenseCents: expenseRows[0]?.total ?? 0,
        incomeByCategory: incomeByCat,
        expenseByCategory: expenseByCat,
      };
    },

    async yearlySummary(
      year: string,
    ): Promise<{ incomeCents: number; expenseCents: number }> {
      const { from, to } = yearRange(year);
      const [incomeRows, expenseRows] = await Promise.all([
        driver.query<{ total: number }>(
          "SELECT COALESCE(SUM(amount_cents), 0) AS total FROM income_entries WHERE entry_date >= ? AND entry_date < ?",
          [from, to],
        ),
        driver.query<{ total: number }>(
          "SELECT COALESCE(SUM(amount_cents), 0) AS total FROM expense_entries WHERE entry_date >= ? AND entry_date < ?",
          [from, to],
        ),
      ]);
      return {
        incomeCents: incomeRows[0]?.total ?? 0,
        expenseCents: expenseRows[0]?.total ?? 0,
      };
    },

    /**
     * All twelve month buckets for one year in four statements, in month order.
     *
     * The Year view used to call {@link monthlySummary} twelve times (48
     * statements per render). Grouping by
     * `substr(entry_date, 1, 7)` in the *select list* is fine: the range
     * predicate has already narrowed the rows, so no index is bypassed.
     */
    async yearSummary(year: string): Promise<MonthSummary[]> {
      const { from, to } = yearRange(year);
      const [
        incomeByMonth,
        expenseByMonth,
        incomeCatByMonth,
        expenseCatByMonth,
      ] = await Promise.all([
        driver.query<{ ym: string; total: number }>(
          "SELECT substr(entry_date, 1, 7) AS ym, COALESCE(SUM(amount_cents), 0) AS total FROM income_entries WHERE entry_date >= ? AND entry_date < ? GROUP BY ym",
          [from, to],
        ),
        driver.query<{ ym: string; total: number }>(
          "SELECT substr(entry_date, 1, 7) AS ym, COALESCE(SUM(amount_cents), 0) AS total FROM expense_entries WHERE entry_date >= ? AND entry_date < ? GROUP BY ym",
          [from, to],
        ),
        driver.query<{ ym: string; category_id: number; total_cents: number }>(
          "SELECT substr(entry_date, 1, 7) AS ym, category_id, SUM(amount_cents) AS total_cents FROM income_entries WHERE entry_date >= ? AND entry_date < ? GROUP BY ym, category_id",
          [from, to],
        ),
        driver.query<{ ym: string; category_id: number; total_cents: number }>(
          "SELECT substr(entry_date, 1, 7) AS ym, category_id, SUM(amount_cents) AS total_cents FROM expense_entries WHERE entry_date >= ? AND entry_date < ? GROUP BY ym, category_id",
          [from, to],
        ),
      ]);
      const months: MonthSummary[] = [];
      for (let i = 1; i <= 12; i++) {
        const ym = `${year}-${String(i).padStart(2, "0")}`;
        months.push({
          incomeCents: incomeByMonth.find((r) => r.ym === ym)?.total ?? 0,
          expenseCents: expenseByMonth.find((r) => r.ym === ym)?.total ?? 0,
          incomeByCategory: incomeCatByMonth
            .filter((r) => r.ym === ym)
            .map((r) => ({
              category_id: r.category_id,
              total_cents: r.total_cents,
            })),
          expenseByCategory: expenseCatByMonth
            .filter((r) => r.ym === ym)
            .map((r) => ({
              category_id: r.category_id,
              total_cents: r.total_cents,
            })),
        });
      }
      return months;
    },

    // -- Expense limits -------------------------------------------------
    async getLimit(categoryId: number): Promise<ExpenseLimitRow | undefined> {
      const rows = await driver.query<ExpenseLimitRow>(
        "SELECT * FROM expense_limits WHERE category_id = ?",
        [categoryId],
      );
      return rows[0];
    },

    async setLimit(categoryId: number, limitCents: number): Promise<void> {
      assertWholeCents(limitCents);
      await driver.execute(
        `INSERT INTO expense_limits (category_id, limit_cents) VALUES (?, ?)
         ON CONFLICT(category_id) DO UPDATE SET limit_cents = excluded.limit_cents`,
        [categoryId, limitCents],
      );
    },

    async deleteLimit(categoryId: number): Promise<void> {
      await driver.execute("DELETE FROM expense_limits WHERE category_id = ?", [
        categoryId,
      ]);
    },

    /** Spend so far this month + limit + status, for the 80%/exceeded warnings. */
    async limitStatusFor(
      categoryId: number,
      yearMonth: string,
    ): Promise<{
      spentCents: number;
      limitCents: number | null;
      status: LimitStatus;
    }> {
      const { from, to } = monthRange(yearMonth);
      const [spentRows, limit] = await Promise.all([
        // A split entry's parts replace it: the row counts only when it has
        // none (`NOT EXISTS`), so a share counts in the category it names
        // and nowhere else, and the count still adds up to the day's total.
        driver.query<{ total: number }>(
          `SELECT COALESCE(SUM(part_cents), 0) AS total FROM (
             SELECT e.amount_cents AS part_cents
               FROM expense_entries e
              WHERE e.category_id = ? AND e.entry_date >= ? AND e.entry_date < ?
                AND NOT EXISTS (SELECT 1 FROM entry_splits s WHERE s.entry_id = e.id)
             UNION ALL
             SELECT s.amount_cents AS part_cents
               FROM entry_splits s
               JOIN expense_entries e ON e.id = s.entry_id
              WHERE s.category_id = ? AND e.entry_date >= ? AND e.entry_date < ?
           )`,
          [categoryId, from, to, categoryId, from, to],
        ),
        this.getLimit(categoryId),
      ]);
      const spentCents = spentRows[0]?.total ?? 0;
      const limitCents = limit?.limit_cents ?? null;
      return {
        spentCents,
        limitCents,
        status: limitStatus(spentCents, limitCents),
      };
    },

    /**
     * Spend + limit for every expense category in one statement.
     *
     * The Limits view used to call {@link limitStatusFor} once per category
     * (2N+1 statements per render). This keeps the
     * same numbers with a fixed cost, and reports categories with no
     * `expense_limits` row as `limitCents: null` so the UI still lists them.
     */
    async limitStatuses(yearMonth: string): Promise<LimitStatusInput[]> {
      const { from, to } = monthRange(yearMonth);
      const rows = await driver.query<{
        id: number;
        limit_cents: number | null;
        spent_cents: number;
      }>(
        // Every category's month, with a split entry's parts in place of it
        // — the same rule as `limitStatusFor`, kept in one statement.
        `SELECT c.id,
                el.limit_cents,
                COALESCE(spent.total_cents, 0) AS spent_cents
           FROM expense_categories c
           LEFT JOIN expense_limits el ON el.category_id = c.id
           LEFT JOIN (
             SELECT category_id, SUM(part_cents) AS total_cents FROM (
               SELECT e.category_id AS category_id, e.amount_cents AS part_cents
                 FROM expense_entries e
                WHERE e.entry_date >= ? AND e.entry_date < ?
                  AND NOT EXISTS (SELECT 1 FROM entry_splits s WHERE s.entry_id = e.id)
               UNION ALL
               SELECT s.category_id AS category_id, s.amount_cents AS part_cents
                 FROM entry_splits s
                 JOIN expense_entries e ON e.id = s.entry_id
                WHERE e.entry_date >= ? AND e.entry_date < ?
             ) GROUP BY category_id
           ) spent ON spent.category_id = c.id
           GROUP BY c.id
           ORDER BY c.id`,

        [from, to, from, to],
      );
      return rows.map((r) => ({
        categoryId: r.id,
        spentCents: r.spent_cents,
        limitCents: r.limit_cents,
      }));
    },

    // -- Recurring payments ---------------------------------------------
    async listRecurring(
      includeInactive = false,
    ): Promise<RecurringPaymentRow[]> {
      const sql = includeInactive
        ? "SELECT * FROM recurring_payments ORDER BY next_due_date, id"
        : "SELECT * FROM recurring_payments WHERE active = 1 ORDER BY next_due_date, id";
      return driver.query<RecurringPaymentRow>(sql);
    },

    async createRecurring(input: RecurringInput): Promise<number> {
      assertWholeCents(input.amountCents);
      const r = await driver.execute(
        `INSERT INTO recurring_payments
           (title, amount_cents, category_id, wallet_id, frequency, next_due_date, note, active, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`,
        [
          input.title,
          input.amountCents,
          input.categoryId ?? null,
          input.walletId ?? null,
          input.frequency,
          input.nextDueDate,
          input.note ?? "",
          todayLocal(),
        ],
      );
      return r.lastInsertRowid;
    },

    async getRecurring(id: number): Promise<RecurringPaymentRow | undefined> {
      const rows = await driver.query<RecurringPaymentRow>(
        "SELECT * FROM recurring_payments WHERE id = ?",
        [id],
      );
      return rows[0];
    },

    async setRecurringActive(id: number, active: boolean): Promise<void> {
      // Same `recurring:${id}` key as `markRecurringPaid` (J3): pausing a
      // rule the mark is mid-way through booking must queue, not interleave
      // with its read-compute-write.
      return mutex.withLock(`recurring:${id}`, async () => {
        await driver.execute(
          "UPDATE recurring_payments SET active = ? WHERE id = ?",
          [active ? 1 : 0, id],
        );
      });
    },

    /**
     * Partial update for a recurring rule (review P2-9). `undefined` leaves a
     * column alone; an explicit `null` clears a nullable one.
     *
     * The amount must stay positive to match the schema's own CHECK, so a typo
     * that would have been rejected by the database is refused here with a
     * sentence a person can act on.
     */
    async updateRecurring(
      id: number,
      fields: Partial<RecurringInput>,
    ): Promise<void> {
      // Same `recurring:${id}` key as `markRecurringPaid` (J3): an edit
      // landing after the mark read the rule but before its batch commits
      // would have its `next_due_date` overwritten by the mark's stale
      // `advanceDate`, while the occurrences it books use the stale amount
      // and frequency.
      return mutex.withLock(`recurring:${id}`, async () => {
        const sets: string[] = [];
        const params: unknown[] = [];
        if (fields.title !== undefined) {
          sets.push("title = ?");
          params.push(fields.title);
        }
        if (fields.amountCents !== undefined) {
          if (fields.amountCents <= 0) {
            throw new RefusalError("refusal.amountPositive");
          }
          sets.push("amount_cents = ?");
          params.push(fields.amountCents);
        }
        if (fields.categoryId !== undefined) {
          sets.push("category_id = ?");
          params.push(fields.categoryId);
        }
        if (fields.walletId !== undefined) {
          sets.push("wallet_id = ?");
          params.push(fields.walletId);
        }
        if (fields.frequency !== undefined) {
          sets.push("frequency = ?");
          params.push(fields.frequency);
        }
        if (fields.nextDueDate !== undefined) {
          sets.push("next_due_date = ?");
          params.push(fields.nextDueDate);
        }
        if (fields.note !== undefined) {
          sets.push("note = ?");
          params.push(fields.note);
        }
        if (sets.length === 0) return;
        params.push(id);
        await driver.execute(
          `UPDATE recurring_payments SET ${sets.join(", ")} WHERE id = ?`,
          params,
        );
      });
    },

    /**
     * Delete a recurring rule (review P2-9). Pause/resume was the only escape
     * before, so a rule created by mistake or abandoned for good stayed in the
     * list forever.
     *
     * Expense entries it already produced are left alone — cash basis,
     * same as a job's income entries.
     */
    async deleteRecurring(id: number): Promise<void> {
      // Same `recurring:${id}` key as `markRecurringPaid` (J3): a delete
      // landing inside the mark's read-compute-write would book phantom
      // expense entries for a rule that no longer exists.
      return mutex.withLock(`recurring:${id}`, async () => {
        await driver.execute("DELETE FROM recurring_payments WHERE id = ?", [
          id,
        ]);
      });
    },

    /** See {@link dueOccurrences} — same capped walk, kept on the repo API. */
    occurrencesDue(
      rule: Pick<RecurringPaymentRow, "frequency" | "next_due_date">,
      onDate: string,
    ): string[] {
      return dueOccurrences(rule, onDate);
    },

    /**
     * Mark a recurring payment paid up to `onDate`: creates one expense entry
     * per due occurrence and advances next_due_date past the last one — all
     * as a single batch write. Returns the created entry dates (oldest first).
     */
    async markRecurringPaid(
      id: number,
      onDate: string,
      fallback: { categoryId: number; walletId: number },
    ): Promise<string[]> {
      // Serialized per rule: two interleaved calls must not insert the same
      // occurrences twice (the UI also guards with busyId — defense in depth).
      return mutex.withLock(`recurring:${id}`, async () => {
        const rule = await this.getRecurring(id);
        if (!rule) throw new RefusalError("refusal.itemGone");
        const dates = this.occurrencesDue(rule, onDate);
        if (dates.length === 0) return [];
        const categoryId = rule.category_id ?? fallback.categoryId;
        const walletId = rule.wallet_id ?? fallback.walletId;
        const created = todayLocal();
        // Each booked occurrence is a real expense entry in a synced table, so
        // each one records its own create op (§6.1); the rule's own catch-up
        // (`next_due_date`, a §2.2 desktop-only row) records nothing.
        const bookedCategoryUid = await parentUid(
          driver,
          "expense_categories",
          categoryId,
        );
        const bookedWalletUid = await parentUid(driver, "wallets", walletId);
        const booked = dates.map((due) => {
          const uid = newUid();
          return {
            uid,
            due,
            statement: ledgerInsertStatement("expense", {
              amountCents: rule.amount_cents,
              categoryId,
              walletId,
              entryDate: due,
              note: rule.title,
              createdAt: created,
              uid,
            }),
          };
        });
        const lastDue = dates[dates.length - 1];
        if (lastDue === undefined) {
          throw new RefusalError("refusal.dataMissing");
        }
        await driver.batch([
          ...booked.map((entry) => entry.statement),
          {
            sql: "UPDATE recurring_payments SET next_due_date = ? WHERE id = ?",
            params: [advanceDate(lastDue, rule.frequency), id],
          },
          ...outboxStatements(
            booked.map((entry) => ({
              table: "expense_entries" as const,
              uid: entry.uid,
              kind: "create" as const,
              fields: {
                amount_cents: rule.amount_cents,
                category_uid: bookedCategoryUid,
                wallet_uid: bookedWalletUid,
                entry_date: entry.due,
                note: rule.title,
                created_at: created,
              },
            })),
          ),
        ]);
        notifyBudgetChanged();
        return dates;
      });
    },
  };
}
