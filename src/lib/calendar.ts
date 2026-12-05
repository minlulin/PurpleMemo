// The calendar's month grid, across every module.
//
// One pure builder over rows the pages already read: tasks by due date,
// journal entries, habit check-ins, money by day, water totals and the
// built-in Myanmar observances. Nothing is stored; a month is one read of
// each kind, grouped here.
//
// The grid follows the Journal calendar's shape (leading blanks to the first
// weekday, whole weeks), and the rules that used to be implicit in that page
// are pinned by tests: the offset, February in a leap year, and a month that
// ends on a Saturday. Dates are local `yyyy-mm-dd` strings throughout — the
// codebase's date rule — and the weekday is read from local midnight, never
// from UTC, or a month could start a day early west of Greenwich.

import { datesInMonth } from "./dates.ts";
import { type MyanmarCalendarDay, myanmarDaysOn } from "./myanmarCalendar.ts";

/** A month is `yyyy-mm`; anything else builds no grid rather than guessing. */
export function isCalendarMonth(yearMonth: string): boolean {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(yearMonth);
}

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

/** What one day holds. Counts, not rows: the cell is a square, the day list is not. */
export interface CalendarDaySummary {
  date: string;
  taskCount: number;
  hasJournal: boolean;
  habitCount: number;
  incomeCents: number;
  expenseCents: number;
  waterTotalMl: number;
  /** The goal in force, so the day list can print "1,200 of 1,800 ml". */
  waterGoalMl: number | null;
  /** True only when a goal exists and the day reached it. */
  waterGoalMet: boolean;
  /** Public holidays and full-moon days on the date; empty on most days. */
  holidays: readonly MyanmarCalendarDay[];
}

/** One grid cell: a dated day, or the blank that pads the first/last week. */
export type CalendarCell = { date: string; summary: CalendarDaySummary } | null;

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
    waterGoalMl: goalMl !== null && goalMl > 0 ? goalMl : null,
    waterGoalMet: goalMl !== null && goalMl > 0 && waterTotalMl >= goalMl,
    holidays: myanmarDaysOn(date),
  };
}

/**
 * The month as weeks of seven cells, Sunday first (the Journal grid's order).
 *
 * February 29th needs no special case: `datesInMonth` asks the calendar, so a
 * leap year simply produces 29 days and a common year 28. The offset comes
 * from the first day's local weekday, and the final week is padded to seven,
 * so every row can be rendered without a length check.
 */
export function buildCalendarMonth(
  yearMonth: string,
  source: CalendarSource,
): CalendarCell[][] {
  if (!isCalendarMonth(yearMonth)) return [];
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
