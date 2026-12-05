// The quick-add grammar: one line in, the title plus any day, time, repeat or
// amount it unambiguously said out. Every case pins a rule from the contract,
// including the ones where the answer must be "nothing was parsed".

import { strict as assert } from "node:assert";
import { test } from "node:test";

import {
  parseQuickAdd,
  quickAddReminderAt,
  restoreParsedPart,
} from "./quickAdd.ts";

/** Thursday 3 December 2026, 10:00 local — the fixed "now" for the rules. */
const NOW = new Date(2026, 11, 3, 10, 0);

test("English relative days leave the rest as the title", () => {
  const parsed = parseQuickAdd("Call mum tomorrow", NOW);
  assert.equal(parsed.title, "Call mum");
  assert.equal(parsed.due, "2026-12-04");
  assert.deepEqual(
    parsed.parts.map((part) => part.kind),
    ["due"],
  );
});

test("Burmese relative days parse in the same grammar", () => {
  assert.deepEqual(parseQuickAdd("ဒီနေ့ ဆေးသောက်ရန်", NOW).due, "2026-12-03");
  assert.equal(parseQuickAdd("မနက်ဖြန် ဆေးသောက်ရန်", NOW).due, "2026-12-04");
  assert.equal(parseQuickAdd("သဘက်ခါ ဆေးသောက်ရန်", NOW).due, "2026-12-05");
  assert.equal(parseQuickAdd("ဒီနေ့ ဆေးသောက်ရန်", NOW).title, "ဆေးသောက်ရန်");
});

test("'in N days' and နောက် N ရက် count days, both numeral systems", () => {
  assert.equal(parseQuickAdd("Pay bill in 3 days", NOW).due, "2026-12-06");
  assert.equal(parseQuickAdd("ငွေပေးရန် နောက် ၃ ရက်", NOW).due, "2026-12-06");
  assert.equal(parseQuickAdd("ငွေပေးရန် နောက် 3 ရက်", NOW).due, "2026-12-06");
});

test("a relative count rolls over a month boundary", () => {
  const newYear = new Date(2026, 11, 30, 10, 0);
  const parsed = parseQuickAdd("ငွေပေးရန် နောက် ၃ ရက်", newYear);
  assert.equal(parsed.due, "2027-01-02");
  assert.equal(parsed.title, "ငွေပေးရန်");
});

test("a weekday word only fires with date intent", () => {
  // A bare weekday inside a title names a title, not a day.
  const bare = parseQuickAdd("Monday meeting notes", NOW);
  assert.equal(bare.due, null);
  assert.equal(bare.title, "Monday meeting notes");
  // With intent it is a date.
  assert.equal(parseQuickAdd("Dentist on Monday", NOW).due, "2026-12-07");
  assert.equal(parseQuickAdd("Dentist next Monday", NOW).due, "2026-12-07");
  assert.equal(parseQuickAdd("ဆရာဝန်နှင့်တွေ့ရန် လာမည့် တနင်္လာ", NOW).due, "2026-12-07");
});

test("'every Monday' repeats weekly and names the next Monday", () => {
  const parsed = parseQuickAdd("Gym every Monday", NOW);
  assert.equal(parsed.repeat, "weekly");
  assert.equal(parsed.due, "2026-12-07");
  assert.equal(parsed.title, "Gym");
  assert.equal(parseQuickAdd("အားကစား တနင်္လာတိုင်း", NOW).repeat, "weekly");
});

test("repeat words parse in both languages", () => {
  assert.equal(parseQuickAdd("Read daily", NOW).repeat, "daily");
  assert.equal(parseQuickAdd("Read every day", NOW).repeat, "daily");
  assert.equal(parseQuickAdd("Read weekly", NOW).repeat, "weekly");
  assert.equal(parseQuickAdd("Read monthly", NOW).repeat, "monthly");
  assert.equal(parseQuickAdd("ဖတ်ရန် နေ့တိုင်း", NOW).repeat, "daily");
  assert.equal(parseQuickAdd("ဖတ်ရန် အပတ်တိုင်း", NOW).repeat, "weekly");
  assert.equal(parseQuickAdd("ဖတ်ရန် လတိုင်း", NOW).repeat, "monthly");
  assert.equal(parseQuickAdd("ဖတ်ရန် နေ့တိုင်း", NOW).title, "ဖတ်ရန်");
});

test("a Burmese repeat word inside a longer word is not a repeat", () => {
  // Burmese has no spaces between words, so this line contains `နေ့တိုင်း`
  // in the middle of a longer word; cutting it out would leave a broken title.
  const line = "ဒီနေ့တိုင်းလုပ်မယ်";
  const parsed = parseQuickAdd(line, NOW);
  assert.equal(parsed.repeat, null);
  assert.equal(parsed.title, line, "an unparsed line survives verbatim");
  assert.deepEqual(parsed.parts, []);
});

test("times parse from am/pm, colons and နာရီ", () => {
  const evening = parseQuickAdd("Dinner 7pm", NOW);
  assert.equal(evening.time, "19:00");
  assert.equal(evening.title, "Dinner");
  assert.equal(evening.due, null, "a future time needs no day");

  assert.equal(parseQuickAdd("Dinner 7:30", NOW).time, "07:30");
  assert.equal(parseQuickAdd("Dinner 19:30", NOW).time, "19:30");
  assert.equal(parseQuickAdd("ညစာ ညနေ ၅ နာရီ", NOW).time, "17:00");
  assert.equal(parseQuickAdd("အစည်းအေး နံနက် ၉ နာရီ", NOW).time, "09:00");
  assert.equal(parseQuickAdd("အစည်းအေး ၉ နာရီ ၃၀ မိနစ်", NOW).time, "09:30");
});

test("12am and 12pm land on the right side of noon", () => {
  assert.equal(parseQuickAdd("Call 12am", NOW).time, "00:00");
  assert.equal(parseQuickAdd("Call 12pm", NOW).time, "12:00");
});

test("a time already passed today moves an undated task to tomorrow", () => {
  // NOW is 10:00, so 09:00 has gone.
  const parsed = parseQuickAdd("Meeting ၉ နာရီ", NOW);
  assert.equal(parsed.time, "09:00");
  assert.equal(parsed.due, "2026-12-04");
  // A future time stays undated — the task does not need a day it never named.
  assert.equal(parseQuickAdd("Meeting 21:00", NOW).due, null);
});

test("an explicit day is never moved by a time that has passed", () => {
  const parsed = parseQuickAdd("Meeting today 9am", NOW);
  assert.equal(parsed.due, "2026-12-03");
  assert.equal(parsed.time, "09:00");
});

test("an amount needs a currency word", () => {
  assert.equal(parseQuickAdd("Lunch 5,000 ကျပ်", NOW).amount, 5000);
  assert.equal(parseQuickAdd("Lunch ၅၀၀၀ ကျပ်", NOW).amount, 5000);
  assert.equal(parseQuickAdd("Lunch 5000 kyat", NOW).amount, 5000);
  assert.equal(parseQuickAdd("Lunch 5000 MMK", NOW).amount, 5000);
  assert.equal(parseQuickAdd("Lunch 5,000 ကျပ်", NOW).title, "Lunch");
});

test("a bare number, a name with a number and a phone run are never money", () => {
  assert.equal(parseQuickAdd("Buy 2 apples", NOW).amount, null);
  assert.equal(parseQuickAdd("Call 09123456789", NOW).amount, null);
  assert.equal(parseQuickAdd("Room 204", NOW).amount, null);
  // And the line survives verbatim.
  assert.equal(
    parseQuickAdd("Call 09123456789", NOW).title,
    "Call 09123456789",
  );
});

test("explicit ISO dates in both numeral systems", () => {
  assert.equal(parseQuickAdd("Party 2026-12-25", NOW).due, "2026-12-25");
  assert.equal(parseQuickAdd("Party ၂၀၂၆-၁၂-၂၅", NOW).due, "2026-12-25");
  assert.equal(parseQuickAdd("Party 2026-12-25", NOW).title, "Party");
});

test("Feb 29 exists only in a leap year", () => {
  assert.equal(parseQuickAdd("Party 2028-02-29", NOW).due, "2028-02-29");
  const common = parseQuickAdd("Party 2026-02-29", NOW);
  assert.equal(common.due, null, "not rolled into March 1");
  assert.equal(common.title, "Party 2026-02-29");
});

test("day-first dates parse when unambiguous, and ambiguous ones stay", () => {
  assert.equal(parseQuickAdd("Renew 25/12/2026", NOW).due, "2026-12-25");
  // 03/04/2026 could be 3 April or 4 March; neither is guessed.
  assert.equal(parseQuickAdd("Renew 03/04/2026", NOW).due, null);
});

test("month names parse, with the year optional", () => {
  assert.equal(parseQuickAdd("Renew 25 Dec 2026", NOW).due, "2026-12-25");
  assert.equal(parseQuickAdd("Renew Dec 25 2026", NOW).due, "2026-12-25");
  // No year, and that day has passed: next year is the only useful reading.
  assert.equal(parseQuickAdd("Renew Dec 1", NOW).due, "2027-12-01");
  assert.equal(parseQuickAdd("Renew ဒီဇင်ဘာ ၂၅", NOW).due, "2026-12-25");
});

test("every field parses out of one mixed line", () => {
  const parsed = parseQuickAdd("ဈေးဝယ် 5000 ကျပ် မနက်ဖြန် ၉ နာရီ", NOW);
  assert.equal(parsed.title, "ဈေးဝယ်");
  assert.equal(parsed.due, "2026-12-04");
  assert.equal(parsed.time, "09:00");
  assert.equal(parsed.amount, 5000);
  assert.deepEqual(parsed.parts.map((part) => part.kind).sort(), [
    "amount",
    "due",
    "time",
  ]);
});

test("a line that is only a parsed span parses nothing", () => {
  for (const line of ["tomorrow", "9am", "5000 kyat"]) {
    const parsed = parseQuickAdd(line, NOW);
    assert.equal(parsed.title, line);
    assert.equal(parsed.due, null);
    assert.equal(parsed.time, null);
    assert.equal(parsed.amount, null);
    assert.equal(parsed.repeat, null);
    assert.deepEqual(parsed.parts, []);
  }
});

test("an unparseable line survives verbatim", () => {
  for (const line of [
    "Monday meeting notes",
    "Buy 2 apples",
    "Version 2 release notes",
    "ဒီနေ့တွေ့မယ်",
  ]) {
    assert.equal(parseQuickAdd(line, NOW).title, line);
  }
  // Whitespace is kept exactly when nothing was taken out.
  assert.equal(parseQuickAdd("Buy    milk", NOW).title, "Buy    milk");
});

test("a parsed time maps to a reminder datetime; a date alone maps to none", () => {
  const withTime = parseQuickAdd("Dentist tomorrow 3pm", NOW);
  assert.equal(quickAddReminderAt(withTime, "2026-12-03"), "2026-12-04T15:00");
  // A time with no day is today's — the parser already moved a passed time on.
  assert.equal(
    quickAddReminderAt(parseQuickAdd("Dentist 9pm", NOW), "2026-12-03"),
    "2026-12-03T21:00",
  );
  assert.equal(
    quickAddReminderAt(parseQuickAdd("Dentist tomorrow", NOW), "2026-12-03"),
    null,
  );
  assert.equal(
    quickAddReminderAt(parseQuickAdd("Dentist", NOW), "2026-12-03"),
    null,
  );
});

test("removing a chip puts its text back in the title verbatim", () => {
  assert.equal(restoreParsedPart("Call mum", "tomorrow"), "Call mum tomorrow");
  assert.equal(restoreParsedPart("", "9am"), "9am");
  assert.equal(restoreParsedPart("ဈေးဝယ်", "၉ နာရီ"), "ဈေးဝယ် ၉ နာရီ");
});
