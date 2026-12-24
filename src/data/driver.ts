// The single Tauri data driver: every feature library talks to this
// driver, and the driver is the only place that calls Tauri IPC. The UI never
// touches the DB directly. `db_batch` is the multi-statement write path
// (committed as one transaction inside Rust); `begin`/`commit`/`rollback`
// exist only for short critical sections — but "short" is a discipline, not a
// property of this layer (D2(2)): each is an IPC round trip, and the webview
// can run unrelated code between them. A manual transaction is a
// single-owner critical section — at most one open at a time, awaiting
// nothing outside this driver while it is held.

import { invoke } from "@tauri-apps/api/core";
import type { Locale } from "../lib/i18n.ts";
import type { OcrPlatformStatus, OcrRead } from "../lib/ocr.ts";

/**
 * Request-header names shared with `src-tauri/src/commands.rs`. The Rust side
 * reads them through `tauri::ipc::Request::headers`; `ipc.test.ts` pins the two
 * copies together, because nothing else can: a typo here would only surface as
 * a "missing header" error on a user's machine.
 */
export const PHOTO_EXT_HEADER = "x-photo-ext";
export const PHOTO_SOURCE_HEADER = "x-photo-source";
/**
 * Carries the import lease on the RAW photo writers (E5). A raw body IS the
 * whole request, so these commands have no argument channel for the lease —
 * same reason the metadata beside it rides in a header. Absent means "an
 * ordinary app write", which Rust refuses while an import or a factory reset
 * owns the data. Pinned against `commands.rs` by `ipc.test.ts`.
 */
export const PHOTO_LEASE_HEADER = "x-import-lease";
export const BACKUP_PATH_HEADER = "x-backup-path";
export const EXPORT_PATH_HEADER = "x-export-path";

/**
 * Percent-encode a path so it can travel as a header value (review P1-1).
 *
 * A raw request body IS the whole request, so the backup destination has no
 * argument channel and must ride in a header — but header values must be
 * visible ASCII, and a path the user picked in the native save dialog need not
 * be (`C:\Users\小明\backup.zip`). Every byte outside `0x21..=0x7e`
 * (printable ASCII minus the space), plus `%` itself, becomes `%XX`, which is
 * unambiguous because a literal `%` in the name is escaped too.
 *
 * Space is escaped deliberately, not merely tolerated (J2): Fetch's `Headers`
 * normalization strips leading and trailing whitespace from a value, so a
 * space travelling raw at either end of the path would be silently deleted —
 * the backup would land at a different path than the one the user picked, with
 * no error anywhere. `decode_header_path` in Rust is the only decoder;
 * `ipc.test.ts` pins the header name and this function against it, and decodes
 * through a real `Headers` instance to prove the value survives the transport.
 */
export function encodeHeaderPath(path: string): string {
  let out = "";
  for (const byte of new TextEncoder().encode(path)) {
    if (byte >= 0x21 && byte <= 0x7e && byte !== 0x25) {
      out += String.fromCharCode(byte);
    } else {
      out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
    }
  }
  return out;
}

/**
 * Validate the photo extension before it is put in a request header (J2).
 *
 * The photo headers are the two that Rust reads RAW — `header_str` in
 * `commands.rs`, no percent-decoding — so they cannot ride percent-encoded the
 * way a path does; the value must already be exactly what Rust should see.
 * Fetch's `Headers` would otherwise act first: it stringifies a non-string and
 * strips leading/trailing whitespace, so a sloppy caller would silently write
 * `photo.png` for an extension it asked to be ` png ` — and a non-Latin-1
 * value would surface as a `TypeError` thrown from inside the platform, not
 * from here. Mirrors Rust's `is_valid_ext` (`photos.rs`): 1..=8 ASCII
 * alphanumeric bytes; lowercased, because `save_photo` lowercases before it
 * composes the path.
 */
function photoExtHeader(ext: string): string {
  if (typeof ext !== "string" || !/^[A-Za-z0-9]{1,8}$/.test(ext)) {
    throw new Error(`invalid photo extension: ${JSON.stringify(ext)}`);
  }
  return ext.toLowerCase();
}

/**
 * Validate the source photo's relative path before it is put in a request
 * header (J2). Same reasoning as [`photoExtHeader`]: Rust reads this header
 * raw and validates the path itself against the strict
 * `photos/<yyyy>/<mm>/<hash>.<ext>` grammar (`validate_rel_path`), so the
 * header's job here is narrower — every byte must be printable ASCII with no
 * whitespace anywhere, which is exactly what `Headers` would otherwise strip
 * or reject. A path that passes here can still be refused by Rust; it cannot
 * be silently altered in transport.
 */
function photoSourceHeader(sourceRelPath: string): string {
  if (
    typeof sourceRelPath !== "string" ||
    !/^[\x21-\x7e]+$/.test(sourceRelPath)
  ) {
    throw new Error(
      `invalid photo source path: ${JSON.stringify(sourceRelPath)}`,
    );
  }
  return sourceRelPath;
}

/**
 * A base64 reply from the batch thumbnail read, decoded to bytes.
 *
 * `atob` is the WebView's own decoder; `node --test` has had it as a global
 * since Node 16, so the same helper runs in both places.
 */
function base64ToBytes(encoded: string): Uint8Array {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/** One result row: column name -> JSON value (blob -> array of byte numbers). */
export type Row = Record<string, unknown>;

/** Rows are plain interfaces — no index signature required. */
export type Queryable = object;

export interface ExecuteOutcome {
  rowsAffected: number;
  lastInsertRowid: number;
}

export interface BatchStatement {
  sql: string;
  params?: unknown[];
}

/**
 * The pairing window's state (§11.5). `endpoint` is the `host:port` the offer's
 * QR carries. `peerPublicKey`/`peerFingerprint` appear once a code-confirmed
 * rendezvous **staged** a candidate in THIS window (§11.1, §11.2) — public key
 * material only, never a secret. `peerHelloReceived` turns true when a sealed
 * hello from that candidate has been opened: the proof of key possession the
 * panel requires before it offers Trust. The pin is written only on Trust.
 */
export interface PairingListenerInfo {
  running: boolean;
  port: number | null;
  endpoint: string | null;
  publicKey: string | null;
  fingerprint: string | null;
  peerDeviceId: string | null;
  peerPublicKey: string | null;
  peerFingerprint: string | null;
  peerHelloReceived: boolean;
  /** §11.1: wrong guesses burned on this window's code (wave 2, N3). */
  offerAttempts: number;
  /** §11.1: the single-use code has been redeemed, so it is spent (N3). */
  offerRedeemed: boolean;
  /**
   * §9.1: the staged upload's state in this window — `receiving`, `staged`,
   * `applying`, `applied` or `failed`; `null` until the phone sends a batch.
   */
  uploadState: string | null;
  /** Ops staged so far (or applied, once the state is terminal). */
  uploadOps: number;
  /** Of the staged ops, how many the apply inserted as new records. */
  uploadInserted: number | null;
  /** Of the staged ops, how many this device already held (§7.2 no-ops). */
  uploadAlreadyKnown: number | null;
  /** Why the apply failed, in the apply's own words. */
  uploadNote: string | null;
  /**
   * §6: the staged push's state in this window — `receiving`, `staged`,
   * `applying`, `applied` or `failed`; `null` until the phone pushes an op.
   */
  syncState: string | null;
  /** Ops the phone pushed: staged so far, or applied once terminal. */
  syncOps: number;
  /** `sync-applied`: the highest own seq the phone says it applied (§6.5). */
  syncApplied: number | null;
  /** Why the sync apply failed, in the apply's own words. */
  syncNote: string | null;
  note: string | null;
}

/** This device's own pairing facts. The public key and fingerprint are public. */
/** Where Rust's boot stands (F13); mirrors the Rust `BootStatus`. */
export interface BootStatus {
  state: "pending" | "ready" | "failed";
  error: string | null;
  /** True for Android key loss: the shell shows the fail-closed screen. */
  keyLost: boolean;
}

/** One safety copy folder as Settings lists it. */
export interface SafetyCopyInfo {
  name: string;
  sizeBytes: number;
  modifiedMs: number;
}

/** All data tables plus photo rows, read in one Rust read transaction. */
export interface BackupSnapshot {
  tables: Record<string, Row[]>;
  photos: { rel_path: string; size_bytes: number }[];
}

export interface PairingLocalInfo {
  deviceId: string;
  generation: number;
  schemaVersion: number;
  protocolVersion: number;
  publicKey: string;
  fingerprint: string;
}

/** A pin the window is opened with, when the peer has paired before (§11.2). */
export interface PairingPeerPin {
  deviceId: string;
  publicKey: string;
  generation: number;
  revoked?: boolean;
}

/**
 * The desktop's authoritative facts after the phone's sealed handshake
 * (§11.6.1). `desktopPublicKey` is the offer's key — the one the ack was
 * authenticated under — and `generation` is the desktop's data line, which the
 * phone adopts rather than choosing (Option A, §10.2).
 */
export interface PhonePairResult {
  desktopDeviceId: string;
  desktopPublicKey: string;
  desktopFingerprint: string;
  pairingId: string;
  generation: number;
  schemaVersion: number;
  protocolVersion: number;
}

/** The parts of a scanned offer the phone's wire step acts on (§11.1). */
export interface PairingPhoneInput {
  /** The offer's `host:port` — the only address the client will dial. */
  endpoint: string;
  pairingId: string;
  /** The desktop's long-term public key, hex. */
  publicKey: string;
  /** The six digits from the desktop's screen. */
  code: string;
}

/**
 * The pinned desktop a snapshot pull is for (§8.4).
 *
 * The endpoint came from the offer; the key, the pairing id and the data line
 * are the pin, read in Rust out of `sync_peers` — never supplied here. A pull
 * that names a desktop this phone has not pinned is refused before a socket
 * exists (§11.2).
 */
export interface SnapshotPullInput {
  endpoint: string;
  desktopDeviceId: string;
}

/**
 * One batch of the §8.4 snapshot, opened by Rust and **not yet validated**:
 * `ops` and `tombstones` are the desktop's own document, narrowed by the sync
 * store's validator before a single statement is built. A batch that fails
 * that validation writes nothing.
 */
export interface SnapshotBatchResult {
  /** The pairing the batch belongs to; the store refuses another (§11.4). */
  pairingId: string;
  batch: number;
  total: number;
  ops: unknown[];
  tombstones: unknown[];
}

/**
 * The desktop's verdict on this phone's §9.1 upload, as its sealed reply
 * reported it: `pending` until the desktop panel's apply decides, then
 * `uploaded` with the counts, or `failed` with the apply's reason.
 */
export interface UploadStatusResult {
  state: string;
  inserted: number;
  alreadyKnown: number;
  message: string | null;
}

/**
 * The staged upload the desktop panel applies (§9.1): the pairing it belongs
 * to and every op the phone committed, as wire documents — unvalidated here,
 * because validation is the apply's §3.4 step.
 */
export interface UploadTakeResult {
  pairingId: string;
  ops: unknown[];
}

/**
 * What the panel's apply decided (§9.1): either the counts of a committed
 * transaction (`error: null`), or the failure's reason (counts `null`).
 */
export interface UploadOutcomeInput {
  inserted: number | null;
  alreadyKnown: number | null;
  error: string | null;
}

/**
 * One batch of the desktop's own operations after `afterSeq` (§6.3), opened by
 * Rust and **not yet validated**: `ops` are the sender's outbox documents,
 * which the engine validates before it writes anything (§7.7).
 */
export interface SyncBatchResult {
  pairingId: string;
  batch: number;
  total: number;
  ops: unknown[];
}

/**
 * The desktop's verdict on this phone's push (§6, §7): `pending` until its
 * engine decides, then `applied` with the highest seq it applied, or `failed`
 * with the engine's own reason.
 */
export interface SyncStatusResult {
  state: string;
  throughSeq: number;
  message: string | null;
}

/** The staged push the desktop panel applies: the operations as documents. */
export interface SyncTakeResult {
  ops: unknown[];
}

/**
 * What the panel's engine decided about a staged push: the highest seq it
 * applied, or the refusal's own words — exactly one of the two.
 */
export interface SyncOutcomeInput {
  appliedThrough: number | null;
  error: string | null;
}

/**
 * What the panel asks the listener for when it opens (§11.1, §11.5).
 * `pairingId` is required: it is the envelope's HKDF salt, so a window cannot
 * open without one (§11.6.1, N9).
 */
export interface PairingOpenInput {
  pairingId: string;
  /** The single-use code; `null` opens a window for a pinned peer only. */
  offerCode: string | null;
  /** Unix epoch milliseconds, when a code is offered. */
  offerExpiresAt: number | null;
  peer: PairingPeerPin | null;
  lastCounter?: number;
}

/** The full driver surface — implemented by Tauri IPC and by test mocks. */
export interface DataDriver {
  query<T extends Queryable>(sql: string, params?: unknown[]): Promise<T[]>;
  /**
   * One write. `lease` is the import exclusion window's lease (E5): while a
   * window is open only calls carrying it reach the database — ordinary
   * callers, quick capture above all, are refused in Rust. It is `undefined`
   * in ordinary operation, which is what every non-import call passes.
   */
  execute(
    sql: string,
    params?: unknown[],
    lease?: number,
  ): Promise<ExecuteOutcome>;
  /** Multi-statement write; `lease` as in [`DataDriver.execute`]. */
  batch(statements: BatchStatement[], lease?: number): Promise<void>;
  /**
   * Open a manual transaction on the one session-wide connection flag; at
   * most one caller may hold it (D2(2)).
   *
   * Each of `begin`/`commit`/`rollback` is a separate IPC round trip, and IPC
   * interleaves: the webview can — in React, routinely will — run unrelated
   * code between them, including another write that lands inside this
   * transaction by accident, or a second `begin` that fails in Rust while the
   * first caller still believes it owns the flag. "Never held across awaits"
   * cannot be enforced from this layer, so it is stated here as a contract on
   * callers instead: while a transaction is open, await nothing but this
   * driver. [`DataDriver.resetTxn`] is the break-glass escape.
   */
  begin(): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
  /**
   * Break-glass for when `commit` AND `rollback` both failed (e.g., the
   * connection died) and the stuck flag would block every future `batch`.
   *
   * Since E12 this is NOT "clear the flag without touching the DB": Rust runs
   * `db::reconcile_open_txn` under the connection lock — a real ROLLBACK of
   * whatever the dead transaction left open — and only clears `txn_open` once
   * that succeeds. If the rollback fails the call REFUSES and the flag stays
   * set: clearing it while a transaction may still be open would let the next
   * `db_batch` commit over a half-dead one. When it succeeds the uncommitted
   * rows are gone; the caller re-reads and reconciles state.
   */
  resetTxn(): Promise<void>;
  /**
   * Photo bytes cross the IPC boundary as RAW payloads: the
   * request body IS the bytes, so the metadata the Rust side needs travels in
   * request headers, and a read resolves to an `ArrayBuffer` — never a JSON
   * array of byte numbers. Those two headers are validated here (J2) before
   * `Headers` can coerce or strip them — Rust reads them raw, so what the
   * platform silently changed could never be undone downstream.
   */
  /**
   * Save photo bytes; `lease` as in [`DataDriver.execute`] — the lease rides
   * in a header because a raw body is the whole request (E5).
   *
   * Rejects when `ext` is not 1..=8 ASCII alphanumeric characters (the exact
   * shape Rust's `is_valid_ext` accepts), rather than letting `Headers`
   * stringify or trim it first.
   */
  savePhoto(bytes: Uint8Array, ext: string, lease?: number): Promise<string>;
  readPhoto(relPath: string): Promise<Uint8Array>;
  /**
   * The thumbnail of a photo, addressed by the SOURCE photo's path — the
   * thumbnail path itself is derived in Rust and never built here. Rejects
   * when no thumbnail is stored yet, which the caller treats as "generate
   * one and `savePhotoThumb` it".
   */
  readPhotoThumb(sourceRelPath: string): Promise<Uint8Array>;
  /**
   * Many thumbnails in one round trip (audit M8), aligned with the input: an
   * entry is `undefined` when no thumbnail is stored for that path. Optional
   * so a test double that answers only the single read still works; the
   * gallery falls back to one read per photo when it is absent.
   */
  readPhotoThumbs?(
    sourceRelPaths: readonly string[],
  ): Promise<(Uint8Array | undefined)[]>;
  /**
   * Save a thumbnail, addressed by the SOURCE photo's relative path.
   *
   * Rejects when `sourceRelPath` is not a whitespace-free printable-ASCII
   * string (J2) — Rust re-validates the path itself against the full
   * `photos/...` grammar, but nothing downstream could repair a value `Headers`
   * had already stripped in transit.
   */
  savePhotoThumb(
    sourceRelPath: string,
    bytes: Uint8Array,
    lease?: number,
  ): Promise<string>;
  /** Delete a photo; `lease` as in [`DataDriver.execute`] (E5). */
  deletePhoto(relPath: string, lease?: number): Promise<void>;
  /**
   * What text reader this device has, and which languages it can read.
   *
   * Optional so a test double that never reads a page leaves it out — the UI
   * then offers no reading button and says plainly that reading is unavailable.
   */
  ocrStatus?(): Promise<OcrPlatformStatus>;
  /**
   * Read the words from one page image with the device's own reader.
   *
   * The bytes travel as a raw body over IPC, like `savePhoto`, because a page
   * can be up to 25 MiB. Nothing is written: the caller stores what it gets.
   */
  ocrRecognize?(bytes: Uint8Array): Promise<OcrRead>;
  /**
   * Write the DB encryption key to a file the user chose
   *
   * Deliberately takes a path and returns nothing: Rust reads the key from the
   * credential store, writes it, and drops it, so the plaintext master key
   * never crosses into the webview. The driver used to have an `exportDbKey`
   * that returned it, where it lived in React state and could be pushed onto
   * the system clipboard — which outlives the app and is readable by every
   * other program on the machine.
   */
  saveDbKeyFile(path: string): Promise<void>;
  /**
   * Write the backup archive to a file the user chose (review P1-1).
   *
   * Deliberately *not* a plugin-fs write. `fs:write-files` grants every write
   * command on every path with no accessible-path scope configured, which made
   * the webview's file-write privilege far wider than this one operation needs
   * — and, with no `allow` entry in the capability, actually made every call
   * fail, so backup export never worked. Rust does the write here instead; the
   * bytes go as a raw body and the (ASCII-encoded) destination in a header.
   */
  saveBackupFile(path: string, bytes: Uint8Array): Promise<void>;
  saveExportFile(path: string, bytes: Uint8Array): Promise<void>;
  /**
   * Copy the encrypted database and the photo library into a new folder under
   * app-data, and return that folder.
   *
   * The destination is composed in Rust from `label` (a timestamp, sanitized
   * there) — not passed in as a path — because this copy must not be
   * redirectable. A copy is not an archive: the database file is already
   * encrypted, so this needs no password and cannot leak plaintext.
   *
   * Side effect the name hides (J7): this OPENS THE IMPORT EXCLUSION WINDOW.
   * The copy runs under `Phase::Importing`, and for its whole duration every
   * ordinary writer — quick capture, a reminder ticking over, anything not
   * carrying the window's lease — is refused in Rust, session-wide. That is
   * deliberate: the undo copy must not race a write. But a caller must know
   * the lock exists before it awaits this, and must release the lease on every
   * path out, including failure.
   */
  safetyBackupCopy(label: string): Promise<string>;
  /**
   * FixWave Session 3: read every backup table plus the photo rows inside one
   * Rust read transaction under the connection lock, so an export is a
   * consistent snapshot. Optional for SQL-only test harnesses, which fall
   * back to the per-table queries.
   */
  backupSnapshot?(tables: string[]): Promise<BackupSnapshot>;
  /** List safety copies on disk, newest first. */
  safetyCopiesList?(): Promise<SafetyCopyInfo[]>;
  /** Delete one safety copy folder by name. */
  safetyCopyDelete?(name: string): Promise<void>;
  /**
   * Claim (or attach to) the import exclusion window and return its lease
   * (E5). The window opens at the safety copy; this returns the SAME lease
   * when it is already open, so one window spans the snapshot boundary
   * through FK restore.
   *
   * Optional on the interface deliberately: only the import flow needs it,
   * so the test drivers that never import leave it out and the call site
   * uses `?.()`. The production driver always implements it; the returned
   * lease is threaded into the write calls and handed to `endImportLease`
   * when the import finishes or fails.
   */
  beginImportLease?(): Promise<number>;
  /**
   * Release the import window. A late or foreign lease is refused in Rust —
   * it can never open the door for someone else's write.
   */
  endImportLease?(lease: number): Promise<void>;
  /**
   * Publish the close-to-tray toggle to the window-close handler (D1).
   *
   * That handler runs on the event loop, where the database connection must
   * not be touched: `db_batch` holds its mutex for a whole import batch, and
   * `backup_safety_copy` across its checkpoint and file copy, so reading the
   * setting there could freeze the close for the duration. Rust keeps the
   * decision in memory instead — seeded at boot, republished at the end of an
   * import, and republished by this call whenever the toggle is written.
   *
   * Optional like the import lease: only the settings path needs it, and the
   * drivers that never touch the toggle leave it out.
   */
  syncCloseToTray?(enabled: boolean): Promise<void>;
  /**
   * Publish the paired-phone reachability toggle to the window-close
   * handler (durable pairing).
   *
   * Hiding the window to tray must know whether the paired phone may stay
   * connected while the app runs, and the handler runs on the event loop —
   * so Rust keeps this decision in memory exactly like the close-to-tray
   * one: seeded at boot, republished at the end of an import, and
   * republished by this call whenever the toggle is written.
   *
   * Optional like the import lease: only the settings path needs it.
   */
  syncPairedReachable?(enabled: boolean): Promise<void>;
  /**
   * Publish the interface language to Rust (D7).
   *
   * The tray menu and the boot-failure dialogs are built before this renderer
   * can answer anything — and the dialogs run exactly when the database could
   * not be opened — so they read the language from a marker instead of the
   * catalogue. Called at boot and on every language switch.
   *
   * Optional like the import lease: only the two locale call sites need it.
   */
  uiLocaleSet?(locale: Locale): Promise<void>;
  /**
   * Read where Rust's boot stands (F13): `"pending"` while it is still
   * running, `"ready"` once the database is open and managed, or `"failed"`
   * with the recorded cause.
   *
   * The shell waits out `"pending"` before its first read — the WebView can
   * be live half a second before the database key is even unwrapped, and a
   * read issued in that window fails with "state not managed" — and its
   * error screen shows the recorded cause when boot is the thing that
   * failed, instead of its own first failed query's symptom.
   *
   * Optional like the locale call: only the shell's boot path needs it.
   */
  bootStatus?(): Promise<BootStatus>;
  /**
   * Ask Rust to run boot again from the renderer's error screen (F13) — the
   * same retry the boot-failure dialog's Retry button runs, reachable on the
   * phone where that dialog is not the surface the user gets.
   */
  bootRetry?(): Promise<void>;
}

/**
 * The pairing window's four commands, kept apart from [`DataDriver`] because a
 * SQL-only test harness has no socket to open: the panel's own
 * [`PairingTransport`](../lib/sync/pairingPanel.ts) is the narrow contract, and
 * the production driver is the one object that satisfies both.
 */
/**
 * The pairing identity's state, for the re-pair recovery (§11.2, §11.4; N2).
 * Reads only — nothing here mints or deletes a key.
 */
export interface PairingIdentityStatus {
  /** Whether a keypair is stored and readable right now. */
  present: boolean;
  publicKey: string | null;
  fingerprint: string | null;
  /** Missing over an existing pin, or unopenable: the confirmed replacement fixes it. */
  needsRePair: boolean;
  /** The stored identity exists but the platform key store can no longer open it. */
  lost: boolean;
  /** `sync_state.re_pair_required` as stored. */
  rePairRequired: boolean;
  /** Why the identity is unusable, in the words the panel shows. */
  note: string | null;
}

export interface PairingDriver {
  /**
   * This device's pairing identity and data line — reads only, no socket. The
   * panel needs the public key and fingerprint before it can mint an offer
   * (§11.1).
   */
  pairingLocal(): Promise<PairingLocalInfo>;
  /**
   * Open the LAN pairing window (§11.5). The device id, generation and schema
   * are read in Rust, never trusted from this call. Refused after a reset
   * barrier; idempotent while a window is already live.
   */
  pairingOpen(input: PairingOpenInput): Promise<PairingListenerInfo>;
  /**
   * Close the window. Resolves only once the port itself is refused, so the
   * panel's "closed" state and the socket agree (§11.5). Called on expiry, on
   * the panel closing, on lock and on app background.
   */
  pairingClose(): Promise<PairingListenerInfo>;
  /**
   * The lock path's close (D2a): raises the lock epoch in Rust before
   * stopping, so a pairing_open already in flight cannot bind behind the
   * lock screen. Only the shell's lock teardown calls this; the panel's
   * ordinary close stays `pairingClose`.
   */
  pairingCloseForLock(): Promise<PairingListenerInfo>;
  /** Current window state, including the peer a code-confirmed rendezvous pinned. */
  pairingStatus(): Promise<PairingListenerInfo>;
  /**
   * The identity's state, so the panel can offer the confirmed re-pair instead
   * of a dead end (§11.2, N2). Never mints anything.
   */
  pairingIdentityStatus(): Promise<PairingIdentityStatus>;
  /**
   * Replace this device's pairing identity after an explicit confirmation
   * (§11.4). Deletes only the pairing slot — notes, tasks and the database key
   * stay — and every peer then pairs again.
   */
  pairingIdentityReplace(confirm: boolean): Promise<PairingIdentityStatus>;
  /**
   * Pair this phone with the desktop whose code was scanned (§11.1, §11.6.1).
   * The key stays in Rust and the offer's address is the only one dialled.
   * Writes nothing: the pin is the caller's `sync_peers` write, made only after
   * this resolves — i.e. only after the sealed hello proved possession.
   */
  pairingPhonePair(input: PairingPhoneInput): Promise<PhonePairResult>;
  /**
   * Ask for one batch of the §8.4 snapshot. The sealed exchange runs in Rust,
   * sealed with the pin's key; this side receives rows and writes nothing.
   * Batch 0 begins a pull and takes whatever snapshot the desktop holds now.
   */
  pairingSnapshotRequest(
    input: SnapshotPullInput,
    batch: number,
  ): Promise<SnapshotBatchResult>;
  /**
   * Acknowledge one staged batch. Pure bookkeeping on the desktop (§8.4): the
   * phone has applied nothing yet, so this changes no local row.
   */
  pairingSnapshotApplied(
    input: SnapshotPullInput,
    batch: number,
  ): Promise<void>;
  /**
   * Acknowledge the whole snapshot with its counts. The desktop refuses this
   * unless every batch was acknowledged, which is what makes "adopted" mean
   * the whole of it rather than its last batch (§8.4).
   */
  pairingSnapshotAdopted(
    input: SnapshotPullInput,
    rows: number,
    tombstones: number,
  ): Promise<void>;
  /**
   * Send one batch of this phone's own records to the pinned desktop (§9.1).
   * The sealed exchange runs in Rust with the pin's key; the desktop only
   * stages the batch — nothing is applied there until the commit and the
   * panel's one transaction.
   */
  pairingUploadBatch(
    input: SnapshotPullInput,
    batch: number,
    total: number,
    ops: unknown[],
  ): Promise<void>;
  /**
   * Tell the pinned desktop every upload batch was sent (§9.1). It refuses
   * unless all of them are staged, so a resolved commit means the desktop
   * holds the whole upload.
   */
  pairingUploadCommit(input: SnapshotPullInput): Promise<void>;
  /**
   * Ask for the desktop's verdict on this phone's upload (§9.1). The reply
   * is sealed and its state is `pending` until the desktop panel's apply
   * decides — this phone's records are only ever reported uploaded on the
   * `uploaded` verdict.
   */
  pairingUploadStatus(input: SnapshotPullInput): Promise<UploadStatusResult>;
  /**
   * Take the staged §9.1 upload for the desktop panel's apply. `null` until
   * a phone commits a complete upload in this window; taking is once, so
   * the same staging can never be applied twice (§7.2).
   */
  pairingUploadTake(): Promise<UploadTakeResult | null>;
  /**
   * Report the panel's apply outcome (§9.1), so the listener can seal the
   * verdict to the phone. The first outcome stands.
   */
  pairingUploadOutcome(input: UploadOutcomeInput): Promise<void>;
  /**
   * Send one batch of this phone's operations to the pinned desktop (§6.2).
   * The desktop stages them; nothing is applied until it commits and its
   * panel's engine runs.
   */
  pairingSyncPush(
    input: SnapshotPullInput,
    batch: number,
    total: number,
    ops: unknown[],
  ): Promise<void>;
  /** Tell the pinned desktop every pushed batch was sent (§6.2). */
  pairingSyncCommit(input: SnapshotPullInput): Promise<void>;
  /**
   * One batch of the pinned desktop's own operations after `afterSeq` (§6.3).
   * The reply is sealed; a forged batch cannot pass as a fresh one.
   */
  pairingSyncPull(
    input: SnapshotPullInput,
    batch: number,
    afterSeq: number,
  ): Promise<SyncBatchResult>;
  /** Report that this phone applied the desktop's ops through `throughSeq`
   * (§6.5). */
  pairingSyncApplied(
    input: SnapshotPullInput,
    throughSeq: number,
  ): Promise<void>;
  /** Ask for the desktop's verdict on this phone's push (§6). */
  pairingSyncStatus(input: SnapshotPullInput): Promise<SyncStatusResult>;
  /** Take the staged push for the desktop panel's apply — once (§7.2). */
  pairingSyncTake(): Promise<SyncTakeResult | null>;
  /** Report the panel's engine outcome, so the listener can seal the verdict. */
  pairingSyncOutcome(input: SyncOutcomeInput): Promise<void>;
}

/** The one production driver: Tauri IPC commands. */
export function createTauriDriver(): DataDriver & PairingDriver {
  return {
    query: (sql, params) => invoke("db_query", { sql, params }),
    execute: (sql, params, lease) =>
      invoke("db_execute", { sql, params, lease }),
    batch: (statements, lease) => invoke("db_batch", { statements, lease }),
    begin: () => invoke("db_begin"),
    commit: () => invoke("db_commit"),
    rollback: () => invoke("db_rollback"),
    resetTxn: () => invoke("db_reset_txn"),
    // Async so a validation failure REJECTS the returned promise (J2) rather
    // than throwing synchronously out of a call every caller already awaits.
    savePhoto: async (bytes, ext, lease) => {
      const extHeader = photoExtHeader(ext);
      return invoke("photo_save", bytes, {
        headers: {
          [PHOTO_EXT_HEADER]: extHeader,
          ...(lease === undefined
            ? {}
            : { [PHOTO_LEASE_HEADER]: String(lease) }),
        },
      });
    },
    readPhoto: async (relPath) =>
      new Uint8Array(await invoke<ArrayBuffer>("photo_read", { relPath })),
    readPhotoThumb: async (sourceRelPath) =>
      new Uint8Array(
        await invoke<ArrayBuffer>("photo_read_thumb", { sourceRelPath }),
      ),
    readPhotoThumbs: async (sourceRelPaths) => {
      const encoded = await invoke<(string | null)[]>("photo_read_thumbs", {
        sourceRelPaths: [...sourceRelPaths],
      });
      return encoded.map((base64) =>
        base64 === null ? undefined : base64ToBytes(base64),
      );
    },
    savePhotoThumb: async (sourceRelPath, bytes, lease) => {
      const sourceHeader = photoSourceHeader(sourceRelPath);
      return invoke("photo_save_thumb", bytes, {
        headers: {
          [PHOTO_SOURCE_HEADER]: sourceHeader,
          ...(lease === undefined
            ? {}
            : { [PHOTO_LEASE_HEADER]: String(lease) }),
        },
      });
    },
    deletePhoto: (relPath, lease) => invoke("photo_delete", { relPath, lease }),
    ocrStatus: () => invoke("ocr_status"),
    ocrRecognize: async (bytes) => invoke("ocr_recognize", bytes),
    saveDbKeyFile: (path) => invoke("db_key_save", { path }),
    saveBackupFile: (path, bytes) =>
      invoke("backup_save_file", bytes, {
        headers: { [BACKUP_PATH_HEADER]: encodeHeaderPath(path) },
      }),
    saveExportFile: (path, bytes) =>
      invoke("export_save_file", bytes, {
        headers: { [EXPORT_PATH_HEADER]: encodeHeaderPath(path) },
      }),
    // Pre-import safety copy — opens the import exclusion window (E5).
    safetyBackupCopy: (label) => invoke("backup_safety_copy", { label }),
    backupSnapshot: (tables) => invoke("backup_snapshot_read", { tables }),
    safetyCopiesList: () => invoke("safety_copies_list"),
    safetyCopyDelete: (name) => invoke("safety_copy_delete", { name }),
    beginImportLease: () => invoke("backup_import_begin"),
    endImportLease: (lease) => invoke("backup_import_end", { lease }),
    // D1: the close handler reads a mirror, so the write that changes the row
    // is also the write that publishes it.
    syncCloseToTray: (enabled) => invoke("close_to_tray_set", { enabled }),
    // Durable pairing: the same mirror rule, for the reachability toggle —
    // the close handler must know it before the next hide, without a database.
    syncPairedReachable: (enabled) =>
      invoke("paired_reachable_set", { enabled }),
    // D7: the tray and the boot dialogs learn the language the same way.
    uiLocaleSet: (locale) => invoke("ui_locale_set", { locale }),
    // F13: the boot status and retry, for the shell's boot path.
    bootStatus: () => invoke("boot_status"),
    bootRetry: () => invoke("boot_retry"),
    // Pairing window (§11.5). One command site each, so the IPC surface this
    // file is pinned against lists every command exactly once.
    pairingLocal: () => invoke("pairing_local"),
    pairingOpen: (input) => invoke("pairing_open", { input }),
    pairingClose: () => invoke("pairing_close"),
    pairingCloseForLock: () => invoke("pairing_close_for_lock"),
    pairingStatus: () => invoke("pairing_status"),
    pairingIdentityStatus: () => invoke("pairing_identity_status"),
    pairingIdentityReplace: (confirm) =>
      invoke("pairing_identity_replace", { confirm }),
    pairingPhonePair: (input) => invoke("pairing_phone_pair", { input }),
    // §8.4's pull — one invoke site each, like every command above.
    pairingSnapshotRequest: (input, batch) =>
      invoke("pairing_snapshot_request", { input, batch }),
    pairingSnapshotApplied: (input, batch) =>
      invoke("pairing_snapshot_applied", { input, batch }),
    pairingSnapshotAdopted: (input, rows, tombstones) =>
      invoke("pairing_snapshot_adopted", { input, rows, tombstones }),
    // §9.1's upload — the same one-invoke-site discipline, in both directions.
    pairingUploadBatch: (input, batch, total, ops) =>
      invoke("pairing_upload_batch", { input, batch, total, ops }),
    pairingUploadCommit: (input) => invoke("pairing_upload_commit", { input }),
    pairingUploadStatus: (input) => invoke("pairing_upload_status", { input }),
    pairingUploadTake: () => invoke("pairing_upload_take"),
    pairingUploadOutcome: (input) =>
      invoke("pairing_upload_outcome", { input }),
    // §6's exchange — the same one-invoke-site discipline, both directions.
    pairingSyncPush: (input, batch, total, ops) =>
      invoke("pairing_sync_push", { input, batch, total, ops }),
    pairingSyncCommit: (input) => invoke("pairing_sync_commit", { input }),
    pairingSyncPull: (input, batch, afterSeq) =>
      invoke("pairing_sync_pull", { input, batch, afterSeq }),
    pairingSyncApplied: (input, throughSeq) =>
      invoke("pairing_sync_applied", { input, throughSeq }),
    pairingSyncStatus: (input) => invoke("pairing_sync_status", { input }),
    pairingSyncTake: () => invoke("pairing_sync_take"),
    pairingSyncOutcome: (input) => invoke("pairing_sync_outcome", { input }),
  };
}

/**
 * Component names in the factory-reset outcome — Rust serialises
 * `ResetComponent` snake_case, so these literals are the IPC contract
 * (`src-tauri/src/reset.rs` pins the same shape from the Rust side).
 */
export type ResetComponentName =
  | "listeners_stop"
  | "database"
  | "photos"
  | "backups"
  | "logs"
  | "keyring_key"
  | "android_state";

/**
 * Per-component reset statuses. `already_absent` counts as success for
 * `complete`; `not_attempted` only ever follows an aborting failure (listener
 * stop or database) and blocks `complete` like `failed` does.
 */
export type ResetComponentStatus =
  | "removed"
  | "already_absent"
  | "failed"
  | "not_attempted";

/** One row of the factory-reset report, rendered verbatim by the UI. */
export interface ResetComponentOutcome {
  name: ResetComponentName;
  status: ResetComponentStatus;
  /** Why it failed, or why it was skipped; null on a clean component. */
  detail: string | null;
}

/** The factory-reset outcome. */
export interface FactoryResetOutcome {
  /** True only when every component was removed or already absent. */
  complete: boolean;
  components: ResetComponentOutcome[];
}

/**
 * Run the factory-reset engine.
 *
 * Removes every piece of PurpleMemo-owned local state — the pairing
 * listener, the database and its WAL/SHM siblings, the photo tree, the
 * safety-copy tree, the three logs, and the credential-store key LAST — and
 * reports each component individually. The engine is not the policy: the UI
 * must gate it behind the permanent-destruction acknowledgement and must only
 * restart into first run when `complete` is true (then `appRestart()`).
 *
 * A blocked reset is safe to re-run; every DB command fails closed with a
 * "database is closed — restart the app" error once the connection has been
 * taken.
 */
export function factoryReset(): Promise<FactoryResetOutcome> {
  return invoke("factory_reset");
}

/**
 * Android key-loss screen's explicit wipe action. Records the reset marker
 * before deleting anything and runs the same reset coordinator as factory
 * reset; the caller restarts only when the outcome is complete.
 */
export function keyLossWipe(): Promise<FactoryResetOutcome> {
  return invoke("key_loss_wipe");
}

/**
 * Restart the app into the existing first-run boot path. Call this
 * ONLY after `factoryReset()` reports `complete` — a restart on a blocked
 * reset would boot into the still-present database while its state is half
 * removed.
 */
export function appRestart(): Promise<void> {
  return invoke("app_restart");
}
