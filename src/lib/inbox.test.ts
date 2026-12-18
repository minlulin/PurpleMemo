// Quick capture.
//
// Two layers, on purpose:
//
// 1. Mock-driver tests assert the SHAPE of what the repository asks for —
//    which statements, which parameters, and that the whole conversion is ONE
//    batch. That is the convention every other repo test follows.
// 2. A real-SQLite driver runs the SAME statements, because the property that
//    matters cannot be seen through a mock: that a double conversion produces
//    exactly one target. `node:sqlite` is a Node built-in, so this costs no
//    dependency and no Rust round trip — but it executes the SQL as SQLite
//    will, which is the only place "idempotent" means anything.

import { strict as assert } from "node:assert";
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
import { appendJournalBlock, JOURNAL_BLOCK_SEPARATOR } from "./drafts.ts";
import { isMessageKeyError } from "./i18n.ts";
import {
  convertStatements,
  createInboxRepo,
  inboxTitle,
  targetKey,
} from "./inbox.ts";
import type { InboxRow } from "./types.ts";
import { isUid } from "./uid.ts";
import {
  attachVoiceToNoteStatements,
  convertVoiceCapture,
  voiceCaptureBody,
  voiceCaptureToInbox,
} from "./voiceCapture.ts";

// ---------------------------------------------------------------------------
// A real SQLite database behind the DataDriver interface
// ---------------------------------------------------------------------------

/**
 * The four tables a conversion touches, with the production DDL.
 *
 * Copied rather than parsed out of `schema.rs`: the Rust schema is applied by
 * the app at boot and there is no way to read it from a node test, and the
 * `cargo test` suite pins the real DDL's constraints separately. What this
 * harness must reproduce faithfully is the SQL the repository emits — and that
 * is imported, not restated.
 */
const SQLITE_FIXTURE = `
CREATE TABLE inbox_items (
  id             INTEGER PRIMARY KEY,
  uid            TEXT,
  body           TEXT NOT NULL CHECK (length(trim(body, char(9)||char(10)||char(11)||char(12)||char(13)||' ')) > 0),
  status         TEXT NOT NULL DEFAULT 'open'
                 CHECK (status IN ('open', 'converted', 'archived')),
  converted_type TEXT CHECK (converted_type IN ('note', 'task', 'journal', 'expense')),
  converted_id   INTEGER,
  created_at     TEXT NOT NULL,
  CHECK (
    (status = 'converted' AND converted_type IS NOT NULL AND converted_id IS NOT NULL)
    OR
    (status <> 'converted' AND converted_type IS NULL AND converted_id IS NULL)
  )
);
CREATE TABLE notes (
  id          INTEGER PRIMARY KEY,
  uid       TEXT,
  title       TEXT NOT NULL DEFAULT '',
  content     TEXT NOT NULL DEFAULT '',
  tags        TEXT NOT NULL DEFAULT '',
  collection_id INTEGER,
  pinned      INTEGER NOT NULL DEFAULT 0,
  archived    INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE TABLE tasks (
  id         INTEGER PRIMARY KEY,
  uid       TEXT,
  title      TEXT NOT NULL,
  due_date   TEXT,
  done       INTEGER NOT NULL DEFAULT 0,
  repeat     TEXT NOT NULL DEFAULT 'none',
  note       TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE TABLE journal_entries (
  id         INTEGER PRIMARY KEY,
  entry_date TEXT NOT NULL UNIQUE,
  content    TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
-- Schema v18: the fourth conversion target.
CREATE TABLE wallets (
  id         INTEGER PRIMARY KEY,
  uid        TEXT,
  name       TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  kind       TEXT NOT NULL DEFAULT 'cash',
  opening_balance_cents INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE expense_categories (
  id         INTEGER PRIMARY KEY,
  uid        TEXT,
  name       TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);
CREATE TABLE expense_entries (
  id            INTEGER PRIMARY KEY,
  uid           TEXT,
  amount_cents  INTEGER NOT NULL,
  category_id   INTEGER NOT NULL REFERENCES expense_categories(id),
  wallet_id     INTEGER NOT NULL REFERENCES wallets(id),
  entry_date    TEXT NOT NULL,
  note          TEXT NOT NULL DEFAULT '',
  created_at    TEXT NOT NULL
);

-- The sync record a converted note/task also writes (§6.1): its outbox op,
-- the row stamp, and the one identity row the subselects read from. Same
-- shape as schema.rs, trimmed to the columns these statements touch.
CREATE TABLE sync_state (
  id               INTEGER PRIMARY KEY CHECK (id = 1),
  device_id        TEXT NOT NULL CHECK (length(device_id) = 36),
  data_generation  INTEGER NOT NULL DEFAULT 1,
  lamport          INTEGER NOT NULL DEFAULT 0,
  last_seq         INTEGER NOT NULL DEFAULT 0,
  re_pair_required INTEGER NOT NULL DEFAULT 0,
  updated_at       TEXT NOT NULL
);
INSERT INTO sync_state (id, device_id, updated_at)
  VALUES (1, '11111111-1111-4111-8111-111111111111', '2026-10-18T00:00:00Z');

CREATE TABLE sync_outbox (
  id           INTEGER PRIMARY KEY,
  device_id    TEXT NOT NULL,
  seq          INTEGER NOT NULL,
  op_id        TEXT NOT NULL UNIQUE,
  entity_table TEXT NOT NULL,
  entity_uid   TEXT NOT NULL,
  op           TEXT NOT NULL,
  base_counter INTEGER NOT NULL DEFAULT 0,
  counter      INTEGER NOT NULL,
  field_stamps TEXT NOT NULL DEFAULT '{}',
  payload      TEXT NOT NULL DEFAULT '{}',
  created_at   TEXT NOT NULL,
  UNIQUE (device_id, seq)
);

CREATE TABLE sync_tombstones (
  id           INTEGER PRIMARY KEY,
  entity_table TEXT NOT NULL,
  entity_uid   TEXT NOT NULL,
  counter      INTEGER NOT NULL CHECK (counter > 0),
  device_id    TEXT NOT NULL,
  op_id        TEXT NOT NULL,
  deleted_at   TEXT NOT NULL,
  UNIQUE (entity_table, entity_uid)
);

CREATE TABLE sync_row_stamps (
  entity_table TEXT NOT NULL,
  entity_uid   TEXT NOT NULL,
  counter      INTEGER NOT NULL CHECK (counter >= 0),
  device_id    TEXT NOT NULL,
  op_id        TEXT NOT NULL,
  field_stamps TEXT NOT NULL DEFAULT '{}',
  updated_at   TEXT NOT NULL,
  PRIMARY KEY (entity_table, entity_uid)
);
`;

/**
 * A `DataDriver` over `node:sqlite`. `batch` runs its statements in one
 * transaction, which is what the Rust driver does — the atomicity the
 * conversion depends on has to exist here too, or these tests would be
 * testing a weaker guarantee than production gets.
 */
function sqliteDriver(): DataDriver & { db: DatabaseSync } {
  const db = new DatabaseSync(":memory:");
  db.exec(SQLITE_FIXTURE);
  const driver: DataDriver & { db: DatabaseSync } = {
    db,
    async query<T extends Queryable>(sql: string, params: unknown[] = []) {
      const rows = db.prepare(sql).all(...(params as never[]));
      return rows as T[];
    },
    async execute(
      sql: string,
      params: unknown[] = [],
    ): Promise<ExecuteOutcome> {
      const r = db.prepare(sql).run(...(params as never[]));
      return {
        rowsAffected: Number(r.changes),
        lastInsertRowid: Number(r.lastInsertRowid),
      };
    },
    async batch(statements: BatchStatement[]) {
      db.exec("BEGIN");
      try {
        for (const s of statements) {
          db.prepare(s.sql).run(...(s.params as never[]));
        }
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
    async begin() {},
    async commit() {},
    async rollback() {},
    async resetTxn() {},
    async savePhoto() {
      return "photos/2026/10/x.jpg";
    },
    async readPhoto() {
      return new Uint8Array(0);
    },
    async readPhotoThumb() {
      return new Uint8Array(0);
    },
    async savePhotoThumb() {
      return "photos/2026/10/x.thumb.jpg";
    },
    async deletePhoto() {},
    async saveBackupFile() {},
    async saveExportFile() {},
    async saveDbKeyFile() {},
    async safetyBackupCopy() {
      // The import confirm step calls this before it deletes anything
      // These suites never import, so there is nothing to
      // copy and a throw is the honest answer.
      throw new Error("no safety copy in this test driver");
    },
  };
  return driver;
}

function rows<T>(db: DatabaseSync, sql: string): T[] {
  return db.prepare(sql).all() as T[];
}

// ---------------------------------------------------------------------------
// Titles and blocks
// ---------------------------------------------------------------------------

test("a note title is the first line that has something on it", () => {
  assert.equal(inboxTitle("buy milk"), "buy milk");
  assert.equal(inboxTitle("\n\n  \nfirst thought\nsecond"), "first thought");
  assert.equal(inboxTitle("  spaced   out  "), "spaced out");
  // A tab-separated line collapses like any other whitespace.
  assert.equal(inboxTitle("\t\tindented"), "indented");
});

test("a derived title never invents more than the body says", () => {
  const body = `${"x".repeat(400)}\nmore`;
  const title = inboxTitle(body);
  assert.ok(title.length <= 60, `title was ${title.length} characters`);
  assert.ok(title.endsWith("…"), "a capped title says so");
  // And the whole body is still there to be stored as content.
  assert.ok(body.startsWith(title.slice(0, -1)));
});

test("a one-line capture keeps its full text as the title", () => {
  const body = "call the supplier about the 40,000 kyat invoice";
  assert.equal(inboxTitle(body), body);
});

test("the inbox and the notes flow share one journal separator", () => {
  assert.equal(JOURNAL_BLOCK_SEPARATOR, "\n\n---\n\n");
  assert.equal(
    appendJournalBlock("existing", "block"),
    `existing${JOURNAL_BLOCK_SEPARATOR}block`,
  );
});

// ---------------------------------------------------------------------------
// The statements themselves
// ---------------------------------------------------------------------------

test("a conversion is ONE batch: the target, its sync record and the claim", () => {
  for (const target of ["note", "task", "journal"] as const) {
    const statements = convertStatements(7, target, "a thought", "2026-10-18");
    // note/task: insert + clock bump + outbox + stamp + claim. A journal entry
    // is not a synced record, so it is still the upsert and the claim.
    const expected = target === "journal" ? 2 : 5;
    assert.equal(
      statements.length,
      expected,
      `${target}: expected ${expected} statements`,
    );
    const claim = statements.at(-1);
    assert.match(claim?.sql ?? "", /^UPDATE inbox_items/);
    assert.match(claim?.sql ?? "", /converted_type = \?/);
    assert.equal(
      claim?.params?.at(-1),
      7,
      `${target}: the claim names the capture`,
    );
    // Everything that writes the target or its sync record is gated on the
    // same claim. The clock bump is the one unconditional statement: a
    // sequence gap is harmless, and reading the counter here would be stale.
    for (const statement of statements) {
      if (/sync_state/.test(statement.sql)) continue;
      assert.match(
        statement.sql,
        /status = 'open'/,
        `${target}: ungated statement`,
      );
    }
  }
});

test("a note conversion derives the title and keeps the whole body", () => {
  const [insert] = convertStatements(
    1,
    "note",
    "buy milk\nand eggs",
    "2026-10-18",
  );
  assert.equal(insert?.params?.[0], "buy milk");
  assert.equal(insert?.params?.[1], "buy milk\nand eggs");
  // No due date, no repeat, no collection: a capture carries none of that.
  assert.match(insert?.sql ?? "", /SELECT \?, \?, '', NULL, 0, 0/);
});

test("a task conversion infers no date and no recurrence", () => {
  const [insert] = convertStatements(1, "task", "call supplier", "2026-10-18");
  // title, created_at, inbox id — the date column is a literal NULL, not a guess.
  assert.equal(insert?.params?.[0], "call supplier");
  assert.match(String(insert?.params?.[1] ?? ""), /^\d{4}-\d{2}-\d{2}$/);
  assert.match(insert?.sql ?? "", /SELECT \?, NULL, 0, 'none', '', \?/);
});

test("a journal conversion targets one entry date and appends", () => {
  const statements = convertStatements(1, "journal", "a thought", "2026-10-18");
  assert.equal(statements[0]?.params?.[0], "2026-10-18");
  assert.equal(
    statements[0]?.params?.[5],
    JOURNAL_BLOCK_SEPARATOR,
    "the separator is bound, not written into the SQL",
  );
  assert.match(
    statements[0]?.sql ?? "",
    /ON CONFLICT\(entry_date\) DO UPDATE SET/,
  );
  assert.match(statements[0]?.sql ?? "", /journal_entries\.content \|\| \?/);
  // The claim reads the entry's own id rather than the last insert, because an
  // ON CONFLICT update does not move last_insert_rowid().
  assert.match(statements[1]?.sql ?? "", /SELECT id FROM journal_entries/);
});

test("an unknown target is refused rather than guessed at", () => {
  assert.throws(
    () => convertStatements(1, "calendar" as never, "x", "2026-10-18"),
    /Unknown capture target/,
  );
});

// ---------------------------------------------------------------------------
// Against real SQLite
// ---------------------------------------------------------------------------

test("capture stores one open row and refuses a blank one", async () => {
  const repo = createInboxRepo(sqliteDriver());
  const id = await repo.create("  buy milk  ");
  assert.equal(id, 1);
  const open = await repo.listOpen();
  assert.equal(open.length, 1);
  assert.equal(open[0]?.body, "buy milk", "the body is stored trimmed");
  assert.equal(open[0]?.status, "open");
  assert.equal(open[0]?.converted_type, null);
  for (const blank of ["", "   ", "\n\t ", "  \r\n  "]) {
    await assert.rejects(() => repo.create(blank), /Type something/);
  }
  assert.equal((await repo.listOpen()).length, 1, "no blank row was stored");
});

test("a note conversion records the note it created", async () => {
  const driver = sqliteDriver();
  const repo = createInboxRepo(driver);
  const id = await repo.create("buy milk\nand eggs");
  const result = await repo.convert(id, "note");
  assert.equal(result.type, "note");

  const notes = rows<{ id: number; title: string; content: string }>(
    driver.db,
    "SELECT id, title, content FROM notes",
  );
  assert.equal(notes.length, 1);
  assert.equal(notes[0]?.id, result.id);
  assert.equal(notes[0]?.title, "buy milk");
  assert.equal(notes[0]?.content, "buy milk\nand eggs");
  assert.deepEqual(await repo.listOpen(), [], "the capture left the inbox");
});

test("a converted note carries an identity, a create op and a row stamp", async () => {
  const driver = sqliteDriver();
  const repo = createInboxRepo(driver);
  await repo.convert(await repo.create("buy milk"), "note");

  const [note] = rows<{ id: number; uid: string | null }>(
    driver.db,
    "SELECT id, uid FROM notes",
  );
  assert.ok(isUid(note?.uid), `the note carries a uuid, got ${note?.uid}`);

  const ops = rows<{
    entity_table: string;
    entity_uid: string;
    op: string;
    payload: string;
  }>(
    driver.db,
    "SELECT entity_table, entity_uid, op, payload FROM sync_outbox WHERE entity_table = 'notes'",
  );
  assert.equal(ops.length, 1, "one op for the one create");
  assert.equal(ops[0]?.entity_table, "notes");
  assert.equal(ops[0]?.entity_uid, note?.uid);
  assert.equal(ops[0]?.op, "create");
  const payload = JSON.parse(ops[0]?.payload ?? "{}");
  assert.equal(payload.title, "buy milk");
  assert.equal(payload.content, "buy milk");
  assert.equal(payload.collection_uid, null, "no collection, named as such");

  const stamps = rows<{
    entity_table: string;
    entity_uid: string;
    field_stamps: string;
  }>(
    driver.db,
    "SELECT entity_table, entity_uid, field_stamps FROM sync_row_stamps WHERE entity_table = 'notes'",
  );
  assert.equal(stamps.length, 1, "one stamp for the one row");
  assert.equal(stamps[0]?.entity_table, "notes");
  assert.equal(stamps[0]?.entity_uid, note?.uid);
  const fieldStamps = JSON.parse(stamps[0]?.field_stamps ?? "{}");
  assert.ok(fieldStamps.title, "the title field is stamped");
  assert.ok(fieldStamps.content, "the content field is stamped");
});

test("a converted task carries an identity, a create op and a row stamp", async () => {
  const driver = sqliteDriver();
  const repo = createInboxRepo(driver);
  await repo.convert(await repo.create("call supplier"), "task");

  const [task] = rows<{ uid: string | null }>(
    driver.db,
    "SELECT uid FROM tasks",
  );
  assert.ok(isUid(task?.uid), `the task carries a uuid, got ${task?.uid}`);
  const ops = rows<{
    entity_table: string;
    entity_uid: string;
    payload: string;
  }>(
    driver.db,
    "SELECT entity_table, entity_uid, payload FROM sync_outbox WHERE entity_table = 'tasks'",
  );
  assert.equal(ops.length, 1);
  assert.equal(ops[0]?.entity_table, "tasks");
  assert.equal(ops[0]?.entity_uid, task?.uid);
  const payload = JSON.parse(ops[0]?.payload ?? "{}");
  assert.equal(payload.title, "call supplier");
  assert.equal(payload.due_date, null, "no inferred due date");
  assert.equal(payload.repeat, "none");
  assert.equal(
    rows<{ entity_uid: string }>(
      driver.db,
      "SELECT entity_uid FROM sync_row_stamps WHERE entity_table = 'tasks'",
    )[0]?.entity_uid,
    task?.uid,
  );
});

test("a lost race records no op or stamp for the target it did not create", async () => {
  const driver = sqliteDriver();
  const id = 1;
  driver.db
    .prepare(
      "INSERT INTO inbox_items (id, body, status, created_at) VALUES (?, ?, 'open', ?)",
    )
    .run(id, "a thought", "2026-10-18");
  // This caller built its batch while the capture was open…
  const statements = convertStatements(id, "note", "a thought", "2026-10-18");
  // …and another caller converted it before the batch ran. That is the one
  // interleaving the `status = 'open'` guard exists to survive.
  driver.db
    .prepare(
      "UPDATE inbox_items SET status = 'converted', converted_type = 'note', converted_id = 99 WHERE id = ?",
    )
    .run(id);

  await driver.batch(statements);

  assert.equal(
    rows(driver.db, "SELECT id FROM notes").length,
    0,
    "no second note",
  );
  assert.equal(
    rows(driver.db, "SELECT id FROM sync_outbox").length,
    0,
    "no op for a row this device never held",
  );
  assert.equal(
    rows(driver.db, "SELECT * FROM sync_row_stamps").length,
    0,
    "no stamp for a row this device never held",
  );
  assert.equal(
    rows<{ converted_id: number }>(
      driver.db,
      "SELECT converted_id FROM inbox_items",
    )[0]?.converted_id,
    99,
    "the winner's target stands",
  );
});

test("a second conversion of the same capture produces no second target", async () => {
  const driver = sqliteDriver();
  const repo = createInboxRepo(driver);
  const id = await repo.create("buy milk");
  const first = await repo.convert(id, "note");
  const second = await repo.convert(id, "note");
  assert.equal(rows(driver.db, "SELECT id FROM notes").length, 1);
  assert.equal(second.id, first.id, "the retry answers with the first target");

  assert.equal(rows(driver.db, "SELECT id FROM tasks").length, 0);
});

test("two conversions racing produce exactly one target", async () => {
  const driver = sqliteDriver();
  const repo = createInboxRepo(driver);
  const id = await repo.create("buy milk");
  // Both calls read the row as open before either batch runs — the interleaving
  // a double-click produces.
  const [a, b] = await Promise.all([
    repo.convert(id, "note"),
    repo.convert(id, "note"),
  ]);
  assert.equal(rows(driver.db, "SELECT id FROM notes").length, 1);
  assert.equal(a.id, b.id);
  assert.deepEqual(a, b, "both callers are answered with the same target");
});

test("a capture cannot be converted into two different things", async () => {
  const driver = sqliteDriver();
  const repo = createInboxRepo(driver);
  const id = await repo.create("ambiguous thought");
  const [note, task] = await Promise.all([
    repo.convert(id, "note"),
    repo.convert(id, "task"),
  ]);
  assert.equal(
    rows(driver.db, "SELECT id FROM notes").length +
      rows(driver.db, "SELECT id FROM tasks").length,
    1,
  );
  // Both callers get an answer, and both answers name the same target.
  assert.equal(note.id, task.id);
  assert.equal(note.type, task.type);
});

test("a journal conversion appends to today and never overwrites", async () => {
  const driver = sqliteDriver();
  const repo = createInboxRepo(driver);
  const today = new Date();
  const entryDate = [
    today.getFullYear(),
    String(today.getMonth() + 1).padStart(2, "0"),
    String(today.getDate()).padStart(2, "0"),
  ].join("-");
  driver.db
    .prepare(
      "INSERT INTO journal_entries (id, entry_date, content, created_at, updated_at) VALUES (1, ?, 'what I already wrote today', 'x', 'x')",
    )
    .run(entryDate);

  const id = await repo.create("and one more thing");
  const result = await repo.convert(id, "journal");
  assert.equal(result.type, "journal");
  const entries = rows<{ id: number; content: string }>(
    driver.db,
    "SELECT id, content FROM journal_entries",
  );
  assert.equal(entries.length, 1, "still one entry per day");
  assert.equal(
    entries[0]?.id,
    result.id,
    "the claim recorded today's entry id",
  );
  assert.match(
    entries[0]?.content ?? "",
    /^what I already wrote today\n\n---\n\nand one more thing$/,
    "existing text first, then the block",
  );
});

test("two journal captures on the same day both survive", async () => {
  const driver = sqliteDriver();
  const repo = createInboxRepo(driver);
  const a = await repo.create("first thing");
  const b = await repo.create("second thing");
  await repo.convert(a, "journal");
  await repo.convert(b, "journal");
  const entries = rows<{ content: string }>(
    driver.db,
    "SELECT content FROM journal_entries",
  );
  assert.equal(entries.length, 1);
  const content = entries[0]?.content ?? "";
  assert.ok(content.includes("first thing"));
  assert.ok(content.includes("second thing"));
  assert.ok(
    content.indexOf("first thing") < content.indexOf("second thing"),
    "the blocks keep their order",
  );
});

test("a journal conversion on a day with no entry creates just the block", async () => {
  const driver = sqliteDriver();
  const repo = createInboxRepo(driver);
  const id = await repo.create("a quiet day");
  await repo.convert(id, "journal");
  const entries = rows<{ content: string }>(
    driver.db,
    "SELECT content FROM journal_entries",
  );
  assert.equal(entries.length, 1);
  assert.equal(entries[0]?.content, "a quiet day", "no leading separator");
});

test("an archived capture cannot be converted", async () => {
  const driver = sqliteDriver();
  const repo = createInboxRepo(driver);
  const id = await repo.create("put this away");
  await repo.archive(id);
  await assert.rejects(() => repo.convert(id, "note"), /archived/);
  assert.equal(rows(driver.db, "SELECT id FROM notes").length, 0);
});

test("converting a capture that no longer exists is refused", async () => {
  const repo = createInboxRepo(sqliteDriver());
  await assert.rejects(() => repo.convert(404, "note"), /no longer exists/);
});

test("refused conversions carry a translation key, not a bare sentence (D11)", async () => {
  // The inbox page is fully localized, and these refusals are reached exactly
  // on the stale-list and raced-click paths: the key is what the page renders,
  // the English `message` is only the readable fallback the assertions above
  // match on.
  const repo = createInboxRepo(sqliteDriver());
  const id = await repo.create("put this away");
  await repo.archive(id);
  await assert.rejects(
    () => repo.convert(id, "note"),
    (e: unknown) =>
      isMessageKeyError(e) && e.messageKey === "inbox.convertArchived",
  );
  await assert.rejects(
    () => repo.convert(404, "note"),
    (e: unknown) =>
      isMessageKeyError(e) && e.messageKey === "inbox.convertGone",
  );
});

test("a converted capture survives its target being deleted", async () => {
  const driver = sqliteDriver();
  const repo = createInboxRepo(driver);
  const id = await repo.create("buy milk");
  const result = await repo.convert(id, "note");
  driver.db.prepare("DELETE FROM notes WHERE id = ?").run(result.id);

  const converted = await repo.listByStatus("converted");
  assert.equal(converted.length, 1);
  assert.equal(converted[0]?.converted_type, "note");
  assert.equal(
    converted[0]?.converted_id,
    result.id,
    "the reference is historical",
  );
  const live = await repo.liveTargets(converted);
  assert.equal(live.get(targetKey("note", result.id)), false, "unavailable");
  // And it is never silently reconverted by asking again.
  const again = await repo.convert(id, "note");
  assert.deepEqual(again, result, "asking again returns the recorded target");
  assert.equal(rows(driver.db, "SELECT id FROM notes").length, 0);
});

test("liveTargets reports each recorded target across all three tables", async () => {
  const driver = sqliteDriver();
  const repo = createInboxRepo(driver);
  const note = await repo.convert(await repo.create("a"), "note");
  const task = await repo.convert(await repo.create("b"), "task");
  const journal = await repo.convert(await repo.create("c"), "journal");
  const converted = await repo.listByStatus("converted");
  const live = await repo.liveTargets(converted);
  assert.equal(live.get(targetKey("note", note.id)), true);
  assert.equal(live.get(targetKey("task", task.id)), true);
  assert.equal(live.get(targetKey("journal", journal.id)), true);
  driver.db.prepare("DELETE FROM tasks WHERE id = ?").run(task.id);
  const after = await repo.liveTargets(await repo.listByStatus("converted"));
  assert.equal(after.get(targetKey("task", task.id)), false);
  assert.equal(after.get(targetKey("note", note.id)), true);
});

test("a deleted capture is gone from the list", async () => {
  const driver = sqliteDriver();
  const repo = createInboxRepo(driver);
  const id = await repo.create("temporary");
  await repo.deleteItem(id);
  assert.deepEqual(await repo.listOpen(), []);
  // And deleting a converted capture does not touch the target it produced.
  const converted = await repo.convert(await repo.create("kept"), "task");
  await repo.deleteItem(2);
  assert.equal(rows(driver.db, "SELECT id FROM tasks").length, 1);
  assert.equal(
    rows<{ id: number }>(driver.db, "SELECT id FROM tasks")[0]?.id,
    converted.id,
  );
});

// ---------------------------------------------------------------------------
// Through the mock driver: the statements the repository actually issues
// ---------------------------------------------------------------------------

test("the repository sends one batch per conversion", async () => {
  const driver = createMockDriver({
    results: [[openRow()], [convertedRow()]],
  });
  const repo = createInboxRepo(driver);
  await repo.convert(3, "task");
  const batches = driver.callsTo("batch");
  assert.equal(
    batches.length,
    1,
    "the target write and the claim are one batch",
  );
  const statements = first(batches, "batch").args[0] as BatchStatement[];
  const claim = statements.at(-1);
  assert.match(claim?.sql ?? "", /^UPDATE inbox_items/);
  // The insert carries the uid the claim and the op both name.
  const uid = statements[0]?.params?.[2];
  assert.ok(isUid(uid), "the task insert carries a uuid");
  assert.deepEqual(claim?.params, ["task", uid, 3]);
});

test("a converted capture is answered from the row, without writing", async () => {
  const driver = createMockDriver({ results: [[convertedRow()]] });
  const repo = createInboxRepo(driver);
  const result = await repo.convert(9, "note");
  assert.equal(result.type, "task");
  assert.equal(result.id, 42);
  assert.equal(driver.callsTo("batch").length, 0, "a retry must not write");
  assert.equal(driver.callsTo("execute").length, 0);
});

test("a batch that did not convert the capture is reported, not swallowed", async () => {
  const driver = createMockDriver({ results: [[openRow()], [openRow()]] });
  const repo = createInboxRepo(driver);
  await assert.rejects(() => repo.convert(4, "note"), /not converted/);
});

test("an expense conversion writes the entry and claims the capture in one batch", async () => {
  const driver = sqliteDriver();
  const repo = createInboxRepo(driver);
  driver.db
    .prepare(
      "INSERT INTO wallets (name, created_at) VALUES ('Cash', '2026-12-03')",
    )
    .run();
  driver.db
    .prepare(
      "INSERT INTO expense_categories (name, created_at) VALUES ('Food', '2026-12-03')",
    )
    .run();
  const id = await repo.create("tea 5000");

  const first = await repo.convertExpense(id, {
    amountCents: 5000,
    categoryId: 1,
    walletId: 1,
    entryDate: "2026-12-03",
    note: "tea",
  });
  assert.deepEqual(first, { type: "expense", id: 1 });

  const entry = driver.db
    .prepare("SELECT amount_cents, note, uid FROM expense_entries")
    .get() as { amount_cents: number; note: string; uid: string };
  assert.equal(entry.amount_cents, 5000);
  assert.equal(entry.note, "tea");
  assert.ok(entry.uid);

  const capture = driver.db
    .prepare("SELECT status, converted_type, converted_id FROM inbox_items")
    .get() as {
    status: string;
    converted_type: string;
    converted_id: number;
  };
  assert.equal(capture.status, "converted");
  assert.equal(capture.converted_type, "expense");
  assert.equal(capture.converted_id, 1);

  // Retry answers with the recorded row instead of writing a second one.
  assert.deepEqual(
    await repo.convertExpense(id, {
      amountCents: 9999,
      categoryId: 1,
      walletId: 1,
      entryDate: "2026-12-03",
      note: "again",
    }),
    { type: "expense", id: 1 },
  );
  const count = driver.db
    .prepare("SELECT count(*) AS n FROM expense_entries")
    .get() as { n: number };
  assert.equal(count.n, 1);
});

test("the conversion's sync payload carries status and type, never a local row id", async () => {
  const driver = sqliteDriver();
  const repo = createInboxRepo(driver);
  driver.db
    .prepare(
      "INSERT INTO wallets (name, created_at) VALUES ('Cash', '2026-12-03')",
    )
    .run();
  driver.db
    .prepare(
      "INSERT INTO expense_categories (name, created_at) VALUES ('Food', '2026-12-03')",
    )
    .run();
  const id = await repo.create("tea 5000");
  await repo.convertExpense(id, {
    amountCents: 5000,
    categoryId: 1,
    walletId: 1,
    entryDate: "2026-12-03",
    note: "tea",
  });

  const ops = driver.db
    .prepare(
      "SELECT entity_table, op, payload FROM sync_outbox WHERE entity_table = 'inbox_items'",
    )
    .all() as { entity_table: string; op: string; payload: string }[];
  const converted = ops.filter((op) => op.op === "update");
  assert.equal(converted.length, 1, "one conversion op, not one per retry");
  const payload = JSON.parse(converted[0]?.payload ?? "{}") as Record<
    string,
    unknown
  >;
  assert.equal(payload.status, "converted");
  assert.equal(payload.converted_type, "expense");
  assert.equal(
    "converted_id" in payload,
    false,
    "protocol v2: converted_id is a local row id and stays on this device",
  );
});

function openRow(): InboxRow {
  return {
    id: 4,
    uid: null,
    body: "a thought",
    status: "open",
    converted_type: null,
    converted_id: null,
    created_at: "2026-10-18",
  };
}

function convertedRow(): InboxRow {
  return {
    id: 9,
    uid: null,
    body: "a thought",
    status: "converted",
    converted_type: "task",
    converted_id: 42,
    created_at: "2026-10-18",
  };
}

// ---------------------------------------------------------------------------
// A voice note is a capture too (Batch 7)
// ---------------------------------------------------------------------------

/** `photo_refs` as schema v5 makes it — the link a clip and a page share. */
const PHOTO_REFS = `
CREATE TABLE photo_refs (
  id INTEGER PRIMARY KEY,
  photo_id INTEGER NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id INTEGER NOT NULL,
  UNIQUE (photo_id, entity_type, entity_id)
);
`;

test("a recording's words become the capture, and the capture converts", async () => {
  const driver = sqliteDriver();
  driver.db.exec(PHOTO_REFS);
  const repo = createInboxRepo(driver);
  const capture = await voiceCaptureToInbox(repo, [41, 42], {
    transcript: "  Call the clinic before noon  ",
    fallback: "a recording",
  });
  const waiting = rows<{ id: number; body: string; status: string }>(
    driver.db,
    "SELECT id, body, status FROM inbox_items",
  );
  assert.equal(waiting.length, 1);
  assert.equal(waiting[0]?.id, capture.inboxId);
  assert.equal(waiting[0]?.body, "Call the clinic before noon");
  assert.equal(waiting[0]?.status, "open", "it waits for the user to decide");

  const target = await convertVoiceCapture(driver, repo, capture);
  assert.equal(target.type, "note");
  const note = rows<{ id: number; content: string }>(
    driver.db,
    "SELECT id, content FROM notes",
  );
  assert.equal(note.length, 1);
  assert.equal(note[0]?.id, target.id);
  assert.equal(note[0]?.content, "Call the clinic before noon");

  const refs = rows<{
    photo_id: number;
    entity_type: string;
    entity_id: number;
  }>(
    driver.db,
    "SELECT photo_id, entity_type, entity_id FROM photo_refs ORDER BY photo_id",
  );
  assert.deepEqual(
    refs.map((row) => [
      Number(row.photo_id),
      row.entity_type,
      Number(row.entity_id),
    ]),
    [
      [41, "note", target.id],
      [42, "note", target.id],
    ],
    "the sound follows the words to the note the capture made",
  );
});

test("a second conversion answers with the same note and adds no second link", async () => {
  const driver = sqliteDriver();
  driver.db.exec(PHOTO_REFS);
  const repo = createInboxRepo(driver);
  const capture = await voiceCaptureToInbox(repo, [7], {
    transcript: "buy milk",
    fallback: "a recording",
  });
  const first = await convertVoiceCapture(driver, repo, capture);
  const again = await convertVoiceCapture(driver, repo, capture);
  assert.equal(again.id, first.id);
  assert.equal(
    rows<{ id: number }>(driver.db, "SELECT id FROM notes").length,
    1,
    "one capture, one note",
  );
  assert.equal(
    rows<{ id: number }>(driver.db, "SELECT id FROM photo_refs").length,
    1,
    "the retry re-attaches nothing",
  );
});

test("a recording with no words still becomes a readable capture", async () => {
  const driver = sqliteDriver();
  driver.db.exec(PHOTO_REFS);
  const repo = createInboxRepo(driver);
  const fallback = "A recording is kept with this note.";
  assert.equal(voiceCaptureBody("   ", fallback), fallback);
  assert.equal(voiceCaptureBody("heard words", fallback), "heard words");
  const capture = await voiceCaptureToInbox(repo, [5], {
    transcript: "",
    fallback,
  });
  const waiting = rows<{ body: string }>(
    driver.db,
    "SELECT body FROM inbox_items",
  );
  assert.equal(waiting[0]?.body, fallback);
  await convertVoiceCapture(driver, repo, capture);
  const note = rows<{ content: string }>(
    driver.db,
    "SELECT content FROM notes",
  );
  assert.equal(note[0]?.content, fallback);
});

test("the attach statements are the refs' own idempotent insert", () => {
  const statements = attachVoiceToNoteStatements([3, 4], 9);
  assert.equal(statements.length, 2);
  for (const statement of statements) {
    assert.ok(statement.sql.includes("INSERT OR IGNORE INTO photo_refs"));
    assert.ok(
      statement.sql.includes("'note'"),
      "a clip is a note's attachment",
    );
  }
  assert.deepEqual(statements[0]?.params, [3, 9]);
  assert.deepEqual(attachVoiceToNoteStatements([], 9), []);
});

test("an archived capture can be brought back to open", async () => {
  const repo = createInboxRepo(sqliteDriver());
  const id = await repo.create("later");
  await repo.archive(id);
  await repo.unarchive(id);
  assert.equal((await repo.listOpen()).length, 1);
  assert.equal((await repo.listByStatus("archived")).length, 0);
});
