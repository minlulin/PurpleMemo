// Backup: export reads every data table (never the trigger-maintained
// notes_fts index) plus photo bytes; the zip holds backup.json + the photos/
// tree; import validates the app marker, upgrades by file version, writes photo
// files first (so a failure leaves the DB untouched), then replaces all data
// in one batch with FK off (table order irrelevant), restoring FK on after.

import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { zipSync } from "fflate";
import type {
  BatchStatement,
  DataDriver,
  ExecuteOutcome,
  Queryable,
  Row,
} from "../data/driver.ts";
import { createMockDriver, type MockDriver } from "../data/mock-driver.ts";
import { first } from "../test-utils.ts";
import {
  applyBackup,
  assertExpandedLimits,
  BACKUP_APP,
  BACKUP_FORMAT_VERSION,
  BACKUP_JSON_ENTRY,
  BACKUP_TABLES,
  type BackupPayload,
  type BackupPhotoEntry,
  backfillPaymentUid,
  backupRowCount,
  buildBackupZip,
  createBackupRepo,
  DEVICE_LOCAL_SETTING_KEYS,
  DEVICE_LOCAL_SETTING_PREFIXES,
  exceedsEncryptedBackupCap,
  exportBudget,
  fitsExpandedCap,
  MAX_BACKUP_ARCHIVE_BYTES,
  MAX_BACKUP_ENTRIES,
  MAX_BACKUP_EXPANDED_BYTES,
  MAX_BACKUP_PHOTO_BYTES,
  MAX_BACKUP_PHOTOS,
  MAX_BACKUP_ROWS,
  MAX_ENCRYPTED_BACKUP_BYTES,
  MAX_EXPORT_PHOTO_BYTES,
  type ParsedBackup,
  parseBackupZip,
  readBackupData,
  summarizeBackup,
} from "./backup.ts";
import {
  isEncryptedBackup,
  openBackupContainer,
  sealBackupContainer,
  WrongBackupPasswordError,
} from "./backupContainer.ts";
import { isMessageKeyError } from "./i18n.ts";
import { readState, restoreStatements } from "./sync/store.ts";

/**
 * A lib-layer refusal names a translation key, not English text (audit M10).
 * These used to be plain `Error`s whose sentence existed only in English, so a
 * Burmese user read English on exactly the screens where a sentence matters.
 * Asserting the key is what keeps that from creeping back, and the params are
 * asserted where the number or table in them is the useful part.
 */
function refuses(
  fn: () => unknown,
  key: string,
  params: Record<string, unknown> = {},
): void {
  assert.throws(fn, (e: unknown) => {
    assert.ok(
      isMessageKeyError(e),
      `expected a keyed refusal, got ${String(e)}`,
    );
    assert.equal(e.messageKey, key);
    for (const [name, value] of Object.entries(params)) {
      assert.deepEqual(
        (e.params as Record<string, unknown>)[name],
        value,
        `param ${name}`,
      );
    }
    return true;
  });
}

const NOTE_ROW = {
  id: 1,
  title: "hello",
  content: "world",
  tags: "a,b",
  collection_id: null,
  pinned: 0,
  archived: 0,
  created_at: "2026-01-01",
  updated_at: "2026-01-01",
};

const PHOTO_ROW = {
  id: 1,
  rel_path: "photos/2026/10/aaa.jpg",
  sha256: "aa",
  ext: "jpg",
  size_bytes: 3,
  taken_date: null,
  note: "",
  created_at: "2026-01-01",
};

/**
 * Every table, empty — the shape `readBackupData` writes on every export, and
 * therefore the shape a current-format manifest must carry (D1).
 */
function emptyTables(): BackupPayload["data"] {
  const data: BackupPayload["data"] = {};
  for (const table of BACKUP_TABLES) data[table] = [];
  return data;
}

function samplePayload(): BackupPayload {
  return {
    app: BACKUP_APP,
    version: BACKUP_FORMAT_VERSION,
    exportedAt: "2026-10-12T03:00:00.000Z",
    data: { ...emptyTables(), notes: [NOTE_ROW], photos: [PHOTO_ROW] },
  };
}

function samplePhotos(): BackupPhotoEntry[] {
  return [
    { path: "photos/2026/10/aaa.jpg", bytes: Uint8Array.from([9, 9, 9]) },
  ];
}

/**
 * Where the mock driver's `savePhoto` lands a photo (D1-1: content-addressed
 * like Rust — sha256 of the bytes, lowercased ext). `SAMPLE_JPG` is where
 * `samplePhotos()`' [9,9,9] land; `ONE_TWO_THREE_JPG` is [1,2,3].
 */
const SAMPLE_JPG =
  "photos/2026/10/e740a6faf2db65f5853148d75d9a335d7c4b94ab106fe5f237bc34fdcfc74584.jpg";
const ONE_TWO_THREE_JPG =
  "photos/2026/10/039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81.jpg";

// bytes are `Uint8Array` end to end — a `number[]` anywhere in
// this path is the JSON-array-per-byte problem coming back.
function expectBytes(value: unknown, expected: number[]): void {
  assert.ok(
    value instanceof Uint8Array,
    `expected a Uint8Array, got ${Object.prototype.toString.call(value)}`,
  );
  assert.deepEqual(Array.from(value), expected);
}

test("BACKUP_TABLES covers the 46 data tables and excludes the derived notes_fts index", () => {
  assert.equal(BACKUP_TABLES.length, 46);
  assert.ok(
    BACKUP_TABLES.includes("category_targets"),
    "a category's plan is user data",
  );
  assert.ok(
    BACKUP_TABLES.includes("entry_rules") &&
      BACKUP_TABLES.includes("entry_splits"),
    "a rule and a split are user data",
  );
  assert.ok(
    BACKUP_TABLES.includes("mood_logs") &&
      BACKUP_TABLES.includes("medications") &&
      BACKUP_TABLES.includes("medication_doses") &&
      BACKUP_TABLES.includes("health_logs"),
    "schema v24's four health tables are user data",
  );
  assert.ok(
    BACKUP_TABLES.includes("schedules") &&
      BACKUP_TABLES.includes("schedule_drafts"),
    "a standing bill and the drafts it owes are user data",
  );
  assert.ok(
    BACKUP_TABLES.includes("inbox_items"),
    "the capture inbox is backed up",
  );
  assert.ok(!BACKUP_TABLES.includes("notes_fts"));
  assert.ok(BACKUP_TABLES.includes("notes"));
  assert.ok(BACKUP_TABLES.includes("photos"));
  assert.ok(BACKUP_TABLES.includes("settings"));
  assert.ok(
    BACKUP_TABLES.includes("trash_items"),
    "the capture trash is backed up",
  );
  assert.ok(
    BACKUP_TABLES.includes("saved_filters"),
    "saved searches are user data and travel",
  );
  // Sync storage is device-local: a restored database is a new data line, and
  // carrying the outbox/cursors/generation along would fork it (§10.3).
  assert.ok(
    !BACKUP_TABLES.some((table) => table.startsWith("sync_")),
    "the device-local sync tables never enter a backup payload",
  );
});

test("readBackupData queries each table once, reads photo bytes, stamps the manifest", async () => {
  // One canned result per query, in call order: 44 table reads, then the
  // photos path lookup. (Hand-counting this list is how you get off-by-one.)
  const tableResults: Queryable[][] = BACKUP_TABLES.map((t) =>
    t === "collections" ? [{ id: 2, name: "Work" }] : [],
  );
  tableResults.push([PHOTO_ROW]);
  const driver = createMockDriver({ results: tableResults });
  const { payload, photos } = await readBackupData(driver);
  assert.equal(payload.app, BACKUP_APP);
  assert.equal(payload.version, BACKUP_FORMAT_VERSION);
  assert.equal(typeof payload.exportedAt, "string");
  assert.deepEqual(payload.data.collections, [{ id: 2, name: "Work" }]);
  assert.equal(photos.length, 1);
  assert.equal(photos[0]?.path, "photos/2026/10/aaa.jpg");
  expectBytes(photos[0]?.bytes, [1, 2, 3]); // mock readPhoto bytes
  const queries = driver.callsTo("query").map((c) => c.args[0] as string);
  assert.equal(queries.length, 47); // 46 tables + the photo-size lookup
  // The export cap needs each photo's stored size, so the lookup reads it in
  // the same pass as the path (no second query, no bytes).
  assert.ok(
    queries.includes("SELECT rel_path, size_bytes FROM photos ORDER BY id"),
  );
  for (const table of BACKUP_TABLES) {
    assert.ok(
      queries.includes(`SELECT * FROM ${table}`),
      `expected a SELECT from ${table}`,
    );
  }
  assert.ok(
    !queries.some((sql) => sql.includes("notes_fts")),
    "the trigger-maintained FTS index is derived data — never backed up",
  );
  assert.equal(
    driver.callsTo("backupSnapshot").length,
    1,
    "the export read one consistent snapshot command, not separate table queries",
  );
  const readCalls = driver.callsTo("readPhoto");
  assert.deepEqual(readCalls[0]?.args, ["photos/2026/10/aaa.jpg"]);
});

test("buildBackupZip + parseBackupZip roundtrip payload and photos tree", async () => {
  const bytes = await buildBackupZip(samplePayload(), samplePhotos());
  const parsed = parseBackupZip(bytes);
  assert.deepEqual(parsed.payload, samplePayload());
  assert.deepEqual(parsed.photos, samplePhotos());
  expectBytes(parsed.photos[0]?.bytes, [9, 9, 9]);
});

test("buildBackupZip roundtrips a multi-photo archive byte for byte", async () => {
  // The async zipper (worker, with a blocking fallback) must produce an
  // archive this app can read back — that is the whole contract.
  const photos: BackupPhotoEntry[] = [];
  for (let i = 0; i < 24; i += 1) {
    photos.push({
      path: `photos/2026/10/${String(i).padStart(64, "a")}.jpg`,
      bytes: Uint8Array.from({ length: 512 }, (_, b) => (i * 31 + b) % 256),
    });
  }
  const parsed = parseBackupZip(await buildBackupZip(samplePayload(), photos));
  assert.equal(parsed.photos.length, photos.length);
  for (const [i, photo] of parsed.photos.entries()) {
    assert.equal(photo.path, photos[i]?.path);
    assert.deepEqual(photo.bytes, photos[i]?.bytes);
  }
});

test("fitsExpandedCap: the export ceiling is the expanded ceiling", () => {
  assert.equal(fitsExpandedCap(MAX_BACKUP_EXPANDED_BYTES - 1, 1), true);
  assert.equal(fitsExpandedCap(MAX_BACKUP_EXPANDED_BYTES, 1), false);
  assert.equal(fitsExpandedCap(10, 0), true);
});

test("a 20 MiB manifest exports and imports back (audit H2)", async () => {
  // The text library the old 16 MiB cap refused: bigger than that cap,
  // comfortably inside the expanded ceiling, and restorable.
  const payload = samplePayload();
  payload.data.notes = [
    { id: 1, title: "long", body: "x".repeat(20 * 1024 * 1024) },
  ];
  const parsed = parseBackupZip(await buildBackupZip(payload, []));
  assert.deepEqual(parsed.payload.data.notes, payload.data.notes);
});

test("exportBudget: sums stored sizes and refuses one archive above the cap", () => {
  const rows = [
    { size_bytes: 3 },
    { size_bytes: 5 }, // 8 total, comfortably inside a 10-byte limit
    { size_bytes: Number.NaN }, // a nonsense size is ignored, not fatal
  ];
  assert.deepEqual(exportBudget(rows, 10), {
    bytes: 8,
    photos: 3,
    ok: true,
    limit: 10,
    largest: 5,
  });
  // Exactly at the cap is allowed; one byte over is not.
  assert.equal(exportBudget([{ size_bytes: 10 }], 10).ok, true);
  const over = exportBudget([{ size_bytes: 11 }], 10);
  assert.equal(over.ok, false);
  assert.equal(over.bytes, 11);
  // The default cap is the import limit minus the manifest allowance, so an
  // archive this app writes is one it can always read back.
  // The 16 MiB reserve is zip headroom, not a manifest cap: the manifest's
  // ceiling is the expanded budget, and the finished archive is measured
  // before return.
  assert.equal(
    MAX_EXPORT_PHOTO_BYTES,
    MAX_BACKUP_ARCHIVE_BYTES - 16 * 1024 * 1024,
  );
});

test("exportBudget: refuses a single photo over the importer's per-photo limit (E6)", () => {
  // The total can be tiny and still be un-exportable: inspection rejects any
  // one photo above MAX_BACKUP_PHOTO_BYTES on restore, so an export that
  // included it would write a backup this app refuses to read back — and it
  // must be caught from the stored sizes, before any bytes are pulled.
  const overPhoto = exportBudget(
    [{ size_bytes: MAX_BACKUP_PHOTO_BYTES + 1 }, { size_bytes: 1 }],
    MAX_EXPORT_PHOTO_BYTES,
  );
  assert.equal(
    overPhoto.ok,
    false,
    "well inside the total cap, one byte over the per-photo cap",
  );
  assert.equal(overPhoto.largest, MAX_BACKUP_PHOTO_BYTES + 1);
  // Exactly at the cap is still fine, same as the total's inclusive bound.
  assert.equal(
    exportBudget(
      [{ size_bytes: MAX_BACKUP_PHOTO_BYTES }],
      MAX_EXPORT_PHOTO_BYTES,
    ).ok,
    true,
  );
});

test("readBackupData refuses an oversized single photo BEFORE reading any photo bytes (E6)", async () => {
  const tableResults: Queryable[][] = BACKUP_TABLES.map(() => []);
  tableResults.push([
    {
      rel_path: "photos/2026/10/big.jpg",
      size_bytes: MAX_BACKUP_PHOTO_BYTES + 1,
    },
  ]);
  const driver = createMockDriver({ results: tableResults });
  await assert.rejects(
    () => readBackupData(driver),
    /over the \d+ MiB a single backup photo may be/i,
  );
  assert.deepEqual(
    driver.callsTo("readPhoto"),
    [],
    "the per-photo refusal must fire before the library is read through IPC",
  );
});

test("readBackupData refuses an oversized library BEFORE reading any photo bytes", async () => {
  const tableResults: Queryable[][] = BACKUP_TABLES.map(() => []);
  // Every row sits exactly AT the per-photo cap (so the E6 single-photo check
  // stays quiet) while five of them blow the whole-library cap — this refusal
  // is about the total, and only the total.
  tableResults.push(
    Array.from({ length: 5 }, (_, i) => ({
      rel_path: `photos/2026/10/p${i}.jpg`,
      size_bytes: MAX_BACKUP_PHOTO_BYTES,
    })),
  );
  const driver = createMockDriver({ results: tableResults });
  await assert.rejects(
    () => readBackupData(driver),
    /more than the \d+ MiB one backup can hold/i,
  );
  assert.deepEqual(
    driver.callsTo("readPhoto"),
    [],
    "a refused export must not pull the library through IPC first",
  );
});

test("exportBudget: refuses a library with more photos than one backup can hold (A1)", () => {
  // The count is a DIFFERENT bound from the byte total: 5 001 one-byte photos
  // are 5 001 bytes and still an archive inspection refuses. This used to pass
  // export and fail import, which is the one direction a backup must never
  // fail.
  const atCap = Array.from({ length: MAX_BACKUP_PHOTOS }, () => ({
    size_bytes: 1,
  }));
  const overCap = [...atCap, { size_bytes: 1 }];

  assert.equal(
    exportBudget(atCap).ok,
    true,
    "exactly the importer's photo ceiling is still exportable",
  );
  const over = exportBudget(overCap);
  assert.equal(over.ok, false, "one photo over the ceiling must refuse");
  assert.equal(over.photos, MAX_BACKUP_PHOTOS + 1);
  assert.equal(
    over.bytes,
    MAX_BACKUP_PHOTOS + 1,
    "the byte total is nowhere near its own cap — this refusal is about count",
  );
});

test("exportBudget and parseBackupZip read the SAME photo ceiling (A1)", async () => {
  // The two sides are only in sync if they read one constant. Build the exact
  // archive the export side would have produced one photo over the ceiling and
  // prove the importer refuses it — so `exportBudget` refusing first is a
  // convenience, not the only thing standing between the user and a dead
  // backup.
  const photos: Record<string, Uint8Array> = {
    [BACKUP_JSON_ENTRY]: new TextEncoder().encode(
      JSON.stringify(samplePayload()),
    ),
  };
  for (let i = 0; i <= MAX_BACKUP_PHOTOS; i += 1) {
    photos[`photos/2026/10/${String(i).padStart(64, "a")}.jpg`] =
      new Uint8Array([1]);
  }
  const archive = zipSync(photos);
  assert.throws(
    () => parseBackupZip(archive),
    new RegExp(`more than ${MAX_BACKUP_PHOTOS} photos`),
    "the importer must refuse the count the export side now refuses",
  );
});

test("backupRowCount counts every backed-up table, and readBackupData refuses over the row cap (A1)", async () => {
  // Pure count first: one row in notes + one in tasks + a table the payload
  // does not mention at all, which must count as zero rather than throwing.
  assert.equal(backupRowCount({ notes: [NOTE_ROW], tasks: [{ id: 2 }] }), 2);
  assert.equal(backupRowCount({}), 0);

  // Then the refusal. A sparse array is enough: the export path only reads
  // `.length` before it decides, so the cap can be exercised without
  // allocating 100 000 row objects.
  const tableResults: Queryable[][] = BACKUP_TABLES.map(() => []);
  tableResults[BACKUP_TABLES.indexOf("notes")] = new Array(
    MAX_BACKUP_ROWS + 1,
  ) as Queryable[];
  const driver = createMockDriver({ results: tableResults });
  await assert.rejects(
    () => readBackupData(driver),
    new RegExp(
      `more than the ${MAX_BACKUP_ROWS.toLocaleString("en-US")} one backup can hold`,
    ),
    "a payload the importer would refuse on row count must be refused here",
  );
  assert.deepEqual(
    driver.callsTo("readPhoto"),
    [],
    "the row refusal must fire before the library is read through IPC",
  );
});

test("readBackupData refuses a library over the photo ceiling before reading any bytes (A1)", async () => {
  const tableResults: Queryable[][] = BACKUP_TABLES.map(() => []);
  tableResults.push(
    Array.from({ length: MAX_BACKUP_PHOTOS + 1 }, (_, i) => ({
      rel_path: `photos/2026/10/p${i}.jpg`,
      size_bytes: 1,
    })),
  );
  const driver = createMockDriver({ results: tableResults });
  await assert.rejects(
    () => readBackupData(driver),
    new RegExp(
      `photos, more than the ${MAX_BACKUP_PHOTOS.toLocaleString("en-US")}`,
    ),
  );
  assert.deepEqual(
    driver.callsTo("readPhoto"),
    [],
    "a refused export must not pull the library through IPC first",
  );
});

test("a backup whose cents column is not a whole number is refused (A3)", () => {
  const withLimits = (limit_cents: unknown): Uint8Array => {
    const payload = samplePayload();
    payload.data.expense_limits = [
      { id: 1, category_id: 1, month: "2026-10", limit_cents },
    ];
    return zipSync({
      [BACKUP_JSON_ENTRY]: new TextEncoder().encode(JSON.stringify(payload)),
    });
  };

  // A fraction is the case a hand-edited archive produces: it would bind as a
  // SQLite REAL in a column every SUM and export treats as integer cents.
  refuses(() => parseBackupZip(withLimits(1.5)), "refusal.backupCents", {
    table: "expense_limits",
    row: 1,
  });
  // A magnitude past 2^53 is the other half — JSON.parse has already lost the
  // precision, so the number cannot be a cent value at all.
  refuses(
    () => parseBackupZip(withLimits(Number.MAX_SAFE_INTEGER + 2)),
    "refusal.backupCents",
  );
  // Whole cents still import: the rule rejects precision, not size. NULL is how
  // these columns say "nothing recorded", so it must pass too.
  assert.equal(
    parseBackupZip(withLimits(1000)).payload.data.expense_limits?.[0]
      ?.limit_cents,
    1000,
  );
  assert.doesNotThrow(() => parseBackupZip(withLimits(null)));
});

test("a backup carrying a malformed vault verifier is refused (settings travels)", () => {
  // The verifier is the vault's own data line (§12.3) and rides in `settings`.
  // Refusing it here keeps a damaged archive from replacing a working vault
  // with one that can never be unlocked.
  const withVerifier = (value: unknown): Uint8Array => {
    const payload = samplePayload();
    payload.data.settings = [{ key: "vault_verify", value }];
    return zipWithPayload(payload);
  };
  for (const value of [
    "{}",
    "null",
    "not json",
    '{"salt":"!!!","iv":"aXYtYnl0ZXMh","ciphertext":"Y2lwaGVydGV4dA=="}',
    '{"salt":"c2FsdA==","iv":"aXYtYnl0ZXMh","ciphertext":"Y2lwaGVydGV4dA=="}',
  ]) {
    refuses(
      () => parseBackupZip(withVerifier(value)),
      "refusal.backupVaultVerifier",
    );
  }
  // A non-text value is not even a flat row: refused earlier, same outcome.
  refuses(
    () => parseBackupZip(withVerifier({ salt: 42 })),
    "refusal.backupCorruptTable",
    { table: "settings" },
  );
  // A real-shaped verifier still imports: the check is on the stored rules,
  // not on the presence of the row.
  const valid = JSON.stringify({
    salt: "AAAAAAAAAAAAAAAAAAAAAA==", // 16 bytes
    iv: "AAAAAAAAAAAAAAAA", // 12 bytes
    ciphertext: "AAAAAAAAAAAAAAAAAAAAAA==", // 16 bytes: one GCM tag
  });
  assert.doesNotThrow(() => parseBackupZip(withVerifier(valid)));
});

test("an older backup synthesizes additive child rows from paid and repaid totals", async () => {
  const data = emptyTables();
  delete data.job_payments;
  delete data.loan_repayments;
  data.jobs = [
    {
      id: 1,
      uid: "11111111-1111-4111-8111-111111111111",
      title: "Fix roof",
      total_cents: 100_000,
      paid_cents: 40_000,
      job_date: "2026-12-01",
      status: "open",
      created_at: "2026-12-01",
    },
  ];
  data.loans = [
    {
      id: 1,
      uid: "22222222-2222-4222-8222-222222222222",
      counterparty: "U Kyaw",
      direction: "lent",
      amount_cents: 30_000,
      repaid_cents: 10_000,
      created_at: "2026-12-02",
    },
  ];
  const parsed = parseBackupZip(
    await buildBackupZip(
      {
        app: BACKUP_APP,
        version: BACKUP_FORMAT_VERSION,
        exportedAt: "2026-12-18T00:00:00.000Z",
        data,
      },
      [],
    ),
  );
  assert.equal(parsed.payload.data.job_payments?.length, 1);
  assert.equal(parsed.payload.data.job_payments?.[0]?.job_id, 1);
  assert.equal(parsed.payload.data.job_payments?.[0]?.amount_cents, 40_000);
  assert.equal(parsed.payload.data.job_payments?.[0]?.paid_date, "2026-12-01");
  assert.equal(parsed.payload.data.loan_repayments?.length, 1);
  assert.equal(parsed.payload.data.loan_repayments?.[0]?.loan_id, 1);
  assert.equal(parsed.payload.data.loan_repayments?.[0]?.amount_cents, 10_000);
});

test("older-backup synthetic payment uids are deterministic and derived from the parent uid (FixWave Session 2)", async () => {
  const data = emptyTables();
  delete data.job_payments;
  delete data.loan_repayments;
  const jobUid = "a0000000-0000-4000-8000-00000000000f";
  const loanUid = "b0000000-0000-4000-8000-00000000000c";
  data.jobs = [
    {
      id: 1,
      uid: jobUid,
      title: "Fix roof",
      total_cents: 100_000,
      paid_cents: 40_000,
      job_date: "2026-12-01",
      status: "open",
      created_at: "2026-12-01",
    },
  ];
  data.loans = [
    {
      id: 1,
      uid: loanUid,
      counterparty: "U Kyaw",
      direction: "lent",
      amount_cents: 30_000,
      repaid_cents: 10_000,
      created_at: "2026-12-02",
    },
  ];
  const archive = await buildBackupZip(
    {
      app: BACKUP_APP,
      version: BACKUP_FORMAT_VERSION,
      exportedAt: "2026-12-18T00:00:00.000Z",
      data,
    },
    [],
  );
  const first = parseBackupZip(archive);
  const second = parseBackupZip(archive);
  assert.equal(
    first.payload.data.job_payments?.[0]?.uid,
    "f0000000-0000-4000-8000-00000000000a",
    "the job payment uid matches MIGRATION_26_27's transform",
  );
  assert.equal(
    first.payload.data.loan_repayments?.[0]?.uid,
    "c0000000-0000-4000-8000-00000000000b",
    "the loan repayment uid matches MIGRATION_26_27's transform",
  );
  assert.equal(
    backfillPaymentUid(jobUid),
    first.payload.data.job_payments?.[0]?.uid,
  );
  assert.deepEqual(
    second.payload.data.job_payments,
    first.payload.data.job_payments,
    "parsing the same old archive again mints the same synthetic child",
  );
});

test("parseBackupZip rejects bytes that are not a zip", () => {
  refuses(
    () => parseBackupZip(new Uint8Array([1, 2, 3, 4])),
    "refusal.backupNotOurs",
  );
});

test("parseBackupZip rejects a zip without backup.json", () => {
  const zip = zipSync({ "photos/2026/10/x.jpg": new Uint8Array([1]) });
  refuses(() => parseBackupZip(zip), "refusal.backupNotOurs");
});

test("parseBackupZip rejects an archive over the compressed-size limit", () => {
  refuses(
    () => parseBackupZip(new Uint8Array(MAX_BACKUP_ARCHIVE_BYTES + 1)),
    "refusal.backupArchiveTooBigInFile",
  );
});

test("a manifest larger than the old 16 MiB cap still imports (audit H2)", () => {
  // The manifest is bounded by the expanded ceiling, not by a slice of it. A
  // text library over 16 MiB of manifest used to export and then fail here,
  // which is the worst shape a limit can take.
  const payload = samplePayload();
  payload.data.notes = [
    { id: 1, title: "long", body: "x".repeat(20 * 1024 * 1024) },
  ];
  const zip = zipSync({
    [BACKUP_JSON_ENTRY]: new TextEncoder().encode(JSON.stringify(payload)),
  });
  assert.equal(
    parseBackupZip(zip).payload.data.notes?.length,
    1,
    "a 20 MiB manifest imports",
  );
});

test("parseBackupZip rejects too many entries", () => {
  const files: Record<string, Uint8Array> = {
    [BACKUP_JSON_ENTRY]: new TextEncoder().encode(
      JSON.stringify(samplePayload()),
    ),
  };
  for (let i = 0; i < MAX_BACKUP_ENTRIES; i += 1) {
    files[`ignored/${i}`] = new Uint8Array();
  }
  const zip = zipSync(files);
  refuses(() => parseBackupZip(zip), "refusal.backupTooManyEntries");
});

/** A zip whose manifest is `payload`, for the limit tests below. */
function zipWithPayload(payload: BackupPayload): Uint8Array {
  return zipSync({
    [BACKUP_JSON_ENTRY]: new TextEncoder().encode(JSON.stringify(payload)),
  });
}

test("an import is refused when the manifest holds more rows than the cap", () => {
  // every other import resource was bounded, but row count was
  // not — so a manifest well inside the 16 MB limit could expand to enough
  // rows to exhaust renderer memory once each became a batch statement.
  const overCap = zipWithPayload({
    ...samplePayload(),
    data: {
      ...emptyTables(),
      notes: Array.from({ length: MAX_BACKUP_ROWS + 1 }, (_, i) => ({
        ...NOTE_ROW,
        id: i + 1,
      })),
    },
  });
  assert.throws(() => parseBackupZip(overCap), /more than .* rows/i);
});

test("the row cap sums across tables, it is not per table", () => {
  // Neither table alone is over the limit; together they are. Summing is what
  // has to happen, because the cap protects the import, not any one table.
  const half = Math.ceil((MAX_BACKUP_ROWS + 1) / 2);
  const spread = zipWithPayload({
    ...samplePayload(),
    data: {
      ...emptyTables(),
      notes: Array.from({ length: half }, (_, i) => ({
        ...NOTE_ROW,
        id: i + 1,
      })),
      journal_entries: Array.from({ length: half }, (_, i) => ({
        ...NOTE_ROW,
        id: i + 1,
      })),
    },
  });
  assert.throws(() => parseBackupZip(spread), /more than .* rows/i);
});

test("a manifest exactly at the row cap is still accepted", () => {
  // The cap must reject pathological manifests, not merely large real ones.
  const atCap = zipWithPayload({
    ...samplePayload(),
    data: {
      ...emptyTables(),
      notes: Array.from({ length: MAX_BACKUP_ROWS }, (_, i) => ({
        ...NOTE_ROW,
        id: i + 1,
      })),
    },
  });
  const parsed = parseBackupZip(atCap);
  assert.equal(parsed.payload.data.notes?.length, MAX_BACKUP_ROWS);
});

test("parseBackupZip rejects too many and oversized photos before extraction", () => {
  const tooMany: Record<string, Uint8Array> = {
    [BACKUP_JSON_ENTRY]: new TextEncoder().encode(
      JSON.stringify(samplePayload()),
    ),
  };
  for (let i = 0; i <= MAX_BACKUP_PHOTOS; i += 1) {
    tooMany[`photos/${i}.jpg`] = new Uint8Array();
  }
  assert.throws(() => parseBackupZip(zipSync(tooMany)), /more than .* photos/i);

  const oversized = zipSync({
    [BACKUP_JSON_ENTRY]: new TextEncoder().encode(
      JSON.stringify(samplePayload()),
    ),
    "photos/large.jpg": new Uint8Array(MAX_BACKUP_PHOTO_BYTES + 1),
  });
  refuses(() => parseBackupZip(oversized), "refusal.backupPhotoTooBigInFile");
});

test("parseBackupZip rejects a corrupt backup.json", () => {
  const zip = zipSync({
    [BACKUP_JSON_ENTRY]: new TextEncoder().encode("{nope"),
  });
  assert.throws(() => parseBackupZip(zip), /JSON/);
});

test("parseBackupZip rejects files not made by this app", () => {
  const foreign = { ...samplePayload(), app: "someone-elses-backup" };
  const zip = zipSync({
    [BACKUP_JSON_ENTRY]: new TextEncoder().encode(JSON.stringify(foreign)),
  });
  assert.throws(() => parseBackupZip(zip), /not a Purple Memo backup/i);
});

test("parseBackupZip rejects backups from a newer format version", () => {
  const newer = { ...samplePayload(), version: BACKUP_FORMAT_VERSION + 1 };
  const zip = zipSync({
    [BACKUP_JSON_ENTRY]: new TextEncoder().encode(JSON.stringify(newer)),
  });
  assert.throws(() => parseBackupZip(zip), /newer version/i);
});

test("parseBackupZip rejects payloads whose data is not a table map", () => {
  for (const bad of [
    { ...samplePayload(), data: [] },
    { ...samplePayload(), data: "x" },
  ]) {
    const zip = zipSync({
      [BACKUP_JSON_ENTRY]: new TextEncoder().encode(JSON.stringify(bad)),
    });
    refuses(() => parseBackupZip(zip), "refusal.backupCorrupt");
  }
  // A table whose value is not a list names the table, which is the part a
  // person can read: the file is damaged in one known place.
  const tableZip = zipSync({
    [BACKUP_JSON_ENTRY]: new TextEncoder().encode(
      JSON.stringify({ ...samplePayload(), data: { notes: "not-rows" } }),
    ),
  });
  refuses(() => parseBackupZip(tableZip), "refusal.backupCorruptTable", {
    table: "notes",
  });
});

test("every table refuses a row that is not a flat SQLite record (audit L4)", () => {
  // Mutation sweep: a scalar row, a nested value or a boolean in ANY table
  // is refused at parse, naming the table — never bound into SQL mid-restore.
  for (const table of BACKUP_TABLES) {
    for (const badRow of [
      42,
      "row",
      null,
      [],
      { id: { nested: 1 } },
      { id: true },
    ]) {
      const data = {
        ...emptyTables(),
        [table]: [badRow],
      } as unknown as BackupPayload["data"];
      refuses(
        () => parseBackupZip(zipWithPayload({ ...samplePayload(), data })),
        "refusal.backupCorruptTable",
        { table },
      );
    }
  }
});

test("a current-format manifest must name every table (D1)", () => {
  // The exporter writes all 34 keys, so a current-format manifest missing one is
  // not "an empty table" — it is a file this app did not write. `applyBackup`
  // deletes every table and then inserts `data[table] ?? []`, so accepting it
  // would wipe the live rows of the table it leaves out.
  const data = { ...samplePayload().data };
  delete data.notes;
  refuses(
    () => parseBackupZip(zipWithPayload({ ...samplePayload(), data })),
    "refusal.backupIncomplete",
    { count: 1, total: BACKUP_TABLES.length },
  );
  // A complete manifest of the same shape still parses: the check is on the
  // keys, not on emptiness.
  assert.deepEqual(
    parseBackupZip(zipWithPayload(samplePayload())).payload.data,
    samplePayload().data,
  );
});

test("a manifest missing most tables names the count, not thirty errors (D1)", () => {
  // One present table, thirty-one absent: the refusal has to be readable in a
  // single sentence, so it counts and samples the tables instead of listing
  // every one of them. (`saved_filters`, `transfers` and the v21 schedule
  // pair are the additive exceptions and do not count as missing.)
  assert.throws(
    () =>
      parseBackupZip(
        zipWithPayload({ ...samplePayload(), data: { notes: [NOTE_ROW] } }),
      ),
    (e: unknown) => {
      assert.ok(e instanceof Error);
      assert.ok(isMessageKeyError(e));
      assert.equal(e.messageKey, "refusal.backupIncomplete");
      assert.equal(e.params.count, 31);
      assert.equal(e.params.total, BACKUP_TABLES.length);
      return true;
    },
  );
});

test("only the current format is strict — an older manifest may still omit tables (D1)", () => {
  // The boundary the decision draws: `upgradeBackupData` is what adds the
  // tables a format could not know about, so a pre-current manifest stays
  // permissive while a current one must name everything. A sparse v1 payload
  // still imports and still gains the three tables it predates.
  const v1 = {
    ...samplePayload(),
    version: 1,
    data: { notes: [NOTE_ROW], photos: [PHOTO_ROW] },
  };
  const parsed = parseBackupZip(zipWithPayload(v1));
  assert.equal(parsed.payload.version, BACKUP_FORMAT_VERSION);
  assert.deepEqual(parsed.payload.data.notes, [NOTE_ROW]);
  assert.deepEqual(parsed.payload.data.inbox_items, []);
  assert.deepEqual(parsed.payload.data.links, []);
  assert.deepEqual(parsed.payload.data.trash_items, []);
});

test("parseBackupZip ignores zip entries outside the photos/ tree", () => {
  const zip = zipSync({
    [BACKUP_JSON_ENTRY]: new TextEncoder().encode(
      JSON.stringify(samplePayload()),
    ),
    "readme.txt": new TextEncoder().encode("ignore me"),
  });
  const parsed = parseBackupZip(zip);
  assert.deepEqual(parsed.payload, samplePayload());
  assert.deepEqual(parsed.photos, []);
});

test("the version upgrade seam rejects versions it cannot map forward", () => {
  const ancient = { ...samplePayload(), version: 0 };
  const zip = zipSync({
    [BACKUP_JSON_ENTRY]: new TextEncoder().encode(JSON.stringify(ancient)),
  });
  refuses(() => parseBackupZip(zip), "refusal.backupVersionUnsupported", {
    version: 0,
  });
});

test("a v1 payload upgrades to v2 with an empty inbox", () => {
  // The seam a real upgrade takes: a backup taken before quick capture existed
  // must still import, and must arrive with the table the current code expects
  // to exist rather than a missing key.
  const v1 = { ...samplePayload(), version: 1 };
  const parsed = parseBackupZip(zipWithPayload(v1));
  assert.equal(parsed.payload.version, BACKUP_FORMAT_VERSION);
  assert.deepEqual(parsed.payload.data.inbox_items, []);
  // Its real data is untouched.
  assert.deepEqual(parsed.payload.data.notes, [NOTE_ROW]);
});

test("a v1 payload's inbox can never smuggle rows in", () => {
  // The upgrade normalizes the table, so a hand-edited v1 file cannot carry an
  // inbox the app never validated. `inbox_items: [...]` is dropped, not kept.
  const v1 = {
    ...samplePayload(),
    version: 1,
    data: {
      notes: [NOTE_ROW],
      photos: [],
      inbox_items: [{ id: 1, body: "sneaky", status: "open", created_at: "x" }],
    },
  };
  const parsed = parseBackupZip(zipWithPayload(v1));
  assert.deepEqual(parsed.payload.data.inbox_items, []);
});

test("a v2 payload round-trips its inbox rows", () => {
  const row = {
    id: 1,
    body: "buy milk",
    status: "converted",
    converted_type: "note",
    converted_id: 7,
    created_at: "2026-10-18",
  };
  const parsed = parseBackupZip(
    zipWithPayload({
      ...samplePayload(),
      data: { ...emptyTables(), notes: [NOTE_ROW], inbox_items: [row] },
    }),
  );
  assert.equal(parsed.payload.version, BACKUP_FORMAT_VERSION);
  assert.deepEqual(parsed.payload.data.inbox_items, [row]);
});

test("a converted inbox row keeps its target reference when the target is gone", () => {
  // `converted_type` / `converted_id` are historical, not a foreign key: an
  // archive taken after the note was hard-deleted still imports, and the row
  // still names what it produced.
  const row = {
    id: 3,
    body: "buy milk",
    status: "converted",
    converted_type: "note",
    converted_id: 999,
    created_at: "2026-10-18",
  };
  const parsed = parseBackupZip(
    zipWithPayload({
      ...samplePayload(),
      data: { ...emptyTables(), inbox_items: [row] },
    }),
  );
  const imported = parsed.payload.data.inbox_items?.[0];
  assert.equal(imported?.converted_type, "note");
  assert.equal(imported?.converted_id, 999);
  assert.equal(
    parsed.payload.data.notes?.length,
    0,
    "the target itself is absent",
  );
});

test("a payload from a newer app is still refused", () => {
  const future = { ...samplePayload(), version: BACKUP_FORMAT_VERSION + 1 };
  assert.throws(
    () => parseBackupZip(zipWithPayload(future)),
    /made by a newer version/i,
  );
});

// ---------------------------------------------------------------------------
// Relationship rows in a payload
// ---------------------------------------------------------------------------

/** A payload with one live note and one live task, plus the given links. */
function payloadWithLinks(links: Row[]): BackupPayload {
  return {
    ...samplePayload(),
    data: {
      ...emptyTables(),
      notes: [{ ...NOTE_ROW, id: 1 }],
      tasks: [{ id: 1, title: "a task" }],
      links,
    },
  };
}

function validLink() {
  // contact < note in BINARY order, so this is canonical.
  return {
    id: 1,
    kind: "related",
    type_a: "note",
    id_a: 1,
    type_b: "task",
    id_b: 1,
    created_at: "2026-10-19",
  };
}

test("a well-formed relationship round-trips", () => {
  const parsed = parseBackupZip(
    zipWithPayload(payloadWithLinks([validLink()])),
  );
  assert.equal(parsed.payload.version, BACKUP_FORMAT_VERSION);
  assert.equal(parsed.payload.data.links?.length, 1);
  assert.deepEqual(parsed.payload.data.links?.[0], validLink());
});

test("a v2 payload upgrades to v4 with empty links and Trash tables", () => {
  const v2 = { ...samplePayload(), version: 2 };
  const parsed = parseBackupZip(zipWithPayload(v2));
  assert.equal(parsed.payload.version, BACKUP_FORMAT_VERSION);
  assert.deepEqual(parsed.payload.data.links, []);
  assert.deepEqual(parsed.payload.data.trash_items, []);
});

test("a v3 payload upgrades to the current format with an empty Trash table", () => {
  const v3 = { ...samplePayload(), version: 3 };
  const parsed = parseBackupZip(zipWithPayload(v3));
  assert.equal(parsed.payload.version, BACKUP_FORMAT_VERSION);
  assert.deepEqual(parsed.payload.data.trash_items, []);
  assert.deepEqual(parsed.payload.data.water_logs, []);
});

test("a v4 payload upgrades to the current format with an empty water ledger", () => {
  // The archive 0.4.0 wrote: every table it knew, no `water_logs` (schema v15).
  // Its own rows must survive untouched, and the new table arrives empty.
  const v4 = { ...samplePayload(), version: 4 };
  // A real v4 archive cannot carry the table at all — the exporter of that
  // build did not know it.
  delete v4.data.water_logs;
  const parsed = parseBackupZip(zipWithPayload(v4));
  assert.equal(parsed.payload.version, BACKUP_FORMAT_VERSION);
  assert.deepEqual(parsed.payload.data.water_logs, []);
  assert.deepEqual(parsed.payload.data.notes, [NOTE_ROW]);
});

test("a pre-v19 v5 archive imports with an empty saved-filter list", () => {
  // The format number did not move for schema v19 (D1), so the witness is a
  // v5 archive written before the table existed. Its rows must survive and
  // the new table must arrive empty rather than be refused as incomplete.
  const old = { ...samplePayload(), version: BACKUP_FORMAT_VERSION };
  delete old.data.saved_filters;
  const parsed = parseBackupZip(zipWithPayload(old));
  assert.equal(parsed.payload.version, BACKUP_FORMAT_VERSION);
  assert.deepEqual(parsed.payload.data.saved_filters, []);
  assert.deepEqual(parsed.payload.data.notes, [NOTE_ROW]);
});

test("a pre-v21 v5 archive imports with an empty schedule pair", () => {
  // The format number did not move for schema v21 either, so the witness is a
  // v5 archive written before the schedules existed. Its rows must survive,
  // and the new tables must arrive empty rather than be refused.
  const old = { ...samplePayload(), version: BACKUP_FORMAT_VERSION };
  delete old.data.schedules;
  delete old.data.schedule_drafts;
  const parsed = parseBackupZip(zipWithPayload(old));
  assert.equal(parsed.payload.version, BACKUP_FORMAT_VERSION);
  assert.deepEqual(parsed.payload.data.schedules, []);
  assert.deepEqual(parsed.payload.data.schedule_drafts, []);
  assert.deepEqual(parsed.payload.data.notes, [NOTE_ROW]);
});

test("a pre-v20 v5 archive imports with an empty transfers list", () => {
  // The format number did not move for schema v20 either, so the witness is a
  // v5 archive written before `transfers` existed. Its rows must survive, and
  // the new table must arrive empty rather than be refused as incomplete.
  const old = { ...samplePayload(), version: BACKUP_FORMAT_VERSION };
  delete old.data.transfers;
  const parsed = parseBackupZip(zipWithPayload(old));
  assert.equal(parsed.payload.version, BACKUP_FORMAT_VERSION);
  assert.deepEqual(parsed.payload.data.transfers, []);
  assert.deepEqual(parsed.payload.data.notes, [NOTE_ROW]);
});

test("a pre-v20 archive's wallet rows import at the defaults", async () => {
  // A backup written before schema v20 carries wallet rows with no kind and no
  // opening balance. The importer writes the columns a row names, so the
  // INSERT stays valid and SQLite's defaults fill the rest — which is exactly
  // why the schema bump did NOT move the backup format.
  const driver = createMockDriver();
  const payload: BackupPayload = {
    ...samplePayload(),
    data: {
      ...emptyTables(),
      wallets: [
        {
          id: 1,
          name: "Cash",
          created_at: "2026-01-01",
        },
      ],
    },
  };
  await applyBackup(driver, { payload, photos: [] });
  const statements = first(driver.callsTo("batch"), "batch").args[0] as {
    sql: string;
    params?: unknown[];
  }[];
  const insert = statements.find((s) =>
    s.sql.startsWith("INSERT INTO wallets "),
  );
  assert.ok(insert, "the wallet row is written");
  assert.equal(
    insert.sql,
    "INSERT INTO wallets (id, name, created_at) VALUES (?, ?, ?)",
    "the archive's own columns, not a fabricated v20 shape",
  );
  assert.deepEqual(insert.params, [1, "Cash", "2026-01-01"]);
});

test("a pre-v16 archive's contact rows import without the new columns", async () => {
  // A backup written before schema v16 carries contacts rows with no org,
  // title, nickname or photo. The importer writes the columns a row names, so
  // the INSERT must stay valid and SQLite's NOT NULL DEFAULT '' fills the rest
  // — which is exactly why the schema bump did NOT move the backup format
  // (the matching default is asserted in db.rs's 15 -> 16 migration test).
  const driver = createMockDriver();
  const payload: BackupPayload = {
    ...samplePayload(),
    data: {
      ...emptyTables(),
      contacts: [
        {
          id: 1,
          name: "A Contact",
          address: "12 Market Road",
          birthday: null,
          notes: "kept",
          created_at: "2026-01-01",
        },
      ],
    },
  };

  const result = await applyBackup(driver, { payload, photos: [] });
  assert.equal(result.rows, 1);

  const statements = first(driver.callsTo("batch"), "batch").args[0] as {
    sql: string;
    params?: unknown[];
  }[];
  const insert = statements.find((s) =>
    s.sql.startsWith("INSERT INTO contacts "),
  );
  assert.ok(insert, "the contact row is written");
  assert.equal(
    insert.sql,
    "INSERT INTO contacts (id, name, address, birthday, notes, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    "the archive's own columns, not a fabricated v16 shape",
  );
  assert.deepEqual(insert.params, [
    1,
    "A Contact",
    "12 Market Road",
    null,
    "kept",
    "2026-01-01",
  ]);
});

test("a pre-v18 archive's captures import without a uid", async () => {
  // A backup written before schema v18 carries inbox rows with no `uid`. The
  // importer writes the columns a row names, so the INSERT stays valid and the
  // new identity column arrives NULL for the rows that predate it — why this
  // bump did NOT move the backup format.
  const driver = createMockDriver();
  const payload: BackupPayload = {
    ...samplePayload(),
    data: {
      ...emptyTables(),
      inbox_items: [
        {
          id: 3,
          body: "a thought",
          status: "open",
          converted_type: null,
          converted_id: null,
          created_at: "2026-01-01",
        },
      ],
    },
  };

  const result = await applyBackup(driver, { payload, photos: [] });
  assert.equal(result.rows, 1);

  const statements = first(driver.callsTo("batch"), "batch").args[0] as {
    sql: string;
    params?: unknown[];
  }[];
  const insert = statements.find((s) =>
    s.sql.startsWith("INSERT INTO inbox_items "),
  );
  assert.ok(insert, "the capture row is written");
  assert.equal(
    insert.sql,
    "INSERT INTO inbox_items (id, body, status, converted_type, converted_id, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    "the archive's own columns, not a fabricated v18 shape",
  );
  assert.deepEqual(insert.params, [
    3,
    "a thought",
    "open",
    null,
    null,
    "2026-01-01",
  ]);
});

test("malformed Trash snapshot data is rejected before backup apply", () => {
  const payload = {
    ...samplePayload(),
    data: {
      ...samplePayload().data,
      trash_items: [
        {
          entity_type: "note",
          entity_id: 1,
          snapshot: "{}",
          deleted_at: "2026-01-01",
        },
      ],
    },
  };
  assert.throws(
    () => parseBackupZip(zipWithPayload(payload)),
    /unsupported snapshot format/,
  );
});

test("a v1 payload upgrades with both newer tables empty", () => {
  const v1 = { ...samplePayload(), version: 1 };
  const parsed = parseBackupZip(zipWithPayload(v1));
  assert.deepEqual(parsed.payload.data.links, []);
  assert.deepEqual(parsed.payload.data.inbox_items, []);
  assert.deepEqual(parsed.payload.data.trash_items, []);
});

test("a link naming an item the payload does not contain is refused", () => {
  // The case that matters: without this, importing could attach a relationship
  // to a DIFFERENT row that happens to reuse the id.
  const ghost = { ...validLink(), id_b: 99 };
  refuses(
    () => parseBackupZip(zipWithPayload(payloadWithLinks([ghost]))),
    "refusal.backupLinkRow",
  );
  // Canonical order, but the second end names a task the payload does not have.
  const ghostSecond = { ...validLink(), id_b: 42 };
  refuses(
    () => parseBackupZip(zipWithPayload(payloadWithLinks([ghostSecond]))),
    "refusal.backupLinkRow",
  );
});

test("a self-link, an out-of-order pair, a duplicate, and bad enums are refused", () => {
  // Each row breaks a different rule; every one is the same keyed refusal,
  // because the user's sentence is the same in all six cases and the row
  // number is what they (or a support conversation) can act on.
  const cases: [Row, boolean][] = [
    [{ ...validLink(), type_b: "note", id_b: 1 }, false],
    [{ ...validLink(), type_a: "task", type_b: "note" }, false],
    [{ ...validLink(), kind: "parent" }, false],
    [{ ...validLink(), type_b: "journal" }, false],
    [{ ...validLink(), id_b: "seven" }, false],
    [validLink(), true],
  ];
  for (const [link, twice] of cases) {
    refuses(
      () =>
        parseBackupZip(
          zipWithPayload(payloadWithLinks(twice ? [link, link] : [link])),
        ),
      "refusal.backupLinkRow",
    );
  }
});

test("a relationship is refused before any photo file is written", () => {
  // parseBackupZip is the gate: import validates through it, and applyBackup
  // only runs afterwards. Asserting the order here is the whole guarantee.
  const driver = createMockDriver({ results: [[]] });
  const repo = createBackupRepo(driver);
  const bad = zipWithPayload(payloadWithLinks([{ ...validLink(), id_b: 99 }]));
  refuses(() => parseBackupZip(bad), "refusal.backupLinkRow");
  void repo;
  void driver;
  assert.equal(
    driver.calls.length,
    0,
    "no database work for a refused payload",
  );
});

test("applyBackup writes photo files first, then replaces all data in one batch", async () => {
  const driver = createMockDriver();
  const parsed: ParsedBackup = {
    payload: samplePayload(),
    photos: samplePhotos(),
  };
  const result = await applyBackup(driver, parsed);
  // The mock savePhoto derives its own path (photos/2026/10/<sha256>.jpg,
  // D1-1 content-addressed like Rust) from the bytes — different from the
  // zip path — so the row is re-pointed at the real location instead of
  // trusting the zip path.
  assert.deepEqual(result, { tables: 46, rows: 2, photos: 1 });

  // Photo files go through savePhoto BEFORE any DB write — a photo failure
  // must leave the current data untouched.
  const saveIdx = driver.calls.findIndex((c) => c.method === "savePhoto");
  const batchIdx = driver.calls.findIndex((c) => c.method === "batch");
  assert.ok(saveIdx >= 0 && batchIdx >= 0 && saveIdx < batchIdx);
  const saved = first(driver.callsTo("savePhoto"), "save").args;
  expectBytes(saved[0], [9, 9, 9]);
  assert.equal(saved[1], "jpg");

  // FK off before the batch, back on after — in a finally, so a failed
  // import never leaves the connection in FK-off mode.
  const executes = driver.callsTo("execute").map((c) => c.args[0] as string);
  assert.deepEqual(executes, [
    "PRAGMA foreign_keys = OFF",
    "PRAGMA foreign_keys = ON",
  ]);

  const statements = first(driver.callsTo("batch"), "batch").args[0] as {
    sql: string;
    params?: unknown[];
  }[];
  const deletes = statements.filter((s) => s.sql.startsWith("DELETE FROM "));
  // 34 table replacements, then the sync-storage deletions §10.1 adds
  // (delivery rows and acks before their parents, then the stamps, v11's
  // aliases and v12's GC log).
  assert.deepEqual(
    deletes.map((s) => s.sql),
    [
      ...BACKUP_TABLES.map((t) =>
        // §10.3: `settings` is the one table whose replacement spares this
        // device's device-local rows — the app PIN and the §7.2 counter
        // floors survive a restore.
        t === "settings"
          ? `DELETE FROM settings WHERE key NOT IN (${DEVICE_LOCAL_SETTING_KEYS.map(
              () => "?",
            ).join(", ")})${DEVICE_LOCAL_SETTING_PREFIXES.map(
              () => " AND key NOT GLOB ?",
            ).join("")}`
          : `DELETE FROM ${t}`,
      ),
      "DELETE FROM sync_outbox_delivery",
      "DELETE FROM sync_outbox",
      "DELETE FROM sync_tombstone_acks",
      "DELETE FROM sync_tombstones",
      "DELETE FROM sync_row_stamps",
      "DELETE FROM sync_uid_aliases",
      "DELETE FROM sync_tombstone_gc_log",
    ],
  );
  const noteInsert = statements.find((s) =>
    s.sql.startsWith("INSERT INTO notes"),
  );
  assert.ok(noteInsert);
  assert.deepEqual(noteInsert.params, [
    1,
    "hello",
    "world",
    "a,b",
    null,
    0,
    0,
    "2026-01-01",
    "2026-01-01",
  ]);
  const photoInsert = statements.find((s) =>
    s.sql.startsWith("INSERT INTO photos"),
  );
  assert.ok(photoInsert);
  assert.equal(photoInsert.params?.[1], SAMPLE_JPG);
});

test("applyBackup cancels before any DB write when a photo file is missing", async () => {
  const driver = createMockDriver();
  await assert.rejects(
    () => applyBackup(driver, { payload: samplePayload(), photos: [] }),
    (e: unknown) =>
      isMessageKeyError(e) && e.messageKey === "refusal.backupMissingPhotoFile",
  );
  assert.equal(driver.callsTo("batch").length, 0);
});

test("applyBackup removes newly written photos when the DB import fails", async () => {
  const driver = createMockDriver({ batchError: new Error("batch failed") });
  driver.pushResults([[{ rel_path: "photos/2026/01/old.jpg" }]]);
  const parsed: ParsedBackup = {
    payload: {
      ...samplePayload(),
      data: {
        notes: [],
        photos: [
          {
            id: 1,
            rel_path: "photos/2026/10/new.jpg",
            sha256: "old",
            ext: "jpg",
            size_bytes: 99,
          },
        ],
      },
    },
    photos: [
      { path: "photos/2026/10/new.jpg", bytes: Uint8Array.from([1, 2, 3]) },
    ],
  };

  await assert.rejects(applyBackup(driver, parsed), /batch failed/);
  assert.deepEqual(
    driver.callsTo("deletePhoto").map((c) => c.args),
    [[ONE_TWO_THREE_JPG]],
  );
});

test("applyBackup restores FK on even when the batch fails", async () => {
  const driver = createMockDriver({
    batchError: new Error("insert failed"),
  });
  await assert.rejects(
    () =>
      applyBackup(driver, {
        payload: { ...samplePayload(), data: { notes: [NOTE_ROW] } },
        photos: [],
      }),
    /insert failed/,
  );
  assert.equal(driver.callsTo("batch").length, 1);
  const last = driver.lastCall();
  assert.equal(last?.method, "execute");
  assert.equal(last?.args[0], "PRAGMA foreign_keys = ON");
});

test("a failed FK restore cannot mask the batch error", async () => {
  // Worst case: the batch fails AND the connection dies before the restore
  // pragma runs. The restore is best-effort — its failure must be logged,
  // not thrown, or the exception from the `finally` block would replace the
  // batch error the caller needs to see.
  const base = createMockDriver({ batchError: new Error("batch exploded") });
  const driver: MockDriver = {
    ...base,
    execute: async (sql, params) => {
      if (sql === "PRAGMA foreign_keys = ON") {
        // The base mock records inside `execute`, which this override never
        // reaches — record the attempt here so the test can assert the
        // restore was still tried.
        base.calls.push({ method: "execute", args: [sql, params] });
        throw new Error("connection died");
      }
      return base.execute(sql, params);
    },
  };
  const logged: string[] = [];
  const realConsoleError = console.error;
  console.error = (message?: unknown) => {
    logged.push(String(message));
  };
  try {
    await assert.rejects(
      () =>
        applyBackup(driver, {
          payload: { ...samplePayload(), data: { notes: [NOTE_ROW] } },
          photos: [],
        }),
      /batch exploded/,
      "the original batch error must propagate, not the restore failure",
    );
  } finally {
    console.error = realConsoleError;
  }
  // FK OFF ran before the batch; the ON restore was still attempted after.
  assert.deepEqual(
    driver.callsTo("execute").map((c) => c.args[0]),
    ["PRAGMA foreign_keys = OFF", "PRAGMA foreign_keys = ON"],
  );
  assert.deepEqual(logged, [
    "[backup] failed to restore foreign_keys = ON after import",
  ]);
});

test("applyBackup deletes orphaned old photo files, but only after the batch commits", async () => {
  const driver = createMockDriver({
    results: [[{ rel_path: "photos/2026/01/old.jpg" }]], // current photos table
  });
  await applyBackup(driver, {
    payload: samplePayload(),
    photos: samplePhotos(),
  });
  assert.deepEqual(
    driver.callsTo("deletePhoto").map((c) => c.args),
    [["photos/2026/01/old.jpg"]],
  );
  const batchIdx = driver.calls.findIndex((c) => c.method === "batch");
  const delIdx = driver.calls.findIndex((c) => c.method === "deletePhoto");
  assert.ok(delIdx > batchIdx, "unlink only runs once the data is replaced");
});

test("applyBackup keeps files the imported backup still references", async () => {
  // The mock savePhoto re-points the row to its content-addressed path
  // (SAMPLE_JPG), so that is the path the new DB references — a current
  // file at that exact path must survive the import.
  const driver = createMockDriver({
    results: [[{ rel_path: SAMPLE_JPG }]],
  });
  await applyBackup(driver, {
    payload: samplePayload(),
    photos: samplePhotos(),
  });
  assert.equal(driver.callsTo("deletePhoto").length, 0);
});

test("applyBackup rejects column names that would inject SQL, before writing anything", async () => {
  // Column names are interpolated into the statement (values are bound), and
  // they come straight out of the backup file — a hostile file must never be
  // able to smuggle SQL through them.
  const hostile = {
    ...samplePayload(),
    data: {
      notes: [
        {
          id: 1,
          "id); VALUES (1); DROP TABLE notes; --": "x",
        },
      ],
    },
  };
  const driver = createMockDriver();
  await assert.rejects(
    () => applyBackup(driver, { payload: hostile, photos: [] }),
    /invalid column name/,
  );
  // No data was written (the batch never ran); the two executes are the
  // PRAGMA foreign_keys OFF/ON pair, so FK ends up restored.
  assert.equal(driver.callsTo("batch").length, 0);
  const executes = driver.callsTo("execute").map((c) => c.args[0]);
  assert.ok(
    executes.every((sql) =>
      /^PRAGMA foreign_keys = (OFF|ON)$/.test(sql as string),
    ),
  );
});

test("applyBackup emits only plain identifiers in its SQL", async () => {
  const driver = createMockDriver();
  await applyBackup(driver, {
    payload: { ...samplePayload(), data: { notes: [NOTE_ROW] } },
    photos: [],
  });
  const statements = first(driver.callsTo("batch"), "batch").args[0] as {
    sql: string;
  }[];
  assert.ok(statements.length > 0);
  // The only non-identifier-shaped statement is the FK canary (P3-5) — and it
  // is a static constant in `backup.ts`, interpolated with nothing at all.
  // Pin it verbatim: the day its text varies with the payload, this exemption
  // is exactly the hole the charset rule exists to close.
  const canary = statements.filter((s) =>
    s.sql.includes("pragma_foreign_key_check"),
  );
  assert.equal(canary.length, 1, "exactly one FK canary per import");
  assert.equal(
    first(canary, "fk canary").sql,
    "INSERT INTO settings (key, value) SELECT 'import-fk-check', NULL WHERE EXISTS (SELECT 1 FROM pragma_foreign_key_check)",
  );
  // The §10.1 restore statements are the second exemption, and static for the
  // same reason: `sync/store.ts` writes them as constants, with nothing
  // interpolated from the payload. Pin every one of them verbatim.
  const restore = restoreStatements().map((s) => s.sql);
  assert.deepEqual(
    statements.map((s) => s.sql).filter((sql) => restore.includes(sql)),
    restore,
  );
  for (const s of statements) {
    if (s.sql.includes("pragma_foreign_key_check")) continue;
    if (restore.includes(s.sql)) continue;
    // Only identifiers, parens, commas, spaces and `?` placeholders — no
    // quotes, semicolons or dashes that could carry a second statement.
    assert.match(
      s.sql,
      /^[A-Za-z0-9_(), ?]+$/,
      `unexpected SQL punctuation: ${s.sql}`,
    );
  }
});

test("applyBackup corrects sha256 + size_bytes when a zip entry does not match the manifest", async () => {
  // PHOTO_ROW claims sha256 "aa" and size 3, but the zip entry carries
  // different bytes, so savePhoto lands them at a new content-addressed
  // path. Every column that describes the bytes must move together.
  const driver = createMockDriver();
  await applyBackup(driver, {
    payload: samplePayload(),
    photos: samplePhotos(),
  });
  const statements = first(driver.callsTo("batch"), "batch").args[0] as {
    sql: string;
    params?: unknown[];
  }[];
  const photoInsert = statements.find((s) =>
    s.sql.startsWith("INSERT INTO photos"),
  );
  assert.ok(photoInsert);
  const relIdx = photoInsert.sql.indexOf("rel_path");
  assert.ok(relIdx > 0);
  const cols = photoInsert.sql
    .slice(
      photoInsert.sql.indexOf("(") + 1,
      photoInsert.sql.indexOf(") VALUES"),
    )
    .split(",")
    .map((c) => c.trim());
  const get = (name: string) => photoInsert.params?.[cols.indexOf(name)];

  assert.equal(get("rel_path"), SAMPLE_JPG);
  // sha256 of the actual bytes [9,9,9], and the actual byte length — and
  // with D1-1 content-addressing the rel_path IS that hash: every column
  // that describes the bytes moves together, path included.
  assert.equal(
    get("sha256"),
    "e740a6faf2db65f5853148d75d9a335d7c4b94ab106fe5f237bc34fdcfc74584",
  );
  assert.equal(get("size_bytes"), 3);
});

test("applyBackup repairs forged photo metadata when the content path already matches", async () => {
  // The mock's savePhoto IS content-addressed now (D1-1): the path below is
  // exactly where it lands [9,9,9].jpg — no patching needed.
  const driver = createMockDriver();
  const payload = samplePayload();
  payload.data.photos = [
    { ...PHOTO_ROW, rel_path: SAMPLE_JPG, sha256: "forged", size_bytes: 1 },
  ];

  await applyBackup(driver, {
    payload,
    photos: [{ path: SAMPLE_JPG, bytes: Uint8Array.from([9, 9, 9]) }],
  });

  const statements = first(driver.callsTo("batch"), "batch").args[0] as {
    sql: string;
    params?: unknown[];
  }[];
  const photoInsert = statements.find((statement) =>
    statement.sql.startsWith("INSERT INTO photos"),
  );
  assert.ok(photoInsert);
  const columns = photoInsert.sql
    .slice(
      photoInsert.sql.indexOf("(") + 1,
      photoInsert.sql.indexOf(") VALUES"),
    )
    .split(",")
    .map((column) => column.trim());
  const get = (name: string) => photoInsert.params?.[columns.indexOf(name)];

  assert.equal(get("rel_path"), SAMPLE_JPG);
  assert.equal(
    get("sha256"),
    "e740a6faf2db65f5853148d75d9a335d7c4b94ab106fe5f237bc34fdcfc74584",
  );
  assert.equal(get("size_bytes"), 3);
});

test("summarizeBackup counts rows and photos for the import summary", () => {
  const summary = summarizeBackup({
    payload: samplePayload(),
    photos: samplePhotos(),
  });
  assert.equal(summary.tableCount, 46);
  assert.equal(summary.rowCount, 2);
  assert.equal(summary.photoCount, 1);
  assert.equal(summary.exportedAt, "2026-10-12T03:00:00.000Z");
});

test("assertExpandedLimits counts REAL bytes, not what a header declared", () => {
  // P3-26: the pre-filter sums `originalSize`, which is read out of the archive
  // and is therefore attacker-controlled. The recovery has to be independent of
  // it, so these entries carry no header at all — only their actual length.
  // The zip needed to trip the real 512 MB ceiling cannot be built in a test,
  // so the rule is pinned here and the ordering is pinned from the source below.
  // The manifest has no separate rule any more: it is one entry, so the
  // expanded total below is its limit (audit H2 follow-up).
  const oversizePhoto = new Uint8Array(MAX_BACKUP_PHOTO_BYTES + 1);
  // An over-large photo is caught by real length, not by the header.
  refuses(
    () =>
      assertExpandedLimits({
        [BACKUP_JSON_ENTRY]: new TextEncoder().encode("{}"),
        "photos/big.jpg": oversizePhoto,
      }),
    "refusal.backupPhotoTooBigInFile",
  );

  // The total is a sum across entries, not a per-entry max: many small entries
  // are the actual zip-bomb shape.
  const chunk = new Uint8Array(MAX_BACKUP_PHOTO_BYTES);
  const bomb: Record<string, Uint8Array> = {
    [BACKUP_JSON_ENTRY]: new TextEncoder().encode("{}"),
  };
  for (
    let i = 0;
    i * MAX_BACKUP_PHOTO_BYTES <= MAX_BACKUP_EXPANDED_BYTES;
    i += 1
  ) {
    bomb[`photos/${i}.jpg`] = chunk;
  }
  // A total under many legal entries still trips the aggregate ceiling.
  refuses(() => assertExpandedLimits(bomb), "refusal.backupExpandedInFile");
});

test("assertExpandedLimits lets a normal archive through", () => {
  // The guard must not reject what this app itself writes.
  assert.doesNotThrow(() =>
    assertExpandedLimits({
      [BACKUP_JSON_ENTRY]: new TextEncoder().encode("{}"),
      "photos/2026/10/a.jpg": new Uint8Array(200_000),
      "photos/2026/10/b.jpg": new Uint8Array(200_000),
    }),
  );
});

test("the real-byte check runs AFTER unzipSync, not only inside its filter", () => {
  // If the only guard were the filter's header sum, a lying header would walk
  // straight past it. The ordering is the whole fix, so it is asserted rather
  // than assumed.
  const source = readFileSync(new URL("./backup.ts", import.meta.url), "utf8");
  const start = source.indexOf("entries = unzipSync(");
  const end = source.indexOf("assertExpandedLimits(entries)", start);
  assert.ok(start > -1, "parseBackupZip must decompress through unzipSync");
  assert.ok(
    end > start,
    "the real-byte check must run on the extracted entries",
  );
  assert.match(
    source,
    /for \(const \[name, data\] of Object\.entries\(entries\)\)/,
  );
});
// ---------------------------------------------------------------------------
// Password-protected container through the repository
// ---------------------------------------------------------------------------

function exportDriver(): MockDriver {
  const tableResults: Queryable[][] = BACKUP_TABLES.map((t) => {
    if (t === "notes") return [NOTE_ROW];
    if (t === "photos") return [PHOTO_ROW];
    return [];
  });
  // The last query is the export's photo path/size lookup.
  tableResults.push([PHOTO_ROW]);
  return createMockDriver({ results: tableResults });
}

const PASSWORD = "a backup password";

test("exportBackup without a password still writes a plain zip, unchanged", async () => {
  const repo = createBackupRepo(exportDriver());
  const { bytes, summary, encrypted } = await repo.exportBackup();
  assert.equal(encrypted, false);
  // A zip starts with PK and the archive parser takes it exactly as before.
  assert.deepEqual(Array.from(bytes.subarray(0, 2)), [0x50, 0x4b]);
  const { parsed, inner } = await repo.inspectBackup(bytes);
  assert.equal(parsed.payload.version, BACKUP_FORMAT_VERSION);
  // rowCount sums every table: the note plus the photo row.
  assert.equal(summary.rowCount, 2);
  assert.equal(parsed.payload.data.notes?.length, 1);
  assert.equal(summary.photoCount, parsed.photos.length);
  // `inner` IS the picked file: the unencrypted path passes it straight
  // through, so nothing about that flow changed.
  assert.equal(inner, bytes);
});

test("exportBackup with a password seals the same archive in the container", async () => {
  // One driver per export: the mock hands out its canned query results in
  // order, so a second export from the same driver would read different rows.
  const plainRepo = createBackupRepo(exportDriver());
  const plain = await plainRepo.exportBackup();
  const sealed = await createBackupRepo(exportDriver()).exportBackup(PASSWORD);
  assert.equal(sealed.encrypted, true);
  assert.equal(isEncryptedBackup(sealed.bytes), true);
  // 60 bytes of envelope, and nothing else.
  const plainParsed = parseBackupZip(plain.bytes);
  const opened = parseBackupZip(
    await openBackupContainer(sealed.bytes, PASSWORD),
  );
  assert.deepEqual(opened.payload.data.notes, plainParsed.payload.data.notes);
  // Same library in both, so the counts a person reads must agree. The
  // timestamps cannot: each export stamps its own moment.
  const { summary: plainSummary } = await plainRepo.inspectBackup(plain.bytes);
  const { summary, inner } = await createBackupRepo(
    exportDriver(),
  ).inspectBackup(sealed.bytes, PASSWORD);
  assert.deepEqual(
    { ...summary, exportedAt: null },
    { ...plainSummary, exportedAt: null },
  );
  assert.equal(typeof summary.exportedAt, "string");
  assert.equal(isEncryptedBackup(inner), false);
  assert.equal(inner.length, sealed.bytes.length - 60);
});

test("checking a file reuses the import's validation — good accepted, damaged named", async () => {
  // "Check this backup file" is `inspectBackup` and nothing else: the same
  // parse, version upgrade and row validation the import runs, so the check
  // cannot pass a file the import would refuse.
  const repo = createBackupRepo(exportDriver());
  const { bytes } = await repo.exportBackup();
  const { summary } = await repo.inspectBackup(bytes);
  assert.equal(summary.rowCount, 2);
  assert.equal(summary.photoCount, 1);
  // A damaged manifest is refused with the importer's own message.
  const damaged = zipSync({
    [BACKUP_JSON_ENTRY]: new TextEncoder().encode("{nope"),
  });
  await assert.rejects(() => repo.inspectBackup(damaged), /JSON/);
});

test("inspectBackup refuses a wrong password and writes nothing at all", async () => {
  const driver = exportDriver();
  const repo = createBackupRepo(driver);
  const { bytes } = await repo.exportBackup(PASSWORD);
  driver.calls.length = 0;
  await assert.rejects(
    () => repo.inspectBackup(bytes, "not the password"),
    WrongBackupPasswordError,
  );
  assert.equal(
    driver.calls.length,
    0,
    "a refused decrypt must not touch the database or the photos",
  );
});

test("an encrypted file asks for its password instead of guessing", async () => {
  const repo = createBackupRepo(exportDriver());
  const { bytes } = await repo.exportBackup(PASSWORD);
  await assert.rejects(() => repo.inspectBackup(bytes), /password-protected/);
  await assert.rejects(
    () => repo.inspectBackup(bytes, ""),
    /password-protected/,
  );
});

test("the encrypted input is bounded BEFORE anything is decrypted", async () => {
  assert.equal(MAX_ENCRYPTED_BACKUP_BYTES, MAX_BACKUP_ARCHIVE_BYTES + 60);
  assert.equal(exceedsEncryptedBackupCap(MAX_ENCRYPTED_BACKUP_BYTES), false);
  assert.equal(exceedsEncryptedBackupCap(MAX_ENCRYPTED_BACKUP_BYTES + 1), true);
  assert.equal(exceedsEncryptedBackupCap(0), false);

  // This container is BOTH truncated-looking and over the cap. Only the size
  // refusal can be reported if the cap is checked before the header is read.
  // (The reported byteLength is stubbed: allocating 128 MiB per assertion is
  // not a test, and the cap arithmetic above is pinned separately.)
  const container = await sealBackupContainer(
    zipWithPayload(samplePayload()),
    PASSWORD,
  );
  Object.defineProperty(container, "byteLength", {
    value: MAX_ENCRYPTED_BACKUP_BYTES + 1,
  });
  const repo = createBackupRepo(exportDriver());
  await assert.rejects(
    () => repo.inspectBackup(container, PASSWORD),
    (e: unknown) => {
      assert.ok(isMessageKeyError(e));
      assert.equal(e.messageKey, "refusal.backupEncryptedTooBig");
      assert.doesNotMatch(e.message, /cut short|does not open/);
      return true;
    },
  );
});

test("the inner archive is validated with every existing limit after decryption", async () => {
  // A sealed archive whose manifest is over the row cap is still refused: the
  // zip-level rules run on the authenticated plaintext, and they run for the
  // encrypted path exactly as they do for the plain one.
  const overCap = zipWithPayload({
    ...samplePayload(),
    data: {
      ...emptyTables(),
      notes: Array.from({ length: MAX_BACKUP_ROWS + 1 }, (_, i) => ({
        ...NOTE_ROW,
        id: i + 1,
      })),
    },
  });
  const sealedOverCap = await sealBackupContainer(overCap, PASSWORD);
  const repo = createBackupRepo(exportDriver());
  await assert.rejects(
    () => repo.inspectBackup(sealedOverCap, PASSWORD),
    /rows/i,
  );
  // And the same archive, unencrypted, is refused the same way — one parser,
  // one set of limits.
  await assert.rejects(() => repo.inspectBackup(overCap), /rows/i);
});

test("an unencrypted archive is never asked for a password", async () => {
  const repo = createBackupRepo(exportDriver());
  const { bytes } = await repo.exportBackup();
  const { summary } = await repo.inspectBackup(bytes, PASSWORD);
  assert.equal(summary.rowCount, 2); // the note and the photo row
  assert.equal(summary.photoCount, 1);
});

test("a file that is not a backup at all is refused by the zip parser, as before", async () => {
  const repo = createBackupRepo(exportDriver());
  await assert.rejects(
    () => repo.inspectBackup(Uint8Array.from([1, 2, 3, 4, 5])),
    (e: unknown) =>
      isMessageKeyError(e) && e.messageKey === "refusal.backupNotOurs",
  );
});

test("the safety copy takes a label, never a destination", async () => {
  // The import confirm step calls this before anything is deleted. Rust
  // composes the folder under app-data from the label, so a renderer cannot
  // point the copy somewhere else — that is the whole reason it is not a
  // `saveBackupFile(path, …)` call.
  const driver = createMockDriver();
  const repo = createBackupRepo(driver);
  const path = await repo.saveSafetyCopy("2026-10-20T14-05");
  assert.match(path, /pre-import-2026-10-20T14-05$/);
  assert.deepEqual(first(driver.callsTo("safetyBackupCopy"), "safety").args, [
    "2026-10-20T14-05",
  ]);
});

test("a failed safety copy rejects, so the import can be abandoned", async () => {
  // Swallowing this would restore exactly the bug: a destructive import whose
  // undo silently did not exist.
  const driver = createMockDriver({ error: new Error("disk full") });
  const repo = createBackupRepo(driver);
  await assert.rejects(() => repo.saveSafetyCopy("x"), /disk full/);
});

test("importBackup runs its onBeforeImport hook before the first write (J5)", async () => {
  // The hook is where in-memory state that belongs to the rows being
  // replaced must die — the vault's key cache through the composition
  // root. If it ran after the first write, a key could survive into the
  // replaced data.
  const driver = createMockDriver({ results: [[]] });
  let hooked = 0;
  const repo = createBackupRepo(driver, {
    onBeforeImport: () => {
      hooked += 1;
      assert.equal(driver.callsTo("savePhoto").length, 0, "no photo write yet");
      assert.equal(driver.callsTo("batch").length, 0, "no batch yet");
      assert.equal(driver.callsTo("execute").length, 0, "no execute yet");
    },
  });
  const bytes = await buildBackupZip(samplePayload(), samplePhotos());
  const result = await repo.importBackup(bytes);
  assert.ok(result.photos === 1, "the import itself still applied");
  assert.equal(hooked, 1, "exactly once per import");
});

test("the onBeforeImport hook runs even when the import fails (J5)", async () => {
  // The data is not replaced on a failed parse, but the hook must still be
  // unconditional — a caller cannot know in advance which imports fail.
  const driver = createMockDriver();
  let hooked = 0;
  const repo = createBackupRepo(driver, {
    onBeforeImport: () => {
      hooked += 1;
    },
  });
  await assert.rejects(
    () => repo.importBackup(Uint8Array.from([1, 2, 3, 4, 5])),
    (e: unknown) =>
      isMessageKeyError(e) && e.messageKey === "refusal.backupNotOurs",
  );
  assert.equal(hooked, 1);
});

test("app.ts locks the vault before an import replaces the data (J5)", () => {
  // The hook tests above prove the seam; this proves the production
  // composition root wires the vault into it — an unhooked repo keeps
  // every test green while the stale-CryptoKey window stays open.
  const app = readFileSync(
    new URL("../../src/data/app.ts", import.meta.url),
    "utf8",
  );
  assert.match(
    app,
    /onBeforeImport: \(\) => vaultRepo\.lockVault\(\)/,
    "importBackup must invalidate the vault's key cache for every caller",
  );
});

test("export -> inspect -> import round-trips a password-protected backup", async () => {
  // The whole ship criterion in miniature: one library, sealed to disk,
  // inspected through a password, and applied from exactly the bytes that were
  // inspected.
  const { bytes, encrypted } = await createBackupRepo(
    exportDriver(),
  ).exportBackup(PASSWORD);
  assert.equal(encrypted, true);

  const importer = createMockDriver({ results: [[]] });
  const repo = createBackupRepo(importer);
  const { inner, summary } = await repo.inspectBackup(bytes, PASSWORD);
  assert.equal(summary.photoCount, 1);
  const result = await repo.importBackup(inner);
  assert.equal(result.rows, 2); // the note and the photo row
  assert.equal(result.photos, 1);
  // The bytes that were validated are the bytes that were written.
  const statements = first(importer.callsTo("batch"), "batch").args[0] as {
    sql: string;
  }[];
  const inserts = statements.filter((s) =>
    s.sql.startsWith("INSERT INTO notes"),
  );
  assert.equal(inserts.length, 1);
});

// -- Referential check on import (review P3-5) --------------------------------
// The payload is parsed, not produced by this app, and the batch runs FK-off —
// so a hand-crafted file could commit rows whose parent does not exist. The
// check runs as the batch's LAST statement, inside the same transaction: a
// violation must roll the whole batch back and leave the pre-import data
// exactly as it was. This needs the shipped schema, so the fixture reads
// BASELINE_SQL out of schema.rs (source-reading, like `ipc.test.ts`) instead of
// a second hand-copied schema that could drift.

function baselineSql(): string {
  const src = readFileSync(
    new URL("../../src-tauri/src/schema.rs", import.meta.url),
    "utf8",
  );
  const match = /pub const BASELINE_SQL: &str = r#"([\s\S]*?)"#;/.exec(src);
  assert.ok(match, "BASELINE_SQL must be readable from schema.rs");
  const sql = match[1];
  assert.ok(sql !== undefined, "BASELINE_SQL body must be captured");
  return sql;
}

/**
 * The schema version the shipped `schema.rs` declares. Read rather than
 * retyped, for the same reason `baselineSql()` is: the test must fail when the
 * app's version and the test's assumption part ways, and it must fail on the
 * line that says which version the assertion was about.
 */
function shippedSchemaVersion(): number {
  const src = readFileSync(
    new URL("../../src-tauri/src/schema.rs", import.meta.url),
    "utf8",
  );
  const match = /pub const SCHEMA_VERSION: i64 = (\d+);/.exec(src);
  assert.ok(match?.[1], "SCHEMA_VERSION must be readable from schema.rs");
  return Number(match[1]);
}

function importDriver(): DataDriver & { db: DatabaseSync } {
  const db = new DatabaseSync(":memory:");
  db.exec(baselineSql());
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
      for (const [idx, statement] of statements.entries()) {
        try {
          db.prepare(statement.sql).run(
            ...((statement.params ?? []) as never[]),
          );
        } catch (error) {
          db.exec("ROLLBACK");
          // Speak the Rust `db::batch` error contract verbatim (db.rs:
          // "batch statement {idx} failed and was rolled back") — applyBackup
          // recognizes the FK canary by that index, so the harness must report
          // failures the same way production does.
          throw new Error(
            `batch statement ${idx} failed and was rolled back: execute failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      db.exec("COMMIT");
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

test("a hand-crafted payload with a dangling row is refused and the current data survives (P3-5)", async () => {
  const driver = importDriver();
  const { db } = driver;

  // Pre-import state the refusal must leave untouched.
  db.exec(
    "INSERT INTO collections (name, created_at) VALUES ('Mine', '2026-01-01')",
  );
  db.exec(`INSERT INTO notes (title, content, tags, collection_id, pinned, archived, created_at, updated_at)
           SELECT 'current', 'kept', '', id, 0, 0, '2026-01-01', '2026-01-01'
           FROM collections WHERE name = 'Mine'`);
  db.exec("INSERT INTO settings (key, value) VALUES ('p3-5-probe', 'kept')");

  // The dangling row: a note filed under collection 99, which no payload table
  // contains. parseBackupZip does not check plain column references — only
  // links/trash shapes — so this reaches the batch in production too if it
  // came from a hand-edited file.
  const payload: BackupPayload = {
    app: BACKUP_APP,
    version: BACKUP_FORMAT_VERSION,
    exportedAt: "2026-10-12T03:00:00.000Z",
    data: { notes: [{ ...NOTE_ROW, collection_id: 99 }] },
  };

  // The refusal must be the clear keyed sentence, not raw SQLite text.
  await assert.rejects(
    () => applyBackup(driver, { payload, photos: [] }),
    (e: unknown) =>
      isMessageKeyError(e) && e.messageKey === "refusal.backupReferential",
  );

  // The batch rolled back: every pre-import row is exactly as it was…
  const note = db
    .prepare("SELECT content FROM notes WHERE title = 'current'")
    .get() as { content: string } | undefined;
  assert.equal(note?.content, "kept", "the pre-import note survived");
  const collection = db
    .prepare("SELECT count(*) AS n FROM collections WHERE name = 'Mine'")
    .get() as { n: number };
  assert.equal(collection.n, 1, "the pre-import collection survived");
  const setting = db
    .prepare("SELECT value FROM settings WHERE key = 'p3-5-probe'")
    .get() as { value: string } | undefined;
  assert.equal(setting?.value, "kept", "pre-import settings survived");
  // The dangling note was NOT committed…
  const dangling = db
    .prepare("SELECT count(*) AS n FROM notes WHERE collection_id = 99")
    .get() as { n: number };
  assert.equal(dangling.n, 0, "the dangling row must not be committed");
  // …the canary never survived either, and FK enforcement is back on.
  const canary = db
    .prepare("SELECT count(*) AS n FROM settings WHERE key = 'import-fk-check'")
    .get() as { n: number };
  assert.equal(canary.n, 0, "the canary probe row must not be committed");
  const fk = db.prepare("PRAGMA foreign_keys").get() as {
    foreign_keys: number;
  };
  assert.equal(fk.foreign_keys, 1, "FK must be restored after the refusal");
});

test("a v9-era Trash fixture restores into the v10 schema and round-trips unchanged", async () => {
  // v10 widens `trash_items.entity_type` and changes nothing about the row's
  // shape, so there is no backup format bump (§13.2, Task 1) — but that is a
  // claim about the payload, so it is checked against the shipped schema: the
  // fixture is a Trash row exactly as v9 could write it, it is imported into a
  // database built from `BASELINE_SQL`, and then exported again.
  const driver = importDriver();
  const schemaVersion = shippedSchemaVersion();
  assert.equal(
    schemaVersion,
    28,
    "the Trash widening is the v10 step; v11 and v12 add only sync bookkeeping, v13 and v14 indexes, v15 the water ledger, v16 contact fields, v17 habit schedules and log fields, v18 the capture identity, v19 saved filters and the Burmese-aware notes index, v20 the wallet kind, opening balance and transfers, v21 the standing bills and their drafts, v22 the entry rules and splits, v23 the category targets, v24 the four health tables, v25 the page text on notes, v26 a note's earlier versions, v27 additive payment/repayment child rows and v28 the money Trash types",
  );
  driver.db.exec(`PRAGMA user_version = ${schemaVersion}`);

  const noteUid = "11111111-1111-4111-8111-111111111111";
  const trashRow = {
    id: 1,
    entity_type: "note",
    entity_id: 1,
    snapshot: JSON.stringify({
      version: 1,
      snapshotId: "22222222-2222-4222-8222-222222222222",
      entity: {
        id: 1,
        uid: noteUid,
        title: "Trashed note",
        content: "body",
        tags: "",
        collection_id: null,
        pinned: 0,
        archived: 0,
        created_at: "2026-01-01",
        updated_at: "2026-01-01",
      },
      channels: [],
      tags: [],
      photoRefs: [],
      links: [],
      inboxRefs: [],
    }),
    deleted_at: "2026-02-01",
    created_at: "2026-02-01",
  };
  const payload: BackupPayload = {
    app: BACKUP_APP,
    version: BACKUP_FORMAT_VERSION,
    exportedAt: "2026-10-12T03:00:00.000Z",
    data: {
      ...emptyTables(),
      notes: [{ ...NOTE_ROW, uid: noteUid }],
      trash_items: [trashRow],
    },
  };

  const applied = await applyBackup(driver, { payload, photos: [] });
  assert.equal(applied.rows, 2, "the note and its Trash copy were written");
  const version = driver.db.prepare("PRAGMA user_version").get() as {
    user_version: number;
  };
  assert.equal(version.user_version, schemaVersion);

  // The v10 export carries the same row back, byte for byte: the payload shape
  // did not change with the schema.
  const { bytes } = await createBackupRepo(driver).exportBackup();
  const roundTrip = parseBackupZip(bytes);
  assert.deepEqual(roundTrip.payload.data.trash_items, [trashRow]);
  assert.equal(roundTrip.payload.version, BACKUP_FORMAT_VERSION);
});

test("a clean payload still imports — the FK canary stays silent (P3-5)", async () => {
  // The check must not fire on app-shaped data: a valid import still commits.
  const driver = importDriver();
  const { db } = driver;
  db.exec(
    "INSERT INTO collections (name, created_at) VALUES ('Mine', '2026-01-01')",
  );
  db.exec("INSERT INTO settings (key, value) VALUES ('p3-5-probe', 'kept')");

  const payload: BackupPayload = {
    app: BACKUP_APP,
    version: BACKUP_FORMAT_VERSION,
    exportedAt: "2026-10-12T03:00:00.000Z",
    data: {
      collections: [{ id: 7, name: "Imported", created_at: "2026-02-02" }],
      notes: [{ ...NOTE_ROW, collection_id: 7 }],
    },
  };
  const result = await applyBackup(driver, { payload, photos: [] });
  assert.equal(result.rows, 2);

  const note = db
    .prepare("SELECT collection_id FROM notes WHERE id = 1")
    .get() as { collection_id: number };
  assert.equal(note.collection_id, 7, "the valid import committed");
  const gone = db
    .prepare("SELECT count(*) AS n FROM collections WHERE name = 'Mine'")
    .get() as { n: number };
  assert.equal(gone.n, 0, "the replacement still happened");
  const fk = db.prepare("PRAGMA foreign_keys").get() as {
    foreign_keys: number;
  };
  assert.equal(fk.foreign_keys, 1);
});

// ---------------------------------------------------------------------------
// §10.3 — device-local settings never travel
// ---------------------------------------------------------------------------

/** One settings value as stored, or undefined when the row is absent. */
function settingValue(driver: DataDriver & { db: DatabaseSync }, key: string) {
  const row = driver.db
    .prepare("SELECT value FROM settings WHERE key = ?")
    .get(key) as { value: string } | undefined;
  return row?.value;
}

test("a payload carries the theme and the vault verifier, never the app PIN", async () => {
  const driver = importDriver();
  driver.db.exec(`INSERT INTO settings (key, value) VALUES
    ('pin_hash', 'poison-pin-hash'),
    ('security_question', 'poison-question'),
    ('security_answer_hash', 'poison-answer-hash'),
    ('theme', '"light"'),
    ('vault_verify', '{"salt":"AAAAAAAAAAAAAAAAAAAAAA==","iv":"AAAAAAAAAAAAAAAA","ciphertext":"AAAAAAAAAAAAAAAAAAAAAA=="}'),
    ('vault_generation', '1'),
    ('gallery.pendingPhotoFile.5f1c', 'stage-local-photo'),
    ('gallery.pendingPhotoFileX5f1c', 'lookalike')`);

  const { bytes } = await createBackupRepo(driver).exportBackup();
  const { payload } = parseBackupZip(bytes);

  const keys = (payload.data.settings ?? []).map((row) => String(row.key));
  for (const kept of ["theme", "vault_verify", "vault_generation"]) {
    assert.ok(keys.includes(kept), `${kept} must still travel`);
  }
  for (const gone of DEVICE_LOCAL_SETTING_KEYS) {
    assert.ok(!keys.includes(gone), `${gone} must not travel`);
  }
  // The serialized payload is what leaves the device, so it is what is checked
  // — a row set that looks right but serializes a hash would still be a leak.
  const serialized = JSON.stringify(payload);
  for (const poison of [
    "pin_hash",
    "poison-pin-hash",
    "security_question",
    "poison-question",
    "security_answer_hash",
    "poison-answer-hash",
  ]) {
    assert.ok(!serialized.includes(poison), `${poison} reached the payload`);
  }
  // R8: a staged photo is a `File` handle for a frame still in memory, not
  // library content. Its cleanup records restore nothing elsewhere and can
  // point at a file the importing machine never staged.
  assert.ok(
    !keys.some((key) => key.startsWith("gallery.pendingPhotoFile.")),
    "the staged-photo cleanup records must not travel",
  );
  assert.ok(!serialized.includes("stage-local-photo"), "nor their values");
  assert.ok(
    keys.includes("gallery.pendingPhotoFileX5f1c"),
    "the prefix is exact — a lookalike key still travels",
  );
  // The vault's keys are deliberately NOT device-local (§12.3): a restored
  // vault must still unlock.
  assert.deepEqual(
    [...DEVICE_LOCAL_SETTING_KEYS],
    [
      "pin_hash",
      "security_question",
      "security_answer_hash",
      "last_backup_at",
      "biometric_unlock",
      // F7's remembered sync addresses: this phone's network, not the library's.
      "sync_endpoints",
      // Durable pairing's reachability toggle: whether THIS device keeps a
      // sync window open — a fact about this machine, not the library's.
      "paired_phone_reachable",
      // Delivery state: which pace slot this machine already announced.
      "water_reminder_last_slot",
      // The same delivery state for the medicine reminder (schema v24).
      "med_reminder_last_slot",
      // The phone's whole-day medicine slots already announced by its alarms.
      "med_notified_slots",
    ],
  );
});

test("an older backup's PIN rows are skipped, and the rest of its settings apply", async () => {
  const driver = importDriver();
  driver.db.exec(`INSERT INTO settings (key, value) VALUES
    ('pin_hash', 'this-device-pin'),
    ('security_question', 'this-device-question'),
    ('theme', '"dark"')`);

  // A payload written before the filter existed: it carries an app PIN.
  const payload: BackupPayload = {
    app: BACKUP_APP,
    version: BACKUP_FORMAT_VERSION,
    exportedAt: "2026-10-12T03:00:00.000Z",
    data: {
      ...emptyTables(),
      settings: [
        { key: "pin_hash", value: "someone-elses-pin" },
        { key: "security_question", value: "someone-elses-question" },
        { key: "security_answer_hash", value: "someone-elses-answer" },
        { key: "theme", value: '"light"' },
        { key: "vault_verify", value: '{"salt":"restored"}' },
      ],
    },
  };
  await applyBackup(driver, { payload, photos: [] });

  assert.equal(
    settingValue(driver, "pin_hash"),
    "this-device-pin",
    "the app PIN must survive an import that carries one",
  );
  assert.equal(
    settingValue(driver, "security_question"),
    "this-device-question",
  );
  assert.equal(
    settingValue(driver, "security_answer_hash"),
    undefined,
    "and no recovery row may be created from the payload",
  );
  assert.equal(
    settingValue(driver, "theme"),
    '"light"',
    "everything else in settings still applies",
  );
  assert.equal(
    settingValue(driver, "vault_verify"),
    '{"salt":"restored"}',
    "the vault's own line travels (§12.3)",
  );
});

test("a restore spares the §7.2 counter floors and replaces ordinary settings", async () => {
  const driver = importDriver();
  driver.db.exec(`INSERT INTO settings (key, value) VALUES
    ('pairing_counter.local', '1200'),
    ('pairing_counter.9c3df3b7-3f31-4c9c-9f4a-3b0d0f5a1a91', '900'),
    ('pairingXcounter.local', 'not-a-floor'),
    ('gallery.pendingPhotoFile.local-stage', 'stage-local'),
    ('theme', '"dark"')`);

  const payload: BackupPayload = {
    app: BACKUP_APP,
    version: BACKUP_FORMAT_VERSION,
    exportedAt: "2026-11-27T00:00:00.000Z",
    data: {
      ...emptyTables(),
      settings: [
        { key: "theme", value: '"light"' },
        {
          key: "gallery.pendingPhotoFile.payload-stage",
          value: "stage-payload",
        },
      ],
    },
  };
  await applyBackup(driver, { payload, photos: [] });

  assert.equal(
    settingValue(driver, "pairing_counter.local"),
    "1200",
    "the phone's outbound floor survives a restore — deleting it locked every later sync out as a replay",
  );
  assert.equal(
    settingValue(
      driver,
      "pairing_counter.9c3df3b7-3f31-4c9c-9f4a-3b0d0f5a1a91",
    ),
    "900",
    "the desktop's per-pairing floor survives — deleting it silently re-opened replay",
  );
  assert.equal(
    settingValue(driver, "pairingXcounter.local"),
    undefined,
    "the GLOB spares only the real prefix, not a lookalike",
  );
  assert.equal(
    settingValue(driver, "gallery.pendingPhotoFile.local-stage"),
    "stage-local",
    "R8: this machine's staged-photo records survive a restore",
  );
  assert.equal(
    settingValue(driver, "gallery.pendingPhotoFile.payload-stage"),
    undefined,
    "and the payload cannot plant one",
  );
  assert.equal(
    settingValue(driver, "theme"),
    '"light"',
    "ordinary settings are still replaced",
  );
});

test("the exported payload names no sync table", async () => {
  const driver = importDriver();
  const { bytes } = await createBackupRepo(driver).exportBackup();
  const { payload } = parseBackupZip(bytes);
  const tables = Object.keys(payload.data);
  assert.equal(tables.length, BACKUP_TABLES.length);
  assert.deepEqual(
    tables.filter((table) => table.startsWith("sync_")),
    [],
    "§10.3: no sync table may enter a payload",
  );
});

// ---------------------------------------------------------------------------
// §10.1 — a restore starts a new data line
// ---------------------------------------------------------------------------

test("a restore bumps the generation, clears the old line's bookkeeping and keeps the peer", async () => {
  const driver = importDriver();
  const { db } = driver;
  const PEER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const UID = "11111111-1111-4111-8111-111111111111";
  const OLD_UID = "22222222-2222-4222-8222-222222222222";
  const run = (sql: string, params: unknown[] = []) =>
    db.prepare(sql).run(...(params as never[]));

  const before = await readState(driver);
  assert.equal(before.dataGeneration, 1, "the fixture starts at generation 1");

  // The line that is about to be replaced: a row, a pinned peer with cursors
  // part-way through it, and every kind of bookkeeping that describes it.
  run(
    "INSERT INTO notes (title, content, tags, pinned, archived, created_at, updated_at) VALUES ('old line', '', '', 0, 0, '2026-01-01', '2026-01-01')",
  );
  run(
    `INSERT INTO sync_peers (device_id, pairing_id, display_name, public_key, generation, cursor_in, cursor_out, created_at)
     VALUES (?, 'pair-1', 'phone', 'key', 1, 7, 9, '2026-01-01')`,
    [PEER],
  );
  run(
    `INSERT INTO sync_outbox (device_id, seq, op_id, entity_table, entity_uid, op, base_counter, counter, field_stamps, payload, created_at)
     VALUES (?, 1, 'op-1', 'notes', ?, 'create', 0, 1, '{}', '{}', '2026-01-01')`,
    [before.deviceId, UID],
  );
  run(
    `INSERT INTO sync_outbox_delivery (outbox_id, peer_id, acked_at)
     VALUES ((SELECT id FROM sync_outbox), ?, '2026-01-01')`,
    [PEER],
  );
  run(
    `INSERT INTO sync_tombstones (entity_table, entity_uid, counter, device_id, op_id, deleted_at)
     VALUES ('notes', ?, 2, ?, 'op-2', '2026-01-01')`,
    [OLD_UID, before.deviceId],
  );
  run(
    `INSERT INTO sync_tombstone_acks (tombstone_id, peer_id, acked_at)
     VALUES ((SELECT id FROM sync_tombstones), ?, '2026-01-01')`,
    [PEER],
  );
  run(
    `INSERT INTO sync_row_stamps (entity_table, entity_uid, counter, device_id, op_id, field_stamps, updated_at)
     VALUES ('notes', ?, 1, ?, 'op-1', '{}', '2026-01-01')`,
    [UID, before.deviceId],
  );
  run(
    `INSERT INTO sync_uid_aliases (entity_table, loser_uid, winner_uid, updated_at)
     VALUES ('notes', ?, ?, '2026-01-01')`,
    [OLD_UID, UID],
  );

  const restore = async () => {
    const payload: BackupPayload = {
      app: BACKUP_APP,
      version: BACKUP_FORMAT_VERSION,
      exportedAt: "2026-10-12T03:00:00.000Z",
      data: { ...emptyTables(), notes: [{ ...NOTE_ROW, title: "restored" }] },
    };
    await applyBackup(driver, { payload, photos: [] });
  };
  await restore();

  const after = await readState(driver);
  assert.equal(after.dataGeneration, 2, "exactly +1 (§10.1)");
  assert.equal(
    after.deviceId,
    before.deviceId,
    "the install keeps its own identity (§10.3)",
  );
  const rows = (sql: string) =>
    (db.prepare(sql).get() as { n: number } | undefined)?.n ?? 0;
  assert.equal(rows("SELECT count(*) AS n FROM sync_outbox"), 0);
  assert.equal(rows("SELECT count(*) AS n FROM sync_outbox_delivery"), 0);
  assert.equal(rows("SELECT count(*) AS n FROM sync_tombstones"), 0);
  assert.equal(rows("SELECT count(*) AS n FROM sync_tombstone_acks"), 0);
  assert.equal(
    rows("SELECT count(*) AS n FROM sync_row_stamps"),
    0,
    "a restored row is pre-history: no stamp may claim a write for it",
  );
  assert.equal(
    rows("SELECT count(*) AS n FROM sync_uid_aliases"),
    0,
    "and a loser uid from the old line resolves to nothing (§10.5)",
  );

  const peer = db
    .prepare(
      "SELECT device_id, generation, cursor_in, cursor_out, revoked_at FROM sync_peers",
    )
    .all() as {
    device_id: string;
    generation: number;
    cursor_in: number;
    cursor_out: number;
    revoked_at: string | null;
  }[];
  assert.equal(
    peer.length,
    1,
    "a restore is not a reset: the peer stays pinned",
  );
  assert.equal(peer[0]?.device_id, PEER);
  assert.equal(peer[0]?.cursor_in, 0, "the numbers meant rows in the old line");
  assert.equal(peer[0]?.cursor_out, 0);
  assert.equal(peer[0]?.generation, 1, "that stale value is §10.2's evidence");
  assert.equal(peer[0]?.revoked_at, null);

  const notes = db.prepare("SELECT title FROM notes ORDER BY id").all() as {
    title: string;
  }[];
  assert.deepEqual(
    notes.map((row) => row.title),
    ["restored"],
    "the restored rows are the whole of the new line",
  );

  // A second restore is a second line, not a re-flagged first one.
  await restore();
  assert.equal((await readState(driver)).dataGeneration, 3);
});

test("a pre-v17 archive's habit rows import without the new columns", async () => {
  // A backup written before schema v17 carries habits rows with no schedule
  // and no target, and habit_logs rows with no skipped/amount. The importer
  // writes the columns a row names, so both INSERTs stay valid and SQLite's
  // defaults fill the rest — which is why the schema bump did NOT move the
  // backup format (the matching defaults are asserted in db.rs's 16 -> 17
  // migration test).
  const driver = createMockDriver();
  const payload: BackupPayload = {
    ...samplePayload(),
    data: {
      ...emptyTables(),
      habits: [{ id: 1, name: "Read", created_at: "2026-01-01" }],
      habit_logs: [{ id: 1, habit_id: 1, log_date: "2026-01-02", done: 1 }],
    },
  };

  const result = await applyBackup(driver, { payload, photos: [] });
  assert.equal(result.rows, 2);

  const statements = first(driver.callsTo("batch"), "batch").args[0] as {
    sql: string;
    params?: unknown[];
  }[];
  const habit = statements.find((s) => s.sql.startsWith("INSERT INTO habits "));
  assert.ok(habit, "the habit row is written");
  assert.equal(
    habit.sql,
    "INSERT INTO habits (id, name, created_at) VALUES (?, ?, ?)",
    "the archive's own columns, not a fabricated v17 shape",
  );
  assert.deepEqual(habit.params, [1, "Read", "2026-01-01"]);

  const log = statements.find((s) =>
    s.sql.startsWith("INSERT INTO habit_logs "),
  );
  assert.ok(log, "the check-in row is written");
  assert.equal(
    log.sql,
    "INSERT INTO habit_logs (id, habit_id, log_date, done) VALUES (?, ?, ?, ?)",
  );
  assert.deepEqual(log.params, [1, 1, "2026-01-02", 1]);
});

test("a pre-v23 archive imports with no plans and gains one empty list", async () => {
  // The plans table arrived with schema v23 but the backup format stayed v5:
  // a v5 archive written before it simply lacks the key. The upgrade fills it
  // empty, so the archive imports and nothing is written for plans.
  const driver = createMockDriver();
  const tables = emptyTables() as unknown as Record<string, unknown>;
  delete tables.category_targets;
  const payload = {
    ...samplePayload(),
    data: { ...tables, notes: [NOTE_ROW] },
  } as BackupPayload;

  const result = await applyBackup(driver, { payload, photos: [] });
  assert.equal(result.rows, 1);

  const statements = first(driver.callsTo("batch"), "batch").args[0] as {
    sql: string;
  }[];
  assert.equal(
    statements.find((s) => s.sql.startsWith("INSERT INTO category_targets ")),
    undefined,
    "an empty plans list writes no row",
  );
});

test("a pre-v24 archive imports with no health rows and gains four empty lists", async () => {
  // Schema v24's four health tables arrived with the format still at v5, so a
  // v5 archive written before them lacks all four keys. The upgrade fills each
  // empty: the archive imports, and no health row is written for the omission.
  const driver = createMockDriver();
  const tables = emptyTables() as unknown as Record<string, unknown>;
  for (const table of [
    "mood_logs",
    "medications",
    "medication_doses",
    "health_logs",
  ]) {
    delete tables[table];
  }
  const payload = {
    ...samplePayload(),
    data: { ...tables, notes: [NOTE_ROW] },
  } as BackupPayload;

  const result = await applyBackup(driver, { payload, photos: [] });
  assert.equal(result.rows, 1);

  const statements = first(driver.callsTo("batch"), "batch").args[0] as {
    sql: string;
  }[];
  for (const table of [
    "mood_logs",
    "medications",
    "medication_doses",
    "health_logs",
  ]) {
    assert.equal(
      statements.find((s) => s.sql.startsWith(`INSERT INTO ${table} `)),
      undefined,
      `${table} arrives empty, so no row is invented for it`,
    );
  }
});

test("an older backup backfills payment children per parent and keeps existing children", async () => {
  const data = emptyTables();
  delete data.job_payments;
  delete data.loan_repayments;
  data.jobs = [
    {
      id: 1,
      uid: "11111111-1111-4111-8111-111111111111",
      title: "Already migrated job",
      total_cents: 100_000,
      paid_cents: 40_000,
      job_date: "2026-12-01",
      status: "open",
      created_at: "2026-12-01",
    },
    {
      id: 2,
      uid: "33333333-3333-4333-8333-333333333333",
      title: "Old paid job",
      total_cents: 50_000,
      paid_cents: 5_000,
      job_date: "2026-12-02",
      status: "open",
      created_at: "2026-12-02",
    },
  ];
  data.job_payments = [
    {
      uid: "existing-child",
      job_id: 1,
      amount_cents: 40_000,
      paid_date: "2026-12-01",
      created_at: "2026-12-01",
    },
  ];
  data.loans = [];
  data.loan_repayments = [];
  const parsed = parseBackupZip(
    await buildBackupZip(
      {
        app: BACKUP_APP,
        version: BACKUP_FORMAT_VERSION,
        exportedAt: "2026-12-18T00:00:00.000Z",
        data,
      },
      [],
    ),
  );
  const rows = parsed.payload.data.job_payments ?? [];
  assert.equal(
    rows.length,
    2,
    "only the parent with no children is synthesized",
  );
  assert.ok(rows.some((row) => row.uid === "existing-child"));
  const synthetic = rows.find((row) => row.job_id === 2);
  assert.equal(synthetic?.amount_cents, 5_000);
  assert.equal(
    synthetic?.uid,
    backfillPaymentUid("33333333-3333-4333-8333-333333333333"),
  );
});

test("a backup whose payment child sum disagrees with its parent is refused", async () => {
  const data = emptyTables();
  data.jobs = [
    {
      id: 1,
      uid: "11111111-1111-4111-8111-111111111111",
      title: "Mismatched job",
      total_cents: 100_000,
      paid_cents: 40_000,
      job_date: "2026-12-01",
      status: "open",
      created_at: "2026-12-01",
    },
  ];
  data.job_payments = [
    {
      uid: "child",
      job_id: 1,
      amount_cents: 30_000,
      paid_date: "2026-12-01",
      created_at: "2026-12-01",
    },
  ];
  const bytes = await buildBackupZip(
    {
      app: BACKUP_APP,
      version: BACKUP_FORMAT_VERSION,
      exportedAt: "2026-12-18T00:00:00.000Z",
      data,
    },
    [],
  );
  refuses(() => parseBackupZip(bytes), "refusal.backupJobPaymentMismatch", {
    row: 1,
  });
});

test("a pre-v26 archive imports with no versions and gains one empty list", async () => {
  // Schema v26's version table arrived with the format still at v5: a v5
  // archive written before it lacks the key, the upgrade fills it empty, and
  // the import writes no version row for the omission.
  const driver = createMockDriver();
  const tables = emptyTables() as unknown as Record<string, unknown>;
  delete tables.note_versions;
  const payload = {
    ...samplePayload(),
    data: { ...tables, notes: [NOTE_ROW] },
  } as BackupPayload;

  const result = await applyBackup(driver, { payload, photos: [] });
  assert.equal(result.rows, 1);

  const statements = first(driver.callsTo("batch"), "batch").args[0] as {
    sql: string;
  }[];
  assert.equal(
    statements.find((s) => s.sql.startsWith("INSERT INTO note_versions ")),
    undefined,
    "note_versions arrives empty, so no version is invented for it",
  );
});
