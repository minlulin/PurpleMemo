// The Today plan: the day's asks, derived from rows the Dashboard already read.
//
// Nothing here is stored and nothing here writes. The page turns this into a
// checklist and reuses its own one-tap actions, so the list and the cards
// below it are two views of one load and cannot disagree.
//
// The output carries only what a page cannot already see: the three filtered
// lists and two derived facts. Water, money, On This Day and the inbox count
// stay on the page's own state — this module only needs them to decide whether
// the day is empty.
//
// The window rules are the tested part: an overdue task belongs to today (it
// is late NOW), a task due tomorrow does not, and a reminder belongs to today
// by its local date, never by "due before now" — that is the notification
// query, and it still carries yesterday's missed rows.

/** One task that asks for today: due today, or already late. */
export interface TodayTask {
  id: number;
  /** Stable cross-device identity, carried to the widget for later taps. */
  uid?: string;
  title: string;
  /** Its due date, `yyyy-mm-dd`; never empty on an included row. */
  dueDate: string;
  /** `dueDate < today`, so the row reads as late rather than as today's. */
  overdue: boolean;
}

/** One reminder whose local day is today and that has not fired. */
export interface TodayReminder {
  id: number;
  title: string;
  /** Local `yyyy-mm-ddTHH:mm`, the value the row stores. */
  remindAt: string;
}

/** One habit still owed a check-in today (Batch 1's due rule, not a new one). */
export interface TodayHabit {
  id: number;
  /** Stable cross-device identity, carried to the widget for later taps. */
  uid?: string;
  name: string;
  /** Its measurable target when it has one; 0 for a plain check-in. */
  targetAmount: number;
}

export interface TodayPlanInput {
  /** Open tasks (`tasksRepo.openTasks()`). */
  tasks: readonly {
    id: number;
    uid?: string | null;
    title: string;
    due_date: string | null;
  }[];
  /** Reminders due now (`tasksRepo.dueReminders()`), fired or not. */
  reminders: readonly {
    id: number;
    title: string;
    remind_at: string;
    fired?: number | null;
  }[];
  /** Every habit with its progress (`habitProgressList`), `due` included. */
  habits: readonly {
    id: number;
    uid?: string | null;
    name: string;
    targetAmount: number;
    due: boolean;
  }[];
  /** Read only to answer "is anything at all here today": never returned. */
  waterTotalMl: number;
  waterGoalMl: number | null;
  incomeCents: number;
  expenseCents: number;
  onThisDayCount: number;
  inboxWaiting: number;
}

export interface TodayPlan {
  tasks: TodayTask[];
  reminders: TodayReminder[];
  habits: TodayHabit[];
  /** Things asking for a tap: the three lists plus captures awaiting triage. */
  waiting: number;
  /** Nothing asks for the user today: the page shows one calm line instead. */
  empty: boolean;
}

/**
 * Assemble the day's plan.
 *
 * `today` is passed in rather than read here so the page's load and the render
 * it produces describe the same day (the Dashboard's own C2 rule).
 */
export function buildTodayPlan(
  input: TodayPlanInput,
  today: string,
): TodayPlan {
  const tasks: TodayTask[] = input.tasks
    .filter((task) => task.due_date !== null && task.due_date !== "")
    .filter((task) => String(task.due_date) <= today)
    .map((task) => {
      const dueDate = String(task.due_date);
      return {
        id: task.id,
        ...(typeof task.uid === "string" && task.uid.length > 0
          ? { uid: task.uid }
          : {}),
        title: task.title,
        dueDate,
        overdue: dueDate < today,
      };
    });
  // Soonest first, and an id tie-break so two loads cannot swap the order.
  tasks.sort((a, b) =>
    a.dueDate !== b.dueDate ? (a.dueDate < b.dueDate ? -1 : 1) : a.id - b.id,
  );

  const reminders: TodayReminder[] = input.reminders
    .filter((reminder) => (reminder.fired ?? 0) === 0)
    .filter((reminder) => reminder.remind_at.slice(0, 10) === today)
    .map((reminder) => ({
      id: reminder.id,
      title: reminder.title,
      remindAt: reminder.remind_at,
    }))
    .sort((a, b) =>
      a.remindAt !== b.remindAt
        ? a.remindAt < b.remindAt
          ? -1
          : 1
        : a.id - b.id,
    );

  const habits: TodayHabit[] = input.habits
    .filter((habit) => habit.due)
    .map((habit) => ({
      id: habit.id,
      ...(typeof habit.uid === "string" && habit.uid.length > 0
        ? { uid: habit.uid }
        : {}),
      name: habit.name,
      targetAmount: habit.targetAmount,
    }));

  return {
    tasks,
    reminders,
    habits,
    waiting:
      tasks.length + reminders.length + habits.length + input.inboxWaiting,
    empty:
      tasks.length === 0 &&
      reminders.length === 0 &&
      habits.length === 0 &&
      input.inboxWaiting === 0 &&
      input.waterTotalMl <= 0 &&
      input.incomeCents === 0 &&
      input.expenseCents === 0 &&
      input.onThisDayCount === 0,
  };
}
