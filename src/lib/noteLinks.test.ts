// Wiki links (`[[Note name]]`): the scanner, the markdown rewrite, the
// resolver, and the backlink scan. Runs under `node --test` — pure text in,
// pure verdicts out; the driver-backed reads at the bottom use the mock.

import { strict as assert } from "node:assert";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import type { DataDriver } from "../data/driver.ts";
import { createMockDriver } from "../data/mock-driver.ts";
import { at, first } from "../test-utils.ts";
import {
  findBacklinks,
  findWikiLinks,
  listBacklinksForTitle,
  listNoteTitlesForLinks,
  normalizeWikiName,
  resolveWikiLink,
  wikiLinksToMarkdown,
  wikiNameFromHref,
} from "./noteLinks.ts";
import { applySyncStorage } from "./sync/testSchema.ts";

// --- The scanner ------------------------------------------------------------

test("findWikiLinks reads a plain link and its offsets", () => {
  const links = findWikiLinks("See [[Trip]] soon.");
  assert.equal(links.length, 1);
  const link = first(links, "one link");
  assert.equal(link.name, "Trip");
  assert.equal(link.label, "Trip");
  assert.equal("See [[Trip]] soon.".slice(link.start, link.end), "[[Trip]]");
});

test("findWikiLinks trims the name and reads a label after the pipe", () => {
  const links = findWikiLinks("[[  Trip  ]] and [[Trip|the journey]]");
  assert.deepEqual(
    links.map((l) => [l.name, l.label]),
    [
      ["Trip", "Trip"],
      ["Trip", "the journey"],
    ],
  );
});

test("findWikiLinks keeps a Burmese name whole", () => {
  const links = findWikiLinks("[[ခရီးစဉ်]] ကို ကြည့်ပါ");
  assert.equal(links.length, 1);
  assert.equal(first(links, "one link").name, "ခရီးစဉ်");
});

test("findWikiLinks ignores empty and malformed brackets", () => {
  assert.deepEqual(findWikiLinks("[[]]"), []);
  assert.deepEqual(findWikiLinks("[[ ]]"), []);
  assert.deepEqual(findWikiLinks("[[Trip]"), []);
  assert.deepEqual(findWikiLinks("[[a]b]]"), []);
  assert.deepEqual(findWikiLinks("plain [text](https://example.com)"), []);
});

test("findWikiLinks leaves links inside code spans and fences literal", () => {
  assert.deepEqual(findWikiLinks("`[[Trip]]`"), []);
  assert.deepEqual(
    findWikiLinks("before\n\n```md\n[[Trip]]\n```\n\nafter [[Trip]]").map(
      (l) => l.name,
    ),
    ["Trip"],
  );
  assert.deepEqual(findWikiLinks("    [[Trip]]"), []);
});

test("normalizeWikiName trims only the edges", () => {
  assert.equal(normalizeWikiName("  Trip  "), "Trip");
  assert.equal(normalizeWikiName("My Trip"), "My Trip");
});

// --- The markdown rewrite ---------------------------------------------------

test("wikiLinksToMarkdown turns a link into an owned-scheme markdown link", () => {
  assert.equal(
    wikiLinksToMarkdown("See [[Trip]] soon."),
    "See [Trip](purple-memo-note:Trip) soon.",
  );
  assert.equal(
    wikiLinksToMarkdown("[[Trip|the journey]]"),
    "[the journey](purple-memo-note:Trip)",
  );
});

test("wikiLinksToMarkdown encodes names a URL cannot carry raw", () => {
  assert.equal(
    wikiLinksToMarkdown("[[My Trip]]"),
    "[My Trip](purple-memo-note:My%20Trip)",
  );
  const burmese = wikiLinksToMarkdown("[[ခရီးစဉ်]]");
  assert.ok(burmese.startsWith("[ခရီးစဉ်](purple-memo-note:"));
  assert.ok(!burmese.includes("](") || burmese.split("](").length === 2);
  // And the encoded name comes back whole.
  const href = burmese.slice(burmese.indexOf("(") + 1, burmese.indexOf(")"));
  assert.equal(wikiNameFromHref(href), "ခရီးစဉ်");
});

test("wikiLinksToMarkdown leaves code spans and link-free text untouched", () => {
  const code = "`[[Trip]]` stays";
  assert.equal(wikiLinksToMarkdown(code), code);
  const plain = "No links here — [a site](https://example.com).";
  assert.equal(wikiLinksToMarkdown(plain), plain);
});

// --- The href reader ---------------------------------------------------------

test("wikiNameFromHref reads only the owned scheme", () => {
  assert.equal(wikiNameFromHref("purple-memo-note:Trip"), "Trip");
  assert.equal(wikiNameFromHref("purple-memo-note:My%20Trip"), "My Trip");
  assert.equal(wikiNameFromHref("https://example.com"), null);
  assert.equal(wikiNameFromHref("#heading"), null);
  assert.equal(wikiNameFromHref(""), null);
  assert.equal(wikiNameFromHref(undefined), null);
  assert.equal(wikiNameFromHref("purple-memo-note:"), null);
  assert.equal(wikiNameFromHref("purple-memo-note:%"), null);
});

// --- The resolver ------------------------------------------------------------

test("resolveWikiLink opens the one matching note, case-insensitively", () => {
  const notes = [
    { id: 1, title: "Trip" },
    { id: 2, title: "Shopping" },
  ];
  assert.deepEqual(resolveWikiLink("Trip", notes), { kind: "one", id: 1 });
  assert.deepEqual(resolveWikiLink("trip", notes), { kind: "one", id: 1 });
  assert.deepEqual(resolveWikiLink("  TRIP  ", notes), { kind: "one", id: 1 });
});

test("resolveWikiLink reports a name no note carries as missing", () => {
  assert.deepEqual(resolveWikiLink("Nowhere", [{ id: 1, title: "Trip" }]), {
    kind: "missing",
  });
  assert.deepEqual(resolveWikiLink("   ", [{ id: 1, title: "Trip" }]), {
    kind: "missing",
  });
});

test("resolveWikiLink refuses to guess between duplicate titles", () => {
  const notes = [
    { id: 1, title: "Trip" },
    { id: 7, title: "trip" },
    { id: 9, title: "Other" },
  ];
  assert.deepEqual(resolveWikiLink("Trip", notes), {
    kind: "ambiguous",
    count: 2,
  });
});

test("resolveWikiLink matches a Burmese title exactly as typed", () => {
  const notes = [{ id: 3, title: "ခရီးစဉ်" }];
  assert.deepEqual(resolveWikiLink("ခရီးစဉ်", notes), { kind: "one", id: 3 });
  assert.deepEqual(resolveWikiLink("အခြား", notes), { kind: "missing" });
});

// --- Backlinks ---------------------------------------------------------------

test("findBacklinks lists linking notes newest first, then journal days", () => {
  const notes = [
    {
      id: 1,
      title: "Alpha",
      content: "see [[Target]]",
      updated_at: "2026-01-01",
    },
    { id: 2, title: "Beta", content: "no link", updated_at: "2026-03-01" },
    {
      id: 3,
      title: "Gamma",
      content: "[[target|it]]",
      updated_at: "2026-02-01",
    },
    {
      id: 4,
      title: "Target",
      content: "self [[Target]]",
      updated_at: "2026-04-01",
    },
  ];
  const journal = [
    { entry_date: "2026-01-05", content: "[[Target]]" },
    { entry_date: "2026-02-05", content: "nothing" },
  ];
  assert.deepEqual(findBacklinks("Target", notes, journal), [
    { kind: "note", key: 4, label: "Target" },
    { kind: "note", key: 3, label: "Gamma" },
    { kind: "note", key: 1, label: "Alpha" },
    { kind: "journal", key: "2026-01-05", label: "2026-01-05" },
  ]);
});

test("findBacklinks ignores links inside code", () => {
  const notes = [{ id: 1, title: "A", content: "`[[Target]]`" }];
  assert.deepEqual(findBacklinks("Target", notes, []), []);
});

// --- The driver-backed reads -------------------------------------------------

test("listNoteTitlesForLinks reads every title, archived included", async () => {
  const driver = createMockDriver({
    results: [
      [
        { id: 1, title: "Trip" },
        { id: 2, title: "Old" },
      ],
    ],
  });
  const titles = await listNoteTitlesForLinks(driver as DataDriver);
  assert.deepEqual(titles, [
    { id: 1, title: "Trip" },
    { id: 2, title: "Old" },
  ]);
  const call = first(driver.callsTo("query"), "title query");
  assert.match(call.args[0] as string, /SELECT id, title FROM notes/);
});

test("listBacklinksForTitle reads full bodies from notes and journal", async () => {
  const driver = createMockDriver({
    results: [
      [{ id: 1, title: "Alpha", content: "[[T]]", updated_at: "2026-01-02" }],
      [{ entry_date: "2026-01-03", content: "[[T]]" }],
    ],
  });
  const links = await listBacklinksForTitle(driver as DataDriver, "T");
  assert.deepEqual(links, [
    { kind: "note", key: 1, label: "Alpha" },
    { kind: "journal", key: "2026-01-03", label: "2026-01-03" },
  ]);
});

// --- Sync safety -------------------------------------------------------------
//
// The design promise: a link is text, so it already syncs with the note body.
// This pins the mechanism that promise rests on — the notes body's content
// crosses devices verbatim through the ordinary outbox path (no link table,
// no id translation).

test("a note body carrying wiki links syncs verbatim (no link table to drift)", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(
    `CREATE TABLE notes (
       id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL,
       content TEXT NOT NULL DEFAULT '', tags TEXT NOT NULL DEFAULT '',
       collection_id INTEGER, pinned INTEGER NOT NULL DEFAULT 0,
       archived INTEGER NOT NULL DEFAULT 0,
       created_at TEXT NOT NULL, updated_at TEXT NOT NULL, uid TEXT);
     CREATE TABLE collections (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, created_at TEXT NOT NULL, uid TEXT);`,
  );
  applySyncStorage(db);
  const body = "Plan in [[ခရီးစဉ်]] and a missing [[Ghost Note]]";
  db.prepare(
    "INSERT INTO notes (title, content, created_at, updated_at, uid) VALUES (?, ?, '2026-01-01', '2026-01-01', ?)",
  ).run("Home", body, "uid-home");
  // The outbox op the sync engine would upload names the content field as-is.
  const { outboxStatements } = await import("./sync/store.ts");
  const statements = outboxStatements([
    {
      table: "notes",
      uid: "uid-home",
      kind: "update",
      fields: { content: body },
    },
  ]);
  const payloadRow = at(statements, 1, "outbox statements");
  const payloadJson = payloadRow.params?.[6];
  const payload = JSON.parse(
    typeof payloadJson === "string" ? payloadJson : "{}",
  ) as Record<string, unknown>;
  assert.equal(payload.content, body);
  // And the peer resolves the same text against its own titles.
  assert.deepEqual(
    findWikiLinks(body).map((l) => l.name),
    ["ခရီးစဉ်", "Ghost Note"],
  );
  assert.equal(at(findWikiLinks(body), 0, "wiki links").label, "ခရီးစဉ်");
  db.close();
});
