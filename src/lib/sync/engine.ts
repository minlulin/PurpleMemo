/**
 * Stage 1's apply half — a peer's operations, merged into this device
 * (`docs/ANDROID_SYNC_PROTOCOL.md` §4, §5, §7).
 *
 * House shape, like `store.ts`: this module composes `BatchStatement[]` and
 * never writes. The caller owns the transaction, which is what makes §7.4 hold
 * — every op in a batch commits or none do, and the cursor advance
 * (`applyStatements`) is the last statement of that same batch (§6.4).
 *
 * It DOES read local state, through the driver it is given: a per-field merge
 * cannot be written without asking what this device already holds and under
 * which stamp. The reads happen while the batch is composed, so a refused op
 * (§7.7) writes nothing at all.
 *
 * Order inside the batch:
 *
 * 1. the §13.2 conflict copies, PREPENDED — a copy is the losing value as this
 *    device still holds it, written in the winning apply's transaction (§5.5);
 * 2. the Lamport advance (§4.2), so the next local write outranks what was
 *    merged here;
 * 3. the effects, in the order the ops arrived (§7.6);
 * 4. the cursor, appended by `applyStatements` (§6.4).
 */
import type { BatchStatement, DataDriver } from "../../data/driver.ts";
import { addDaysToDateTime, addMonthsToDateTime } from "../dates.ts";
import { MAX_DRINK_ML } from "../water.ts";
import { CONFLICT_COPY_LABEL } from "./bootstrap.ts";
import {
  compareStamps,
  isDerivedField,
  isSyncTable,
  type OpKind,
  type Origin,
  reminderSettleNeedsCreator,
  reminderUpdateOwnedBy,
  type SyncTable,
  updateFieldsAllowed,
  type VersionStamp,
  writeAllowed,
} from "./protocol.ts";
import {
  ABSENT_ROW_COPY_LABEL,
  applyStatements,
  CONFLICT_TRASH_TYPES,
  childReferencesOf,
  conflictCopyStatements,
  DROPPED_OP_COPY_LABEL,
  droppedOpCopyStatements,
  FOREIGN_KEYS,
  foldStatements,
  type HeldConflictRow,
  isNullableForeignKey,
  LOCAL_FOREIGN_KEYS,
  naturalKeyWhere,
  PLAIN_UID_COLUMNS,
  readVaultMetadata,
  repointChildrenStatements,
  splitVaultMetadata,
  uidAliasStatements,
  unlinkAssignments,
  type VaultMetadata,
  vaultMetadataStatements,
  vaultWipeStatements,
} from "./store.ts";

/**
 * The tables sync moves: every table on §2.1's allowlist (`SYNC_TABLES` in
 * protocol.ts) — the original seventeen, schema v15's `water_logs`, v18's
 * `inbox_items`, v19's `saved_filters`, the six money tables of v20–v23,
 * and v24's four health tables. A test pins this list to the allowlist, so
 * a table added there can never silently fail to move (Arena audit B1,
 * 2026-12-09: the money six were missing here and wedged sync).
 *
 * This is the ONE place the set lives — the engine's stage gate below and the
 * session's sender filter both read it, so a table can never travel without
 * being applicable. Stage 3 added `vault_items`, the last one: it travels
 * desktop→mobile only, under its password generation (§12.3), and the
 * authority in `writeAllowed` is what keeps it one-way.
 */
export const UNLOCKED_TABLES = [
  "collections",
  "notes",
  "tasks",
  "reminders",
  "shopping_lists",
  "shopping_items",
  "habits",
  "habit_logs",
  "wallets",
  "income_categories",
  "expense_categories",
  "income_entries",
  "expense_entries",
  "shops",
  "jobs",
  "loans",
  "vault_items",
  "water_logs",
  "inbox_items",
  "saved_filters",
  // Schema v20–v23 (Batch 4): the money module. Transfers append from either
  // side; schedules, drafts, rules, splits and targets are desktop-owned.
  "transfers",
  "schedules",
  "schedule_drafts",
  "entry_rules",
  "entry_splits",
  "category_targets",
  // Schema v24 (Batch 5): the health module. The medicine list travels so the
  // phone can show what to take; its authority keeps the phone from writing it.
  "mood_logs",
  "medications",
  "medication_doses",
  "health_logs",
  "job_payments",
  "loan_repayments",
] as const satisfies readonly SyncTable[];

const OP_KINDS: readonly OpKind[] = ["create", "update", "toggle", "delete"];

/**
 * The local `inbox_items.converted_id` a receiver records when a conversion
 * arrives without one. `converted_id` is a local row id and never crosses the
 * wire (protocol v2 §2.3), so the receiver has no local target to name; the
 * schema's CHECK still requires a converted row to carry an id, and 0 can
 * never be a row id — the UI reads it as "converted, no local target" rather
 * than showing a dangling reference.
 */
const NO_LOCAL_TARGET = 0;

/**
 * Trace label for a phone edit of an expense that has splits on the receiver:
 * the entry and its splits must never disagree, so the edit is dropped with a
 * copy of what it carried (FixWave Session 1).
 */
const SPLIT_OP_COPY_LABEL =
  "Conflict copy — this expense has splits and was edited on the other device; kept on this device only";

/** A field name an op may carry: lowercase, unquoted, never SQL. */
const IDENTIFIER = /^[a-z][a-z0-9_]*$/;

/**
 * One operation as the sender's outbox row names it (§6.2) — the shape
 * `readOutbox` returns, which Session 3 ferries verbatim.
 *
 * `field_stamps` and `payload` are JSON text, exactly as stored: parsing them
 * is the engine's first act, because a malformed one is a §7.7 refusal and not
 * a value to guess at.
 */
export interface PeerOp {
  device_id: string;
  seq: number;
  op_id: string;
  entity_table: string;
  entity_uid: string;
  op: OpKind;
  base_counter: number;
  counter: number;
  field_stamps: string;
  payload: string;
}

export interface ApplyRequest {
  /** The peer whose cursor this batch advances (§6.4). */
  peerId: string;
  /**
   * Who SENT these ops (§2.3). Authority is checked against the sender, not
   * this device: a phone's op may not edit a note even though the desktop can.
   */
  origin: Origin;
  /** In `seq` order, as the sender's outbox hands them over (§7.6). */
  ops: readonly PeerOp[];
  /**
   * Filled with how many of this device's own values the batch replaces and
   * archives as §13.2 copies. A property, not a callback: the number belongs to
   * the batch, so the caller reads it only after its transaction commits — a
   * batch that rolls back must not claim a replacement (§5.5).
   */
  replaced?: { count: number };
}

/** The row shape the stamp reads return, kept local so the merges read clean. */
interface StampRow {
  counter: number;
  device_id: string;
  op_id: string;
}

interface LocalRowStampRow extends StampRow {
  field_stamps: string;
}

/** The prefetch reads many rows at once, so they also carry their uid. */
type RowStampRow = LocalRowStampRow & { entity_uid: string };
type TombstoneRow = StampRow & { entity_uid: string };

function toStamp(row: StampRow): VersionStamp {
  return { counter: row.counter, deviceId: row.device_id, opId: row.op_id };
}

function opStamp(op: PeerOp): VersionStamp {
  return { counter: op.counter, deviceId: op.device_id, opId: op.op_id };
}

/** §4's comparison for a row that has no stamp at all: pre-history loses. */
function outranks(
  incoming: VersionStamp,
  held: VersionStamp | undefined,
): boolean {
  return held === undefined || compareStamps(incoming, held) > 0;
}

function highest(stamps: readonly VersionStamp[]): VersionStamp | undefined {
  let winner: VersionStamp | undefined;
  for (const stamp of stamps) {
    if (winner === undefined || compareStamps(stamp, winner) > 0) {
      winner = stamp;
    }
  }
  return winner;
}

function parsePayload(op: PeerOp): Record<string, unknown> {
  const raw: unknown = JSON.parse(op.payload);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(
      `op ${op.device_id}#${op.seq} (${op.entity_table} ${op.entity_uid}) carries a payload that is not an object (§3.4).`,
    );
  }
  return raw as Record<string, unknown>;
}

/**
 * The payload fields an op may write as columns.
 *
 * For every table but one this is the payload. A vault payload also carries
 * the §12.3 envelope (`vault_generation`, `vault_verifier`), which are not
 * columns: the engine strips them here and writes them into this device's own
 * settings instead — never into the row.
 */
function rowFieldsOf(op: PeerOp): Record<string, unknown> {
  const payload = parsePayload(op);
  return op.entity_table === "vault_items"
    ? splitVaultMetadata(payload).fields
    : payload;
}

/** The op's per-field stamps, each of which must itself be a stamp (§4.3). */
function parseFieldStamps(op: PeerOp): Record<string, VersionStamp> {
  const raw: unknown = JSON.parse(op.field_stamps);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(
      `op ${op.device_id}#${op.seq} (${op.entity_table} ${op.entity_uid}) carries field stamps that are not an object (§4.3).`,
    );
  }
  const stamps: Record<string, VersionStamp> = {};
  for (const [field, value] of Object.entries(raw as Record<string, unknown>)) {
    const stamp = value as Record<string, unknown> | null;
    if (
      typeof stamp !== "object" ||
      stamp === null ||
      typeof stamp.counter !== "number" ||
      typeof stamp.deviceId !== "string" ||
      typeof stamp.opId !== "string"
    ) {
      throw new Error(
        `op ${op.device_id}#${op.seq} names ${field} with a field stamp that is not a stamp (§4.3).`,
      );
    }
    stamps[field] = {
      counter: stamp.counter,
      deviceId: stamp.deviceId,
      opId: stamp.opId,
    };
  }
  return stamps;
}

/**
 * One payload field as the row column it writes, and — for a foreign key — the
 * parent table its value names by uid.
 *
 * A payload names a parent by UID (`collection_uid`), never by this device's
 * row number: `collection_id` means a different record on every device, so a
 * payload carrying one is refused rather than applied to whatever happens to
 * hold that number here (§3.4, §8.4).
 */
function destinationOf(
  table: SyncTable,
  field: string,
  op: PeerOp,
): { column: string; parent?: SyncTable } {
  const refuse = (why: string): never => {
    throw new Error(
      `op ${op.device_id}#${op.seq} sends ${table}.${field}, ${why} (§3.4).`,
    );
  };
  if (field === "uid" || field === "id") {
    refuse("which is identity, not a field — the uid is the record");
  }

  const parent = FOREIGN_KEYS[table]?.[field];
  if (parent !== undefined) {
    return { column: `${field.slice(0, -"_uid".length)}_id`, parent };
  }
  if (LOCAL_FOREIGN_KEYS[table]?.[field] !== undefined) {
    refuse(
      "a local row number that means nothing on this device; name the parent by uid",
    );
  }
  if ((PLAIN_UID_COLUMNS[table] ?? []).includes(field)) {
    return { column: field };
  }
  if (field.endsWith("_uid")) {
    refuse("which names no parent table this build syncs");
  }
  if (!IDENTIFIER.test(field)) {
    refuse("which is not a column name");
  }
  return { column: field };
}

/** `?` for a plain value, a uid subselect for a parent, `NULL` for no parent. */
function resolveValue(
  value: unknown,
  parent: SyncTable | undefined,
): { sql: string; params: unknown[] } {
  if (parent === undefined) return { sql: "?", params: [value] };
  if (value === null || value === undefined) return { sql: "NULL", params: [] };
  return { sql: `(SELECT id FROM "${parent}" WHERE uid = ?)`, params: [value] };
}

/**
 * A row-level stamp write (§4.2, §8.4). The field stamps travel with it
 * because the next merge compares per field, and a row stamp with no field
 * stamps behind it would make every field read as pre-history.
 */
function rowStampStatement(
  table: SyncTable,
  uid: string,
  stamp: VersionStamp,
  fieldStamps: Record<string, VersionStamp>,
  now: string,
): BatchStatement {
  return {
    sql: `INSERT INTO sync_row_stamps (entity_table, entity_uid, counter, device_id, op_id, field_stamps, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(entity_table, entity_uid) DO UPDATE SET
            counter = excluded.counter,
            device_id = excluded.device_id,
            op_id = excluded.op_id,
            field_stamps = excluded.field_stamps,
            updated_at = excluded.updated_at`,
    params: [
      table,
      uid,
      stamp.counter,
      stamp.deviceId,
      stamp.opId,
      JSON.stringify(fieldStamps),
      now,
    ],
  };
}

/**
 * §5.1's tombstone, written under the same total order the merge uses: a
 * re-delivered delete replaces nothing, and an older delete never displaces a
 * newer one — the comparison has to stay decidable for the next op.
 */
function tombstoneStatement(
  table: SyncTable,
  uid: string,
  stamp: VersionStamp,
  now: string,
): BatchStatement {
  return {
    sql: `INSERT INTO sync_tombstones (entity_table, entity_uid, counter, device_id, op_id, deleted_at)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(entity_table, entity_uid) DO UPDATE SET
            counter = excluded.counter,
            device_id = excluded.device_id,
            op_id = excluded.op_id,
            deleted_at = excluded.deleted_at
          WHERE excluded.counter > sync_tombstones.counter
             OR (excluded.counter = sync_tombstones.counter AND excluded.device_id > sync_tombstones.device_id)
             OR (excluded.counter = sync_tombstones.counter AND excluded.device_id = sync_tombstones.device_id AND excluded.op_id > sync_tombstones.op_id)`,
    params: [table, uid, stamp.counter, stamp.deviceId, stamp.opId, now],
  };
}

/** §7.1/§7.7: everything the batch must refuse before a single row is written. */
function validate(op: PeerOp, request: ApplyRequest): void {
  const name = `op ${op.device_id}#${op.seq}`;
  if (op.device_id !== request.peerId) {
    throw new Error(
      `${name} claims another device than the peer whose batch it arrived in (${request.peerId}) (§7.7).`,
    );
  }
  if (!isSyncTable(op.entity_table)) {
    throw new Error(
      `${name} names ${op.entity_table}, which is not on the sync allowlist (§2.2).`,
    );
  }
  const table = op.entity_table;
  if (!(UNLOCKED_TABLES as readonly string[]).includes(table)) {
    throw new Error(
      `${name} names ${table}, which sync does not move (§12.1, §12.2).`,
    );
  }
  if (!OP_KINDS.includes(op.op)) {
    throw new Error(
      `${name} carries an unknown operation (${String(op.op)}) (§7.7).`,
    );
  }
  if (typeof op.entity_uid !== "string" || op.entity_uid.length === 0) {
    throw new Error(`${name} names no record (§7.7).`);
  }
  if (op.op === "delete") {
    const verdict = writeAllowed(table, "delete", request.origin);
    if (!verdict.allowed) {
      throw new Error(`${name} was refused: ${verdict.reason}`);
    }
    return;
  }
  const rawFields = rowFieldsOf(op);
  const rawKeys = Object.keys(rawFields);
  const fields = rawKeys.filter((field) => !isDerivedField(table, field));
  const isFieldOp = op.op === "update" || op.op === "toggle";
  // A payload naming only derived parent fields is ignored, not applied.
  if (isFieldOp && fields.length === 0 && rawKeys.length > 0) {
    const onlyDerived = writeAllowed(table, "update", request.origin);
    if (!onlyDerived.allowed) {
      throw new Error(`${name} was refused: ${onlyDerived.reason}`);
    }
    return;
  }
  const verdict = isFieldOp
    ? updateFieldsAllowed(table, fields, request.origin)
    : writeAllowed(table, op.op, request.origin);
  if (!verdict.allowed)
    throw new Error(`${name} was refused: ${verdict.reason}`);
  for (const field of fields) destinationOf(table, field, op);
  // A cents column is whole by contract (audit A3). A payload number that is not
  // a safe integer — `1.5`, or 9×10^17 which already lost precision when the
  // JSON was parsed — would bind as a SQLite REAL and silently corrupt every
  // SUM, comparison and export over that column, so it is refused here, before
  // a statement is built and before anything is written.
  for (const [field, value] of Object.entries(rawFields)) {
    if (!field.endsWith("_cents") || value === null || value === undefined) {
      continue;
    }
    if (typeof value !== "number" || !Number.isSafeInteger(value)) {
      throw new Error(
        `${name} sends ${table}.${field} as ${JSON.stringify(value)}, which is not a whole number of cents (§3.4).`,
      );
    }
  }
  // A drink's amount is whole millilitres in a fixed, sane range (v15's
  // `amount_ml` is a bare INTEGER in a non-STRICT table, so a REAL or a TEXT
  // would bind without complaint and corrupt every total over the ledger).
  if (table === "water_logs") {
    const amount = rowFieldsOf(op).amount_ml;
    if (
      amount !== undefined &&
      (typeof amount !== "number" ||
        !Number.isSafeInteger(amount) ||
        amount <= 0 ||
        amount > MAX_DRINK_ML)
    ) {
      throw new Error(
        `${name} sends water_logs.amount_ml as ${JSON.stringify(amount)}, which is not a whole positive number of millilitres up to ${MAX_DRINK_ML} (§3.4).`,
      );
    }
  }
  if (table === "vault_items") {
    // §4.4: a vault row is aggregate-atomic. A write naming only part of the
    // sealed triple could not land a row anyone can decrypt, so it is refused
    // by name rather than half-applied.
    const missing = ["ciphertext", "salt", "iv"].filter(
      (column) => !fields.includes(column),
    );
    if (missing.length > 0) {
      throw new Error(
        `${name} sends a vault row without ${missing.join(", ")} (§4.4).`,
      );
    }
  }
}

/**
 * §7.2 / §8.4: what this device already holds for the create being applied.
 *
 * Three answers, and they are three different cases — conflating the second
 * with the first is what left a peer's uid unadopted:
 *
 * - `held`: a row wearing this uid IS this record, so the create is the same
 *   write delivered twice — nothing to do (§7.2).
 * - `fold`: the natural key (`NATURAL_KEYS`) is held under a DIFFERENT uid.
 *   §8.4 says a natural key folds, it never collides: the baseline seeds every
 *   wallet and category on each install under random uids, and either device
 *   may create `Food`, so the local row and the incoming record are one record
 *   spelled two ways. The local row is re-keyed onto the incoming uid and the
 *   create then lands through §4's merge.
 * - `new`: nothing here shares either spelling; the row is inserted.
 */
type Identity =
  | { kind: "held" }
  | { kind: "fold"; localUid: string }
  | { kind: "new" };

async function identityOf(
  driver: DataDriver,
  table: SyncTable,
  fields: Record<string, unknown>,
  /** Whether the batch's prefetch found this uid already held (M8). */
  heldByUid: boolean,
): Promise<Identity> {
  // The prefetch already answered "is this uid here?" — asking again was the
  // third per-op read of every create.
  if (heldByUid) return { kind: "held" };

  const match = naturalKeyWhere(table, fields);
  if (match === null) return { kind: "new" };
  const [byKey] = await driver.query<{ uid: string | null }>(
    `SELECT uid FROM "${table}" WHERE ${match.sql} LIMIT 1`,
    match.params,
  );
  if (byKey === undefined) return { kind: "new" };
  // A row with no uid is pre-v7 drift; it cannot be re-keyed onto one.
  if (typeof byKey.uid !== "string" || byKey.uid.length === 0) {
    return { kind: "new" };
  }
  return { kind: "fold", localUid: byKey.uid };
}

/**
 * The row a create lands: every payload field, plus the uid. A create carries
 * the record's whole definition — the sender wrote them all in one op — so
 * there is nothing to merge when the row is new here.
 */
function insertStatements(
  op: PeerOp,
  fields: Record<string, unknown>,
  stamp: VersionStamp,
  fieldStamps: Record<string, VersionStamp>,
  now: string,
): { effects: BatchStatement[]; held: HeldRow } {
  const table = op.entity_table as SyncTable;
  const columns = ["uid"];
  const values = ["?"];
  const params: unknown[] = [op.entity_uid];
  const stamps: Record<string, VersionStamp> = {};
  const row: Record<string, unknown> = { uid: op.entity_uid };
  for (const [field, value] of Object.entries(fields)) {
    // §13.1: a reminder's creator is the operation's author, never a payload
    // claim — the column is stamped below, from `op.device_id` alone.
    if (table === "reminders" && field === "created_by_device_id") continue;
    const destination = destinationOf(table, field, op);
    const resolved = resolveValue(value, destination.parent);
    columns.push(destination.column);
    values.push(resolved.sql);
    params.push(...resolved.params);
    // Every field's stamp is the op's own unless the sender carried a
    // per-field one (§4.3) — either way the row records where each value came
    // from, which is what the next merge compares against.
    stamps[field] = fieldStamps[field] ?? stamp;
    // The in-batch view of the row. A uid valued field keeps the uid it named;
    // a local row number cannot be known before the insert commits, and a
    // pending row never earns a copy anyway, so it has none here.
    row[destination.column] =
      destination.parent === undefined ? (value ?? null) : null;
  }
  if (table === "reminders") {
    // §13.1's border stamp: a create op's author IS the reminder's creator, so
    // the receiving device can never hold a synced reminder with no creator.
    // A create op's payload carries no such field, and nothing rewrites this
    // column afterwards — the delivery filter depends on both halves.
    columns.push("created_by_device_id");
    values.push("?");
    params.push(op.device_id);
    row.created_by_device_id = op.device_id;
    stamps.created_by_device_id = fieldStamps.created_by_device_id ?? stamp;
  }
  return {
    effects: [
      {
        sql: `INSERT INTO "${table}" (${columns.map((column) => `"${column}"`).join(", ")})
              VALUES (${values.join(", ")})`,
        params,
      },
      rowStampStatement(table, op.entity_uid, stamp, stamps, now),
    ],
    held: { row, stamp, fieldStamps: stamps, pending: true },
  };
}

/** One row this device holds, and the stamp it holds it under (§4.2). */
interface HeldRow {
  row: Record<string, unknown>;
  stamp: VersionStamp | undefined;
  fieldStamps: Record<string, VersionStamp>;
  /**
   * True when this row is an INSERT earlier in the same batch, so it has no
   * local id yet. A value that arrived in this very batch is not "a value this
   * device held", so it never earns a §13.2 copy — and it could not be
   * archived by local id anyway.
   */
  pending?: boolean;
}

function stampsOf(raw: string): Record<string, VersionStamp> {
  const stamps: Record<string, VersionStamp> = {};
  for (const [field, value] of Object.entries(
    JSON.parse(raw) as Record<string, unknown>,
  )) {
    const candidate = value as VersionStamp | null;
    if (
      typeof candidate === "object" &&
      candidate !== null &&
      typeof candidate.counter === "number" &&
      typeof candidate.deviceId === "string" &&
      typeof candidate.opId === "string"
    ) {
      stamps[field] = {
        counter: candidate.counter,
        deviceId: candidate.deviceId,
        opId: candidate.opId,
      };
    }
  }
  return stamps;
}

async function readHeld(
  driver: DataDriver,
  table: SyncTable,
  uid: string,
): Promise<HeldRow | undefined> {
  const [row] = await driver.query<Record<string, unknown>>(
    `SELECT * FROM "${table}" WHERE uid = ?`,
    [uid],
  );
  if (!row) return undefined;
  const [stampRow] = await driver.query<LocalRowStampRow>(
    "SELECT counter, device_id, op_id, field_stamps FROM sync_row_stamps WHERE entity_table = ? AND entity_uid = ?",
    [table, uid],
  );
  return {
    row,
    stamp: stampRow ? toStamp(stampRow) : undefined,
    fieldStamps: stampRow ? stampsOf(stampRow.field_stamps) : {},
  };
}

async function readTombstone(
  driver: DataDriver,
  table: SyncTable,
  uid: string,
): Promise<VersionStamp | undefined> {
  const [row] = await driver.query<StampRow>(
    "SELECT counter, device_id, op_id FROM sync_tombstones WHERE entity_table = ? AND entity_uid = ?",
    [table, uid],
  );
  if (row) return toStamp(row);
  // D-4: §5.4's collector may have pruned the tombstone already — every peer
  // this device knows acknowledged it, which is not the same as "no older
  // write is still in flight". The delete's stamp survives in the GC log, and
  // a create stamped at or below it stays dead exactly as it would have with
  // the tombstone still present.
  const [logged] = await driver.query<StampRow>(
    "SELECT counter, device_id, op_id FROM sync_tombstone_gc_log WHERE entity_table = ? AND entity_uid = ?",
    [table, uid],
  );
  return logged ? toStamp(logged) : undefined;
}

/**
 * What this batch has already decided about one record, before it commits.
 *
 * §7.6 applies ops "in the order given", and a batch can name the same record
 * twice — create then edit, delete then restore. Composing every op against
 * the COMMITTED state would make the second op blind to the first: a
 * delete-after-create in one batch would leave two rows, and a restore-after-
 * delete would resurrect nothing. This overlay is that ordering, held in
 * memory for the length of one composition.
 */
type BatchEntry = { held: HeldRow } | { gone: VersionStamp };

function batchKey(table: string, uid: string): string {
  return `${table}\u0000${uid}`;
}

/**
 * A uid this batch has already decided is the loser of a fold, and the winner
 * it folded onto.
 *
 * Ruling 1 (Phase C exit gate): the surviving uid is the §4 winner's, so a
 * create each device minted offline for the same natural key converges on ONE
 * uid instead of the two sides swapping identities. A loser uid is still the
 * name of the record in every op the other device already queued, so the batch
 * has to keep the mapping for as long as it is applying (§8.4).
 *
 * Task 2 makes this durable (`sync_uid_aliases`, schema v11); this map is the
 * same fact for the length of one batch.
 */
type UidAliases = Map<string, string>;

/**
 * Record a fold's loser → winner, in this batch and on disk (v11).
 *
 * Both are needed: the map is what the rest of the batch resolves against, and
 * the row is what a later session resolves against — a child op queued under the
 * losing uid can arrive after the session that folded it has closed.
 */
function foldAliasStatements(
  aliases: UidAliases,
  table: SyncTable,
  loser: string,
  winner: string,
  now: string,
): BatchStatement[] {
  if (loser === winner) return [];
  aliases.set(batchKey(table, loser), winner);
  return uidAliasStatements(table, loser, winner, new Date(now));
}

/** Follow this device's resolutions to a uid nothing else outranks. */
function resolveUid(
  aliases: UidAliases,
  table: SyncTable,
  uid: string,
): string {
  let current = uid;
  for (let hop = 0; hop < 8; hop += 1) {
    const winner = aliases.get(batchKey(table, current));
    if (winner === undefined || winner === current) return current;
    current = winner;
  }
  return current;
}

/**
 * Every alias row in one read, before the batch starts (audit M8).
 *
 * `resolveUid` used to ask the database once per op — and again per foreign
 * key — so a 200-op batch made hundreds of identical lookups. The table holds
 * one small row per fold, so one read replaces all of them; the map is then
 * kept current by the batch's own folds, exactly as before.
 */
async function loadAllAliases(driver: DataDriver): Promise<UidAliases> {
  const rows = await driver.query<{
    entity_table: string;
    loser_uid: string;
    winner_uid: string;
  }>("SELECT entity_table, loser_uid, winner_uid FROM sync_uid_aliases");
  const aliases: UidAliases = new Map();
  for (const row of rows) {
    aliases.set(batchKey(row.entity_table, row.loser_uid), row.winner_uid);
  }
  return aliases;
}

/** What the batch preloaded: the row and the tombstone per (table, uid). */
interface ApplyReads {
  held: Map<string, HeldRow | undefined>;
  tombstones: Map<string, VersionStamp | undefined>;
}

/** SQLite's bound-variable ceiling is far below a batch's op count. */
const PREFETCH_CHUNK = 400;

/**
 * Read, per table and uid, what this device holds and what its tombstone says
 * — in one query each instead of two per op (audit M8).
 *
 * Only the uids the batch names are read. A row reached by a natural-key fold
 * is not in this map and falls back to the single read in `heldFor`.
 */
async function preloadReads(
  driver: DataDriver,
  ops: readonly PeerOp[],
): Promise<ApplyReads> {
  const reads: ApplyReads = { held: new Map(), tombstones: new Map() };
  const byTable = new Map<SyncTable, Set<string>>();
  for (const op of ops) {
    const table = op.entity_table as SyncTable;
    const uids = byTable.get(table) ?? new Set<string>();
    uids.add(op.entity_uid);
    byTable.set(table, uids);
  }
  for (const [table, uidSet] of byTable) {
    const uids = [...uidSet];
    for (let start = 0; start < uids.length; start += PREFETCH_CHUNK) {
      const chunk = uids.slice(start, start + PREFETCH_CHUNK);
      const marks = chunk.map(() => "?").join(", ");
      const rows = await driver.query<Record<string, unknown>>(
        `SELECT * FROM "${table}" WHERE uid IN (${marks})`,
        chunk,
      );
      const stamps = await driver.query<RowStampRow>(
        `SELECT entity_uid, counter, device_id, op_id, field_stamps FROM sync_row_stamps WHERE entity_table = ? AND entity_uid IN (${marks})`,
        [table, ...chunk],
      );
      const stampOf = new Map(stamps.map((s) => [s.entity_uid, s]));
      const tombs = await driver.query<TombstoneRow>(
        `SELECT entity_uid, counter, device_id, op_id FROM sync_tombstones WHERE entity_table = ? AND entity_uid IN (${marks})`,
        [table, ...chunk],
      );
      const tombOf = new Map(tombs.map((t) => [t.entity_uid, t]));
      // D-4: the collector may have pruned a tombstone already, and the GC log
      // is then the only record of the delete.
      const pruned = chunk.filter((uid) => !tombOf.has(uid));
      const logged =
        pruned.length > 0
          ? await driver.query<TombstoneRow>(
              `SELECT entity_uid, counter, device_id, op_id FROM sync_tombstone_gc_log WHERE entity_table = ? AND entity_uid IN (${pruned.map(() => "?").join(", ")})`,
              [table, ...pruned],
            )
          : [];
      const logOf = new Map(logged.map((t) => [t.entity_uid, t]));
      for (const uid of chunk) {
        const key = batchKey(table, uid);
        const row = rows.find((candidate) => candidate.uid === uid);
        const stampRow = stampOf.get(uid);
        reads.held.set(
          key,
          row === undefined
            ? undefined
            : {
                row,
                stamp: stampRow ? toStamp(stampRow) : undefined,
                fieldStamps: stampRow ? stampsOf(stampRow.field_stamps) : {},
              },
        );
        const tomb = tombOf.get(uid) ?? logOf.get(uid);
        reads.tombstones.set(key, tomb ? toStamp(tomb) : undefined);
      }
    }
  }
  return reads;
}

/** The prefetched row for one record, or the single read when it is absent. */
async function heldFor(
  driver: DataDriver,
  reads: ApplyReads,
  table: SyncTable,
  uid: string,
): Promise<HeldRow | undefined> {
  const key = batchKey(table, uid);
  if (reads.held.has(key)) return reads.held.get(key);
  return readHeld(driver, table, uid);
}

/** The prefetched tombstone for one record, or the single read when absent. */
async function tombstoneFor(
  driver: DataDriver,
  reads: ApplyReads,
  table: SyncTable,
  uid: string,
): Promise<VersionStamp | undefined> {
  const key = batchKey(table, uid);
  if (reads.tombstones.has(key)) return reads.tombstones.get(key);
  return readTombstone(driver, table, uid);
}

/** What one op contributed: its effects, and the §13.2 copy it earned. */
interface OpOutcome {
  effects: BatchStatement[];
  /** The losing values, by payload field name — what the copy shows as `kept`. */
  lostFields: Record<string, unknown>;
  /** The winning values this apply wrote over them. */
  wonFields: Record<string, unknown>;
  /** The losing row as this device still holds it (empty when nothing lost). */
  held: readonly HeldConflictRow[];
  /** What the rest of this batch should now assume about the record. */
  next?: BatchEntry;
}

const EMPTY_OUTCOME: OpOutcome = {
  effects: [],
  lostFields: {},
  wonFields: {},
  held: [],
};

/**
 * §4's merge for one op on a row this device holds.
 *
 * Field by field: the incoming stamp for a field (its own if the op carried
 * one, else the op's stamp) is compared with the stamp this device holds for
 * that field, and the loser's value is simply not written. The row's stamp
 * entry becomes the merge's outcome — the highest stamp involved — so a third
 * peer recomputing the merge reaches the same answer (§4.5).
 *
 * A field whose local value is outranked is a §13.2 loser: the row as this
 * device held it is archived, on this device, in the same transaction. Two
 * kinds of table opt out — a check-in is not content, and an overwritten
 * reminder definition is not either — and `CONFLICT_TRASH_TYPES` is the list.
 */
function mergeOp(
  op: PeerOp,
  held: HeldRow,
  stamp: VersionStamp,
  fieldStamps: Record<string, VersionStamp>,
  now: string,
  fields: Record<string, unknown> = parsePayload(op),
  /**
   * Fields that land regardless of stamp order. Two rules need it: an
   * inbox conversion is terminal (it must not lose to a higher archive
   * stamp), and a transfer fee whose category is gone must unlink and
   * zero together or the row's CHECK wedges the batch. The row stamp
   * still ends at the highest stamp involved, so nothing regresses.
   */
  forceFields?: ReadonlySet<string>,
): OpOutcome {
  const table = op.entity_table as SyncTable;
  const mergedFields: Record<string, VersionStamp> = { ...held.fieldStamps };
  const assignments: string[] = [];
  const params: unknown[] = [];
  const lostFields: Record<string, unknown> = {};
  const wonFields: Record<string, unknown> = {};
  const won: Record<string, unknown> = {};
  const moved: VersionStamp[] = [];

  for (const [field, value] of Object.entries(fields)) {
    const destination = destinationOf(table, field, op);
    const incoming = fieldStamps[field] ?? stamp;
    const local = held.fieldStamps[field] ?? held.stamp;
    if (!outranks(incoming, local) && !forceFields?.has(field)) {
      // This device's value stands, and the peer's value is the loser — which
      // the PEER archives, on its own device (§13.2). Nothing to copy here.
      continue;
    }

    // The incoming value wins, so the value this device was holding is the
    // §13.2 loser and is archived here, in this same transaction — unless
    // the two sides agree, because a field both devices left alone is not a
    // conflict. A foreign key is compared by presence only: one side holds a
    // local row number and the other a uid, so the numbers are not comparable.
    const localValue = held.row[destination.column] ?? null;
    const disagrees =
      destination.parent === undefined
        ? localValue !== (value ?? null)
        : (localValue === null) !== (value === null || value === undefined);
    if (disagrees && !held.pending) {
      lostFields[field] = localValue;
      wonFields[field] = value ?? null;
    }
    const resolved = resolveValue(value, destination.parent);
    assignments.push(`"${destination.column}" = ${resolved.sql}`);
    params.push(...resolved.params);
    // A forced field keeps the higher of the two stamps: the value landed
    // by rule, not by order, and the next merge must not read it as older
    // than the write it replaced.
    mergedFields[field] =
      local !== undefined && compareStamps(local, incoming) > 0
        ? local
        : incoming;
    moved.push(incoming);
    won[destination.column] = value ?? null;
  }

  if (assignments.length === 0) {
    // §7.2: a stale op — or this very op, delivered again — writes nothing.
    return { ...EMPTY_OUTCOME, lostFields, wonFields };
  }

  // The record's stamp is the highest stamp behind any value it now holds, so
  // the next comparison starts from the merge's outcome (§4.2).
  const outcome = highest([...(held.stamp ? [held.stamp] : []), ...moved]);
  return {
    effects: [
      {
        sql: `UPDATE "${table}" SET ${assignments.join(", ")} WHERE uid = ?`,
        params: [...params, op.entity_uid],
      },
      rowStampStatement(
        table,
        op.entity_uid,
        outcome ?? stamp,
        mergedFields,
        now,
      ),
    ],
    lostFields,
    wonFields,
    held:
      Object.keys(lostFields).length > 0 && CONFLICT_TRASH_TYPES[table]
        ? [{ table, uid: op.entity_uid, row: held.row }]
        : [],
    next: {
      held: {
        row: { ...held.row, ...won },
        stamp: outcome ?? stamp,
        fieldStamps: mergedFields,
        pending: held.pending,
      },
    },
  };
}

/**
 * The complete-row write a vault op lands (§12.3, §4.4).
 *
 * An upsert by uid rather than an UPDATE: after a rotation the incoming set is
 * written into a table this batch has just emptied, and even without one the
 * payload is the whole sealed row, so an insert and an update are the same
 * write. Every column present in the payload lands, and nothing else is
 * touched — the row is aggregate-atomic, not field-merged.
 */
function vaultUpsertStatement(
  op: PeerOp,
  fields: Record<string, unknown>,
): BatchStatement {
  const columns: string[] = ["uid"];
  const values: string[] = ["?"];
  const params: unknown[] = [op.entity_uid];
  for (const [field, value] of Object.entries(fields)) {
    const destination = destinationOf("vault_items", field, op);
    columns.push(`"${destination.column}"`);
    values.push("?");
    params.push(value ?? null);
  }
  const updates = columns
    .filter((column) => column !== "uid")
    .map((column) => `${column} = excluded.${column}`);
  return {
    sql: `INSERT INTO vault_items (${columns.join(", ")})
          VALUES (${values.join(", ")})
          ON CONFLICT(uid) DO UPDATE SET ${updates.join(", ")}`,
    params,
  };
}

/**
 * §12.3's vault path — the ONE table-specific branch the spec orders.
 *
 * Two things differ from §4's field merge, and both are the clause:
 *
 *  - **aggregate-atomic (§4.4).** A vault row is a sealed triple, so the op is
 *    compared as a WHOLE row: the winner's ciphertext/salt/iv land together or
 *    none of them does. There is no per-field winner and no §13.2 copy — a
 *    losing vault value is not content, so Vault stays out of
 *    `CONFLICT_TRASH_TYPES`.
 *  - **generation-aware (§12.3).** A rotation re-seals every item and sends it
 *    as an `update`, so after the wipe an op for a record this device does not
 *    hold still writes it (`adopt`). §5.3's "an edit for a missing record
 *    writes nothing" exists because an ordinary edit names only its fields;
 *    a vault payload always carries the whole row.
 */
async function composeVaultOp(
  driver: DataDriver,
  op: PeerOp,
  now: string,
  overlay: Map<string, BatchEntry>,
  reads: ApplyReads,
  adopt: boolean,
): Promise<OpOutcome> {
  const table = "vault_items" as const;
  const stamp = opStamp(op);
  const key = batchKey(table, op.entity_uid);
  const prior = overlay.get(key);
  // After a wipe nothing this device holds is part of the new generation, and
  // nothing this batch composed before it survived it either.
  const held = adopt
    ? undefined
    : prior !== undefined
      ? "held" in prior
        ? prior.held
        : undefined
      : await heldFor(driver, reads, table, op.entity_uid);
  const tombstone = adopt
    ? undefined
    : prior !== undefined
      ? "gone" in prior
        ? prior.gone
        : undefined
      : await tombstoneFor(driver, reads, table, op.entity_uid);

  if (op.op === "delete") {
    if (tombstone !== undefined && tombstone.opId === op.op_id) {
      return EMPTY_OUTCOME; // §7.2: already applied.
    }
    const effects: BatchStatement[] = [];
    const removed = held !== undefined && outranks(stamp, held.stamp);
    if (removed) {
      effects.push({
        sql: 'DELETE FROM "vault_items" WHERE uid = ?',
        params: [op.entity_uid],
      });
      effects.push({
        sql: "DELETE FROM sync_row_stamps WHERE entity_table = ? AND entity_uid = ?",
        params: [table, op.entity_uid],
      });
    }
    effects.push(tombstoneStatement(table, op.entity_uid, stamp, now));
    return {
      ...EMPTY_OUTCOME,
      effects,
      next: removed || held === undefined ? { gone: stamp } : undefined,
    };
  }

  if (!adopt) {
    // §5.3: a record a tombstone still outranks stays dead.
    if (
      held === undefined &&
      tombstone !== undefined &&
      outranks(tombstone, stamp)
    ) {
      return EMPTY_OUTCOME;
    }
    // §4.4: the row's stamp decides the whole row, so an op that does not
    // outrank what this device holds writes none of its three fields.
    if (held !== undefined && !outranks(stamp, held.stamp)) {
      return EMPTY_OUTCOME;
    }
  }

  const { fields } = splitVaultMetadata(parsePayload(op));
  const stamps: Record<string, VersionStamp> = {};
  const row: Record<string, unknown> = { uid: op.entity_uid };
  for (const [field, value] of Object.entries(fields)) {
    stamps[field] = stamp;
    row[field] = value ?? null;
  }
  return {
    ...EMPTY_OUTCOME,
    effects: [
      vaultUpsertStatement(op, fields),
      rowStampStatement(table, op.entity_uid, stamp, stamps, now),
    ],
    next: { held: { row, stamp, fieldStamps: stamps } },
  };
}

/**
 * One op, applied (§7). Reads what this device holds, decides by §4's order,
 * and returns the statements plus any losing value a §13.2 copy must keep.
 *
 * `adopt` is §12.3's one exception: after a generation change has wiped the
 * local vault, the incoming set is written whole rather than compared.
 */
/**
 * The payload with every foreign key that names a loser uid rewritten to the
 * winner it folded onto. Only the parent keys carry a uid; every other field is
 * a value, never an identity.
 */
async function resolveParentUids(
  aliases: UidAliases,
  table: SyncTable,
  fields: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const parents = FOREIGN_KEYS[table];
  if (parents === undefined) return fields;
  let resolved: Record<string, unknown> | null = null;
  for (const [field, parent] of Object.entries(parents)) {
    const value = fields[field];
    if (typeof value !== "string") continue;
    const winner = resolveUid(aliases, parent, value);
    if (winner === value) continue;
    resolved ??= { ...fields };
    resolved[field] = winner;
  }
  return resolved ?? fields;
}

/**
 * D-6's guard: the first foreign key in `fields` that names no parent this
 * device — or this batch — holds.
 *
 * A payload's parent uid that resolves to nothing (after alias resolution)
 * would become a subselect returning NULL: a `NOT NULL` foreign key refuses the
 * whole batch, and every redelivery refuses identically, which is a permanent
 * wedge. The guard finds that op BEFORE its statement is composed. A parent
 * created earlier in the same batch counts as held: it is not committed yet,
 * but it will be when this batch's statements run.
 */
async function missingParent(
  driver: DataDriver,
  overlay: Map<string, BatchEntry>,
  table: SyncTable,
  fields: Record<string, unknown>,
): Promise<{ field: string; parent: SyncTable; uid: string } | undefined> {
  const parents = FOREIGN_KEYS[table];
  if (parents === undefined) return undefined;
  for (const [field, parent] of Object.entries(parents)) {
    const uid = fields[field];
    if (typeof uid !== "string") continue;
    const prior = overlay.get(batchKey(parent, uid));
    if (prior !== undefined) {
      if ("held" in prior) continue;
      return { field, parent, uid };
    }
    // A nullable key survives a missing parent as NULL (a deleted shop leaves
    // its jobs shopless), so it is not a wedge and the create lands unlinked.
    const column = `${field.slice(0, -"_uid".length)}_id`;
    if (isNullableForeignKey(table, column)) continue;
    const [row] = await driver.query<{ one: number }>(
      `SELECT 1 AS one FROM "${parent}" WHERE uid = ?`,
      [uid],
    );
    if (row === undefined) return { field, parent, uid };
  }
  return undefined;
}

/**
 * D-6's dropped-with-trace outcome: the op writes nothing for its record, and a
 * §13.2 mutable entity's named fields are archived on this device instead of
 * vanishing. Never a batch failure — the ops after it still apply (§7.7).
 */
async function droppedOpOutcome(
  driver: DataDriver,
  op: PeerOp,
  fields: Record<string, unknown>,
  label: string = DROPPED_OP_COPY_LABEL,
): Promise<OpOutcome> {
  return {
    ...EMPTY_OUTCOME,
    effects: await droppedOpCopyStatements(
      driver,
      op.entity_table as SyncTable,
      op.entity_uid,
      fields,
      undefined,
      label,
    ),
  };
}

/**
 * True when an update is a repeating reminder's settle, spelled exactly as
 * the ticker emits it: `{ remind_at: <next occurrence>, fired: 0 }` and
 * nothing else.
 *
 * That shape is also a bare time edit's, so the held row decides: the new
 * time must be an exact later occurrence of the held schedule (one period
 * at a time, the same walk `nextReminderAt` takes through an overdue
 * catch-up). A time edit to any other moment — or one carrying a title or
 * repeat change beside it — stays a definition edit either device may
 * make. The one casualty is a non-creator deliberately re-arming to
 * exactly the next occurrence with no other change: indistinguishable
 * from the settle §13.1 reserves to the creator, and refused as one.
 */
function isRepeatingSettle(
  fields: Record<string, unknown>,
  held: HeldRow,
): boolean {
  const keys = Object.keys(fields);
  if (keys.length !== 2 || fields.fired !== 0) return false;
  const next = fields.remind_at;
  const repeat = held.row.repeat;
  const current = held.row.remind_at;
  if (typeof next !== "string" || typeof current !== "string") return false;
  if (next <= current) return false;
  if (repeat !== "daily" && repeat !== "weekly" && repeat !== "monthly") {
    return false;
  }
  let candidate = current;
  for (let step = 0; step < 1000; step += 1) {
    candidate =
      repeat === "daily"
        ? addDaysToDateTime(candidate, 1)
        : repeat === "weekly"
          ? addDaysToDateTime(candidate, 7)
          : addMonthsToDateTime(candidate, 1);
    if (candidate === next) return true;
    if (candidate > next) return false;
  }
  return false;
}

/**
 * True when a transfer payload names a fee category this device (and this
 * batch) does not hold — deleted here while the sender still had it.
 */
async function feeCategoryGone(
  driver: DataDriver,
  overlay: Map<string, BatchEntry>,
  fields: Record<string, unknown>,
): Promise<boolean> {
  const uid = fields.fee_category_uid;
  if (typeof uid !== "string" || uid.length === 0) return false;
  const prior = overlay.get(batchKey("expense_categories", uid));
  if (prior !== undefined) return !("held" in prior);
  const [row] = await driver.query<{ one: number }>(
    `SELECT 1 AS one FROM "expense_categories" WHERE uid = ?`,
    [uid],
  );
  return row === undefined;
}

async function composeOp(
  driver: DataDriver,
  op: PeerOp,
  now: string,
  overlay: Map<string, BatchEntry>,
  aliases: UidAliases,
  reads: ApplyReads,
  origin: Origin,
  adopt = false,
): Promise<OpOutcome> {
  const table = op.entity_table as SyncTable;
  if (table === "vault_items") {
    return composeVaultOp(driver, op, now, overlay, reads, adopt);
  }
  const stamp = opStamp(op);
  const delivered = parseFieldStamps(op);
  // A payload names its parents by uid, and a uid this batch has folded is a
  // loser: resolve it to the winner before anything is composed with it.
  let fields = await resolveParentUids(aliases, table, parsePayload(op));
  // Parent sums/status are derived by triggers from child rows; ignore any
  // derived field a peer payload carries instead of writing it.
  fields = Object.fromEntries(
    Object.entries(fields).filter(([field]) => !isDerivedField(table, field)),
  );
  if (
    table === "inbox_items" &&
    op.op === "update" &&
    fields.status === "converted" &&
    typeof fields.converted_type === "string" &&
    fields.converted_id === undefined
  ) {
    // Protocol v2: the conversion payload names no local row id. Store the
    // marker instead of a phone's id, which would be dangling here.
    fields = { ...fields, converted_id: NO_LOCAL_TARGET };
  }
  const key = batchKey(table, op.entity_uid);
  const prior = overlay.get(key);

  // §7.6: what THIS batch already did to the record outranks what the last
  // commit left behind — an op after a create in the same batch must see the
  // row the create is about to write, not the absence it is replacing.
  const held =
    prior !== undefined
      ? "held" in prior
        ? prior.held
        : undefined
      : await heldFor(driver, reads, table, op.entity_uid);
  const tombstone =
    prior !== undefined
      ? "gone" in prior
        ? prior.gone
        : undefined
      : await tombstoneFor(driver, reads, table, op.entity_uid);

  // FixWave Session 1: conversion is terminal. An archive or unarchive (or a
  // second conversion) landing on a row this device already holds as converted
  // writes nothing — the alternation of archive and convert on the two devices
  // used to leave status/converted columns that fail the table's CHECK.
  if (
    op.op === "update" &&
    table === "inbox_items" &&
    held !== undefined &&
    held.row.status === "converted"
  ) {
    return { ...EMPTY_OUTCOME, next: { held } };
  }

  if (op.op === "delete") {
    if (tombstone !== undefined && tombstone.opId === op.op_id) {
      return EMPTY_OUTCOME; // §7.2: already applied.
    }
    const effects: BatchStatement[] = [];
    const removed = held !== undefined && outranks(stamp, held.stamp);
    if (removed) {
      // Cascade-with-trace: a concurrent child create can land before this
      // parent delete and the FK would refuse the whole batch for ever. The
      // parent delete removes referencing synced children (with a tombstone
      // and a trace copy where Trash keeps one) and unlinks nullable keys.
      if (typeof held.row.id === "number" && !held.pending) {
        effects.push(
          ...(await cascadeDeleteStatements(
            driver,
            table,
            held.row.id,
            stamp,
            now,
            new Set(),
          )),
        );
      }
      effects.push({
        sql: `DELETE FROM "${table}" WHERE uid = ?`,
        params: [op.entity_uid],
      });
      effects.push({
        sql: "DELETE FROM sync_row_stamps WHERE entity_table = ? AND entity_uid = ?",
        params: [table, op.entity_uid],
      });
    }
    // §5.3: a row that outranks the delete survives it — and the tombstone is
    // still written, with its own stamp, so the next op has something to
    // compare against. The guard keeps an older delete from displacing a newer.
    effects.push(tombstoneStatement(table, op.entity_uid, stamp, now));
    return {
      ...EMPTY_OUTCOME,
      effects,
      // The row is gone either way as far as later ops are concerned: either
      // this delete removed it, or it was never here to remove.
      next: removed || held === undefined ? { gone: stamp } : undefined,
    };
  }

  if (held === undefined) {
    // §5.3: a record the tombstone still outranks stays dead, and re-delivery
    // of an op the tombstone already answered changes nothing.
    if (tombstone !== undefined && outranks(tombstone, stamp)) {
      return EMPTY_OUTCOME;
    }
    // Resurrection needs the whole record, and only a create op carries it. A
    // field-level edit cannot rebuild the row it edits here: inserting the
    // fields it names would either break the table's constraints (wedging
    // every later batch on the same op) or converge the two devices on a
    // half-row. So the row is not written (§5.3) — and, where the table is a
    // §13.2 mutable entity, the fields the op named are archived in local
    // trash instead of vanishing, so an acked edit is never a silent loss.
    if (op.op !== "create") {
      return await droppedOpOutcome(driver, op, fields, ABSENT_ROW_COPY_LABEL);
    }
    const identity = await identityOf(
      driver,
      table,
      fields,
      held !== undefined,
    );
    // §7.2: a create for a record this device already holds BY UID writes
    // nothing — that delivery is the same write arriving twice.
    if (identity.kind === "held") return EMPTY_OUTCOME;
    if (identity.kind === "fold") {
      // §8.4: the row holding this name under another uid IS this record. Its
      // `id` never changes, so every child already written against it stays
      // attached — and a child op that names the incoming uid now resolves,
      // because that uid is the row's from here on.
      const held = await heldFor(driver, reads, table, identity.localUid);
      if (held !== undefined) {
        // Ruling 1 (Phase C exit gate): the surviving uid is the §4 winner's.
        // Both devices compare these same two stamps and reach the same answer,
        // so the pair converges on ONE uid — where folding unconditionally left
        // each side holding the other's uid, swapped and still divergent.
        const localWins =
          held.stamp !== undefined && compareStamps(held.stamp, stamp) > 0;
        if (localWins) {
          // The local row outranks the incoming create: no re-key. The create
          // arrives as already held (§7.2), and the INCOMING uid is the loser
          // whose later ops resolve to this row.
          return {
            ...EMPTY_OUTCOME,
            effects: foldAliasStatements(
              aliases,
              table,
              op.entity_uid,
              identity.localUid,
              now,
            ),
            next: { held },
          };
        }
        // The incoming create wins, so the local row folds onto its uid and the
        // LOCAL uid is the loser.
        const rekeyed: HeldRow = {
          ...held,
          row: { ...held.row, uid: op.entity_uid },
        };
        const merged = mergeOp(op, rekeyed, stamp, delivered, now, fields);
        const fold = [
          ...foldAliasStatements(
            aliases,
            table,
            identity.localUid,
            op.entity_uid,
            now,
          ),
          ...foldStatements({ table, uid: op.entity_uid, fields }),
        ];
        const outcome: OpOutcome =
          merged.effects.length > 0
            ? { ...merged, effects: [...fold, ...merged.effects] }
            : {
                ...merged,
                // Nothing of the create outranked what the row already holds,
                // but the identity still folded: carry the row's own stamp
                // across to its new key, so §4.2 still sees the write its
                // values came from.
                effects: [
                  ...fold,
                  ...(held.stamp
                    ? [
                        rowStampStatement(
                          table,
                          op.entity_uid,
                          held.stamp,
                          held.fieldStamps,
                          now,
                        ),
                      ]
                    : []),
                ],
              };
        if (outcome.next === undefined) outcome.next = { held: rekeyed };
        return outcome;
      }
    }
    if (table === "transfers") {
      // A fee whose category is gone here (or named nowhere) cannot land:
      // the fee CHECK would wedge the batch. The transfer lands with the
      // fee explanation dropped, as a category-delete unlink leaves it.
      const fee = Number(fields.fee_cents ?? 0);
      const category = fields.fee_category_uid;
      if (
        fee > 0 &&
        (typeof category !== "string" ||
          category.length === 0 ||
          (await feeCategoryGone(driver, overlay, fields)))
      ) {
        fields = { ...fields, fee_cents: 0, fee_category_uid: null };
      } else if (fee === 0 && category != null) {
        fields = { ...fields, fee_category_uid: null };
      }
    }
    // D-6: a create naming a parent that is gone cannot land its foreign key.
    // It is dropped with a trace (a §13.2 copy where the table has one) and
    // the batch proceeds, instead of failing its constraints for ever.
    if ((await missingParent(driver, overlay, table, fields)) !== undefined) {
      return await droppedOpOutcome(driver, op, fields);
    }
    const inserted = insertStatements(op, fields, stamp, delivered, now);
    return {
      ...EMPTY_OUTCOME,
      effects: inserted.effects,
      next: { held: inserted.held },
    };
  }

  // §13.1 (FixWave Session 1): definition edits (title/time/repeat) are allowed
  // from either device; a settle/fire settles only a reminder the sender
  // created. The field matrix has no row context, so the row is checked here,
  // where it has just been read — and refused by name (§7.7) rather than
  // applied to a peer's reminder. A NULL creator never matches a mobile op.
  if (
    op.op === "update" &&
    table === "reminders" &&
    (reminderSettleNeedsCreator(fields) || isRepeatingSettle(fields, held)) &&
    !reminderUpdateOwnedBy(held.row.created_by_device_id, op.device_id)
  ) {
    throw new Error(
      `op ${op.device_id}#${op.seq} was refused: a device settles and fires only the reminders it created (§13.1).`,
    );
  }

  if (op.op === "update" && held !== undefined) {
    // FixWave Session 1: an expense with splits must not be edited from the
    // phone — the entry amount and its split parts would disagree. The edit is
    // dropped with a trace copy instead of wedging or half-writing.
    if (
      table === "expense_entries" &&
      origin === "mobile" &&
      typeof held.row.id === "number" &&
      !held.pending
    ) {
      const [split] = await driver.query<{ one: number }>(
        "SELECT 1 AS one FROM entry_splits WHERE entry_id = ? LIMIT 1",
        [held.row.id],
      );
      if (split !== undefined) {
        return await droppedOpOutcome(driver, op, fields, SPLIT_OP_COPY_LABEL);
      }
    }
    // FixWave Session 1: a rename colliding with a row the other device
    // created under the same natural key folds like a create — the loser uid
    // is aliased to the winner and its children are re-pointed. The stamp
    // order decides the winner, exactly as the create fold does, so both
    // devices converge on ONE uid whichever op arrives first.
    const natural = naturalKeyWhere(table, fields);
    if (natural !== null) {
      // No pending exclusion: a create and its rename can ride one batch
      // (Beta created, renamed to Shared, both ferried together), and the
      // fold statements are SQL that runs after the create's insert in
      // the same transaction. Skipping pending rows left the rename to
      // merge straight into the UNIQUE name and wedge the batch.
      const [found] = await driver.query<{ uid: string }>(
        `SELECT uid FROM "${table}" WHERE ${natural.sql} AND uid IS NOT NULL AND uid != ? LIMIT 1`,
        [...natural.params, op.entity_uid],
      );
      // The colliding row may itself be pending in this batch (created
      // under the target name moments ago); the database cannot see it
      // yet, so the overlay is asked too.
      let collision = found;
      let overlayOther: HeldRow | undefined;
      if (collision !== undefined) {
        // This batch may already have deleted or renamed the row the
        // database still shows; the overlay is the current truth.
        const prior = overlay.get(batchKey(table, collision.uid));
        if (prior !== undefined) {
          if ("gone" in prior || prior.held.row.name !== fields.name) {
            collision = undefined;
          } else {
            overlayOther = prior.held;
          }
        }
      }
      if (collision === undefined && typeof fields.name === "string") {
        for (const [key, entry] of overlay) {
          if (!key.startsWith(`${table}\u0000`) || !("held" in entry)) {
            continue;
          }
          const uid = key.slice(table.length + 1);
          if (uid !== op.entity_uid && entry.held.row.name === fields.name) {
            collision = { uid };
            overlayOther = entry.held;
            break;
          }
        }
      }
      if (collision !== undefined) {
        const other =
          overlayOther ?? (await heldFor(driver, reads, table, collision.uid));
        if (other !== undefined) {
          const localWins =
            other.stamp !== undefined && compareStamps(other.stamp, stamp) > 0;
          if (localWins) {
            const effects = [
              ...foldAliasStatements(
                aliases,
                table,
                op.entity_uid,
                collision.uid,
                now,
              ),
              ...repointChildrenStatements(table, op.entity_uid, collision.uid),
              {
                sql: `DELETE FROM "${table}" WHERE uid = ?`,
                params: [op.entity_uid],
              },
              {
                sql: "DELETE FROM sync_row_stamps WHERE entity_table = ? AND entity_uid = ?",
                params: [table, op.entity_uid],
              },
            ];
            overlay.set(batchKey(table, collision.uid), { held: other });
            return {
              ...EMPTY_OUTCOME,
              effects,
              next: { held: other },
            };
          }
          const fold = [
            ...foldAliasStatements(
              aliases,
              table,
              collision.uid,
              op.entity_uid,
              now,
            ),
            ...foldStatements({ table, uid: op.entity_uid, fields }),
          ];
          const merged = mergeOp(op, held, stamp, delivered, now, fields);
          return { ...merged, effects: [...fold, ...merged.effects] };
        }
      }
    }
  }

  // Fields that land by rule, not stamp order (see `mergeOp`).
  const forceFields = new Set<string>();
  if (
    table === "inbox_items" &&
    op.op === "update" &&
    fields.status === "converted" &&
    typeof fields.converted_type === "string" &&
    held.row.status !== "converted"
  ) {
    // Conversion is terminal: the target record exists on the converting
    // device, so the capture is converted here too — even when a
    // concurrent archive carries the higher stamp. Without this the two
    // devices diverged for ever: one converted, one archived, and every
    // later archive was dropped on the converted side.
    forceFields.add("status");
    forceFields.add("converted_type");
    if ("converted_id" in fields) forceFields.add("converted_id");
  }
  if (table === "transfers" && op.op === "update") {
    // The fee CHECK, on the row as this update would leave it: a fee with
    // no category (deleted here, or unlinked by the op) or a category
    // with no fee cannot land. Unlink and zero together, forced, so a
    // higher held stamp on either half cannot resurrect the violation.
    const feeAfter = Number(fields.fee_cents ?? held.row.fee_cents ?? 0);
    const categoryAfter =
      "fee_category_uid" in fields
        ? typeof fields.fee_category_uid === "string" &&
          !(await feeCategoryGone(driver, overlay, fields))
          ? fields.fee_category_uid
          : null
        : (held.row.fee_category_id ?? null);
    // Only a half that would actually land can break the CHECK: a stale
    // fee edit that loses its merge leaves the held pair untouched.
    const lands = (field: string): boolean =>
      outranks(
        delivered[field] ?? stamp,
        held.fieldStamps[field] ?? held.stamp,
      );
    const breaksCheck =
      (feeAfter > 0 &&
        categoryAfter === null &&
        ("fee_category_uid" in fields || lands("fee_cents"))) ||
      (feeAfter === 0 &&
        categoryAfter !== null &&
        ("fee_category_uid" in fields || lands("fee_cents")));
    if (breaksCheck) {
      fields = { ...fields, fee_cents: 0, fee_category_uid: null };
      forceFields.add("fee_cents");
      forceFields.add("fee_category_uid");
    }
  }

  const merged = mergeOp(
    op,
    held,
    stamp,
    delivered,
    now,
    fields,
    forceFields.size > 0 ? forceFields : undefined,
  );
  // A stale op writes nothing, so there is nothing to guard and nothing to
  // copy — only an op whose values would land can be dropped for its parent.
  if (
    merged.effects.length > 0 &&
    (await missingParent(driver, overlay, table, fields)) !== undefined
  ) {
    return await droppedOpOutcome(driver, op, fields);
  }
  return merged;
}

/**
 * Cascade-with-trace for a parent delete that lands while referencing synced
 * children exist (FixWave Session 1). NOT NULL children are deleted with their
 * own tombstone under the parent delete's stamp (and a trace copy where Trash
 * has a type); nullable foreign keys are unlinked instead. Recurses through a
 * child's own children (an entry's splits) before deleting it.
 */
async function cascadeDeleteStatements(
  driver: DataDriver,
  table: SyncTable,
  parentId: number,
  stamp: VersionStamp,
  now: string,
  visited: Set<string>,
): Promise<BatchStatement[]> {
  const statements: BatchStatement[] = [];
  for (const ref of childReferencesOf(table)) {
    const rows = await driver.query<Record<string, unknown>>(
      `SELECT * FROM "${ref.child}" WHERE "${ref.column}" = ?`,
      [parentId],
    );
    if (rows.length === 0) continue;
    if (ref.nullable) {
      // Desktop-only children (recurring payments, payables) land here
      // too: unlinking is exactly what the local delete repositories do,
      // and leaving them pointing at the deleted parent wedged the batch
      // on their foreign keys. A transfer's fee category zeroes its fee
      // in the same statement (`unlinkAssignments`), or the fee CHECK
      // wedges it instead.
      statements.push({
        sql: `UPDATE "${ref.child}" SET ${unlinkAssignments(ref.child, ref.column)} WHERE "${ref.column}" = ?`,
        params: [parentId],
      });
      continue;
    }
    if (!ref.synced) continue; // unreachable: desktop-only keys are nullable
    for (const row of rows) {
      const childUid = row.uid;
      const childId = row.id;
      if (typeof childUid === "string" && childUid.length > 0) {
        const visitKey = `${ref.child}\u0000${childUid}`;
        if (visited.has(visitKey)) continue;
        visited.add(visitKey);
      }
      if (typeof childId === "number") {
        statements.push(
          ...(await cascadeDeleteStatements(
            driver,
            ref.child as SyncTable,
            childId,
            stamp,
            now,
            visited,
          )),
        );
      }
      if (typeof childUid === "string" && childUid.length > 0) {
        statements.push(
          ...(await droppedOpCopyStatements(
            driver,
            ref.child as SyncTable,
            childUid,
            row,
          )),
        );
        statements.push({
          sql: `DELETE FROM "${ref.child}" WHERE uid = ?`,
          params: [childUid],
        });
        statements.push({
          sql: "DELETE FROM sync_row_stamps WHERE entity_table = ? AND entity_uid = ?",
          params: [ref.child, childUid],
        });
        statements.push(
          tombstoneStatement(ref.child as SyncTable, childUid, stamp, now),
        );
      } else if (typeof childId === "number") {
        statements.push({
          sql: `DELETE FROM "${ref.child}" WHERE id = ?`,
          params: [childId],
        });
      }
    }
  }
  return statements;
}

/**
 * Apply a peer's operations: ONE batch, the caller's one transaction.
 *
 * Every op is validated first (§7.1), so a refused op refuses the batch with
 * zero effects (§7.7) — nothing here is half-applied, nothing silently skipped.
 * The statements are wrapped by `applyStatements`, so the cursor moves only if
 * the whole batch commits (§6.4).
 */
export async function applyOps(
  driver: DataDriver,
  request: ApplyRequest,
): Promise<BatchStatement[]> {
  const { peerId, ops, origin } = request;
  if (ops.length === 0) return [];
  for (const op of ops) validate(op, request);

  const now = new Date().toISOString();
  const copies: BatchStatement[] = [];
  const effects: BatchStatement[] = [];
  let replaced = 0;
  let highestSeq = 0;
  let highestCounter = 0;

  const overlay = new Map<string, BatchEntry>();
  /**
   * Ruling 1's decisions so far: loser uid → winner uid, per table. Loaded
   * whole, and the batch's own folds join it (audit M8).
   */
  const aliases: UidAliases = await loadAllAliases(driver);
  /** What this device holds and its tombstones, for every uid the batch names. */
  const reads: ApplyReads = await preloadReads(driver, ops);
  /**
   * The vault metadata this device holds (§12.3), read at most once per batch
   * — only a batch carrying vault ops needs it. The verifier matters as much
   * as the generation (FixWave Session 3): a phone's own generation-1 vault
   * and a desktop's generation-1 vault are two different sealed sets, and
   * mixing them leaves the phone's old items under a dead password.
   */
  let vaultLocal: VaultMetadata | null = null;
  let vaultGeneration: number | null = null;
  let vaultVerifier: string | null = null;
  /** Once the desktop's set has replaced the local one, every vault op in
   * this batch is adopted whole — no stamp comparison against wiped rows. */
  let vaultAdopted = false;
  /**
   * The newest generation whose §12.3 metadata this batch has written.
   *
   * Once per BATCH is not enough, and the difference is a real failure: a peer
   * that was away across a rotation pulls the pre-rotation create AND the
   * re-sealed update in one batch, so the generation it must end up holding is
   * the last one met, not the first. Writing the first leaves a verifier for the
   * old password beside items sealed with the new one — a vault that opens with
   * neither, which is the mix §12.3 exists to prevent.
   */
  let vaultMetadataGeneration: number | null = null;

  for (const op of ops) {
    // §6.4: the cursor advances past every op the batch carries, including one
    // this device decided to write nothing for — otherwise it is re-delivered
    // for ever.
    if (op.seq > highestSeq) highestSeq = op.seq;
    if (op.counter > highestCounter) highestCounter = op.counter;
    const table = op.entity_table as SyncTable;

    let adopt = false;
    if (op.entity_table === "vault_items") {
      const name = `op ${op.device_id}#${op.seq}`;
      const { metadata } = splitVaultMetadata(parsePayload(op));
      if (metadata.generation === null) {
        // Without a generation this device cannot tell whether the op may be
        // mixed with what it holds, and guessing is the F3 failure itself.
        throw new Error(`${name} carries no vault generation (§12.3).`);
      }
      if (vaultLocal === null) {
        vaultLocal = await readVaultMetadata(driver);
        vaultGeneration = vaultLocal.generation ?? 0;
        vaultVerifier = vaultLocal.verifier;
      }
      const currentGeneration = vaultGeneration ?? 0;
      const localExists =
        vaultLocal.generation !== null || vaultLocal.verifier !== null;
      // Different sealed password: the phone's own vault and the desktop's
      // are two sets, whatever the generation counters say. The desktop's
      // replaces the phone's whole — an upsert-alongside would keep phone
      // items sealed under a dead password (FixWave Session 3). This check
      // must come BEFORE the stale-generation skip below: a phone that
      // rotated its own vault to generation 2 beside a desktop still at
      // generation 1 would otherwise skip every desktop item, advance the
      // cursor past them, and then let the batch carriage wipe its vault
      // to empty — the desktop set lost for good.
      let verifierChanged = localExists && metadata.verifier !== vaultVerifier;
      if (metadata.generation < currentGeneration) {
        // A lower generation under a different verifier is one of two
        // things, and the counters alone cannot tell them apart:
        //
        // - this device's OWN vault, rotated standalone past the desktop's
        //   generation — the desktop's set must still replace it whole, or
        //   every desktop item is skipped past the cursor and the batch
        //   carriage then wipes this vault to empty;
        // - a stale op re-delivered after this device adopted the desktop's
        //   rotation — applying it would resurrect an item sealed under
        //   the old password (F3).
        //
        // Provenance tells them apart: an adopted desktop set carries sync
        // stamps (or tombstones) on its rows, a phone's own vault never
        // does — the same signal the carriage uses for phone-only rows.
        if (verifierChanged && !vaultAdopted) {
          const provenance = await driver.query<{ n: number }>(
            `SELECT
               (SELECT count(*) FROM sync_row_stamps
                 WHERE entity_table = 'vault_items')
             + (SELECT count(*) FROM sync_tombstones
                 WHERE entity_table = 'vault_items') AS n`,
          );
          if ((provenance[0]?.n ?? 0) > 0) verifierChanged = false;
        }
        // A generation this device has already left behind is a
        // re-delivered op from before a rotation: it writes nothing, and
        // none of its metadata.
        if (!verifierChanged) continue;
      }
      const generationChanged = metadata.generation > currentGeneration;
      if (generationChanged || verifierChanged) {
        // Decision 3: a new generation (or a different desktop vault) REPLACES
        // the local set. The wipe is a statement of this batch, so the
        // incoming generation lands in the same transaction — never beside
        // the outgoing one.
        effects.push(...vaultWipeStatements());
        for (const key of [...overlay.keys()]) {
          if (key.startsWith("vault_items\u0000")) overlay.delete(key);
        }
        vaultGeneration = metadata.generation;
        vaultVerifier = metadata.verifier;
        vaultLocal = {
          generation: metadata.generation,
          verifier: metadata.verifier,
        };
        vaultAdopted = true;
      }
      adopt = vaultAdopted;
      if (
        vaultMetadataGeneration === null ||
        metadata.generation > vaultMetadataGeneration
      ) {
        // Decision 2: this device's own settings, inside the batch that
        // applies the items — the phone's `vault.ts` reads exactly these. An
        // upsert, so a later generation in the same batch replaces the earlier
        // one instead of arriving beside it.
        effects.push(...vaultMetadataStatements(metadata));
        vaultMetadataGeneration = metadata.generation;
      }
    }

    // An op naming a uid this batch has already folded is an op about the
    // winner: the loser uid is only the name the sender still had for it.
    const foldedUid = resolveUid(aliases, table, op.entity_uid);
    const effective: PeerOp =
      foldedUid === op.entity_uid ? op : { ...op, entity_uid: foldedUid };

    const outcome = await composeOp(
      driver,
      effective,
      now,
      overlay,
      aliases,
      reads,
      origin,
      adopt,
    );
    if (outcome.next)
      overlay.set(
        batchKey(op.entity_table, effective.entity_uid),
        outcome.next,
      );
    if (outcome.held.length > 0) {
      // §5.5: the copy is written by the device that held the losing value,
      // in the winning apply's own transaction.
      replaced += 1;
      copies.push(
        ...conflictCopyStatements(
          [
            {
              table: op.entity_table as SyncTable,
              uid: effective.entity_uid,
              // This device holds the loser, so it writes the copy; the sender
              // is the other side of the pairing.
              loser: origin === "mobile" ? "desktop" : "mobile",
              label: CONFLICT_COPY_LABEL,
              kept: outcome.lostFields,
              won: outcome.wonFields,
            },
          ],
          outcome.held,
        ),
      );
    }
    effects.push(...outcome.effects);
  }

  // §4.2: the next local write outranks everything just merged. One statement
  // for the batch, because the clock only ever moves forward.
  const clock: BatchStatement = {
    sql: "UPDATE sync_state SET lamport = max(lamport, ?), updated_at = ? WHERE id = 1",
    params: [highestCounter, now],
  };

  if (replaced > 0 && request.replaced !== undefined) {
    request.replaced.count = replaced;
  }
  return applyStatements(peerId, highestSeq, [...copies, clock, ...effects]);
}
