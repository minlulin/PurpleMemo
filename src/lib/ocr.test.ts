// Unit tests for the page-text seam: normalization, the page pipeline, the
// stored text, and the accuracy numbers the batch report quotes.
//
// The pipeline is driven through a stub that returns known text. That is
// deliberate and is not a stand-in for a real accuracy measurement: the tests
// here prove the pipeline, the arithmetic, the device-engine loading and the
// refusal. Real accuracy is measured by `scripts/ocr-report.mjs` through the
// Windows built-in reader and recorded in `docs/OCR_MEASUREMENT.md`.

import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import type {
  BatchStatement,
  DataDriver,
  ExecuteOutcome,
  Queryable,
} from "../data/driver.ts";
import { createMockDriver } from "../data/mock-driver.ts";
import { first } from "../test-utils.ts";
import { createGalleryRepo } from "./gallery.ts";
import {
  accuracyRow,
  accuracyTable,
  characterAccuracy,
  createDeviceOcrEngine,
  createDocumentTextRepo,
  editDistance,
  isOcrAvailable,
  loadDeviceOcrEngine,
  NO_OCR_ENGINE,
  normalizeOcrText,
  OCR_PAGE_SEPARATOR,
  type OcrEngine,
  OcrUnavailableError,
  percent,
  readDocumentText,
  WINDOWS_OCR_ENGINE_ID,
  wordAccuracy,
} from "./ocr.ts";

/** An engine that answers each page with the next canned text, in order. */
function stubEngine(pages: string[]): OcrEngine {
  let next = 0;
  return {
    id: "stub",
    langs: ["eng"],
    async recognize() {
      const text = pages[next] ?? "";
      next += 1;
      return { text, confidence: 0.9 };
    },
  };
}

test("normalizeOcrText undoes the artifacts of line-based reading", () => {
  assert.equal(
    normalizeOcrText("super-\nmarket price\r\n4500  \n\n\n\ntotal\t\n"),
    "supermarket price\n4500\n\ntotal",
  );
  // A genuine hyphen between capital letters is part of the word, not a break.
  assert.equal(normalizeOcrText("CO-\nOP"), "CO-\nOP");
  // An empty reading stays empty: this function never invents text.
  assert.equal(normalizeOcrText("   \n\n"), "");
});

test("readDocumentText keeps page order, counts blank pages, never invents one", async () => {
  const read = await readDocumentText(
    stubEngine(["first page\nwords", "   ", "second page"]),
    [
      { bytes: new Uint8Array([1]), ext: "png" },
      { bytes: new Uint8Array([2]), ext: "png" },
      { bytes: new Uint8Array([3]), ext: "png" },
    ],
  );
  assert.equal(read.text, `first page\nwords${OCR_PAGE_SEPARATOR}second page`);
  assert.equal(read.readPages, 2);
  assert.equal(read.blankPages, 1);
});

test("a device with no reader gets the refusing engine, and reading is refused, not faked", async () => {
  const engine = await loadDeviceOcrEngine({});
  assert.equal(isOcrAvailable(engine), false);
  assert.equal(engine, NO_OCR_ENGINE);
  assert.deepEqual(engine.langs, []);
  await assert.rejects(
    () => engine.recognize({ bytes: new Uint8Array([1]), ext: "png" }),
    OcrUnavailableError,
  );
  // The pipeline propagates the refusal: a half-read document is not a read one.
  await assert.rejects(
    () =>
      readDocumentText(engine, [{ bytes: new Uint8Array([1]), ext: "png" }]),
    OcrUnavailableError,
  );
});

test("no reader, no languages or a failed status all read as unavailable, not blank", async () => {
  const recognize = async () => ({ text: "x", confidence: null });
  assert.equal(
    await loadDeviceOcrEngine({
      ocrStatus: async () => ({ engine: "none", langs: [] }),
      ocrRecognize: recognize,
    }),
    NO_OCR_ENGINE,
  );
  // A reader that reports no language cannot read a page, so no button is offered.
  assert.equal(
    createDeviceOcrEngine(
      { engine: WINDOWS_OCR_ENGINE_ID, langs: [] },
      recognize,
    ),
    NO_OCR_ENGINE,
  );
  assert.equal(
    await loadDeviceOcrEngine({
      ocrStatus: async () => {
        throw new Error("ipc down");
      },
      ocrRecognize: recognize,
    }),
    NO_OCR_ENGINE,
  );
});

test("a device reader becomes the engine and reads one page at a time", async () => {
  const calls: Uint8Array[] = [];
  const engine = await loadDeviceOcrEngine({
    ocrStatus: async () => ({
      engine: WINDOWS_OCR_ENGINE_ID,
      langs: ["en-US"],
    }),
    ocrRecognize: async (bytes) => {
      calls.push(bytes);
      return { text: "Receipt 4500", confidence: null };
    },
  });
  assert.equal(isOcrAvailable(engine), true);
  assert.equal(engine.id, WINDOWS_OCR_ENGINE_ID);
  assert.deepEqual(engine.langs, ["en-US"]);
  const read = await readDocumentText(engine, [
    { bytes: new Uint8Array([9]), ext: "png" },
    { bytes: new Uint8Array([8]), ext: "png" },
  ]);
  assert.equal(read.text, `Receipt 4500${OCR_PAGE_SEPARATOR}Receipt 4500`);
  assert.equal(read.readPages, 2);
  assert.equal(calls.length, 2);
  assert.deepEqual([...(calls[0] ?? [])], [9]);
});

test("page text is written as page text alone — no other column, no stamp", async () => {
  const driver = createMockDriver({
    results: [[{ ocr_text: "receipt 4500" }]],
  });
  const repo = createDocumentTextRepo(driver);
  assert.equal(await repo.read(4), "receipt 4500");
  const read = first(driver.callsTo("query"), "read");
  assert.equal(read.args[0], "SELECT ocr_text FROM notes WHERE id = ?");
  assert.deepEqual(read.args[1], [4]);

  await repo.write(4, "receipt 4500");
  const write = first(driver.callsTo("execute"), "write");
  assert.equal(write.args[0], "UPDATE notes SET ocr_text = ? WHERE id = ?");
  assert.deepEqual(write.args[1], ["receipt 4500", 4]);
  // Reading a page is not an edit: `updated_at` must not move, or every OCR
  // run would reorder the notes list and re-stamp the note for sync.
  assert.doesNotMatch(write.args[0] as string, /updated_at/);

  await repo.clear(4);
  assert.equal(
    driver.callsTo("execute")[1]?.args[0],
    "UPDATE notes SET ocr_text = '' WHERE id = ?",
  );
});

test("a missing note reads as no text rather than an empty reading", async () => {
  const driver = createMockDriver({ results: [[]] });
  assert.equal(await createDocumentTextRepo(driver).read(99), null);
});

// -- Page text in the search index -----------------------------------------
// Real SQLite, and the notes index and its triggers are sliced out of
// `src-tauri/src/schema.rs` rather than retyped: retyping them would let this
// test and the app's schema disagree about what "in the index" means.

const SCHEMA_RS = readFileSync(
  new URL("../../src-tauri/src/schema.rs", import.meta.url),
  "utf8",
);

/** The notes table, `notes_fts` and its three triggers, from the baseline. */
function notesIndexDdl(): string {
  const baseline = /pub const BASELINE_SQL: &str = r#"([\s\S]*?)"#;/.exec(
    SCHEMA_RS,
  )?.[1];
  assert.ok(baseline, "BASELINE_SQL not found in src-tauri/src/schema.rs");
  const start = baseline.indexOf("CREATE TABLE notes (");
  const trigger = baseline.indexOf("CREATE TRIGGER notes_fts_au");
  const end = baseline.indexOf("\nEND;", trigger);
  assert.ok(
    start >= 0 && trigger > start && end > trigger,
    "notes + notes_fts DDL not found in BASELINE_SQL",
  );
  return baseline.slice(start, end + "\nEND;".length);
}

/** The tables the page-removal paths touch, over the real notes index. */
function indexFixture(): DataDriver & { db: DatabaseSync } {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(`
    CREATE TABLE collections (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE);
    ${notesIndexDdl()}
    CREATE TABLE photos (
      id INTEGER PRIMARY KEY, rel_path TEXT NOT NULL UNIQUE,
      sha256 TEXT NOT NULL DEFAULT '', ext TEXT NOT NULL,
      size_bytes INTEGER NOT NULL, taken_date TEXT,
      note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL
    );
    CREATE TABLE photo_refs (
      id INTEGER PRIMARY KEY,
      photo_id INTEGER NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
      entity_type TEXT NOT NULL CHECK (entity_type IN ('note', 'memory', 'job')),
      entity_id INTEGER NOT NULL
    );
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE trash_items (id INTEGER PRIMARY KEY, snapshot TEXT NOT NULL);
  `);
  return {
    db,
    async query<T extends Queryable>(sql: string, params: unknown[] = []) {
      return db.prepare(sql).all(...(params as never[])) as T[];
    },
    async execute(
      sql: string,
      params: unknown[] = [],
    ): Promise<ExecuteOutcome> {
      const result = db.prepare(sql).run(...(params as never[]));
      return {
        rowsAffected: Number(result.changes),
        lastInsertRowid: Number(result.lastInsertRowid),
      };
    },
    async batch(statements: BatchStatement[]) {
      db.exec("BEGIN");
      try {
        for (const statement of statements) {
          db.prepare(statement.sql).run(
            ...((statement.params ?? []) as never[]),
          );
        }
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    async deletePhoto() {},
  } as unknown as DataDriver & { db: DatabaseSync };
}

function seedNote(
  db: DatabaseSync,
  id: number,
  title: string,
  content: string,
) {
  db.prepare(
    "INSERT INTO notes (id, title, content, tags, created_at, updated_at) VALUES (?, ?, ?, '', '2026-12-24', '2026-12-24')",
  ).run(id, title, content);
}

function seedPhoto(db: DatabaseSync, id: number, ext: string) {
  db.prepare(
    "INSERT INTO photos (id, rel_path, ext, size_bytes, created_at) VALUES (?, ?, ?, 1000, '2026-12-24')",
  ).run(id, `photos/2026/12/${String(id).padStart(64, "0")}.${ext}`, ext);
}

function attachPhoto(
  db: DatabaseSync,
  refId: number,
  photoId: number,
  noteId: number,
) {
  db.prepare(
    "INSERT INTO photo_refs (id, photo_id, entity_type, entity_id) VALUES (?, ?, 'note', ?)",
  ).run(refId, photoId, noteId);
}

/** The note rows the index answers for, in order. */
function indexedIds(db: DatabaseSync, term: string): number[] {
  const rows = db
    .prepare(
      "SELECT rowid FROM notes_fts WHERE notes_fts MATCH ? ORDER BY rowid",
    )
    .all(`"${term}"*`) as { rowid: number }[];
  return rows.map((row) => Number(row.rowid));
}

test("page text lands in the index and is wiped when its page is removed", async () => {
  const driver = indexFixture();
  const db = driver.db;
  seedNote(db, 7, "Fan receipt", "Kept the page.");
  // A second note shares the same photo (content-addressed): removing note 7's
  // link must not wipe note 8's page text.
  seedNote(db, 8, "Other note", "Nothing on screen.");
  seedPhoto(db, 10, "png");
  attachPhoto(db, 1, 10, 7);
  attachPhoto(db, 2, 10, 8);

  const textRepo = createDocumentTextRepo(driver);
  await textRepo.write(7, "warranty valid until 2027");
  await textRepo.write(8, "warranty of the other note");
  assert.deepEqual(
    indexedIds(db, "warranty"),
    [7, 8],
    "a word that exists only on the page is found",
  );
  assert.deepEqual(
    indexedIds(db, "receipt"),
    [7],
    "the note's own writing stays indexed beside it",
  );

  await createGalleryRepo(driver).removeRef(1);
  assert.equal(await textRepo.read(7), "", "removing the page wipes its text");
  assert.deepEqual(
    indexedIds(db, "warranty"),
    [8],
    "the removed page's word is gone; the other note's page text is not",
  );
  assert.deepEqual(
    indexedIds(db, "receipt"),
    [7],
    "the note's own writing is still found",
  );
});

test("deleting a page photo wipes its text; unlinking a voice clip does not", async () => {
  const driver = indexFixture();
  const db = driver.db;
  seedNote(db, 7, "Fan receipt", "Kept the page.");
  seedPhoto(db, 10, "png");
  seedPhoto(db, 11, "m4a");
  attachPhoto(db, 1, 10, 7);
  attachPhoto(db, 2, 11, 7);

  const textRepo = createDocumentTextRepo(driver);
  await textRepo.write(7, "warranty valid until 2027");
  const gallery = createGalleryRepo(driver);

  // A clip is linked to the note the same way (`photo_refs`), and removing one
  // says nothing about the pages.
  await gallery.removeRef(2);
  assert.equal(
    await textRepo.read(7),
    "warranty valid until 2027",
    "a voice clip is not a page",
  );
  assert.deepEqual(indexedIds(db, "warranty"), [7]);

  await gallery.deletePhoto(10);
  assert.equal(
    await textRepo.read(7),
    "",
    "deleting the page photo wipes the text its words came from",
  );
  assert.deepEqual(indexedIds(db, "warranty"), []);
  assert.deepEqual(indexedIds(db, "receipt"), [7]);
});

test("character and word accuracy are 1 exactly when the text matches", () => {
  assert.equal(editDistance("", ""), 0);
  assert.equal(characterAccuracy("", ""), 1);
  assert.equal(editDistance("kitten", "sitting"), 3);
  assert.equal(characterAccuracy("total 4500", "total 4500"), 1);
  assert.equal(wordAccuracy("total 4500 kyat", "total 4500 kyat"), 1);
  // One wrong digit in a total is a wrong total: 10 of 10 characters, 1 wrong.
  assert.equal(characterAccuracy("total 4500", "total 4580"), 0.9);
  // One dropped word of four.
  assert.equal(wordAccuracy("total 4500 kyat cash", "total 4500 cash"), 0.75);
  assert.equal(percent(0.9), "90.0%");
});

test("a Burmese sample is recorded as measured, not assumed perfect", () => {
  // The batch must prove Burmese before claiming it; this pins the arithmetic
  // the report uses on a Burmese sample whose last syllable came back wrong.
  const truth = "စုစုပေါင်း ၄၅၀၀ ကျပ်";
  const hypothesis = "စုစုပေါင်း ၄၅၀၀ ကြတ်";
  const row = accuracyRow({ name: "receipt-myanmar.png", truth, hypothesis });
  assert.ok(row.characters > 0 && row.characters < 1);
  assert.ok(row.words > 0 && row.words < 1);
  assert.equal(
    accuracyRow({ name: "same", truth, hypothesis: truth }).words,
    1,
  );
});

test("the report table formats rows and omits samples nobody measured", () => {
  const table = accuracyTable([
    { name: "receipt-en.png", characters: 0.987, words: 1 },
    { name: "receipt-my.png", characters: 0.612, words: 0.5 },
  ]);
  assert.equal(
    table,
    [
      "| sample | characters | words |",
      "| --- | --- | --- |",
      "| receipt-en.png | 98.7% | 100.0% |",
      "| receipt-my.png | 61.2% | 50.0% |",
    ].join("\n"),
  );
  assert.equal(
    accuracyTable([]),
    "| sample | characters | words |\n| --- | --- | --- |",
  );
});
