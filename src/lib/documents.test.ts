// Unit tests for the document arithmetic: page order, the photo budget, and
// the one ceiling that is a refusal rather than a warning.
//
// The ordering test runs against a real SQLite database rather than a recorded
// query, because "pages come back in the order they were attached" is a
// property of the SQL and a recorded string would only agree with itself.

import { strict as assert } from "node:assert";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import type { DataDriver, Queryable } from "../data/driver.ts";
import {
  assertPageSize,
  budgetAfter,
  createDocumentsRepo,
  mib,
  numberPages,
  PHOTO_BUDGET_BYTES,
} from "./documents.ts";

const SQLITE_FIXTURE = `
CREATE TABLE photos (
  id INTEGER PRIMARY KEY,
  rel_path TEXT NOT NULL UNIQUE,
  ext TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE photo_refs (
  id INTEGER PRIMARY KEY,
  photo_id INTEGER NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id INTEGER NOT NULL,
  UNIQUE (photo_id, entity_type, entity_id)
);
`;

/** A minimal driver over the fixture above — only what documents.ts calls. */
function fixtureDriver(): DataDriver & { db: DatabaseSync } {
  const db = new DatabaseSync(":memory:");
  db.exec(SQLITE_FIXTURE);
  return {
    db,
    async query<T = Queryable>(sql: string, params: unknown[] = []) {
      return db.prepare(sql).all(...(params as never[])) as T[];
    },
    async readPhoto() {
      return new Uint8Array();
    },
  } as unknown as DataDriver & { db: DatabaseSync };
}

/** One stored photo, `size` bytes, under a content-addressed-looking path. */
function addPhoto(db: DatabaseSync, id: number, size: number): void {
  db.prepare(
    "INSERT INTO photos (id, rel_path, ext, size_bytes, created_at) VALUES (?, ?, 'png', ?, '2026-12-06')",
  ).run(id, `photos/2026/12/${String(id).padStart(64, "0")}.png`, size);
}

function attach(
  db: DatabaseSync,
  refId: number,
  photoId: number,
  noteId: number,
) {
  db.prepare(
    "INSERT INTO photo_refs (id, photo_id, entity_type, entity_id) VALUES (?, ?, 'note', ?)",
  ).run(refId, photoId, noteId);
}

test("pages come back in the order they were attached, numbered from one", async () => {
  const driver = fixtureDriver();
  for (const id of [11, 12, 13]) addPhoto(driver.db, id, 1_000);
  // Attached in the order 13, 11, 12 — not sorted by photo id, because the
  // link is the record of order and the photo id says nothing about scanning.
  attach(driver.db, 1, 13, 7);
  attach(driver.db, 2, 11, 7);
  attach(driver.db, 3, 12, 7);
  // Another note's page must not leak into this document.
  attach(driver.db, 4, 11, 8);

  const pages = await createDocumentsRepo(driver).listPages(7);
  assert.deepEqual(pages, [13, 11, 12]);
  assert.deepEqual(numberPages(pages), [
    { photoId: 13, page: 1 },
    { photoId: 11, page: 2 },
    { photoId: 12, page: 3 },
  ]);
});

test("the budget covers the whole library, pages and other photos alike", async () => {
  const driver = fixtureDriver();
  addPhoto(driver.db, 1, 40 * 1024 * 1024); // a page
  addPhoto(driver.db, 2, 2 * 1024 * 1024); // an ordinary gallery photo
  const budget = await createDocumentsRepo(driver).budget();
  assert.equal(budget.limitBytes, PHOTO_BUDGET_BYTES);
  assert.equal(budget.usedBytes, 42 * 1024 * 1024);
  assert.equal(budget.remainingBytes, PHOTO_BUDGET_BYTES - 42 * 1024 * 1024);
  assert.equal(budget.exhausted, false);
});

test("an empty library is an empty budget, not a missing row", async () => {
  const budget = await createDocumentsRepo(fixtureDriver()).budget();
  assert.deepEqual(budget, {
    usedBytes: 0,
    limitBytes: PHOTO_BUDGET_BYTES,
    remainingBytes: PHOTO_BUDGET_BYTES,
    exhausted: false,
  });
});

test("the budget arithmetic is a warning at the line, never a negative number", () => {
  assert.equal(PHOTO_BUDGET_BYTES, 112 * 1024 * 1024);
  const half = budgetAfter(PHOTO_BUDGET_BYTES / 2, 0);
  assert.equal(half.remainingBytes, PHOTO_BUDGET_BYTES / 2);
  assert.equal(half.exhausted, false);

  // Exactly at the ceiling counts as reached.
  const full = budgetAfter(PHOTO_BUDGET_BYTES - 10, 10);
  assert.equal(full.exhausted, true);
  assert.equal(full.remainingBytes, 0);

  // Past it, "remaining" is zero rather than a negative number the UI would
  // have to guard against.
  const over = budgetAfter(PHOTO_BUDGET_BYTES, 5);
  assert.equal(over.remainingBytes, 0);
  assert.equal(over.usedBytes, PHOTO_BUDGET_BYTES + 5);

  // Nonsense input cannot produce a negative usage.
  assert.equal(budgetAfter(-5, -5).usedBytes, 0);
  assert.equal(mib(1024 * 1024), "1.0 MiB");
});

test("a page over the single-file ceiling is refused before it is read", () => {
  // 25 MiB is the save path's own limit (MAX_BACKUP_PHOTO_BYTES); this is the
  // same refusal, made early enough that nothing allocates the bytes.
  assert.doesNotThrow(() => assertPageSize(1024));
  assert.throws(() => assertPageSize(64 * 1024 * 1024), /MiB/);
});
