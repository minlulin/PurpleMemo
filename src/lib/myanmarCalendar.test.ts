// The calendar overlay: a known holiday resolves, an ordinary day does not,
// and every listed day is a real date in the year it claims.
//
// The dates are verified against the official 2026 lists (the source note is
// in `myanmarCalendar.ts`); these tests pin the lookup, not the gazette —
// a wrong date there is a research error, not a test failure.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MYANMAR_CALENDAR_YEAR,
  MYANMAR_HOLIDAYS_2026,
  myanmarDaysOn,
} from "./myanmarCalendar.ts";

test("a known holiday date resolves to its name and mark", () => {
  assert.deepEqual(myanmarDaysOn("2026-01-04"), [
    { date: "2026-01-04", kind: "holiday", nameKey: "myanmar.independenceDay" },
  ]);
  // The full moon of Kason is a full-moon mark, not a holiday one.
  assert.deepEqual(myanmarDaysOn("2026-04-30"), [
    { date: "2026-04-30", kind: "fullMoon", nameKey: "myanmar.kasonFullMoon" },
  ]);
  // A day can carry both marks: Peasants' Day fell on the full moon of
  // Tabaung in 2026, and losing either would tell half the truth.
  assert.deepEqual(
    myanmarDaysOn("2026-03-02").map((day) => day.kind),
    ["holiday", "fullMoon"],
  );
  assert.equal(myanmarDaysOn("2026-04-13")[0]?.nameKey, "myanmar.thingyan");
});

test("an ordinary date has no mark at all", () => {
  // A day nothing is observed on must not get a mark from a nearby one:
  // 4 June is between Kason and Waso, and 2027 is not in this list.
  assert.deepEqual(myanmarDaysOn("2026-06-04"), []);
  assert.deepEqual(myanmarDaysOn("2026-03-03"), []);
  assert.deepEqual(myanmarDaysOn("2027-01-04"), []);
});

test("every listed day is a real date in the year the list claims", () => {
  for (const day of MYANMAR_HOLIDAYS_2026) {
    assert.match(day.date, /^\d{4}-\d{2}-\d{2}$/, `${day.date} is not a date`);
    // Round-trip: a day that does not exist ("2026-02-30") would move.
    const parsed = new Date(`${day.date}T00:00:00Z`);
    assert.equal(
      parsed.toISOString().slice(0, 10),
      day.date,
      `${day.date} is not a calendar day`,
    );
    assert.equal(
      day.date.slice(0, 4),
      String(MYANMAR_CALENDAR_YEAR),
      `${day.date} is outside ${MYANMAR_CALENDAR_YEAR}`,
    );
    assert.match(day.nameKey, /^myanmar\./, `${day.nameKey} is not named`);
  }
  // Thingyan spans nine days in the official list; a shorter span would
  // leave the holiday's middle days unmarked.
  assert.equal(
    MYANMAR_HOLIDAYS_2026.filter((day) => day.nameKey === "myanmar.thingyan")
      .length,
    9,
  );
});
