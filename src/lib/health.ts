// Health module: the daily mood/energy/sleep check-in, the small health-entry
// list, and the medication list with its dose log (Batch 5, schema v24).
//
// Everything here is arithmetic on stored rows and settings — no clock reads
// except the caller's `now`/`today` — so the heatmap and the schedule can be
// unit tested without a timer. The tables' rationale (and why the one-per-day
// and one-per-slot rules live in the repository rather than in a UNIQUE
// constraint) is on `MIGRATION_23_24` in `src-tauri/src/schema.rs`.
//
// Standing rules for this module: plain words (no medical vocabulary beyond a
// medicine's own name), missed doses are data and never a warning, and the
// check-in never requires writing anything.

import type { DataDriver } from "../data/driver.ts";
import {
  addDays,
  isValidISODate,
  localISODateTime,
  todayLocal,
} from "./dates.ts";
import { RefusalError } from "./refusal.ts";
import { deleteStatements, outboxStatements } from "./sync/store.ts";
import type {
  HealthLogRow,
  MedicationDoseRow,
  MedicationRow,
  MoodLogRow,
} from "./types.ts";
import { newUid } from "./uid.ts";

// -- Mood check-in -----------------------------------------------------------

/** The mood scale: 1 (low) .. 5 (good). One shared scale, no words. */
export const MOOD_MIN = 1;
export const MOOD_MAX = 5;
/** Energy uses the same five-step scale. */
export const ENERGY_MIN = 1;
export const ENERGY_MAX = 5;
/** A night is at most a day; anything above is a typo, not sleep. */
export const MAX_SLEEP_HOURS = 24;
/** The most check-ins the heatmap may ask for (a year of weeks). */
export const MAX_HEATMAP_WEEKS = 52;

/**
 * The activity tags a check-in can carry, in display order. Stored as ids in
 * one comma-separated column: a short fixed list is not worth a child table,
 * and the ids are the i18n keys' suffixes (`health.activity.*`), so a new tag
 * is one entry here and one key per language.
 */
export const ACTIVITY_TAGS = [
  "work",
  "family",
  "exercise",
  "rest",
  "sick",
  "travel",
] as const;

export type ActivityTag = (typeof ACTIVITY_TAGS)[number];

const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;

/** True for a local `HH:mm` clock time. */
export function isClockTime(value: unknown): value is string {
  return typeof value === "string" && CLOCK.test(value);
}

/**
 * The stored activity list as tags: unknown ids dropped, duplicates removed,
 * and the known order restored so two saves of the same set store one string.
 */
export function parseActivities(raw: unknown): ActivityTag[] {
  if (typeof raw !== "string" || raw.trim() === "") return [];
  const stored = raw
    .split(",")
    .map((part) => part.trim())
    .filter((part): part is ActivityTag =>
      (ACTIVITY_TAGS as readonly string[]).includes(part),
    );
  return ACTIVITY_TAGS.filter((tag) => stored.includes(tag));
}

/** The tags as the one column's text; the canonical order, never the input's. */
export function serializeActivities(tags: readonly ActivityTag[]): string {
  return ACTIVITY_TAGS.filter((tag) => tags.includes(tag)).join(",");
}

export interface CheckinInput {
  /** The local day, `yyyy-MM-dd`; defaults to today. */
  date?: string;
  mood: number;
  energy: number;
  sleepHours: number;
  activities?: readonly ActivityTag[];
  /** Whether the check-in shows beside that day's journal entry. */
  showInJournal?: boolean;
}

/** The mood scale as the five values, for a picker. */
export const MOOD_VALUES = [1, 2, 3, 4, 5] as const;

// -- Heatmap ----------------------------------------------------------------

/** One day in the heatmap. */
export interface HeatmapCell {
  date: string;
  /** The day's mood, or null when nothing was recorded. */
  mood: number | null;
  /**
   * False for a day outside the window — before it, or still to come (the
   * trailing days that complete today's week). Those render as blanks.
   */
  inWindow: boolean;
}

/** `getDay()` for a local ISO date: 0 = Sunday, the grids' convention. */
function weekdayOf(date: string): number {
  return new Date(`${date}T00:00:00`).getDay();
}

/**
 * The newest row per day.
 *
 * Two devices may each have written a check-in for one day offline, and after a
 * merge both rows exist (the schema keeps `log_date` non-unique on purpose). The
 * day reads as the row written last, so the heatmap shows one value per day and
 * never flips between two depending on row order.
 */
function latestByDay(
  logs: readonly {
    log_date: string;
    mood: number;
    updated_at?: string;
  }[],
): Map<string, number> {
  const chosen = new Map<string, { mood: number; stamp: string }>();
  for (const log of logs) {
    const stamp = typeof log.updated_at === "string" ? log.updated_at : "";
    const held = chosen.get(log.log_date);
    if (held === undefined || stamp >= held.stamp) {
      chosen.set(log.log_date, { mood: log.mood, stamp });
    }
  }
  return new Map([...chosen].map(([date, entry]) => [date, entry.mood]));
}

/**
 * The last `weeks` weeks of moods, Sunday-first, oldest week first.
 *
 * Rows are calendar weeks so a column is always the same weekday — the same
 * grid the Journal and Habits pages draw, not a rolling 7-day chunk that would
 * shift a column every day. A day outside the window (the leading days of the
 * first week) or in the future is a null cell, which the renderer draws as a
 * blank rather than as "no mood".
 */
export function buildMoodHeatmap(
  logs: readonly {
    log_date: string;
    mood: number;
    updated_at?: string;
  }[],
  weeks: number,
  today: string = todayLocal(),
): HeatmapCell[][] {
  const span = Math.max(
    1,
    Math.min(MAX_HEATMAP_WEEKS, Math.floor(Number.isFinite(weeks) ? weeks : 1)),
  );
  if (!isValidISODate(today)) return [];
  const first = addDays(today, -(span * 7 - 1));
  let begin = first;
  // Back to the Sunday that starts the first week, so every row is a week.
  while (weekdayOf(begin) !== 0) begin = addDays(begin, -1);
  let end = today;
  // Forward to the Saturday that ends today's week, so the last row is whole.
  while (weekdayOf(end) !== 6) end = addDays(end, 1);
  const moods = latestByDay(logs);
  const rows: HeatmapCell[][] = [];
  let row: HeatmapCell[] = [];
  for (let cursor = begin; cursor <= end; cursor = addDays(cursor, 1)) {
    const inWindow = cursor >= first && cursor <= today;
    row.push({
      date: cursor,
      mood: inWindow ? (moods.get(cursor) ?? null) : null,
      inWindow,
    });
    if (row.length === 7) {
      rows.push(row);
      row = [];
    }
  }
  return rows;
}

// -- Health entries ----------------------------------------------------------

/**
 * The small fixed list a day can hold: a symptom, a sick day, a clinic visit,
 * and a weight. Deliberately short — the module records what happened to the
 * body, it does not grow a taxonomy.
 */
export const HEALTH_KINDS = [
  "symptom",
  "sick_day",
  "clinic",
  "weight",
] as const;

export type HealthKind = (typeof HEALTH_KINDS)[number];

export function isHealthKind(value: unknown): value is HealthKind {
  return (
    typeof value === "string" &&
    (HEALTH_KINDS as readonly string[]).includes(value)
  );
}

/** A weight in kg: the one health kind that carries a number. */
export const MAX_HEALTH_WEIGHT_KG = 500;

export interface HealthEntryInput {
  date?: string;
  kind: HealthKind;
  note?: string;
  /** Weight in kg; required for `weight`, ignored for the other kinds. */
  value?: number | null;
}

// -- Medication schedule -----------------------------------------------------

/** Ceilings, so a typo cannot ask for a dose every minute. */
export const MAX_MEDICATION_TIMES = 6;
export const MAX_MEDICATION_NAME = 120;
export const MAX_MEDICATION_DOSE = 60;
export const MAX_MEDICATION_NOTES = 500;

/**
 * The stored `times` column as clock values: unreadable entries dropped,
 * duplicates removed, ascending — the order a day's doses are read in.
 */
export function parseMedicationTimes(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  const times = raw
    .split(",")
    .map((part) => part.trim())
    .filter((part) => CLOCK.test(part));
  return [...new Set(times)].sort().slice(0, MAX_MEDICATION_TIMES);
}

/** The times as the one column's text, ascending. */
export function serializeMedicationTimes(times: readonly string[]): string {
  return parseMedicationTimes(times.join(",")).join(",");
}

/**
 * Whether a medicine is taken on `date`: inside its start and end dates, with
 * an empty bound meaning open. An inverted range is empty (nothing to take),
 * never the whole calendar.
 */
export function medicationActiveOn(
  medication: Pick<MedicationRow, "start_date" | "end_date">,
  date: string,
): boolean {
  if (!isValidISODate(date)) return false;
  const start = medication.start_date;
  const end = medication.end_date;
  if (isValidISODate(start) && date < start) return false;
  if (isValidISODate(end) && date > end) return false;
  if (isValidISODate(start) && isValidISODate(end) && end < start) return false;
  return true;
}

/** The dose slots of one medicine on one day, ascending, local ISO. */
export function doseSlotsForDay(
  medication: Pick<MedicationRow, "uid" | "times" | "start_date" | "end_date">,
  date: string,
): string[] {
  if (!medicationActiveOn(medication, date)) return [];
  return parseMedicationTimes(medication.times).map(
    (time) => `${date}T${time}`,
  );
}

/** One scheduled slot with whatever the person did about it. */
export interface DoseSlot {
  medicationUid: string;
  medicationName: string;
  /** Local ISO `yyyy-MM-ddTHH:mm`, the slot's own instant. */
  dueAt: string;
  /** The logged row's status, or null when nothing was recorded. */
  status: MedicationDoseRow["status"] | null;
  /** When a snoozed slot will come round again, if it was snoozed. */
  snoozedTo: string | null;
}

/**
 * One day's schedule with its answers, for the Today card and the day view.
 *
 * A slot with no row keeps `status: null` — it is neither taken nor missed
 * until the reader asks; `isMissedSlot` is where "the time has passed and
 * nothing was recorded" becomes the gentle count. Nothing here writes.
 */
export function dayDoseSlots(
  medications: readonly MedicationRow[],
  doses: readonly MedicationDoseRow[],
  date: string,
): DoseSlot[] {
  const logged = new Map<string, MedicationDoseRow>();
  for (const dose of doses) {
    const held = logged.get(`${dose.medication_uid}\u0000${dose.due_at}`);
    if (held === undefined || dose.updated_at >= held.updated_at) {
      logged.set(`${dose.medication_uid}\u0000${dose.due_at}`, dose);
    }
  }
  const slots: DoseSlot[] = [];
  for (const medication of medications) {
    for (const dueAt of doseSlotsForDay(medication, date)) {
      const row = logged.get(`${medication.uid}\u0000${dueAt}`);
      slots.push({
        medicationUid: medication.uid,
        medicationName: medication.name,
        dueAt,
        status: row?.status ?? null,
        snoozedTo: row?.snoozed_to ?? null,
      });
    }
  }
  return slots.sort((a, b) =>
    a.dueAt === b.dueAt
      ? a.medicationUid < b.medicationUid
        ? -1
        : 1
      : a.dueAt < b.dueAt
        ? -1
        : 1,
  );
}

/**
 * A slot nobody answered whose time has passed. Data, not a warning: the UI
 * shows how many, in the same tone as any other count.
 */
export function isMissedSlot(slot: DoseSlot, now: string): boolean {
  return slot.status === null && slot.dueAt < now;
}

/** How many of the day's slots are missed as of `now`. */
export function missedDoseCount(
  slots: readonly DoseSlot[],
  now: string,
): number {
  return slots.filter((slot) => isMissedSlot(slot, now)).length;
}

// -- The day's summary ---------------------------------------------------------

/** Everything one day holds, as the journal's day view reads it. */
export interface DayHealthSummary {
  checkin: MoodLogRow | null;
  /** Slots scheduled that day, answered or not. */
  dosesTotal: number;
  dosesTaken: number;
  /** Slots whose time has passed with no answer — the same count the list shows. */
  dosesMissed: number;
  entries: HealthLogRow[];
}

/**
 * One day's health in one object: the check-in, the doses and the notes.
 *
 * Pure, and the only place the journal's day view gets its numbers — the dose
 * counts come from the same `dayDoseSlots` the Health page draws, so a day can
 * never read "2 of 3 taken" on one screen and something else on another.
 */
export function summarizeDayHealth(input: {
  checkin: MoodLogRow | null;
  medications: readonly MedicationRow[];
  doses: readonly MedicationDoseRow[];
  entries: readonly HealthLogRow[];
  date: string;
  now: string;
}): DayHealthSummary {
  const slots = dayDoseSlots(input.medications, input.doses, input.date);
  return {
    checkin: input.checkin,
    dosesTotal: slots.length,
    dosesTaken: slots.filter((slot) => slot.status === "taken").length,
    dosesMissed: missedDoseCount(slots, input.now),
    entries: [...input.entries],
  };
}

// -- The four-week trends ------------------------------------------------------

/** One week of the trend display. */
export interface TrendWeek {
  /** First day, inclusive, `yyyy-MM-dd`. */
  from: string;
  /** Last day, inclusive. */
  to: string;
  /** Mean mood over the check-ins in the window, or null when there are none. */
  mood: number | null;
  /** Mean sleep hours over the same check-ins, or null. */
  sleep: number | null;
  /** How many days of the week carry a check-in. */
  days: number;
}

/**
 * The last `weeks` weeks of mood and sleep, oldest first, each week ending on
 * `today` (so the display cannot claim a day of next week).
 *
 * Only the record: two averages per week, no correlation, no trend line and no
 * word about what either means. A week with no check-ins is `null`, which the
 * display draws as an empty row rather than as a zero.
 */
export function moodSleepTrend(
  checkins: readonly MoodLogRow[],
  weeks: number,
  today: string = todayLocal(),
): TrendWeek[] {
  if (!isValidISODate(today)) return [];
  const span = Math.max(1, Math.min(MAX_HEATMAP_WEEKS, Math.floor(weeks)));
  // The newest row per day, so two devices' check-ins count once.
  const latest = new Map<string, MoodLogRow>();
  for (const row of checkins) {
    const held = latest.get(row.log_date);
    if (held === undefined || row.updated_at >= held.updated_at) {
      latest.set(row.log_date, row);
    }
  }
  const out: TrendWeek[] = [];
  for (let index = span - 1; index >= 0; index -= 1) {
    const to = addDays(today, -index * 7);
    const from = addDays(to, -6);
    let moodSum = 0;
    let sleepSum = 0;
    let days = 0;
    for (let cursor = from; cursor <= to; cursor = addDays(cursor, 1)) {
      const row = latest.get(cursor);
      if (row === undefined) continue;
      moodSum += row.mood;
      sleepSum += row.sleep_hours;
      days += 1;
    }
    out.push({
      from,
      to,
      mood: days === 0 ? null : roundTenth(moodSum / days),
      sleep: days === 0 ? null : roundTenth(sleepSum / days),
      days,
    });
  }
  return out;
}

/** One decimal place, the same precision the check-in stores sleep at. */
function roundTenth(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * Where "later" moves a slot to: the day's next scheduled slot, or one hour on
 * when this was the last one.
 *
 * Pure — the caller passes the day's slots, so a snooze is arithmetic on the
 * schedule and never a clock read. Crossing midnight is fine: the instant is a
 * local ISO date and time like every other slot.
 */
export function snoozeTarget(
  slots: readonly DoseSlot[],
  dueAt: string,
): string {
  const later = slots
    .map((slot) => slot.dueAt)
    .filter((due) => due > dueAt)
    .sort()[0];
  if (later !== undefined) return later;
  const at = new Date(`${dueAt}:00`);
  return localISODateTime(new Date(at.getTime() + 3_600_000));
}

// -- Repository --------------------------------------------------------------

function assertDate(value: string): void {
  if (!isValidISODate(value)) {
    throw new Error(`invalid local date: ${value}`);
  }
}

function assertScale(
  value: number,
  min: number,
  max: number,
  what: string,
): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${what} must be a whole number from ${min} to ${max}`);
  }
  return value;
}

export function createHealthRepo(driver: DataDriver) {
  return {
    // -- The check-in ------------------------------------------------------

    /** The day's check-in (the newest, should a merge have left two). */
    async checkinForDay(
      date: string = todayLocal(),
    ): Promise<MoodLogRow | undefined> {
      const rows = await driver.query<MoodLogRow>(
        `SELECT uid, log_date, mood, energy, sleep_hours, activities,
                show_in_journal, created_at, updated_at
           FROM mood_logs WHERE log_date = ?
          ORDER BY updated_at DESC, uid DESC LIMIT 1`,
        [date],
      );
      return rows[0];
    },

    /**
     * Write the day's check-in. One row per day, by construction: an existing
     * row for the date is UPDATED under its own uid, so a second save on the
     * same day can only change the values, never add a row.
     */
    async saveCheckin(input: CheckinInput): Promise<string> {
      const date = input.date ?? todayLocal();
      assertDate(date);
      const mood = assertScale(input.mood, MOOD_MIN, MOOD_MAX, "mood");
      const energy = assertScale(
        input.energy,
        ENERGY_MIN,
        ENERGY_MAX,
        "energy",
      );
      if (
        !Number.isFinite(input.sleepHours) ||
        input.sleepHours < 0 ||
        input.sleepHours > MAX_SLEEP_HOURS
      ) {
        throw new RefusalError("refusal.sleepRange", {
          max: MAX_SLEEP_HOURS,
        });
      }
      const sleep = Math.round(input.sleepHours * 10) / 10;
      const activities = serializeActivities(input.activities ?? []);
      const showInJournal = input.showInJournal === false ? 0 : 1;
      const existing = await this.checkinForDay(date);
      const uid = existing?.uid ?? newUid();
      const stamp = localISODateTime(new Date());
      // FixWave Session 1: a create carries created_at (NOT NULL on the
      // receiver); an update carries only the fields the phone may change
      // (log_date is identity and sits outside the update matrix).
      const createFields = {
        log_date: date,
        mood,
        energy,
        sleep_hours: sleep,
        activities,
        show_in_journal: showInJournal,
        created_at: stamp,
        updated_at: stamp,
      };
      const updateFields = {
        mood,
        energy,
        sleep_hours: sleep,
        activities,
        show_in_journal: showInJournal,
        updated_at: stamp,
      };
      await driver.batch([
        existing
          ? {
              sql: `UPDATE mood_logs
                       SET mood = ?, energy = ?, sleep_hours = ?, activities = ?,
                           show_in_journal = ?, updated_at = ?
                     WHERE uid = ?`,
              params: [
                mood,
                energy,
                sleep,
                activities,
                showInJournal,
                stamp,
                uid,
              ],
            }
          : {
              sql: `INSERT INTO mood_logs
                      (uid, log_date, mood, energy, sleep_hours, activities,
                       show_in_journal, created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              params: [
                uid,
                date,
                mood,
                energy,
                sleep,
                activities,
                showInJournal,
                stamp,
                stamp,
              ],
            },
        ...outboxStatements([
          {
            table: "mood_logs",
            uid,
            kind: existing ? "update" : "create",
            fields: existing ? updateFields : createFields,
          },
        ]),
      ]);
      return uid;
    },

    /** Drop the day's check-in. A day with none is simply a day with none. */
    async removeCheckin(uid: string): Promise<void> {
      await driver.batch([
        { sql: "DELETE FROM mood_logs WHERE uid = ?", params: [uid] },
        ...deleteStatements([{ table: "mood_logs", uid }]),
      ]);
    },

    /** Check-ins in `[from, to)`, oldest first — the trends' window read. */
    async checkinsInRange(from: string, to: string): Promise<MoodLogRow[]> {
      return driver.query<MoodLogRow>(
        `SELECT uid, log_date, mood, energy, sleep_hours, activities,
                show_in_journal, created_at, updated_at
           FROM mood_logs WHERE log_date >= ? AND log_date < ?
          ORDER BY log_date, uid`,
        [from, to],
      );
    },

    /** The last `days` days ending `today`, the heatmap and trend input. */
    async recentCheckins(
      days = 28,
      today: string = todayLocal(),
    ): Promise<MoodLogRow[]> {
      const count = Math.max(1, Math.floor(days));
      const from = addDays(today, -(count - 1));
      return this.checkinsInRange(from, addDays(today, 1));
    },

    // -- Health entries ----------------------------------------------------

    async healthEntriesForDay(
      date: string = todayLocal(),
    ): Promise<HealthLogRow[]> {
      return driver.query<HealthLogRow>(
        `SELECT uid, log_date, kind, note, value, created_at
           FROM health_logs WHERE log_date = ? ORDER BY kind, uid`,
        [date],
      );
    },

    /** Entries in `[from, to)`, oldest first. */
    async healthEntriesInRange(
      from: string,
      to: string,
    ): Promise<HealthLogRow[]> {
      return driver.query<HealthLogRow>(
        `SELECT uid, log_date, kind, note, value, created_at
           FROM health_logs WHERE log_date >= ? AND log_date < ?
          ORDER BY log_date, kind, uid`,
        [from, to],
      );
    },

    async addHealthEntry(input: HealthEntryInput): Promise<string> {
      const date = input.date ?? todayLocal();
      assertDate(date);
      if (!isHealthKind(input.kind)) {
        throw new Error(`unknown health entry kind: ${String(input.kind)}`);
      }
      const note = (input.note ?? "").trim();
      let value: number | null = null;
      if (input.kind === "weight") {
        if (
          typeof input.value !== "number" ||
          !Number.isFinite(input.value) ||
          input.value <= 0 ||
          input.value > MAX_HEALTH_WEIGHT_KG
        ) {
          throw new RefusalError("refusal.weightRange", {
            max: MAX_HEALTH_WEIGHT_KG,
          });
        }
        value = Math.round(input.value * 10) / 10;
      }
      const uid = newUid();
      const stamp = localISODateTime(new Date());
      const fields = {
        log_date: date,
        kind: input.kind,
        note,
        value,
        created_at: stamp,
      };
      await driver.batch([
        {
          sql: `INSERT INTO health_logs (uid, log_date, kind, note, value, created_at)
                VALUES (?, ?, ?, ?, ?, ?)`,
          params: [uid, date, input.kind, note, value, stamp],
        },
        ...outboxStatements([
          { table: "health_logs", uid, kind: "create", fields },
        ]),
      ]);
      return uid;
    },

    async removeHealthEntry(uid: string): Promise<void> {
      await driver.batch([
        { sql: "DELETE FROM health_logs WHERE uid = ?", params: [uid] },
        ...deleteStatements([{ table: "health_logs", uid }]),
      ]);
    },

    // -- Medications -------------------------------------------------------

    async listMedications(): Promise<MedicationRow[]> {
      return driver.query<MedicationRow>(
        `SELECT uid, name, dose, times, start_date, end_date, notes,
                created_at, updated_at
           FROM medications ORDER BY name, uid`,
      );
    },

    async createMedication(input: MedicationInput): Promise<string> {
      const fields = medicationFields(input);
      const uid = newUid();
      const stamp = localISODateTime(new Date());
      const row = { ...fields, created_at: stamp, updated_at: stamp };
      await driver.batch([
        {
          sql: `INSERT INTO medications
                  (uid, name, dose, times, start_date, end_date, notes,
                   created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          params: [
            uid,
            row.name,
            row.dose,
            row.times,
            row.start_date,
            row.end_date,
            row.notes,
            row.created_at,
            row.updated_at,
          ],
        },
        ...outboxStatements([
          { table: "medications", uid, kind: "create", fields: row },
        ]),
      ]);
      return uid;
    },

    /** Change one medicine's fields; the uid (and its doses) stay put. */
    async updateMedication(uid: string, input: MedicationInput): Promise<void> {
      const fields = medicationFields(input);
      const stamp = localISODateTime(new Date());
      const row = { ...fields, updated_at: stamp };
      await driver.batch([
        {
          sql: `UPDATE medications
                   SET name = ?, dose = ?, times = ?, start_date = ?, end_date = ?,
                       notes = ?, updated_at = ?
                 WHERE uid = ?`,
          params: [
            row.name,
            row.dose,
            row.times,
            row.start_date,
            row.end_date,
            row.notes,
            row.updated_at,
            uid,
          ],
        },
        ...outboxStatements([
          { table: "medications", uid, kind: "update", fields: row },
        ]),
      ]);
    },

    /** Remove a medicine and the doses logged against it (one batch). */
    async removeMedication(uid: string): Promise<void> {
      const doses = await driver.query<{ uid: string }>(
        "SELECT uid FROM medication_doses WHERE medication_uid = ?",
        [uid],
      );
      await driver.batch([
        {
          sql: "DELETE FROM medication_doses WHERE medication_uid = ?",
          params: [uid],
        },
        { sql: "DELETE FROM medications WHERE uid = ?", params: [uid] },
        ...deleteStatements([
          ...doses.map((dose) => ({
            table: "medication_doses" as const,
            uid: dose.uid,
          })),
          { table: "medications" as const, uid },
        ]),
      ]);
    },

    // -- The dose log ------------------------------------------------------

    /**
     * Answer one scheduled slot: taken, missed or snoozed.
     *
     * One row per `(medication_uid, due_at)`, again by construction: the
     * existing row for the slot is updated in place. A snooze may happen only
     * once, so the second answer to a snoozed slot is the person's final word
     * on it — the rule lives here because it is the writer's, and
     * `snoozed_to` (not the row's count) is what the reminder reads.
     */
    async logDose(input: DoseInput): Promise<string> {
      assertDate(input.dueAt.slice(0, 10));
      if (!isClockTime(input.dueAt.slice(11, 16))) {
        throw new Error(
          `a dose slot must be a local date and time: ${input.dueAt}`,
        );
      }
      if (
        input.status !== "taken" &&
        input.status !== "missed" &&
        input.status !== "snoozed"
      ) {
        throw new Error(`unknown dose status: ${String(input.status)}`);
      }
      const existing = await this.doseForSlot(input.medicationUid, input.dueAt);
      if (
        existing !== undefined &&
        existing.status === "snoozed" &&
        input.status === "snoozed"
      ) {
        throw new RefusalError("health.snoozeOnce");
      }
      const uid = existing?.uid ?? newUid();
      const stamp = localISODateTime(new Date());
      const snoozedTo =
        input.status === "snoozed" ? (input.snoozedTo ?? null) : null;
      const snoozes =
        input.status === "snoozed"
          ? (existing?.snoozes ?? 0) + 1
          : (existing?.snoozes ?? 0);
      // FixWave Session 1: a create carries created_at; an update carries only
      // the answer fields the phone may change, never medication_uid/due_at.
      const createFields = {
        medication_uid: input.medicationUid,
        due_at: input.dueAt,
        status: input.status,
        snoozed_to: snoozedTo,
        snoozes,
        created_at: stamp,
        updated_at: stamp,
      };
      const updateFields = {
        status: input.status,
        snoozed_to: snoozedTo,
        snoozes,
        updated_at: stamp,
      };
      await driver.batch([
        existing
          ? {
              sql: `UPDATE medication_doses
                       SET status = ?, snoozed_to = ?, snoozes = ?, updated_at = ?
                     WHERE uid = ?`,
              params: [input.status, snoozedTo, snoozes, stamp, uid],
            }
          : {
              sql: `INSERT INTO medication_doses
                      (uid, medication_uid, due_at, status, snoozed_to, snoozes,
                       created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
              params: [
                uid,
                input.medicationUid,
                input.dueAt,
                input.status,
                snoozedTo,
                snoozes,
                stamp,
                stamp,
              ],
            },
        ...outboxStatements([
          {
            table: "medication_doses",
            uid,
            kind: existing ? "update" : "create",
            fields: existing ? updateFields : createFields,
          },
        ]),
      ]);
      return uid;
    },

    /** The logged row for one slot, if the person answered it. */
    async doseForSlot(
      medicationUid: string,
      dueAt: string,
    ): Promise<MedicationDoseRow | undefined> {
      const rows = await driver.query<MedicationDoseRow>(
        `SELECT uid, medication_uid, due_at, status, snoozed_to, snoozes,
                created_at, updated_at
           FROM medication_doses
          WHERE medication_uid = ? AND due_at = ?
          ORDER BY updated_at DESC, uid DESC LIMIT 1`,
        [medicationUid, dueAt],
      );
      return rows[0];
    },

    /** Every logged dose whose slot falls on `date`. */
    async dosesForDay(
      date: string = todayLocal(),
    ): Promise<MedicationDoseRow[]> {
      return driver.query<MedicationDoseRow>(
        `SELECT uid, medication_uid, due_at, status, snoozed_to, snoozes,
                created_at, updated_at
           FROM medication_doses WHERE due_at >= ? AND due_at < ?
          ORDER BY due_at, uid`,
        [`${date}T00:00`, `${addDays(date, 1)}T00:00`],
      );
    },

    /** Logged doses in `[from, to)`, by slot — the trends' and day views'. */
    async dosesInRange(from: string, to: string): Promise<MedicationDoseRow[]> {
      return driver.query<MedicationDoseRow>(
        `SELECT uid, medication_uid, due_at, status, snoozed_to, snoozes,
                created_at, updated_at
           FROM medication_doses WHERE due_at >= ? AND due_at < ?
          ORDER BY due_at, uid`,
        [`${from}T00:00`, `${to}T00:00`],
      );
    },
  };
}

/** What a medicine's form edits. */
export interface MedicationInput {
  name: string;
  dose?: string;
  times?: readonly string[];
  /** `yyyy-MM-dd`, `''` for open. */
  startDate?: string;
  endDate?: string;
  notes?: string;
}

/** One answer to a scheduled slot. */
export interface DoseInput {
  medicationUid: string;
  /** The slot's local ISO instant, `yyyy-MM-ddTHH:mm`. */
  dueAt: string;
  status: MedicationDoseRow["status"];
  /** Where a snooze moved it to; null for the other answers. */
  snoozedTo?: string | null;
}

/**
 * The form's values as the row's columns, validated. Plain labels only: the
 * name is the medicine's own, and every other field is optional.
 */
function medicationFields(input: MedicationInput): {
  name: string;
  dose: string;
  times: string;
  start_date: string;
  end_date: string;
  notes: string;
} {
  const name = input.name.trim().slice(0, MAX_MEDICATION_NAME);
  if (name === "") throw new Error("a medicine needs a name");
  const dose = (input.dose ?? "").trim().slice(0, MAX_MEDICATION_DOSE);
  const times = serializeMedicationTimes(input.times ?? []);
  const start = (input.startDate ?? "").trim();
  const end = (input.endDate ?? "").trim();
  if (start !== "" && !isValidISODate(start)) {
    throw new Error(`invalid start date: ${start}`);
  }
  if (end !== "" && !isValidISODate(end)) {
    throw new Error(`invalid end date: ${end}`);
  }
  if (start !== "" && end !== "" && end < start) {
    throw new RefusalError("refusal.endBeforeStart");
  }
  const notes = (input.notes ?? "").trim().slice(0, MAX_MEDICATION_NOTES);
  return { name, dose, times, start_date: start, end_date: end, notes };
}
