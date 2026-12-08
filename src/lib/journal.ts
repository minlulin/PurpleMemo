// Journal repository: one entry per calendar day, month navigation.

import type { DataDriver } from "../data/driver.ts";
import {
  datesInMonth,
  isValidISODate,
  monthRange,
  todayLocal,
} from "./dates.ts";
import type { MessageKey, MessageParams } from "./i18n.ts";
import { createTrashRepo } from "./trash.ts";
import type { JournalEntryRow } from "./types.ts";

const MONTH_KEYS = [
  "month.01",
  "month.02",
  "month.03",
  "month.04",
  "month.05",
  "month.06",
  "month.07",
  "month.08",
  "month.09",
  "month.10",
  "month.11",
  "month.12",
] as const satisfies readonly MessageKey[];

/**
 * The month grids' day headings, Sunday-first. Shared by Journal and Habits:
 * both render the same seven columns, so a second copy would be a second
 * place to forget a day.
 */
export const DAY_LABEL_KEYS = [
  "weekday.sun",
  "weekday.mon",
  "weekday.tue",
  "weekday.wed",
  "weekday.thu",
  "weekday.fri",
  "weekday.sat",
] as const satisfies readonly MessageKey[];

/** Render a message in the caller's locale — `useT()` inside a component. */
type MonthTranslator = (key: MessageKey, params?: MessageParams) => string;

/** One cell of the month grid: a date with its entry marker, or a blank. */
export type MonthGridCell = { date: string; hasEntry: boolean } | null;

/**
 * Build the month grid for `yyyy-mm`: weeks of 7 cells,
 * **Sunday-start** (English UI, `getDay()` 0=Sunday), leading/trailing `null`
 * blanks, `hasEntry` flagging days that have a journal entry. Invalid
 * year-month strings yield `[]`.
 */
export function buildMonthGrid(
  yearMonth: string,
  entryDates: Iterable<string>,
): MonthGridCell[][] {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(yearMonth)) return [];
  const entries = new Set(entryDates);
  const days = datesInMonth(yearMonth);
  const firstDay =
    days[0] !== undefined ? new Date(`${days[0]}T00:00:00`).getDay() : 0;
  const cells: MonthGridCell[] = Array.from({ length: firstDay }, () => null);
  for (const date of days) cells.push({ date, hasEntry: entries.has(date) });
  while (cells.length % 7 !== 0) cells.push(null);
  const weeks: MonthGridCell[][] = [];
  for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7));
  return weeks;
}

/**
 * React key for one grid week: the date of its first dated cell. Every week
 * `buildMonthGrid` emits has one — leading blanks are at most 6 (`getDay()`
 * 0–6), trailing padding at most 6, and a month runs 28–31 days — so there is
 * no blank-week shape to fabricate a fallback key for (D12). Reaching the
 * throw means the grid itself is broken, not that the row should render
 * under an invented key.
 */
export function weekRowKey(week: MonthGridCell[]): string {
  for (const cell of week) {
    if (cell !== null) return cell.date;
  }
  throw new Error("buildMonthGrid emitted a week with no dated cell");
}

/**
 * Month label for a grid or list header ("October 2026"), "" if invalid.
 *
 * The month name and the word order around the year both come from the
 * catalogue: Burmese reads "၂၀၂၆ ခုနှစ် အောက်တိုဘာလ", so the page cannot be
 * translated while the heading stays English — F6's month-label follow-up.
 */
export function monthLabel(yearMonth: string, t: MonthTranslator): string {
  const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(yearMonth);
  const month = match?.[2];
  const year = match?.[1];
  if (month === undefined || year === undefined) return "";
  const key = MONTH_KEYS[Number(month) - 1];
  return key === undefined ? "" : t("month.year", { month: t(key), year });
}

/**
 * The sidebar's recent-entries list: the days that hold an entry, newest
 * first, deduped and capped. ISO dates sort as plain strings, so no date
 * parsing is needed; invalid strings are dropped, never rendered.
 */
export const RECENT_ENTRY_LIMIT = 12;

export function recentEntryDates(
  entryDates: Iterable<string>,
  limit: number = RECENT_ENTRY_LIMIT,
): string[] {
  return [...new Set(entryDates)]
    .filter((date) => isValidISODate(date))
    .sort()
    .reverse()
    .slice(0, limit);
}

export function createJournalRepo(
  driver: DataDriver,
  trash = createTrashRepo(driver),
) {
  return {
    async getEntry(entryDate: string): Promise<JournalEntryRow | undefined> {
      const rows = await driver.query<JournalEntryRow>(
        "SELECT * FROM journal_entries WHERE entry_date = ?",
        [entryDate],
      );
      return rows[0];
    },

    /**
     * Insert or replace the day's entry (entry_date is UNIQUE).
     *
     * The date is validated here — the write side — because the row is read
     * back into export paths (`journalExportPath`) with no `CHECK` on the
     * column: a date from an imported payload must never leave this function.
     */
    async upsertEntry(entryDate: string, content: string): Promise<void> {
      if (!isValidISODate(entryDate)) {
        throw new Error(`Invalid journal entry date: ${entryDate}`);
      }
      await driver.execute(
        `INSERT INTO journal_entries (entry_date, content, created_at, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(entry_date) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at`,
        [entryDate, content, todayLocal(), todayLocal()],
      );
    },

    async deleteEntry(entryDate: string): Promise<void> {
      const entry = await this.getEntry(entryDate);
      if (entry) await trash.trashEntity("journal_entry", entry.id);
    },

    /**
     * The entries written on today's month-day in an EARLIER year, newest
     * year first (On This Day on the Dashboard). Pure read, no schema change.
     *
     * "Earlier years" is strict: today's own entry is what the Journal page
     * is showing, so resurfacing it would be the one row that tells the reader
     * nothing new. The year decides it, compared as the `yyyy` prefix, so a row
     * written earlier today cannot slip in as "earlier".
     *
     * This is the one date filter a range cannot express (`dates.ts` states
     * the rule for every other one), so `substr(entry_date, 6, 5)` scans — the
     * same trade the Memories card made before schema v14 gave it an
     * expression index. A personal journal is thousands of rows, not millions,
     * and this is one bounded read per Dashboard load; if it ever measures
     * slow, the fix is the same expression index for this column.
     */
    async onThisDay(today = todayLocal()): Promise<JournalEntryRow[]> {
      return driver.query<JournalEntryRow>(
        "SELECT * FROM journal_entries WHERE substr(entry_date, 6, 5) = ? AND entry_date < ? ORDER BY entry_date DESC",
        [today.slice(5, 10), today],
      );
    },

    /**
     * How many entries were written in `[from, to)` — the weekly review's
     * count. Range predicate on `entry_date`, so the unique index answers it
     * without a scan (the review never reads the bodies).
     */
    async countInRange(from: string, to: string): Promise<number> {
      const rows = await driver.query<{ count: number }>(
        "SELECT COUNT(*) AS count FROM journal_entries WHERE entry_date >= ? AND entry_date < ?",
        [from, to],
      );
      return rows[0]?.count ?? 0;
    },

    /**
     * Days of `yyyy-mm` that have an entry — the month grid's marked days.
     * Range predicate so the `entry_date` index is used instead of a scan.
     */
    async datesInMonth(yearMonth: string): Promise<string[]> {
      const { from, to } = monthRange(yearMonth);
      const rows = await driver.query<{ entry_date: string }>(
        "SELECT entry_date FROM journal_entries WHERE entry_date >= ? AND entry_date < ? ORDER BY entry_date",
        [from, to],
      );
      return rows.map((r) => r.entry_date);
    },
  };
}
