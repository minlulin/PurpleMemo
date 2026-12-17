// The phone Habits screen's creation rules, kept out of the React tree so they
// can be pinned by tests. Mirrors the desktop Habits form: the schedule and
// target a saved habit gets are computed here, never in the JSX.

import type { HabitSchedule, HabitScheduleKind } from "./habits.ts";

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
