import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  EMPTY_PAGE_HISTORY,
  ENTITY_PAGE,
  focusedRowFor,
  pageHistoryBack,
  pageHistoryForward,
  recordPageVisit,
} from "./navigation.ts";

test("ENTITY_PAGE: every linkable kind maps to the page that shows it", () => {
  // The whole map, in one place: a new linkable kind must pick a page here
  // or it does not compile.
  assert.deepEqual(ENTITY_PAGE, {
    note: "notes",
    task: "tasks",
    contact: "contacts",
  });
});

test("focusedRowFor: a focus of the page's own kind selects its id", () => {
  assert.equal(focusedRowFor({ type: "note", id: 7 }, "note"), 7);
  assert.equal(focusedRowFor({ type: "task", id: 3 }, "task"), 3);
  assert.equal(focusedRowFor({ type: "contact", id: 1 }, "contact"), 1);
});

test("focusedRowFor: the wrong kind or no focus selects nothing", () => {
  // The two id-taking pages are distinguished only by this type check —
  // a task focus must never select note 7.
  assert.equal(
    focusedRowFor({ type: "task", id: 7 }, "note"),
    null,
    "a task target can never select note 7",
  );
  assert.equal(focusedRowFor(null, "note"), null);
});

test("focusedRowFor: an id that cannot name a real row selects nothing (J8)", () => {
  for (const id of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 2]) {
    assert.equal(
      focusedRowFor({ type: "note", id }, "note"),
      null,
      `id ${id} cannot name a row and must not be handed to a page`,
    );
  }
});

test("page history: visits stack behind, and a fresh move clears forward", () => {
  let history = EMPTY_PAGE_HISTORY;
  history = recordPageVisit(history, "dashboard", "notes");
  history = recordPageVisit(history, "notes", "tasks");
  assert.deepEqual(history, { back: ["dashboard", "notes"], forward: [] });

  const back = pageHistoryBack(history, "tasks");
  assert.ok(back);
  assert.equal(back.page, "notes");
  assert.deepEqual(back.history, { back: ["dashboard"], forward: ["tasks"] });

  // A fresh move from here forgets the page that was ahead.
  const moved = recordPageVisit(back.history, "notes", "budget");
  assert.deepEqual(moved, { back: ["dashboard", "notes"], forward: [] });
  assert.equal(pageHistoryForward(moved, "budget"), null);
});

test("page history: forward retraces the steps back took", () => {
  let history = EMPTY_PAGE_HISTORY;
  history = recordPageVisit(history, "dashboard", "notes");
  history = recordPageVisit(history, "notes", "tasks");
  const back1 = pageHistoryBack(history, "tasks");
  assert.ok(back1);
  const back2 = pageHistoryBack(back1.history, back1.page);
  assert.ok(back2);
  assert.equal(back2.page, "dashboard");
  assert.equal(pageHistoryBack(back2.history, back2.page), null);

  const forward1 = pageHistoryForward(back2.history, back2.page);
  assert.ok(forward1);
  assert.equal(forward1.page, "notes");
  const forward2 = pageHistoryForward(forward1.history, forward1.page);
  assert.ok(forward2);
  assert.equal(forward2.page, "tasks");
  assert.equal(pageHistoryForward(forward2.history, forward2.page), null);
});

test("page history: staying on the same page records no visit", () => {
  const history = recordPageVisit(EMPTY_PAGE_HISTORY, "notes", "notes");
  assert.equal(history, EMPTY_PAGE_HISTORY);
  assert.equal(pageHistoryBack(history, "notes"), null);
  assert.equal(pageHistoryForward(history, "notes"), null);
});

test("page history: helpers never mutate the history they are given", () => {
  const history = recordPageVisit(EMPTY_PAGE_HISTORY, "dashboard", "notes");
  pageHistoryBack(history, "notes");
  recordPageVisit(history, "notes", "tasks");
  assert.deepEqual(history, { back: ["dashboard"], forward: [] });
  assert.deepEqual(EMPTY_PAGE_HISTORY, { back: [], forward: [] });
});
