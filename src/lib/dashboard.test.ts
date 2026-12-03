// Dashboard helpers: today-at-a-glance pure computations. Pages load
// rows through the repos and hand them here — no driver, no SQL.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { DayEntry } from "./budget.ts";
import {
  dayMoneyTotals,
  expiringWarranties,
  onThisDay,
  TODAY_HORIZON_DAYS,
  upcomingRecurring,
} from "./dashboard.ts";

const entry = (kind: "income" | "expense", cents: number): DayEntry => ({
  kind,
  id: cents,
  amount_cents: cents,
  category_id: 1,
  wallet_id: 1,
  entry_date: "2026-10-11",
  note: "",
  created_at: "2026-10-11",
});

describe("dayMoneyTotals", () => {
  test("sums income and expense separately; empty day is zero", () => {
    assert.deepEqual(dayMoneyTotals([]), { incomeCents: 0, expenseCents: 0 });
    assert.deepEqual(
      dayMoneyTotals([
        entry("income", 5000_00),
        entry("expense", 1200_00),
        entry("income", 300_00),
      ]),
      { incomeCents: 5300_00, expenseCents: 1200_00 },
    );
  });
});

describe("expiringWarranties", () => {
  test("open jobs whose warranty ends within the window, soonest first", () => {
    const jobs = [
      {
        id: 1,
        title: "Far",
        job_date: "2026-10-01",
        warranty_days: 60 as number | null,
      },
      {
        id: 2,
        title: "Soon",
        job_date: "2026-10-01",
        warranty_days: 12 as number | null,
      },
      {
        id: 3,
        title: "None",
        job_date: "2026-10-01",
        warranty_days: null,
      },
      {
        id: 4,
        title: "Lapsed",
        job_date: "2026-09-01",
        warranty_days: 10 as number | null,
      },
    ];
    const out = expiringWarranties(jobs, "2026-10-11", 14);
    assert.deepEqual(
      out.map((j) => j.title),
      ["Soon"],
    );
    assert.equal(out[0]?.endDate, "2026-10-13");
  });
});

describe("onThisDay", () => {
  const journal = (id: number, date: string, content: string) => ({
    id,
    entry_date: date,
    content,
  });
  const note = (id: number, date: string, title: string, content: string) => ({
    id,
    title,
    content,
    created_at: date,
  });

  test("matches the same month-day in earlier years only, newest first", () => {
    const out = onThisDay(
      [
        journal(1, "2026-12-03", "Today's own entry is not a memory."),
        journal(2, "2024-12-03", "Two years ago."),
        journal(3, "2025-12-03", "One year ago."),
        journal(4, "2025-12-04", "Tomorrow's day is a different day."),
      ],
      [
        note(10, "2023-12-03", "Three years ago", "A note from then."),
        note(11, "2025-12-02", "", "The day before is not today."),
      ],
      "2026-12-03",
    );
    assert.deepEqual(
      out.map((item) => `${item.year} ${item.kind}`),
      ["2025 journal", "2024 journal", "2023 note"],
      "newest year first; today, tomorrow and the day before are not this day",
    );
    assert.deepEqual(
      out.map((item) => item.date),
      ["2025-12-03", "2024-12-03", "2023-12-03"],
    );

    // A note and an entry on the same earlier day: the day's own record
    // (the journal entry) first, then its notes.
    const sameDay = onThisDay(
      [journal(5, "2024-12-03", "The day itself.")],
      [note(6, "2024-12-03", "A note", "Same day.")],
      "2026-12-03",
    );
    assert.deepEqual(
      sameDay.map((item) => item.kind),
      ["journal", "note"],
    );
  });

  test("February 29th matches a leap day only", () => {
    const rows = [journal(1, "2024-02-29", "A leap day entry.")];
    assert.deepEqual(
      onThisDay(rows, [], "2028-02-29").map((item) => item.year),
      ["2024"],
      "the leap day matches another leap year",
    );
    // A non-leap year has no 29th of February to match, so the 28th and the
    // 1st of March are different days — never a clamped "closest" date.
    assert.deepEqual(onThisDay(rows, [], "2027-02-28"), []);
    assert.deepEqual(onThisDay(rows, [], "2027-03-01"), []);
    // Today itself is not an earlier year.
    assert.deepEqual(onThisDay(rows, [], "2024-02-29"), []);
  });

  test("keeps a short body whole and cuts a long one at a word", () => {
    const out = onThisDay(
      [journal(1, "2025-12-03", "Two chapters read.")],
      [note(2, "2025-12-03", "Trip", "The long weekend.")],
      "2026-12-03",
      20,
    );
    assert.deepEqual(
      out.map((item) => [item.title, item.excerpt]),
      [
        ["", "Two chapters read."],
        ["Trip", "The long weekend."],
      ],
    );

    // The cap counts one slot for the ellipsis, and the cut lands on a word
    // end — an entry is never shown mid-word.
    const cut = onThisDay(
      [journal(3, "2025-12-03", "Reading finished two chapters.")],
      [],
      "2026-12-03",
      20,
    );
    assert.equal(cut[0]?.excerpt, "Reading finished…");
  });
});

describe("upcomingRecurring", () => {
  test("keeps overdue and in-horizon rules, soonest first", () => {
    // The approved horizon is 14 days (decision 1); overdue is inside it on
    // purpose — a bill due last week is the most urgent row on Today.
    assert.equal(TODAY_HORIZON_DAYS, 14);
    const rules = [
      { id: 1, title: "Internet", next_due_date: "2026-10-20" },
      { id: 2, title: "Rent", next_due_date: "2026-10-01" },
      { id: 3, title: "Far off", next_due_date: "2026-11-15" },
      { id: 4, title: "Horizon edge", next_due_date: "2026-10-25" },
    ];
    const out = upcomingRecurring(rules, "2026-10-11");
    assert.deepEqual(
      out.map((r) => r.title),
      ["Rent", "Internet", "Horizon edge"],
      "overdue first, then soonest due; beyond the horizon is out",
    );
  });

  test("does not mutate its input", () => {
    const rules = [
      { id: 1, next_due_date: "2026-10-20" },
      { id: 2, next_due_date: "2026-10-01" },
    ];
    const before = rules.map((r) => r.id);
    upcomingRecurring(rules, "2026-10-11");
    assert.deepEqual(
      rules.map((r) => r.id),
      before,
      "the repo's row order must survive the helper",
    );
  });
});
