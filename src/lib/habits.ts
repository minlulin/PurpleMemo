// Habits repository: schedules, check-ins, skips, strength, streaks, week
// progress, month grid. Every score and streak is a pure function over the
// log rows; the repo only reads and writes them.

import type { DataDriver } from "../data/driver.ts";
import { addDays, todayLocal } from "./dates.ts";
import {
  deleteStatements,
  outboxStatements,
  readRowId,
  readRowUid,
} from "./sync/store.ts";
import type { HabitLogRow, HabitRow } from "./types.ts";
import { newUid } from "./uid.ts";

/** The habit's schedule: how often a check-in is asked for (schema v17). */
export type HabitScheduleKind = "daily" | "weekdays" | "weekly";

export interface HabitSchedule {
  kind: HabitScheduleKind;
  /** ISO weekdays, 1 = Monday … 7 = Sunday, ascending — `weekdays` only. */
  days: number[];
  /** Check-ins per week, 1–7 — `weekly` only. */
  timesPerWeek: number;
}

/** The columns a schedule is stored in (`habits`, schema v17). */
export interface ScheduleColumns {
  schedule_kind: HabitScheduleKind;
  schedule_days: string;
  weekly_target: number | null;
}

/** An ISO weekday, 1 = Monday … 7 = Sunday, from a local `yyyy-mm-dd`. */
export function isoWeekday(isoDate: string): number {
  const day = new Date(`${isoDate}T00:00:00`).getDay(); // 0 = Sunday
  return day === 0 ? 7 : day;
}

/** The Monday of the ISO week that contains `isoDate`. */
export function weekStart(isoDate: string): string {
  return addDays(isoDate, -(isoWeekday(isoDate) - 1));
}

/**
 * The schedule a habit row describes.
 *
 * Every value here comes from an untrusted row (a hand-edited column, an
 * older backup), so anything unreadable is normalised rather than trusted:
 * an unknown kind is `daily` — the schedule every habit had before v17 —
 * and a `weekdays` habit with NO readable day is also `daily`, because a
 * habit that is scheduled on no day would silently never be due again.
 * Days outside 1–7, duplicates and text are dropped; `weekly_target` is
 * clamped to 1–7.
 */
export function parseSchedule(habit: {
  schedule_kind?: string | null;
  schedule_days?: string | null;
  weekly_target?: number | null;
}): HabitSchedule {
  const rawDays = (habit.schedule_days ?? "").split(",");
  const days: number[] = [];
  for (const raw of rawDays) {
    const day = Number(raw.trim());
    if (Number.isInteger(day) && day >= 1 && day <= 7 && !days.includes(day)) {
      days.push(day);
    }
  }
  days.sort((a, b) => a - b);
  const kind =
    habit.schedule_kind === "weekdays" && days.length > 0
      ? "weekdays"
      : habit.schedule_kind === "weekly"
        ? "weekly"
        : "daily";
  const target = habit.weekly_target;
  const timesPerWeek =
    typeof target === "number" && Number.isInteger(target)
      ? Math.min(7, Math.max(1, target))
      : 1;
  return { kind, days: kind === "weekdays" ? days : [], timesPerWeek };
}

/** The stored columns for a schedule — the inverse of `parseSchedule`. */
export function scheduleColumns(schedule: HabitSchedule): ScheduleColumns {
  return {
    schedule_kind: schedule.kind,
    schedule_days: schedule.kind === "weekdays" ? schedule.days.join(",") : "",
    weekly_target: schedule.kind === "weekly" ? schedule.timesPerWeek : null,
  };
}

/** True when the schedule asks for a check-in on that weekday. */
export function isScheduledOn(
  schedule: HabitSchedule,
  isoDate: string,
): boolean {
  if (schedule.kind === "weekdays") {
    return schedule.days.includes(isoWeekday(isoDate));
  }
  // A weekly habit may be checked in on any day of its week.
  return true;
}

/** One habit-day's log, as the pure rules read it. */
export interface HabitDayLog {
  date: string;
  done: boolean;
  skipped: boolean;
  /** The measurable check-in's amount; 0 for a plain "done". */
  amount: number;
}

/**
 * Is a check-in (or a skip) still asked for on `isoDate`?
 *
 * A day that is already checked in or skipped is not due — the row is the
 * day's answer. A `weekly` habit is due on any day of its week until the
 * week holds `timesPerWeek` answers, because "three times a week" does not
 * name which three days.
 *
 * The caller decides what "today" is; this answers for the date it is given,
 * so the month grid and the week strip grade past days with the same rule.
 */
export function dueOn(
  schedule: HabitSchedule,
  isoDate: string,
  logs: readonly HabitDayLog[],
): boolean {
  const byDate = new Map(logs.map((log) => [log.date, log]));
  const todayLog = byDate.get(isoDate);
  if (todayLog?.done || todayLog?.skipped) return false;
  if (!isScheduledOn(schedule, isoDate)) return false;
  if (schedule.kind !== "weekly") return true;
  const start = weekStart(isoDate);
  let answered = 0;
  for (let i = 0; i < 7; i += 1) {
    const log = byDate.get(addDays(start, i));
    if (log?.done || log?.skipped) answered += 1;
  }
  return answered < schedule.timesPerWeek;
}

/** Current streak: consecutive answered days ending today or yesterday. */
export function currentStreak(
  dates: string[],
  today: string,
  skips: string[] = [],
): number {
  const set = new Set(dates);
  const skipped = new Set(skips);
  let cursor = today;
  if (!set.has(cursor) && !skipped.has(cursor)) cursor = addDays(cursor, -1);
  // A skip is neither a check-in nor a gap: it steps over the day without
  // counting it, which is what "no penalty" means for the streak.
  let streak = 0;
  for (;;) {
    if (set.has(cursor)) streak += 1;
    else if (!skipped.has(cursor)) break;
    cursor = addDays(cursor, -1);
  }
  return streak;
}

/** Best streak: the longest run of check-ins, skips passing through. */
export function bestStreak(dates: string[], skips: string[] = []): number {
  const unique = [...new Set(dates)].sort();
  const skipped = new Set(skips);
  let best = 0;
  let run = 0;
  let prev: string | null = null;
  for (const d of unique) {
    if (prev !== null && prev !== d) {
      // Walk forward over skipped days between the two check-ins.
      let cursor = addDays(prev, 1);
      while (cursor < d && skipped.has(cursor)) cursor = addDays(cursor, 1);
      run = cursor === d ? run + 1 : 1;
    } else {
      run = 1;
    }
    if (run > best) best = run;
    prev = d;
  }
  return best;
}

/** The 7 days ending today, oldest first, each mapped to done/skipped. */
export function weekProgress(
  dates: string[],
  today: string,
  skips: string[] = [],
): { date: string; done: boolean; skipped: boolean }[] {
  const set = new Set(dates);
  const skipped = new Set(skips);
  const out: { date: string; done: boolean; skipped: boolean }[] = [];
  for (let i = 6; i >= 0; i--) {
    const date = addDays(today, -i);
    out.push({ date, done: set.has(date), skipped: skipped.has(date) });
  }
  return out;
}

/** How far back the strength score looks. */
export const STRENGTH_WINDOW_DAYS = 30;

/** The habit columns the strength score reads. */
export interface StrengthHabit {
  created_at?: string | null;
  schedule_kind?: string | null;
  schedule_days?: string | null;
  weekly_target?: number | null;
  target_amount?: number | null;
}

/**
 * The strength score: a forgiving 0–100 percentage over the last 30 days.
 *
 * Deliberately NOT a streak. A streak resets to zero overnight, which the
 * research blames for people quitting habit apps; this score decays a day at
 * a time as missed days slide out of the window, and one check-in raises it
 * immediately. A skipped day counts as answered (no penalty), a measurable
 * check-in earns partial credit (`amount / target`, capped at one), and a
 * plain "done" earns full credit.
 *
 * `expected` is what the schedule asked for: one per day for `daily`, one
 * on each scheduled weekday, and `timesPerWeek / 7` per day for `weekly`.
 * Nothing is expected before the habit existed, so a habit created today
 * starts at 100 rather than at a score it never had the chance to earn.
 */
export function strengthScore(
  habit: StrengthHabit,
  logs: readonly HabitDayLog[],
  today: string,
): number {
  const schedule = parseSchedule(habit);
  const byDate = new Map(logs.map((log) => [log.date, log]));
  const windowStart = addDays(today, -(STRENGTH_WINDOW_DAYS - 1));
  const created =
    typeof habit.created_at === "string" ? habit.created_at : null;
  const from =
    created !== null && created > windowStart ? created : windowStart;
  const target =
    typeof habit.target_amount === "number" && habit.target_amount > 0
      ? habit.target_amount
      : 0;
  let expected = 0;
  let credit = 0;
  for (let date = from; date <= today; date = addDays(date, 1)) {
    if (date > today) break;
    if (schedule.kind === "weekdays" && !isScheduledOn(schedule, date)) {
      continue;
    }
    expected += schedule.kind === "weekly" ? schedule.timesPerWeek / 7 : 1;
    const log = byDate.get(date);
    if (!log) continue;
    if (log.skipped) {
      credit += 1;
    } else if (log.done) {
      credit +=
        target > 0 && log.amount > 0 ? Math.min(1, log.amount / target) : 1;
    }
  }
  if (expected <= 0) return 100;
  const score = Math.round((Math.min(credit, expected) / expected) * 100);
  return Math.min(100, Math.max(0, score));
}

export function createHabitsRepo(driver: DataDriver) {
  return {
    async listHabits(): Promise<HabitRow[]> {
      return driver.query<HabitRow>("SELECT * FROM habits ORDER BY id");
    },

    /** Create a habit with its schedule (daily when none is given). */
    async createHabit(
      name: string,
      schedule: HabitSchedule = {
        kind: "daily",
        days: [],
        timesPerWeek: 1,
      },
      targetAmount = 0,
    ): Promise<number> {
      const created = todayLocal();
      const uid = newUid();
      const columns = scheduleColumns(schedule);
      await driver.batch([
        {
          sql: `INSERT INTO habits (name, created_at, uid, schedule_kind, schedule_days, weekly_target, target_amount)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          params: [
            name,
            created,
            uid,
            columns.schedule_kind,
            columns.schedule_days,
            columns.weekly_target,
            targetAmount,
          ],
        },
        ...outboxStatements([
          {
            table: "habits",
            uid,
            kind: "create",
            fields: {
              name,
              created_at: created,
              ...columns,
              target_amount: targetAmount,
            },
          },
        ]),
      ]);
      return readRowId(driver, "habits", uid);
    },

    /** Rename + reschedule + retarget a habit in one update op. */
    async updateHabit(
      id: number,
      name: string,
      schedule: HabitSchedule,
      targetAmount: number,
    ): Promise<void> {
      const uid = await readRowUid(driver, "habits", id);
      const columns = scheduleColumns(schedule);
      await driver.batch([
        {
          sql: "UPDATE habits SET name = ?, schedule_kind = ?, schedule_days = ?, weekly_target = ?, target_amount = ? WHERE id = ?",
          params: [
            name,
            columns.schedule_kind,
            columns.schedule_days,
            columns.weekly_target,
            targetAmount,
            id,
          ],
        },
        ...outboxStatements(
          uid
            ? [
                {
                  table: "habits" as const,
                  uid,
                  kind: "update" as const,
                  fields: { name, ...columns, target_amount: targetAmount },
                },
              ]
            : [],
        ),
      ]);
    },

    /** Replace a habit's schedule (schema v17); one update op, like a name. */
    async updateSchedule(id: number, schedule: HabitSchedule): Promise<void> {
      const uid = await readRowUid(driver, "habits", id);
      const columns = scheduleColumns(schedule);
      await driver.batch([
        {
          sql: "UPDATE habits SET schedule_kind = ?, schedule_days = ?, weekly_target = ? WHERE id = ?",
          params: [
            columns.schedule_kind,
            columns.schedule_days,
            columns.weekly_target,
            id,
          ],
        },
        ...outboxStatements(
          uid
            ? [
                {
                  table: "habits" as const,
                  uid,
                  kind: "update" as const,
                  fields: { ...columns },
                },
              ]
            : [],
        ),
      ]);
    },

    /** Set (or clear, with 0) a habit's measurable target per check-in. */
    async updateTargetAmount(id: number, targetAmount: number): Promise<void> {
      const uid = await readRowUid(driver, "habits", id);
      await driver.batch([
        {
          sql: "UPDATE habits SET target_amount = ? WHERE id = ?",
          params: [targetAmount, id],
        },
        ...outboxStatements(
          uid
            ? [
                {
                  table: "habits" as const,
                  uid,
                  kind: "update" as const,
                  fields: { target_amount: targetAmount },
                },
              ]
            : [],
        ),
      ]);
    },

    async deleteHabit(id: number): Promise<void> {
      const uid = await readRowUid(driver, "habits", id);
      // §5.2: `habit_logs` goes with the habit through the FK cascade, and the
      // cascade is not the record — every check-in the habit held needs its own
      // tombstone, or the peer keeps a log whose habit no longer exists.
      const logs = (
        await driver.query<{ uid: string | null }>(
          "SELECT uid FROM habit_logs WHERE habit_id = ? ORDER BY id",
          [id],
        )
      )
        .map((row) => row.uid)
        .filter((log: string | null): log is string =>
          Boolean(log && log.length > 0),
        );
      await driver.batch([
        { sql: "DELETE FROM habits WHERE id = ?", params: [id] },
        ...deleteStatements([
          ...(uid ? [{ table: "habits" as const, uid }] : []),
          ...logs.map((log) => ({ table: "habit_logs" as const, uid: log })),
        ]),
      ]);
    },

    async getLog(
      habitId: number,
      logDate: string,
    ): Promise<HabitLogRow | undefined> {
      const rows = await driver.query<HabitLogRow>(
        "SELECT * FROM habit_logs WHERE habit_id = ? AND log_date = ?",
        [habitId, logDate],
      );
      return rows[0];
    },

    /**
     * Toggle a day's check-in; returns the new done state.
     *
     * A check-in IS a `habit_logs` row (§2.3), so it records like any other
     * mutation: an insert is a `create`, an un-check is a `delete` with its
     * tombstone (§5.1) — in the same batch, both times (§6.1). A row that
     * exists in any state (a check-in or a skip) is cleared by that second
     * tap: one row per habit-day (`UNIQUE (habit_id, log_date)`), so "tap the
     * day again" always means "nothing on that day".
     */
    async toggleLog(habitId: number, logDate: string): Promise<boolean> {
      const existing = await this.getLog(habitId, logDate);
      if (existing) {
        await driver.batch([
          { sql: "DELETE FROM habit_logs WHERE id = ?", params: [existing.id] },
          ...deleteStatements(
            existing.uid ? [{ table: "habit_logs", uid: existing.uid }] : [],
          ),
        ]);
        return false;
      }
      const uid = newUid();
      // The op names the habit by uid, never by this device's row number (§3.4).
      const habitUid = await readRowUid(driver, "habits", habitId);
      await driver.batch([
        {
          sql: "INSERT INTO habit_logs (habit_id, log_date, done, skipped, amount, uid) VALUES (?, ?, 1, 0, 0, ?)",
          params: [habitId, logDate, uid],
        },
        ...outboxStatements([
          {
            table: "habit_logs",
            uid,
            kind: "create",
            fields: {
              habit_uid: habitUid ?? null,
              log_date: logDate,
              done: 1,
              skipped: 0,
              amount: 0,
            },
          },
        ]),
      ]);
      return true;
    },

    /**
     * Mark a habit's day done by its stable UID, for a widget tap.
     *
     * This is a dedicated mark-done operation, never a toggle: a repeated
     * delivery cannot delete an existing check-in, and an existing row (done
     * or skipped) is a no-op. A deleted or missing habit is also a no-op. The
     * working check-in creates the same kind of `habit_logs` row and sync op
     * as {@link toggleLog}'s check-in branch.
     *
     * Answers whether anything was actually marked, so a widget tap on a
     * deleted or already-answered habit stays silent instead of showing a
     * "done" notice for a write that never happened.
     */
    async markDoneByUid(
      uid: string,
      logDate: string = todayLocal(),
    ): Promise<boolean> {
      const habits = await driver.query<HabitRow>(
        "SELECT * FROM habits WHERE uid = ?",
        [uid],
      );
      const habit = habits[0];
      if (habit === undefined) return false;
      const existing = await this.getLog(habit.id, logDate);
      if (existing) {
        // A check-in or skip already answers this day; never touch it. An
        // existing row that is neither (unreadable legacy state) is marked done
        // below under the same id, never deleted and recreated.
        if ((existing.done ?? 1) === 1 || (existing.skipped ?? 0) === 1) {
          return false;
        }
        await driver.batch([
          {
            sql: "UPDATE habit_logs SET done = 1, skipped = 0 WHERE id = ?",
            params: [existing.id],
          },
          ...outboxStatements(
            existing.uid
              ? [
                  {
                    table: "habit_logs" as const,
                    uid: existing.uid,
                    kind: "update" as const,
                    fields: { done: 1, skipped: 0 },
                  },
                ]
              : [],
          ),
        ]);
        return true;
      }
      const logUid = newUid();
      const habitUid = await readRowUid(driver, "habits", habit.id);
      await driver.batch([
        {
          sql: "INSERT INTO habit_logs (habit_id, log_date, done, skipped, amount, uid) VALUES (?, ?, 1, 0, 0, ?)",
          params: [habit.id, logDate, logUid],
        },
        ...outboxStatements([
          {
            table: "habit_logs",
            uid: logUid,
            kind: "create",
            fields: {
              habit_uid: habitUid ?? null,
              log_date: logDate,
              done: 1,
              skipped: 0,
              amount: 0,
            },
          },
        ]),
      ]);
      return true;
    },

    /**
     * A measurable check-in: the day's amount, which scores partial credit
     * against the habit's target. Upserts the day's row, so logging twice
     * corrects the amount instead of creating a second row.
     */
    async logAmount(
      habitId: number,
      logDate: string,
      amount: number,
    ): Promise<void> {
      const existing = await this.getLog(habitId, logDate);
      const habitUid = await readRowUid(driver, "habits", habitId);
      const uid = existing?.uid ?? newUid();
      if (existing) {
        await driver.batch([
          {
            sql: "UPDATE habit_logs SET done = 1, skipped = 0, amount = ? WHERE id = ?",
            params: [amount, existing.id],
          },
          ...outboxStatements([
            {
              table: "habit_logs",
              uid,
              kind: "update",
              fields: { done: 1, skipped: 0, amount },
            },
          ]),
        ]);
        return;
      }
      await driver.batch([
        {
          sql: "INSERT INTO habit_logs (habit_id, log_date, done, skipped, amount, uid) VALUES (?, ?, 1, 0, ?, ?)",
          params: [habitId, logDate, amount, uid],
        },
        ...outboxStatements([
          {
            table: "habit_logs",
            uid,
            kind: "create",
            fields: {
              habit_uid: habitUid ?? null,
              log_date: logDate,
              done: 1,
              skipped: 0,
              amount,
            },
          },
        ]),
      ]);
    },

    /**
     * Skip (or un-skip) a scheduled day — sick, travelling. The row keeps
     * `done = 0`, so a skip is never read as a check-in, and the score and
     * the streak treat it as answered rather than missed. Tapping a skipped
     * day again clears the row, exactly like a check-in.
     */
    async skipDay(habitId: number, logDate: string): Promise<boolean> {
      const existing = await this.getLog(habitId, logDate);
      if (existing) {
        await driver.batch([
          { sql: "DELETE FROM habit_logs WHERE id = ?", params: [existing.id] },
          ...deleteStatements(
            existing.uid ? [{ table: "habit_logs", uid: existing.uid }] : [],
          ),
        ]);
        return false;
      }
      const uid = newUid();
      const habitUid = await readRowUid(driver, "habits", habitId);
      await driver.batch([
        {
          sql: "INSERT INTO habit_logs (habit_id, log_date, done, skipped, amount, uid) VALUES (?, ?, 0, 1, 0, ?)",
          params: [habitId, logDate, uid],
        },
        ...outboxStatements([
          {
            table: "habit_logs",
            uid,
            kind: "create",
            fields: {
              habit_uid: habitUid ?? null,
              log_date: logDate,
              done: 0,
              skipped: 1,
              amount: 0,
            },
          },
        ]),
      ]);
      return true;
    },

    /**
     * Done check-ins in `[from, to)` with their habit's name — the calendar's
     * marks. A skip is not a check-in (`skipped = 1`), and an older row that
     * predates the skip column reads as a check-in, exactly as the progress
     * read treats it.
     *
     * The month is one query with a join, not one query per habit or per day.
     */
    async checkInsInRange(
      from: string,
      to: string,
    ): Promise<{ date: string; habitName: string }[]> {
      const rows = await driver.query<{ log_date: string; name: string }>(
        `SELECT l.log_date, h.name
           FROM habit_logs l
           JOIN habits h ON h.id = l.habit_id
          WHERE l.log_date >= ? AND l.log_date < ?
            AND COALESCE(l.done, 1) = 1 AND COALESCE(l.skipped, 0) = 0
          ORDER BY l.log_date, h.name, h.id`,
        [from, to],
      );
      return rows.map((row) => ({ date: row.log_date, habitName: row.name }));
    },

    /**
     * Progress for a bounded list of habits in two queries — the ONLY progress
     * entry point (D12): the per-habit variant this replaced cost two queries
     * per habit (forty IPC round-trips for the share ticker's twenty habits,
     * every 30 seconds) and was deleted rather than left for a caller to
     * reintroduce — `fan-out-guard.test.ts` pins that no page calls it. The log
     * read is one statement scoped to the selected ids — a streak needs the
     * habit's whole history, so the dates themselves are not capped.
     *
     * Each result also carries `dates`, `skips` and `logs`: the habit's full
     * history, so callers like HabitsPage's calendar grid get it for free
     * instead of paying one more query per habit — and the schedule, the
     * strength score and today's due-ness are computed from those rows.
     */
    async habitProgressList(
      today = todayLocal(),
      limit?: number,
    ): Promise<
      {
        habit: HabitRow;
        current: number;
        best: number;
        week: { date: string; done: boolean; skipped: boolean }[];
        dates: string[];
        skips: string[];
        logs: HabitDayLog[];
        score: number;
        due: boolean;
      }[]
    > {
      const rows = await driver.query<HabitRow>(
        `SELECT * FROM habits ORDER BY id${limit !== undefined ? " LIMIT ?" : ""}`,
        limit !== undefined ? [limit] : [],
      );
      if (rows.length === 0) return [];
      const ids = rows.map((h) => h.id);
      const placeholders = ids.map(() => "?").join(", ");
      const logRows = await driver.query<{
        habit_id: number;
        log_date: string;
        done?: number | null;
        skipped?: number | null;
        amount?: number | null;
      }>(
        `SELECT habit_id, log_date, done, skipped, amount FROM habit_logs WHERE habit_id IN (${placeholders}) ORDER BY log_date`,
        ids,
      );
      const byHabit = new Map<number, HabitDayLog[]>();
      for (const log of logRows) {
        // The SQL no longer filters `done = 1` — a skip is a row too — so
        // `done = 0` is what marks one. An absent column (a test fixture
        // written before v17) reads as a check-in, which is what that row
        // was.
        const entry: HabitDayLog = {
          date: log.log_date,
          done: log.done !== 0,
          skipped: log.skipped === 1,
          amount: typeof log.amount === "number" ? log.amount : 0,
        };
        const list = byHabit.get(log.habit_id);
        if (list) list.push(entry);
        else byHabit.set(log.habit_id, [entry]);
      }
      return rows.map((habit) => {
        const logs = byHabit.get(habit.id) ?? [];
        const dates = logs.filter((l) => l.done).map((l) => l.date);
        const skips = logs.filter((l) => l.skipped).map((l) => l.date);
        return {
          habit,
          current: currentStreak(dates, today, skips),
          best: bestStreak(dates, skips),
          week: weekProgress(dates, today, skips),
          dates,
          skips,
          logs,
          score: strengthScore(habit, logs, today),
          due: dueOn(parseSchedule(habit), today, logs),
        };
      });
    },
  };
}
