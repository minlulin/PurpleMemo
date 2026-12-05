// The Today plan is a set of window rules, so the tests are about the edges:
// an overdue row is today's work, tomorrow's is not, a reminder belongs to its
// local day, and a day with nothing in it says so instead of showing zeros.

import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  buildTodayPlan,
  type TodayPlanInput,
  todayWaitingCount,
} from "./today.ts";

const TODAY = "2026-12-05";

function input(overrides: Partial<TodayPlanInput> = {}): TodayPlanInput {
  return {
    tasks: [],
    reminders: [],
    habits: [],
    waterTotalMl: 0,
    waterGoalMl: null,
    incomeCents: 0,
    expenseCents: 0,
    onThisDayCount: 0,
    inboxWaiting: 0,
    ...overrides,
  };
}

test("an overdue task is today's work; tomorrow's is not", () => {
  const plan = buildTodayPlan(
    input({
      tasks: [
        { id: 3, title: "Pay rent", due_date: "2026-12-04" },
        { id: 1, title: "Call bank", due_date: TODAY },
        { id: 2, title: "Post letter", due_date: "2026-12-06" },
        { id: 4, title: "Someday", due_date: null },
      ],
    }),
    TODAY,
  );
  assert.deepEqual(
    plan.tasks.map((task) => task.title),
    ["Pay rent", "Call bank"],
  );
  assert.equal(plan.overdueCount, 1);
  assert.equal(plan.dueTodayCount, 1);
  assert.equal(plan.tasks[0]?.overdue, true);
  assert.equal(plan.tasks[1]?.overdue, false);
});

test("the same date on either side of the window is excluded", () => {
  const plan = buildTodayPlan(
    input({
      tasks: [{ id: 1, title: "Tomorrow", due_date: "2026-12-06" }],
    }),
    TODAY,
  );
  assert.deepEqual(plan.tasks, []);
  assert.equal(plan.empty, true);
});

test("a reminder is today's by its local date, and a fired one is not", () => {
  const plan = buildTodayPlan(
    input({
      reminders: [
        { id: 1, title: "Today 09:00", remind_at: "2026-12-05T09:00" },
        { id: 2, title: "Today 18:00", remind_at: "2026-12-05T18:00" },
        { id: 3, title: "Yesterday", remind_at: "2026-12-04T09:00" },
        {
          id: 4,
          title: "Already fired",
          remind_at: "2026-12-05T07:00",
          fired: 1,
        },
      ],
    }),
    TODAY,
  );
  assert.deepEqual(
    plan.reminders.map((reminder) => reminder.title),
    ["Today 09:00", "Today 18:00"],
  );
});

test("only habits that are due are asked for", () => {
  const plan = buildTodayPlan(
    input({
      habits: [
        { id: 1, name: "Read", targetAmount: 0, due: true },
        { id: 2, name: "Walk", targetAmount: 5000, due: false },
        { id: 3, name: "Water plants", targetAmount: 0, due: true },
      ],
    }),
    TODAY,
  );
  assert.deepEqual(
    plan.habits.map((habit) => habit.name),
    ["Read", "Water plants"],
  );
  assert.equal(plan.habits[1]?.targetAmount, 0);
});

test("water reports a goal it reached, and never claims one it lacks", () => {
  const met = buildTodayPlan(
    input({ waterTotalMl: 2000, waterGoalMl: 1800 }),
    TODAY,
  );
  assert.equal(met.water.met, true);
  assert.equal(met.water.percent, 100);

  const partway = buildTodayPlan(
    input({ waterTotalMl: 450, waterGoalMl: 1800 }),
    TODAY,
  );
  assert.equal(partway.water.met, false);
  assert.equal(partway.water.percent, 25);

  const noGoal = buildTodayPlan(input({ waterTotalMl: 450 }), TODAY);
  assert.equal(noGoal.water.met, false);
  assert.equal(noGoal.water.percent, null);

  // A zero goal is no goal: dividing by it would read as "met" at 0 ml.
  const zeroGoal = buildTodayPlan(
    input({ waterTotalMl: 0, waterGoalMl: 0 }),
    TODAY,
  );
  assert.equal(zeroGoal.water.met, false);
  assert.equal(zeroGoal.water.percent, null);
});

test("money is the day's in and out, with its net", () => {
  const plan = buildTodayPlan(
    input({ incomeCents: 50_000, expenseCents: 12_000 }),
    TODAY,
  );
  assert.deepEqual(plan.money, {
    incomeCents: 50_000,
    expenseCents: 12_000,
    netCents: 38_000,
  });
});

test("an empty day is empty, once every chip is zero", () => {
  assert.equal(buildTodayPlan(input(), TODAY).empty, true);
  assert.equal(todayWaitingCount(buildTodayPlan(input(), TODAY)), 0);
  // An entry written earlier on today's month-day is still something to read.
  assert.equal(
    buildTodayPlan(input({ onThisDayCount: 1 }), TODAY).empty,
    false,
  );
  assert.equal(buildTodayPlan(input({ inboxWaiting: 2 }), TODAY).empty, false);
});

test("the waiting count is work, not information: water and money do not add", () => {
  const plan = buildTodayPlan(
    input({
      tasks: [{ id: 1, title: "Task", due_date: TODAY }],
      reminders: [{ id: 2, title: "Reminder", remind_at: "2026-12-05T09:00" }],
      habits: [{ id: 3, name: "Habit", targetAmount: 0, due: true }],
      inboxWaiting: 4,
      waterTotalMl: 250,
      incomeCents: 1000,
      onThisDayCount: 2,
    }),
    TODAY,
  );
  assert.equal(todayWaitingCount(plan), 7);
  assert.equal(plan.empty, false);
});
