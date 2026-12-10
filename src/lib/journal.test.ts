// Unit tests for the journal helpers (month grid navigation).
// Runs under `node --test` with Node's type-stripping — no JSX, `.ts` imports only.

import { strict as assert } from "node:assert";
import { test } from "node:test";
import { createMockDriver } from "../data/mock-driver.ts";
import {
  type Locale,
  loadLocaleCatalogue,
  type MessageKey,
  type MessageParams,
  translateFor,
} from "./i18n.ts";

await loadLocaleCatalogue("my");

import {
  buildMonthGrid,
  createJournalRepo,
  DAY_LABEL_KEYS,
  monthLabel,
  RECENT_ENTRY_LIMIT,
  recentEntryDates,
  weekRowKey,
} from "./journal.ts";

test("the shared day headings are Sunday-first and complete", () => {
  // Journal and Habits both render this list; a duplicate or a missing day
  // would shift a column on both pages at once, which the grid tests (dates,
  // not headings) cannot see.
  assert.deepEqual(DAY_LABEL_KEYS, [
    "weekday.sun",
    "weekday.mon",
    "weekday.tue",
    "weekday.wed",
    "weekday.thu",
    "weekday.fri",
    "weekday.sat",
  ]);
});

test("recent entries: newest first, deduped, capped, invalid dropped", () => {
  const dates = [
    "2026-12-08",
    "2026-12-01",
    "2026-12-08",
    "not-a-date",
    "2026-11-30",
  ];
  assert.deepEqual(recentEntryDates(dates), [
    "2026-12-08",
    "2026-12-01",
    "2026-11-30",
  ]);
  const many = Array.from(
    { length: RECENT_ENTRY_LIMIT + 5 },
    (_, i) => `2026-12-${String(i + 1).padStart(2, "0")}`,
  );
  assert.equal(recentEntryDates(many).length, RECENT_ENTRY_LIMIT);
  assert.equal(recentEntryDates(many)[0], "2026-12-17");
});

test("October 2026 grid: Sunday-start, 4 leading blanks, 5 full weeks", () => {
  const weeks = buildMonthGrid("2026-10", []);
  assert.equal(weeks.length, 5);
  const first = weeks[0];
  assert.ok(first !== undefined);
  assert.equal(first.length, 7);
  // 2026-10-01 is a Thursday -> cells 0..3 are null (Sun..Wed).
  assert.deepEqual(first.slice(0, 4), [null, null, null, null]);
  assert.deepEqual(first[4], { date: "2026-10-01", hasEntry: false });
  const lastWeek = weeks[4];
  assert.ok(lastWeek !== undefined);
  assert.deepEqual(lastWeek[6], { date: "2026-10-31", hasEntry: false });
});

test("entry dates mark their day; dates outside the month are ignored", () => {
  const weeks = buildMonthGrid("2026-10", ["2026-10-10", "2026-09-30"]);
  const marked = weeks
    .flat()
    .filter((cell) => cell?.hasEntry === true)
    .map((cell) => cell?.date ?? "");
  assert.deepEqual(marked, ["2026-10-10"]);
});

test("February 2026 starts on a Sunday: no blanks, 4 exact weeks", () => {
  const weeks = buildMonthGrid("2026-02", []);
  assert.equal(weeks.length, 4);
  const firstWeek = weeks[0];
  assert.ok(firstWeek !== undefined);
  assert.deepEqual(firstWeek[0], { date: "2026-02-01", hasEntry: false });
});

test("invalid year-month strings yield an empty grid", () => {
  assert.deepEqual(buildMonthGrid("2026-13", []), []);
  assert.deepEqual(buildMonthGrid("bogus", []), []);
  assert.deepEqual(buildMonthGrid("", []), []);
});

test("every emitted week has a dated cell to key on (D12)", () => {
  // The grid rows used to carry a `?? blank-key` fallback, advertising an
  // all-blank week that buildMonthGrid cannot produce: leading blanks are at
  // most 6, trailing padding at most 6, and a month runs 28-31 days.
  for (const yearMonth of ["2026-10", "2026-02", "2026-08", "2027-05"]) {
    const weeks = buildMonthGrid(yearMonth, []);
    assert.ok(weeks.length > 0);
    for (const week of weeks) {
      const firstDated = week.find((cell) => cell !== null);
      assert.ok(firstDated, `${yearMonth} produced a blank-only week`);
      assert.equal(weekRowKey(week), firstDated.date);
    }
  }
  assert.throws(
    () => weekRowKey([null, null]),
    /no dated cell/,
    "a broken grid fails loudly instead of rendering under an invented key",
  );
});

test("monthLabel renders the month in the active language", () => {
  // F6's follow-up: the heading used to come from an English array no matter
  // what the page said around it, so a Burmese Budget showed “October 2026”.
  const inLocale =
    (locale: Locale) => (key: MessageKey, params?: MessageParams) =>
      translateFor(locale, key, params);
  assert.equal(monthLabel("2026-10", inLocale("en")), "October 2026");
  assert.equal(monthLabel("2026-01", inLocale("en")), "January 2026");
  // Burmese puts the year first and names the month in Burmese script. The
  // year digits stay as stored — the rest of the app prints amounts in ASCII
  // digits too, so the heading does not switch numbering mid-sentence.
  assert.equal(monthLabel("2026-10", inLocale("my")), "2026 ခုနှစ် အောက်တိုဘာလ");
  assert.equal(monthLabel("nope", inLocale("en")), "");
});

test("upsertEntry refuses impossible calendar dates before writing", async () => {
  const driver = createMockDriver();
  const journal = createJournalRepo(driver);

  for (const entryDate of [
    "2026-13-45", // month and day out of range
    "2026-02-31", // February never has 31 days
    "2026-04-31", // April has 30
    "2026-02-29", // 2026 is not a leap year
    "2026-2-3", // not the stored zero-padded shape
    "10/20/2026",
  ]) {
    await assert.rejects(
      () => journal.upsertEntry(entryDate, "anything"),
      /Invalid journal entry date/,
      entryDate,
    );
  }
  assert.equal(
    driver.callsTo("execute").length,
    0,
    "a refused date never reaches the database",
  );

  // Real dates, including a leap day and a month end, still write.
  for (const entryDate of ["2024-02-29", "2026-02-28", "2026-04-30"]) {
    await journal.upsertEntry(entryDate, "entry");
  }
  assert.equal(driver.callsTo("execute").length, 3);
});
