import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import type { DataDriver } from "../data/driver.ts";
import { createMockDriver } from "../data/mock-driver.ts";
import {
  birthdayLabel,
  contactInitial,
  createContactsRepo,
  normalizeMonthDay,
  upcomingBirthday,
} from "./contacts.ts";
import { formatBirthday } from "./format.ts";
import { createTrashRepo } from "./trash.ts";

test("upcomingBirthday: within the window, same year", () => {
  assert.equal(upcomingBirthday("1990-10-20", "2026-10-10", 14), true);
  assert.equal(
    upcomingBirthday("1990-10-24", "2026-10-10", 14),
    true,
    "exactly 14 days",
  );
  assert.equal(
    upcomingBirthday("1990-10-25", "2026-10-10", 14),
    false,
    "15 days out",
  );
});

test("upcomingBirthday: today counts", () => {
  assert.equal(upcomingBirthday("1990-10-10", "2026-10-10", 14), true);
});

test("upcomingBirthday: already passed this year does not count", () => {
  assert.equal(upcomingBirthday("1990-10-01", "2026-10-10", 14), false);
});

test("upcomingBirthday: month-day birthdays (no year) match by MM-DD", () => {
  assert.equal(upcomingBirthday("10-20", "2026-10-10", 14), true);
  assert.equal(upcomingBirthday("10-01", "2026-10-10", 14), false);
});

test("upcomingBirthday: wraps the year boundary (Dec -> Jan)", () => {
  assert.equal(upcomingBirthday("1990-01-05", "2026-12-30", 14), true);
  assert.equal(upcomingBirthday("01-05", "2026-12-30", 14), true);
  assert.equal(upcomingBirthday("1990-02-01", "2026-12-30", 14), false);
});

test("upcomingBirthday: today counts as upcoming", () => {
  assert.equal(upcomingBirthday("1990-10-10", "2026-10-10", 14), true);
});

test("setPrimaryChannel rejects a channel from another contact", async () => {
  const driver = createMockDriver({
    results: [
      [
        /* no rows: wrong contact */
      ],
    ],
  });
  const contacts = createContactsRepo(driver);
  await assert.rejects(
    contacts.setPrimaryChannel(1, 99),
    /does not belong to contact/,
  );
  assert.equal(driver.callsTo("batch").length, 0);
});

test("setPrimaryChannel scopes both updates to the contact", async () => {
  const driver = createMockDriver({ results: [[{ id: 7 }]] });
  const contacts = createContactsRepo(driver);
  await contacts.setPrimaryChannel(1, 7);
  const batch = driver.callsTo("batch")[0]?.args[0] as {
    sql: string;
    params: unknown[];
  }[];
  assert.equal(batch.length, 2);
  assert.match(batch[0]?.sql ?? "", /WHERE contact_id = \?/);
  assert.match(batch[1]?.sql ?? "", /WHERE id = \? AND contact_id = \?/);
});

test("addChannel: a non-primary add is one execute and answers with its rowid (J2)", async () => {
  const driver = createMockDriver();
  const contacts = createContactsRepo(driver);
  const id = await contacts.addChannel({
    contactId: 3,
    kind: "phone",
    value: "09123",
    isPrimary: false,
  });
  // The id must come from the SAME IPC that inserted the row: a second call
  // reading `last_insert_rowid()` could observe any other writer's insert —
  // that value is per-connection and moves on every insert (J2).
  const calls = driver.calls.map((call) => call.method);
  assert.deepEqual(
    calls,
    ["execute"],
    "exactly one IPC, with no read before or after it",
  );
  const args = driver.callsTo("execute")[0]?.args as [string, unknown[]];
  const [sql, params] = args;
  assert.match(sql, /INSERT INTO contact_channels/);
  // sort_order is computed inside the insert itself, so the add cannot race
  // another add that reads the same MAX first.
  assert.match(sql, /IFNULL\(MAX\(sort_order\), -1\) \+ 1/);
  assert.match(sql, /WHERE contact_id = \?/);
  assert.deepEqual(params, [3, "phone", "09123", 3]);
  // The mock's `execute` returns the row's rowid — that IS the answer now.
  assert.equal(id, 1);
});

test("addChannel: a primary add demotes and inserts in one batch, id read back contact-scoped (J2)", async () => {
  const driver = createMockDriver({ results: [[{ id: 12 }]] });
  const contacts = createContactsRepo(driver);
  const id = await contacts.addChannel({
    contactId: 3,
    kind: "phone",
    value: "09123",
    isPrimary: true,
  });
  assert.equal(
    driver.callsTo("execute").length,
    0,
    "the demote + insert must stay one batch — a demote after the insert would demote the new row",
  );
  const batch = driver.callsTo("batch")[0]?.args[0] as {
    sql: string;
    params: unknown[];
  }[];
  assert.equal(batch.length, 2);
  assert.match(
    batch[0]?.sql ?? "",
    /UPDATE contact_channels SET is_primary = 0 WHERE contact_id = \?/,
  );
  assert.match(batch[1]?.sql ?? "", /INSERT INTO contact_channels/);
  assert.match(batch[1]?.sql ?? "", /IFNULL\(MAX\(sort_order\), -1\) \+ 1/);
  // The id comes back scoped to this contact — never connection-global
  // `last_insert_rowid()`, whose value any other writer's insert moves.
  const queryArgs = driver.callsTo("query")[0]?.args as [string, unknown[]];
  const [sql, params] = queryArgs;
  assert.match(
    sql,
    /SELECT MAX\(id\) AS id FROM contact_channels WHERE contact_id = \?/,
  );
  assert.deepEqual(params, [3]);
  assert.equal(id, 12);
});

test("contacts.ts never reads connection-global last_insert_rowid (J2)", () => {
  // The race the fix removes: a cross-IPC `SELECT last_insert_rowid()` sees
  // whichever insert happened last on the connection, not whichever insert
  // this call made. Both add paths now take the id from their own write.
  // (The phrase still appears in `addChannel`'s JSDoc, explaining what was
  // removed — so the pin matches the SQL form, not the words.)
  const src = readFileSync(new URL("./contacts.ts", import.meta.url), "utf8");
  assert.doesNotMatch(
    src,
    /SELECT last_insert_rowid/,
    "the id must come from the insert itself, not a second IPC",
  );
});

test("birthdayLabel: full date includes the year, month-day does not", () => {
  assert.equal(birthdayLabel("1990-10-20"), "Oct 20, 1990");
  assert.equal(birthdayLabel("10-20"), "Oct 20");
});

test("birthdayLabel: invalid input degrades instead of throwing", () => {
  assert.equal(birthdayLabel(""), "");
  assert.equal(birthdayLabel("13-40"), "?? 40");
  assert.equal(birthdayLabel("13-40", "my"), "?? 40");
  assert.ok(birthdayLabel("1990-10-20", "my").includes("1990"));
  assert.ok(birthdayLabel("02-29", "my").includes("29"));
});

test("contactInitial: keeps Burmese extended grapheme clusters and emoji intact", () => {
  assert.equal(contactInitial("Mary Jones"), "M");
  assert.equal(contactInitial("  aye chan "), "A");
  assert.equal(contactInitial("သီတာ"), "သီ");
  assert.equal(contactInitial("ဖြိုး"), "ဖြို");
  assert.equal(contactInitial("မေ"), "မေ");
  assert.equal(contactInitial("ဦးအောင်"), "ဦ");
  assert.equal(contactInitial("🏠 Home"), "🏠");
  assert.equal(contactInitial("   "), "?");
});

test("normalizeMonthDay: pads and accepts / or - separators", () => {
  assert.equal(normalizeMonthDay("1-5"), "01-05");
  assert.equal(normalizeMonthDay("01/05"), "01-05");
  assert.equal(normalizeMonthDay("12-31"), "12-31");
});

test("normalizeMonthDay: rejects impossible or malformed values", () => {
  assert.equal(normalizeMonthDay("00-10"), null);
  assert.equal(normalizeMonthDay("13-01"), null);
  assert.equal(normalizeMonthDay("02-30"), null);
  assert.equal(normalizeMonthDay("abc"), null);
  assert.equal(normalizeMonthDay(""), null);
});

test("searchContactsIn: one LIKE per searched field and a bounded read", async () => {
  // The directory search moved into SQL so a paged list can still search the
  // whole table (audit M8). This pins the shape the page relies on: the three
  // fields it used to filter in memory, one lowered pattern, and the LIMIT the
  // page passes.
  const calls: { sql: string; params?: unknown[] }[] = [];
  const base = createMockDriver({ results: [[{ id: 1 }]] });
  const runQuery = base.query;
  const driver: DataDriver = {
    ...base,
    query: (async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      return runQuery(sql, params);
    }) as DataDriver["query"],
  };
  const repo = createContactsRepo(driver);
  const rows = await repo.searchContactsIn("  MAIN ", 25);
  assert.deepEqual(rows, [{ id: 1 }]);
  const call = calls.at(0);
  assert.ok(call, "the search must read through the driver");
  assert.match(call.sql, /lower\(name\) LIKE \?/);
  assert.match(call.sql, /lower\(address\) LIKE \?/);
  assert.match(call.sql, /lower\(notes\) LIKE \?/);
  assert.match(call.sql, /ORDER BY name, id LIMIT \?$/);
  assert.deepEqual(call.params, ["%main%", "%main%", "%main%", 25]);
});

// `birthdayLabel` grew a second implementation, so the
// Contacts list and the Memories card printed different labels for the same
// row. It delegates to `formatBirthday` now — this pins that they agree, and
// keeps a future "small tweak" here from forking them again.
test("birthdayLabel and formatBirthday agree on every valid birthday", () => {
  for (const birthday of ["1990-10-20", "10-20", "02-29", "2000-01-01"]) {
    for (const locale of ["en", "my"] as const) {
      assert.equal(
        birthdayLabel(birthday, locale),
        formatBirthday(locale, birthday),
        `${birthday} / ${locale}`,
      );
    }
  }
  // Only unparseable input may differ: the list wants a placeholder, the
  // formatter echoes what it was given.
  assert.equal(birthdayLabel("13-40"), "?? 40");
  assert.equal(formatBirthday("en", "13-40"), "13-40");
});

// Merge + bulk trash run against real SQLite: "the loser is in Trash whole
// and the survivor gained its facts" is a property of the writes, which a
// recording mock cannot prove.
import { DatabaseSync } from "node:sqlite";
import type {
  BatchStatement,
  ExecuteOutcome,
  Queryable,
} from "../data/driver.ts";

function mergeFixture() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
CREATE TABLE contacts (id INTEGER PRIMARY KEY, name TEXT NOT NULL,
  address TEXT NOT NULL DEFAULT '', birthday TEXT, notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL, org TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '', nickname TEXT NOT NULL DEFAULT '',
  photo TEXT NOT NULL DEFAULT '');
CREATE TABLE contact_channels (id INTEGER PRIMARY KEY,
  contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, value TEXT NOT NULL,
  is_primary INTEGER NOT NULL DEFAULT 0, sort_order INTEGER NOT NULL DEFAULT 0);
CREATE TABLE contact_tags (id INTEGER PRIMARY KEY,
  contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  tag TEXT NOT NULL, UNIQUE (contact_id, tag));
CREATE TABLE links (id INTEGER PRIMARY KEY, kind TEXT NOT NULL DEFAULT 'related',
  type_a TEXT NOT NULL, id_a INTEGER NOT NULL, type_b TEXT NOT NULL,
  id_b INTEGER NOT NULL, created_at TEXT NOT NULL,
  CHECK (NOT (type_a = type_b AND id_a = id_b)),
  CHECK (type_a < type_b OR (type_a = type_b AND id_a < id_b)),
  UNIQUE (kind, type_a, id_a, type_b, id_b));
CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT NOT NULL DEFAULT '');
CREATE TABLE tasks (id INTEGER PRIMARY KEY, title TEXT NOT NULL DEFAULT '');
CREATE TABLE trash_items (id INTEGER PRIMARY KEY, entity_type TEXT NOT NULL,
  entity_id INTEGER NOT NULL, snapshot TEXT NOT NULL,
  deleted_at TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE inbox_items (id INTEGER PRIMARY KEY, converted_type TEXT,
  converted_id INTEGER);
INSERT INTO contacts (id, name, notes, created_at) VALUES
  (1, 'Aung Aung', 'first note', '2026-01-01'),
  (2, 'Aung Aung', 'second note', '2026-01-02'),
  (3, 'Other', '', '2026-01-03');
UPDATE contacts SET address = 'Yangon', org = 'Shop' WHERE id = 2;
INSERT INTO contact_channels (contact_id, kind, value, is_primary, sort_order) VALUES
  (1, 'phone', '09111', 1, 0),
  (2, 'phone', '09111', 1, 0),
  (2, 'phone', '09222', 0, 1),
  (2, 'email', 'a@mail.com', 0, 2);
INSERT INTO contact_tags (contact_id, tag) VALUES (1, 'family'), (2, 'vip'), (2, 'family');
INSERT INTO notes (id, title) VALUES (9, 'linked');
INSERT INTO links (kind, type_a, id_a, type_b, id_b, created_at)
  VALUES ('related', 'contact', 2, 'note', 9, '2026-01-01');
`);
  const driver = {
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
        for (const s of statements)
          db.prepare(s.sql).run(...(s.params as never[]));
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
  } as unknown as DataDriver & { db: DatabaseSync };
  return driver;
}

test("mergeContacts unions facts onto the survivor and trashes the loser whole", async () => {
  const driver = mergeFixture();
  const repo = createContactsRepo(driver);
  await repo.mergeContacts(1, 2);
  const survivor = await repo.getContact(1);
  assert.equal(survivor?.address, "Yangon");
  assert.equal(survivor?.org, "Shop");
  assert.equal(survivor?.notes, "first note\nsecond note");
  assert.equal(await repo.getContact(2), undefined);
  const channels = await repo.listChannels(1);
  assert.deepEqual(
    channels.map((c) => c.value),
    ["09111", "09222", "a@mail.com"],
  );
  assert.equal(channels.filter((c) => c.is_primary === 1).length, 1);
  assert.deepEqual(await repo.listTags(1), ["family", "vip"]);
  const links = driver.db
    .prepare("SELECT type_a, id_a, type_b, id_b FROM links")
    .all() as { type_a: string; id_a: number; type_b: string; id_b: number }[];
  assert.deepEqual(
    links.map((l) => ({ ...l })),
    [{ type_a: "contact", id_a: 1, type_b: "note", id_b: 9 }],
  );
  const trash = driver.db
    .prepare("SELECT entity_id, snapshot FROM trash_items")
    .all() as { entity_id: number; snapshot: string }[];
  assert.equal(trash.length, 1);
  assert.equal(trash[0]?.entity_id, 2);
  assert.match(trash[0]?.snapshot ?? "", /09222/);
});

test("mergeContacts rolls back every change when the batch fails", async () => {
  const driver = mergeFixture();
  // Fail after the Trash snapshot, the survivor update, and the channel copies
  // have all run inside the same batch: the tag insert is the trigger point.
  driver.db.exec(`
    CREATE TRIGGER fail_merge_tag BEFORE INSERT ON contact_tags
    WHEN NEW.tag = 'vip'
    BEGIN SELECT RAISE(ABORT, 'injected merge failure'); END;
  `);
  const repo = createContactsRepo(driver);

  await assert.rejects(
    () => repo.mergeContacts(1, 2),
    /injected merge failure/,
  );

  const survivor = await repo.getContact(1);
  assert.equal(survivor?.notes, "first note", "survivor notes must roll back");
  assert.equal(survivor?.address, "", "survivor address must roll back");
  const loser = await repo.getContact(2);
  assert.equal(loser?.notes, "second note", "loser must still be live");
  assert.equal(loser?.address, "Yangon");
  assert.deepEqual(
    (await repo.listChannels(1)).map((channel) => channel.value),
    ["09111"],
  );
  assert.deepEqual(await repo.listTags(1), ["family"]);
  const links = driver.db.prepare("SELECT type_a, id_a FROM links").all();
  assert.deepEqual(
    links.map((link) => ({ ...link })),
    [{ type_a: "contact", id_a: 2 }],
  );
  const trash = driver.db
    .prepare("SELECT COUNT(*) AS n FROM trash_items")
    .get() as { n: number };
  assert.equal(trash.n, 0, "no Trash snapshot may survive a failed merge");
});

test("restoring a merged-away contact does not undo the merge", async () => {
  const driver = mergeFixture();
  const repo = createContactsRepo(driver);
  const trash = createTrashRepo(driver);
  await repo.mergeContacts(1, 2);

  const item = (await trash.list())[0];
  assert.ok(item, "the loser is in Trash");
  await trash.restore(item.id);

  const survivor = await repo.getContact(1);
  assert.equal(
    survivor?.notes,
    "first note\nsecond note",
    "restore leaves the survivor merged",
  );
  assert.deepEqual(
    (await repo.listChannels(1)).map((channel) => channel.value),
    ["09111", "09222", "a@mail.com"],
  );

  const restored = (await repo.listContacts()).find(
    (contact) => contact.notes === "second note",
  );
  assert.ok(restored, "the loser comes back as its own contact");
  assert.deepEqual(
    (await repo.listChannels(restored.id)).map((channel) => channel.value),
    ["09111", "09222", "a@mail.com"],
  );
  assert.deepEqual(await repo.listTags(restored.id), ["family", "vip"]);

  const links = driver.db
    .prepare(
      "SELECT id_a FROM links WHERE type_a = 'contact' AND type_b = 'note' ORDER BY id_a",
    )
    .all() as { id_a: number }[];
  assert.equal(links.length, 2, "both contacts keep a link to the note");
});

test("mergeContacts promotes a matching survivor channel from a loser primary", async () => {
  const driver = mergeFixture();
  driver.db.exec(
    "UPDATE contact_channels SET is_primary = 0 WHERE contact_id = 1",
  );
  const repo = createContactsRepo(driver);
  await repo.mergeContacts(1, 2);

  const channels = await repo.listChannels(1);
  assert.deepEqual(
    channels.map((channel) => channel.value),
    ["09111", "09222", "a@mail.com"],
  );
  const primary = channels.filter((channel) => channel.is_primary === 1);
  assert.deepEqual(
    primary.map((channel) => channel.value),
    ["09111"],
    "the existing duplicate channel takes the loser's primary flag",
  );
});

test("deleteContacts trashes each selected contact once", async () => {
  const driver = mergeFixture();
  const repo = createContactsRepo(driver);
  await repo.deleteContacts([1, 3, 1]);
  assert.deepEqual(
    (await repo.listContacts()).map((c) => c.id),
    [2],
  );
  const count = driver.db
    .prepare("SELECT COUNT(*) AS n FROM trash_items")
    .get() as { n: number };
  assert.equal(count.n, 2);
});

function addFourthContact(driver: ReturnType<typeof mergeFixture>) {
  driver.db.exec(`
INSERT INTO contacts (id, name, address, birthday, notes, created_at, org, title, nickname, photo)
  VALUES (4, 'Aung Aung', '', '1990-05-05', 'third note', '2026-01-04', '', '', '', '');
INSERT INTO contact_channels (contact_id, kind, value, is_primary, sort_order) VALUES
  (4, 'phone', '09 111', 0, 0),
  (4, 'phone', '09333', 0, 1);
INSERT INTO contact_tags (contact_id, tag) VALUES (4, 'work');
INSERT INTO notes (id, title) VALUES (10, 'linked two');
INSERT INTO links (kind, type_a, id_a, type_b, id_b, created_at) VALUES
  ('related', 'contact', 4, 'note', 10, '2026-01-02'),
  ('related', 'contact', 2, 'contact', 4, '2026-01-03');
`);
}

test("mergeContacts merges a three-contact duplicate group into the survivor", async () => {
  const driver = mergeFixture();
  addFourthContact(driver);
  const repo = createContactsRepo(driver);
  await repo.mergeContacts(1, [2, 4]);

  const survivor = await repo.getContact(1);
  assert.equal(survivor?.address, "Yangon");
  assert.equal(survivor?.birthday, "1990-05-05");
  assert.equal(survivor?.notes, "first note\nsecond note\nthird note");
  assert.equal(await repo.getContact(2), undefined);
  assert.equal(await repo.getContact(4), undefined);

  const channels = await repo.listChannels(1);
  assert.deepEqual(
    channels.map((c) => c.value),
    ["09111", "09222", "a@mail.com", "09333"],
  );
  assert.equal(channels.filter((c) => c.is_primary === 1).length, 1);
  assert.deepEqual(await repo.listTags(1), ["family", "vip", "work"]);

  const links = driver.db
    .prepare("SELECT type_a, id_a, type_b, id_b FROM links ORDER BY id")
    .all() as { type_a: string; id_a: number; type_b: string; id_b: number }[];
  assert.deepEqual(
    links.map((link) => ({ ...link })),
    [
      { type_a: "contact", id_a: 1, type_b: "note", id_b: 9 },
      { type_a: "contact", id_a: 1, type_b: "note", id_b: 10 },
    ],
    "both note links move to the survivor and links between losers disappear",
  );

  const trash = driver.db
    .prepare("SELECT entity_id, snapshot FROM trash_items ORDER BY entity_id")
    .all() as { entity_id: number; snapshot: string }[];
  assert.deepEqual(
    trash.map((row) => row.entity_id),
    [2, 4],
  );
  assert.match(trash[0]?.snapshot ?? "", /09222/);
  assert.match(trash[1]?.snapshot ?? "", /09333/);
});

test("mergeContacts rolls back every loser when a group merge fails", async () => {
  const driver = mergeFixture();
  addFourthContact(driver);
  driver.db.exec(`
    CREATE TRIGGER fail_group_merge_tag BEFORE INSERT ON contact_tags
    WHEN NEW.tag = 'vip'
    BEGIN SELECT RAISE(ABORT, 'injected group merge failure'); END;
  `);
  const repo = createContactsRepo(driver);

  await assert.rejects(
    () => repo.mergeContacts(1, [2, 4]),
    /injected group merge failure/,
  );

  const survivor = await repo.getContact(1);
  assert.equal(survivor?.notes, "first note");
  assert.equal(survivor?.birthday, null);
  assert.equal((await repo.getContact(2))?.notes, "second note");
  assert.equal((await repo.getContact(4))?.notes, "third note");
  assert.deepEqual(
    (await repo.listChannels(1)).map((channel) => channel.value),
    ["09111"],
  );
  assert.deepEqual(await repo.listTags(1), ["family"]);
  const trash = driver.db
    .prepare("SELECT COUNT(*) AS n FROM trash_items")
    .get() as { n: number };
  assert.equal(
    trash.n,
    0,
    "no Trash snapshot may survive a failed group merge",
  );
});
