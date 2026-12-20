// Tasks & reminders repository. Tasks carry due dates and repeats;
// reminders fire local notifications (the notification wiring itself is a P3d
// UI concern — this layer stores and queries them).

import type { BatchStatement, DataDriver } from "../data/driver.ts";
import {
  addDays,
  addDaysToDateTime,
  addMonths,
  addMonthsToDateTime,
  isValidISODate,
  todayLocal,
} from "./dates.ts";
import {
  deleteStatements,
  outboxStatements,
  readRowId,
  readRowUid,
} from "./sync/store.ts";
import { createTrashRepo } from "./trash.ts";
import type { ReminderRow, TaskRow } from "./types.ts";
import { newUid } from "./uid.ts";

/**
 * Hard cap on catch-up steps in {@link nextReminderAt}'s walk (an unparseable
 * stamp would otherwise never advance far enough to end it).
 */
export const REPEAT_ROLL_MAX_STEPS = 1000;

/**
 * Next due date after marking a repeating task done.
 *
 * `none` repeats never roll (the task simply stays done). Every other repeat
 * advances ONE period from whichever is later: the stored due date when it is
 * still in the future, or today.
 *
 * One step is all this needs, because that starting point is never behind
 * `today` — so the result is always strictly in the future, which is the whole
 * contract: completing an overdue task re-arms it instead of leaving it
 * immediately overdue again. An earlier version walked period-by-period from
 * the stored date with a cap and a progress guard, but `next` could never be
 * older than `today`, so the first step always returned and the loop was dead
 * code describing a walk that never happened (B14).
 *
 * The consequence to know: an OVERDUE task re-anchors to the completion day
 * rather than to its old schedule. A daily task three days late lands on
 * tomorrow — where a walk would land too — but a monthly task due on the 1st
 * and completed on the 19th is next due on the 19th of the following month,
 * not the 1st. Shifted anchors are the trade for "one step, always future";
 * `nextReminderAt` below is the counterpart that *does* walk, because a
 * reminder that lands one period short of now fires again on the next poll.
 */
export function nextDueDate(
  dueDate: string | null,
  repeat: TaskRow["repeat"],
  today: string,
): string | null {
  if (repeat === "none") return null;
  const step = (d: string): string => {
    if (repeat === "daily") return addDays(d, 1);
    if (repeat === "weekly") return addDays(d, 7);
    return addMonths(d, 1);
  };
  // Roll from whichever is later: the due date or today (a task with no
  // due date, an unreadable one, or one far in the past starts from today).
  const from =
    dueDate !== null && isValidISODate(dueDate) && dueDate > today
      ? dueDate
      : today;
  // Both branches advance a VALID date (an unreadable due date never reaches
  // here — `isValidISODate` rejected it), so this is strictly after `today`.
  return step(from);
}

/**
 * One period of a repeating reminder, through the datetime helpers in
 * `lib/dates.ts` (single source of truth for the month-end clamp).
 */
function stepReminderTime(
  remindAt: string,
  repeat: Exclude<ReminderRow["repeat"], "none">,
): string {
  if (repeat === "daily") return addDaysToDateTime(remindAt, 1);
  if (repeat === "weekly") return addDaysToDateTime(remindAt, 7);
  return addMonthsToDateTime(remindAt, 1);
}

/**
 * Next fire time for a repeating reminder — the datetime sibling of
 * [`nextDueDate`], and the reason the notification loop lives in the app shell
 * rather than in TasksPage. A reminder left overdue for many periods must
 * re-arm to its next *future* occurrence, not one period at a time: rolling a
 * single step would leave it still overdue, and it would fire again on every
 * poll until it had caught up.
 *
 * The walk is hard-capped by `REPEAT_ROLL_MAX_STEPS`, and a step that does
 * not advance the time ends it instead of looping forever (an unparseable
 * value comes back unchanged from the date helpers, so that guard is what
 * terminates it) — unlike `nextDueDate`, which needs only its single step.
 */
export function nextReminderAt(
  remindAt: string,
  repeat: Exclude<ReminderRow["repeat"], "none">,
  now: string,
): string {
  let next = stepReminderTime(remindAt, repeat);
  for (let i = 0; i < REPEAT_ROLL_MAX_STEPS && next <= now; i++) {
    const advanced = stepReminderTime(next, repeat);
    if (advanced <= next) break; // no progress — never loop forever
    next = advanced;
  }
  return next;
}

export interface TaskInput {
  title: string;
  dueDate?: string | null;
  repeat?: TaskRow["repeat"];
  note?: string;
}

export interface ReminderInput {
  title: string;
  remindAt: string;
  repeat?: ReminderRow["repeat"];
  note?: string;
}

/** What one due reminder becomes when the ticker settles it. */
export interface ReminderOutcome {
  id: number;
  /** `null` marks the reminder fired; a datetime re-arms it. */
  nextRemindAt: string | null;
}

/**
 * The one task-list SELECT, mirroring `noteListQuery` in notes.ts:
 * `listTasks` and `openTasks` had written the same
 * open-task query twice, so an ORDER BY tuned for one silently missed the
 * other.
 *
 * `due_date NULLS LAST` keeps undated tasks at the bottom in the same order
 * `due_date IS NULL, due_date` did — but an expression is not something
 * `idx_tasks_due` can deliver, so the old spelling made SQLite build a temp
 * B-tree over every task on each list read (F7). `NULLS LAST` is index order.
 */
export function taskListQuery(includeDone: boolean): string {
  return includeDone
    ? "SELECT * FROM tasks ORDER BY due_date NULLS LAST, id"
    : "SELECT * FROM tasks WHERE done = 0 ORDER BY due_date NULLS LAST, id";
}

/**
 * Statements that settle a tick's due reminders, in the order given.
 *
 * Pure so the two shapes stay visible and testable: `fired = 1` for a
 * one-shot reminder, `remind_at` + `fired = 0` for a repeating one (same rules
 * as `markReminderFired` / `rescheduleReminder`).
 */
export function reminderSettleStatements(
  outcomes: ReminderOutcome[],
): BatchStatement[] {
  return outcomes.map((outcome) =>
    outcome.nextRemindAt === null
      ? {
          sql: "UPDATE reminders SET fired = 1 WHERE id = ?",
          params: [outcome.id],
        }
      : {
          sql: "UPDATE reminders SET remind_at = ?, fired = 0 WHERE id = ?",
          params: [outcome.nextRemindAt, outcome.id],
        },
  );
}

export function createTasksRepo(
  driver: DataDriver,
  trash = createTrashRepo(driver),
) {
  return {
    // -- Tasks -----------------------------------------------------------------
    async listTasks(includeDone = false): Promise<TaskRow[]> {
      return driver.query<TaskRow>(taskListQuery(includeDone));
    },

    async getTask(id: number): Promise<TaskRow | undefined> {
      const rows = await driver.query<TaskRow>(
        "SELECT * FROM tasks WHERE id = ?",
        [id],
      );
      return rows[0];
    },

    async createTask(input: TaskInput): Promise<number> {
      const created = todayLocal();
      const uid = newUid();
      const dueDate = input.dueDate ?? null;
      const repeat = input.repeat ?? "none";
      const note = input.note ?? "";
      // §6.1: the row and its op are one batch, so the id comes back by uid.
      await driver.batch([
        {
          sql: `INSERT INTO tasks (title, due_date, done, repeat, note, created_at, uid)
             VALUES (?, ?, 0, ?, ?, ?, ?)`,
          params: [input.title, dueDate, repeat, note, created, uid],
        },
        ...outboxStatements([
          {
            table: "tasks",
            uid,
            kind: "create",
            fields: {
              title: input.title,
              due_date: dueDate,
              done: 0,
              repeat,
              note,
              created_at: created,
            },
          },
        ]),
      ]);
      return readRowId(driver, "tasks", uid);
    },

    /**
     * Partial update: only the provided fields are written (`undefined`
     * leaves the column unchanged; explicit `null` clears a nullable one).
     */
    async updateTask(id: number, fields: Partial<TaskInput>): Promise<void> {
      const sets: string[] = [];
      const params: unknown[] = [];
      const changed: Record<string, unknown> = {};
      if (fields.title !== undefined) {
        sets.push("title = ?");
        params.push(fields.title);
        changed.title = fields.title;
      }
      if (fields.dueDate !== undefined) {
        sets.push("due_date = ?");
        params.push(fields.dueDate);
        changed.due_date = fields.dueDate;
      }
      if (fields.repeat !== undefined) {
        sets.push("repeat = ?");
        params.push(fields.repeat);
        changed.repeat = fields.repeat;
      }
      if (fields.note !== undefined) {
        sets.push("note = ?");
        params.push(fields.note);
        changed.note = fields.note;
      }
      if (sets.length === 0) return;
      params.push(id);
      const uid = await readRowUid(driver, "tasks", id);
      await driver.batch([
        { sql: `UPDATE tasks SET ${sets.join(", ")} WHERE id = ?`, params },
        ...outboxStatements(
          uid
            ? [
                {
                  table: "tasks" as const,
                  uid,
                  kind: "update",
                  fields: changed,
                },
              ]
            : [],
        ),
      ]);
    },

    async toggleTask(id: number, done: boolean): Promise<void> {
      const value = done ? 1 : 0;
      const uid = await readRowUid(driver, "tasks", id);
      await driver.batch([
        { sql: "UPDATE tasks SET done = ? WHERE id = ?", params: [value, id] },
        ...outboxStatements(
          uid
            ? [
                {
                  table: "tasks" as const,
                  uid,
                  kind: "toggle",
                  fields: { done: value },
                },
              ]
            : [],
        ),
      ]);
    },

    /**
     * Complete a task with  repeat semantics: a repeating task is re-armed
     * to its next future due date and stays open; a one-off is marked done.
     *
     * This used to be inline in the TasksPage click handler, which made "Today
     * completes tasks the same way" a convention rather than a fact. Today
     * completes tasks too, so the rule lives here and both
     * surfaces call the same function — proven identical by construction, not
     * by two copies staying in step.
     *
     * A row that vanished under the click is a no-op: the list the user was
     * looking at was already stale, and failing loudly would only surface that
     * as a scary error on an action that changed nothing.
     */
    async completeTask(id: number, today = todayLocal()): Promise<boolean> {
      const task = await this.getTask(id);
      if (task === undefined) return false;
      const rolled = nextDueDate(task.due_date, task.repeat, today);
      if (rolled !== null) await this.updateTask(id, { dueDate: rolled });
      else await this.toggleTask(id, true);
      return true;
    },

    /**
     * Complete a task named by its stable UID, for a widget tap.
     *
     * The row is resolved at execution time. A missing row (deleted), an
     * already-done task, or a row that changed so it is no longer due today is
     * a harmless no-op; a repeated delivery of an already-rolled repeating task
     * is also a no-op because its due date is now in the future. This is the
     * repeat-aware path shared with the phone Tasks screen, never a blind
     * `toggleTask(id, true)`.
     *
     * Answers whether anything was actually completed, so a widget tap on a
     * deleted or moved task stays silent instead of showing a "done" notice
     * for a write that never happened.
     */
    async completeTaskByUid(
      uid: string,
      today = todayLocal(),
    ): Promise<boolean> {
      const rows = await driver.query<TaskRow>(
        "SELECT * FROM tasks WHERE uid = ?",
        [uid],
      );
      const task = rows[0];
      if (task === undefined) return false;
      if (task.done === 1) return false;
      if (task.due_date === null || task.due_date === "") return false;
      if (task.due_date > today) return false;
      return this.completeTask(task.id, today);
    },

    /** Move the task and its relationships into Trash. */
    async deleteTask(id: number): Promise<void> {
      const uid = await readRowUid(driver, "tasks", id);
      await trash.trashEntity(
        "task",
        id,
        uid ? deleteStatements([{ table: "tasks", uid }]) : [],
      );
    },

    /**
     * Open tasks due on/before today — the dashboard's due list.
     *
     * `limit` caps the read in SQL for a caller that publishes a bounded list
     * (the LAN share ticker, I3); the dashboard's own list leaves it unset and
     * still sees every due task. The order is already the display order, so a
     * capped read keeps the same first rows the uncapped one would.
     */
    async dueTasks(today = todayLocal(), limit?: number): Promise<TaskRow[]> {
      return driver.query<TaskRow>(
        `SELECT * FROM tasks WHERE done = 0 AND due_date IS NOT NULL AND due_date <= ? ORDER BY due_date, id${
          limit !== undefined ? " LIMIT ?" : ""
        }`,
        limit !== undefined ? [today, limit] : [today],
      );
    },

    /**
     * Every open task — the dashboard's list (plan §A.3). The list query's
     * `due_date NULLS LAST` yields the display order for free: overdue first,
     * then soon, then ok, then no-date last — in index order, not sorted.
     */
    /**
     * How many finished tasks carry a due date in `[from, to)` — the weekly
     * review's count.
     *
     * `tasks` stores no completion stamp, so this is the honest window the
     * columns allow: a task done and due in the week. A finished task with no
     * due date is NOT counted — inventing it from `done = 1` alone would
     * count every task ever finished, every week.
     */
    async doneInRange(from: string, to: string): Promise<number> {
      const rows = await driver.query<{ count: number }>(
        "SELECT COUNT(*) AS count FROM tasks WHERE done = 1 AND due_date IS NOT NULL AND due_date >= ? AND due_date < ?",
        [from, to],
      );
      return rows[0]?.count ?? 0;
    },

    async openTasks(): Promise<TaskRow[]> {
      return driver.query<TaskRow>(taskListQuery(false));
    },

    // -- Reminders ---------------------------------------------------------------
    async listReminders(includeFired = false): Promise<ReminderRow[]> {
      return includeFired
        ? driver.query<ReminderRow>(
            "SELECT * FROM reminders ORDER BY remind_at",
          )
        : driver.query<ReminderRow>(
            "SELECT * FROM reminders WHERE fired = 0 ORDER BY remind_at",
          );
    },

    async createReminder(input: ReminderInput): Promise<number> {
      const created = todayLocal();
      const uid = newUid();
      const repeat = input.repeat ?? "none";
      const note = input.note ?? "";
      await driver.batch([
        {
          // §13.1 Option A: the creating device is recorded on the definition,
          // because it is the only device that will arm and notify it. The id
          // is read from `sync_state` inside the transaction, like every other
          // stamp this write carries. Nullable, and nothing reads it yet.
          sql: `INSERT INTO reminders (title, remind_at, repeat, note, fired, created_at, uid, created_by_device_id)
             VALUES (?, ?, ?, ?, 0, ?, ?, (SELECT device_id FROM sync_state WHERE id = 1))`,
          params: [input.title, input.remindAt, repeat, note, created, uid],
        },
        ...outboxStatements([
          {
            table: "reminders",
            uid,
            kind: "create",
            fields: {
              title: input.title,
              remind_at: input.remindAt,
              repeat,
              note,
              fired: 0,
              created_at: created,
            },
          },
        ]),
      ]);
      return readRowId(driver, "reminders", uid);
    },

    async markReminderFired(id: number): Promise<void> {
      const uid = await readRowUid(driver, "reminders", id);
      await driver.batch([
        { sql: "UPDATE reminders SET fired = 1 WHERE id = ?", params: [id] },
        ...outboxStatements(
          uid
            ? [
                {
                  table: "reminders" as const,
                  uid,
                  kind: "update",
                  fields: { fired: 1 },
                },
              ]
            : [],
        ),
      ]);
    },

    /** Re-arm a repeating reminder without a delete/insert gap. */
    async rescheduleReminder(id: number, remindAt: string): Promise<void> {
      const uid = await readRowUid(driver, "reminders", id);
      await driver.batch([
        {
          sql: "UPDATE reminders SET remind_at = ?, fired = 0 WHERE id = ?",
          params: [remindAt, id],
        },
        ...outboxStatements(
          uid
            ? [
                {
                  table: "reminders" as const,
                  uid,
                  kind: "update",
                  fields: { remind_at: remindAt, fired: 0 },
                },
              ]
            : [],
        ),
      ]);
    },

    /**
     * Edit a reminder's words, time or repeat.
     *
     * The phone's reminder editor calls this; changing the time re-arms the
     * reminder (`fired = 0`) so it notifies again. The outbox op mirrors
     * `updateTask`: only the fields that changed travel.
     */
    async updateReminder(
      id: number,
      fields: Partial<ReminderInput>,
    ): Promise<void> {
      const sets: string[] = [];
      const params: unknown[] = [];
      const changed: Record<string, unknown> = {};
      if (fields.title !== undefined) {
        sets.push("title = ?");
        params.push(fields.title);
        changed.title = fields.title;
      }
      if (fields.repeat !== undefined) {
        sets.push("repeat = ?");
        params.push(fields.repeat);
        changed.repeat = fields.repeat;
      }
      if (fields.note !== undefined) {
        sets.push("note = ?");
        params.push(fields.note);
        changed.note = fields.note;
      }
      if (fields.remindAt !== undefined) {
        sets.push("remind_at = ?", "fired = 0");
        params.push(fields.remindAt);
        changed.remind_at = fields.remindAt;
        changed.fired = 0;
      }
      if (sets.length === 0) return;
      params.push(id);
      const uid = await readRowUid(driver, "reminders", id);
      await driver.batch([
        { sql: `UPDATE reminders SET ${sets.join(", ")} WHERE id = ?`, params },
        ...outboxStatements(
          uid
            ? [
                {
                  table: "reminders" as const,
                  uid,
                  kind: "update",
                  fields: changed,
                },
              ]
            : [],
        ),
      ]);
    },

    /**
     * Settle a whole reminder tick in ONE batch.
     *
     * The ticker used to await one `UPDATE` per due reminder — after a wake
     * from sleep that is a burst of round trips for rows that are all decided
     * at once. `markReminderFired` and
     * `rescheduleReminder` remain for the single-row paths (snooze, manual
     * re-arm) and share the same statement shapes.
     */
    async settleReminders(outcomes: ReminderOutcome[]): Promise<void> {
      const statements = reminderSettleStatements(outcomes);
      if (statements.length === 0) return;
      // A settle is a definition write (§13.1 Option A, decision of Session 2):
      // the peer's copy must converge on the new `remind_at`/`fired`, and the
      // settling device is the one that armed the reminder, so no competing
      // writer exists for these transitions. The uids are read once for the
      // whole tick rather than one query per row.
      const rows = await driver.query<{ id: number; uid: string | null }>(
        `SELECT id, uid FROM reminders WHERE id IN (${outcomes.map(() => "?").join(", ")})`,
        outcomes.map((outcome) => outcome.id),
      );
      const uidById = new Map(rows.map((row) => [row.id, row.uid]));
      const settled = outcomes.flatMap((outcome) => {
        const uid = uidById.get(outcome.id);
        if (!uid) return [];
        return [
          {
            table: "reminders" as const,
            uid,
            kind: "update" as const,
            // Exactly the settle's own changes: the fired flag, and the time
            // when it re-arms.
            fields:
              outcome.nextRemindAt === null
                ? { fired: 1 }
                : { remind_at: outcome.nextRemindAt, fired: 0 },
          },
        ];
      });
      await driver.batch([...statements, ...outboxStatements(settled)]);
    },

    async deleteReminder(id: number): Promise<void> {
      const uid = await readRowUid(driver, "reminders", id);
      await driver.batch([
        { sql: "DELETE FROM reminders WHERE id = ?", params: [id] },
        ...deleteStatements(uid ? [{ table: "reminders", uid }] : []),
      ]);
    },

    /**
     * Reminders due now — the notification poll.
     *
     * The poll must see every one of them (a missed reminder is the bug it
     * exists to prevent), so `limit` is only for the share ticker, which
     * publishes a bounded list and otherwise transferred every overdue
     * reminder every 30 seconds (I3).
     */
    async dueReminders(now: string, limit?: number): Promise<ReminderRow[]> {
      return driver.query<ReminderRow>(
        `SELECT * FROM reminders WHERE fired = 0 AND remind_at <= ? ORDER BY remind_at${
          limit !== undefined ? " LIMIT ?" : ""
        }`,
        limit !== undefined ? [now, limit] : [now],
      );
    },

    /**
     * Fired one-shot reminders nobody has resolved yet.
     *
     * `fired` means "handed to the OS", not "seen". A repeating reminder never
     * lands here — the poll re-arms it instead — so every row is a one-shot
     * whose notification may have gone unnoticed. Today and the reminders list
     * keep showing these until the user acknowledges (deletes) or snoozes
     * them, rather than the poll silently dropping them from every list.
     */
    async firedReminders(): Promise<ReminderRow[]> {
      return driver.query<ReminderRow>(
        "SELECT * FROM reminders WHERE fired = 1 ORDER BY remind_at",
      );
    },
  };
}
