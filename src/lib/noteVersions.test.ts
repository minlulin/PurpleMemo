// Unit tests for a note's version history: what a version stores, how the
// tenth-oldest is dropped, and what a save records (and does not record).
//
// The save path is tested through the notes repo, because "a version is kept
// when the words change, and not when only the collection does" is a rule of
// the writer, not of this module alone.

import { strict as assert } from "node:assert";
import { test } from "node:test";

import type { BatchStatement } from "../data/driver.ts";
import { createMockDriver } from "../data/mock-driver.ts";
import { first } from "../test-utils.ts";
import { createNotesRepo } from "./notes.ts";
import {
  createNoteVersionsRepo,
  NOTE_VERSION_LIMIT,
  pruneStatements,
  snapshotFields,
  versionInsertStatement,
  versionSnapshot,
} from "./noteVersions.ts";

test("a version stores exactly the three fields it can put back", () => {
  const snapshot = versionSnapshot({
    title: "Draft",
    content: "the older words\nand a second line",
    tags: "home,work",
  });
  assert.deepEqual(snapshotFields(snapshot), {
    title: "Draft",
    content: "the older words\nand a second line",
    tags: "home,work",
  });
  // JSON, so the user's own quotes and newlines survive the round trip.
  assert.deepEqual(JSON.parse(snapshot), {
    title: "Draft",
    content: "the older words\nand a second line",
    tags: "home,work",
  });
});

test("a snapshot that cannot be read is refused, not guessed at", () => {
  assert.equal(snapshotFields("not json"), null);
  assert.equal(snapshotFields("[]"), null);
  assert.equal(snapshotFields("null"), null);
  // Valid JSON of the wrong shape reads as empty text rather than crashing a
  // list that also holds nine readable versions.
  assert.deepEqual(snapshotFields('{"title":42}'), {
    title: "",
    content: "",
    tags: "",
  });
});

test("the prune keeps the newest ten of one note and nothing of another", () => {
  assert.equal(NOTE_VERSION_LIMIT, 10);
  const [statement] = pruneStatements("note-uid");
  assert.ok(statement);
  const sql = statement.sql as string;
  assert.match(sql, /DELETE FROM note_versions/);
  assert.match(sql, /ORDER BY saved_at DESC, id DESC/);
  assert.match(sql, /LIMIT \?/);
  // Both the outer filter and the subquery name the same note, and the limit
  // is bound rather than interpolated.
  assert.deepEqual(statement.params, ["note-uid", "note-uid", 10]);
  const [custom] = pruneStatements("note-uid", 3);
  assert.equal(custom?.params?.[2], 3);
});

test("a version insert names its note by uid and its time as given", () => {
  const statement = versionInsertStatement(
    "note-uid",
    '{"title":"","content":"","tags":""}',
    "2026-12-06T10:11:12",
  );
  assert.match(
    statement.sql as string,
    /INSERT INTO note_versions \(note_uid, snapshot, saved_at\)/,
  );
  assert.deepEqual(statement.params, [
    "note-uid",
    '{"title":"","content":"","tags":""}',
    "2026-12-06T10:11:12",
  ]);
});

test("the history list is newest first and its snapshots are parsed", async () => {
  const driver = createMockDriver({
    results: [
      [
        {
          id: 2,
          note_uid: "n1",
          snapshot: '{"title":"Later","content":"b","tags":""}',
          saved_at: "2026-12-06T11:00:00",
        },
        {
          id: 1,
          note_uid: "n1",
          snapshot: '{"title":"Earlier","content":"a","tags":"x"}',
          saved_at: "2026-12-06T10:00:00",
        },
      ],
    ],
  });
  const versions = await createNoteVersionsRepo(driver).list("n1");
  assert.deepEqual(
    versions.map((version) => version.fields.title),
    ["Later", "Earlier"],
  );
  const call = first(driver.callsTo("query"), "history read");
  assert.match(call.args[0] as string, /ORDER BY saved_at DESC, id DESC/);
  assert.deepEqual(call.args[1], ["n1"]);
});

test("a changed save keeps the version it replaces, in the same batch", async () => {
  // uid read, then the row the save is about to overwrite.
  const driver = createMockDriver({
    results: [[{ uid: "n1" }], [{ title: "Draft", content: "old", tags: "" }]],
  });
  const notes = createNotesRepo(driver);
  await notes.updateNote(5, { content: "new words" });

  const [batch] = driver.callsTo("batch");
  const statements = (batch?.args[0] ?? []) as BatchStatement[];
  const insert = statements.find((statement) =>
    /INSERT INTO note_versions/.test(statement.sql as string),
  );
  assert.ok(insert, "a version must be written with the save");
  const params = insert.params ?? [];
  assert.equal(params[0], "n1");
  assert.deepEqual(JSON.parse(params[1] as string), {
    title: "Draft",
    content: "old",
    tags: "",
  });
  assert.ok(
    statements.some((statement) =>
      /DELETE FROM note_versions/.test(statement.sql as string),
    ),
    "and pruned in the same transaction",
  );
});

test("a save that changes nothing worth keeping records no version", async () => {
  // Only the collection moves: the words are identical, so history would fill
  // with ten copies of the same text.
  const driver = createMockDriver({
    results: [[{ uid: "n1" }], [{ title: "T", content: "same", tags: "" }]],
  });
  await createNotesRepo(driver).updateNote(5, { content: "same" });
  const [batch] = driver.callsTo("batch");
  const statements = (batch?.args[0] ?? []) as BatchStatement[];
  assert.equal(
    statements.some((statement) =>
      /INSERT INTO note_versions/.test(statement.sql as string),
    ),
    false,
  );
});

test("a note with no uid keeps no history at all", async () => {
  const driver = createMockDriver({ results: [[{ uid: null }]] });
  await createNotesRepo(driver).updateNote(5, { content: "new" });
  const [batch] = driver.callsTo("batch");
  const statements = (batch?.args[0] ?? []) as BatchStatement[];
  assert.equal(
    statements.some((statement) =>
      /note_versions/.test(statement.sql as string),
    ),
    false,
  );
  // And the history read answers with nothing rather than querying by null.
  const reader = createMockDriver({ results: [[{ uid: null }]] });
  assert.deepEqual(await createNotesRepo(reader).listVersions(5), []);
});
