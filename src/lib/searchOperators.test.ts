// Search operators: the grammar is pure, so it is tested without SQLite.
//
// The contract here is mostly about refusal: an operator the parser does not
// understand must leave the line exactly as typed, because a search box that
// errors — or silently drops a word — on `col:milk` is worse than one that
// treats it as text.

import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  earlierBound,
  hasSearchOperators,
  laterBound,
  operatorDateWindow,
  parseSearchDate,
  parseSearchInput,
} from "./searchOperators.ts";

const TODAY = "2026-12-04";

test("each operator is parsed out of the line", () => {
  const parsed = parseSearchInput(
    "milk tag:home before:2026-12-31 after:2026-11-01 has:photo is:overdue type:task",
    TODAY,
  );
  assert.equal(parsed.text, "milk");
  assert.deepEqual(parsed.operators, {
    tags: ["home"],
    before: "2026-12-31",
    after: "2026-11-01",
    hasPhoto: true,
    overdue: true,
    types: ["task"],
  });
});

test("operators compose with plain words and each other", () => {
  const parsed = parseSearchInput("milk tag:home tag:farm type:note", TODAY);
  assert.equal(parsed.text, "milk");
  assert.deepEqual(parsed.operators.tags, ["home", "farm"]);
  assert.deepEqual(parsed.operators.types, ["note"]);
});

test("an operator-only line has no text and still counts as a search", () => {
  for (const input of [
    "is:overdue",
    "has:photo",
    "tag:home",
    "type:note",
    "before:2026-01-01",
  ]) {
    const parsed = parseSearchInput(input, TODAY);
    assert.equal(parsed.text, "", `${input} leaves no text`);
    assert.equal(
      hasSearchOperators(parsed.operators),
      true,
      `${input} is a real search`,
    );
  }
  assert.equal(
    hasSearchOperators(parseSearchInput("milk", TODAY).operators),
    false,
  );
});

test("an unknown word: stays plain text, exactly as typed", () => {
  for (const input of [
    "col:milk",
    "has:colour",
    "is:someday",
    "type:garden",
    "before:tomorrowish",
    "after:",
    "tag:",
    "https://example.com",
  ]) {
    const parsed = parseSearchInput(input, TODAY);
    assert.equal(parsed.text, input, `${input} is text`);
    assert.equal(
      hasSearchOperators(parsed.operators),
      false,
      `${input} must not become an operator`,
    );
  }
});

test("operator names are case-insensitive, values keep their spelling", () => {
  const parsed = parseSearchInput(
    "Tag:Home TYPE:Task Has:Photo Is:Overdue",
    TODAY,
  );
  assert.deepEqual(parsed.operators.tags, ["Home"]);
  assert.deepEqual(parsed.operators.types, ["task"]);
  assert.equal(parsed.operators.hasPhoto, true);
  assert.equal(parsed.operators.overdue, true);
});

test("date values reuse the quick-add words, including Burmese", () => {
  assert.equal(parseSearchDate("2026-12-31", TODAY), "2026-12-31");
  assert.equal(parseSearchDate("tomorrow", TODAY), "2026-12-05");
  assert.equal(parseSearchDate("မနက်ဖြန်", TODAY), "2026-12-05");
  assert.equal(parseSearchDate("ဒီနေ့", TODAY), "2026-12-04");
  assert.equal(parseSearchDate("day after tomorrow", TODAY), "2026-12-06");
  assert.equal(parseSearchDate("25 Dec 2026", TODAY), "2026-12-25");
  // Myanmar numerals are read by the same parser.
  assert.equal(parseSearchDate("၂၀၂၆-၁၂-၃၁", TODAY), "2026-12-31");
  // A value that is not entirely a date is not a date.
  assert.equal(parseSearchDate("tomorrow meeting", TODAY), null);
  assert.equal(parseSearchDate("soon", TODAY), null);
  assert.equal(parseSearchDate("", TODAY), null);
});

test("a multi-word date is consumed whole, and leaves the next word alone", () => {
  const parsed = parseSearchInput("before:25 Dec 2026 milk", TODAY);
  assert.equal(parsed.operators.before, "2026-12-25");
  assert.equal(parsed.text, "milk", "the year is not left behind as text");

  const relative = parseSearchInput("after:day after tomorrow milk", TODAY);
  assert.equal(relative.operators.after, "2026-12-06");
  assert.equal(relative.text, "milk");
});

test("several bounds of one kind keep the tighter one", () => {
  const parsed = parseSearchInput(
    "before:2026-12-31 before:2026-06-30 after:2025-01-01 after:2025-06-01",
    TODAY,
  );
  assert.equal(parsed.operators.before, "2026-06-30");
  assert.equal(parsed.operators.after, "2025-06-01");
});

test("before and after become inclusive local-date bounds", () => {
  const { since, until } = operatorDateWindow(
    parseSearchInput("before:2026-12-31 after:2026-12-01", TODAY).operators,
  );
  assert.equal(since, "2026-12-02", "strictly after 12-01 starts on 12-02");
  assert.equal(until, "2026-12-30", "strictly before 12-31 ends on 12-30");
  assert.deepEqual(
    operatorDateWindow(parseSearchInput("milk", TODAY).operators),
    { since: null, until: null },
  );
});

test("a UI range and an operator range widen only to the tighter bound", () => {
  assert.equal(laterBound(undefined, "2026-01-01"), "2026-01-01");
  assert.equal(laterBound("2026-02-01", null), "2026-02-01");
  assert.equal(laterBound("2026-02-01", "2026-01-01"), "2026-02-01");
  assert.equal(laterBound("2026-01-01", "2026-02-01"), "2026-02-01");
  assert.equal(earlierBound(undefined, "2026-12-31"), "2026-12-31");
  assert.equal(earlierBound("2026-11-30", null), "2026-11-30");
  assert.equal(earlierBound("2026-11-30", "2026-12-31"), "2026-11-30");
  assert.equal(earlierBound("2026-12-31", "2026-11-30"), "2026-11-30");
});

test("type aliases reach every contract entity, singular or plural", () => {
  const expected: Record<string, string> = {
    note: "note",
    notes: "note",
    task: "task",
    tasks: "task",
    contact: "contact",
    contacts: "contact",
    journal: "journal",
    memory: "memory",
    memories: "memory",
    job: "job",
    jobs: "job",
    payable: "payable",
    payables: "payable",
    loan: "loan",
    loans: "loan",
    shopping: "shopping_item",
    shopping_item: "shopping_item",
  };
  for (const [alias, type] of Object.entries(expected)) {
    const parsed = parseSearchInput(`type:${alias}`, TODAY);
    assert.deepEqual(parsed.operators.types, [type], alias);
  }
});

test("two different type: values are kept, not silently collapsed", () => {
  const parsed = parseSearchInput("type:note type:task", TODAY);
  assert.deepEqual(parsed.operators.types, ["note", "task"]);
});

test("odd input never throws", () => {
  for (const input of ["", ":", "tag", "before", "before:", "is:", "\u0000"]) {
    assert.doesNotThrow(() => parseSearchInput(input, TODAY));
    assert.doesNotThrow(() => parseSearchDate(input, TODAY));
  }
  assert.equal(
    parseSearchDate("2026-02-31", TODAY),
    null,
    "an impossible day is not a date",
  );
});
