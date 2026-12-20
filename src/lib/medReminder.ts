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
// reminder does (owner decision, 2026-12-16): on the desktop their poll
// keeps running while locked, and on the phone the OS alarms fire over the
// lock screen. The lock hides the screen, not the notification — but while
// locked the body goes generic (`medNotificationBody`), so the medicine's
// name and dose never sit on the lock screen.

import { addDays } from "./dates.ts";
import { dayDoseSlots, isClockTime } from "./health.ts";
import { getLocale, translate } from "./i18n.ts";
import type { MedicationDoseRow, MedicationRow } from "./types.ts";

/**
 * The first id the phone's alarm bridge knows the medicine reminder by.
 *
 * Far above any `reminders` row id and clear of the water reminder's id
 * range: the bridge keys its armed set by id, so non-row alarms must not
 * share one. A delivered id in this range matches no outcome, which is
 * right — the medicine reminder settles no task.
 *
 * Every remaining dose today is armed at once (see `medAlarmRows`), one id
 * per dose from this base. The id includes the date so a delivered alarm
 * from an earlier day cannot map onto one of today's doses.
 */
export const MED_REMINDER_ID = 2_000_024_000;
const MED_ALARMS_PER_DAY = 64;
const MED_ALARM_DAY_SPAN = 366;
export const MED_ALARM_ID_COUNT = MED_ALARMS_PER_DAY * MED_ALARM_DAY_SPAN;

/** Days ahead the phone arms medicine reminders, so no unlock is needed. */
export const MED_ALARM_DAYS = 7;

function dayIndex(date: string): number {
  const [year, month, day] = date.slice(0, 10).split("-").map(Number);
  return (
    Math.floor(
      Date.UTC(year ?? 1970, (month ?? 1) - 1, day ?? 1) / 86_400_000,
    ) % MED_ALARM_DAY_SPAN
  );
}

/** Whether a bridge id belongs to a medicine alarm. */
export function isMedAlarmId(id: number): boolean {
  return id >= MED_REMINDER_ID && id < MED_REMINDER_ID + MED_ALARM_ID_COUNT;
}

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
  /** Slots already shown by the phone's alarms or its fallback pass. */
  notifiedSlots?: readonly string[];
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
    if (
      slotIdentity === input.lastSlot ||
      input.notifiedSlots?.includes(slotIdentity)
    ) {
      continue;
    }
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
 * The body the desktop notification carries. Unlocked, the plan's own words
 * name the medicine and dose. Locked, a generic line instead: the reminder
 * still arrives over the lock screen, but what it is for does not.
 */
export function medNotificationBody(
  plan: MedReminderPlan,
  locked: boolean,
): string {
  return locked
    ? translate(getLocale(), "health.reminderBodyGeneric")
    : plan.body;
}

interface MedDayAlarm {
  id: number;
  slot: string;
  due: string;
  answered: boolean;
  medicationName: string;
  dose: string;
}

/**
 * Today's doses keyed by a stable alarm id: the slot's position in the whole
 * day's schedule, including past and answered slots. Using the whole day
 * keeps an id on the same dose as earlier slots pass or get answered; a
 * medicine added or removed renumbers the day, and the next sync replaces
 * the armed set anyway.
 */
function medDayAlarms(input: {
  medications: readonly MedicationRow[];
  doses: readonly MedicationDoseRow[];
  now: string;
}): MedDayAlarm[] {
  if (!isClockTime(input.now.slice(11, 16))) return [];
  const date = input.now.slice(0, 10);
  const dayBase = MED_REMINDER_ID + dayIndex(date) * MED_ALARMS_PER_DAY;
  return dayDoseSlots(input.medications, input.doses, date)
    .slice(0, MED_ALARMS_PER_DAY)
    .map((slot, index) => {
      const due =
        slot.status === "snoozed" &&
        slot.snoozedTo !== null &&
        isClockTime(slot.snoozedTo.slice(11, 16))
          ? slot.snoozedTo
          : slot.dueAt;
      const medication = input.medications.find(
        (row) => row.uid === slot.medicationUid,
      );
      return {
        id: dayBase + index,
        slot: `${slot.medicationUid}@${due}`,
        due,
        answered: slot.status === "taken" || slot.status === "missed",
        medicationName: slot.medicationName,
        dose: (medication?.dose ?? "").trim(),
      };
    });
}

/**
 * The phone's alarm rows for the next seven days — every remaining unanswered
 * dose, not just the next one.
 *
 * Arming only the next dose was the one-alert-then-silence bug: the receiver
 * posts the notification and cannot re-arm (the medicine list is in the
 * encrypted database), so later doses only arrived if the app was opened
 * again. Seven days are armed for the same reason: tomorrow's doses must not
 * wait for an unlock. Today uses the real answers, so a taken dose is not
 * armed; future days start unanswered. These rows ignore the recorded last
 * slot — arming is idempotent, and a dose answered, snoozed or removed simply
 * leaves the set on the next sync, which cancels it.
 *
 * The bridge arms only future rows, so a dose the clock has already reached
 * is not armed here: the caller notifies that one itself, once per slot.
 * The body is generic unless notification previews are on — the same private
 * default as every other reminder — so a locked screen never shows a name or
 * dose by accident.
 */
export function medAlarmRows(input: {
  medications: readonly MedicationRow[];
  doses: readonly MedicationDoseRow[];
  enabled: boolean;
  now: string;
  /** The notification-preview setting; off (generic words) by default. */
  preview?: boolean;
}): MedAlarmRow[] {
  if (!input.enabled) return [];
  const locale = getLocale();
  const preview = input.preview === true;
  const today = input.now.slice(0, 10);
  const rows: MedAlarmRow[] = [];
  for (let offset = 0; offset < MED_ALARM_DAYS; offset += 1) {
    const date = addDays(today, offset);
    const alarms = medDayAlarms({
      medications: input.medications,
      doses: offset === 0 ? input.doses : [],
      now: offset === 0 ? input.now : `${date}T00:00`,
    })
      .filter((slot) => !slot.answered && slot.due > input.now)
      .slice(0, MED_ALARMS_PER_DAY);
    for (const slot of alarms) {
      rows.push({
        id: slot.id,
        title: translate(locale, "health.reminderTitle"),
        body: preview
          ? slot.dose === ""
            ? translate(locale, "health.reminderBody", {
                name: slot.medicationName,
              })
            : translate(locale, "health.reminderBodyDose", {
                name: slot.medicationName,
                dose: slot.dose,
              })
          : translate(locale, "health.reminderBodyGeneric"),
        due: slot.due,
      });
    }
  }
  rows.sort((a, b) => (a.due === b.due ? a.id - b.id : a.due < b.due ? -1 : 1));
  return rows;
}

/**
 * The dose slots whose alarms the phone reports as delivered. Only a past or
 * current slot can have fired; a future snooze that reuses the same id stays
 * unhandled so its new time still rings.
 */
export function medDeliveredSlots(input: {
  medications: readonly MedicationRow[];
  doses: readonly MedicationDoseRow[];
  deliveredIds: readonly number[];
  now: string;
}): string[] {
  const delivered = new Set(input.deliveredIds);
  return medDayAlarms(input)
    .filter(
      (slot) =>
        !slot.answered && slot.due <= input.now && delivered.has(slot.id),
    )
    .map((slot) => slot.slot);
}
