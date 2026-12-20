//! Schema versions, the baseline DDL, and one migration per version step
//!
//!
//! 56 tables at `PRAGMA user_version = 28`: 55 regular tables + the
//! `notes_fts` FTS5 virtual table (its `_data`/`_idx`/`_docsize`/`_config`
//! shadow tables are FTS internals, not part of the 55).
//!
//! Nine of the 55 are device-local sync storage (`sync_*`): the six from
//! [`MIGRATION_7_8`] that hold the durable outbox, tombstones, peer cursors and
//! the device identity of docs/ANDROID_SYNC_PROTOCOL.md §1.2/§5/§6/§10;
//! [`migration_8_9`]'s `sync_row_stamps` — the §4.2 stamp of the value each row
//! currently holds, which a snapshot must carry so §4's merge has an input;
//! [`MIGRATION_10_11`]'s `sync_uid_aliases`, which remembers that a folded seed
//! resolved to the winning uid; and [`MIGRATION_11_12`]'s
//! `sync_tombstone_gc_log`, the delete a tombstone GC pruned before a late
//! create could arrive. They are deliberately absent from `BACKUP_TABLES`:
//! §10.3 forbids device state travelling with user data.
//!
//! **Migrations are forward-only and sequential.** `db::init_schema` reads
//! `user_version`, applies every step from there to [`SCHEMA_VERSION`] in
//! order, each in its own transaction that stamps the new version only after
//! the step succeeded, and fails closed on anything it does not understand: a
//! database newer than this build is refused without a single write, and so is
//! a gap in the step list.
//!
//! Adding a version means three edits, in this order: bump [`SCHEMA_VERSION`],
//! add the `MIGRATION_N_N+1` const below, and add it to `db::migration_step`.
//! The same change also goes into `BASELINE_SQL`, because a fresh install must
//! land on the current version in one step — a test asserts the two agree.

use std::sync::OnceLock;

/// The schema version this build expects and stamps.
pub const SCHEMA_VERSION: i64 = 28;

/// Relationships between notes, tasks and contacts.
///
/// Every constraint here is load-bearing, not decoration:
///
/// * `UNIQUE (kind, type_a, id_a, type_b, id_b)` makes a duplicate impossible
///   once the pair is canonical, so "link these" twice is one row, not two.
/// * The ordering CHECK stores each pair once, smaller endpoint first. Related
///   links are conceptually MUTUAL, so the reverse of a relationship is the
///   same relationship; without this the same pair could be stored twice, once
///   in each direction, and each side would show one and the other two.
/// * `CHECK (NOT (type_a = type_b AND id_a = id_b))` refuses a note linked to
///   itself.
/// * Neither endpoint carries a foreign key. The type pair is polymorphic, so
///   SQLite cannot express it, and a foreign key would break the agreed Trash
///   lifecycle: a link row is REMOVED with the entity and lives inside its
///   snapshot until restored. Application code owns endpoint
///   existence; `entityLinks.ts` checks both endpoints and inserts in one
///   statement so a ghost endpoint cannot be created.
pub const MIGRATION_2_3: &str = r#"
CREATE TABLE links (
  id         INTEGER PRIMARY KEY,
  kind       TEXT NOT NULL DEFAULT 'related' CHECK (kind IN ('related')),
  type_a     TEXT NOT NULL CHECK (type_a IN ('note', 'task', 'contact')),
  id_a       INTEGER NOT NULL CHECK (id_a > 0),
  type_b     TEXT NOT NULL CHECK (type_b IN ('note', 'task', 'contact')),
  id_b       INTEGER NOT NULL CHECK (id_b > 0),
  created_at TEXT NOT NULL,
  CHECK (NOT (type_a = type_b AND id_a = id_b)),
  CHECK (type_a < type_b OR (type_a = type_b AND id_a < id_b)),
  UNIQUE (kind, type_a, id_a, type_b, id_b)
);

-- Both directions are queried, so both are indexed: listing what a note is
-- related to is the same query as listing what is related to that note.
CREATE INDEX idx_links_a ON links(type_a, id_a);
CREATE INDEX idx_links_b ON links(type_b, id_b);
"#;

// Trash and recoverable deletion.
//
// A versioned snapshot Trash preserves child rows, links, and attachments
// atomically, and is the only design in which link rows can travel with the
// trashed entity.
//
// Trash tables store snapshots of entities that can be restored.
// Each snapshot contains the full state needed for recovery, and multiple
// snapshots of the same entity can exist (different deletion times).
//
// Restore uses snapshot data to recreate the entity and remaps ID collisions
// by allocating new IDs and updating all references atomically.
pub const MIGRATION_3_4: &str = r#"
-- Trash table stores snapshots of deletable entities
CREATE TABLE trash_items (
  id             INTEGER PRIMARY KEY,
  entity_type    TEXT NOT NULL CHECK (entity_type IN ('note', 'task', 'contact', 'memory', 'journal_entry')),
  entity_id      INTEGER NOT NULL CHECK (entity_id > 0),
  snapshot       TEXT NOT NULL CHECK (json_valid(snapshot)),
  deleted_at     TEXT NOT NULL,
  created_at     TEXT NOT NULL
);

-- Index for efficient lookup by entity type/original ID
CREATE INDEX idx_trash_items_entity ON trash_items(entity_type, entity_id);
-- Index for efficient purge by date
CREATE INDEX idx_trash_items_deleted ON trash_items(deleted_at);
"#;

// Constraint and index repair.
//
// `photo_refs` was created without a uniqueness rule, and the gallery's
// `addRef` inserts blindly. The page happens to check first, so the UI cannot
// create a duplicate today — but a backup import, a restore, or a second
// caller can. Existing databases may already hold duplicates, so the step
// de-duplicates before adding the constraint; the surviving row is the oldest
// (lowest `id`), which is the one the user has been seeing first.
//
// `reminders` has never had an index, so the 30-second poll full-scanned it.
// The poll's predicate is `fired = 0 AND remind_at <= ?`, which is the order
// of the composite index too.
pub const MIGRATION_4_5: &str = r#"
DELETE FROM photo_refs
 WHERE id NOT IN (
   SELECT MIN(id) FROM photo_refs GROUP BY photo_id, entity_type, entity_id
 );

CREATE UNIQUE INDEX idx_photo_refs_unique
  ON photo_refs(photo_id, entity_type, entity_id);

CREATE INDEX idx_reminders_fired_at ON reminders(fired, remind_at);
"#;

/// Hot-path indexes and a narrower FTS maintenance trigger.
///
/// Every index below answers a query the repository actually runs, in the
/// form it runs it:
///
/// * `idx_notes_browse` — the browse list's
///   `WHERE archived = 0 ORDER BY pinned DESC, updated_at DESC, id DESC`.
///   Without it SQLite materialises the whole table and sorts it.
/// * `idx_photos_created` — the gallery grid, newest first.
/// * `idx_memories_date` — the month feed and the upcoming list.
/// * `idx_habit_logs_date` — the habit month grid and the dashboard tick.
/// * `idx_income_cat_date` / `idx_expense_cat_date` — per-category spend for a
///   month: the equality column first, then the range the summary filters on.
/// * `idx_jobs_shop` — receivables grouped by shop.
/// * `idx_payables_paid_due` — unpaid payables by due date.
/// * `idx_shopping_order` — a list's items in their stored order.
///
/// The trigger change matters because `notes_fts` was 2.2x the size of the
/// notes it indexes: `AFTER UPDATE ON notes` rewrote the FTS row for a pin,
/// an archive, or any other column the index does not even store.
/// `AFTER UPDATE OF title, content, tags, collection_id` fires only when one
/// of the indexed columns is actually in the UPDATE's SET list, which is
/// exactly when the FTS row can differ. Triggers cannot be altered, so the
/// old one is dropped and recreated with the same body.
pub const MIGRATION_5_6: &str = r#"
CREATE INDEX idx_notes_browse ON notes(archived, pinned DESC, updated_at DESC, id DESC);
CREATE INDEX idx_photos_created ON photos(created_at);
CREATE INDEX idx_memories_date ON memories(memory_date);
CREATE INDEX idx_habit_logs_date ON habit_logs(log_date);
CREATE INDEX idx_income_cat_date ON income_entries(category_id, entry_date);
CREATE INDEX idx_expense_cat_date ON expense_entries(category_id, entry_date);
CREATE INDEX idx_jobs_shop ON jobs(shop_id);
CREATE INDEX idx_payables_paid_due ON payables(paid, due_date);
CREATE INDEX idx_shopping_order ON shopping_items(list_id, sort_order);

DROP TRIGGER notes_fts_au;

CREATE TRIGGER notes_fts_au AFTER UPDATE OF title, content, tags, collection_id ON notes BEGIN
  UPDATE notes_fts
  SET title = new.title,
      content = new.content,
      tags = new.tags,
      folder = COALESCE((SELECT name FROM collections WHERE id = new.collection_id), '')
  WHERE rowid = new.id;
END;
"#;

/// Quick capture. The two conversions that create a
/// row (note, task) and the one that appends to today's journal entry all run
/// as one `driver.batch`, which is what makes a double-click produce exactly
/// one target.
///
/// `converted_type` / `converted_id` are HISTORICAL metadata: they record
/// which row a capture produced, so a retry returns that row instead of
/// creating a second one, and an audit can trace the capture. They survive a
/// later hard delete of the target, which is why they are not a foreign key.
pub const MIGRATION_1_2: &str = r#"
CREATE TABLE inbox_items (
  id             INTEGER PRIMARY KEY,
  -- Same whitespace rule as MIGRATION_1_2 — one-argument trim() strips spaces
  -- only, so "\n\t" would pass it. A test asserts the two definitions match.
  body           TEXT NOT NULL
                 CHECK (length(trim(body, char(9)||char(10)||char(11)||char(12)||char(13)||' ')) > 0),
  status         TEXT NOT NULL DEFAULT 'open'
                 CHECK (status IN ('open', 'converted', 'archived')),
  converted_type TEXT CHECK (converted_type IN ('note', 'task', 'journal')),
  converted_id   INTEGER,
  created_at     TEXT NOT NULL,
  CHECK (
    (status = 'converted' AND converted_type IS NOT NULL AND converted_id IS NOT NULL)
    OR
    (status <> 'converted' AND converted_type IS NULL AND converted_id IS NULL)
  )
);

-- The only query this table is asked at scale is "the open ones, newest
-- first", which is this index and nothing else.
CREATE INDEX idx_inbox_items_status ON inbox_items(status, id);
"#;

/// Cross-device identity for the synced tables: the seventeen in
/// [`UID_TABLES`], plus schema v15's `water_logs`, which has carried its uid
/// from its first DDL (docs/ANDROID_DESIGN.md, "Cross-device UID contract").
///
/// Each row gets a UUID v4 the client that creates it mints locally, so an
/// offline phone and a desktop can both create records without coordination
/// and pair later without renumbering anything.
///
/// The column is added as NULLABLE, then backfilled, then given a UNIQUE
/// index. It is NOT `NOT NULL` like the contract asks, for one concrete
/// reason: SQLite refuses `ALTER TABLE ... ADD COLUMN` with UNIQUE, and it
/// refuses NOT NULL without a default — so the faithful shape needs the
/// 12-step table rebuild for all 17 tables, and a DROP TABLE on a parent
/// (`shopping_lists`, `habits`, `collections`) fires its children's
/// ON DELETE CASCADE the moment it runs. Rebuilding them to gain a constraint
/// would delete the data it was meant to protect. NULL is therefore permitted
/// by the schema and forbidden by the repositories: every create path supplies
/// a uid, and `uid.test.ts` / the repo tests pin it. The unique index still
/// gives what sync identity actually needs — no two rows share a uid.
///
/// The seeded wallets and categories are records too, so the baseline mints
/// their uids as well rather than leaving the five defaults NULL forever.
pub const UID_V4_SQL: &str = "lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', 1 + (abs(random() % 4)), 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))";

/// Schema v7, built from [`UID_TABLES`] so the table list and the DDL cannot
/// drift: three statements per table — add the column (NULLABLE, see the note
/// above), backfill every existing row with its own v4, then make duplicates
/// impossible.
///
/// Built once and cached in a `OnceLock`, which keeps the one-time construction
/// explicit. Returned as `&'static str` because that is what `db::migration_step`
/// hands to the migration runner.
pub fn migration_6_7() -> &'static str {
    static SQL: OnceLock<String> = OnceLock::new();
    SQL.get_or_init(|| {
        UID_TABLES
            .iter()
            .map(|table| {
                format!(
                    "ALTER TABLE {table} ADD COLUMN uid TEXT;\n\
                     UPDATE {table} SET uid = {UID_V4_SQL} WHERE uid IS NULL;\n\
                     CREATE UNIQUE INDEX idx_{table}_uid ON {table}(uid);"
                )
            })
            .collect::<Vec<_>>()
            .join("\n\n")
    })
}

/// The 17 tables v7 gave a cross-device UID (the original sync core).
///
/// One list, not three copies: `MIGRATION_6_7`, the baseline's unique indexes
/// and the database tests that build pre-v7 fixtures all describe the same 17
/// tables, and a table missing from one of them would only show up as a sync
/// bug months later. A table that joins the core later is NOT added here — the
/// migration rewrites a v6 database, where `water_logs` does not exist yet. The
/// sync set is [`SYNCED_TABLES`].
pub const UID_TABLES: [&str; 17] = [
    "collections",
    "notes",
    "tasks",
    "reminders",
    "wallets",
    "income_categories",
    "expense_categories",
    "income_entries",
    "expense_entries",
    "shops",
    "jobs",
    "loans",
    "habits",
    "habit_logs",
    "shopping_lists",
    "shopping_items",
    "vault_items",
];

/// Every table a snapshot carries, in the order it must be written: the
/// seventeen [`UID_TABLES`] parents-first order, then the tables that joined
/// the sync core after v7. `water_logs` (v15) is the first of those — it has no
/// parent, so its position is free, and it sits last so the v7 list keeps its
/// own meaning. `inbox_items` (v18) and `saved_filters` (v19) follow the same
/// rule: neither has a parent, so both are appended. `transfers` (v20) is
/// appended too — it names wallets, which are already written before it —
/// and so are `schedules` (v21) and `schedule_drafts`, which names a
/// schedule.
///
/// Deliberately separate from [`UID_TABLES`]: that list is also the DDL of
/// `MIGRATION_6_7`, which runs against a v6 database where `water_logs` does
/// not exist yet. Reading a snapshot is a different question from adding a uid
/// column, so the two answers are two lists.
pub const SYNCED_TABLES: [&str; 32] = [
    "collections",
    "notes",
    "tasks",
    "reminders",
    "wallets",
    "income_categories",
    "expense_categories",
    "income_entries",
    "expense_entries",
    "shops",
    "jobs",
    "loans",
    "habits",
    "habit_logs",
    "shopping_lists",
    "shopping_items",
    "vault_items",
    "water_logs",
    "inbox_items",
    "saved_filters",
    "transfers",
    "schedules",
    "schedule_drafts",
    "entry_rules",
    "entry_splits",
    "category_targets",
    "mood_logs",
    "medications",
    "medication_doses",
    "health_logs",
    "job_payments",
    "loan_repayments",
];

/// Sync storage (docs/ANDROID_SYNC_PROTOCOL.md §1.2 device identity, §4.2
/// Lamport counter, §5 tombstones, §6.1–§6.2 durable outbox, §6.4–§6.5 per-peer
/// cursors and acks, §10 generation).
///
/// Every table here is DEVICE-LOCAL: it never enters a backup payload and is
/// never replicated (§10.3). That is why the nine tables are absent from
/// `BACKUP_TABLES` while still being real tables of this schema.
///
/// The shape follows the clauses rather than the screens:
///
/// * `sync_state` is the one-row identity/clock row. `device_id` is minted once
///   per install by the same UUID expression as every synced row; a key-loss
///   wipe deletes the whole database, so the next boot is a first run and mints
///   a NEW id — a re-pair, never a reused identity (§1.2). `last_seq` is
///   durable separately from `sync_outbox` so pruning the outbox can never
///   rewind the operation sequence (§1.3).
/// * `sync_outbox` is one row per mutation, written in the SAME transaction as
///   the mutation (§6.1). `counter` is the Lamport stamp; `field_stamps` the
///   per-field stamps of §4.3; `payload` the field values.
/// * `sync_outbox_delivery` records which peer acknowledged which row — the
///   evidence §6.5 prunes on.
/// * `sync_tombstones` + `sync_tombstone_acks` are §5: a delete survives until
///   every known peer has acked it (§5.4). A cascaded child gets its OWN
///   tombstone (§5.2); the FK cascade must never be the only record.
/// * `sync_peers` holds the per-peer cursors (§6.4), the generation the peer
///   paired at (§10.2) and the revocation mark (§11.3).
///
/// `reminders.created_by_device_id` is the flagged §13.1 marker: nullable, and
/// nothing reads it until MinLulin decides who owns a reminder definition.
pub const MIGRATION_7_8: &str = r#"
CREATE TABLE sync_state (
  id               INTEGER PRIMARY KEY CHECK (id = 1),
  device_id        TEXT NOT NULL CHECK (length(device_id) = 36),
  data_generation  INTEGER NOT NULL DEFAULT 1 CHECK (data_generation > 0),
  lamport          INTEGER NOT NULL DEFAULT 0 CHECK (lamport >= 0),
  last_seq         INTEGER NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
  re_pair_required INTEGER NOT NULL DEFAULT 0 CHECK (re_pair_required IN (0, 1)),
  updated_at       TEXT NOT NULL
);

CREATE TABLE sync_outbox (
  id           INTEGER PRIMARY KEY,
  device_id    TEXT NOT NULL,
  seq          INTEGER NOT NULL CHECK (seq > 0),
  op_id        TEXT NOT NULL UNIQUE,
  entity_table TEXT NOT NULL,
  entity_uid   TEXT NOT NULL,
  op           TEXT NOT NULL CHECK (op IN ('create', 'update', 'toggle', 'delete')),
  base_counter INTEGER NOT NULL DEFAULT 0 CHECK (base_counter >= 0),
  counter      INTEGER NOT NULL CHECK (counter > 0),
  field_stamps TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(field_stamps)),
  payload      TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(payload)),
  created_at   TEXT NOT NULL,
  UNIQUE (device_id, seq)
);

CREATE INDEX idx_sync_outbox_seq ON sync_outbox(seq);
CREATE INDEX idx_sync_outbox_entity ON sync_outbox(entity_table, entity_uid);

CREATE TABLE sync_outbox_delivery (
  outbox_id INTEGER NOT NULL REFERENCES sync_outbox(id) ON DELETE CASCADE,
  peer_id   TEXT NOT NULL,
  acked_at  TEXT NOT NULL,
  PRIMARY KEY (outbox_id, peer_id)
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

CREATE INDEX idx_sync_tombstones_entity ON sync_tombstones(entity_table, entity_uid);

CREATE TABLE sync_tombstone_acks (
  tombstone_id INTEGER NOT NULL REFERENCES sync_tombstones(id) ON DELETE CASCADE,
  peer_id      TEXT NOT NULL,
  acked_at     TEXT NOT NULL,
  PRIMARY KEY (tombstone_id, peer_id)
);

CREATE TABLE sync_peers (
  device_id    TEXT PRIMARY KEY,
  pairing_id   TEXT,
  display_name TEXT NOT NULL DEFAULT '',
  public_key   TEXT,
  generation   INTEGER NOT NULL,
  cursor_in    INTEGER NOT NULL DEFAULT 0 CHECK (cursor_in >= 0),
  cursor_out   INTEGER NOT NULL DEFAULT 0 CHECK (cursor_out >= 0),
  revoked_at   TEXT,
  created_at   TEXT NOT NULL
);

ALTER TABLE reminders ADD COLUMN created_by_device_id TEXT;

INSERT INTO sync_state (id, device_id, data_generation, lamport, last_seq, re_pair_required, updated_at)
SELECT 1, lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', 1 + (abs(random() % 4)), 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))), 1, 0, 0, 0, strftime('%Y-%m-%d', 'now', 'localtime')
WHERE NOT EXISTS (SELECT 1 FROM sync_state);
"#;

/// The nine device-local sync tables, in dependency order (parents first).
///
/// One list for the database tests: the fixtures that build a pre-v8 database
/// strip exactly these, and the migrated-structure test compares exactly these.
/// A name missing from it would leave a table behind in a fixture and only
/// surface as a migration collision.
#[cfg(test)]
pub const SYNC_STORAGE_TABLES: [&str; 9] = [
    "sync_state",
    "sync_outbox",
    "sync_outbox_delivery",
    "sync_tombstones",
    "sync_tombstone_acks",
    "sync_peers",
    "sync_row_stamps",
    "sync_uid_aliases",
    "sync_tombstone_gc_log",
];

/// Schema v8 → v9: `sync_row_stamps`, the stamp of the value each row holds.
///
/// §8.4's snapshot must be a read of the synced tables "plus their tombstones", and
/// §9.5 merges a shared UID by comparing stamps — but the entity tables never
/// carried one: `sync_outbox` holds the stamps of *operations* and is pruned
/// once every live peer acks (§6.5), so a row delivered months ago has no
/// stamp left to send. This table is that missing durable copy: one row per
/// entity, written in the same batch as the mutation
/// (`store.ts::outboxStatements`) and backfilled here.
///
/// The backfill stamps every row that exists at migration time with this
/// device's current Lamport counter and `migration-8-9` as the operation id.
/// That is the honest reading: before this version the database has no
/// per-row history, so "as of v9" is the oldest stamp it can claim — and it is
/// older than any edit written afterwards. A row with no stamp row at all (a
/// fresh install's seeded wallets, say) reads as counter 0, which is the same
/// statement: pre-history.
pub fn migration_8_9() -> &'static str {
    static SQL: OnceLock<String> = OnceLock::new();
    SQL.get_or_init(|| {
        let backfill = UID_TABLES
            .iter()
            .map(|table| {
                format!(
                    "INSERT INTO sync_row_stamps (entity_table, entity_uid, counter, device_id, op_id, field_stamps, updated_at)\n\
                     SELECT '{table}', uid,\n\
                            (SELECT lamport FROM sync_state WHERE id = 1),\n\
                            (SELECT device_id FROM sync_state WHERE id = 1),\n\
                            'migration-8-9', '{{}}',\n\
                            strftime('%Y-%m-%dT%H:%M:%fZ', 'now')\n\
                     FROM {table} WHERE uid IS NOT NULL\n\
                     ON CONFLICT(entity_table, entity_uid) DO NOTHING;"
                )
            })
            .collect::<Vec<_>>()
            .join("\n\n");
        format!(
            "CREATE TABLE sync_row_stamps (\n\
  entity_table TEXT NOT NULL,\n\
  entity_uid   TEXT NOT NULL,\n\
  counter      INTEGER NOT NULL CHECK (counter >= 0),\n\
  device_id    TEXT NOT NULL,\n\
  op_id        TEXT NOT NULL,\n\
  field_stamps TEXT NOT NULL DEFAULT '{{}}' CHECK (json_valid(field_stamps)),\n\
  updated_at   TEXT NOT NULL,\n\
  PRIMARY KEY (entity_table, entity_uid)\n\
);\n\n\
CREATE INDEX idx_sync_row_stamps_uid ON sync_row_stamps(entity_uid);\n\n\
{backfill}"
        )
    })
}

/// Schema v9 → v10: `trash_items` learns the shopping types (§13.2).
///
/// §9.5/§13.2 archive the losing side of a conflict for the mutable entities,
/// and Shopping is one of them — but `trash_items.entity_type` was pinned to
/// the five types of `MIGRATION_3_4`, so a note or task conflict loser had
/// somewhere to land and a shopping one did not.
///
/// SQLite cannot widen a CHECK constraint in place, so this is the established
/// table rebuild: the old table steps aside under a temporary name, the
/// replacement is created with the widened CHECK under the real name, every
/// row is copied across, the old table is dropped, and both indexes are
/// recreated. Nothing else about the row shape changes, and the ids, snapshots
/// and timestamps travel unchanged — a Trash item written before v10 restores
/// exactly as it did.
pub const MIGRATION_9_10: &str = r#"
-- The old table steps aside under a temporary name so the replacement can be
-- created with the name it must keep: SQLite records a renamed table's DDL
-- with a quoted name, and a migrated table that no longer matches the
-- baseline textually would fail the structure test for a cosmetic reason.
DROP INDEX idx_trash_items_entity;
DROP INDEX idx_trash_items_deleted;

ALTER TABLE trash_items RENAME TO trash_items_v9;

CREATE TABLE trash_items (
  id             INTEGER PRIMARY KEY,
  entity_type    TEXT NOT NULL CHECK (entity_type IN ('note', 'task', 'contact', 'memory', 'journal_entry', 'shopping_list', 'shopping_item')),
  entity_id      INTEGER NOT NULL CHECK (entity_id > 0),
  snapshot       TEXT NOT NULL CHECK (json_valid(snapshot)),
  deleted_at     TEXT NOT NULL,
  created_at     TEXT NOT NULL
);

INSERT INTO trash_items (id, entity_type, entity_id, snapshot, deleted_at, created_at)
  SELECT id, entity_type, entity_id, snapshot, deleted_at, created_at FROM trash_items_v9;

DROP TABLE trash_items_v9;

CREATE INDEX idx_trash_items_entity ON trash_items(entity_type, entity_id);
CREATE INDEX idx_trash_items_deleted ON trash_items(deleted_at);
"#;

/// Schema v10 → v11: `sync_uid_aliases`, the uid a fold retired.
///
/// Exit gate ruling 1: the surviving uid of a same-name fold is the §4 winner's,
/// so one side's uid becomes history — but the other device may still have ops
/// queued under it (a note inside that folder, an edit, a delete). This table is
/// the mapping per table, so a loser uid resolves to the winner instead of
/// writing a second row, adopting nothing, or deleting the wrong record.
///
/// Device-local, like the rest of the sync storage (§10.3): it never enters a
/// backup payload, and `applyBackup`'s new-line discipline clears it with the
/// stamps and tombstones.
pub const MIGRATION_10_11: &str = r#"
CREATE TABLE sync_uid_aliases (
  entity_table TEXT NOT NULL,
  loser_uid    TEXT NOT NULL,
  winner_uid   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  PRIMARY KEY (entity_table, loser_uid),
  CHECK (loser_uid != winner_uid)
);

CREATE INDEX idx_sync_uid_aliases_winner ON sync_uid_aliases(winner_uid);
"#;

/// Schema v11 → v12: `sync_tombstone_gc_log`, the delete a GC pruned.
///
/// §5.4 lets the collector drop a tombstone once every live peer acknowledged
/// it — but "every peer we know" is not "every peer that will ever exist", and a
/// create op stamped at or below that delete can still arrive afterwards (a
/// phone that was offline through the delete, or a stale redelivery). Before
/// this table the only record of the delete went with the tombstone, so the
/// stale create resurrected a row the user had deleted.
///
/// The log is device-local bookkeeping like the stamps and aliases (§10.3): it
/// never enters a backup payload, and the restore discipline clears it with
/// them. One row per uid, stamp-sized, replaced only by a later prune of the
/// same record — it is never pruned itself in this wave.
pub const MIGRATION_11_12: &str = r#"
CREATE TABLE sync_tombstone_gc_log (
  entity_table TEXT NOT NULL,
  entity_uid   TEXT NOT NULL,
  counter      INTEGER NOT NULL CHECK (counter >= 0),
  device_id    TEXT NOT NULL,
  op_id        TEXT NOT NULL,
  pruned_at    TEXT NOT NULL,
  PRIMARY KEY (entity_table, entity_uid)
);

CREATE INDEX idx_sync_tombstone_gc_log_uid ON sync_tombstone_gc_log(entity_uid);
"#;

/// Schema v12 → v13: the wallet indexes both ledger tables were missing.
///
/// Every wallet figure is filtered on `wallet_id` — `walletBalanceCents`, the
/// per-wallet correlated subqueries of `listWalletBalances`, the wallet ledger
/// view and the "can this wallet be deleted" count — and neither ledger table
/// had an index starting there, so every one of them full-scanned.
///
/// Four columns, each with a job:
///
/// * `wallet_id` is the filter, so the query seeks instead of scanning;
/// * `entry_date`, `id` are the wallet ledger's sort
///   (`ORDER BY entry_date DESC, id DESC`). Read in reverse, the index delivers
///   that order, so the newest page needs no temp B-tree;
/// * `amount_cents` makes the balance sums and the delete check **covering**,
///   so they never visit the table row for a matching entry.
///
/// Measured on 20k entries per table: the two-column form the audit proposed
/// made a single wallet's balance *slower* (616us -> 826us) — a seek that still
/// fetches every matching row — while this one is 149us, the correlated wallet
/// list goes from 8.3ms to 1.5ms, and the ledger page from 1.6ms to 16us.
///
/// Additive: no row is rewritten, no stamp or op is touched, and a fresh
/// install gets the same two indexes from the baseline.
pub const MIGRATION_12_13: &str = r#"
CREATE INDEX idx_income_wallet_date ON income_entries(wallet_id, entry_date, id, amount_cents);
CREATE INDEX idx_expense_wallet_date ON expense_entries(wallet_id, entry_date, id, amount_cents);
"#;

/// Schema v13 → v14: the "On this day" filter stops scanning `memories`.
///
/// The card shows the memories whose month-day matches today's, in ANY year —
/// the one date filter a range cannot express, which is why
/// `memories.ts::onThisDay` cannot follow the range rule `dates.ts` states for
/// every other date query. `substr(memory_date, 6, 5)` does that job and used
/// to force a full `SCAN memories` on every visit to the page.
///
/// An **expression index**, not a generated column: SQLite matches it against
/// the identical expression in a WHERE clause, so the row shape — and with it
/// the backup payload, whose import writes back the columns it exported — is
/// unchanged. The coupling is the spelling: the predicate must stay
/// `substr(memory_date, 6, 5) = ?` exactly, or the planner cannot use it.
pub const MIGRATION_13_14: &str = r#"
CREATE INDEX idx_memories_month_day ON memories(substr(memory_date, 6, 5));
"#;

/// Schema v14 → v15: `water_logs`, the water reminder's append-only ledger.
///
/// One row is one drink, the same shape a habit check-in has (§2.3): the record
/// is created or deleted, never edited, so the phone may write it two-way and a
/// losing side needs no archived copy — a drink is not content (§9.5).
///
/// `uid` is the primary key rather than a surrogate local `id`: nothing outside
/// the sync layer refers to a drink by this device's row number (the dashboard
/// asks for a day's rows by their logged time and a card deletes the row it
/// listed), so the cross-device identity is the only identity the record needs.
/// The repositories always supply it, exactly like the uid column of every other
/// synced table.
///
/// `logged_at` is a local ISO timestamp (`yyyy-MM-ddTHH:mm`), the shape
/// `reminders.remind_at` stores, so "today's total" and "the last drink" are
/// range reads on one column — which is what the index is for.
/// `created_at` is the audit stamp every synced record carries.
pub const MIGRATION_14_15: &str = r#"
CREATE TABLE water_logs (
  uid        TEXT PRIMARY KEY,
  amount_ml  INTEGER NOT NULL CHECK (amount_ml > 0),
  logged_at  TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_water_logs_logged_at ON water_logs(logged_at);
"#;

/// Schema v15 → v16: the contact fields a phone `.vcf` export carries but the
/// address book had nowhere to put.
///
/// `org`, `title` and `nickname` are ordinary text: the export wrote them into
/// the vCard and the import dropped them, so a contact arrived with its
/// employer, job title and nickname missing. `photo` holds an image as a data
/// URI (or an http(s) URL when the card carried one), and `''` means none.
///
/// Every column is added with a default: the import path writes a backup row as
/// the columns that row names (see `insertStatement` in `lib/backup.ts`), so a
/// pre-v16 archive simply omits these and SQLite fills `''` — which is why this
/// bump does NOT move `BACKUP_FORMAT_VERSION`. The migration is additive and
/// rewrites no row; a fresh install gets the same four columns in the baseline,
/// appended in this order so both shapes match byte for byte.
pub const MIGRATION_15_16: &str = r#"
ALTER TABLE contacts ADD COLUMN org TEXT NOT NULL DEFAULT '';
ALTER TABLE contacts ADD COLUMN title TEXT NOT NULL DEFAULT '';
ALTER TABLE contacts ADD COLUMN nickname TEXT NOT NULL DEFAULT '';
ALTER TABLE contacts ADD COLUMN photo TEXT NOT NULL DEFAULT '';
"#;

/// Schema v16 → v17: habit schedules, skips and measurable targets.
///
/// Four columns on `habits`:
///
/// * `schedule_kind` — `daily`, `weekdays` or `weekly`. The default is
///   `daily`, which is exactly what every habit was before this version; a
///   missing row therefore reads as the habit it always was, with no
///   migration of meaning. The CHECK of the baseline is deliberately not
///   repeated here: SQLite refuses a CHECK on `ADD COLUMN`, and an
///   unreadable kind is normalised by `parseSchedule` in `lib/habits.ts`
///   rather than refused by the table.
/// * `schedule_days` — the ISO weekdays (`1` = Monday … `7` = Sunday) a
///   `weekdays` habit is scheduled on, comma separated. `''` for the other
///   kinds, and for a `weekdays` habit with no days, which reads as daily.
/// * `weekly_target` — how many check-ins a `weekly` habit wants per week,
///   NULL for the other kinds.
/// * `target_amount` — an optional numeric target per check-in (pages,
///   minutes). `0` means "not measurable", which is what every habit was.
///
/// Two columns on `habit_logs`, so one row stays one habit-day:
///
/// * `skipped` — `1` marks a scheduled day skipped (sick, travel). The row
///   keeps `done = 0`, so every existing read (`WHERE done = 1`) still means
///   "checked in" and a skip never counts as one. It is a `habit_logs` row
///   rather than a new table on purpose: the row is keyed by
///   `UNIQUE (habit_id, log_date)`, so a skip and a check-in can never
///   disagree about one day, and the table already travels in every snapshot.
/// * `amount` — the check-in's amount for a measurable habit; `0` when the
///   writer just marked it done (which scores full credit, `habits.ts`).
///
/// Every column is additive and carries a default, so a pre-v17 backup row
/// — written as the columns that row names — still imports and SQLite fills
/// the defaults. That is why this bump does NOT move
/// `BACKUP_FORMAT_VERSION`. No row is rewritten and no index changes; a
/// fresh install gets the same columns in the baseline, in this order.
pub const MIGRATION_16_17: &str = r#"
ALTER TABLE habits ADD COLUMN schedule_kind TEXT NOT NULL DEFAULT 'daily';
ALTER TABLE habits ADD COLUMN schedule_days TEXT NOT NULL DEFAULT '';
ALTER TABLE habits ADD COLUMN weekly_target INTEGER;
ALTER TABLE habits ADD COLUMN target_amount INTEGER NOT NULL DEFAULT 0;
ALTER TABLE habit_logs ADD COLUMN skipped INTEGER NOT NULL DEFAULT 0;
ALTER TABLE habit_logs ADD COLUMN amount INTEGER NOT NULL DEFAULT 0;
"#;

/// Schema v17 → v18: quick capture becomes a synced record.
///
/// `inbox_items` joins [`SYNCED_TABLES`], so it needs what every synced
/// record has — a cross-device `uid` with a unique index — and its
/// `converted_type` CHECK must admit the fourth target, `expense`. SQLite
/// cannot add a CHECK or a UNIQUE constraint with `ALTER TABLE`, so this is
/// the 12-step rebuild. It is safe here and only here: no table carries a
/// foreign key into `inbox_items`, so the `DROP TABLE` cascades nothing.
///
/// Existing captures are kept with their ids, and each is given a uid by the
/// same expression [`migration_6_7`] backfills with. `uid` stays nullable, for
/// the reason documented on [`UID_V4_SQL`]; the unique index still forbids a
/// duplicate.
pub fn migration_17_18() -> &'static str {
    static SQL: OnceLock<String> = OnceLock::new();
    SQL.get_or_init(|| {
        format!(
            r#"CREATE TABLE inbox_items_v18 (
  id             INTEGER PRIMARY KEY,
  uid            TEXT,
  body           TEXT NOT NULL
                 CHECK (length(trim(body, char(9)||char(10)||char(11)||char(12)||char(13)||' ')) > 0),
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

INSERT INTO inbox_items_v18 (id, uid, body, status, converted_type, converted_id, created_at)
  SELECT id, {UID_V4_SQL}, body, status, converted_type, converted_id, created_at
  FROM inbox_items;

DROP TABLE inbox_items;
ALTER TABLE inbox_items_v18 RENAME TO inbox_items;

CREATE INDEX idx_inbox_items_status ON inbox_items(status, id);
CREATE UNIQUE INDEX idx_inbox_items_uid ON inbox_items(uid);"#
        )
    })
}

/// Schema v18 → v19: saved filters, and a notes index that keeps Burmese
/// words whole.
///
/// **Saved filters.** D1 (owner, 2026-12-04): saved searches are a small
/// synced table, not device-local JSON. `uid` is the primary key, the shape
/// `water_logs` chose, because a filter has no children and no other table
/// refers to it by row number. `entity_type` is `all` or one contract type;
/// the empty date strings mean "no bound", matching the dialog's own state.
///
/// **The notes index.** `unicode61` treats combining marks as word
/// separators, so Burmese words were indexed as bare consonant fragments
/// (`မ`, `ရန`, `စက` …) and prefix searches returned unrelated notes. The
/// `categories` option adds the mark class back (`M*`), which makes a Burmese
/// syllable one token without changing the tokenizer or the index size.
/// `remove_diacritics` keeps its default so English `cafe` still folds to
/// `café`. A virtual table cannot be altered in place, so the index and its
/// three triggers are rebuilt and every note re-indexed here.
///
/// The rebuild is idempotent in effect: `notes_fts` is derived, so dropping
/// and repopulating it loses nothing that `notes` does not already hold.
pub const MIGRATION_18_19: &str = r#"
DROP TRIGGER IF EXISTS notes_fts_ai;
DROP TRIGGER IF EXISTS notes_fts_ad;
DROP TRIGGER IF EXISTS notes_fts_au;

DROP TABLE IF EXISTS notes_fts;

CREATE VIRTUAL TABLE notes_fts USING fts5(
  title,
  content,
  tags,
  folder,
  tokenize="unicode61 categories 'L* N* Co M*'"
);

INSERT INTO notes_fts(rowid, title, content, tags, folder)
  SELECT n.id,
         n.title,
         n.content,
         n.tags,
         COALESCE((SELECT name FROM collections WHERE id = n.collection_id), '')
  FROM notes n;

CREATE TRIGGER notes_fts_ai AFTER INSERT ON notes BEGIN
  INSERT INTO notes_fts(rowid, title, content, tags, folder)
  VALUES (
    new.id,
    new.title,
    new.content,
    new.tags,
    COALESCE((SELECT name FROM collections WHERE id = new.collection_id), '')
  );
END;

CREATE TRIGGER notes_fts_ad AFTER DELETE ON notes BEGIN
  DELETE FROM notes_fts WHERE rowid = old.id;
END;

CREATE TRIGGER notes_fts_au AFTER UPDATE OF title, content, tags, collection_id ON notes BEGIN
  UPDATE notes_fts
  SET title = new.title,
      content = new.content,
      tags = new.tags,
      folder = COALESCE((SELECT name FROM collections WHERE id = new.collection_id), '')
  WHERE rowid = new.id;
END;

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
"#;

/// Schema v19 → v20: what a wallet is, and money moving between wallets.
///
/// **The wallet model (Batch 4 session 1).** Two additive columns:
///
/// * `kind` — `cash`, `mobile`, `bank` or `other`: the plain label a person
///   would use for where the money sits ("Cash", "KBZPay", "Bank"). The
///   default `cash` is what every wallet was before this version, so a missing
///   value reads as the wallet it always was. There is no CHECK on it, in the
///   baseline or here, for the reason [`MIGRATION_16_17`] gives for
///   `schedule_kind`: SQLite refuses a CHECK on `ADD COLUMN`, and the
///   repository is what keeps the list to four.
/// * `opening_balance_cents` — what the wallet held on the day it was counted,
///   so a balance can match reality from day one instead of only moving with
///   entries. Default `0`, which is what every entry-only balance assumed.
///
/// The seeded wallets take their real kinds (the four mobile-money and bank
/// names are labelled as such) and keep an opening balance of 0, because the
/// baseline has never claimed what anyone holds.
///
/// **Transfers.** `transfers` is a new synced table: money out of one wallet,
/// into another, on a date. A cash-out fee is a real cost in Myanmar, so it is
/// written as its own `expense_entries` row in the sending wallet — which is
/// what keeps the month's expense total honest — and `fee_cents` /
/// `fee_category_id` on the transfer only explain that row. The balance of a
/// wallet is therefore `opening + income − expense + transfers in − transfers
/// out`, and the fee needs no special case because it is already an expense.
/// Both fee columns are `NULL`/`0` together or set together, per the CHECK.
///
/// A negative opening balance is allowed on purpose: a wallet can be overdrawn
/// the day it is first counted, and refusing that would make the balance lie.
///
/// Every column is additive and carries a default, so a pre-v20 backup row
/// still imports and SQLite fills the defaults; that is why this bump does NOT
/// move `BACKUP_FORMAT_VERSION`. `transfers` is a backed-up and synced table,
/// so an archive written before v20 imports with an empty transfer list.
/// Nothing is rewritten and no row is lost; a fresh install gets the same
/// columns, in this order, from the baseline.
pub const MIGRATION_19_20: &str = r#"
ALTER TABLE wallets ADD COLUMN kind TEXT NOT NULL DEFAULT 'cash';
ALTER TABLE wallets ADD COLUMN opening_balance_cents INTEGER NOT NULL DEFAULT 0;

-- The seeded names that are not cash: mobile-money wallets and the bank.
UPDATE wallets SET kind = 'mobile' WHERE name IN ('Kpay', 'Wave Money', 'CB Pay');
UPDATE wallets SET kind = 'bank'   WHERE name = 'Banking';

CREATE TABLE transfers (
  id              INTEGER PRIMARY KEY,
  uid             TEXT,
  from_wallet_id  INTEGER NOT NULL REFERENCES wallets(id),
  to_wallet_id    INTEGER NOT NULL REFERENCES wallets(id),
  amount_cents    INTEGER NOT NULL CHECK (amount_cents > 0),
  fee_cents       INTEGER NOT NULL DEFAULT 0 CHECK (fee_cents >= 0),
  fee_category_id INTEGER REFERENCES expense_categories(id),
  transfer_date   TEXT NOT NULL,
  note            TEXT NOT NULL DEFAULT '',
  created_at      TEXT NOT NULL,
  CHECK (from_wallet_id <> to_wallet_id),
  CHECK ((fee_cents = 0 AND fee_category_id IS NULL)
         OR (fee_cents > 0 AND fee_category_id IS NOT NULL))
);

CREATE UNIQUE INDEX idx_transfers_uid ON transfers(uid);

-- A balance sums a transfer by the wallet it moves money out of and into.
CREATE INDEX idx_transfers_from ON transfers(from_wallet_id, amount_cents);
CREATE INDEX idx_transfers_to ON transfers(to_wallet_id, amount_cents);
"#;

/// Schema v20 → v21: a schedule that drafts, never posts.
///
/// **`schedules`** is a standing bill — rent on the 1st, a top-up every
/// Friday. It is a DEFINITION, not money: it carries what the draft should
/// say (amount, category, wallet, note), when it falls due (`day_kind` and
/// either `day_of_month` or the ISO `weekday`), and the `next_due_date` the
/// draft job walks forward from.
///
/// **`schedule_drafts`** is the money the schedule owes and has NOT written.
/// Owner decision D1: a due cycle becomes a draft the person approves, and a
/// schedule never posts money on its own. Approving writes an ordinary
/// `expense_entries` row (the same insert shape every other money write
/// uses); editing changes the draft before that; skipping marks it skipped
/// and advances the schedule without writing anything.
///
/// The two tables are `UNIQUE (schedule_id, due_date)`, so one cycle is one
/// draft — a re-run of the draft job on the same day is a no-op, not a second
/// copy. `ON DELETE CASCADE` means a deleted schedule cannot leave a draft
/// pointing at nothing; the drafts are still pending money, so the repository
/// refuses to delete a schedule while a draft of it is pending.
///
/// Both tables are additive and new, so a pre-v21 backup still imports with
/// both lists empty; that is why this bump does NOT move
/// `BACKUP_FORMAT_VERSION`. Nothing is rewritten and a fresh install gets the
/// same two tables from the baseline.
pub const MIGRATION_20_21: &str = r#"
CREATE TABLE schedules (
  id            INTEGER PRIMARY KEY,
  uid           TEXT,
  name          TEXT NOT NULL,
  amount_cents  INTEGER NOT NULL CHECK (amount_cents > 0),
  category_id   INTEGER NOT NULL REFERENCES expense_categories(id),
  wallet_id     INTEGER NOT NULL REFERENCES wallets(id),
  note          TEXT NOT NULL DEFAULT '',
  day_kind      TEXT NOT NULL DEFAULT 'monthly'
                CHECK (day_kind IN ('monthly', 'weekly')),
  day_of_month  INTEGER,
  weekday       INTEGER,
  start_date    TEXT NOT NULL,
  end_date      TEXT,
  active        INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  next_due_date TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  CHECK (day_kind <> 'monthly' OR (day_of_month BETWEEN 1 AND 31 AND weekday IS NULL)),
  CHECK (day_kind <> 'weekly' OR (weekday BETWEEN 1 AND 7 AND day_of_month IS NULL))
);

CREATE UNIQUE INDEX idx_schedules_uid ON schedules(uid);

CREATE TABLE schedule_drafts (
  id           INTEGER PRIMARY KEY,
  uid          TEXT,
  schedule_id  INTEGER NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
  due_date     TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  category_id  INTEGER NOT NULL REFERENCES expense_categories(id),
  wallet_id    INTEGER NOT NULL REFERENCES wallets(id),
  note         TEXT NOT NULL DEFAULT '',
  status       TEXT NOT NULL DEFAULT 'pending'
               CHECK (status IN ('pending', 'approved', 'skipped')),
  entry_uid    TEXT,
  created_at   TEXT NOT NULL,
  UNIQUE (schedule_id, due_date),
  CHECK ((status = 'approved' AND entry_uid IS NOT NULL)
         OR (status <> 'approved' AND entry_uid IS NULL))
);

CREATE UNIQUE INDEX idx_schedule_drafts_uid ON schedule_drafts(uid);
CREATE INDEX idx_schedule_drafts_status ON schedule_drafts(status, due_date);
"#;

/// Schema v21 → v22: a rule that suggests, and the parts of one payment.
///
/// **`entry_rules`** is a phrase the person keeps — "rent", "kpay" — and the
/// category and wallet the entry form should start at when the note contains
/// it. A rule is a PREFILL, never a rewrite: it fires only while the form is
/// being filled in, and no existing entry is ever touched. Rules are
/// desktop-owned; the phone reads them and never writes one.
///
/// **`entry_splits`** is a part of one expense: a row of the SAME entry that
/// names a category and a share of the amount. The parts sum to the entry's
/// `amount_cents` (the app refuses a form whose parts do not), so a category
/// report counts the parts in place of the entry and a month's total is
/// unchanged. They are written with the entry in one batch — one writer, no
/// second ledger — and they cascade away with it.
pub const MIGRATION_21_22: &str = r#"
CREATE TABLE entry_rules (
  id          INTEGER PRIMARY KEY,
  uid         TEXT,
  match_text  TEXT NOT NULL,
  category_id INTEGER NOT NULL REFERENCES expense_categories(id),
  wallet_id   INTEGER REFERENCES wallets(id),
  created_at  TEXT NOT NULL
);

CREATE UNIQUE INDEX idx_entry_rules_uid ON entry_rules(uid);
CREATE UNIQUE INDEX idx_entry_rules_match ON entry_rules(match_text);

CREATE TABLE entry_splits (
  id           INTEGER PRIMARY KEY,
  uid          TEXT,
  entry_id     INTEGER NOT NULL REFERENCES expense_entries(id) ON DELETE CASCADE,
  category_id  INTEGER NOT NULL REFERENCES expense_categories(id),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  created_at   TEXT NOT NULL
);

CREATE UNIQUE INDEX idx_entry_splits_uid ON entry_splits(uid);
CREATE INDEX idx_entry_splits_entry ON entry_splits(entry_id, amount_cents);
CREATE INDEX idx_entry_splits_category ON entry_splits(category_id, amount_cents);
"#;

/// Schema v22 → v23: what a category should cost this month.
///
/// **`category_targets`** is one row per category: either a monthly target
/// (`target_cents`, the plan the target card measures against) or a
/// goal-by-date (`goal_cents` + `goal_date`, whose monthly amount is the goal
/// spread over the months left — computed, never stored). The CHECK makes the
/// two shapes exclusive, so one row never means both.
///
/// `rollover` carries the previous month's difference: unspent money adds to
/// this month's plan, and an overspend reduces it (never below zero). It is
/// arithmetic over the entries already in the ledger — no second ledger, and
/// no stored carry. "Moving money between categories" changes these targets
/// only: it writes no entry and no limit.
pub const MIGRATION_22_23: &str = r#"
CREATE TABLE category_targets (
  id           INTEGER PRIMARY KEY,
  uid          TEXT,
  category_id  INTEGER NOT NULL UNIQUE REFERENCES expense_categories(id) ON DELETE CASCADE,
  target_cents INTEGER CHECK (target_cents IS NULL OR target_cents > 0),
  rollover     INTEGER NOT NULL DEFAULT 0,
  goal_cents   INTEGER CHECK (goal_cents IS NULL OR goal_cents > 0),
  goal_date    TEXT,
  created_at   TEXT NOT NULL,
  CHECK ((target_cents IS NOT NULL AND goal_cents IS NULL AND goal_date IS NULL)
      OR (target_cents IS NULL AND goal_cents IS NOT NULL AND goal_date IS NOT NULL))
);

CREATE UNIQUE INDEX idx_category_targets_uid ON category_targets(uid);
"#;

/// Schema v23 → v24: the health module — a daily mood/energy/sleep check-in,
/// the medication list, the dose log, and the small health-entry list.
///
/// **One step for all four tables, and that is a decision.** The batch's
/// sessions build the module in order, but a schema version may only be
/// stamped once: if Session 1 shipped v24 with `mood_logs` alone and Session 2
/// added two tables to the same `MIGRATION_23_24` text, every database already
/// stamped 24 would never run the new DDL. So the whole module's storage lands
/// here, at once, and Sessions 2–4 add repositories and screens over tables
/// that already exist. Session 1's own decision — stated in its commit — is
/// therefore: `health_logs` is its OWN table, not a row kind inside
/// `mood_logs`.
///
/// **`mood_logs`** is one check-in per day. `uid` is the primary key, the shape
/// `water_logs` chose (nothing refers to a check-in by this device's row
/// number), so it syncs as one record. The one-per-day rule is NOT a UNIQUE
/// constraint on `log_date`, deliberately: a local UNIQUE on a natural key
/// aborts a peer's apply, and `NATURAL_KEYS` only folds the four seeded
/// name-keyed tables. The repository reads the day's row and updates it by
/// `uid`, so one check-in per day is an invariant of the writer (and tested
/// there), while a duplicated day from two offline devices simply reads as the
/// newest row instead of wedging the merge. `show_in_journal` is the optional
/// link to that day's journal entry: the journal is one entry per day too, so
/// the LINK IS THE DATE — there is no pointer column, because a pointer at
/// `journal_entries` (an excluded module, never synced) would name a row the
/// other device does not have. The flag only says whether the check-in shows
/// beside that day's writing.
///
/// **`medications`** is the list: plain labels, no medical vocabulary beyond
/// the medicine's own name. `times` is the day's clock times as a comma
/// separated `HH:mm` list — the schedule is a few values, not a child table,
/// and the reminder derives its slots from it (`lib/health.ts`). `start_date`
/// and `end_date` are `yyyy-mm-dd`, `''` for open.
///
/// **`medication_doses`** is one row per dose the person actually answered —
/// taken, missed or snoozed. There is no row for a scheduled dose nobody has
/// touched yet, and nothing writes one in the background: a scheduled slot with
/// no row is DERIVED as missed by the read path (a count, never a warning), so
/// the table stays a log of decisions rather than a generated calendar. Its
/// identity is `(medication_uid, due_at)`, enforced by the repository for the
/// same reason `mood_logs` has no natural-key UNIQUE. `snoozes` is the
/// once-only counter the snooze rule reads: a slot may be moved on one slot
/// later, once, and after that it stops.
///
/// **`health_logs`** is the small list linked to a day — a symptom, a sick
/// day, a clinic visit, a weight — with `kind` checked and `value` used only by
/// `weight` (the number in kg; the water goal's weight setting is the source
/// for the goal, and this list is the day's own record of it).
///
/// Additive, no row rewritten, no existing index touched: a pre-v24 backup row
/// still imports, which is why `BACKUP_FORMAT_VERSION` stays 5. A fresh
/// install gets the same four tables and two indexes in the baseline.
pub const MIGRATION_23_24: &str = r#"
CREATE TABLE mood_logs (
  uid             TEXT PRIMARY KEY,
  log_date        TEXT NOT NULL,
  mood            INTEGER NOT NULL CHECK (mood BETWEEN 1 AND 5),
  energy          INTEGER NOT NULL DEFAULT 3 CHECK (energy BETWEEN 1 AND 5),
  sleep_hours     REAL NOT NULL DEFAULT 0 CHECK (sleep_hours >= 0 AND sleep_hours <= 24),
  activities      TEXT NOT NULL DEFAULT '',
  show_in_journal INTEGER NOT NULL DEFAULT 1 CHECK (show_in_journal IN (0, 1)),
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);

CREATE INDEX idx_mood_logs_date ON mood_logs(log_date);

CREATE TABLE medications (
  uid        TEXT PRIMARY KEY,
  name       TEXT NOT NULL
             CHECK (length(trim(name, char(9)||char(10)||char(11)||char(12)||char(13)||' ')) > 0),
  dose       TEXT NOT NULL DEFAULT '',
  times      TEXT NOT NULL DEFAULT '',
  start_date TEXT NOT NULL DEFAULT '',
  end_date   TEXT NOT NULL DEFAULT '',
  notes      TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE medication_doses (
  uid            TEXT PRIMARY KEY,
  medication_uid TEXT NOT NULL,
  due_at         TEXT NOT NULL,
  status         TEXT NOT NULL CHECK (status IN ('taken', 'missed', 'snoozed')),
  snoozed_to     TEXT,
  snoozes        INTEGER NOT NULL DEFAULT 0 CHECK (snoozes >= 0),
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);

CREATE INDEX idx_medication_doses_due ON medication_doses(due_at);

CREATE TABLE health_logs (
  uid        TEXT PRIMARY KEY,
  log_date   TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('symptom', 'sick_day', 'clinic', 'weight')),
  note       TEXT NOT NULL DEFAULT '',
  value      REAL,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_health_logs_date ON health_logs(log_date);
"#;

/// Schema v24 → v25: the text read off a note's pages, and the index that
/// finds it.
///
/// **One column and one rebuilt index.** A document in this app is a note that
/// carries page photos (`photo_refs`), so the text read off those pages is a
/// property of the note and belongs in `notes` — not in a second table that
/// would need its own uid, its own tombstone and its own sync authority. The
/// column is `NOT NULL DEFAULT ''`, so a note that is not a document, and every
/// row that already exists, reads as "no page text" without a NULL branch
/// anywhere.
///
/// **The index is rebuilt because a virtual table cannot gain a column.**
/// `notes_fts` gains `ocr_text` as its fifth column and all three triggers are
/// re-created to carry it, so a word that appears only on a photographed page
/// is found by the same search box that finds the user's typing — the whole
/// reason the text is kept. The tokenizer is untouched and `folder` stays out:
/// this is the v19 index shape, one column wider.
///
/// Nothing is rewritten and no table is added: a pre-v25 backup imports
/// unchanged (`BACKUP_FORMAT_VERSION` stays 5), because a note row that does
/// not carry `ocr_text` is inserted without that column and takes the default.
pub const MIGRATION_24_25: &str = r#"
ALTER TABLE notes ADD COLUMN ocr_text TEXT NOT NULL DEFAULT '';

DROP TRIGGER IF EXISTS notes_fts_ai;
DROP TRIGGER IF EXISTS notes_fts_ad;
DROP TRIGGER IF EXISTS notes_fts_au;

DROP TABLE IF EXISTS notes_fts;

CREATE VIRTUAL TABLE notes_fts USING fts5(
  title,
  content,
  tags,
  folder,
  ocr_text,
  tokenize="unicode61 categories 'L* N* Co M*'"
);

INSERT INTO notes_fts(rowid, title, content, tags, folder, ocr_text)
  SELECT n.id,
         n.title,
         n.content,
         n.tags,
         COALESCE((SELECT name FROM collections WHERE id = n.collection_id), ''),
         n.ocr_text
  FROM notes n;

CREATE TRIGGER notes_fts_ai AFTER INSERT ON notes BEGIN
  INSERT INTO notes_fts(rowid, title, content, tags, folder, ocr_text)
  VALUES (
    new.id,
    new.title,
    new.content,
    new.tags,
    COALESCE((SELECT name FROM collections WHERE id = new.collection_id), ''),
    new.ocr_text
  );
END;

CREATE TRIGGER notes_fts_ad AFTER DELETE ON notes BEGIN
  DELETE FROM notes_fts WHERE rowid = old.id;
END;

CREATE TRIGGER notes_fts_au AFTER UPDATE OF title, content, tags, collection_id, ocr_text ON notes BEGIN
  UPDATE notes_fts
  SET title = new.title,
      content = new.content,
      tags = new.tags,
      folder = COALESCE((SELECT name FROM collections WHERE id = new.collection_id), ''),
      ocr_text = new.ocr_text
  WHERE rowid = new.id;
END;
"#;

/// Schema v25 → v26: one note's earlier versions, kept on the device that
/// typed them.
///
/// **A version is a snapshot of the fields a reader sees** — title, content,
/// tags — stored as JSON under a `CHECK (json_valid(...))`. Columns were the
/// other option; JSON keeps the reason to add one column later (a version of a
/// note that grows a field) from becoming a migration, and nothing queries
/// inside the snapshot.
///
/// **Device-local history, and that is a decision.** `note_uid` names the note
/// by its cross-device identity rather than by this device's row number, so a
/// restored note keeps its history — but the table is NOT in `SYNCED_TABLES`:
/// two devices would otherwise each replay the other's typing into a shared
/// list of "last ten", and a phone that never edited the note would show the
/// desktop's history as its own. Docs history stays where it was written, like
/// thumbnails and page text. The table is NOT keyed on `notes.id` for the same
/// reason `note_uid` exists at all: a restore renumbers.
///
/// `idx_note_versions_note` is the only read there is — "this note's versions,
/// newest first", which is the pruning order too, so the oldest ten-plus are
/// dropped by the same index walk.
///
/// Additive: a pre-v26 backup imports with an empty list, which is why
/// `BACKUP_FORMAT_VERSION` stays 5.
pub const MIGRATION_25_26: &str = r#"
CREATE TABLE note_versions (
  id       INTEGER PRIMARY KEY,
  note_uid TEXT NOT NULL,
  snapshot TEXT NOT NULL CHECK (json_valid(snapshot)),
  saved_at TEXT NOT NULL
);

CREATE INDEX idx_note_versions_note ON note_versions(note_uid, saved_at DESC, id DESC);
"#;

/// Schema v26 -> v27: additive payments.
///
/// A job payment and a loan repayment become synced child rows rather than a
/// counter rewritten on the parent. Concurrent payments therefore add up
/// instead of competing for one LWW field, and the parent's `paid_cents` /
/// `repaid_cents` (plus `jobs.status`) are derived from the child sums by
/// triggers whenever a child row is inserted, updated or deleted. Existing
/// paid and repaid totals are backfilled as one synthetic child row each so
/// no upgrade loses money.
///
/// Additive: a pre-v27 backup imports with empty child tables, which is why
/// `BACKUP_FORMAT_VERSION` stays 5.
pub const MIGRATION_26_27: &str = r#"
CREATE TABLE job_payments (
  id           INTEGER PRIMARY KEY,
  uid          TEXT,
  job_id       INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  paid_date    TEXT NOT NULL,
  created_at   TEXT NOT NULL
);

CREATE TABLE loan_repayments (
  id           INTEGER PRIMARY KEY,
  uid          TEXT,
  loan_id      INTEGER NOT NULL REFERENCES loans(id) ON DELETE CASCADE,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  repaid_date  TEXT NOT NULL,
  created_at   TEXT NOT NULL
);

CREATE INDEX idx_job_payments_job ON job_payments(job_id);
CREATE INDEX idx_loan_repayments_loan ON loan_repayments(loan_id);
CREATE UNIQUE INDEX idx_job_payments_uid ON job_payments(uid);
CREATE UNIQUE INDEX idx_loan_repayments_uid ON loan_repayments(uid);

CREATE TRIGGER trg_job_payments_ai AFTER INSERT ON job_payments BEGIN
  UPDATE jobs
     SET paid_cents = COALESCE((SELECT SUM(amount_cents) FROM job_payments WHERE job_id = NEW.job_id), 0),
         status = CASE
           WHEN COALESCE((SELECT SUM(amount_cents) FROM job_payments WHERE job_id = NEW.job_id), 0) >= total_cents
           THEN 'paid' ELSE 'open' END
   WHERE id = NEW.job_id;
END;

CREATE TRIGGER trg_job_payments_au AFTER UPDATE OF job_id, amount_cents ON job_payments BEGIN
  UPDATE jobs
     SET paid_cents = COALESCE((SELECT SUM(amount_cents) FROM job_payments WHERE job_id = OLD.job_id), 0),
         status = CASE
           WHEN COALESCE((SELECT SUM(amount_cents) FROM job_payments WHERE job_id = OLD.job_id), 0) >= total_cents
           THEN 'paid' ELSE 'open' END
   WHERE id = OLD.job_id;
  UPDATE jobs
     SET paid_cents = COALESCE((SELECT SUM(amount_cents) FROM job_payments WHERE job_id = NEW.job_id), 0),
         status = CASE
           WHEN COALESCE((SELECT SUM(amount_cents) FROM job_payments WHERE job_id = NEW.job_id), 0) >= total_cents
           THEN 'paid' ELSE 'open' END
   WHERE id = NEW.job_id;
END;

CREATE TRIGGER trg_job_payments_ad AFTER DELETE ON job_payments BEGIN
  UPDATE jobs
     SET paid_cents = COALESCE((SELECT SUM(amount_cents) FROM job_payments WHERE job_id = OLD.job_id), 0),
         status = CASE
           WHEN COALESCE((SELECT SUM(amount_cents) FROM job_payments WHERE job_id = OLD.job_id), 0) >= total_cents
           THEN 'paid' ELSE 'open' END
   WHERE id = OLD.job_id;
END;

CREATE TRIGGER trg_jobs_total_au AFTER UPDATE OF total_cents ON jobs BEGIN
  UPDATE jobs
     SET paid_cents = COALESCE((SELECT SUM(amount_cents) FROM job_payments WHERE job_id = NEW.id), 0),
         status = CASE
           WHEN COALESCE((SELECT SUM(amount_cents) FROM job_payments WHERE job_id = NEW.id), 0) >= NEW.total_cents
           THEN 'paid' ELSE 'open' END
   WHERE id = NEW.id;
END;

CREATE TRIGGER trg_loan_repayments_ai AFTER INSERT ON loan_repayments BEGIN
  UPDATE loans
     SET repaid_cents = COALESCE((SELECT SUM(amount_cents) FROM loan_repayments WHERE loan_id = NEW.loan_id), 0)
   WHERE id = NEW.loan_id;
END;

CREATE TRIGGER trg_loan_repayments_au AFTER UPDATE OF loan_id, amount_cents ON loan_repayments BEGIN
  UPDATE loans
     SET repaid_cents = COALESCE((SELECT SUM(amount_cents) FROM loan_repayments WHERE loan_id = OLD.loan_id), 0)
   WHERE id = OLD.loan_id;
  UPDATE loans
     SET repaid_cents = COALESCE((SELECT SUM(amount_cents) FROM loan_repayments WHERE loan_id = NEW.loan_id), 0)
   WHERE id = NEW.loan_id;
END;

CREATE TRIGGER trg_loan_repayments_ad AFTER DELETE ON loan_repayments BEGIN
  UPDATE loans
     SET repaid_cents = COALESCE((SELECT SUM(amount_cents) FROM loan_repayments WHERE loan_id = OLD.loan_id), 0)
   WHERE id = OLD.loan_id;
END;

INSERT INTO job_payments (uid, job_id, amount_cents, paid_date, created_at)
SELECT lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', 1 + (abs(random() % 4)), 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))),
       id, paid_cents, job_date, created_at
  FROM jobs WHERE paid_cents > 0;

INSERT INTO loan_repayments (uid, loan_id, amount_cents, repaid_date, created_at)
SELECT lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', 1 + (abs(random() % 4)), 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))),
       id, repaid_cents, created_at, created_at
  FROM loans WHERE repaid_cents > 0;
"#;

/// Schema v27 -> v28: `trash_items` learns the money types (§13.2, FixWave Session 1).
///
/// Dropped money-row ops, split drops and cascaded children now keep a trace copy
/// in Trash, and the entity type is named by the same CHECK that already lists
/// the seven note/task/shopping types. The table is rebuilt with the wider CHECK
/// and every existing row is copied byte for byte. No column, index or other
/// table changes, so `BACKUP_FORMAT_VERSION` stays 5.
pub const MIGRATION_27_28: &str = r#"
DROP INDEX idx_trash_items_entity;
DROP INDEX idx_trash_items_deleted;

ALTER TABLE trash_items RENAME TO trash_items_v27;

CREATE TABLE trash_items (
  id             INTEGER PRIMARY KEY,
  entity_type    TEXT NOT NULL CHECK (entity_type IN ('note', 'task', 'contact', 'memory', 'journal_entry', 'shopping_list', 'shopping_item', 'wallet', 'income_category', 'expense_category', 'income_entry', 'expense_entry', 'transfer', 'schedule', 'schedule_draft', 'entry_rule', 'entry_split', 'category_target', 'shop', 'job', 'job_payment', 'loan', 'loan_repayment')),
  entity_id      INTEGER NOT NULL CHECK (entity_id > 0),
  snapshot       TEXT NOT NULL CHECK (json_valid(snapshot)),
  deleted_at     TEXT NOT NULL,
  created_at     TEXT NOT NULL
);

INSERT INTO trash_items (id, entity_type, entity_id, snapshot, deleted_at, created_at)
  SELECT id, entity_type, entity_id, snapshot, deleted_at, created_at FROM trash_items_v27;

DROP TABLE trash_items_v27;

CREATE INDEX idx_trash_items_entity ON trash_items(entity_type, entity_id);
CREATE INDEX idx_trash_items_deleted ON trash_items(deleted_at);
"#;

/// The full baseline DDL + seed data. Applied inside a single transaction by
/// `db::init_schema`, which then stamps `user_version`.
pub const BASELINE_SQL: &str = r#"
-- ============================================================
-- Notes & collections
-- ============================================================
CREATE TABLE collections (
  id         INTEGER PRIMARY KEY,
  uid        TEXT,
  name       TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);

CREATE TABLE notes (
  id            INTEGER PRIMARY KEY,
  uid           TEXT,
  title         TEXT NOT NULL DEFAULT '',
  content       TEXT NOT NULL DEFAULT '',
  tags          TEXT NOT NULL DEFAULT '',
  collection_id INTEGER REFERENCES collections(id) ON DELETE SET NULL,
  pinned        INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  archived      INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  -- Schema v25: the text read off this note's page photos (ocr.ts). '' for a
  -- note that is not a document, so no reader needs a NULL branch.
  ocr_text      TEXT NOT NULL DEFAULT ''
);

-- FTS5 index over title/content/tags/folder (and, from v25, the page text),
-- Plain (non-external)
-- FTS table kept in sync by triggers; folder is the collection name at
-- index time. SQLite 3.51 supports plain INSERT/UPDATE/DELETE statements
-- directly on fts5 tables, so the triggers use those instead of the legacy
-- special 'delete' INSERT command (which errors on this SQLCipher build).
--
-- Schema v19 (see MIGRATION_18_19): `unicode61` must index a Burmese word as
-- one token. Its default character classes exclude combining marks, which
-- split `မြို့` into `မ` + `ရ` + …; adding the mark class (`M*`) keeps the
-- syllable whole. `remove_diacritics` stays at its default so Latin
-- `cafe` still folds to `café`.
CREATE VIRTUAL TABLE notes_fts USING fts5(
  title,
  content,
  tags,
  folder,
  ocr_text,
  tokenize="unicode61 categories 'L* N* Co M*'"
);

CREATE TRIGGER notes_fts_ai AFTER INSERT ON notes BEGIN
  INSERT INTO notes_fts(rowid, title, content, tags, folder, ocr_text)
  VALUES (
    new.id,
    new.title,
    new.content,
    new.tags,
    COALESCE((SELECT name FROM collections WHERE id = new.collection_id), ''),
    new.ocr_text
  );
END;

CREATE TRIGGER notes_fts_ad AFTER DELETE ON notes BEGIN
  DELETE FROM notes_fts WHERE rowid = old.id;
END;

-- Only the indexed columns: a pin, an archive or any other non-FTS column
-- used to rewrite this row anyway, which left `notes_fts` at 2.2x the size of
-- the notes it indexes.
CREATE TRIGGER notes_fts_au AFTER UPDATE OF title, content, tags, collection_id, ocr_text ON notes BEGIN
  UPDATE notes_fts
  SET title = new.title,
      content = new.content,
      tags = new.tags,
      folder = COALESCE((SELECT name FROM collections WHERE id = new.collection_id), ''),
      ocr_text = new.ocr_text
  WHERE rowid = new.id;
END;

-- ============================================================
-- Quick capture inbox — see MIGRATION_1_2 above for the
-- rationale. The DDL is repeated rather than shared: `BASELINE_SQL` is one
-- raw string, and a test asserts the migrated structure matches this one.
-- ============================================================
CREATE TABLE inbox_items (
  id             INTEGER PRIMARY KEY,
  uid            TEXT,
  -- Same whitespace rule as MIGRATION_1_2 — one-argument trim() strips spaces
  -- only, so "\n\t" would pass it. A test asserts the two definitions match.
  body           TEXT NOT NULL
                 CHECK (length(trim(body, char(9)||char(10)||char(11)||char(12)||char(13)||' ')) > 0),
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

CREATE INDEX idx_inbox_items_status ON inbox_items(status, id);
CREATE UNIQUE INDEX idx_inbox_items_uid ON inbox_items(uid);

-- ============================================================
-- Relationships — see MIGRATION_2_3 above for the
-- reasoning behind every constraint. Repeated rather than shared:
-- BASELINE_SQL is one raw string, and a test asserts the migrated
-- structure matches this one.
-- ============================================================
CREATE TABLE links (
  id         INTEGER PRIMARY KEY,
  kind       TEXT NOT NULL DEFAULT 'related' CHECK (kind IN ('related')),
  type_a     TEXT NOT NULL CHECK (type_a IN ('note', 'task', 'contact')),
  id_a       INTEGER NOT NULL CHECK (id_a > 0),
  type_b     TEXT NOT NULL CHECK (type_b IN ('note', 'task', 'contact')),
  id_b       INTEGER NOT NULL CHECK (id_b > 0),
  created_at TEXT NOT NULL,
  CHECK (NOT (type_a = type_b AND id_a = id_b)),
  CHECK (type_a < type_b OR (type_a = type_b AND id_a < id_b)),
  UNIQUE (kind, type_a, id_a, type_b, id_b)
);

CREATE INDEX idx_links_a ON links(type_a, id_a);
CREATE INDEX idx_links_b ON links(type_b, id_b);

-- ============================================================
-- Journal
-- ============================================================
CREATE TABLE journal_entries (
  id         INTEGER PRIMARY KEY,
  entry_date TEXT NOT NULL UNIQUE,
  content    TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- ============================================================
-- Budget tracker — money is integer cents everywhere
-- ============================================================
CREATE TABLE wallets (
  id                    INTEGER PRIMARY KEY,
  uid                   TEXT,
  name                  TEXT NOT NULL UNIQUE,
  created_at            TEXT NOT NULL,
  -- Schema v20 (see MIGRATION_19_20): the plain label for where the money
  -- sits, and what the wallet held the day it was counted. No CHECK on the
  -- four kinds, for the reason MIGRATION_16_17 gives: a fixture that steps the
  -- schema back has to DROP this column, and SQLite refuses that while a CHECK
  -- still names it. The repositories are what keep it to the four.
  kind                  TEXT NOT NULL DEFAULT 'cash',
  opening_balance_cents INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE income_categories (
  id         INTEGER PRIMARY KEY,
  uid        TEXT,
  name       TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);

CREATE TABLE expense_categories (
  id         INTEGER PRIMARY KEY,
  uid        TEXT,
  name       TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);

CREATE TABLE income_entries (
  id           INTEGER PRIMARY KEY,
  uid          TEXT,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  category_id  INTEGER NOT NULL REFERENCES income_categories(id),
  wallet_id    INTEGER NOT NULL REFERENCES wallets(id),
  entry_date   TEXT NOT NULL,
  note         TEXT NOT NULL DEFAULT '',
  created_at   TEXT NOT NULL
);

CREATE TABLE expense_entries (
  id           INTEGER PRIMARY KEY,
  uid          TEXT,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  category_id  INTEGER NOT NULL REFERENCES expense_categories(id),
  wallet_id    INTEGER NOT NULL REFERENCES wallets(id),
  entry_date   TEXT NOT NULL,
  note         TEXT NOT NULL DEFAULT '',
  created_at   TEXT NOT NULL
);

-- Wallet-to-wallet transfers — Schema v20 (see MIGRATION_19_20). Money out
-- of one wallet and into another; a cash-out fee is written as its own expense
-- row in the sending wallet, and these two columns only explain it.
CREATE TABLE transfers (
  id              INTEGER PRIMARY KEY,
  uid             TEXT,
  from_wallet_id  INTEGER NOT NULL REFERENCES wallets(id),
  to_wallet_id    INTEGER NOT NULL REFERENCES wallets(id),
  amount_cents    INTEGER NOT NULL CHECK (amount_cents > 0),
  fee_cents       INTEGER NOT NULL DEFAULT 0 CHECK (fee_cents >= 0),
  fee_category_id INTEGER REFERENCES expense_categories(id),
  transfer_date   TEXT NOT NULL,
  note            TEXT NOT NULL DEFAULT '',
  created_at      TEXT NOT NULL,
  CHECK (from_wallet_id <> to_wallet_id),
  CHECK ((fee_cents = 0 AND fee_category_id IS NULL)
         OR (fee_cents > 0 AND fee_category_id IS NOT NULL))
);

-- Per-category monthly cap ; warnings at 80% / over, never blocks.
CREATE TABLE expense_limits (
  id          INTEGER PRIMARY KEY,
  category_id INTEGER NOT NULL UNIQUE REFERENCES expense_categories(id) ON DELETE CASCADE,
  limit_cents INTEGER NOT NULL CHECK (limit_cents > 0)
);

-- A standing bill that DRAFTS instead of posting (schema v21, see
-- MIGRATION_20_21). The draft is the money it owes and has not written; a
-- due cycle becomes a draft the person approves, and approving writes an
-- ordinary expense row.
CREATE TABLE schedules (
  id            INTEGER PRIMARY KEY,
  uid           TEXT,
  name          TEXT NOT NULL,
  amount_cents  INTEGER NOT NULL CHECK (amount_cents > 0),
  category_id   INTEGER NOT NULL REFERENCES expense_categories(id),
  wallet_id     INTEGER NOT NULL REFERENCES wallets(id),
  note          TEXT NOT NULL DEFAULT '',
  day_kind      TEXT NOT NULL DEFAULT 'monthly'
                CHECK (day_kind IN ('monthly', 'weekly')),
  day_of_month  INTEGER,
  weekday       INTEGER,
  start_date    TEXT NOT NULL,
  end_date      TEXT,
  active        INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  next_due_date TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  CHECK (day_kind <> 'monthly' OR (day_of_month BETWEEN 1 AND 31 AND weekday IS NULL)),
  CHECK (day_kind <> 'weekly' OR (weekday BETWEEN 1 AND 7 AND day_of_month IS NULL))
);

CREATE TABLE schedule_drafts (
  id           INTEGER PRIMARY KEY,
  uid          TEXT,
  schedule_id  INTEGER NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
  due_date     TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  category_id  INTEGER NOT NULL REFERENCES expense_categories(id),
  wallet_id    INTEGER NOT NULL REFERENCES wallets(id),
  note         TEXT NOT NULL DEFAULT '',
  status       TEXT NOT NULL DEFAULT 'pending'
               CHECK (status IN ('pending', 'approved', 'skipped')),
  entry_uid    TEXT,
  created_at   TEXT NOT NULL,
  UNIQUE (schedule_id, due_date),
  CHECK ((status = 'approved' AND entry_uid IS NOT NULL)
         OR (status <> 'approved' AND entry_uid IS NULL))
);

CREATE TABLE recurring_payments (
  id            INTEGER PRIMARY KEY,
  title         TEXT NOT NULL,
  amount_cents  INTEGER NOT NULL CHECK (amount_cents > 0),
  category_id   INTEGER REFERENCES expense_categories(id),
  wallet_id     INTEGER REFERENCES wallets(id),
  frequency     TEXT NOT NULL CHECK (frequency IN ('weekly', 'monthly', 'quarterly', 'yearly')),
  next_due_date TEXT NOT NULL,
  note          TEXT NOT NULL DEFAULT '',
  active        INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at    TEXT NOT NULL
);

-- ============================================================
-- Business tracker
-- ============================================================
CREATE TABLE shops (
  id         INTEGER PRIMARY KEY,
  uid        TEXT,
  name       TEXT NOT NULL,
  phone      TEXT NOT NULL DEFAULT '',
  address    TEXT NOT NULL DEFAULT '',
  notes      TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE jobs (
  id            INTEGER PRIMARY KEY,
  uid           TEXT,
  title         TEXT NOT NULL,
  shop_id       INTEGER REFERENCES shops(id),
  total_cents   INTEGER NOT NULL CHECK (total_cents > 0),
  paid_cents    INTEGER NOT NULL DEFAULT 0 CHECK (paid_cents >= 0),
  job_date      TEXT NOT NULL,
  warranty_days INTEGER,
  status        TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'paid')),
  note          TEXT NOT NULL DEFAULT '',
  created_at    TEXT NOT NULL
);

CREATE TABLE payables (
  id           INTEGER PRIMARY KEY,
  title        TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  shop_id      INTEGER REFERENCES shops(id),
  due_date     TEXT,
  paid         INTEGER NOT NULL DEFAULT 0 CHECK (paid IN (0, 1)),
  note         TEXT NOT NULL DEFAULT '',
  created_at   TEXT NOT NULL
);

-- ============================================================
-- Loans — state (open/partial/overdue/closed) is derived, not stored
-- ============================================================
CREATE TABLE loans (
  id           INTEGER PRIMARY KEY,
  uid          TEXT,
  counterparty TEXT NOT NULL,
  direction    TEXT NOT NULL CHECK (direction IN ('lent', 'borrowed')),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  repaid_cents INTEGER NOT NULL DEFAULT 0 CHECK (repaid_cents >= 0),
  due_date     TEXT,
  note         TEXT NOT NULL DEFAULT '',
  created_at   TEXT NOT NULL
);

-- Schema v27: additive payments. Each payment/repayment is its own synced
-- child row; the parent's paid/repaid counter (and a job's status) is derived
-- from the child sums by triggers, so concurrent payments both survive.
CREATE TABLE job_payments (
  id           INTEGER PRIMARY KEY,
  uid          TEXT,
  job_id       INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  paid_date    TEXT NOT NULL,
  created_at   TEXT NOT NULL
);

CREATE TABLE loan_repayments (
  id           INTEGER PRIMARY KEY,
  uid          TEXT,
  loan_id      INTEGER NOT NULL REFERENCES loans(id) ON DELETE CASCADE,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  repaid_date  TEXT NOT NULL,
  created_at   TEXT NOT NULL
);

CREATE INDEX idx_job_payments_job ON job_payments(job_id);
CREATE INDEX idx_loan_repayments_loan ON loan_repayments(loan_id);

CREATE TRIGGER trg_job_payments_ai AFTER INSERT ON job_payments BEGIN
  UPDATE jobs
     SET paid_cents = COALESCE((SELECT SUM(amount_cents) FROM job_payments WHERE job_id = NEW.job_id), 0),
         status = CASE
           WHEN COALESCE((SELECT SUM(amount_cents) FROM job_payments WHERE job_id = NEW.job_id), 0) >= total_cents
           THEN 'paid' ELSE 'open' END
   WHERE id = NEW.job_id;
END;

CREATE TRIGGER trg_job_payments_au AFTER UPDATE OF job_id, amount_cents ON job_payments BEGIN
  UPDATE jobs
     SET paid_cents = COALESCE((SELECT SUM(amount_cents) FROM job_payments WHERE job_id = OLD.job_id), 0),
         status = CASE
           WHEN COALESCE((SELECT SUM(amount_cents) FROM job_payments WHERE job_id = OLD.job_id), 0) >= total_cents
           THEN 'paid' ELSE 'open' END
   WHERE id = OLD.job_id;
  UPDATE jobs
     SET paid_cents = COALESCE((SELECT SUM(amount_cents) FROM job_payments WHERE job_id = NEW.job_id), 0),
         status = CASE
           WHEN COALESCE((SELECT SUM(amount_cents) FROM job_payments WHERE job_id = NEW.job_id), 0) >= total_cents
           THEN 'paid' ELSE 'open' END
   WHERE id = NEW.job_id;
END;

CREATE TRIGGER trg_job_payments_ad AFTER DELETE ON job_payments BEGIN
  UPDATE jobs
     SET paid_cents = COALESCE((SELECT SUM(amount_cents) FROM job_payments WHERE job_id = OLD.job_id), 0),
         status = CASE
           WHEN COALESCE((SELECT SUM(amount_cents) FROM job_payments WHERE job_id = OLD.job_id), 0) >= total_cents
           THEN 'paid' ELSE 'open' END
   WHERE id = OLD.job_id;
END;

CREATE TRIGGER trg_jobs_total_au AFTER UPDATE OF total_cents ON jobs BEGIN
  UPDATE jobs
     SET paid_cents = COALESCE((SELECT SUM(amount_cents) FROM job_payments WHERE job_id = NEW.id), 0),
         status = CASE
           WHEN COALESCE((SELECT SUM(amount_cents) FROM job_payments WHERE job_id = NEW.id), 0) >= NEW.total_cents
           THEN 'paid' ELSE 'open' END
   WHERE id = NEW.id;
END;

CREATE TRIGGER trg_loan_repayments_ai AFTER INSERT ON loan_repayments BEGIN
  UPDATE loans
     SET repaid_cents = COALESCE((SELECT SUM(amount_cents) FROM loan_repayments WHERE loan_id = NEW.loan_id), 0)
   WHERE id = NEW.loan_id;
END;

CREATE TRIGGER trg_loan_repayments_au AFTER UPDATE OF loan_id, amount_cents ON loan_repayments BEGIN
  UPDATE loans
     SET repaid_cents = COALESCE((SELECT SUM(amount_cents) FROM loan_repayments WHERE loan_id = OLD.loan_id), 0)
   WHERE id = OLD.loan_id;
  UPDATE loans
     SET repaid_cents = COALESCE((SELECT SUM(amount_cents) FROM loan_repayments WHERE loan_id = NEW.loan_id), 0)
   WHERE id = NEW.loan_id;
END;

CREATE TRIGGER trg_loan_repayments_ad AFTER DELETE ON loan_repayments BEGIN
  UPDATE loans
     SET repaid_cents = COALESCE((SELECT SUM(amount_cents) FROM loan_repayments WHERE loan_id = OLD.loan_id), 0)
   WHERE id = OLD.loan_id;
END;

-- ============================================================
-- Shopping list
-- ============================================================
CREATE TABLE shopping_lists (
  id         INTEGER PRIMARY KEY,
  uid        TEXT,
  name       TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE shopping_items (
  id         INTEGER PRIMARY KEY,
  uid        TEXT,
  list_id    INTEGER NOT NULL REFERENCES shopping_lists(id) ON DELETE CASCADE,
  text       TEXT NOT NULL,
  done       INTEGER NOT NULL DEFAULT 0 CHECK (done IN (0, 1)),
  sort_order INTEGER NOT NULL DEFAULT 0
);

-- ============================================================
-- Personal
-- ============================================================
-- Schema v17 (see MIGRATION_16_17): the four schedule columns are declared
-- exactly as the migration adds them, so a migrated database and a fresh one
-- have the same shape — with no CHECK on the kind, which `parseSchedule`
-- normalises instead. Deliberately no comment INSIDE the column list:
-- SQLite's DROP COLUMN rebuilds the table's text, and a comment above a
-- removed column swallows the rest of the statement (a test drops these).
CREATE TABLE habits (
  id            INTEGER PRIMARY KEY,
  uid           TEXT,
  name          TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  schedule_kind TEXT NOT NULL DEFAULT 'daily',
  schedule_days TEXT NOT NULL DEFAULT '',
  weekly_target INTEGER,
  target_amount INTEGER NOT NULL DEFAULT 0
);

-- Schema v17 (see MIGRATION_16_17): a skipped scheduled day keeps
-- `done = 0`, so a skip is still never read as a check-in, and `amount` is
-- the measurable check-in's value (0 = plain "done"). Same no-comment rule
-- inside the list as `habits` above.
CREATE TABLE habit_logs (
  id       INTEGER PRIMARY KEY,
  uid      TEXT,
  habit_id INTEGER NOT NULL REFERENCES habits(id) ON DELETE CASCADE,
  log_date TEXT NOT NULL,
  done     INTEGER NOT NULL DEFAULT 1 CHECK (done IN (0, 1)),
  skipped  INTEGER NOT NULL DEFAULT 0,
  amount   INTEGER NOT NULL DEFAULT 0,
  UNIQUE (habit_id, log_date)
);

-- Water reminder (schema v15, see MIGRATION_14_15 for the rationale).
CREATE TABLE water_logs (
  uid        TEXT PRIMARY KEY,
  amount_ml  INTEGER NOT NULL CHECK (amount_ml > 0),
  logged_at  TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_water_logs_logged_at ON water_logs(logged_at);

CREATE TABLE tasks (
  id         INTEGER PRIMARY KEY,
  uid        TEXT,
  title      TEXT NOT NULL,
  due_date   TEXT,
  done       INTEGER NOT NULL DEFAULT 0 CHECK (done IN (0, 1)),
  repeat     TEXT NOT NULL DEFAULT 'none' CHECK (repeat IN ('none', 'daily', 'weekly', 'monthly')),
  note       TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE reminders (
  id         INTEGER PRIMARY KEY,
  uid        TEXT,
  title      TEXT NOT NULL,
  remind_at  TEXT NOT NULL,
  repeat     TEXT NOT NULL DEFAULT 'none' CHECK (repeat IN ('none', 'daily', 'weekly', 'monthly')),
  note       TEXT NOT NULL DEFAULT '',
  fired      INTEGER NOT NULL DEFAULT 0 CHECK (fired IN (0, 1)),
  created_at TEXT NOT NULL
);

CREATE TABLE contacts (
  id         INTEGER PRIMARY KEY,
  name       TEXT NOT NULL,
  address    TEXT NOT NULL DEFAULT '',
  birthday   TEXT,
  notes      TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  -- Schema v16 (see MIGRATION_15_16): the fields a .vcf import carries.
  org        TEXT NOT NULL DEFAULT '',
  title      TEXT NOT NULL DEFAULT '',
  nickname   TEXT NOT NULL DEFAULT '',
  photo      TEXT NOT NULL DEFAULT ''
);

CREATE TABLE contact_channels (
  id         INTEGER PRIMARY KEY,
  contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL CHECK (kind IN ('phone', 'email', 'other')),
  value      TEXT NOT NULL,
  is_primary INTEGER NOT NULL DEFAULT 0 CHECK (is_primary IN (0, 1)),
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE contact_tags (
  id         INTEGER PRIMARY KEY,
  contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  tag        TEXT NOT NULL,
  UNIQUE (contact_id, tag)
);

CREATE TABLE memories (
  id          INTEGER PRIMARY KEY,
  title       TEXT NOT NULL,
  memory_date TEXT NOT NULL,
  note        TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL
);

-- ============================================================
-- Gallery — files live under photos/<yyyy>/<mm>/<sha256>.<ext>
-- ; the DB keeps the relative path.
-- ============================================================
CREATE TABLE photos (
  id         INTEGER PRIMARY KEY,
  rel_path   TEXT NOT NULL UNIQUE,
  sha256     TEXT NOT NULL,
  ext        TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  taken_date TEXT,
  note       TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE photo_refs (
  id          INTEGER PRIMARY KEY,
  photo_id    INTEGER NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
  entity_type TEXT NOT NULL CHECK (entity_type IN ('note', 'memory', 'job')),
  entity_id   INTEGER NOT NULL
);

-- ============================================================
-- Vault — AES-256-GCM ciphertext; salt + IV per item (plain base64)
-- ============================================================
CREATE TABLE vault_items (
  id         INTEGER PRIMARY KEY,
  uid        TEXT,
  title      TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  salt       TEXT NOT NULL,
  iv         TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- ============================================================
-- Trash and recoverable deletion. A versioned snapshot Trash so
-- child rows, links and attachments survive until a restore. Snapshot data
-- is JSON stored as TEXT; entities are restored with ID-collision remapping
-- handled by the application layer.
-- ============================================================
CREATE TABLE trash_items (
  id             INTEGER PRIMARY KEY,
  entity_type    TEXT NOT NULL CHECK (entity_type IN ('note', 'task', 'contact', 'memory', 'journal_entry', 'shopping_list', 'shopping_item', 'wallet', 'income_category', 'expense_category', 'income_entry', 'expense_entry', 'transfer', 'schedule', 'schedule_draft', 'entry_rule', 'entry_split', 'category_target', 'shop', 'job', 'job_payment', 'loan', 'loan_repayment')),
  entity_id      INTEGER NOT NULL CHECK (entity_id > 0),
  snapshot       TEXT NOT NULL CHECK (json_valid(snapshot)),
  deleted_at     TEXT NOT NULL,
  created_at     TEXT NOT NULL
);
CREATE INDEX idx_trash_items_entity ON trash_items(entity_type, entity_id);
CREATE INDEX idx_trash_items_deleted ON trash_items(deleted_at);

-- ============================================================
-- Settings — key/value: PIN hash, security question, theme…
-- ============================================================
-- `value` must stay NOT NULL: the backup import uses a deliberately failing
-- INSERT of a NULL value into this column as its foreign-key canary
-- (`backup.ts`), and a default or a dropped NOT NULL
-- would turn that canary into a silent no-op. A Rust test pins the flag.
CREATE TABLE settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- ============================================================
-- Saved searches — see MIGRATION_18_19 and D1. A saved filter is one
-- synced record, so `uid` is its identity; the search text keeps its
-- operators verbatim and the three controls beside it are stored as the
-- dialog holds them ('' = no bound, 'all' = every entity type).
-- ============================================================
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

-- ============================================================
-- Indexes on hot paths
-- ============================================================
CREATE INDEX idx_income_entries_date ON income_entries(entry_date);
CREATE INDEX idx_expense_entries_date ON expense_entries(entry_date);
CREATE INDEX idx_recurring_next_due ON recurring_payments(next_due_date);
CREATE INDEX idx_jobs_status ON jobs(status);
CREATE INDEX idx_loans_due ON loans(due_date);
CREATE INDEX idx_habit_logs_habit ON habit_logs(habit_id);
CREATE INDEX idx_tasks_due ON tasks(due_date);
CREATE INDEX idx_photo_refs_entity ON photo_refs(entity_type, entity_id);
CREATE INDEX idx_notes_collection ON notes(collection_id);
CREATE INDEX idx_contact_channels_contact ON contact_channels(contact_id);
CREATE INDEX idx_reminders_fired_at ON reminders(fired, remind_at);
-- A photo may be linked to one entity once: see MIGRATION_4_5.
CREATE UNIQUE INDEX idx_photo_refs_unique
  ON photo_refs(photo_id, entity_type, entity_id);

-- The audit's hot-path set: see MIGRATION_5_6 for what each one serves.
CREATE INDEX idx_notes_browse ON notes(archived, pinned DESC, updated_at DESC, id DESC);
CREATE INDEX idx_photos_created ON photos(created_at);
CREATE INDEX idx_memories_date ON memories(memory_date);
-- On-this-day filters a month-day across every year (see MIGRATION_13_14): an
-- expression index, so the row shape and the backup payload are unchanged.
CREATE INDEX idx_memories_month_day ON memories(substr(memory_date, 6, 5));
CREATE INDEX idx_habit_logs_date ON habit_logs(log_date);
CREATE INDEX idx_income_cat_date ON income_entries(category_id, entry_date);
CREATE INDEX idx_expense_cat_date ON expense_entries(category_id, entry_date);
CREATE INDEX idx_jobs_shop ON jobs(shop_id);
CREATE INDEX idx_payables_paid_due ON payables(paid, due_date);
CREATE INDEX idx_shopping_order ON shopping_items(list_id, sort_order);

-- The wallet side of the ledger (see MIGRATION_12_13): wallet_id filters, the
-- ledger sorts by entry_date then id within one wallet, and amount_cents makes
-- the balance sums covering.
CREATE INDEX idx_income_wallet_date ON income_entries(wallet_id, entry_date, id, amount_cents);
CREATE INDEX idx_expense_wallet_date ON expense_entries(wallet_id, entry_date, id, amount_cents);

-- Schema v20 (see MIGRATION_19_20): a balance sums a transfer by the wallet
-- it moves money out of and into, on a covering column.
CREATE INDEX idx_transfers_from ON transfers(from_wallet_id, amount_cents);
CREATE INDEX idx_transfers_to ON transfers(to_wallet_id, amount_cents);


-- Cross-device identity (docs/ANDROID_DESIGN.md, UID contract). One UUID v4
-- per synced row, minted by the client that creates it; NULL only for rows a
-- test fixture inserted without one, which is why the column is nullable
-- rather than NOT NULL — SQLite cannot add a NOT NULL column to a populated
-- table without rebuilding it (see MIGRATION_6_7).
CREATE UNIQUE INDEX idx_collections_uid ON collections(uid);
CREATE UNIQUE INDEX idx_notes_uid ON notes(uid);
CREATE UNIQUE INDEX idx_tasks_uid ON tasks(uid);
CREATE UNIQUE INDEX idx_reminders_uid ON reminders(uid);
CREATE UNIQUE INDEX idx_wallets_uid ON wallets(uid);
CREATE UNIQUE INDEX idx_transfers_uid ON transfers(uid);
CREATE UNIQUE INDEX idx_schedules_uid ON schedules(uid);
CREATE UNIQUE INDEX idx_schedule_drafts_uid ON schedule_drafts(uid);

CREATE INDEX idx_schedule_drafts_status ON schedule_drafts(status, due_date);

-- Schema v22: a rule the entry form prefills from, and the parts of one
-- payment. A part is a row of its own entry, written with it and cascading
-- away with it; the parts sum to the entry's amount.
CREATE TABLE entry_rules (
  id          INTEGER PRIMARY KEY,
  uid         TEXT,
  match_text  TEXT NOT NULL,
  category_id INTEGER NOT NULL REFERENCES expense_categories(id),
  wallet_id   INTEGER REFERENCES wallets(id),
  created_at  TEXT NOT NULL
);

CREATE TABLE entry_splits (
  id           INTEGER PRIMARY KEY,
  uid          TEXT,
  entry_id     INTEGER NOT NULL REFERENCES expense_entries(id) ON DELETE CASCADE,
  category_id  INTEGER NOT NULL REFERENCES expense_categories(id),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  created_at   TEXT NOT NULL
);

CREATE UNIQUE INDEX idx_entry_rules_uid ON entry_rules(uid);
CREATE UNIQUE INDEX idx_entry_rules_match ON entry_rules(match_text);
CREATE UNIQUE INDEX idx_entry_splits_uid ON entry_splits(uid);
CREATE INDEX idx_entry_splits_entry ON entry_splits(entry_id, amount_cents);
CREATE INDEX idx_entry_splits_category ON entry_splits(category_id, amount_cents);

-- Schema v23: what a category should cost this month — a monthly target or a
-- goal-by-date (the monthly amount is computed), with optional rollover.
CREATE TABLE category_targets (
  id           INTEGER PRIMARY KEY,
  uid          TEXT,
  category_id  INTEGER NOT NULL UNIQUE REFERENCES expense_categories(id) ON DELETE CASCADE,
  target_cents INTEGER CHECK (target_cents IS NULL OR target_cents > 0),
  rollover     INTEGER NOT NULL DEFAULT 0,
  goal_cents   INTEGER CHECK (goal_cents IS NULL OR goal_cents > 0),
  goal_date    TEXT,
  created_at   TEXT NOT NULL,
  CHECK ((target_cents IS NOT NULL AND goal_cents IS NULL AND goal_date IS NULL)
      OR (target_cents IS NULL AND goal_cents IS NOT NULL AND goal_date IS NOT NULL))
);

CREATE UNIQUE INDEX idx_category_targets_uid ON category_targets(uid);

-- Schema v24: the health module (see MIGRATION_23_24 for the rationale).
CREATE TABLE mood_logs (
  uid             TEXT PRIMARY KEY,
  log_date        TEXT NOT NULL,
  mood            INTEGER NOT NULL CHECK (mood BETWEEN 1 AND 5),
  energy          INTEGER NOT NULL DEFAULT 3 CHECK (energy BETWEEN 1 AND 5),
  sleep_hours     REAL NOT NULL DEFAULT 0 CHECK (sleep_hours >= 0 AND sleep_hours <= 24),
  activities      TEXT NOT NULL DEFAULT '',
  show_in_journal INTEGER NOT NULL DEFAULT 1 CHECK (show_in_journal IN (0, 1)),
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);

CREATE INDEX idx_mood_logs_date ON mood_logs(log_date);

CREATE TABLE medications (
  uid        TEXT PRIMARY KEY,
  name       TEXT NOT NULL
             CHECK (length(trim(name, char(9)||char(10)||char(11)||char(12)||char(13)||' ')) > 0),
  dose       TEXT NOT NULL DEFAULT '',
  times      TEXT NOT NULL DEFAULT '',
  start_date TEXT NOT NULL DEFAULT '',
  end_date   TEXT NOT NULL DEFAULT '',
  notes      TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE medication_doses (
  uid            TEXT PRIMARY KEY,
  medication_uid TEXT NOT NULL,
  due_at         TEXT NOT NULL,
  status         TEXT NOT NULL CHECK (status IN ('taken', 'missed', 'snoozed')),
  snoozed_to     TEXT,
  snoozes        INTEGER NOT NULL DEFAULT 0 CHECK (snoozes >= 0),
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);

CREATE INDEX idx_medication_doses_due ON medication_doses(due_at);

CREATE TABLE health_logs (
  uid        TEXT PRIMARY KEY,
  log_date   TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('symptom', 'sick_day', 'clinic', 'weight')),
  note       TEXT NOT NULL DEFAULT '',
  value      REAL,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_health_logs_date ON health_logs(log_date);

-- Schema v26: a note's earlier versions (see MIGRATION_25_26).
CREATE TABLE note_versions (
  id       INTEGER PRIMARY KEY,
  note_uid TEXT NOT NULL,
  snapshot TEXT NOT NULL CHECK (json_valid(snapshot)),
  saved_at TEXT NOT NULL
);

CREATE INDEX idx_note_versions_note ON note_versions(note_uid, saved_at DESC, id DESC);

CREATE UNIQUE INDEX idx_income_categories_uid ON income_categories(uid);
CREATE UNIQUE INDEX idx_expense_categories_uid ON expense_categories(uid);
CREATE UNIQUE INDEX idx_income_entries_uid ON income_entries(uid);
CREATE UNIQUE INDEX idx_expense_entries_uid ON expense_entries(uid);
CREATE UNIQUE INDEX idx_shops_uid ON shops(uid);
CREATE UNIQUE INDEX idx_jobs_uid ON jobs(uid);
CREATE UNIQUE INDEX idx_loans_uid ON loans(uid);
CREATE UNIQUE INDEX idx_job_payments_uid ON job_payments(uid);
CREATE UNIQUE INDEX idx_loan_repayments_uid ON loan_repayments(uid);
CREATE UNIQUE INDEX idx_habits_uid ON habits(uid);
CREATE UNIQUE INDEX idx_habit_logs_uid ON habit_logs(uid);
CREATE UNIQUE INDEX idx_shopping_lists_uid ON shopping_lists(uid);
CREATE UNIQUE INDEX idx_shopping_items_uid ON shopping_items(uid);
CREATE UNIQUE INDEX idx_vault_items_uid ON vault_items(uid);

-- ============================================================
-- Sync storage — see MIGRATION_7_8 for why each column exists. Repeated
-- rather than shared because BASELINE_SQL is one raw string; a test asserts
-- the migrated structure matches this one.
-- ============================================================
CREATE TABLE sync_state (
  id               INTEGER PRIMARY KEY CHECK (id = 1),
  device_id        TEXT NOT NULL CHECK (length(device_id) = 36),
  data_generation  INTEGER NOT NULL DEFAULT 1 CHECK (data_generation > 0),
  lamport          INTEGER NOT NULL DEFAULT 0 CHECK (lamport >= 0),
  last_seq         INTEGER NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
  re_pair_required INTEGER NOT NULL DEFAULT 0 CHECK (re_pair_required IN (0, 1)),
  updated_at       TEXT NOT NULL
);

CREATE TABLE sync_outbox (
  id           INTEGER PRIMARY KEY,
  device_id    TEXT NOT NULL,
  seq          INTEGER NOT NULL CHECK (seq > 0),
  op_id        TEXT NOT NULL UNIQUE,
  entity_table TEXT NOT NULL,
  entity_uid   TEXT NOT NULL,
  op           TEXT NOT NULL CHECK (op IN ('create', 'update', 'toggle', 'delete')),
  base_counter INTEGER NOT NULL DEFAULT 0 CHECK (base_counter >= 0),
  counter      INTEGER NOT NULL CHECK (counter > 0),
  field_stamps TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(field_stamps)),
  payload      TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(payload)),
  created_at   TEXT NOT NULL,
  UNIQUE (device_id, seq)
);

CREATE INDEX idx_sync_outbox_seq ON sync_outbox(seq);
CREATE INDEX idx_sync_outbox_entity ON sync_outbox(entity_table, entity_uid);

CREATE TABLE sync_outbox_delivery (
  outbox_id INTEGER NOT NULL REFERENCES sync_outbox(id) ON DELETE CASCADE,
  peer_id   TEXT NOT NULL,
  acked_at  TEXT NOT NULL,
  PRIMARY KEY (outbox_id, peer_id)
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

CREATE INDEX idx_sync_tombstones_entity ON sync_tombstones(entity_table, entity_uid);

CREATE TABLE sync_tombstone_acks (
  tombstone_id INTEGER NOT NULL REFERENCES sync_tombstones(id) ON DELETE CASCADE,
  peer_id      TEXT NOT NULL,
  acked_at     TEXT NOT NULL,
  PRIMARY KEY (tombstone_id, peer_id)
);

CREATE TABLE sync_peers (
  device_id    TEXT PRIMARY KEY,
  pairing_id   TEXT,
  display_name TEXT NOT NULL DEFAULT '',
  public_key   TEXT,
  generation   INTEGER NOT NULL,
  cursor_in    INTEGER NOT NULL DEFAULT 0 CHECK (cursor_in >= 0),
  cursor_out   INTEGER NOT NULL DEFAULT 0 CHECK (cursor_out >= 0),
  revoked_at   TEXT,
  created_at   TEXT NOT NULL
);

-- v9: the stamp of the value a row currently holds (§4.2). `sync_outbox`
-- carries the stamps of operations and is pruned once every peer acks (§6.5),
-- so a snapshot needs this durable per-row copy. Counter 0 means pre-history:
-- the row predates any stamp this database can claim.
CREATE TABLE sync_row_stamps (
  entity_table TEXT NOT NULL,
  entity_uid   TEXT NOT NULL,
  counter      INTEGER NOT NULL CHECK (counter >= 0),
  device_id    TEXT NOT NULL,
  op_id        TEXT NOT NULL,
  field_stamps TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(field_stamps)),
  updated_at   TEXT NOT NULL,
  PRIMARY KEY (entity_table, entity_uid)
);

CREATE INDEX idx_sync_row_stamps_uid ON sync_row_stamps(entity_uid);

-- v11: the uid a same-name fold retired, and the uid that survived it
-- (MIGRATION_10_11 carries the reasoning).
CREATE TABLE sync_uid_aliases (
  entity_table TEXT NOT NULL,
  loser_uid    TEXT NOT NULL,
  winner_uid   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  PRIMARY KEY (entity_table, loser_uid),
  CHECK (loser_uid != winner_uid)
);

CREATE INDEX idx_sync_uid_aliases_winner ON sync_uid_aliases(winner_uid);

-- v12: the delete a §5.4 GC pruned, so a stale create cannot resurrect the
-- row it deleted (MIGRATION_11_12 carries the reasoning).
CREATE TABLE sync_tombstone_gc_log (
  entity_table TEXT NOT NULL,
  entity_uid   TEXT NOT NULL,
  counter      INTEGER NOT NULL CHECK (counter >= 0),
  device_id    TEXT NOT NULL,
  op_id        TEXT NOT NULL,
  pruned_at    TEXT NOT NULL,
  PRIMARY KEY (entity_table, entity_uid)
);

CREATE INDEX idx_sync_tombstone_gc_log_uid ON sync_tombstone_gc_log(entity_uid);

-- The flagged §13.1 marker: nullable and unread until that decision is made.
ALTER TABLE reminders ADD COLUMN created_by_device_id TEXT;

INSERT INTO sync_state (id, device_id, data_generation, lamport, last_seq, re_pair_required, updated_at)
SELECT 1, lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', 1 + (abs(random() % 4)), 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))), 1, 0, 0, 0, strftime('%Y-%m-%d', 'now', 'localtime')
WHERE NOT EXISTS (SELECT 1 FROM sync_state);

-- ============================================================
-- Seed data : default wallets + seeded categories. One-time
-- baseline seeds only — user deletions stick, nothing re-seeds later.
-- ============================================================
INSERT INTO wallets (name, kind, created_at) VALUES
  ('Cash',       'cash',   strftime('%Y-%m-%d', 'now', 'localtime')),
  ('Kpay',       'mobile', strftime('%Y-%m-%d', 'now', 'localtime')),
  ('Wave Money', 'mobile', strftime('%Y-%m-%d', 'now', 'localtime')),
  ('CB Pay',     'mobile', strftime('%Y-%m-%d', 'now', 'localtime')),
  ('Banking',    'bank',   strftime('%Y-%m-%d', 'now', 'localtime'));

INSERT INTO expense_categories (name, created_at) VALUES
  ('Food',      strftime('%Y-%m-%d', 'now', 'localtime')),
  ('Transport', strftime('%Y-%m-%d', 'now', 'localtime')),
  ('Rent',      strftime('%Y-%m-%d', 'now', 'localtime')),
  ('Health',    strftime('%Y-%m-%d', 'now', 'localtime')),
  ('Education', strftime('%Y-%m-%d', 'now', 'localtime')),
  ('Bills',     strftime('%Y-%m-%d', 'now', 'localtime')),
  ('Other',     strftime('%Y-%m-%d', 'now', 'localtime'));

INSERT INTO income_categories (name, created_at) VALUES
  ('Business', strftime('%Y-%m-%d', 'now', 'localtime')),
  ('Salary',   strftime('%Y-%m-%d', 'now', 'localtime')),
  ('Gift',     strftime('%Y-%m-%d', 'now', 'localtime')),
  ('Other',    strftime('%Y-%m-%d', 'now', 'localtime'));

-- Seeded rows are records: give them the identity every synced row carries
-- (the same UUID v4 expression MIGRATION_6_7 backfills with).
UPDATE wallets SET uid = lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', 1 + (abs(random() % 4)), 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))) WHERE uid IS NULL;
UPDATE expense_categories SET uid = lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', 1 + (abs(random() % 4)), 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))) WHERE uid IS NULL;
UPDATE income_categories SET uid = lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', 1 + (abs(random() % 4)), 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))) WHERE uid IS NULL;
"#;

#[cfg(test)]
mod sync_table_list_tests {
    use super::SYNCED_TABLES;

    /// The pairing table order is checked in as `docs/sync-tables.json` and
    /// read by the TypeScript suite too (Ember audit M9). A table added on one
    /// side of the pairing now fails a check instead of drifting silently.
    #[test]
    fn synced_tables_match_the_checked_in_list() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../docs/sync-tables.json");
        let text = std::fs::read_to_string(path).expect("docs/sync-tables.json is readable");
        let names: Vec<&str> = text.split('"').skip(1).step_by(2).collect();
        assert_eq!(SYNCED_TABLES.to_vec(), names);
    }
}
