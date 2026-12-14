// Every Budget view renders its own pane; no view is a "not built yet" promise.
//
// The page used to end its chain with a placeholder paragraph — "The {view}
// view is part of the in-progress P3b build-out" — and catalogue key
// `budget.viewTodo`. All six views were built long before 0.7.0, so the branch
// became unreachable, but the sentence still shipped in both catalogues and in
// the built app. 0.9.0 deleted it (docs/PurpleMemo_0.9.0_Plan.md, item 4).
//
// Two ways it could come back: a seventh `VIEWS` entry with no branch of its
// own (the chain falls through to nothing and the page is blank), or the
// placeholder sentence returning to a catalogue. Both are textual, so this
// reads the sources — the pages have no render harness.

import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";

function read(path: string): string {
  return readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
}

const PAGE = read("pages/BudgetPage.tsx");
const CATALOGUES = ["lib/i18n/budget.ts", "lib/i18n/budget.my.ts"] as const;

/** The view keys the tab strip offers, read from the page's own table. */
function viewKeys(source: string): string[] {
  const block = source.slice(
    source.indexOf("const VIEWS"),
    source.indexOf("];", source.indexOf("const VIEWS")),
  );
  return [...block.matchAll(/key: "([a-z]+)", labelKey: "budget\.view\./g)].map(
    (match) => match[1] ?? "",
  );
}

test("every view key has a rendering branch of its own", () => {
  const keys = viewKeys(PAGE);
  assert.equal(
    keys.length,
    6,
    `the view table reads ${keys.length} keys, expected 6`,
  );
  for (const key of keys) {
    assert.match(
      PAGE,
      new RegExp(`view === "${key}"\\s*\\?`),
      `the tab strip offers "${key}" but the page has no branch for it`,
    );
  }
});

test("the unreached tail renders nothing rather than a placeholder", () => {
  // `null`, not a paragraph: a view nobody built must leave the page empty,
  // which is visible and fixable, instead of announcing an unfinished build.
  assert.match(
    PAGE,
    /view === "manage" \? \(\s*<ManageView \/>\s*\) : null\}/,
    "the view chain must end in `null`, not a fallback paragraph",
  );
  assert.doesNotMatch(
    PAGE,
    /viewTodo|budget-todo/,
    "the placeholder is back in the page",
  );
});

test("no catalogue carries the unfinished-build sentence", () => {
  for (const file of CATALOGUES) {
    const source = read(file);
    assert.doesNotMatch(
      source,
      /budget\.viewTodo/,
      `${file} still defines budget.viewTodo — the key has no reader`,
    );
    assert.doesNotMatch(
      source,
      /P3b|in-progress build/,
      `${file} names an internal build phase in shipped text`,
    );
  }
});
