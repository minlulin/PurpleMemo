// The Today plan: one list of what the day is actually asking for.
//
// Everything here is DERIVED from rows the Dashboard already reads — no new
// table, no new write path. The page turns this into a checklist and reuses
// its existing one-tap actions, so the summary and the cards below it are
// always two views of one load and cannot disagree.
//
// The window rules are the point of the module, so they live here with tests:
// an overdue task belongs to today (it is late NOW), a task due tomorrow does
// not, and a reminder belongs to today by its local date, never by "due before
// now" — that query is what the notification loop asks, and it still carries
// yesterday's missed rows.

/** One task that asks for today: due today, or already late. */
export interface TodayTask {
  id: number;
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
  name: string;
  /** Its measurable target when it has one; 0 for a plain check-in. */
  targetAmount: number;
}

export interface TodayPlanInput {
  /** Open tasks (`tasksRepo.openTasks()`). */
  tasks: readonly {
    id: number;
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
    name: string;
    targetAmount: number;
    due: boolean;
  }[];
  /** Today's water rows already summed by the caller. */
  waterTotalMl: number;
  /** The daily goal, or null when none is set. */
  waterGoalMl: number | null;
  incomeCents: number;
  expenseCents: number;
  onThisDayCount: number;
  /** Captures still waiting for triage (`inboxRepo.listOpen()` length). */
  inboxWaiting: number;
}

export interface TodayPlan {
  /** The day the plan is for, `yyyy-mm-dd`. */
  date: string;
  tasks: TodayTask[];
  overdueCount: number;
  dueTodayCount: number;
  reminders: TodayReminder[];
  habits: TodayHabit[];
  water: {
    totalMl: number;
    goalMl: number | null;
    /** True only when a goal exists AND it is reached — never for "no goal". */
    met: boolean;
    /** 0–100, or null when no goal is set (a percentage of nothing is a lie). */
    percent: number | null;
  };
  money: { incomeCents: number; expenseCents: number; netCents: number };
  onThisDayCount: number;
  inboxWaiting: number;
  /** Nothing asks for the user today: the page shows one calm line instead. */
  empty: boolean;
}

/** How many separate things are asking for action (not the informational chips). */
export function todayWaitingCount(plan: TodayPlan): number {
  return (
    plan.tasks.length +
    plan.reminders.length +
    plan.habits.length +
    plan.inboxWaiting
  );
}

/**
 * Assemble the day's plan.
 *
 * `today` is passed in rather than read here so the page's load and the
 * render it produces describe the same day (the Dashboard's own C2 rule).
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
      name: habit.name,
      targetAmount: habit.targetAmount,
    }));

  const goalMl = input.waterGoalMl;
  const hasGoal = goalMl !== null && goalMl > 0;
  const totalMl = Math.max(0, input.waterTotalMl);
  const met = hasGoal && totalMl >= goalMl;
  const percent = hasGoal
    ? Math.min(100, Math.floor((totalMl / goalMl) * 100))
    : null;

  const overdueCount = tasks.filter((task) => task.overdue).length;

  return {
    date: today,
    tasks,
    overdueCount,
    dueTodayCount: tasks.length - overdueCount,
    reminders,
    habits,
    water: { totalMl, goalMl, met, percent },
    money: {
      incomeCents: input.incomeCents,
      expenseCents: input.expenseCents,
      netCents: input.incomeCents - input.expenseCents,
    },
    onThisDayCount: input.onThisDayCount,
    inboxWaiting: input.inboxWaiting,
    empty:
      tasks.length === 0 &&
      reminders.length === 0 &&
      habits.length === 0 &&
      input.inboxWaiting === 0 &&
      totalMl === 0 &&
      input.incomeCents === 0 &&
      input.expenseCents === 0 &&
      input.onThisDayCount === 0,
  };
}
