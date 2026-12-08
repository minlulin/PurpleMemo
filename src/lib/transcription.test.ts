// Words from speech: the engine seam, the tidy-up that never invents, and the
// one property the batch is allowed to promise — a transcript is found by the
// same search that finds the user's typing.
//
// The search test runs against real SQLite with a real FTS5 index and the same
// trigger the app's schema installs, so "searchable" means the index answered,
// not that a string looked plausible.

import { strict as assert } from "node:assert";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import type { DataDriver, Queryable } from "../data/driver.ts";
import {
  activeTranscriptionEngine,
  appendTranscript,
  createTranscriptionRepo,
  isTranscriptionAvailable,
  NO_TRANSCRIPTION_ENGINE,
  NO_TRANSCRIPTION_ENGINE_ID,
  normalizeTranscript,
  type TranscriptionEngine,
  TranscriptionUnavailableError,
  transcribeClip,
  transcriptBlock,
} from "./transcription.ts";

/** Notes plus the derived-text index and the trigger that keeps it current. */
const SQLITE_FIXTURE = `
CREATE TABLE notes (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL DEFAULT '',
  tags TEXT NOT NULL DEFAULT '',
  ocr_text TEXT NOT NULL DEFAULT ''
);
CREATE VIRTUAL TABLE notes_fts USING fts5(title, content, tags, folder, ocr_text);
CREATE TRIGGER notes_fts_au AFTER UPDATE OF title, content, tags, ocr_text ON notes BEGIN
  UPDATE notes_fts
    SET title = new.title, content = new.content, tags = new.tags, ocr_text = new.ocr_text
    WHERE rowid = new.id;
END;
`;

function fixtureDriver(): DataDriver & { db: DatabaseSync } {
  const db = new DatabaseSync(":memory:");
  db.exec(SQLITE_FIXTURE);
  return {
    db,
    async query<T = Queryable>(sql: string, params: unknown[] = []) {
      return db.prepare(sql).all(...(params as never[])) as T[];
    },
    async execute(sql: string, params: unknown[] = []) {
      db.prepare(sql).run(...(params as never[]));
      return { rowsAffected: 1, lastInsertRowid: 0 };
    },
  } as unknown as DataDriver & { db: DatabaseSync };
}

/** A stub engine: what a real one would answer, without a model. */
function stubEngine(text: string): TranscriptionEngine {
  return {
    id: "stub",
    langs: ["en"],
    async transcribe() {
      return { text, confidence: 0.9 };
    },
  };
}

test("this build has no speech reader, and it says so instead of guessing", async () => {
  const engine = activeTranscriptionEngine();
  assert.equal(engine.id, NO_TRANSCRIPTION_ENGINE_ID);
  assert.equal(isTranscriptionAvailable(engine), false);
  assert.equal(isTranscriptionAvailable(NO_TRANSCRIPTION_ENGINE), false);
  await assert.rejects(
    () => engine.transcribe({ bytes: new Uint8Array([1]), ext: "m4a" }),
    TranscriptionUnavailableError,
  );
  // No language is claimed, which is owner decision D1 as the report recorded
  // it: UNMEASURED, so neither language is promised.
  assert.deepEqual(engine.langs, []);
});

test("the stub engine runs the real pipeline and its words come back tidied", async () => {
  const heard = await transcribeClip(
    stubEngine("  Call   the clinic\r\ntomorrow  "),
    {
      bytes: new Uint8Array([1, 2, 3]),
      ext: "m4a",
    },
  );
  assert.equal(heard, "Call the clinic\ntomorrow");
});

test("tidying never adds, corrects or drops a word", () => {
  assert.equal(normalizeTranscript("a  b\tc"), "a b c");
  assert.equal(normalizeTranscript("ကော်ဖီ  နှစ်ခွက်"), "ကော်ဖီ နှစ်ခွက်");
  assert.equal(normalizeTranscript("\n\n\none\n\n\n\ntwo\n\n\n"), "one\n\ntwo");
  assert.equal(normalizeTranscript("   "), "");
  // A word the engine was unsure of stays as it was heard.
  assert.equal(normalizeTranscript("towmorrow"), "towmorrow");
});

test("a transcript is a labelled block, and an empty one is no block at all", () => {
  assert.equal(
    transcriptBlock("Call the clinic", "Heard in this note"),
    "Heard in this note\n\nCall the clinic",
  );
  assert.equal(transcriptBlock("   ", "Heard in this note"), "");
  assert.equal(transcriptBlock("Call", ""), "Call");
});

test("a transcript is appended, so page text read earlier survives", () => {
  assert.equal(
    appendTranscript("", "Call the clinic", "Heard"),
    "Heard\n\nCall the clinic",
  );
  assert.equal(
    appendTranscript("Page one text", "Call the clinic", "Heard"),
    "Page one text\n\nHeard\n\nCall the clinic",
    "what was there is kept, in front of what was added",
  );
  assert.equal(
    appendTranscript("Page one text", "   ", "Heard"),
    "Page one text",
    "a clip that heard nothing changes nothing",
  );
});

test("a stored transcript is found by the same search that finds typing", async () => {
  const driver = fixtureDriver();
  driver.db
    .prepare(
      "INSERT INTO notes (id, title, content) VALUES (1, 'Saturday', 'Buy rice')",
    )
    .run();
  driver.db
    .prepare(
      "INSERT INTO notes_fts(rowid, title, content, tags, folder, ocr_text) VALUES (1, 'Saturday', 'Buy rice', '', '', '')",
    )
    .run();
  const repo = createTranscriptionRepo(driver);
  const stored = await repo.append(
    1,
    "Drink the green tea before noon",
    "Heard in this note",
  );
  assert.ok(
    stored.includes("Heard in this note\n\nDrink the green tea before noon"),
  );

  const found = driver.db
    .prepare("SELECT rowid FROM notes_fts WHERE notes_fts MATCH ?")
    .all("noon") as { rowid: number }[];
  assert.deepEqual(
    found.map((row) => Number(row.rowid)),
    [1],
    "a word that is only in the transcript still finds the note",
  );
  // And the note's own writing is still searchable — the transcript joined the
  // index rather than replacing it.
  const own = driver.db
    .prepare("SELECT rowid FROM notes_fts WHERE notes_fts MATCH ?")
    .all("rice") as { rowid: number }[];
  assert.deepEqual(
    own.map((row) => Number(row.rowid)),
    [1],
  );
});

test("reading and appending twice keeps both blocks, in order", async () => {
  const driver = fixtureDriver();
  driver.db.prepare("INSERT INTO notes (id) VALUES (2)").run();
  const repo = createTranscriptionRepo(driver);
  await repo.append(2, "first clip", "Heard");
  const second = await repo.append(2, "second clip", "Heard");
  assert.equal(second, "Heard\n\nfirst clip\n\nHeard\n\nsecond clip");
  assert.equal(await repo.read(2), second);
});

test("appending to a note that is gone writes nothing and says nothing", async () => {
  const driver = fixtureDriver();
  const repo = createTranscriptionRepo(driver);
  assert.equal(await repo.read(99), null);
  assert.equal(await repo.append(99, "words", "Heard"), "");
});
