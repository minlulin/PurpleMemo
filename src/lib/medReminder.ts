// The medicine reminder as both delivery paths need it (Batch 5, Session 3).
//
// The shape is `waterReminder.ts`'s, deliberately: a pure plan, one slot this
// device persisted (so a slot shows once, across a lock/unlock or a restart),
// and the localized words the OS renders. The schedule is the medicine list
// itself — `dayDoseSlots` in `health.ts` — so there is no second idea of when a
// dose is due.
//
// Two things differ from water. A dose is a row the person answers, so the plan
// skips slots that already carry an answer (taken or missed), and it treats a
// snoozed slot as due at the instant it was moved to: that is how "later" comes
// round exactly once, and how a second snooze of the same slot is refused by
// `logDose` rather than by this module.
//
// A medicine reminder fires regardless of the PIN lock, exactly as the water
// reminder does: the poll lives in the app shell, which pauses only when the
// app is not enabled — the lock hides the screen, not the notification.

import { dayDoseSlots, isClockTime } from "./health.ts";
import { getLocale, translate } from "./i18n.ts";
import type { MedicationDoseRow, MedicationRow } from "./types.ts";

/**
 * The id the phone's alarm bridge knows the medicine reminder by.
 *
 * One above the water reminder's `2_000_000_001`, and far above any
 * `reminders` row id: the bridge keys its armed set by id, so two non-row
 * alarms must not share one. A delivered id of this value matches no outcome,
 * which is right — the medicine reminder settles no task.
 */
export const MED_REMINDER_ID = 2_000_000_002;

/** One alarm the bridge arms, shaped like `ReminderSyncRow` without the import. */
export interface MedAlarmRow {
  id: number;
  title: string;
  body: string;
  due: string;
}

export interface MedReminderPlan {
  /**
   * The one-per-slot identity: the medicine and the instant shown. A snooze
   * moves the instant, so the moved reminder is a new slot that shows once —
   * and a slot already shown is never shown again.
   */
  slot: string;
  /** The local instant the notification is about (`yyyy-MM-ddTHH:mm`). */
  due: string;
  medicationUid: string;
  medicationName: string;
  /** The scheduled slot itself, before any snooze. */
  dueAt: string;
  title: string;
  body: string;
}

/**
 * The next dose worth a reminder, or null when there is none: reminders off,
 * every slot answered, or nothing scheduled today.
 *
 * "Next" is the earliest unanswered slot that is not the one this device last
 * showed. Passing `lastSlot` in is what makes the plan progress: a slot already
 * notified is skipped, so the following one becomes the next reminder rather
 * than being blocked behind an unanswered dose from this morning.
 */
export function planMedReminder(input: {
  medications: readonly MedicationRow[];
  doses: readonly MedicationDoseRow[];
  enabled: boolean;
  lastSlot: string | null;
  now: string;
}): MedReminderPlan | null {
  if (!input.enabled) return null;
  if (!isClockTime(input.now.slice(11, 16))) return null;
  const date = input.now.slice(0, 10);
  const candidates: {
    slot: string;
    due: string;
    dueAt: string;
    medicationUid: string;
    medicationName: string;
    dose: string;
  }[] = [];
  for (const slot of dayDoseSlots(input.medications, input.doses, date)) {
    if (slot.status === "taken" || slot.status === "missed") continue;
    const due =
      slot.status === "snoozed" &&
      slot.snoozedTo !== null &&
      isClockTime(slot.snoozedTo.slice(11, 16))
        ? slot.snoozedTo
        : slot.dueAt;
    const slotIdentity = `${slot.medicationUid}@${due}`;
    if (slotIdentity === input.lastSlot) continue;
    const medication = input.medications.find(
      (row) => row.uid === slot.medicationUid,
    );
    candidates.push({
      slot: slotIdentity,
      due,
      dueAt: slot.dueAt,
      medicationUid: slot.medicationUid,
      medicationName: slot.medicationName,
      dose: medication?.dose ?? "",
    });
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) =>
    a.due === b.due
      ? a.medicationName < b.medicationName
        ? -1
        : 1
      : a.due < b.due
        ? -1
        : 1,
  );
  const chosen = candidates[0];
  if (chosen === undefined) return null;
  const locale = getLocale();
  const dose = chosen.dose.trim();
  return {
    slot: chosen.slot,
    due: chosen.due,
    medicationUid: chosen.medicationUid,
    medicationName: chosen.medicationName,
    dueAt: chosen.dueAt,
    title: translate(locale, "health.reminderTitle"),
    body:
      dose === ""
        ? translate(locale, "health.reminderBody", {
            name: chosen.medicationName,
          })
        : translate(locale, "health.reminderBodyDose", {
            name: chosen.medicationName,
            dose,
          }),
  };
}

/**
 * Should this plan notify, given the slot this device last notified for?
 *
 * A future slot is armed, not notified. The caller passes `lastSlot` because it
 * owns where it lives (the settings row), so a lock/unlock — which re-runs the
 * reminder effect and drops every closure-local value — cannot make the same
 * slot look new.
 */
export function shouldNotifyMed(
  plan: MedReminderPlan | null,
  lastSlot: string | null,
  now: string,
): boolean {
  if (plan === null) return false;
  if (plan.due > now) return false;
  return plan.slot !== lastSlot;
}

/**
 * The phone's alarm row for a medicine plan — no database row behind it.
 *
 * The bridge arms only future rows, so a plan the clock has already reached is
 * not armed here: the caller notifies that one itself, once per slot.
 */
export function medAlarmRow(
  plan: MedReminderPlan | null,
  now: string,
): MedAlarmRow[] {
  if (plan === null || plan.due <= now) return [];
  return [
    {
      id: MED_REMINDER_ID,
      title: plan.title,
      body: plan.body,
      due: plan.due,
    },
  ];
}
