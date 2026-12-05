// The calendar's month grid, across every module.
//
// One pure builder over rows a month's read already carries: tasks by due
// date, journal entries, habit check-ins, money by day, water totals and the
// built-in Myanmar observances. Nothing is stored.
//
// The grid follows the Journal calendar's shape (leading blanks to the first
// weekday, whole weeks), and its rules are pinned by tests: the offset,
// February in a leap year, a month ending mid-week and a year boundary. Dates
// are local `yyyy-mm-dd` strings throughout — the codebase's date rule — and
// the weekday is read from local midnight, never UTC, or a month could start
// a day early west of Greenwich.

import { datesInMonth } from "./dates.ts";
import { type MyanmarCalendarDay, myanmarDaysOn } from "./myanmarCalendar.ts";

/** The rows the grid reads, all already scoped to the month by their query. */
export interface CalendarSource {
  /** Open tasks; a task with no due date has no day on the grid. */
  tasks: readonly {
    id: number;
    title: string;
    due_date: string | null;
  }[];
  /** Days with a journal entry (`journalRepo.datesInMonth`). */
  journalDates: readonly string[];
  /** Done check-ins with their habit's name (skips are not check-ins). */
  habitCheckIns: readonly { date: string; habitName: string }[];
  /** Money per day, both ledgers summed by the query. */
  money: readonly {
    date: string;
    incomeCents: number;
    expenseCents: number;
  }[];
  /** Water per day, from `dailyTotals`. */
  water: readonly { date: string; totalMl: number }[];
  /** The daily water goal, or null when none is set. */
  waterGoalMl: number | null;
}

/** A month with nothing in it: the first paint, before the read lands. */
export const EMPTY_CALENDAR_SOURCE: CalendarSource = {
  tasks: [],
  journalDates: [],
  habitCheckIns: [],
  money: [],
  water: [],
  waterGoalMl: null,
};

/** What one day holds. Counts, not rows: the cell is a square, the day list is not. */
export interface CalendarDaySummary {
  date: string;
  taskCount: number;
  hasJournal: boolean;
  habitCount: number;
  incomeCents: number;
  expenseCents: number;
  waterTotalMl: number;
  /** True only when a goal exists and the day reached it. */
  waterGoalMet: boolean;
  /** Public holidays and full-moon days on the date; empty on most days. */
  holidays: readonly MyanmarCalendarDay[];
}

/** One grid cell: a dated day, or the blank that pads the first/last week. */
export type CalendarCell = { date: string; summary: CalendarDaySummary } | null;

/** The month's marks: what the legend may explain. */
export interface CalendarMonthMarks {
  tasks: boolean;
  journal: boolean;
  habits: boolean;
  money: boolean;
  water: boolean;
  holidays: boolean;
}

/** A month is `yyyy-mm`; anything else builds no grid rather than guessing. */
function isMonth(yearMonth: string): boolean {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(yearMonth);
}

/**
 * One day's summary. Every collection is filtered by the date itself, so a
 * caller that loaded a whole month can read a single day without a query.
 */
export function calendarDaySummary(
  date: string,
  source: CalendarSource,
): CalendarDaySummary {
  const goalMl = source.waterGoalMl;
  const waterTotalMl = source.water
    .filter((row) => row.date === date)
    .reduce((sum, row) => sum + row.totalMl, 0);
  const money = source.money.filter((row) => row.date === date);
  return {
    date,
    taskCount: source.tasks.filter((task) => task.due_date === date).length,
    hasJournal: source.journalDates.includes(date),
    habitCount: source.habitCheckIns.filter((row) => row.date === date).length,
    incomeCents: money.reduce((sum, row) => sum + row.incomeCents, 0),
    expenseCents: money.reduce((sum, row) => sum + row.expenseCents, 0),
    waterTotalMl,
    waterGoalMet: goalMl !== null && goalMl > 0 && waterTotalMl >= goalMl,
    holidays: myanmarDaysOn(date),
  };
}

/**
 * The month as weeks of seven cells, Sunday first (the Journal grid's order).
 *
 * February 29th needs no special case: `datesInMonth` asks the calendar, so a
 * leap year produces 29 days and a common year 28. The first day's local
 * weekday decides the leading blanks, and the final week is padded to seven,
 * so every row can be rendered without a length check.
 */
export function buildCalendarMonth(
  yearMonth: string,
  source: CalendarSource,
): CalendarCell[][] {
  if (!isMonth(yearMonth)) return [];
  const days = datesInMonth(yearMonth);
  const first = days[0];
  if (first === undefined) return [];
  const firstDay = new Date(`${first}T00:00:00`).getDay();
  const cells: CalendarCell[] = Array.from({ length: firstDay }, () => null);
  for (const date of days) {
    cells.push({ date, summary: calendarDaySummary(date, source) });
  }
  while (cells.length % 7 !== 0) cells.push(null);
  const weeks: CalendarCell[][] = [];
  for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7));
  return weeks;
}

/**
 * How many things a day recorded — the cell's spoken label. A day with money
 * recorded counts once however many entries it holds, because the cell marks
 * the kind, not the rows.
 */
export function calendarDayRecordedCount(summary: CalendarDaySummary): number {
  return (
    summary.taskCount +
    (summary.hasJournal ? 1 : 0) +
    summary.habitCount +
    (summary.incomeCents > 0 || summary.expenseCents > 0 ? 1 : 0) +
    (summary.waterGoalMet ? 1 : 0)
  );
}

/** Which marks the month actually shows, so the legend explains only those. */
export function calendarMonthMarks(
  weeks: readonly (readonly CalendarCell[])[],
): CalendarMonthMarks {
  const marks: CalendarMonthMarks = {
    tasks: false,
    journal: false,
    habits: false,
    money: false,
    water: false,
    holidays: false,
  };
  for (const cell of weeks.flat()) {
    if (cell === null) continue;
    const summary = cell.summary;
    if (summary.taskCount > 0) marks.tasks = true;
    if (summary.hasJournal) marks.journal = true;
    if (summary.habitCount > 0) marks.habits = true;
    if (summary.incomeCents > 0 || summary.expenseCents > 0) {
      marks.money = true;
    }
    if (summary.waterGoalMet) marks.water = true;
    if (summary.holidays.length > 0) marks.holidays = true;
  }
  return marks;
}

/** The tasks due on one day, in id order — the day list's task rows. */
export function calendarDayTasks(
  date: string,
  source: CalendarSource,
): { id: number; title: string }[] {
  return source.tasks
    .filter((task) => task.due_date === date)
    .map((task) => ({ id: task.id, title: task.title }))
    .sort((a, b) => a.id - b.id);
}

/** The habits checked in on one day, by name — the day list's check-ins. */
export function calendarDayHabits(
  date: string,
  source: CalendarSource,
): string[] {
  return source.habitCheckIns
    .filter((row) => row.date === date)
    .map((row) => row.habitName)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}
