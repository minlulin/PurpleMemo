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
  waterReminderSlots,
} from "./water.ts";

/**
 * The first id the phone's alarm bridge knows the water reminder by.
 *
 * Deliberately far above any `reminders` row id: the bridge keys its armed
 * set by id, and the water reminder is not a database row — but its alarms
 * must coexist with the task alarms in one set, so they need ids no row can
 * ever take. A delivered id in this range matches no outcome, which is
 * exactly right: the water reminder settles nothing.
 *
 * The whole remaining day is armed at once (see `waterAlarmRows`), one id per
 * slot from this base. The wake window is under a day and the interval is at
 * least half an hour, so 64 ids cover every slot the schedule can produce;
 * the medicine range starts far above this one.
 */
export const WATER_REMINDER_ID = 2_000_000_001;
const WATER_ALARMS_PER_DAY = 64;
const WATER_ALARM_DAY_SPAN = 366;
export const WATER_ALARM_ID_COUNT = WATER_ALARMS_PER_DAY * WATER_ALARM_DAY_SPAN;

function dayIndex(date: string): number {
  const [year, month, day] = date.slice(0, 10).split("-").map(Number);
  return (
    Math.floor(
      Date.UTC(year ?? 1970, (month ?? 1) - 1, day ?? 1) / 86_400_000,
    ) % WATER_ALARM_DAY_SPAN
  );
}

/**
 * The bridge id for a water slot (`yyyy-MM-ddTHH:mm`).
 *
 * The id comes from the slot's date and time of day, not its position in the
 * sync's row list, so it stays the same as earlier slots pass and drop out,
 * and a delivered alarm from yesterday cannot map onto today's slot. Half-hour
 * buckets are enough because the shortest interval is 30 minutes; a wake
 * window has at most 48 of them.
 */
export function waterAlarmId(slot: string): number {
  const [hours, minutes] = slot.slice(11, 16).split(":").map(Number);
  const dayMinutes = (hours ?? 0) * 60 + (minutes ?? 0);
  return (
    WATER_REMINDER_ID +
    dayIndex(slot) * WATER_ALARMS_PER_DAY +
    Math.floor(dayMinutes / 30)
  );
}

/** Whether a bridge id belongs to a water alarm. */
export function isWaterAlarmId(id: number): boolean {
  return (
    id >= WATER_REMINDER_ID && id < WATER_REMINDER_ID + WATER_ALARM_ID_COUNT
  );
}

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

/** One alarm the bridge arms, shaped like `ReminderSyncRow` without the import. */
export interface WaterAlarmRow {
  id: number;
  title: string;
  body: string;
  due: string;
}

/**
 * The phone's alarm rows for the rest of today — every remaining pace slot,
 * not just the next one.
 *
 * Arming only the next slot was the one-alert-then-silence bug: the receiver
 * posts the notification and cannot re-arm (the settings are in the encrypted
 * database), so the chain only continued when the app was opened again. With
 * the whole day armed, each slot fires on its own; a drink, a met goal or a
 * settings change re-syncs and the bridge cancels whatever is no longer in
 * the set. The words are the same generic pair every slot carries.
 */
export function waterAlarmRows(input: {
  logsToday: readonly string[];
  totalMl: number;
  settings: WaterSettings;
  now: string;
}): WaterAlarmRow[] {
  const slots = waterReminderSlots({
    logsToday: input.logsToday,
    totalMl: input.totalMl,
    goalMl: dailyGoalMl(input.settings),
    settings: input.settings,
    now: input.now,
  }).slice(0, WATER_ALARMS_PER_DAY);
  if (slots.length === 0) return [];
  const locale = getLocale();
  const title = translate(locale, "water.reminderTitle");
  const body = translate(locale, "water.reminderBody");
  return slots.map((due) => ({
    id: waterAlarmId(due),
    title,
    body,
    due,
  }));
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
