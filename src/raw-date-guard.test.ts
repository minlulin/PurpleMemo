// Date gate: a stored date must be formatted, not printed.
//
// Review #27 found eight sites rendering a raw ISO value straight into the
// page — `2026-12-07 → 2026-12-13` in Health, an ISO `updated_at` in Vault —
// while every string around them was translated. The sweep fixed those; this
// test is what stops the next one, the same way `i18n-jsx-guard.test.ts` stops
// literal screen text.
//
// The rule is narrow on purpose, so it needs no allowlist: a JSX text
// expression that is a bare member access on a date field — `{note.updated_at}`
// — is a raw date. `{formatDate(locale, note.updated_at)}` is a call and
// passes, and attributes (`value={form.date}`, `key={cell.date}`) are not text
// and are not scanned.
// Translated `date: value` parameters are scanned as well, because they become
// user-facing text even though they are not JSX text expressions themselves.

import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SRC = dirname(fileURLToPath(import.meta.url));

/** Fields that hold a date or a timestamp in this schema. */
const DATE_FIELDS = [
  "date",
  "due_date",
  "entry_date",
  "created_at",
  "updated_at",
  "next_due_date",
];

/** `>{note.updated_at}` — a date field rendered as page text. */
const RAW_DATE = new RegExp(
  `(?:>\\{\\s*[A-Za-z_$][\\w$]*\\.(?:${DATE_FIELDS.join("|")})\\s*\\}|\\bdate:\\s*[A-Za-z_$][\\w$]*\\.(?:${DATE_FIELDS.join("|")})\\b)`,
);

function tsxFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return tsxFiles(path);
    return entry.name.endsWith(".tsx") ? [path] : [];
  });
}

/** The raw-date expressions on each line of one file. */
function rawDates(source: string): string[] {
  return source
    .split(/\r?\n/)
    .flatMap((line) => line.match(RAW_DATE)?.[0] ?? []);
}

test("the sweep sees the files it guards", () => {
  const files = tsxFiles(SRC);
  assert.ok(files.length >= 60, `expected the .tsx tree, saw ${files.length}`);
});

test("no page prints a stored date without formatting it", () => {
  const offenders = tsxFiles(SRC).flatMap((file) => {
    const rel = relative(SRC, file).split(sep).join("/");
    return rawDates(readFileSync(file, "utf8")).map(
      (found) => `${rel}: ${found}`,
    );
  });
  assert.deepEqual(
    offenders,
    [],
    "stored dates must go through formatDate/formatDateTime from lib/format",
  );
});

test("the scanner catches the shape it exists for", () => {
  assert.deepEqual(rawDates("<span>{note.updated_at}</span>"), [
    ">{note.updated_at}",
  ]);
  assert.deepEqual(rawDates("<td>{row.entry_date}</td>"), [
    ">{row.entry_date}",
  ]);
  assert.deepEqual(
    rawDates("<span>{formatDate(locale, note.updated_at)}</span>"),
    [],
  );
  assert.deepEqual(rawDates('t("tasks.due", { date: task.due_date })'), [
    "date: task.due_date",
  ]);
  assert.deepEqual(
    rawDates('t("tasks.due", { date: formatDate(locale, task.due_date) })'),
    [],
  );
  assert.deepEqual(rawDates("<input value={form.date} />"), []);
});
