// Android reminder delivery, from the app's side.
//
// The desktop reminder poll (`lib/session.ts`) can only fire while the app is
// running and unlocked. On Android the process is Dozed or killed, so reminders
// are armed with the OS alarm clock instead — exact when the exact-alarm
// permission is held, inexact otherwise — and a broadcast receiver posts the
// notification with Purple Memo closed.
//
// This module is the seam between the encrypted rows and that bridge:
//
// * it shapes the pending rows into the payload the bridge arms,
// * it turns the ids the bridge reports as *delivered since the last sync* into
//   the same settle outcomes the desktop ticker writes, so a reminder is never
//   notified twice,
// * it settles the rows whose due time passed without the alarm ever firing
//   (phone off, app force-stopped) — the bridge skips those and reports
//   nothing, so without this they would stay pending forever, and
// * it keeps the platform check in one place.
//
// Everything here is best-effort by design: the rows are the truth, and a
// failed sync leaves them listed rather than dropping them.

import { invoke } from "@tauri-apps/api/core";
import { getLocale, translate } from "./i18n.ts";
import { MED_REMINDER_ID } from "./medReminder.ts";
import { nextReminderAt, type ReminderOutcome } from "./tasks.ts";
import type { ReminderRow } from "./types.ts";
import { WATER_REMINDER_ID } from "./waterReminder.ts";

/** How often the armed set and the delivery report are reconciled. */
export const ANDROID_REMINDER_SYNC_MS = 30_000;

/** One alarm the phone should hold, as the bridge expects it. */
export interface ReminderSyncRow {
  id: number;
  title: string;
  body: string;
  /** Local `yyyy-mm-ddTHH:mm`, the same shape the database stores. */
  due: string;
}

/** What the phone did, and which alarms fired since the previous sync. */
export interface ReminderSyncReport {
  /** False when the inexact fallback is in use — the UI discloses this. */
  exact: boolean;
  delivered: number[];
  /** Ids this pass actually armed with the OS. Absent from an older bridge. */
  armed?: number[];
  scheduled: number;
  inexact: number;
  error?: string;
}

/** True inside the Android webview (the only place the native path applies). */
export function isAndroidPlatform(): boolean {
  return (
    typeof navigator !== "undefined" && /Android/i.test(navigator.userAgent)
  );
}

/**
 * The pending rows as alarm payloads.
 *
 * Notification text follows the same privacy rule as the desktop poll: with
 * previews off — the default — the alarm carries no reminder text, so nothing
 * sensitive is rendered by the system on a locked screen.
 */
export function reminderSyncRows(
  rows: ReminderRow[],
  preview: boolean,
): ReminderSyncRow[] {
  // The bridge posts these words on a locked screen, so they come from the
  // catalogue in the language the interface is set to — the same
  // `session.*` keys the desktop ticker is handed by the shell.
  const locale = getLocale();
  return rows
    .filter((row) => row.fired === 0)
    .map((row) => ({
      id: row.id,
      title: preview
        ? translate(locale, "session.previewTitle", { title: row.title })
        : translate(locale, "session.dueTitle"),
      body: preview ? row.note : translate(locale, "session.dueBody"),
      due: row.remind_at,
    }));
}

/**
 * The settle outcomes for alarms that already fired on the phone.
 *
 * Mirrors the desktop ticker exactly: a one-shot reminder is marked fired, a
 * repeating one is re-armed to its next future occurrence. Rows that were
 * changed between arming and this report are left alone — `fired === 1` means
 * something else already settled them, and rewriting it would resurrect an
 * acknowledged reminder.
 */
export function deliveredOutcomes(
  rows: ReminderRow[],
  delivered: number[],
  now: string,
): ReminderOutcome[] {
  const fired = new Set(delivered);
  return rows
    .filter((row) => row.fired === 0 && fired.has(row.id))
    .map((row) => ({
      id: row.id,
      nextRemindAt:
        row.repeat === "none"
          ? null
          : nextReminderAt(row.remind_at, row.repeat, now),
    }));
}

/**
 * The settle outcomes for reminders whose due time passed while no alarm
 * fired — the phone was off, or the app was force-stopped, when they came
 * due. The bridge arms only future rows and reports only delivered ids, so
 * these rows are invisible to it; left alone they would stay `fired = 0`
 * forever, never notified and never closed. The caller notifies for them
 * (late, as the desktop ticker does when it next runs) and settles them with
 * the same outcome shape as a delivery: a one-shot closes, a repeating
 * reminder rolls to its next future occurrence.
 */
export function missedOutcomes(
  rows: ReminderRow[],
  delivered: number[],
  now: string,
): ReminderOutcome[] {
  const fired = new Set(delivered);
  return rows
    .filter(
      (row) => row.fired === 0 && row.remind_at <= now && !fired.has(row.id),
    )
    .map((row) => ({
      id: row.id,
      nextRemindAt:
        row.repeat === "none"
          ? null
          : nextReminderAt(row.remind_at, row.repeat, now),
    }));
}

/**
 * Reconcile the phone's alarms with these rows and report what fired.
 *
 * The bridge skips rows whose due time is already past: the caller settles
 * those itself (see `missedOutcomes`) rather than the bridge notifying twice.
 */
export async function syncAndroidReminders(
  rows: ReminderRow[],
  preview: boolean,
  now: string,
  /** Extra alarms that are not database rows — the water reminder. */
  extra: readonly ReminderSyncRow[] = [],
): Promise<{ report: ReminderSyncReport; outcomes: ReminderOutcome[] }> {
  const report = await invoke<ReminderSyncReport>("reminder_sync", {
    rows: [...reminderSyncRows(rows, preview), ...extra],
  });
  return {
    report,
    outcomes: deliveredOutcomes(rows, report.delivered ?? [], now),
  };
}

/**
 * Whether a sync report proves the phone armed the water alarm.
 *
 * `scheduled` is only a count, and a row the bridge skips (past due, no alarm
 * manager) is not an error either — so neither is evidence. The armed id set
 * is. The caller records `water_reminder_last_slot` from this answer, so a
 * failed arm leaves the slot unrecorded, to be notified late, rather than
 * silently swallowing it. A bridge that sends no `armed` list gets the same
 * conservative answer.
 */
export function waterAlarmArmed(report: ReminderSyncReport): boolean {
  return alarmArmed(report, WATER_REMINDER_ID);
}

/** The same proof for the medicine reminder (Batch 5, Session 3). */
export function medAlarmArmed(report: ReminderSyncReport): boolean {
  return alarmArmed(report, MED_REMINDER_ID);
}

/** Whether the phone's armed set holds the alarm with this id. */
export function alarmArmed(report: ReminderSyncReport, id: number): boolean {
  if (report.error !== undefined) return false;
  return (report.armed ?? []).includes(id);
}

/** Copy through the sensitive path: marked, then cleared after a short delay. */
export async function copySensitive(text: string): Promise<number> {
  return await invoke<number>("clipboard_copy_sensitive", { text });
}
