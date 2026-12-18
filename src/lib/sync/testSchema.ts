/**
 * The fixture a sync test runs on: the Stage 1 tables, the tables the Trash
 * delete path reads, Budget's two, and the real sync storage.
 *
 * The sync DDL is sliced out of `src-tauri/src/schema.rs` rather than retyped,
 * for the reason `store.test.ts` gives: a copy here would let the test and the
 * app disagree about the schema the repositories actually write into.
 *
 * Since Stage 1's recording, a repository write commits its outbox op in the
 * same batch (§6.1) — so any test that exercises a mutating repository method
 * against real SQLite needs these tables, even when the test is about
 * something else entirely.
 *
 * Two statements of the real v9 block are deliberately not applied:
 *
 *  * `ALTER TABLE reminders ADD COLUMN created_by_device_id` — a fixture that
 *    cares about that column declares it, and a fixture that has no
 *    `reminders` table must not be forced to grow one;
 *  * the seeded identity `INSERT` — replaced by a device id the caller names,
 *    so a two-device test can give each store its own (§4.2's tie-break).
 */
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type {
  BatchStatement,
  DataDriver,
  ExecuteOutcome,
  Queryable,
} from "../../data/driver.ts";

const SCHEMA_RS = readFileSync(
  new URL("../../../src-tauri/src/schema.rs", import.meta.url),
  "utf8",
);

/** The device id a fixture is stamped under when the caller does not choose. */
export const FIXTURE_DEVICE_ID = "11111111-1111-4111-8111-111111111111";

/**
 * The Stage 1 tables, the tables the Trash delete path reads, and Budget's five
 * (§12.2: `wallets`, both category tables, both ledger tables).
 *
 * `reminders.created_by_device_id` is declared here because the v9 baseline
 * block's `ALTER TABLE` is skipped — this fixture cares about that column, so
 * it states the column.
 */
export const STAGE_ONE_FIXTURE = `
CREATE TABLE collections (
  id INTEGER PRIMARY KEY,
  uid TEXT,
  name TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);
CREATE TABLE notes (
  id INTEGER PRIMARY KEY,
  uid TEXT,
  title TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL DEFAULT '',
  tags TEXT NOT NULL DEFAULT '',
  collection_id INTEGER REFERENCES collections(id) ON DELETE SET NULL,
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  ocr_text TEXT NOT NULL DEFAULT ''
);
CREATE TABLE note_versions (
  id INTEGER PRIMARY KEY,
  note_uid TEXT NOT NULL,
  snapshot TEXT NOT NULL CHECK (json_valid(snapshot)),
  saved_at TEXT NOT NULL
);
CREATE INDEX idx_note_versions_note ON note_versions(note_uid, saved_at DESC, id DESC);
CREATE TABLE tasks (
  id INTEGER PRIMARY KEY,
  uid TEXT,
  title TEXT NOT NULL,
  due_date TEXT,
  done INTEGER NOT NULL DEFAULT 0 CHECK (done IN (0, 1)),
  repeat TEXT NOT NULL DEFAULT 'none' CHECK (repeat IN ('none', 'daily', 'weekly', 'monthly')),
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE TABLE reminders (
  id INTEGER PRIMARY KEY,
  uid TEXT,
  title TEXT NOT NULL,
  remind_at TEXT NOT NULL,
  repeat TEXT NOT NULL DEFAULT 'none' CHECK (repeat IN ('none', 'daily', 'weekly', 'monthly')),
  note TEXT NOT NULL DEFAULT '',
  fired INTEGER NOT NULL DEFAULT 0 CHECK (fired IN (0, 1)),
  created_at TEXT NOT NULL,
  created_by_device_id TEXT
);
CREATE TABLE shopping_lists (
  id INTEGER PRIMARY KEY,
  uid TEXT,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE shopping_items (
  id INTEGER PRIMARY KEY,
  uid TEXT,
  list_id INTEGER NOT NULL REFERENCES shopping_lists(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  done INTEGER NOT NULL DEFAULT 0 CHECK (done IN (0, 1)),
  sort_order INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE habits (
  id INTEGER PRIMARY KEY,
  uid TEXT,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  schedule_kind TEXT NOT NULL DEFAULT 'daily',
  schedule_days TEXT NOT NULL DEFAULT '',
  weekly_target INTEGER,
  target_amount INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE habit_logs (
  id INTEGER PRIMARY KEY,
  uid TEXT,
  habit_id INTEGER NOT NULL REFERENCES habits(id) ON DELETE CASCADE,
  log_date TEXT NOT NULL,
  done INTEGER NOT NULL DEFAULT 1 CHECK (done IN (0, 1)),
  skipped INTEGER NOT NULL DEFAULT 0,
  amount INTEGER NOT NULL DEFAULT 0,
  UNIQUE (habit_id, log_date)
);
-- Schema v15: the water ledger, whose uid IS its primary key.
CREATE TABLE water_logs (
  uid TEXT PRIMARY KEY,
  amount_ml INTEGER NOT NULL CHECK (amount_ml > 0),
  logged_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
-- Schema v24: the health module, uid-primary-keyed like the water ledger.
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
CREATE TABLE medications (
  uid        TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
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
CREATE TABLE health_logs (
  uid        TEXT PRIMARY KEY,
  log_date   TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('symptom', 'sick_day', 'clinic', 'weight')),
  note       TEXT NOT NULL DEFAULT '',
  value      REAL,
  created_at TEXT NOT NULL
);
-- Schema v20: the wallet's kind and opening balance, and transfers between
-- wallets. Declared so the recording and engine tests can write them.
CREATE TABLE wallets (
  id INTEGER PRIMARY KEY,
  uid TEXT,
  name TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'cash',
  opening_balance_cents INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE expense_categories (
  id INTEGER PRIMARY KEY,
  uid TEXT,
  name TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);
CREATE TABLE income_categories (
  id INTEGER PRIMARY KEY,
  uid TEXT,
  name TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);
CREATE TABLE income_entries (
  id INTEGER PRIMARY KEY,
  uid TEXT,
  amount_cents INTEGER NOT NULL,
  category_id INTEGER NOT NULL REFERENCES income_categories(id),
  wallet_id INTEGER NOT NULL REFERENCES wallets(id),
  entry_date TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE TABLE expense_entries (
  id INTEGER PRIMARY KEY,
  uid TEXT,
  amount_cents INTEGER NOT NULL,
  category_id INTEGER NOT NULL REFERENCES expense_categories(id),
  wallet_id INTEGER NOT NULL REFERENCES wallets(id),
  entry_date TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE TABLE transfers (
  id INTEGER PRIMARY KEY,
  uid TEXT,
  from_wallet_id INTEGER NOT NULL REFERENCES wallets(id),
  to_wallet_id INTEGER NOT NULL REFERENCES wallets(id),
  amount_cents INTEGER NOT NULL,
  fee_cents INTEGER NOT NULL DEFAULT 0,
  fee_category_id INTEGER REFERENCES expense_categories(id),
  transfer_date TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
-- Schema v21: a standing bill that drafts, never posts.
CREATE TABLE schedules (
  id INTEGER PRIMARY KEY,
  uid TEXT,
  name TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  category_id INTEGER NOT NULL REFERENCES expense_categories(id),
  wallet_id INTEGER NOT NULL REFERENCES wallets(id),
  note TEXT NOT NULL DEFAULT '',
  day_kind TEXT NOT NULL CHECK (day_kind IN ('monthly', 'weekly')),
  day_of_month INTEGER,
  weekday INTEGER,
  start_date TEXT NOT NULL,
  end_date TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  next_due_date TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE entry_rules (
  id INTEGER PRIMARY KEY, uid TEXT, match_text TEXT NOT NULL,
  category_id INTEGER NOT NULL REFERENCES expense_categories(id),
  wallet_id INTEGER REFERENCES wallets(id), created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX idx_entry_rules_match ON entry_rules(match_text);
CREATE TABLE category_targets (
  id INTEGER PRIMARY KEY, uid TEXT,
  category_id INTEGER NOT NULL UNIQUE REFERENCES expense_categories(id) ON DELETE CASCADE,
  target_cents INTEGER, rollover INTEGER NOT NULL DEFAULT 0,
  goal_cents INTEGER, goal_date TEXT, created_at TEXT NOT NULL,
  CHECK ((target_cents IS NOT NULL AND goal_cents IS NULL AND goal_date IS NULL)
      OR (target_cents IS NULL AND goal_cents IS NOT NULL AND goal_date IS NOT NULL))
);
CREATE TABLE entry_splits (
  id INTEGER PRIMARY KEY, uid TEXT,
  entry_id INTEGER NOT NULL REFERENCES expense_entries(id) ON DELETE CASCADE,
  category_id INTEGER NOT NULL REFERENCES expense_categories(id),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  created_at TEXT NOT NULL
);
CREATE TABLE schedule_drafts (
  id INTEGER PRIMARY KEY,
  uid TEXT,
  schedule_id INTEGER NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
  due_date TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  category_id INTEGER NOT NULL REFERENCES expense_categories(id),
  wallet_id INTEGER NOT NULL REFERENCES wallets(id),
  note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  entry_uid TEXT,
  created_at TEXT NOT NULL
);
-- Business and Loans (§12.2): shops is desktop-owned, jobs and loans are
-- create-only, and payables is §2.2 — declared so the recording and engine
-- tests can write every one of them.
CREATE TABLE shops (
  id INTEGER PRIMARY KEY,
  uid TEXT,
  name TEXT NOT NULL,
  phone TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE TABLE jobs (
  id INTEGER PRIMARY KEY,
  uid TEXT,
  title TEXT NOT NULL,
  shop_id INTEGER REFERENCES shops(id),
  total_cents INTEGER NOT NULL CHECK (total_cents > 0),
  paid_cents INTEGER NOT NULL DEFAULT 0 CHECK (paid_cents >= 0),
  job_date TEXT NOT NULL,
  warranty_days INTEGER,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'paid')),
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
-- §12.3's Vault: the rows a Stage 3 sync carries, and the settings table its
-- receiving side writes the marker, verifier and generation into.
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE vault_items (
  id INTEGER PRIMARY KEY,
  uid TEXT,
  title TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  salt TEXT NOT NULL,
  iv TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX idx_vault_items_uid ON vault_items(uid);

CREATE TABLE payables (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  shop_id INTEGER REFERENCES shops(id),
  due_date TEXT,
  paid INTEGER NOT NULL DEFAULT 0 CHECK (paid IN (0, 1)),
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE TABLE loans (
  id INTEGER PRIMARY KEY,
  uid TEXT,
  counterparty TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('lent', 'borrowed')),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  repaid_cents INTEGER NOT NULL DEFAULT 0 CHECK (repaid_cents >= 0),
  due_date TEXT,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
-- Schema v27: additive payment child rows; parent totals derive from sums.
CREATE TABLE job_payments (
  id INTEGER PRIMARY KEY,
  uid TEXT,
  job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  paid_date TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE loan_repayments (
  id INTEGER PRIMARY KEY,
  uid TEXT,
  loan_id INTEGER NOT NULL REFERENCES loans(id) ON DELETE CASCADE,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  repaid_date TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- Budget's two desktop-only tables (§2.2): declared so the recording boundary
-- test can write them and prove they record nothing.
CREATE TABLE expense_limits (
  id INTEGER PRIMARY KEY,
  category_id INTEGER NOT NULL UNIQUE REFERENCES expense_categories(id) ON DELETE CASCADE,
  limit_cents INTEGER NOT NULL
);
CREATE TABLE recurring_payments (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  category_id INTEGER REFERENCES expense_categories(id),
  wallet_id INTEGER REFERENCES wallets(id),
  frequency TEXT NOT NULL,
  next_due_date TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);
CREATE TABLE links (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL DEFAULT 'related',
  type_a TEXT NOT NULL,
  id_a INTEGER NOT NULL,
  type_b TEXT NOT NULL,
  id_b INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE photo_refs (
  id INTEGER PRIMARY KEY,
  photo_id INTEGER NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id INTEGER NOT NULL
);
CREATE TABLE inbox_items (
  id INTEGER PRIMARY KEY,
  uid TEXT,
  converted_type TEXT,
  converted_id INTEGER
);
-- Schema v19 (D1): a saved search is a row with no children; uid is its
-- primary key in production, which is what the snapshot's ON CONFLICT targets.
CREATE TABLE saved_filters (
  uid TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  query TEXT NOT NULL DEFAULT '',
  entity_type TEXT NOT NULL DEFAULT 'all',
  since TEXT NOT NULL DEFAULT '',
  until TEXT NOT NULL DEFAULT '',
  include_inactive INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE trash_items (
  id INTEGER PRIMARY KEY,
  entity_type TEXT NOT NULL,
  entity_id INTEGER NOT NULL CHECK (entity_id > 0),
  snapshot TEXT NOT NULL CHECK (json_valid(snapshot)),
  deleted_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
-- The real schema gives every synced table a UNIQUE uid (schema.rs's per-table
-- indexes); a snapshot's upsert targets exactly that constraint.
CREATE UNIQUE INDEX idx_collections_uid ON collections(uid);
CREATE UNIQUE INDEX idx_notes_uid ON notes(uid);
CREATE UNIQUE INDEX idx_tasks_uid ON tasks(uid);
CREATE UNIQUE INDEX idx_reminders_uid ON reminders(uid);
CREATE UNIQUE INDEX idx_shopping_lists_uid ON shopping_lists(uid);
CREATE UNIQUE INDEX idx_shopping_items_uid ON shopping_items(uid);
CREATE UNIQUE INDEX idx_habits_uid ON habits(uid);
CREATE UNIQUE INDEX idx_habit_logs_uid ON habit_logs(uid);
CREATE UNIQUE INDEX idx_wallets_uid ON wallets(uid);
CREATE UNIQUE INDEX idx_shops_uid ON shops(uid);
CREATE UNIQUE INDEX idx_jobs_uid ON jobs(uid);
CREATE UNIQUE INDEX idx_loans_uid ON loans(uid);
CREATE UNIQUE INDEX idx_income_categories_uid ON income_categories(uid);
CREATE UNIQUE INDEX idx_income_entries_uid ON income_entries(uid);
CREATE UNIQUE INDEX idx_expense_categories_uid ON expense_categories(uid);
CREATE UNIQUE INDEX idx_expense_entries_uid ON expense_entries(uid);
CREATE UNIQUE INDEX idx_job_payments_uid ON job_payments(uid);
CREATE UNIQUE INDEX idx_loan_repayments_uid ON loan_repayments(uid);
CREATE INDEX idx_job_payments_job ON job_payments(job_id);
CREATE INDEX idx_loan_repayments_loan ON loan_repayments(loan_id);
CREATE TRIGGER trg_job_payments_ai AFTER INSERT ON job_payments BEGIN
  UPDATE jobs
     SET paid_cents = COALESCE((SELECT SUM(amount_cents) FROM job_payments WHERE job_id = NEW.job_id), 0),
         status = CASE WHEN COALESCE((SELECT SUM(amount_cents) FROM job_payments WHERE job_id = NEW.job_id), 0) >= total_cents THEN 'paid' ELSE 'open' END
   WHERE id = NEW.job_id;
END;
CREATE TRIGGER trg_job_payments_au AFTER UPDATE OF job_id, amount_cents ON job_payments BEGIN
  UPDATE jobs
     SET paid_cents = COALESCE((SELECT SUM(amount_cents) FROM job_payments WHERE job_id = OLD.job_id), 0),
         status = CASE WHEN COALESCE((SELECT SUM(amount_cents) FROM job_payments WHERE job_id = OLD.job_id), 0) >= total_cents THEN 'paid' ELSE 'open' END
   WHERE id = OLD.job_id;
  UPDATE jobs
     SET paid_cents = COALESCE((SELECT SUM(amount_cents) FROM job_payments WHERE job_id = NEW.job_id), 0),
         status = CASE WHEN COALESCE((SELECT SUM(amount_cents) FROM job_payments WHERE job_id = NEW.job_id), 0) >= total_cents THEN 'paid' ELSE 'open' END
   WHERE id = NEW.job_id;
END;
CREATE TRIGGER trg_job_payments_ad AFTER DELETE ON job_payments BEGIN
  UPDATE jobs
     SET paid_cents = COALESCE((SELECT SUM(amount_cents) FROM job_payments WHERE job_id = OLD.job_id), 0),
         status = CASE WHEN COALESCE((SELECT SUM(amount_cents) FROM job_payments WHERE job_id = OLD.job_id), 0) >= total_cents THEN 'paid' ELSE 'open' END
   WHERE id = OLD.job_id;
END;
CREATE TRIGGER trg_jobs_total_au AFTER UPDATE OF total_cents ON jobs BEGIN
  UPDATE jobs
     SET paid_cents = COALESCE((SELECT SUM(amount_cents) FROM job_payments WHERE job_id = NEW.id), 0),
         status = CASE WHEN COALESCE((SELECT SUM(amount_cents) FROM job_payments WHERE job_id = NEW.id), 0) >= NEW.total_cents THEN 'paid' ELSE 'open' END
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
`;

/** The v8 sync-storage DDL, exactly as the migration carries it. */
function migrationDdl(): string {
  const match = /pub const MIGRATION_7_8: &str = r#"([\s\S]*?)"#;/.exec(
    SCHEMA_RS,
  );
  if (!match?.[1]) {
    throw new Error("MIGRATION_7_8 not found in src-tauri/src/schema.rs");
  }
  return match[1];
}

/** The v11 alias DDL, sliced out of `MIGRATION_10_11`. */
function aliasDdl(): string {
  const match = /pub const MIGRATION_10_11: &str = r#"([\s\S]*?)"#;/.exec(
    SCHEMA_RS,
  );
  if (!match?.[1]) {
    throw new Error("MIGRATION_10_11 not found in src-tauri/src/schema.rs");
  }
  return match[1];
}

/** The v12 GC-log DDL, sliced out of `MIGRATION_11_12`. */
function gcLogDdl(): string {
  const match = /pub const MIGRATION_11_12: &str = r#"([\s\S]*?)"#;/.exec(
    SCHEMA_RS,
  );
  if (!match?.[1]) {
    throw new Error("MIGRATION_11_12 not found in src-tauri/src/schema.rs");
  }
  return match[1];
}

/** The v9 row-stamp DDL, sliced out of `BASELINE_SQL`. */
function rowStampDdl(): string {
  const match =
    /-- v9: the stamp of the value[\s\S]*?CREATE INDEX idx_sync_row_stamps_uid ON sync_row_stamps\(entity_uid\);/.exec(
      SCHEMA_RS,
    );
  if (!match?.[0]) {
    throw new Error("sync_row_stamps DDL not found in src-tauri/src/schema.rs");
  }
  return match[0];
}

/** A statement with its comment lines dropped, so the head can be read. */
function withoutComments(statement: string): string {
  return statement
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n")
    .trim();
}

/** Whether this statement is safe to apply to a bare fixture (see above). */
function fixtureSafe(statement: string): boolean {
  const head = withoutComments(statement).toUpperCase();
  return !(
    head.startsWith("ALTER TABLE") || head.startsWith("INSERT INTO SYNC_STATE")
  );
}

/** Every sync-storage statement a fixture needs, in order. */
export function syncStorageDdl(): string {
  return `${migrationDdl()}\n${rowStampDdl()}\n${aliasDdl()}\n${gcLogDdl()}\n`
    .split(";")
    .map(withoutComments)
    .filter((statement) => statement.length > 0 && fixtureSafe(statement))
    .map((statement) => `${statement};`)
    .join("\n");
}

/** Lay the sync-storage tables and this fixture's own identity onto `db`. */
export function applySyncStorage(
  db: DatabaseSync,
  deviceId: string = FIXTURE_DEVICE_ID,
): void {
  db.exec(syncStorageDdl());
  db.prepare(
    `INSERT INTO sync_state (id, device_id, data_generation, lamport, last_seq, re_pair_required, updated_at)
     VALUES (1, ?, 1, 0, 0, 0, '2026-11-01')`,
  ).run(deviceId);
}

/** A store under test: the database, and the driver over it. */
export interface SyncFixture {
  db: DatabaseSync;
  driver: DataDriver;
}

/**
 * An in-memory database carrying `STAGE_ONE_FIXTURE` plus the sync storage.
 *
 * The driver is the app's contract in miniature: a batch is BEGIN/COMMIT with
 * ROLLBACK on the first failed statement, which is what makes an atomicity
 * claim testable at all. Foreign keys are ON, because the cascade is half of
 * what §5.2 is about.
 */
export function openSyncStore(deviceId?: string): SyncFixture {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(STAGE_ONE_FIXTURE);
  applySyncStorage(db, deviceId);
  return { db, driver: driverOver(db) };
}

/**
 * `BASELINE_SQL`, sliced out of `schema.rs`: every table the app ships with, in
 * the shape the app ships it.
 */
export function baselineSql(): string {
  const match = /pub const BASELINE_SQL: &str = r#"([\s\S]*?)"#;/.exec(
    SCHEMA_RS,
  );
  if (!match?.[1]) {
    throw new Error("BASELINE_SQL not found in src-tauri/src/schema.rs");
  }
  return match[1];
}

/**
 * A store on the REAL baseline: every table §2.2 names exists, with the columns
 * the app gives it, and `sync_state` is the baseline's own seeded identity.
 *
 * The §2.2 leak sweep needs that. `STAGE_ONE_FIXTURE` declares only the tables a
 * sync test writes, so a poison row for `contacts` or `journal_entries` could
 * not be planted there at all — and a sweep that cannot plant the row cannot
 * fail.
 */
export function openBaselineStore(): SyncFixture {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(baselineSql());
  return { db, driver: driverOver(db) };
}

/** The app's driver contract in miniature, over a bare `DatabaseSync`. */
export function driverOver(db: DatabaseSync): DataDriver {
  const run = (sql: string, params: unknown[] = []): void => {
    db.prepare(sql).run(...(params as never[]));
  };
  return {
    query: async <T extends Queryable>(
      sql: string,
      params: unknown[] = [],
    ): Promise<T[]> => db.prepare(sql).all(...(params as never[])) as T[],
    execute: async (
      sql: string,
      params: unknown[] = [],
    ): Promise<ExecuteOutcome> => {
      const result = db.prepare(sql).run(...(params as never[]));
      return {
        rowsAffected: Number(result.changes),
        lastInsertRowid: Number(result.lastInsertRowid),
      };
    },
    async batch(statements: BatchStatement[]): Promise<void> {
      db.exec("BEGIN");
      try {
        for (const statement of statements) {
          run(statement.sql, statement.params ?? []);
        }
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  } as unknown as DataDriver;
}
