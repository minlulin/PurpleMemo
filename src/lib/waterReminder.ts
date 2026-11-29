// The water reminder, as both delivery paths need it: the next instant (or
// none) plus the plain words the OS shows.
//
// The schedule itself is `nextWaterReminderAt` in `water.ts` — pure, unit
// tested, and shared. This module adds the two things a delivery path needs
// around it: the goal from the stored settings, and the localized copy.

import { getLocale, translate } from "./i18n.ts";
import type { WaterLogRow } from "./types.ts";
import { dailyGoalMl, type WaterSettings, waterReminderSlot } from "./water.ts";

/**
 * The id the phone's alarm bridge knows the water reminder by.
 *
 * Deliberately far above any `reminders` row id: the bridge keys its armed
 * set by id, and the water reminder is not a database row — but its alarm must
 * coexist with the task alarms in one set, so it needs an id that no row can
 * ever take. A delivered id of this value matches no outcome, which is exactly
 * right: the water reminder settles nothing.
 */
export const WATER_REMINDER_ID = 2_000_000_001;

export interface WaterReminderPlan {
  /** Local `yyyy-MM-ddTHH:mm`: when to arm the notification/alarm. */
  due: string;
  /**
   * The pace slot this plan belongs to (local ISO). Stable for as long as the
   * reminder is overdue — dedupe on THIS, not on `due`, which is clamped to
   * the asking minute and therefore moves on every poll.
   */
  slot: string;
  title: string;
  body: string;
}

/** Today's rows as the schedule reads them. */
export function waterLogInstants(logs: readonly WaterLogRow[]): string[] {
  return logs.map((log) => log.logged_at);
}

/** Today's total from the same rows. */
export function waterTotalMl(logs: readonly WaterLogRow[]): number {
  return logs.reduce((sum, log) => sum + log.amount_ml, 0);
}

/**
 * The next water reminder, or null when there is none to arm (goal met,
 * reminders off, outside the wake window, or no goal yet).
 */
export function planWaterReminder(input: {
  logsToday: readonly string[];
  totalMl: number;
  settings: WaterSettings;
  now: string;
}): WaterReminderPlan | null {
  const slot = waterReminderSlot({
    logsToday: input.logsToday,
    totalMl: input.totalMl,
    goalMl: dailyGoalMl(input.settings),
    settings: input.settings,
    now: input.now,
  });
  if (slot === null) return null;
  const locale = getLocale();
  return {
    due: slot > input.now ? slot : input.now,
    slot,
    title: translate(locale, "water.reminderTitle"),
    body: translate(locale, "water.reminderBody"),
  };
}
