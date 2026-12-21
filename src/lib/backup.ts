// Backup & restore: a backup is a zip of `backup.json` — the manifest
// `{ app: "purple-memo", version, exportedAt, data }` with one key per table
// — plus the `photos/` tree as raw bytes. Data only: the encryption key is
// never inside the zip (it is exported separately). Import rejects
// files not made by this app, upgrades by payload version, writes photo files
// first so a failure leaves the current data untouched, then replaces all
// rows in a single batch.
//
// Schema migrations are the app's own job (`schema.rs`) — this import path
// upgrades the PAYLOAD format only, table by table, so a v1 archive still
// opens in a v2 app. A payload is never asked to migrate the database.
//
// `notes_fts` is deliberately NOT in BACKUP_TABLES: it is a derived index
// kept in sync by triggers on `notes` (schema.rs), so importing the notes
// rows rebuilds it — backing it up too would double every entry on import.
//
// A backup is a plain zip unless the user asks for a password, in which case
// the zip is sealed inside the fixed container in `backupContainer.ts` and
// saved with a `.pmbk` extension. The inner format is identical either way, so
// every limit below runs on the same bytes: once on the sealed file (the
// container overhead) and once on the authenticated archive inside it.

import { strFromU8, strToU8, unzipSync, zip, zipSync } from "fflate";
import type { BatchStatement, DataDriver, Row } from "../data/driver.ts";
import {
  BACKUP_CONTAINER_OVERHEAD_BYTES,
  isEncryptedBackup,
  openBackupContainer,
  sealBackupContainer,
} from "./backupContainer.ts";
import { mapConcurrent } from "./concurrency.ts";
import { isValidStoredVaultCipher, sha256HexBytes } from "./crypto.ts";
import {
  isLinkableType,
  linkIsCanonical,
  linkIsSelfReferential,
} from "./entityLinks.ts";
import { digestFromPhotoPath } from "./gallery.ts";
import { RefusalError } from "./refusal.ts";
import { SETTING_KEYS } from "./settings.ts";
import { restoreStatements } from "./sync/store.ts";
import { validateTrashPayload } from "./trash.ts";
import type { LinkableEntityType } from "./types.ts";
import { MAX_DRINK_ML } from "./water.ts";

export const BACKUP_APP = "purple-memo";
/**
 * Payload version. v2 adds the quick-capture inbox; v1 remains importable and
 * upgrades with an empty `inbox_items`, because a capture inbox that vanished
 * on upgrade would be data loss dressed as a migration.
 *
 * v5 adds schema v15's `water_logs`. The bump is what makes old archives
 * importable: a v4 manifest does not carry the table, and at the CURRENT
 * version an absent key is refused as an incomplete file (D1). `upgradeBackupData`
 * therefore adds `water_logs: []` to a v4 archive — and to v1-v3, which lack
 * every table introduced after them — while a backup this build writes carries
 * the table itself, so both directions hold and no data is invented.
 */
export const BACKUP_FORMAT_VERSION = 5;
export const BACKUP_JSON_ENTRY = "backup.json";
export const PHOTOS_ZIP_PREFIX = "photos/";

// Import limits keep a user-selected archive from exhausting renderer memory
// before its manifest can be validated. fflate's filter sees ZIP metadata
// before extracting an entry, so expansion and per-entry limits are enforced
// before the corresponding bytes are allocated.
//
// 128 MiB, not 256: measured the whole-buffer encrypted
// path (`scripts/measure-backup-limits.mjs`) on the target Windows machine. At
// 256 MiB the export peaked at ~1.26 GB process RSS and the import at ~1.19 GB,
// because a password-protected archive holds the archive and its ciphertext at
// the same time. At 128 MiB the peaks are ~740 MB and ~647 MB. The approved
// limits are recorded in docs/RELEASE.md.
export const MAX_BACKUP_ARCHIVE_BYTES = 128 * 1024 * 1024;
export const MAX_BACKUP_EXPANDED_BYTES = 512 * 1024 * 1024;
export const MAX_BACKUP_ENTRIES = 10_000;
// There is no separate manifest cap. A 16 MiB one made the exporter refuse
// libraries whose text was larger than that (audit H2) even though the archive
// was well inside every other limit — the same app refusing its own backup,
// only earlier. The manifest is one file, so its honest bound is
// MAX_BACKUP_EXPANDED_BYTES. The export measures the real manifest and the real
// photo bytes against that one number, so a backup this app writes is always one
// it will import.
export const MAX_BACKUP_PHOTOS = 5_000;
export const MAX_BACKUP_PHOTO_BYTES = 25 * 1024 * 1024;

/**
 * The most bytes an encrypted backup may occupy: the same archive ceiling plus
 * the container's header and authentication tag.
 *
 * Checked on the sealed file BEFORE anything is decrypted, so a hostile or
 * simply enormous input never gets to allocate a plaintext copy of itself.
 */
export const MAX_ENCRYPTED_BACKUP_BYTES =
  MAX_BACKUP_ARCHIVE_BYTES + BACKUP_CONTAINER_OVERHEAD_BYTES;

/** The size rule as one pure predicate, so the order of checks is testable. */
export function exceedsEncryptedBackupCap(byteLength: number): boolean {
  return byteLength > MAX_ENCRYPTED_BACKUP_BYTES;
}

/**
 * Row ceiling for one import. Every other resource in an import
 * was bounded — archive bytes, expanded bytes, entries, manifest bytes, photo
 * count — but the manifest's *row* count was not, so a 16 MB manifest
 * (well inside the expanded ceiling) could expand to ~10^5 rows. Each
 * one becomes a JS statement object held in renderer memory until the batch
 * is handed to Rust.
 *
 * The cap is set against that memory, not against plausibility: a statement
 * costs roughly half a kilobyte with its params array, so 100 000 rows is
 * ~50 MB — a lot, but survivable on a desktop during a deliberate "replace
 * everything" operation. It is still ~27x a decade of daily journal entries,
 * so it rejects a pathological or hand-crafted manifest rather than any real
 * backup.
 *
 * The import stays ONE transaction on purpose. Chunking the batch would bound
 * memory further, but a failure between chunks would leave the database half
 * replaced — far worse than a refused import.
 */
export const MAX_BACKUP_ROWS = 100_000;

/**
 * Export cap for the photo payload. The import path refuses an archive above
 * `MAX_BACKUP_ARCHIVE_BYTES`, so an archive this app writes must stay under
 * that: a backup it could not restore is worse than no export button at all.
 * Photos are stored already compressed, so the photo payload is essentially
 * the archive. The 16 MiB reserve is NOT a manifest cap any more (the manifest
 * is bounded by [`MAX_BACKUP_EXPANDED_BYTES`]); it is headroom for the zip's
 * own headers and for manifest bytes that do not compress. The finished
 * archive is measured before [`buildBackupZip`] returns, so this reserve is a
 * margin, not the guarantee.
 */
export const MAX_EXPORT_PHOTO_BYTES =
  MAX_BACKUP_ARCHIVE_BYTES - 16 * 1024 * 1024;

/**
 * Whether a manifest and the photo bytes that travel with it fit the import's
 * expanded ceiling. Guarded here as one rule so the export side and the tests
 * read the same arithmetic.
 */
export function fitsExpandedCap(
  manifestBytes: number,
  photoBytes: number,
): boolean {
  return manifestBytes + photoBytes <= MAX_BACKUP_EXPANDED_BYTES;
}

/**
 * How many photo files the exporter pulls through IPC at once. Each read is a
 * round trip that returns up to `MAX_BACKUP_PHOTO_BYTES`, so the pool is small
 * on purpose — enough to overlap latency, not enough to hold the library in
 * memory twice.
 */
const BACKUP_PHOTO_CONCURRENCY = 4;

/** Whole mebibytes, for messages a person reads. */
function mib(bytes: number): number {
  return Math.round(bytes / (1024 * 1024));
}

/**
 * The 46 data tables (the 47th, notes_fts, is trigger-maintained).
 *
 * The nine device-local sync-storage tables (`sync_*`, schema v8-v12) are NOT here:
 * docs/ANDROID_SYNC_PROTOCOL.md §10.3 forbids the outbox, tombstones, peer
 * cursors and device identity from travelling in a backup — a restored
 * database is a new data line, not a copy of the old one's sync state.
 */
export const BACKUP_TABLES = [
  "collections",
  "notes",
  "journal_entries",
  "wallets",
  "income_categories",
  "expense_categories",
  "income_entries",
  "expense_entries",
  // Schema v20: money moving between wallets. Carried so a restore brings
  // the transfers back with the balances they explain.
  "transfers",
  // Schema v21: a standing bill and the drafts it owes. Carried so a restore
  // brings back what the person still has to decide about.
  "schedules",
  "schedule_drafts",
  // Schema v22: a rule the entry form prefills from, and the parts of one
  // expense. Carried so a restore brings back both.
  "entry_rules",
  "entry_splits",
  // Schema v23: what each category should cost this month.
  "category_targets",
  "expense_limits",
  "recurring_payments",
  "shops",
  "jobs",
  // Schema v27: additive payment rows. Carried beside their parents so a
  // restore keeps the child sums that derive paid/repaid totals.
  "job_payments",
  "payables",
  "loans",
  "loan_repayments",
  "shopping_lists",
  "shopping_items",
  "habits",
  "habit_logs",
  "water_logs",
  "tasks",
  "reminders",
  "contacts",
  "contact_channels",
  "contact_tags",
  "memories",
  "photos",
  "photo_refs",
  "vault_items",
  "settings",
  "inbox_items",
  "links",
  "trash_items",
  "saved_filters",
  // Schema v24: the health module. Carried so a restore brings back the
  // check-ins, the medicine list, the doses answered and the day's entries.
  "mood_logs",
  "medications",
  "medication_doses",
  "health_logs",
  "note_versions",
];

/**
 * The settings keys a backup payload NEVER carries (§10.3, close-out
 * decision 1).
 *
 * The app PIN is this installation's lock, not the user's data. A payload that
 * carried `pin_hash` would hand the hash to whoever holds the file, and a
 * restore of someone else's backup would replace this device's PIN with a
 * password its owner never chose. The security question and its answer hash are
 * the same lock's recovery path, so they travel with it — nowhere.
 *
 * Deliberately NOT here: everything else in `settings`. The theme and locale
 * are ordinary preferences, and the vault's `vault_verify` /
 * `vault_generation` are the VAULT's own data line (§12.3) — a restored vault
 * must still unlock, so they keep travelling.
 *
 * `last_backup_at` (the Settings → Backup record) is here in the opposite
 * direction: it says when THIS machine last wrote a backup, so a restore must
 * not inherit the archive author's timestamp — and a restore is not an export
 * of this device, so it must not refresh the claim either.
 *
 * `biometric_unlock` is the same kind of fact in the other direction again: it
 * says whether THIS phone's sensor should stand beside this device's PIN. A
 * restore onto a phone without a sensor must not arrive with the shortcut
 * switched on, and another machine's choice is not evidence about this one's
 * hardware.
 *
 * `sync_endpoints` (F7's remembered addresses) is the same fact once more: it
 * names where THIS phone reached a desktop on ITS network. Restoring it would
 * point this device at an address that belongs to another household, and a
 * backup has no business carrying one.
 *
 * `paired_phone_reachable` is the durable-pairing reachability toggle: it
 * grants the network reachability of THIS machine, and an archive has no
 * claim on it either.
 *
 * `water_reminder_last_slot` is delivery state in the narrowest sense: it says
 * this device already showed the reminder for that pace slot. A restored copy
 * would silence the first overdue water reminder on a machine that never saw
 * one — and §10.3 keeps notification delivery state out of a payload for
 * exactly this reason.
 *
 * Every `pairing_counter.` row (§7.2's durable floors) is the same kind of
 * fact once more — this device's envelope history — so the prefix is
 * device-local too (see `DEVICE_LOCAL_SETTING_PREFIXES`), not just the exact
 * keys below.
 *
 * A new device- or mobile-local key belongs in this list, not in a call site:
 * both borders read it.
 */
export const DEVICE_LOCAL_SETTING_KEYS = [
  SETTING_KEYS.pinHash,
  SETTING_KEYS.securityQuestion,
  SETTING_KEYS.securityAnswerHash,
  SETTING_KEYS.lastBackupAt,
  SETTING_KEYS.biometricUnlock,
  SETTING_KEYS.syncEndpoints,
  SETTING_KEYS.pairedPhoneReachable,
  SETTING_KEYS.waterLastReminderSlot,
  // The medicine reminder's last shown slot (schema v24): the same delivery
  // state as the water slot above, and the same reason it cannot travel.
  SETTING_KEYS.medLastReminderSlot,
  // The phone's whole-day medicine slots already announced by its alarms.
  SETTING_KEYS.medNotifiedSlots,
] as const;

/**
 * The `pairing_counter.` prefix (§7.2's durable floors): every row under it
 * is a fact about THIS device's envelope history — which is exactly what a
 * restored archive must not inherit. A floor from another machine only
 * means this one gets everything it says was already spent refused as a
 * replay, forever.
 */
export const DEVICE_LOCAL_SETTING_PREFIXES = [
  // §7.2 replay floors (durable pairing): how far this device has counted.
  "pairing_counter.",
  // A staged photo is a `File` handle for a frame that is still in memory —
  // the library's copy arrives in the archive's `photos/`, so exporting these
  // restores nothing on another machine, and importing them can leave a
  // cleanup record for a file that machine never staged (audit R8).
  "gallery.pendingPhotoFile.",
] as const;

/**
 * Is this settings row device-local? Applied on BOTH sides (decision 1): the
 * export omits such a row, and an import skips it even when an older backup
 * carries it — an old archive must never overwrite this device's app PIN.
 */
export function isDeviceLocalSetting(row: Row): boolean {
  if (typeof row.key !== "string") return false;
  if ((DEVICE_LOCAL_SETTING_KEYS as readonly string[]).includes(row.key)) {
    return true;
  }
  return DEVICE_LOCAL_SETTING_PREFIXES.some((prefix) =>
    (row.key as string).startsWith(prefix),
  );
}

export interface BackupPayload {
  app: string;
  version: number;
  exportedAt: string;
  data: Record<string, Row[]>;
}

export interface BackupPhotoEntry {
  /** Relative path inside the zip, e.g. `photos/2026/10/<sha256>.jpg`. */
  path: string;
  /** Raw bytes, never a `number[]`. */
  bytes: Uint8Array;
}

export interface ParsedBackup {
  payload: BackupPayload;
  photos: BackupPhotoEntry[];
}

export interface BackupSummary {
  exportedAt: string;
  tableCount: number;
  rowCount: number;
  photoCount: number;
}

export interface BackupApplyResult {
  tables: number;
  rows: number;
  photos: number;
}

export interface ExportBudget {
  /** Bytes of the photos this export would read into the archive. */
  bytes: number;
  photos: number;
  /**
   * False when the library cannot produce an importable archive: the photos
   * exceed the total cap, a SINGLE photo exceeds [`MAX_BACKUP_PHOTO_BYTES`],
   * or there are more than [`MAX_BACKUP_PHOTOS`] of them. Inspection refuses
   * all three on restore, so an export that included one would write a backup
   * this app cannot read back (E6).
   */
  ok: boolean;
  /** The cap `bytes` was measured against. */
  limit: number;
  /** The largest single photo, so the caller can name it in the refusal. */
  largest: number;
}

/**
 * Pure: can this library be exported as ONE archive? `size_bytes` is stored on
 * every `photos` row, so the answer needs no bytes to be read — which is the
 * point: a refused export must not first pull the whole library through IPC.
 * A row with a nonsense size counts as zero rather than poisoning the sum.
 *
 * The per-photo check (E6) is deliberately part of `ok`: it is decided from
 * the same stored sizes, before a single byte is read or a destination file
 * is touched — the moment to refuse an oversized library is BEFORE the
 * export replaces the previous backup with an unrestorable one.
 *
 * The PHOTO COUNT is part of `ok` for the same reason, and it was the gap
 * an audit found: `parseBackupZip` refuses an archive with more than
 * [`MAX_BACKUP_PHOTOS`] photos, and nothing on this side counted them, so a
 * library of small photos could export a file this app would never import.
 * Both sides read the one `MAX_BACKUP_PHOTOS` declaration above, so they
 * cannot drift.
 */
export function exportBudget(
  rows: { size_bytes: number }[],
  limit: number = MAX_EXPORT_PHOTO_BYTES,
): ExportBudget {
  let bytes = 0;
  let largest = 0;
  for (const row of rows) {
    const size = Number(row.size_bytes);
    if (Number.isFinite(size) && size > 0) {
      bytes += size;
      if (size > largest) largest = size;
    }
  }
  return {
    bytes,
    photos: rows.length,
    ok:
      bytes <= limit &&
      largest <= MAX_BACKUP_PHOTO_BYTES &&
      rows.length <= MAX_BACKUP_PHOTOS,
    limit,
    largest,
  };
}

/**
 * Rows one export payload would hold, counted exactly the way the importer
 * counts them ([`BACKUP_TABLES`], every row of every table).
 *
 * Pure and exported so the export side and the import side can be shown to
 * agree on [`MAX_BACKUP_ROWS`] without materializing a 100 000-row archive.
 */
export function backupRowCount(data: Record<string, Row[]>): number {
  let rows = 0;
  for (const table of BACKUP_TABLES) {
    rows += data[table]?.length ?? 0;
  }
  return rows;
}

/** Read every data table + photo bytes into a storable backup. */
export async function readBackupData(
  driver: DataDriver,
): Promise<{ payload: BackupPayload; photos: BackupPhotoEntry[] }> {
  const data: Record<string, Row[]> = {};
  let photoRows: { rel_path: string; size_bytes: number }[];
  if (driver.backupSnapshot) {
    // FixWave Session 3: one Rust read transaction holds the connection lock
    // across every table and the photo rows, so concurrent writes cannot
    // produce a cross-table-inconsistent archive. Photo bytes are read below,
    // only for the rows this snapshot returned.
    const snapshot = await driver.backupSnapshot(BACKUP_TABLES);
    for (const table of BACKUP_TABLES) {
      const rows = snapshot.tables[table] ?? [];
      data[table] = rows;
    }
    data.photos = snapshot.tables.photos ?? data.photos ?? [];
    photoRows = snapshot.photos;
  } else {
    // SQL-only test harness fallback: the production driver always exposes
    // `backupSnapshot`.
    const tableRows = await Promise.all(
      BACKUP_TABLES.map((table) => driver.query<Row>(`SELECT * FROM ${table}`)),
    );
    BACKUP_TABLES.forEach((table, i) => {
      data[table] = tableRows[i] ?? [];
    });
    photoRows = await driver.query<{
      rel_path: string;
      size_bytes: number;
    }>("SELECT rel_path, size_bytes FROM photos ORDER BY id");
  }
  // §10.3: the app PIN never enters a payload — not the hash, and not the
  // recovery question that unlocks the same device. Everything else in
  // `settings` is user data or the vault's own line and travels (§12.3).
  data.settings = (data.settings ?? []).filter(
    (row) => !isDeviceLocalSetting(row),
  );
  // The row ceiling the importer enforces, applied here (audit A1). It is
  // checked before any photo byte is read, like the size refusals below, and
  // after the settings filter so the count is of rows that will actually be
  // written. A backup this app cannot import is the one outcome the export
  // path exists to prevent.
  const rowCount = backupRowCount(data);
  if (rowCount > MAX_BACKUP_ROWS) {
    throw new RefusalError("refusal.backupTooManyRows", {
      count: rowCount.toLocaleString("en-US"),
      limit: MAX_BACKUP_ROWS.toLocaleString("en-US"),
    });
  }
  const budget = exportBudget(photoRows);
  if (!budget.ok) {
    if (budget.photos > MAX_BACKUP_PHOTOS) {
      // Counted, not summed: a library of small photos can be far inside the
      // byte cap and still be an archive the importer refuses by count.
      throw new RefusalError("refusal.backupTooManyPhotos", {
        count: budget.photos.toLocaleString("en-US"),
        limit: MAX_BACKUP_PHOTOS.toLocaleString("en-US"),
      });
    }
    if (budget.largest > MAX_BACKUP_PHOTO_BYTES) {
      // E6: name the offending photo rather than the total — the total may
      // be perfectly fine, and the user needs to know which single file makes
      // the archive un-restorable. Nothing was read, nothing was written.
      throw new RefusalError("refusal.backupPhotoTooLarge", {
        size: mib(budget.largest),
        limit: mib(MAX_BACKUP_PHOTO_BYTES),
      });
    }
    throw new RefusalError("refusal.backupPhotosTooBig", {
      size: mib(budget.bytes),
      limit: mib(budget.limit),
    });
  }
  // Photo bytes are bounded by `exportBudget` above, so a small pool is all
  // the archive needs; sequential reads made a 300-photo export 300 serial
  // round trips.
  const photos = await mapConcurrent(
    photoRows,
    BACKUP_PHOTO_CONCURRENCY,
    async (row) => ({
      path: row.rel_path,
      bytes: await driver.readPhoto(row.rel_path),
    }),
  );
  return {
    payload: {
      app: BACKUP_APP,
      version: BACKUP_FORMAT_VERSION,
      exportedAt: new Date().toISOString(),
      data,
    },
    photos,
  };
}

/**
 * Zip the manifest + photos tree into backup bytes (fflate).
 *
 * Async on purpose: `zipSync` deflates the whole archive on the
 * UI thread, which freezes the window for minutes on a photo-heavy library.
 * fflate's async path does the deflate in a Web Worker. If that worker cannot
 * be created — a CSP that does not allow blob workers, or an old webview — the
 * blocking path still produces the archive, because a complete backup the user
 * must wait for beats an export that fails outright; the cap above is what
 * bounds the work either way.
 */
export async function buildBackupZip(
  payload: BackupPayload,
  photos: BackupPhotoEntry[],
): Promise<Uint8Array> {
  // Exactly the limits the importer applies (audit H2): one expanded ceiling
  // for the manifest plus every photo byte, and one archive ceiling for the
  // finished file. Both are measured on the real bytes, so nothing this
  // function returns can be refused at restore time for its size.
  const manifest = strToU8(JSON.stringify(payload));
  let photoBytes = 0;
  for (const photo of photos) {
    photoBytes += photo.bytes.length;
  }
  if (!fitsExpandedCap(manifest.length, photoBytes)) {
    throw new RefusalError("refusal.backupExpandedTooBig", {
      size: (manifest.length + photoBytes).toLocaleString("en-US"),
      limit: MAX_BACKUP_EXPANDED_BYTES.toLocaleString("en-US"),
    });
  }
  const files: Record<string, Uint8Array> = {
    [BACKUP_JSON_ENTRY]: manifest,
  };
  for (const photo of photos) {
    files[photo.path] = photo.bytes;
  }
  let archive: Uint8Array;
  try {
    archive = await new Promise<Uint8Array>((resolve, reject) => {
      zip(files, (error, data) =>
        error ? reject(error) : resolve(data as Uint8Array),
      );
    });
  } catch {
    archive = zipSync(files);
  }
  if (archive.length > MAX_BACKUP_ARCHIVE_BYTES) {
    throw new RefusalError("refusal.backupArchiveTooBig", {
      size: archive.length.toLocaleString("en-US"),
      limit: MAX_BACKUP_ARCHIVE_BYTES.toLocaleString("en-US"),
    });
  }
  return archive;
}

/**
 * The version-upgrade seam: map an older backup format forward to the
 * current one. Anything newer is rejected by the caller before this runs,
 * anything unknown is rejected here.
 *
 * Older payloads gain each table introduced by a later version as an empty
 * array. The reader can then treat every current table as present.
 */
function upgradeBackupData(payload: BackupPayload): BackupPayload {
  switch (payload.version) {
    case BACKUP_FORMAT_VERSION:
      // The format number stays 5 for schema v19, v20 and v21: `saved_filters`,
      // `transfers` and the v21 schedule pair are additive tables, and a v5
      // archive written before them simply lacks the key. Filling them here
      // keeps the old archive importable without inventing a new format number;
      // every other missing table is still refused by the completeness check.
      return {
        ...payload,
        data: {
          ...payload.data,
          saved_filters: payload.data.saved_filters ?? [],
          transfers: payload.data.transfers ?? [],
          schedules: payload.data.schedules ?? [],
          schedule_drafts: payload.data.schedule_drafts ?? [],
          entry_rules: payload.data.entry_rules ?? [],
          entry_splits: payload.data.entry_splits ?? [],
          category_targets: payload.data.category_targets ?? [],
          // Schema v24's four health tables: additive, so a v5 archive from
          // before them still imports (and does not move the format number).
          mood_logs: payload.data.mood_logs ?? [],
          medications: payload.data.medications ?? [],
          medication_doses: payload.data.medication_doses ?? [],
          health_logs: payload.data.health_logs ?? [],
          // Schema v27's additive payment tables: an older v5 archive imports
          // with empty child lists rather than being refused.
          job_payments: payload.data.job_payments ?? [],
          loan_repayments: payload.data.loan_repayments ?? [],
        },
      };
    case 1:
      return {
        ...payload,
        version: BACKUP_FORMAT_VERSION,
        data: {
          ...payload.data,
          inbox_items: [],
          links: [],
          trash_items: [],
          water_logs: [],
        },
      };
    case 2:
      // v2 has the capture inbox but no relationships table.
      return {
        ...payload,
        version: BACKUP_FORMAT_VERSION,
        data: { ...payload.data, links: [], trash_items: [], water_logs: [] },
      };
    case 3:
      // v3 has links but no Trash table.
      return {
        ...payload,
        version: BACKUP_FORMAT_VERSION,
        data: { ...payload.data, trash_items: [], water_logs: [] },
      };
    case 4:
      // v4 is the schema-v14 shape: everything up to Trash, but no water ledger.
      return {
        ...payload,
        version: BACKUP_FORMAT_VERSION,
        data: { ...payload.data, water_logs: [] },
      };
    default:
      throw new RefusalError("refusal.backupVersionUnsupported", {
        version: payload.version,
        supported: BACKUP_FORMAT_VERSION,
      });
  }
}

/**
 * Reject a payload whose relationships could not have been created by this app.
 *
 * Runs during `parseBackupJson`, which is BEFORE any photo file is written and
 * before the single batch that replaces every table — so a malformed archive is
 * refused with the workspace untouched, rather than half-imported.
 *
 * Four things are checked, and each one is a case that would otherwise produce a
 * relationship the app cannot show or repair:
 *
 * - unknown `kind` or endpoint type — the table's CHECK would refuse it;
 * - a self-link — refused, in both directions;
 * - a pair that is not in canonical order, or the same pair twice — the UNIQUE
 *   constraint would refuse it, but as an opaque error mid-batch;
 * - an endpoint that is not in the payload's own note/task/contact rows.
 *   Nothing in SQL can catch this one (the pair is polymorphic), and it is the
 *   one that matters: it is how an import silently retargets a relationship to
 *   a different row that happens to take the id.
 */
function validateLinks(payload: BackupPayload): void {
  const links = payload.data.links;
  if (!Array.isArray(links) || links.length === 0) return;
  const idsByType: Record<LinkableEntityType, Set<number>> = {
    note: new Set(),
    task: new Set(),
    contact: new Set(),
  };
  for (const [type, table] of [
    ["note", "notes"],
    ["task", "tasks"],
    ["contact", "contacts"],
  ] as const) {
    for (const row of payload.data[table] ?? []) {
      const id = (row as Row).id;
      if (typeof id === "number") idsByType[type].add(id);
    }
  }
  const seen = new Set<string>();
  for (const [index, raw] of links.entries()) {
    const row = raw as Row;
    const kind = row.kind;
    const a = row.type_a;
    const b = row.type_b;
    const idA = row.id_a;
    const idB = row.id_b;
    // `why` names the rule for the reader of this source; the user reads the
    // keyed sentence and the row number, which is what they can act on.
    const reject = (_why: string): never => {
      throw new RefusalError("refusal.backupLinkRow", { row: index + 1 });
    };
    if (kind !== "related") reject("unknown kind");
    if (!isLinkableType(String(a)) || !isLinkableType(String(b))) {
      reject("unknown entity type");
    }
    if (typeof idA !== "number" || typeof idB !== "number") {
      reject("missing endpoint");
    }
    const rowTyped = {
      type_a: a as LinkableEntityType,
      id_a: idA as number,
      type_b: b as LinkableEntityType,
      id_b: idB as number,
    };
    if (linkIsSelfReferential(rowTyped)) reject("an item linked to itself");
    if (!linkIsCanonical(rowTyped)) reject("the two ends are out of order");
    const key = `${rowTyped.type_a}:${rowTyped.id_a}|${rowTyped.type_b}:${rowTyped.id_b}`;
    if (seen.has(key)) reject("the same pair appears twice");
    seen.add(key);
    for (const end of [
      rowTyped,
      {
        ...rowTyped,
        type_a: rowTyped.type_b,
        id_a: rowTyped.id_b,
        type_b: rowTyped.type_a,
        id_b: rowTyped.id_a,
      },
    ]) {
      if (!idsByType[end.type_a].has(end.id_a)) {
        reject(
          `it points at ${end.type_a} #${end.id_a}, which is not in this backup`,
        );
      }
    }
  }
}

/**
 * Re-check the size limits against the bytes that were ACTUALLY extracted,
 * not the sizes the ZIP headers declared (review P3-26).
 *
 * The `filter` above sums `originalSize`, which is read straight out of the
 * archive and is therefore attacker-controlled. A zip can declare 1 KB per
 * entry and expand to a gigabyte, passing the pre-check and decompressing
 * anyway. fflate does bound each entry while inflating, so this is
 * defense-in-depth rather than a live hole — but the pre-check was the only
 * thing standing between a crafted archive and `MAX_BACKUP_EXPANDED_BYTES` of
 * allocation, and it was measuring the wrong number.
 *
 * Measuring after extraction is the independent version of the same bound: it
 * cannot be lied to, because it counts what is in memory.
 *
 * Exported for direct testing: the zip that would trip the real 512 MB ceiling
 * is far too large to build in a test, so the *rule* is tested here with
 * synthetic entries and the *ordering* is asserted by reading the source.
 */
export function assertExpandedLimits(
  entries: Record<string, Uint8Array>,
): void {
  let expandedBytes = 0;
  let photoCount = 0;
  for (const [name, data] of Object.entries(entries)) {
    expandedBytes += data.length;
    if (expandedBytes > MAX_BACKUP_EXPANDED_BYTES) {
      throw new RefusalError("refusal.backupExpandedInFile", {
        limit: MAX_BACKUP_EXPANDED_BYTES.toLocaleString("en-US"),
      });
    }
    // No separate manifest check: the manifest is one entry, so the expanded
    // total above is exactly its own limit (audit H2 follow-up). A 16 MiB
    // manifest cap refused large-but-restorable text libraries.
    if (name === BACKUP_JSON_ENTRY) continue;
    if (!name.startsWith(PHOTOS_ZIP_PREFIX)) continue;
    photoCount += 1;
    if (photoCount > MAX_BACKUP_PHOTOS) {
      throw new RefusalError("refusal.backupTooManyPhotosInFile", {
        limit: MAX_BACKUP_PHOTOS,
      });
    }
    if (data.length > MAX_BACKUP_PHOTO_BYTES) {
      throw new RefusalError("refusal.backupPhotoTooBigInFile", {
        limit: MAX_BACKUP_PHOTO_BYTES,
      });
    }
  }
}

/**
 * The refusal for a current-format manifest that does not name every table
 * (decision D1, option a).
 *
 * The exporter writes all {@link BACKUP_TABLES} on every save, and
 * {@link upgradeBackupData} adds the tables an *older* format could not know
 * about — so at the current version an absent key is not "an empty table", it
 * is a file this app did not write (hand-edited, truncated, or produced by a
 * different tool). Accepting it as empty is the dangerous direction:
 * `applyBackup` deletes every table and then inserts `data[table] ?? []`, so
 * one missing key would silently wipe that table's live rows.
 */
function incompleteBackupError(missing: string[]): Error {
  return new RefusalError("refusal.backupIncomplete", {
    count: missing.length,
    total: BACKUP_TABLES.length,
  });
}

/**
 * Refuse a cents column that is not a whole number (audit A3).
 *
 * The export path can only produce integers — `parseMMK` is bounded and exact —
 * but a backup is a file the user can edit or receive from elsewhere, and every
 * value in it is bound straight into SQL. A JSON `1.5` (or a number past 2^53
 * that already lost precision) would be stored as a SQLite `REAL` in a column
 * everything else treats as integer cents, quietly breaking every `SUM`,
 * comparison and CSV export over it. The check runs during `parseBackupJson`,
 * before a photo file is written and before the batch that replaces every table,
 * so a bad archive is refused with the workspace untouched.
 *
 * Sign is deliberately not checked: a correction or an adjustment may legitimately
 * carry a negative amount, and this rule is about exactness, not direction.
 */
function validateCentsColumns(payload: BackupPayload): void {
  for (const table of BACKUP_TABLES) {
    for (const [index, row] of (payload.data[table] ?? []).entries()) {
      for (const [column, value] of Object.entries(row)) {
        if (!column.endsWith("_cents")) continue;
        // Absent is not the same as wrong: NULL is how these columns say
        // "nothing recorded", and JSON may simply omit the key.
        if (value === null || value === undefined) continue;
        if (typeof value !== "number" || !Number.isSafeInteger(value)) {
          throw new RefusalError("refusal.backupCents", {
            table,
            row: index + 1,
          });
        }
      }
    }
  }
}

/**
 * Refuse a water row whose amount is not a whole, plausible number of
 * millilitres.
 *
 * `water_logs.amount_ml` is a bare INTEGER in a non-STRICT table, so a
 * hand-edited archive can put a REAL or a TEXT in it — and every drink total is
 * a `SUM` over that column. The ceiling is the same one the log path and the
 * sync apply enforce, so no import can seed a ledger a drink could not have
 * produced.
 */
function validateWaterRows(payload: BackupPayload): void {
  for (const [index, row] of (payload.data.water_logs ?? []).entries()) {
    const amount = row.amount_ml;
    if (
      typeof amount !== "number" ||
      !Number.isSafeInteger(amount) ||
      amount <= 0 ||
      amount > MAX_DRINK_ML
    ) {
      throw new RefusalError("refusal.backupWater", {
        row: index + 1,
        limit: MAX_DRINK_ML,
      });
    }
  }
}

/**
 * Refuse a backup that carries a malformed vault verifier.
 *
 * `vault_verify` travels in the `settings` table (§12.3) because a restored
 * vault must still unlock. The unlock path now validates it, but import is the
 * earlier and cheaper boundary: refusing here leaves the live data untouched
 * instead of replacing it with a vault that can never be opened. The verifier
 * gets the same canonical-base64 and byte-length rules as a vault item — salt
 * of at least `SALT_BYTES`, a `IV_BYTES` IV, and a ciphertext at least one GCM
 * tag long — so a hand-edited `{}` or a bad-base64 field cannot get in.
 */
function validateVaultVerifier(payload: BackupPayload): void {
  for (const [index, row] of (payload.data.settings ?? []).entries()) {
    if (row.key !== SETTING_KEYS.vaultVerify) continue;
    let parsed: unknown;
    try {
      parsed =
        typeof row.value === "string" ? JSON.parse(row.value) : undefined;
    } catch {
      parsed = undefined;
    }
    if (!isValidStoredVaultCipher(parsed)) {
      throw new RefusalError("refusal.backupVaultVerifier", {
        row: index + 1,
      });
    }
  }
}

/**
 * The tables whose absence a current-format archive may not be refused for
 * (schema v19–v27, format still v5). The upgrade fills each one in.
 *
 * A genuine archive written before the table existed and a truncated current
 * one look identical, so refusing on these keys would lock out every older
 * backup; each arrives empty rather than wiping anything. The other tables
 * stay strict, so a truncated file is still refused.
 */
const ADDITIVE_TABLES = new Set([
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
  // v26: a note's earlier versions. Additive, so a pre-v26 archive imports
  // with an empty list rather than being refused.
  "note_versions",
  // v27: additive payment/repayment child rows.
  "job_payments",
  "loan_repayments",
]);

/**
 * The deterministic uid of a v27 synthetic payment/repayment child (FixWave
 * Session 2): the parent's uid with its first and last characters swapped.
 * MIGRATION_26_27 uses the same transform, so restoring an old archive and
 * migrating the same parent mint ONE synthetic child uid, not two.
 */
export function backfillPaymentUid(parentUid: string): string {
  if (parentUid.length <= 1) return parentUid;
  return `${parentUid.slice(-1)}${parentUid.slice(1, -1)}${parentUid.slice(0, 1)}`;
}

/**
 * Schema v27 backfill for old archives: their `jobs.paid_cents` /
 * `loans.repaid_cents` totals predate child rows. Synthesis is PER PARENT
 * (Session 3): a mixed archive that already carries children for one job must
 * still get synthetic children for every other job with a non-zero total, and
 * an existing child list must never suppress backfill for the rest. Each
 * parent with no existing child rows and a non-zero total gets one synthetic
 * child with the deterministic `backfillPaymentUid`.
 */
function withPaymentChildren(payload: BackupPayload): BackupPayload {
  const existingJobs = Array.isArray(payload.data.job_payments)
    ? payload.data.job_payments
    : [];
  const existingLoans = Array.isArray(payload.data.loan_repayments)
    ? payload.data.loan_repayments
    : [];
  const paidJobs = new Set(
    existingJobs.map((row) => Number(row.job_id)).filter(Number.isFinite),
  );
  const paidLoans = new Set(
    existingLoans.map((row) => Number(row.loan_id)).filter(Number.isFinite),
  );
  const syntheticJobs = (payload.data.jobs ?? [])
    .filter(
      (row) =>
        typeof row.id === "number" &&
        Number(row.paid_cents ?? 0) > 0 &&
        !paidJobs.has(row.id),
    )
    .map((row) => ({
      uid: backfillPaymentUid(
        typeof row.uid === "string" && row.uid.length > 0
          ? row.uid
          : String(row.id),
      ),
      job_id: row.id,
      amount_cents: row.paid_cents,
      paid_date: row.job_date ?? row.created_at ?? "",
      created_at: row.created_at ?? row.job_date ?? "",
    }));
  const syntheticLoans = (payload.data.loans ?? [])
    .filter(
      (row) =>
        typeof row.id === "number" &&
        Number(row.repaid_cents ?? 0) > 0 &&
        !paidLoans.has(row.id),
    )
    .map((row) => ({
      uid: backfillPaymentUid(
        typeof row.uid === "string" && row.uid.length > 0
          ? row.uid
          : String(row.id),
      ),
      loan_id: row.id,
      amount_cents: row.repaid_cents,
      repaid_date: row.created_at ?? "",
      created_at: row.created_at ?? "",
    }));
  return {
    ...payload,
    data: {
      ...payload.data,
      job_payments: [...existingJobs, ...syntheticJobs],
      loan_repayments: [...existingLoans, ...syntheticLoans],
    },
  };
}

/**
 * Refuse a backup whose parent payment total disagrees with the sum of its
 * child rows. This catches a hand-edited or mixed archive where a parent says
 * 40,000 was paid while its children record 30,000: restoring it would let the
 * v27 triggers rewrite history to the child sum. Runs after per-parent
 * synthesis, so every old archive whose totals match passes.
 */
function validatePaymentChildSums(payload: BackupPayload): void {
  const jobSums = new Map<number, number>();
  for (const child of payload.data.job_payments ?? []) {
    const id = Number(child.job_id);
    const amount = Number(child.amount_cents ?? 0);
    jobSums.set(id, (jobSums.get(id) ?? 0) + amount);
  }
  for (const [index, parent] of (payload.data.jobs ?? []).entries()) {
    const id = Number(parent.id);
    const total = Number(parent.paid_cents ?? 0);
    const sum = jobSums.get(id) ?? 0;
    if (sum !== total) {
      // A plain localized label per record kind, never the English table
      // name: the refusal renders in the chosen language.
      throw new RefusalError("refusal.backupJobPaymentMismatch", {
        row: index + 1,
      });
    }
  }
  const loanSums = new Map<number, number>();
  for (const child of payload.data.loan_repayments ?? []) {
    const id = Number(child.loan_id);
    const amount = Number(child.amount_cents ?? 0);
    loanSums.set(id, (loanSums.get(id) ?? 0) + amount);
  }
  for (const [index, parent] of (payload.data.loans ?? []).entries()) {
    const id = Number(parent.id);
    const total = Number(parent.repaid_cents ?? 0);
    const sum = loanSums.get(id) ?? 0;
    if (sum !== total) {
      throw new RefusalError("refusal.backupLoanPaymentMismatch", {
        row: index + 1,
      });
    }
  }
}

function parseBackupJson(text: string): BackupPayload {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new RefusalError("refusal.backupNotJson");
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new RefusalError("refusal.backupCorrupt");
  }
  const obj = raw as Record<string, unknown>;
  if (obj.app !== BACKUP_APP) {
    throw new RefusalError("refusal.backupNotOurs");
  }
  if (typeof obj.version !== "number") {
    throw new RefusalError("refusal.backupCorrupt");
  }
  if (obj.version > BACKUP_FORMAT_VERSION) {
    throw new RefusalError("refusal.backupVersionNewer", {
      version: obj.version,
    });
  }
  if (typeof obj.exportedAt !== "string") {
    throw new RefusalError("refusal.backupCorrupt");
  }
  if (
    typeof obj.data !== "object" ||
    obj.data === null ||
    Array.isArray(obj.data)
  ) {
    throw new RefusalError("refusal.backupCorrupt");
  }
  let totalRows = 0;
  const missing: string[] = [];
  for (const table of BACKUP_TABLES) {
    const rows = (obj.data as Record<string, unknown>)[table];
    if (rows === undefined) {
      // D1(a): only an *older* format may leave a table out — the upgrade
      // fills those in. A current-format manifest must name every one, or
      // importing it would delete the live table it omits.
      //
      // `saved_filters` (schema v19) and `transfers` (schema v20) are the
      // exceptions (format still v5): the format number did not move, so a
      // genuine older v5 archive and a truncated current one look the same.
      // Each arrives empty rather than wiping anything — the other tables
      // stay strict, so a truncated file is still refused.
      if (
        obj.version === BACKUP_FORMAT_VERSION &&
        !ADDITIVE_TABLES.has(table)
      ) {
        missing.push(table);
      }
      continue;
    }
    if (!Array.isArray(rows)) {
      throw new RefusalError("refusal.backupCorruptTable", { table });
    }
    // A row is a flat SQLite record: an object whose values are text,
    // numbers or null. Anything else (a scalar row, a nested object, a
    // boolean) is a file this app did not write, and binding it into SQL
    // later would fail mid-restore instead of refusing here, untouched.
    for (const row of rows) {
      if (typeof row !== "object" || row === null || Array.isArray(row)) {
        throw new RefusalError("refusal.backupCorruptTable", { table });
      }
      for (const value of Object.values(row)) {
        if (
          value !== null &&
          typeof value !== "string" &&
          typeof value !== "number"
        ) {
          throw new RefusalError("refusal.backupCorruptTable", { table });
        }
      }
    }
    totalRows += rows.length;
    if (totalRows > MAX_BACKUP_ROWS) {
      throw new RefusalError("refusal.backupTooManyRowsInFile", {
        limit: MAX_BACKUP_ROWS.toLocaleString("en-US"),
      });
    }
  }
  if (missing.length > 0) {
    throw incompleteBackupError(missing);
  }
  const upgraded = withPaymentChildren(
    upgradeBackupData({
      app: obj.app,
      version: obj.version,
      exportedAt: obj.exportedAt,
      data: obj.data as Record<string, Row[]>,
    }),
  );
  // After the upgrade, so a v2 payload's absent `links` key is not mistaken for
  // "no validation needed" — and still before a single byte is written.
  validatePaymentChildSums(upgraded);
  validateLinks(upgraded);
  validateCentsColumns(upgraded);
  validateWaterRows(upgraded);
  validateVaultVerifier(upgraded);
  const trashItems = upgraded.data.trash_items ?? [];
  if (!Array.isArray(trashItems)) {
    throw new RefusalError("refusal.backupCorruptTable", {
      table: "trash_items",
    });
  }
  const ids = (table: string) =>
    new Set((upgraded.data[table] ?? []).map((row) => Number(row.id)));
  validateTrashPayload(trashItems, {
    photoIds: ids("photos"),
    liveEntities: new Map([
      ["note", ids("notes")],
      ["task", ids("tasks")],
      ["contact", ids("contacts")],
    ]),
    inboxRows: upgraded.data.inbox_items ?? [],
  });
  return upgraded;
}

/** Unzip + validate a backup file without touching the database. */
export function parseBackupZip(bytes: Uint8Array): ParsedBackup {
  if (bytes.byteLength > MAX_BACKUP_ARCHIVE_BYTES) {
    throw new RefusalError("refusal.backupArchiveTooBigInFile", {
      limit: MAX_BACKUP_ARCHIVE_BYTES.toLocaleString("en-US"),
    });
  }
  let entryCount = 0;
  let expandedBytes = 0;
  let photoCount = 0;
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(bytes, {
      filter: ({ name, originalSize }) => {
        entryCount += 1;
        if (entryCount > MAX_BACKUP_ENTRIES) {
          throw new RefusalError("refusal.backupTooManyEntries", {
            limit: MAX_BACKUP_ENTRIES,
          });
        }
        if (!Number.isSafeInteger(originalSize) || originalSize < 0) {
          throw new RefusalError("refusal.backupEntrySize");
        }
        expandedBytes += originalSize;
        if (expandedBytes > MAX_BACKUP_EXPANDED_BYTES) {
          throw new RefusalError("refusal.backupExpandedInFile", {
            limit: MAX_BACKUP_EXPANDED_BYTES.toLocaleString("en-US"),
          });
        }
        if (name === BACKUP_JSON_ENTRY) {
          // The expanded total above already bounds this entry; a declared size
          // is attacker-controlled anyway, so the real length is checked after
          // extraction.
          return true;
        }
        if (!name.startsWith(PHOTOS_ZIP_PREFIX)) return false;
        photoCount += 1;
        if (photoCount > MAX_BACKUP_PHOTOS) {
          throw new RefusalError("refusal.backupTooManyPhotosInFile", {
            limit: MAX_BACKUP_PHOTOS,
          });
        }
        if (originalSize > MAX_BACKUP_PHOTO_BYTES) {
          throw new RefusalError("refusal.backupPhotoTooBigInFile", {
            limit: MAX_BACKUP_PHOTO_BYTES,
          });
        }
        return true;
      },
    });
    // The declared sizes above are a cheap first pass only; this is the one
    // that counts real bytes.
    assertExpandedLimits(entries);
  } catch (error) {
    // A refusal raised by the filter above is already the user's sentence;
    // everything else is fflate's own decode error, which is not.
    if (error instanceof RefusalError) throw error;
    throw new RefusalError("refusal.backupNotOurs");
  }
  const manifest = entries[BACKUP_JSON_ENTRY];
  if (!manifest) {
    throw new RefusalError("refusal.backupNotOurs");
  }
  const payload = parseBackupJson(strFromU8(manifest));
  const photos: BackupPhotoEntry[] = [];
  for (const [name, content] of Object.entries(entries)) {
    if (name === BACKUP_JSON_ENTRY || !name.startsWith(PHOTOS_ZIP_PREFIX)) {
      continue;
    }
    photos.push({ path: name, bytes: content });
  }
  return { payload, photos };
}

export function summarizeBackup(parsed: ParsedBackup): BackupSummary {
  let rowCount = 0;
  for (const table of BACKUP_TABLES) {
    rowCount += parsed.payload.data[table]?.length ?? 0;
  }
  return {
    exportedAt: parsed.payload.exportedAt,
    tableCount: BACKUP_TABLES.length,
    rowCount,
    photoCount: parsed.photos.length,
  };
}

/**
 * Table and column names are interpolated into SQL (values are always bound
 * as `?`), and they come out of a user-supplied backup file — so they are
 * checked against a strict identifier grammar first. A name is a plain
 * `[A-Za-z_][A-Za-z0-9_]*`; anything else means the file is hostile or
 * corrupt, and import stops before a single byte is written.
 */
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

function requireIdentifier(name: string, kind: "table" | "column"): string {
  if (!IDENTIFIER.test(name)) {
    // The noun is part of the sentence, in every language: a `{kind}` param
    // would put the English word "table" or "column" inside a Burmese line.
    throw new RefusalError(
      kind === "table"
        ? "refusal.backupInvalidTableName"
        : "refusal.backupInvalidColumnName",
    );
  }
  return name;
}

function insertStatement(table: string, row: Row): BatchStatement {
  requireIdentifier(table, "table");
  const cols = Object.keys(row).map((c) => requireIdentifier(c, "column"));
  return {
    sql: `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
    params: cols.map((c) => row[c]),
  };
}

/**
 * Replace ALL current data with the backup's (destructive by design — the
 * UI confirms before calling). Photo files are written first: savePhoto
 * re-hashes bytes content-addressed, so a tampered zip entry lands at its
 * real hash path and the row is re-pointed there — the DB can never reference
 * a file that does not exist. Then one batch deletes every table and inserts
 * the imported rows; FK is off only around that batch (table order is then
 * irrelevant) and restored in a finally, so a failed import rolls back and
 * never leaves the connection in FK-off mode.
 *
 * `lease` is the import exclusion window's lease (E5): every write below
 * carries it, so while the window is open no OTHER writer — a quick capture,
 * a gallery save — can commit behind the safety copy's snapshot. The window
 * itself is claimed and released by [`createBackupRepo`]'s `importBackup`,
 * which spans this whole function. Test drivers without the lease methods
 * pass `undefined` and have no barrier to cross.
 */
export async function applyBackup(
  driver: DataDriver,
  parsed: ParsedBackup,
  lease?: number,
): Promise<BackupApplyResult> {
  const oldPaths = (
    await driver.query<{ rel_path: string }>("SELECT rel_path FROM photos")
  ).map((row) => row.rel_path);
  // Membership, not a scan (review P3-28). oldPaths.includes inside the per-photo
  // loop was O(photos * paths): a 5000-photo library spent 25M string
  // comparisons on an import that then did nothing with the answer. Both loops
  // below only ever ask whether a path was already there.
  const oldPathSet = new Set(oldPaths);

  const byPath = new Map(parsed.photos.map((p) => [p.path, p]));
  let rows = 0;
  let photoCount = 0;
  const kept = new Set<string>();
  // Photo rows are copied before any path is re-pointed, so a tampered entry
  // never mutates the caller's parsed payload (the UI still holds it for a
  // retry after a failed import).
  const photoRows: Row[] = (parsed.payload.data.photos ?? []).map((r) => ({
    ...r,
  }));
  const created = new Set<string>();
  try {
    for (const row of photoRows) {
      const relPath = row.rel_path as string;
      const ext = row.ext as string;
      const entry = byPath.get(relPath);
      if (!entry) {
        throw new RefusalError("refusal.backupMissingPhotoFile");
      }
      const saved = await driver.savePhoto(entry.bytes, ext, lease);
      if (!oldPathSet.has(saved)) created.add(saved);
      // Backup metadata is untrusted; derive every content field from the
      // bytes even when the stored path already matches.
      row.rel_path = saved;
      // The path the host just built is content-addressed, so it already
      // carries the digest; hashing the same megabytes again doubled the
      // restore cost. Never trust the name blindly —
      // a path that does not parse falls back to hashing the bytes.
      row.sha256 =
        digestFromPhotoPath(saved) ?? (await sha256HexBytes(entry.bytes));
      row.size_bytes = entry.bytes.length;
      kept.add(saved);
      photoCount++;
    }

    const data: Record<string, Row[]> = {
      ...parsed.payload.data,
      photos: photoRows,
      // Decision 1's import half: a backup written before this filter existed
      // may still carry an app PIN. It is dropped here, so the DELETE above
      // (which spares this device's own device-local rows) cannot be undone by
      // the rows that follow it.
      settings: (parsed.payload.data.settings ?? []).filter(
        (row) => !isDeviceLocalSetting(row),
      ),
    };

    await driver.execute("PRAGMA foreign_keys = OFF", undefined, lease);
    try {
      // The spare list for the settings replacement below: the exact
      // device-local keys AND every device-local prefix (the §7.2 counter
      // floors), built from the same constants `isDeviceLocalSetting`
      // reads so the two borders cannot drift apart. Sparing only the
      // exact keys deleted every `pairing_counter.*` row on restore —
      // a restored phone then minted counters its desktop refused as
      // replays forever, and a restored desktop lost its replay floor.
      // GLOB, not LIKE: `_` is literal in GLOB (a LIKE wildcard), so no
      // ESCAPE clause is needed and the SQL stays punctuation-free.
      const sparePrefixes = DEVICE_LOCAL_SETTING_PREFIXES.map(
        (prefix) => `${prefix}*`,
      );
      const statements: BatchStatement[] = BACKUP_TABLES.map((table) =>
        table === "settings"
          ? {
              // §10.3: the replacement spares this device's device-local rows,
              // so the app PIN it already has survives the restore. Without the
              // guard the DELETE would take the PIN with it — and the payload
              // is not allowed to bring a replacement.
              sql: `DELETE FROM settings WHERE key NOT IN (${DEVICE_LOCAL_SETTING_KEYS.map(
                () => "?",
              ).join(", ")})${sparePrefixes
                .map(() => " AND key NOT GLOB ?")
                .join("")}`,
              params: [...DEVICE_LOCAL_SETTING_KEYS, ...sparePrefixes],
            }
          : { sql: `DELETE FROM ${table}` },
      );
      for (const table of BACKUP_TABLES) {
        for (const row of data[table] ?? []) {
          statements.push(insertStatement(table, row));
          rows++;
        }
      }
      // Referential integrity check INSIDE the batch transaction (review
      // P3-5): the payload was parsed, not produced by this app, and the
      // batch runs FK-off — a hand-crafted file could otherwise commit rows
      // whose parent row does not exist, which every later read then trips
      // over. `pragma_foreign_key_check` reports those rows even with
      // enforcement off, and this canary turns any report into a statement
      // failure — which rolls the whole batch back (DELETEs included), so a
      // refused import leaves the pre-import data exactly as it was.
      //
      // The failure is recognized by its statement index — the canary is
      // always the last statement — and rephrased here: the raw SQLite text
      // ("NOT NULL constraint failed…") would say nothing the user can act
      // on, and a failure at any OTHER index keeps its own message.
      // §10.1 (close-out decision 2): a restore starts a NEW data line. The
      // generation bump and the old line's bookkeeping are statements of this
      // same batch, so they commit with the rows they describe — a restore that
      // committed without them would leave §10.2's guard unable to fire, and
      // cursors, stamps and an outbox pointing at rows that no longer exist.
      statements.push(...restoreStatements());
      const canary = statements.length;
      statements.push({
        sql: "INSERT INTO settings (key, value) SELECT 'import-fk-check', NULL WHERE EXISTS (SELECT 1 FROM pragma_foreign_key_check)",
      });
      try {
        await driver.batch(statements, lease);
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        const failed = /batch statement (\d+) failed/.exec(text);
        if (failed !== null && Number(failed[1]) === canary) {
          throw new RefusalError("refusal.backupReferential");
        }
        throw error;
      }
    } finally {
      await driver
        .execute("PRAGMA foreign_keys = ON", undefined, lease)
        .catch(() => {
          // Best-effort: FK restore failing (e.g. the connection died during
          // the batch) is logged here but must not mask the batch error — or
          // the import success — the caller needs to see, and must not leave
          // the session silently FK-off. Swallowing it in `.catch` keeps the
          // original rejection from `batch` propagating out of this `finally`.
          console.error(
            "[backup] failed to restore foreign_keys = ON after import",
          );
        });
    }
  } catch (error) {
    for (const path of created)
      await driver.deletePhoto(path, lease).catch(() => undefined);
    throw error;
  }

  // Files the imported backup no longer references are orphans now — they
  // are deleted only after the batch committed, so a failed import always
  // leaves rows and files consistent. A failed unlink is ignored: an orphan
  // file is harmless and must not mask a successful import.
  //
  // The residual window this does NOT cover: if the process dies between
  // `savePhoto` above and the committed batch, the files written so far stay
  // on disk with no row pointing at them. Caught failures are cleaned up
  // above; a crash is cleaned up by the startup orphan-photo sweep in Rust
  // (FixWave Session 3), so the archive path stays bounded.
  for (const path of oldPaths) {
    if (kept.has(path)) continue;
    await driver.deletePhoto(path, lease).catch(() => undefined);
  }
  return { tables: BACKUP_TABLES.length, rows, photos: photoCount };
}

/**
 * The zip archive inside whatever the user picked.
 *
 * Unencrypted input is returned untouched, so its behaviour is byte-for-byte
 * what it always was. Encrypted input is size-bounded first, then opened with
 * the password; a refusal here happens before any database or photo write, so
 * a wrong password leaves the workspace exactly as it was.
 */
async function innerArchive(
  bytes: Uint8Array,
  password?: string,
): Promise<Uint8Array> {
  if (!isEncryptedBackup(bytes)) return bytes;
  if (exceedsEncryptedBackupCap(bytes.byteLength)) {
    throw new RefusalError("refusal.backupEncryptedTooBig", {
      limit: MAX_ENCRYPTED_BACKUP_BYTES.toLocaleString("en-US"),
    });
  }
  if (password === undefined || password === "") {
    throw new RefusalError("refusal.backupPasswordRequired");
  }
  return openBackupContainer(bytes, password);
}

/**
 * Lifecycle hooks the composition root attaches to the backup repo (J5).
 *
 * `onBeforeImport` runs at the top of `importBackup`, before the first
 * write — the moment old in-memory state must stop being trusted, whichever
 * caller runs the import.
 */
export interface BackupRepoHooks {
  /**
   * Called before an import replaces every table. `app.ts` uses this to
   * `vaultRepo.lockVault()`: the vault's derived-`CryptoKey` cache belongs
   * to rows that are about to be gone, and a key that survives the import
   * both decrypts nothing and answers a later open of a same-id imported
   * item with the OLD salt's key — a false "wrong password" (J5). Locking
   * here makes the invalidation unconditional, not a duty every import
   * caller must remember.
   */
  onBeforeImport?: () => void;
}

export function createBackupRepo(
  driver: DataDriver,
  hooks: BackupRepoHooks = {},
) {
  return {
    /**
     * Build the backup bytes (caller saves the file wherever it wants).
     *
     * With a password the archive is sealed in the container; without one the
     * bytes are the zip exactly as before. The photo buffers are dropped
     * before the seal, because encryption allocates a second copy of the same
     * library and both together are what the memory limits bound.
     */
    async exportBackup(password?: string): Promise<{
      bytes: Uint8Array;
      summary: BackupSummary;
      encrypted: boolean;
    }> {
      const parsed = await readBackupData(driver);
      const summary = summarizeBackup(parsed);
      const archive = await buildBackupZip(parsed.payload, parsed.photos);
      parsed.photos.length = 0;
      return {
        bytes:
          password === undefined
            ? archive
            : await sealBackupContainer(archive, password),
        summary,
        encrypted: password !== undefined,
      };
    },

    /**
     * Write the exported archive to the file the user picked (review P1-1).
     *
     * The write goes through Rust rather than `@tauri-apps/plugin-fs`: the fs
     * capability granted no accessible paths, so `writeFile` threw
     * `PathForbidden` for every destination and backup export was dead on
     * every platform. The path is where the native save dialog returned it;
     * Rust does not re-validate it against an app-owned root, which is the
     * documented renderer-trust decision in `docs/RELEASE.md` ("Renderer trust
     * boundary"). No filesystem permission is granted to the
     * webview at all.
     */
    async saveBackupFile(path: string, bytes: Uint8Array): Promise<void> {
      await driver.saveBackupFile(path, bytes);
    },

    /**
     * Copy the current database + photo library before an import destroys them
     * and return the folder.
     *
     * Called by the import confirm step, whose whole contract is that a
     * failure here cancels the import: the copy is not a convenience, it is the
     * undo. `label` is a timestamp; Rust sanitizes it and composes the path, so
     * this cannot be pointed at an arbitrary directory.
     *
     * Note what this does beyond copying (J7): Rust opens the import exclusion
     * window — every ordinary writer in the session is refused until the
     * window's lease is released. The import flow owns that window and closes
     * it on both success and failure; nothing else may call this.
     */
    async saveSafetyCopy(label: string): Promise<string> {
      return driver.safetyBackupCopy(label);
    },

    /** Safety copies on disk, newest first (FixWave Session 3). */
    async listSafetyCopies() {
      return (await driver.safetyCopiesList?.()) ?? [];
    },

    /** Delete one safety copy folder by name. */
    async deleteSafetyCopy(name: string): Promise<void> {
      await driver.safetyCopyDelete?.(name);
    },

    /**
     * Parse + validate without touching the DB (for the confirm step).
     *
     * Detection is by magic bytes. An encrypted file is bounded on its sealed
     * size, opened with `password`, and only then handed to the same zip
     * parser the unencrypted path has always used — so the archive, expanded,
     * entry, manifest, photo and row limits all apply to the authenticated
     * plaintext. `inner` is the archive to import; keeping it here means the
     * confirmed step needs no second password.
     */
    async inspectBackup(
      bytes: Uint8Array,
      password?: string,
    ): Promise<{
      parsed: ParsedBackup;
      summary: BackupSummary;
      inner: Uint8Array;
    }> {
      const inner = await innerArchive(bytes, password);
      const parsed = parseBackupZip(inner);
      return { parsed, summary: summarizeBackup(parsed), inner };
    },

    /**
     * Parse + validate + apply (the confirmed import). `bytes` is the archive
     * `inspectBackup` returned, so the password is not needed twice and the
     * bytes that get validated are exactly the bytes that get written.
     */
    async importBackup(bytes: Uint8Array): Promise<BackupApplyResult> {
      // Old in-memory state dies here, before the first write (J5): the
      // vault's key cache (via the composition root's hook) belongs to the
      // rows this import replaces, and every caller of importBackup gets
      // that guarantee — not only SettingsPage's confirm step.
      hooks.onBeforeImport?.();
      // The import exclusion window (E5): claim it BEFORE the first write so
      // every write below carries the lease, and release it in `finally` so
      // the window closes whether the import commits, fails, or throws while
      // parsing. When the safety copy already opened the window, this
      // attaches to the SAME lease — one window from the snapshot boundary
      // through FK restore. `undefined` on test drivers without the lease
      // methods: they have no barrier to hold.
      const lease = await driver.beginImportLease?.();
      try {
        return await applyBackup(driver, parseBackupZip(bytes), lease);
      } finally {
        if (lease !== undefined) {
          await driver.endImportLease?.(lease)?.catch(() => undefined);
        }
      }
    },
  };
}
