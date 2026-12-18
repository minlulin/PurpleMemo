// The phone Habits screen's creation rules, kept out of the React tree so they
// can be pinned by tests. Mirrors the desktop Habits form: the schedule and
// target a saved habit gets are computed here, never in the JSX.

import { addDays } from "./dates.ts";
import {
  type HabitSchedule,
  type HabitScheduleKind,
  isoWeekday,
  isScheduledOn,
  parseSchedule,
  weekStart,
} from "./habits.ts";
import { buildMonthGrid } from "./journal.ts";

export interface HabitDraft {
  name: string;
  kind: HabitScheduleKind;
  /** ISO weekdays 1–7; read only when `kind === "weekdays"`. */
  days: readonly number[];
  /** Times per week as typed; read only when `kind === "weekly"`. */
  timesPerWeek: string;
  /** Target per check-in as typed; blank means a plain habit. */
  target: string;
}

export type HabitDraftProblem = "name" | "days";

/** A "certain days" habit with no day would never be due again. */
export function habitDraftProblem(draft: HabitDraft): HabitDraftProblem | null {
  if (draft.name.trim() === "") return "name";
  if (draft.kind === "weekdays" && draft.days.length === 0) return "days";
  return null;
}

/** The schedule and target a submitted draft writes, normalized like desktop. */
export function habitDraftValues(draft: HabitDraft): {
  schedule: HabitSchedule;
  targetAmount: number;
} {
  const weekly = Number(draft.timesPerWeek);
  const timesPerWeek =
    Number.isFinite(weekly) && weekly >= 1
      ? Math.min(7, Math.round(weekly))
      : 1;
  const days =
    draft.kind === "weekdays"
      ? [...new Set(draft.days)]
          .filter((day) => Number.isInteger(day) && day >= 1 && day <= 7)
          .sort((a, b) => a - b)
      : [];
  return {
    schedule: {
      kind: draft.kind,
      days,
      timesPerWeek: draft.kind === "weekly" ? timesPerWeek : 1,
    },
    targetAmount: Math.max(0, Math.round(Number(draft.target) || 0)),
  };
}

/** One day in a habit's month history. */
export type HabitMonthStatus = "done" | "skipped" | "missed" | "none";

/** A dated cell in the habit month grid, or null for leading/trailing pad. */
export type HabitMonthCell = { date: string; status: HabitMonthStatus } | null;

/**
 * A habit's month history, one Sunday-first week per row, built from the log
 * dates and skips `habitProgressList` already carries. Done and skipped days
 * come straight from the log rows. A past scheduled day with no row is
 * `missed`; for a weekly habit a day only counts as missed when its week
 * still has fewer answers than the habit asks for. Days before the habit was
 * created are never marked missed, and an unfinished current week is never
 * marked missed while its weekly target is still reachable.
 */
export function habitMonthGrid(
  habit: Parameters<typeof parseSchedule>[0] & {
    weekly_target?: number | null;
    created_at?: string | null;
  },
  dates: readonly string[],
  skips: readonly string[],
  yearMonth: string,
  today: string,
): HabitMonthCell[][] {
  const schedule = parseSchedule(habit);
  const done = new Set(dates);
  const skipped = new Set(skips);
  const created =
    typeof habit.created_at === "string" && habit.created_at !== ""
      ? habit.created_at.slice(0, 10)
      : null;
  const currentWeek = weekStart(today);
  const todayAnswered = done.has(today) || skipped.has(today);
  const remainingDays = 8 - isoWeekday(today) - (todayAnswered ? 1 : 0);
  const answeredByWeek = new Map<string, number>();
  for (const date of [...done, ...skipped]) {
    const key = weekStart(date);
    answeredByWeek.set(key, (answeredByWeek.get(key) ?? 0) + 1);
  }
  const grid = buildMonthGrid(yearMonth, []);
  return grid.map((week) =>
    week.map((cell) => {
      if (cell === null) return null;
      const date = cell.date;
      let status: HabitMonthStatus = "none";
      if (done.has(date)) {
        status = "done";
      } else if (skipped.has(date)) {
        status = "skipped";
      } else if (
        date < today &&
        (created === null || date >= created) &&
        isScheduledOn(schedule, date)
      ) {
        const week = weekStart(date);
        const answered = answeredByWeek.get(week) ?? 0;
        if (schedule.kind === "weekly") {
          const reachable =
            week === currentWeek &&
            answered + remainingDays >= schedule.timesPerWeek;
          if (answered < schedule.timesPerWeek && !reachable) {
            status = "missed";
          }
        } else {
          status = "missed";
        }
      }
      return { date, status };
    }),
  );
}

/** The ISO date `delta` days away from `date` (used by day browsing). */
export function shiftISODate(date: string, delta: number): string {
  return addDays(date, delta);
}
