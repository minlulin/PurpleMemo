// Water reminder: the append-only drink ledger (schema v15), the daily goal
// formula, its device-local settings, and the pure pace-aware reminder
// schedule.
//
// The goal is the owner's decision (2026-11-29): body weight (kg) x 35 ml,
// rounded to the nearest 100 ml, with an optional hot-climate uplift, and a
// manual override that always wins. Everything here is arithmetic on stored
// rows and settings — no clock reads except the caller's `now`.

import type { DataDriver } from "../data/driver.ts";
import { addDays, localISODateTime, todayLocal } from "./dates.ts";
import { createSettingsRepo, SETTING_KEYS } from "./settings.ts";
import { deleteStatements, outboxStatements } from "./sync/store.ts";
import type { WaterLogRow } from "./types.ts";
import { newUid } from "./uid.ts";
import { notifyWaterChanged } from "./waterEvents.ts";

/**
 * The goal settings. They live in `settings` rows, device-local in the same
 * sense the theme is: ordinary preferences of this installation, never synced
 * (the `settings` table is §2.2 and never leaves a device).
 */
export interface WaterSettings {
  /** Body weight in kg, or null when the person has not set it up yet. */
  weightKg: number | null;
  /** Hot climate: +15% on the weight-based goal. */
  hotClimate: boolean;
  /** Manual goal in ml; null means "use the formula". Always wins. */
  goalOverrideMl: number | null;
  /** One tap on the card adds this much. */
  cupSizeMl: number;
  /** Wake window, local `HH:mm`. */
  wakeStart: string;
  wakeEnd: string;
  /** Reminder spacing in hours. */
  intervalHours: number;
  /** False turns water reminders off entirely; null = follow the goal. */
  remindersEnabled: boolean | null;
}

export const DEFAULT_WATER_SETTINGS: WaterSettings = {
  weightKg: null,
  hotClimate: false,
  goalOverrideMl: null,
  cupSizeMl: 250,
  wakeStart: "07:00",
  wakeEnd: "22:00",
  intervalHours: 2,
  remindersEnabled: null,
};

/** Millilitres per kilogram of body weight (the owner's 35 ml rule). */
export const ML_PER_KG = 35;
/** The hot-climate uplift: +15%. */
export const HOT_CLIMATE_FACTOR = 1.15;

/**
 * The ceiling on one recorded drink, in ml.
 *
 * `water_logs.amount_ml` is a plain `INTEGER` in a non-STRICT table, so the
 * database will happily store a REAL or a TEXT there. Every path that writes a
 * drink bounds it to this instead: five litres is already more than a person
 * drinks in a task, let alone in one glass, so anything above it is a typo or
 * a hand-edited row rather than a drink.
 */
export const MAX_DRINK_ML = 5_000;

/** Ceilings for the goal inputs, so no card can offer a goal no one could drink. */
export const MAX_WEIGHT_KG = 500;
export const MAX_CUP_ML = 2_000;
export const MAX_GOAL_ML = 20_000;

/** Round to the nearest 100 ml; half-up, so 2449 -> 2400 and 2450 -> 2500. */
export function round100(ml: number): number {
  return Math.round(ml / 100) * 100;
}

/**
 * The goal in ml: the manual override if one is set, else the weight formula,
 * else null (no weight -> no goal, and the card invites setup instead of
 * showing a broken number).
 */
export function dailyGoalMl(settings: WaterSettings): number | null {
  if (settings.goalOverrideMl !== null && settings.goalOverrideMl > 0) {
    return Math.round(settings.goalOverrideMl);
  }
  if (settings.weightKg === null || settings.weightKg <= 0) return null;
  const base =
    settings.weightKg *
    ML_PER_KG *
    (settings.hotClimate ? HOT_CLIMATE_FACTOR : 1);
  return round100(base);
}

/** Progress as a 0..1 fraction, for the glass fill. No goal fills nothing. */
export function progressFraction(
  totalMl: number,
  goalMl: number | null,
): number {
  if (goalMl === null || goalMl <= 0) return 0;
  const fraction = totalMl / goalMl;
  if (!Number.isFinite(fraction)) return 0;
  return Math.min(1, Math.max(0, fraction));
}

/** Has today's goal been met? An unknown goal is never met. */
export function goalMet(totalMl: number, goalMl: number | null): boolean {
  return goalMl !== null && goalMl > 0 && totalMl >= goalMl;
}

const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;

function positive(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : null;
}

/** As `positive`, capped: a stored setting above `max` reads as `max`. */
function positiveWithin(value: unknown, max: number): number | null {
  const number = positive(value);
  return number === null ? null : Math.min(max, number);
}

/**
 * True when a wake window's end is at or before its start. The schedule treats
 * that window as "never open", so every reminder for the day is silently off
 * while the toggle still reads "on".
 */
export function wakeWindowInvalid(start: string, end: string): boolean {
  return minutesOfDay(end) <= minutesOfDay(start);
}

/**
 * Pure: the settings as stored, with every unreadable or nonsense value
 * normalized to its default. A hand-edited or older row must never produce a
 * broken card, a zero-cup button or an alarm at 25:00.
 */
export function parseWaterSettings(raw: {
  weightKg?: unknown;
  hotClimate?: unknown;
  goalOverrideMl?: unknown;
  cupSizeMl?: unknown;
  wakeStart?: unknown;
  wakeEnd?: unknown;
  intervalHours?: unknown;
  remindersEnabled?: unknown;
}): WaterSettings {
  const d = DEFAULT_WATER_SETTINGS;
  const weight = positiveWithin(raw.weightKg, MAX_WEIGHT_KG);
  const override = positiveWithin(raw.goalOverrideMl, MAX_GOAL_ML);
  const cup = positiveWithin(raw.cupSizeMl, MAX_CUP_ML);
  const interval = positive(raw.intervalHours);
  const storedStart =
    typeof raw.wakeStart === "string" && CLOCK.test(raw.wakeStart)
      ? raw.wakeStart
      : d.wakeStart;
  const storedEnd =
    typeof raw.wakeEnd === "string" && CLOCK.test(raw.wakeEnd)
      ? raw.wakeEnd
      : d.wakeEnd;
  // An end at or before the start closes the window for the whole day, so an
  // inverted row falls back to the whole default window rather than half of it.
  const ordered = !wakeWindowInvalid(storedStart, storedEnd);
  const wakeStart = ordered ? storedStart : d.wakeStart;
  const wakeEnd = ordered ? storedEnd : d.wakeEnd;
  return {
    weightKg: weight,
    hotClimate: raw.hotClimate === true,
    goalOverrideMl: override,
    cupSizeMl: cup === null ? d.cupSizeMl : Math.round(cup),
    wakeStart,
    wakeEnd,
    // A reminder loop of zero would fire forever; cap the silly values too.
    intervalHours:
      interval === null
        ? d.intervalHours
        : Math.min(12, Math.max(0.5, interval)),
    remindersEnabled:
      raw.remindersEnabled === true
        ? true
        : raw.remindersEnabled === false
          ? false
          : null,
  };
}

/** Minutes from midnight for a `HH:mm` clock time. */
function minutesOfDay(clock: string): number {
  const [hours, minutes] = clock.split(":").map(Number);
  return (hours ?? 0) * 60 + (minutes ?? 0);
}

function clockOfMinutes(minutes: number): string {
  const wrapped = ((minutes % 1440) + 1440) % 1440;
  const hours = Math.floor(wrapped / 60);
  const mins = wrapped % 60;
  return `${String(hours).padStart(2, "0")}:${String(mins).padStart(2, "0")}`;
}

function minutesOfIso(iso: string): number {
  return minutesOfDay(iso.slice(11, 16));
}

/** The local day of an ISO local timestamp, `yyyy-MM-dd`. */
export function dayOf(iso: string): string {
  return iso.slice(0, 10);
}

export interface WaterReminderInput {
  /** Today's drink timestamps, local ISO, in any order. */
  logsToday: readonly string[];
  totalMl: number;
  goalMl: number | null;
  settings: WaterSettings;
  /** Local ISO `yyyy-MM-ddTHH:mm`, the instant the schedule is asked for. */
  now: string;
}

export interface WaterReminderSchedule {
  /** The pace slot this reminder belongs to; stable until the next interval. */
  slot: string;
  /** When to arm it: the slot, or the asking minute once it is overdue. */
  due: string;
}

/**
 * The pace schedule for this moment, or null.
 *
 * A slot is a fixed instant: the baseline (today's last drink, or the wake
 * window's start when there is none) plus whole intervals. It does NOT move
 * with the clock, and that is what makes a repeated poll safe: an overdue
 * reminder stays on the slot it was due at until the next interval arrives, so
 * a caller can tell "this slot was already notified" from "a new interval has
 * come due" instead of seeing a fresh "now" on every tick.
 *
 * `due` is the arm time and moves by design (it is clamped forward once the
 * slot is overdue), so a notifier dedupes on `slot`, never on `due`.
 *
 * Nothing is returned when the goal is met, reminders are off, or the slot
 * would fall outside today's wake window — the caller re-asks; the window is
 * not something a notification should sit on the far side of.
 */
export function waterReminderSchedule(
  input: WaterReminderInput,
): WaterReminderSchedule | null {
  const { settings, now } = input;
  if (settings.remindersEnabled === false) return null;
  if (goalMet(input.totalMl, input.goalMl)) return null;
  if (input.goalMl === null) return null; // no goal, no nagging

  const nowMinutes = minutesOfIso(now);
  const start = minutesOfDay(settings.wakeStart);
  const end = minutesOfDay(settings.wakeEnd);
  if (nowMinutes < start || nowMinutes > end) return null;

  const interval = settings.intervalHours * 60;
  const today = dayOf(now);
  const logs = input.logsToday
    .filter((entry) => dayOf(entry) === today)
    .map(minutesOfIso);
  const last = logs.length === 0 ? null : Math.max(...logs);
  const baseline = last === null ? start : last;

  // The most recent slot the clock has reached; before the first one, the
  // next slot, which is not due yet.
  const elapsed = Math.floor((nowMinutes - baseline) / interval);
  const minutes =
    elapsed >= 1 ? baseline + elapsed * interval : baseline + interval;
  if (minutes > end) return null;
  const slot = `${today}T${clockOfMinutes(minutes)}`;
  return { slot, due: slot > now ? slot : now };
}

/**
 * Every pace slot still ahead today, earliest first.
 *
 * The phone arms these all at once: its alarm receiver posts a notification
 * and cannot re-arm the next slot (the settings live in the encrypted
 * database it cannot read), so arming only the next slot meant one alert and
 * then silence until the app was opened again. The desktop poll does not need
 * this — it re-asks every tick — but the slots are the schedule's own, so
 * both paths agree on when a reminder belongs.
 *
 * The same gates as `waterReminderSchedule`, with one difference: asking
 * before the wake window opens still returns today's slots, so a sync early
 * in the morning arms the day instead of nothing. A met goal returns none,
 * which is how the next sync cancels the rest of the day.
 */
export function waterReminderSlots(input: WaterReminderInput): string[] {
  const { settings, now } = input;
  if (settings.remindersEnabled === false) return [];
  if (goalMet(input.totalMl, input.goalMl)) return [];
  if (input.goalMl === null) return [];

  const start = minutesOfDay(settings.wakeStart);
  const end = minutesOfDay(settings.wakeEnd);
  const nowMinutes = minutesOfIso(now);
  if (nowMinutes > end) return [];

  const interval = settings.intervalHours * 60;
  const today = dayOf(now);
  const logs = input.logsToday
    .filter((entry) => dayOf(entry) === today)
    .map(minutesOfIso);
  const last = logs.length === 0 ? null : Math.max(...logs);
  const baseline = last === null ? start : last;

  const slots: string[] = [];
  for (let minutes = baseline + interval; minutes <= end; minutes += interval) {
    if (minutes < start || minutes <= nowMinutes) continue;
    slots.push(`${today}T${clockOfMinutes(minutes)}`);
  }
  return slots;
}

/** A drink's timestamp for "now", the local shape every date column stores. */
export function drinkNow(now: Date = new Date()): string {
  return localISODateTime(now);
}

export function createWaterRepo(driver: DataDriver) {
  const settings = createSettingsRepo(driver);

  async function readSettings(): Promise<WaterSettings> {
    const [
      weightKg,
      hotClimate,
      goalOverrideMl,
      cupSizeMl,
      wakeStart,
      wakeEnd,
      intervalHours,
      remindersEnabled,
    ] = await Promise.all([
      settings.getJSON<unknown>(SETTING_KEYS.waterWeightKg),
      settings.getJSON<unknown>(SETTING_KEYS.waterHotClimate),
      settings.getJSON<unknown>(SETTING_KEYS.waterGoalOverrideMl),
      settings.getJSON<unknown>(SETTING_KEYS.waterCupSizeMl),
      settings.getJSON<unknown>(SETTING_KEYS.waterWakeStart),
      settings.getJSON<unknown>(SETTING_KEYS.waterWakeEnd),
      settings.getJSON<unknown>(SETTING_KEYS.waterIntervalHours),
      settings.getJSON<unknown>(SETTING_KEYS.waterRemindersEnabled),
    ]);
    return parseWaterSettings({
      weightKg,
      hotClimate,
      goalOverrideMl,
      cupSizeMl,
      wakeStart,
      wakeEnd,
      intervalHours,
      remindersEnabled,
    });
  }

  return {
    settings: readSettings,

    /** Write the settings given; keys left out keep their stored value. */
    async saveSettings(patch: Partial<WaterSettings>): Promise<void> {
      const entries: { key: string; value: unknown }[] = [];
      if (patch.weightKg !== undefined)
        entries.push({
          key: SETTING_KEYS.waterWeightKg,
          value: patch.weightKg,
        });
      if (patch.hotClimate !== undefined)
        entries.push({
          key: SETTING_KEYS.waterHotClimate,
          value: patch.hotClimate,
        });
      if (patch.goalOverrideMl !== undefined)
        entries.push({
          key: SETTING_KEYS.waterGoalOverrideMl,
          value: patch.goalOverrideMl,
        });
      if (patch.cupSizeMl !== undefined)
        entries.push({
          key: SETTING_KEYS.waterCupSizeMl,
          value: patch.cupSizeMl,
        });
      if (patch.wakeStart !== undefined)
        entries.push({
          key: SETTING_KEYS.waterWakeStart,
          value: patch.wakeStart,
        });
      if (patch.wakeEnd !== undefined)
        entries.push({
          key: SETTING_KEYS.waterWakeEnd,
          value: patch.wakeEnd,
        });
      if (patch.intervalHours !== undefined)
        entries.push({
          key: SETTING_KEYS.waterIntervalHours,
          value: patch.intervalHours,
        });
      if (patch.remindersEnabled !== undefined)
        entries.push({
          key: SETTING_KEYS.waterRemindersEnabled,
          value: patch.remindersEnabled,
        });
      if (entries.length > 0) await settings.setManyJSON(entries);
    },

    /**
     * Record one drink. A drink IS a `water_logs` row, so it records like any
     * other mutation: the insert and its outbox op commit together (§6.1).
     */
    async log(amountMl: number, at: string = drinkNow()): Promise<string> {
      const amount = Math.round(amountMl);
      if (!Number.isFinite(amount) || amount <= 0 || amount > MAX_DRINK_ML) {
        throw new Error(
          `a drink must be a positive number of millilitres, at most ${MAX_DRINK_ML}`,
        );
      }
      const uid = newUid();
      const created = drinkNow();
      await driver.batch([
        {
          sql: "INSERT INTO water_logs (uid, amount_ml, logged_at, created_at) VALUES (?, ?, ?, ?)",
          params: [uid, amount, at, created],
        },
        ...outboxStatements([
          {
            table: "water_logs",
            uid,
            kind: "create",
            fields: { amount_ml: amount, logged_at: at, created_at: created },
          },
        ]),
      ]);
      // Re-arm the reminder now: a drink moves the next one out, and the
      // shell's loop is listening for exactly this.
      notifyWaterChanged();
      return uid;
    },

    /** Remove one drink by its cross-device identity. */
    async remove(uid: string): Promise<void> {
      await driver.batch([
        { sql: "DELETE FROM water_logs WHERE uid = ?", params: [uid] },
        ...deleteStatements([{ table: "water_logs", uid }]),
      ]);
      notifyWaterChanged();
    },

    /** One day's rows, earliest first — the totals and the schedule's input. */
    async logsForDay(date: string = todayLocal()): Promise<WaterLogRow[]> {
      return driver.query<WaterLogRow>(
        "SELECT uid, amount_ml, logged_at, created_at FROM water_logs WHERE logged_at >= ? AND logged_at < ? ORDER BY logged_at, uid",
        [`${date}T00:00`, `${addDays(date, 1)}T00:00`],
      );
    },

    async todayTotalMl(date: string = todayLocal()): Promise<number> {
      const [row] = await driver.query<{ total: number | null }>(
        "SELECT SUM(amount_ml) AS total FROM water_logs WHERE logged_at >= ? AND logged_at < ?",
        [`${date}T00:00`, `${addDays(date, 1)}T00:00`],
      );
      return typeof row?.total === "number" ? row.total : 0;
    },

    /**
     * The last `days` days ending today, oldest first, each with its total.
     * One range read and a group-by: the card's 7-day row must not be seven
     * queries.
     */
    async dailyTotals(
      days = 7,
      today: string = todayLocal(),
    ): Promise<{ date: string; totalMl: number }[]> {
      const count = Math.max(1, Math.floor(days));
      const from = addDays(today, -(count - 1));
      const rows = await driver.query<{ day: string; total: number }>(
        `SELECT substr(logged_at, 1, 10) AS day, SUM(amount_ml) AS total
           FROM water_logs
          WHERE logged_at >= ? AND logged_at < ?
          GROUP BY day`,
        [`${from}T00:00`, `${addDays(today, 1)}T00:00`],
      );
      const byDay = new Map(rows.map((row) => [row.day, row.total]));
      const out: { date: string; totalMl: number }[] = [];
      for (let i = count - 1; i >= 0; i--) {
        const date = addDays(today, -i);
        out.push({ date, totalMl: byDay.get(date) ?? 0 });
      }
      return out;
    },
  };
}
