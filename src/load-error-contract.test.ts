// Load-vs-write error contract (S6 minors).
//
// `LoadErrorBanner` says "Could not load" and offers Try again, so it may
// only be driven by a primary load failure (`loadFailed`) — never by the
// shared `error` string that write, validation, missing-row and secondary
// reads also set. Those stay a plain alert beside the banner, and both may
// show at once. Empty states and 0 badges likewise key off `loadFailed`,
// so a failed read never states a false empty/zero next to the banner.
//
// `node --test` cannot mount a page, so the contract is pinned by reading
// the page sources — the same trick stale-state-guards.test.ts uses.
// Budget Month/Year, Business Receivable and Calendar are the deliberate
// exceptions: their `error` is set by the load alone, so binding the
// banner to it is already correct there and they are allowlisted by count.

import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";

function readPage(name: string): string {
  return readFileSync(new URL(`./pages/${name}`, import.meta.url), "utf8");
}

/** One component's source, from its declaration to the next component. */
function slice(src: string, start: string, end: string | null): string {
  const a = src.indexOf(start);
  assert.notEqual(a, -1, `${start} not found — renamed or removed?`);
  const b = end === null ? src.length : src.indexOf(end, a);
  assert.notEqual(b, -1, `${end} not found after ${start}`);
  return src.slice(a, b);
}

/** The body of one `const name = … => {…}` load handler, by brace matching. */
function handlerSource(src: string, name: string): string {
  const start = src.search(new RegExp(`const ${name} = `));
  assert.notEqual(start, -1, `${name} not found — renamed or removed?`);
  const open = src.indexOf("=> {", start) + 3;
  let depth = 0;
  for (let i = open; i < src.length; i += 1) {
    if (src[i] === "{") depth += 1;
    else if (src[i] === "}") {
      depth -= 1;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`${name} body is not brace-balanced`);
}

// file, component start, next component (null = EOF), primary load handler
const AFFECTED: [string, string, string | null, string][] = [
  [
    "BudgetPage.tsx",
    "function ManageView()",
    "function EntriesView(",
    "refresh",
  ],
  [
    "BudgetPage.tsx",
    "function EntriesView(",
    "function MonthView()",
    "refreshDay",
  ],
  [
    "BudgetPage.tsx",
    "function LimitsView()",
    "function RecurringView()",
    "refresh",
  ],
  ["BudgetPage.tsx", "function RecurringView()", null, "refresh"],
  ["BusinessPage.tsx", "function ShopsView()", "function JobsView(", "reload"],
  [
    "BusinessPage.tsx",
    "function JobsView(",
    "function ReceivableView()",
    "reload",
  ],
  [
    "BusinessPage.tsx",
    "function HistoryView(",
    "function PayablesView(",
    "load",
  ],
  ["BusinessPage.tsx", "function PayablesView(", null, "reload"],
  ["ContactsPage.tsx", "export default function ContactsPage(", null, "reload"],
  ["GalleryPage.tsx", "export default function GalleryPage()", null, "reload"],
  ["HabitsPage.tsx", "export default function HabitsPage()", null, "reload"],
  ["InboxPage.tsx", "export default function InboxPage(", null, "reload"],
  [
    "JournalPage.tsx",
    "export default function JournalPage(",
    null,
    "loadEntry",
  ],
  ["LoansPage.tsx", "export default function LoansPage(", null, "reload"],
  ["MemoriesPage.tsx", "export default function MemoriesPage(", null, "reload"],
  ["NotesPage.tsx", "export default function NotesPage(", null, "refresh"],
  ["ShoppingPage.tsx", "export default function ShoppingPage(", null, "reload"],
  [
    "TasksPage.tsx",
    "export default function TasksPage(",
    "function RemindersSection(",
    "loadTasks",
  ],
  ["TrashPage.tsx", "export default function TrashPage()", null, "reload"],
];

test("write errors never drive the load banner (19 components)", () => {
  for (const [file, start, end, handler] of AFFECTED) {
    const body = slice(readPage(file), start, end);
    const label = `${file} ${start}`;
    assert.match(
      body,
      /const \[loadFailed, setLoadFailed\] = useState\(false\);/,
      `${label}: declares loadFailed`,
    );
    assert.match(
      body,
      /<LoadErrorBanner[^>]*failed=\{loadFailed\}/s,
      `${label}: banner keys off loadFailed`,
    );
    assert.doesNotMatch(
      body,
      /failed=\{error/,
      `${label}: banner must not key off error`,
    );
    assert.doesNotMatch(
      body,
      /\{error && <LoadErrorBanner/,
      `${label}: no error-gated banner`,
    );
    // The plain write/secondary alert renders beside the banner, independently.
    assert.match(
      body,
      /\{error !== null \? \(\s*<p className="alert alert-error" role="alert">\s*\{error\}/,
      `${label}: plain error alert beside the banner`,
    );
    // Only the primary load sets loadFailed; its catch must not also
    // write the shared error string (that would double-report the load).
    const load = handlerSource(body, handler);
    assert.match(
      load,
      /setLoadFailed\(true\)/,
      `${label}: load catch sets loadFailed`,
    );
    assert.match(
      load,
      /setLoadFailed\(false\)/,
      `${label}: load start/success clears loadFailed`,
    );
    assert.doesNotMatch(
      load,
      /setError\(errText\(/,
      `${label}: load catch stays out of error`,
    );
  }
});

test("load-only error banners stay only where error is load-only", () => {
  // Month/Year (Budget), Receivable (Business), Calendar: `error` there is
  // set by the load alone, so `failed={error !== null}` is correct.
  const allowed: Record<string, number> = {
    "BudgetPage.tsx": 2,
    "BusinessPage.tsx": 1,
    "CalendarPage.tsx": 1,
  };
  for (const file of new Set([
    ...AFFECTED.map(([f]) => f),
    "CalendarPage.tsx",
  ])) {
    const count = readPage(file).match(/failed=\{error/g)?.length ?? 0;
    assert.equal(count, allowed[file] ?? 0, `${file}: failed={error…} count`);
    assert.doesNotMatch(
      readPage(file),
      /\{error && <LoadErrorBanner/,
      `${file}: no error-gated banner`,
    );
  }
});

test("empty states key off loadFailed, not the write error", () => {
  const gates: [string, string, string | null, string][] = [
    [
      "BudgetPage.tsx",
      "function EntriesView(",
      "function MonthView()",
      "{loadFailed || loading ? null : entries.length === 0 ? (",
    ],
    [
      "BudgetPage.tsx",
      "function RecurringView()",
      null,
      "{loadFailed || loading ? null : rules.length === 0 ? (",
    ],
    [
      "HabitsPage.tsx",
      "export default function HabitsPage()",
      null,
      "{loadFailed || loading ? null : habits.length === 0 ? (",
    ],
    [
      "InboxPage.tsx",
      "export default function InboxPage(",
      null,
      "{!loadFailed && items.length === 0 && !loading ? (",
    ],
    [
      "LoansPage.tsx",
      "export default function LoansPage(",
      null,
      "{loadFailed || loading ? null : loans.length === 0 ? (",
    ],
    [
      "ShoppingPage.tsx",
      "export default function ShoppingPage(",
      null,
      "{loadFailed || loading ? null : lists.length === 0 ? (",
    ],
    [
      "TasksPage.tsx",
      "export default function TasksPage(",
      "function RemindersSection(",
      "{loadFailed || loading ? null : open.length === 0 ? (",
    ],
    // Contacts/Gallery: empty, 0 badge and detail prompt suppressed together.
    [
      "ContactsPage.tsx",
      "export default function ContactsPage(",
      null,
      ") : loadFailed ? null : visible.length === 0 ? (",
    ],
    [
      "ContactsPage.tsx",
      "export default function ContactsPage(",
      null,
      ") : loadFailed && !focusMissing ? null : (",
    ],
    [
      "GalleryPage.tsx",
      "export default function GalleryPage()",
      null,
      ") : loadFailed ? null : photos.length === 0 ? (",
    ],
    [
      "TrashPage.tsx",
      "export default function TrashPage()",
      null,
      ") : loadFailed && items.length === 0 ? null : items.length === 0 ? (",
    ],
  ];
  for (const [file, start, end, gate] of gates) {
    assert.ok(
      slice(readPage(file), start, end).includes(gate),
      `${file} ${start}: empty gate ${gate}`,
    );
  }
  // The 0 badges in Contacts/Gallery/Loans hide while the load has failed.
  for (const file of ["ContactsPage.tsx", "GalleryPage.tsx", "LoansPage.tsx"]) {
    assert.match(
      readPage(file),
      /\{loadFailed \? null : \(?\s*<span className="badge">/,
      `${file}: badge gated on loadFailed`,
    );
  }
});

test("phone Budget day read is one state machine, delete error separate", () => {
  const src = readFileSync(
    new URL("./components/mobile/budget.tsx", import.meta.url),
    "utf8",
  );
  // Totals are null until a read lands — never a false 0 / 0 header.
  assert.match(
    src,
    /const \[dayTotals, setDayTotals\] = useState<\{[^}]*\} \| null>\(null\);/s,
  );
  assert.match(src, /const \[dayFailed, setDayFailed\] = useState\(false\);/);
  assert.match(
    src,
    /const \[deleteError, setDeleteError\] = useState<string \| null>\(null\);/,
  );
  assert.doesNotMatch(src, /dayError/, "the conflated dayError is gone");

  const loadDay = handlerSource(src, "loadDay");
  assert.match(loadDay, /dayGuard\.begin\(\)/, "loadDay is guard-tokened");
  assert.match(
    loadDay,
    /if \(reset\) \{[^}]*setDayTotals\(null\);[^}]*setDayFailed\(false\);/s,
    "reset nulls totals and clears failure",
  );
  assert.match(
    loadDay,
    /setDayTotals\(totals\);\s*setDayFailed\(false\);/,
    "success installs totals and clears failure",
  );
  assert.match(
    loadDay,
    /catch \{[^}]*setDayTotals\(null\);[^}]*setDayFailed\(true\);/s,
    "failure nulls totals and sets failure",
  );

  // Retry/refresh go through loadDay with no catch-swallow at the call site.
  assert.doesNotMatch(
    src,
    /loadDay\([^)]*\)\.catch\(/,
    "no catch swallow on loadDay",
  );
  assert.match(
    src,
    /onClick=\{\(\) => void loadDay\(selectedDate, true\)\}/,
    "Try again resets through loadDay",
  );
  assert.match(
    src,
    /void loadDay\(selectedDate, true\);/,
    "date switch resets through loadDay",
  );

  // Header totals render only once loaded; delete error is a plain line.
  assert.match(
    src,
    /\{dayTotals !== null \? \(/,
    "header gated on loaded totals",
  );
  const removeEntry = handlerSource(src, "removeEntry");
  assert.match(
    removeEntry,
    /setDeleteError\(errText\(error\)\)/,
    "delete failure is its own error",
  );
  assert.doesNotMatch(
    removeEntry,
    /setDayFailed/,
    "delete failure never raises the load banner",
  );
});
