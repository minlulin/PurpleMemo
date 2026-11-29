// The water reminder, as both delivery paths need it: the pace schedule, the
// plain words the OS shows, and the one decision a notifier makes.
//
// The schedule itself is `waterReminderSchedule` in `water.ts` — pure, unit
// tested, and shared. This module adds the two things a delivery path needs
// around it: the goal from the stored settings, and the localized copy.

import { getLocale, translate } from "./i18n.ts";
import type { WaterLogRow } from "./types.ts";
import {
  dailyGoalMl,
  type WaterReminderSchedule,
  type WaterSettings,
  waterReminderSchedule,
} from "./water.ts";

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

export interface WaterReminderPlan extends WaterReminderSchedule {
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
  const schedule = waterReminderSchedule({
    logsToday: input.logsToday,
    totalMl: input.totalMl,
    goalMl: dailyGoalMl(input.settings),
    settings: input.settings,
    now: input.now,
  });
  if (schedule === null) return null;
  const locale = getLocale();
  return {
    ...schedule,
    title: translate(locale, "water.reminderTitle"),
    body: translate(locale, "water.reminderBody"),
  };
}

/**
 * Should this plan notify, given the slot this device last notified for?
 *
 * The identity is the slot, and it is passed IN because the caller owns where
 * it lives (the desktop persists it, so a lock/unlock — which re-runs the
 * effect and drops every closure-local value — or an app restart cannot make
 * the same overdue slot look new). `due` only says whether the slot's time
 * has arrived; a future slot is armed, not notified.
 */
export function shouldNotifyWater(
  plan: WaterReminderPlan | null,
  lastNotifiedSlot: string | null,
  now: string,
): boolean {
  if (plan === null) return false;
  if (plan.due > now) return false;
  return plan.slot !== lastNotifiedSlot;
}
