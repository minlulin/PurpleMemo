// Saved searches: the repository's round-trip.
//
// A saved filter is user data, so the test is against real SQLite, not a mock:
// the row, the outbox op and the row stamp are written in one batch, and the
// table's CHECK constraints are part of what "saved" means.

import { strict as assert } from "node:assert";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type {
  BatchStatement,
  DataDriver,
  ExecuteOutcome,
  Queryable,
} from "../data/driver.ts";
import {
  createSavedFiltersRepo,
  MAX_SAVED_FILTER_NAME,
  normalizeSavedFilter,
  savedFilterFromRow,
} from "./savedFilters.ts";

const SQLITE_FIXTURE = `
CREATE TABLE saved_filters (
  uid              TEXT PRIMARY KEY,
  name             TEXT NOT NULL
                   CHECK (length(trim(name, char(9)||char(10)||char(11)||char(12)||char(13)||' ')) > 0),
  query            TEXT NOT NULL DEFAULT '',
  entity_type      TEXT NOT NULL DEFAULT 'all'
                   CHECK (entity_type IN ('all', 'note', 'task', 'contact', 'journal', 'memory', 'job', 'payable', 'loan', 'shopping_item')),
  since            TEXT NOT NULL DEFAULT '',
  until            TEXT NOT NULL DEFAULT '',
  include_inactive INTEGER NOT NULL DEFAULT 0 CHECK (include_inactive IN (0, 1)),
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);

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

function sqliteDriver(): DataDriver & { db: DatabaseSync } {
  const db = new DatabaseSync(":memory:");
  db.exec(SQLITE_FIXTURE);
  return {
    db,
    async query<T extends Queryable>(sql: string, params: unknown[] = []) {
      return db.prepare(sql).all(...(params as never[])) as T[];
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
        for (const statement of statements) {
          db.prepare(statement.sql).run(...(statement.params as never[]));
        }
        db.exec("COMMIT");
      } catch (reason) {
        db.exec("ROLLBACK");
        throw reason;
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
      throw new Error("no safety copy in this test driver");
    },
  };
}

function rows<T>(db: DatabaseSync, sql: string, params: unknown[] = []): T[] {
  return db.prepare(sql).all(...(params as never[])) as T[];
}

test("a saved search round-trips with its query, bounds and inactive switch", async () => {
  const driver = sqliteDriver();
  const repo = createSavedFiltersRepo(driver);
  const uid = await repo.create({
    name: "  Home   repairs ",
    query: " tag:home before:2026-12-31 ",
    entityType: "note",
    since: "2026-01-01",
    until: "2026-12-31",
    includeInactive: true,
  });

  const listed = await repo.list();
  assert.equal(listed.length, 1);
  assert.deepEqual(listed[0], {
    uid,
    name: "Home repairs",
    query: "tag:home before:2026-12-31",
    entityType: "note",
    since: "2026-01-01",
    until: "2026-12-31",
    includeInactive: true,
  });
});

test("the create is one batch: the row, its outbox op and its stamp", async () => {
  const driver = sqliteDriver();
  const repo = createSavedFiltersRepo(driver);
  const uid = await repo.create({
    name: "Milk",
    query: "milk",
    entityType: "all",
    since: "",
    until: "",
    includeInactive: false,
  });

  const outbox = rows<{ entity_table: string; entity_uid: string; op: string }>(
    driver.db,
    "SELECT entity_table, entity_uid, op FROM sync_outbox",
  ).map((row) => ({ ...row }));
  assert.deepEqual(outbox, [
    { entity_table: "saved_filters", entity_uid: uid, op: "create" },
  ]);
  const stamps = rows<{ entity_table: string; entity_uid: string }>(
    driver.db,
    "SELECT entity_table, entity_uid FROM sync_row_stamps",
  ).map((row) => ({ ...row }));
  assert.deepEqual(stamps, [
    { entity_table: "saved_filters", entity_uid: uid },
  ]);
});

test("rename changes the name only and records an update", async () => {
  const driver = sqliteDriver();
  const repo = createSavedFiltersRepo(driver);
  const uid = await repo.create({
    name: "Old",
    query: "tag:work",
    entityType: "task",
    since: "",
    until: "",
    includeInactive: false,
  });

  await repo.rename(uid, "  New   name ");
  const listed = await repo.list();
  assert.equal(listed[0]?.name, "New name");
  assert.equal(listed[0]?.query, "tag:work");
  assert.equal(listed[0]?.entityType, "task");

  const ops = rows<{ op: string }>(
    driver.db,
    "SELECT op FROM sync_outbox ORDER BY id",
  ).map((row) => row.op);
  assert.deepEqual(ops, ["create", "update"]);
});

test("delete removes the row and records a tombstone", async () => {
  const driver = sqliteDriver();
  const repo = createSavedFiltersRepo(driver);
  const uid = await repo.create({
    name: "Temporary",
    query: "temp",
    entityType: "all",
    since: "",
    until: "",
    includeInactive: false,
  });

  await repo.remove(uid);
  assert.deepEqual(await repo.list(), []);
  const tombstones = rows<{ entity_table: string; entity_uid: string }>(
    driver.db,
    "SELECT entity_table, entity_uid FROM sync_tombstones",
  ).map((row) => ({ ...row }));
  assert.deepEqual(tombstones, [
    { entity_table: "saved_filters", entity_uid: uid },
  ]);
});

test("saved searches are listed by name, not by insertion order", async () => {
  const driver = sqliteDriver();
  const repo = createSavedFiltersRepo(driver);
  for (const name of ["zebra", "Apple", "mango"]) {
    await repo.create({
      name,
      query: name,
      entityType: "all",
      since: "",
      until: "",
      includeInactive: false,
    });
  }
  assert.deepEqual(
    (await repo.list()).map((filter) => filter.name),
    ["Apple", "mango", "zebra"],
  );
});

test("a name is required, trimmed and capped", () => {
  assert.throws(
    () =>
      normalizeSavedFilter({
        name: "   ",
        query: "x",
        entityType: "all",
        since: "",
        until: "",
        includeInactive: false,
      }),
    /needs a name/,
  );
  assert.throws(
    () =>
      normalizeSavedFilter({
        name: "x".repeat(MAX_SAVED_FILTER_NAME + 1),
        query: "x",
        entityType: "all",
        since: "",
        until: "",
        includeInactive: false,
      }),
    /at most/,
  );
  assert.throws(
    () =>
      normalizeSavedFilter({
        name: "ok",
        query: "   ",
        entityType: "all",
        since: "",
        until: "",
        includeInactive: false,
      }),
    /something to search for/,
  );
  assert.throws(
    () =>
      normalizeSavedFilter({
        name: "ok",
        query: "x",
        entityType: "all",
        since: "2026-12-31",
        until: "2026-01-01",
        includeInactive: false,
      }),
    /end before it starts/,
  );
});

test("an unknown stored type reads as all instead of crashing the bar", () => {
  const filter = savedFilterFromRow({
    uid: "u",
    name: "n",
    query: "q",
    entity_type: "from-a-newer-build",
    since: "",
    until: "",
    include_inactive: 0,
    created_at: "2026-01-01T00:00",
    updated_at: "2026-01-01T00:00",
  });
  assert.equal(filter.entityType, "all");
});
