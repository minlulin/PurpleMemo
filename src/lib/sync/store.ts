/**
 * Sync storage for protocol v1 — the write path of
 * `docs/ANDROID_SYNC_PROTOCOL.md` §1.2, §5, §6 and §10 over schema v9
 * (`src-tauri/src/schema.rs`, `MIGRATION_7_8`).
 *
 * This module owns the SQL and nothing else: it opens no connection, keeps no
 * state, replicates nothing and decides no conflict. Every writer returns
 * `BatchStatement[]` so the CALLER can put it in the same `driver.batch` as the
 * domain mutation. That shape is the clause: §6.1 says an outbox row and its
 * mutation commit together, and a helper that wrote on its own would make that
 * promise impossible to keep.
 *
 * The device id, the Lamport counter and the operation sequence are read
 * *inside* those statements with SQL subselects, so a concurrent writer cannot
 * observe a stale counter and the transaction's own row is the only source of
 * truth.
 */
import type {
  BatchStatement,
  DataDriver,
  Queryable,
} from "../../data/driver.ts";
import { todayLocal } from "../dates.ts";
import { SETTING_KEYS, settingsUpsertStatement } from "../settings.ts";
import {
  TRASH_CONFLICT_KIND,
  TRASH_SNAPSHOT_COLUMNS,
  TRASH_SNAPSHOT_VERSION,
  type TrashConflictCopy,
  type TrashEntityType,
} from "../trash.ts";
import {
  CONFLICT_COPY_LABEL,
  type ConflictLoser,
  conflictLosers,
  type SyncedRow,
} from "./bootstrap.ts";
import {
  compareStamps,
  isDerivedField,
  isSyncTable,
  type OpKind,
  SYNC_TABLES,
  type SyncTable,
  type VersionStamp,
} from "./protocol.ts";

export interface SyncState {
  deviceId: string;
  /** §10.2: bumped by a restore; a peer paired at an older value re-pairs. */
  dataGeneration: number;
  /** §4.2: the Lamport counter, the newest local stamp. */
  lamport: number;
  /** §1.3: the last operation sequence handed out, durable across pruning. */
  lastSeq: number;
  rePairRequired: boolean;
}

export interface PeerRow {
  device_id: string;
  pairing_id: string | null;
  display_name: string;
  public_key: string | null;
  generation: number;
  cursor_in: number;
  cursor_out: number;
  revoked_at: string | null;
  created_at: string;
}

export interface OutboxRow {
  id: number;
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
  created_at: string;
}

export interface TombstoneRow {
  id: number;
  entity_table: string;
  entity_uid: string;
  counter: number;
  device_id: string;
  op_id: string;
  deleted_at: string;
}

/** A field's stamp in the §4.3 sense, as stored in `sync_outbox.field_stamps`. */
export interface FieldStamp {
  counter: number;
  deviceId: string;
  opId: string;
}

export interface OutboxEntry {
  table: string;
  uid: string;
  kind: OpKind;
  /** The changed field values. Ignored for `delete`. */
  fields?: Record<string, unknown>;
  /** Per-field stamps; every field in `fields` should have one. */
  fieldStamps?: Record<string, FieldStamp>;
  /** The stamp the writer saw, for §4.5's diagnostics. */
  baseCounter?: number;
}

/**
 * A condition a mutation's sync record must still satisfy (§6.1).
 *
 * A conditional write — "insert this row only while the capture is still
 * open" — can legitimately insert nothing, and recording an op for a row this
 * device does not hold would send a peer a create for a record that never
 * existed here. The guard is evaluated in the SAME statements that record the
 * op and the row stamp, so the choice is made by the transaction, not by a
 * read before it.
 *
 * `sql` must be a SELECT (it is wrapped in `EXISTS`), and `params` are its
 * bound values, appended after each statement's own. Deletes are not
 * supported: their tombstone has its own rule (§5.1) and no caller needs a
 * conditional one yet.
 */
export interface OutboxGuard {
  sql: string;
  params?: readonly unknown[];
}

function nowIso(now: Date): string {
  return now.toISOString();
}

/**
 * Nothing outside the allowlist may enter the outbox or a tombstone. §2.2
 * keeps credentials, settings and the sync bookkeeping tables out of sync
 * entirely, and an op that reaches the transport for an excluded table is a
 * leak, not a bug report.
 */
export function assertSyncTable(table: string): asserts table is SyncTable {
  if (!isSyncTable(table)) {
    throw new Error(
      `${table} is not on the sync allowlist (§2.2); it must never enter the outbox or a tombstone`,
    );
  }
}

/**
 * §4.3's per-field stamps for a local write: every field the write touches is
 * stamped with the op's own stamp, and every OTHER field keeps the stamp it
 * already had.
 *
 * Merging rather than replacing is the whole point. A row stamp that dropped
 * the fields it did not touch would make the next merge read those fields as
 * "stamped by this device's latest write", so a peer's older edit of a
 * different field would lose a comparison it should win — two devices editing
 * two different fields would silently keep only one edit.
 *
 * Built in SQL because the stamp is the transaction's own counter
 * (`sync_state.lamport`), which this module never reads into TypeScript: a
 * value read before the batch would be exactly the stale counter the store's
 * subselects exist to avoid.
 */
function perFieldStamps(
  table: SyncTable,
  uid: string,
  opId: string,
  fields: Record<string, unknown>,
  provided?: Record<string, FieldStamp>,
): { sql: string; params: unknown[] } {
  // An explicit map (a caller merging on a peer's behalf) is patched over the
  // held stamps exactly as a writer's own fields are: the fields it does not
  // name keep the stamps they already had.
  const patch = provided
    ? { sql: "?", params: [JSON.stringify(provided)] }
    : {
        sql: `(SELECT json_group_object(
                 touched.key,
                 json_object(
                   'counter', (SELECT lamport FROM sync_state WHERE id = 1),
                   'deviceId', (SELECT device_id FROM sync_state WHERE id = 1),
                   'opId', ?))
               FROM json_each(?) AS touched)`,
        params: [opId, JSON.stringify(fields)],
      };
  return {
    sql: `json_patch(
            COALESCE((SELECT held.field_stamps FROM sync_row_stamps held
                       WHERE held.entity_table = ? AND held.entity_uid = ?), '{}'),
            COALESCE(${patch.sql}, '{}'))`,
    params: [table, uid, ...patch.params],
  };
}

/** The one-row bump every enqueued mutation uses (§4.2, §1.3). */
function bumpClock(now: string): BatchStatement {
  return {
    sql: "UPDATE sync_state SET lamport = lamport + 1, last_seq = last_seq + 1, updated_at = ? WHERE id = 1",
    params: [now],
  };
}

/**
 * §5.1/§5.2: a delete leaves a tombstone. The upsert matters for a row that is
 * deleted twice (or deleted, then re-created and deleted again): the newest
 * delete owns the record, and a second tombstone row would make the peers'
 * acknowledgement bookkeeping ambiguous.
 */
function tombstoneStatement(
  table: SyncTable,
  uid: string,
  opId: string,
  now: string,
): BatchStatement {
  return {
    sql: `INSERT INTO sync_tombstones (entity_table, entity_uid, counter, device_id, op_id, deleted_at)
          VALUES (?, ?, (SELECT lamport FROM sync_state WHERE id = 1), (SELECT device_id FROM sync_state WHERE id = 1), ?, ?)
          ON CONFLICT(entity_table, entity_uid) DO UPDATE SET
            counter = excluded.counter,
            device_id = excluded.device_id,
            op_id = excluded.op_id,
            deleted_at = excluded.deleted_at`,
    params: [table, uid, opId, now],
  };
}

/**
 * §6.1: the statements that make one mutation durable for sync. Batched with
 * the domain write, they commit or roll back as one unit.
 *
 * The `seq`/`counter`/`device_id` values come from `sync_state` inside the
 * transaction, so two mutations in one batch get two distinct sequences.
 */
export function outboxStatements(
  entries: readonly OutboxEntry[],
  now: Date = new Date(),
  guard?: OutboxGuard,
): BatchStatement[] {
  const stamp = nowIso(now);
  const statements: BatchStatement[] = [];
  const guardParams = guard?.params ?? [];
  for (const entry of entries) {
    assertSyncTable(entry.table);
    if (guard !== undefined && entry.kind === "delete") {
      throw new Error(
        "a guarded outbox entry may not be a delete: a conditional delete needs its own tombstone rule",
      );
    }
    const opId = crypto.randomUUID();
    // The clock still advances when the guard fails: a sequence gap is
    // harmless (§1.3), and skipping the bump would need the guard to be read
    // into TypeScript — the stale counter these subselects exist to avoid.
    statements.push(bumpClock(stamp));
    const outboxParams = [
      opId,
      entry.table,
      entry.uid,
      entry.kind,
      entry.baseCounter ?? 0,
      JSON.stringify(entry.fieldStamps ?? {}),
      JSON.stringify(entry.fields ?? {}),
      stamp,
    ];
    statements.push({
      // Guarded: an INSERT … SELECT that produces no row when the condition
      // no longer holds, so the op and the write it describes agree by
      // construction — the same SELECT form SQLite uses for any conditional
      // insert, with the guard's own params appended after ours.
      sql:
        guard === undefined
          ? `INSERT INTO sync_outbox (device_id, seq, op_id, entity_table, entity_uid, op, base_counter, counter, field_stamps, payload, created_at)
            VALUES ((SELECT device_id FROM sync_state WHERE id = 1),
                    (SELECT last_seq FROM sync_state WHERE id = 1),
                    ?, ?, ?, ?, ?, (SELECT lamport FROM sync_state WHERE id = 1), ?, ?, ?)`
          : `INSERT INTO sync_outbox (device_id, seq, op_id, entity_table, entity_uid, op, base_counter, counter, field_stamps, payload, created_at)
            SELECT (SELECT device_id FROM sync_state WHERE id = 1),
                   (SELECT last_seq FROM sync_state WHERE id = 1),
                   ?, ?, ?, ?, ?, (SELECT lamport FROM sync_state WHERE id = 1), ?, ?, ?
            WHERE EXISTS (${guard.sql})`,
      params: [...outboxParams, ...guardParams],
    });
    // §4.2/§8.4: the durable stamp of the value this row now holds. Written
    // with the mutation, in the same batch (§6.1), because `sync_outbox` is
    // pruned once every peer acks (§6.5) and the snapshot still has to be
    // able to say which write a row's value came from. A delete drops the
    // stamp: the tombstone carries the delete's own stamp (§5.1).
    statements.push(
      entry.kind === "delete"
        ? {
            sql: "DELETE FROM sync_row_stamps WHERE entity_table = ? AND entity_uid = ?",
            params: [entry.table, entry.uid],
          }
        : (() => {
            // An explicit per-field map (a caller merging on a peer's behalf)
            // is patched over the held one exactly as a writer's own fields
            // are — the fields it does not name keep their stamps.
            const stamps = perFieldStamps(
              entry.table,
              entry.uid,
              opId,
              entry.fields ?? {},
              entry.fieldStamps,
            );
            const stampParams = [
              entry.table,
              entry.uid,
              opId,
              ...stamps.params,
              stamp,
            ];
            // Unguarded stays the VALUES form: an INSERT … SELECT with an
            // upsert is ambiguous unless a WHERE follows the SELECT, so the
            // SELECT form exists only where the guard supplies one.
            const insertSql =
              guard === undefined
                ? `INSERT INTO sync_row_stamps (entity_table, entity_uid, counter, device_id, op_id, field_stamps, updated_at)
                   VALUES (?, ?, (SELECT lamport FROM sync_state WHERE id = 1),
                           (SELECT device_id FROM sync_state WHERE id = 1), ?, ${stamps.sql}, ?)`
                : `INSERT INTO sync_row_stamps (entity_table, entity_uid, counter, device_id, op_id, field_stamps, updated_at)
                   SELECT ?, ?, (SELECT lamport FROM sync_state WHERE id = 1),
                          (SELECT device_id FROM sync_state WHERE id = 1), ?, ${stamps.sql}, ?
                   WHERE EXISTS (${guard.sql})`;
            return {
              sql: `${insertSql}
                    ON CONFLICT(entity_table, entity_uid) DO UPDATE SET
                      counter = excluded.counter,
                      device_id = excluded.device_id,
                      op_id = excluded.op_id,
                      field_stamps = excluded.field_stamps,
                      updated_at = excluded.updated_at`,
              params: [...stampParams, ...guardParams],
            };
          })(),
    );
    // §5.2: a deleted child gets its own tombstone even when the database's
    // FK cascade is what removed the row. The caller passes every cascaded
    // child explicitly; nothing here can infer the children.
    if (entry.kind === "delete") {
      statements.push(tombstoneStatement(entry.table, entry.uid, opId, stamp));
    }
  }
  return statements;
}

/**
 * One outbox entry whose payload is built by SQL rather than JSON.stringify.
 *
 * A conversion records the capture's new state in the same batch that writes
 * the target, and the target's row id only exists after that insert. The
 * payload therefore has to be assembled inside the transaction —
 * `json_object('converted_id', (SELECT id FROM notes WHERE uid = ?))` — which a
 * JS-side object cannot express.
 */
export interface SqlPayloadOutboxEntry {
  table: string;
  uid: string;
  kind: OpKind;
  /** A SQL expression that yields the JSON payload object. */
  payloadSql: string;
  payloadParams: unknown[];
}

/**
 * `outboxStatements` for ONE entry whose payload is a SQL JSON expression.
 *
 * Deliberately narrow: callers that can name their fields as an object keep
 * using `outboxStatements`. Field stamps are empty — the op still carries the
 * Lamport counter, which is what a peer's last-writer rule reads.
 */
export function outboxStatementWithSqlPayload(
  entry: SqlPayloadOutboxEntry,
  now: Date = new Date(),
  guard?: OutboxGuard,
): BatchStatement[] {
  assertSyncTable(entry.table);
  const stamp = nowIso(now);
  const guardParams = guard?.params ?? [];
  const opId = crypto.randomUUID();
  const where =
    guard === undefined ? "" : `\n            WHERE EXISTS (${guard.sql})`;
  const stampWhere =
    guard === undefined
      ? ""
      : `\n                   WHERE EXISTS (${guard.sql})`;
  return [
    bumpClock(stamp),
    {
      sql: `INSERT INTO sync_outbox (device_id, seq, op_id, entity_table, entity_uid, op, base_counter, counter, field_stamps, payload, created_at)
            SELECT (SELECT device_id FROM sync_state WHERE id = 1),
                   (SELECT last_seq FROM sync_state WHERE id = 1),
                   ?, ?, ?, ?, 0, (SELECT lamport FROM sync_state WHERE id = 1), '{}',
                   ${entry.payloadSql}, ?${where}`,
      params: [
        opId,
        entry.table,
        entry.uid,
        entry.kind,
        ...entry.payloadParams,
        stamp,
        ...guardParams,
      ],
    },
    {
      sql: `INSERT INTO sync_row_stamps (entity_table, entity_uid, counter, device_id, op_id, field_stamps, updated_at)
            SELECT ?, ?, (SELECT lamport FROM sync_state WHERE id = 1),
                   (SELECT device_id FROM sync_state WHERE id = 1), ?, '{}', ?${stampWhere}
            ON CONFLICT(entity_table, entity_uid) DO UPDATE SET
              counter = excluded.counter,
              device_id = excluded.device_id,
              op_id = excluded.op_id,
              field_stamps = excluded.field_stamps,
              updated_at = excluded.updated_at`,
      params: [entry.table, entry.uid, opId, stamp, ...guardParams],
    },
  ];
}

/** `outboxStatements` for deletes only, so call sites read as they mean. */
export function deleteStatements(
  deletions: readonly Omit<OutboxEntry, "kind" | "fields">[],
  now: Date = new Date(),
): BatchStatement[] {
  return outboxStatements(
    deletions.map((entry) => ({ ...entry, kind: "delete" as const })),
    now,
  );
}

/**
 * §6.4: applying a peer's operations and moving the cursor are one
 * transaction. `effects` are the local writes the apply loop derived; the
 * cursor is the last statement, so a mid-apply failure leaves it where it was
 * and the batch is re-delivered rather than skipped.
 */
export function applyStatements(
  peerId: string,
  throughSeq: number,
  effects: readonly BatchStatement[],
): BatchStatement[] {
  return [
    ...effects,
    {
      sql: "UPDATE sync_peers SET cursor_in = max(cursor_in, ?) WHERE device_id = ?",
      params: [throughSeq, peerId],
    },
  ];
}

/**
 * §6.5: a peer acknowledged everything through `throughSeq`.
 *
 * The acknowledgement is recorded per row (`sync_outbox_delivery`) rather than
 * inferred from a cursor, because a peer's cursor is its own; and the prune
 * only removes rows every live peer has acked. With no live peer nothing is
 * pruned at all: an outbox row that was never delivered is the only copy of
 * that mutation.
 */
export function ackStatements(
  peerId: string,
  throughSeq: number,
  now: Date = new Date(),
): BatchStatement[] {
  const stamp = nowIso(now);
  return [
    {
      sql: `INSERT OR IGNORE INTO sync_outbox_delivery (outbox_id, peer_id, acked_at)
            SELECT id, ?, ? FROM sync_outbox WHERE seq <= ?`,
      params: [peerId, stamp, throughSeq],
    },
    {
      // §5.4: the ack credits the DELETE it actually received, so it joins on
      // the tombstone's own `op_id` — the operation that wrote it. Joining on
      // `(table, uid)` credited whatever delete for that record came first,
      // which after a restore-and-delete-again acked a tombstone the peer had
      // never seen.
      sql: `INSERT OR IGNORE INTO sync_tombstone_acks (tombstone_id, peer_id, acked_at)
            SELECT t.id, ?, ?
            FROM sync_tombstones t
            JOIN sync_outbox o ON o.op_id = t.op_id
            WHERE o.seq <= ?`,
      params: [peerId, stamp, throughSeq],
    },
    {
      sql: "UPDATE sync_peers SET cursor_out = max(cursor_out, ?) WHERE device_id = ?",
      params: [throughSeq, peerId],
    },
    {
      sql: `DELETE FROM sync_outbox
            WHERE seq <= ?
              AND EXISTS (SELECT 1 FROM sync_peers WHERE revoked_at IS NULL)
              AND NOT EXISTS (
                SELECT 1 FROM sync_peers p
                WHERE p.revoked_at IS NULL
                  AND NOT EXISTS (
                    SELECT 1 FROM sync_outbox_delivery d
                    WHERE d.outbox_id = sync_outbox.id AND d.peer_id = p.device_id
                  )
              )`,
      params: [throughSeq],
    },
  ];
}

/**
 * §5.4: collect tombstones every live peer has acknowledged. Two guards:
 * the peer list must not be empty (a phone that pairs later would otherwise
 * resurrect the row), and a revoked peer is not asked again (§11.3).
 */
export function collectTombstonesStatements(
  now: Date = new Date(),
): BatchStatement[] {
  // §5.4 + D-4: a pruned tombstone leaves its stamp behind. "Every peer we
  // know acked" is not "no later create will arrive" — a phone that was
  // offline through the delete can still deliver an older write — so the
  // delete's stamp moves into this device's GC log first, in the same batch,
  // and the resurrection check consults it when no live tombstone exists.
  //
  // D-5: revoke is not forget. Every peer row still counts, revoked or not — a
  // revoked device keeps its own rows and can come back with a write older
  // than this delete, so it blocks collection until it is explicitly forgotten
  // (§5.4), an erase act no screen performs yet.
  const prunable = `EXISTS (SELECT 1 FROM sync_peers)
              AND NOT EXISTS (
                SELECT 1 FROM sync_peers p
                WHERE NOT EXISTS (
                  SELECT 1 FROM sync_tombstone_acks a
                  WHERE a.tombstone_id = sync_tombstones.id AND a.peer_id = p.device_id
                )
              )`;
  return [
    {
      sql: `INSERT INTO sync_tombstone_gc_log
              (entity_table, entity_uid, counter, device_id, op_id, pruned_at)
            SELECT entity_table, entity_uid, counter, device_id, op_id, ?
            FROM sync_tombstones
            WHERE ${prunable}
            ON CONFLICT(entity_table, entity_uid) DO UPDATE SET
              counter = excluded.counter,
              device_id = excluded.device_id,
              op_id = excluded.op_id,
              pruned_at = excluded.pruned_at`,
      params: [nowIso(now)],
    },
    {
      sql: `DELETE FROM sync_tombstones WHERE ${prunable}`,
    },
  ];
}

/**
 * Record a newly paired peer. `generation` is the desktop's data generation at
 * pairing time — §10.2 compares it on every handshake, so a restored desktop
 * refuses the old pairing instead of merging.
 *
 * Pure `INSERT` (N10): a row that already exists is refused by the primary
 * key. The old `ON CONFLICT ... DO UPDATE` was wrong twice over — it replaced
 * the pin without zeroing `cursor_in`/`cursor_out` or dropping the previous
 * pairing's delivery acks, so the new pairing silently resumed another
 * pairing's history, and it made that look like success. Re-pairing is
 * `rePairStatements` (§11.4) and nothing else.
 */
export function registerPeerStatements(
  peer: {
    deviceId: string;
    generation: number;
    pairingId?: string | null;
    displayName?: string;
    publicKey?: string | null;
  },
  now: Date = new Date(),
): BatchStatement[] {
  return [
    {
      sql: `INSERT INTO sync_peers (device_id, pairing_id, display_name, public_key, generation, created_at)
            VALUES (?, ?, ?, ?, ?, ?)`,
      params: [
        peer.deviceId,
        peer.pairingId ?? null,
        peer.displayName ?? "",
        peer.publicKey ?? null,
        peer.generation,
        nowIso(now),
      ],
    },
  ];
}

/**
 * §11.4: a re-pair is a NEW pairing, never a resumed one. The pin is replaced,
 * both cursors go back to 0, and a previous revocation is cleared (that is what
 * "re-pair" means). The row itself stays: its `created_at` is the history of
 * when this device was first paired. The pairing id is whatever the caller
 * hands in — durable pairing reuses the existing pin's id, so the §7.2 replay
 * floor survives the re-pair instead of resetting to zero.
 */
export function rePairStatements(
  peer: {
    deviceId: string;
    generation: number;
    pairingId: string;
    displayName?: string;
    publicKey?: string | null;
  },
  now: Date = new Date(),
): BatchStatement[] {
  return [
    {
      sql: `UPDATE sync_peers
            SET pairing_id = ?, display_name = ?, public_key = ?, generation = ?,
                cursor_in = 0, cursor_out = 0, revoked_at = NULL
            WHERE device_id = ?`,
      params: [
        peer.pairingId,
        peer.displayName ?? "",
        peer.publicKey ?? null,
        peer.generation,
        peer.deviceId,
      ],
    },
    // Acks describe the old pairing's outbox rows; the new pairing starts at
    // sequence 0 on both sides (§11.4), so they are not evidence any more.
    {
      sql: "DELETE FROM sync_outbox_delivery WHERE peer_id = ?",
      params: [peer.deviceId],
    },
    {
      sql: "DELETE FROM sync_tombstone_acks WHERE peer_id = ?",
      params: [peer.deviceId],
    },
    {
      sql: "UPDATE sync_state SET re_pair_required = 0, updated_at = ? WHERE id = 1",
      params: [now.toISOString()],
    },
  ];
}

/** §11.3: stop syncing with a peer, keeping the row for diagnostics. */
export function revokePeerStatements(
  deviceId: string,
  now: Date = new Date(),
): BatchStatement[] {
  return [
    {
      sql: "UPDATE sync_peers SET revoked_at = ? WHERE device_id = ?",
      params: [nowIso(now), deviceId],
    },
  ];
}

/**
 * Durable pairing: forget a peer entirely — the row goes, and the pairing id
 * and envelope history die with it.
 *
 * A revoke (§11.3) keeps the row on purpose, for diagnostics. Forgetting is
 * the "remove this Bluetooth device" act: pairing a different phone must be
 * possible afterwards, so nothing may pretend the old pairing still exists.
 * The device-local §7.2 floor rows are deleted by the caller's batch too —
 * see `forgetPairingStatements` in `forget.ts`, which is how both roles
 * forget.
 */
export function forgetPeerStatements(deviceId: string): BatchStatement[] {
  return [
    {
      sql: "DELETE FROM sync_peers WHERE device_id = ?",
      params: [deviceId],
    },
  ];
}

/**
 * §10.1/§10.3/§10.4: the desktop's data line changed under the pairing (a
 * restore, or a deliberate reset), so:
 *
 *  * the generation is bumped and `re_pair_required` is set — §10.2 refuses a
 *    peer still holding the old generation;
 *  * both cursors are zeroed: the numbers meant rows in the old line;
 *  * the outbox, its delivery rows, the tombstones, their acks, the row stamps
 *    and the uid aliases are dropped: they describe the line that is gone, and
 *    delivering
 *    them would push the pre-restore state back onto the phone. What the phone
 *    had not pushed yet is lost by design (§10.5) — a restored row is
 *    pre-history, read exactly as the v9 migration reads a pre-sync row
 *    (no stamp, counter 0), so no stamp row may survive claiming otherwise.
 *
 * The acks and delivery rows are deleted EXPLICITLY even though both tables
 * cascade from their parents: an import batch runs with foreign keys OFF, so a
 * cascade is not guaranteed to fire — and an orphaned ack is exactly the
 * bookkeeping §10.3 says is device-local.
 *
 * Deliberately NOT touched: `device_id` (the install is the same install) and
 * `sync_peers.generation` (that stale value is the evidence the handshake
 * refuses).
 */
export function restoreStatements(now: Date = new Date()): BatchStatement[] {
  return [
    {
      sql: "UPDATE sync_state SET data_generation = data_generation + 1, re_pair_required = 1, updated_at = ? WHERE id = 1",
      params: [nowIso(now)],
    },
    { sql: "UPDATE sync_peers SET cursor_in = 0, cursor_out = 0" },
    { sql: "DELETE FROM sync_outbox_delivery" },
    { sql: "DELETE FROM sync_outbox" },
    { sql: "DELETE FROM sync_tombstone_acks" },
    { sql: "DELETE FROM sync_tombstones" },
    { sql: "DELETE FROM sync_row_stamps" },
    // v11: a loser uid was a name for a row in the line that is gone. Keeping
    // the alias would resolve an old op onto whatever the restored line holds
    // under that uid — or onto nothing — which is exactly the stale-authority
    // failure §10.5 exists to stop.
    { sql: "DELETE FROM sync_uid_aliases" },
    // v12: a logged GC describes a delete in the line that is gone. The
    // restored line's rows are pre-history, so keeping the log would let a
    // stale stamp veto a write to a record this database never deleted.
    { sql: "DELETE FROM sync_tombstone_gc_log" },
  ];
}

export async function readState(driver: DataDriver): Promise<SyncState> {
  const [row] = await driver.query<{
    device_id: string;
    data_generation: number;
    lamport: number;
    last_seq: number;
    re_pair_required: number;
  }>(
    "SELECT device_id, data_generation, lamport, last_seq, re_pair_required FROM sync_state WHERE id = 1",
  );
  if (!row) {
    throw new Error(
      "sync storage has no state row; the v8 migration did not run (§1.2)",
    );
  }
  return {
    deviceId: row.device_id,
    dataGeneration: row.data_generation,
    lamport: row.lamport,
    lastSeq: row.last_seq,
    rePairRequired: row.re_pair_required === 1,
  };
}

export async function readPeers(driver: DataDriver): Promise<PeerRow[]> {
  return driver.query<PeerRow>(
    "SELECT device_id, pairing_id, display_name, public_key, generation, cursor_in, cursor_out, revoked_at, created_at FROM sync_peers ORDER BY created_at, device_id",
  );
}

/** Pending operations in sequence order — what §6.2 would send next. */
export async function readOutbox(driver: DataDriver): Promise<OutboxRow[]> {
  return driver.query<OutboxRow>(
    "SELECT id, device_id, seq, op_id, entity_table, entity_uid, op, base_counter, counter, field_stamps, payload, created_at FROM sync_outbox ORDER BY seq",
  );
}

export async function readTombstones(
  driver: DataDriver,
): Promise<TombstoneRow[]> {
  return driver.query<TombstoneRow>(
    "SELECT id, entity_table, entity_uid, counter, device_id, op_id, deleted_at FROM sync_tombstones ORDER BY id",
  );
}

/** The "N changes to sync" count of §9.3 — undelivered operations. */
export async function pendingCount(driver: DataDriver): Promise<number> {
  const [row] = await driver.query<{ pending: number }>(
    "SELECT count(*) AS pending FROM sync_outbox",
  );
  return row?.pending ?? 0;
}

/**
 * §11.4: this device's own operations that `deviceId` has NOT acknowledged —
 * exactly the mutations a re-pair would strand.
 *
 * The peer's `cursor_out` is its own acknowledgement (never a cursor inferred
 * from another peer's), so `seq > cursor_out` is the pending set for THIS
 * pairing. A peer row that is missing counts 0: nothing was ever delivered to
 * an unknown device, and a re-pair of one is a first pairing.
 */
export async function pendingForPeer(
  driver: DataDriver,
  deviceId: string,
): Promise<number> {
  const [row] = await driver.query<{ pending: number }>(
    `SELECT count(*) AS pending FROM sync_outbox
      WHERE seq > COALESCE((SELECT cursor_out FROM sync_peers WHERE device_id = ?), 0)`,
    [deviceId],
  );
  return row?.pending ?? 0;
}

/**
 * §11.4's DISCARD act: drop the pending operations a re-pair would strand.
 *
 * Deliberately a separate statement set from `rePairStatements`: the spec calls
 * discarding "the button's own, explicit act", so it is never a side effect of
 * trusting a phone. The delivery rows for the rows this deletes go too — an ack
 * that outlives the operation it named is bookkeeping for a row nobody holds.
 */
/**
 * FixWave Session 2's first-pairing aftermath: once the adoption upload is
 * confirmed, retire the phone's outbox rows for the records that upload
 * carried. The upload already wrote their current values on the desktop, so
 * re-delivering the pre-pairing operations is either a no-op or a refusal the
 * old matrix would have wedged on; retiring them by `(table, uid)` keeps the
 * rest of the outbox (edits to records the desktop already held) on its way.
 */
export async function readOutboxWatermark(driver: DataDriver): Promise<number> {
  const [row] = await driver.query<{ seq: number }>(
    "SELECT COALESCE(MAX(seq), 0) AS seq FROM sync_outbox",
  );
  return row?.seq ?? 0;
}

/**
 * FixWave Session 2's outbox retirement: only rows that existed when the upload
 * began may go. `watermark` is captured BEFORE `readLocalRows`; a write made
 * while the upload is in flight has a higher seq and must stay queued.
 */
export function retireAdoptedOutboxStatements(
  rows: readonly { table: string; uid: string }[],
  watermark: number,
): BatchStatement[] {
  if (rows.length === 0) return [];
  const carried = JSON.stringify(rows.map((row) => [row.table, row.uid]));
  return [
    {
      sql: `DELETE FROM sync_outbox
            WHERE seq <= ?
              AND EXISTS (
                SELECT 1 FROM json_each(?) AS carried
                WHERE json_extract(carried.value, '$[0]') = sync_outbox.entity_table
                  AND json_extract(carried.value, '$[1]') = sync_outbox.entity_uid
              )`,
      params: [watermark, carried],
    },
    {
      sql: "DELETE FROM sync_outbox_delivery WHERE outbox_id NOT IN (SELECT id FROM sync_outbox)",
    },
  ];
}

export function discardPendingForPeerStatements(
  deviceId: string,
): BatchStatement[] {
  return [
    {
      sql: `DELETE FROM sync_outbox
            WHERE seq > COALESCE((SELECT cursor_out FROM sync_peers WHERE device_id = ?), 0)`,
      params: [deviceId],
    },
    {
      sql: "DELETE FROM sync_outbox_delivery WHERE outbox_id NOT IN (SELECT id FROM sync_outbox)",
    },
  ];
}

/**
 * The uid this device holds for a local row (§1.1's `(table, uid)`), or
 * `undefined` when the row is gone.
 *
 * A repository composes an op from the row it is about to write, so it needs
 * the uid before the batch: the mutation itself addresses the row by its local
 * `id`, while the op and its tombstone address it by uid. Reading it first is
 * what keeps "the mutation and its op travel in one batch" possible without
 * the op guessing an identity (§6.1).
 */
export async function readRowUid(
  driver: DataDriver,
  table: SyncTable,
  id: number,
): Promise<string | undefined> {
  assertSyncTable(table);
  const [row] = await driver.query<{ uid: string | null }>(
    `SELECT uid FROM "${table}" WHERE id = ?`,
    [id],
  );
  const uid = row?.uid;
  return typeof uid === "string" && uid.length > 0 ? uid : undefined;
}

/**
 * The local `id` of the row just inserted under `uid`.
 *
 * A create commits through `driver.batch` (it has to: the op rides in the same
 * transaction, §6.1) and a batch answers nothing, while the repositories return
 * the new row's id to their callers. The uid is minted here and is UNIQUE, so
 * reading it back after the commit names exactly the row the batch wrote.
 */
export async function readRowId(
  driver: DataDriver,
  table: SyncTable,
  uid: string,
): Promise<number> {
  assertSyncTable(table);
  const [row] = await driver.query<{ id: number }>(
    `SELECT id FROM "${table}" WHERE uid = ?`,
    [uid],
  );
  if (!row) {
    throw new Error(
      `the ${table} row committed under ${uid} is not there (§6.1) — the batch did not write it.`,
    );
  }
  return row.id;
}

// ---------------------------------------------------------------------------
// §12.3 — Vault: one password generation, carried with the rows.
// ---------------------------------------------------------------------------

/**
 * The two envelope keys every vault operation and every snapshot vault row
 * carries (Stage 3 decision 2).
 *
 * They ride ALONGSIDE the row's fields, never among them: `vault_items` has no
 * such columns, and the values are written into the RECEIVING device's own
 * `settings` — the settings table itself never crosses (§2.2).
 *
 * `vault_generation` is the vault's **password** generation: 1 at setup, +1 at
 * every password change, which re-seals every item. It is deliberately NOT the
 * §10 data generation — a different counter with a different lifecycle, and
 * mixing the two names is how a restore would silently re-key the vault.
 */
export const VAULT_GENERATION_FIELD = "vault_generation";
export const VAULT_VERIFIER_FIELD = "vault_verifier";

/** The vault metadata a payload carries, once its fields are separated out. */
export interface VaultMetadata {
  /** The password generation, or null when the payload carried none. */
  generation: number | null;
  /** The sealed verifier, exactly as `settings.vault_verify` stores it. */
  verifier: string | null;
}

/**
 * The vault metadata as it travels OUTSIDE a row (F-2): the §12.3 envelope
 * rides on vault rows, and a vault with no items has no rows to ride on — a
 * password set up on the desktop and never used would otherwise never reach
 * the phone, which would go on reporting that no vault exists. So a snapshot
 * batch and a sync-pull reply carry the pair at batch level when the sender
 * has a vault set up. A sender with NO vault sends nothing at all, which is
 * what keeps §9.1's promise: an empty carriage never touches a vault this
 * device made for itself.
 */
export interface VaultMetaWire {
  generation: number;
  verifier: string;
}

/** Read a batch-level vault carriage: absent is fine, malformed is not. */
export function readVaultMetaWire(
  raw: unknown,
): { ok: true; meta: VaultMetaWire | null } | { ok: false } {
  if (raw === undefined || raw === null) return { ok: true, meta: null };
  if (typeof raw !== "object" || Array.isArray(raw)) return { ok: false };
  const { generation, verifier } = raw as Record<string, unknown>;
  if (
    typeof generation !== "number" ||
    !Number.isSafeInteger(generation) ||
    generation < 1 ||
    typeof verifier !== "string" ||
    verifier.length === 0
  ) {
    return { ok: false };
  }
  return { ok: true, meta: { generation, verifier } };
}

/**
 * What receiving a batch-level carriage does (FixWave Session 3, §12.3).
 *
 * A desktop that has a Vault is authoritative for the phone's whole vault.
 * Two cases replace the phone's set wholesale, in the same batch as the
 * metadata write:
 *
 * - the generation changed, or the verifier is a different sealed password
 *   (a phone that set up its own Vault at generation 1 beside a desktop at
 *   generation 1) — every local item and stamp is wiped; mixing the two sets
 *   would leave items sealed under a dead password;
 * - the verifier and generation are the same (the phone already holds the
 *   desktop's Vault) — rows with no sync stamp are phone-only additions and
 *   are removed, so a phone-added secret does not survive the next sync. Rows
 *   the desktop sent keep their stamps and stay.
 *
 * The pair itself lands through the one writer both paths share.
 */
export function vaultMetaApplyStatements(
  meta: VaultMetaWire,
  local: VaultMetadata,
): BatchStatement[] {
  const statements: BatchStatement[] = [];
  const hasLocalVault = local.generation !== null || local.verifier !== null;
  const sameVault =
    hasLocalVault &&
    local.generation === meta.generation &&
    local.verifier === meta.verifier;
  if (hasLocalVault && !sameVault) {
    statements.push(...vaultWipeStatements());
  } else {
    statements.push({
      sql: `DELETE FROM vault_items
            WHERE uid IS NULL
               OR NOT EXISTS (
                 SELECT 1 FROM sync_row_stamps s
                  WHERE s.entity_table = 'vault_items'
                    AND s.entity_uid = vault_items.uid
               )`,
    });
  }
  statements.push(
    ...vaultMetadataStatements({
      generation: meta.generation,
      verifier: meta.verifier,
    }),
  );
  return statements;
}

/**
 * The vault metadata this device holds, read the way its own `settings` store
 * it. `generation` is null when no row exists (a vault set up before Stage 3,
 * or none at all) — the caller decides what that means, because only the
 * vault's own writer knows whether a vault exists here.
 */
export async function readVaultMetadata(reader: {
  query<T extends Queryable>(sql: string, params?: unknown[]): Promise<T[]>;
}): Promise<VaultMetadata> {
  const rows = await reader.query<{ key: string; value: string }>(
    "SELECT key, value FROM settings WHERE key IN (?, ?)",
    [SETTING_KEYS.vaultGeneration, SETTING_KEYS.vaultVerify],
  );
  let generation: number | null = null;
  let verifier: string | null = null;
  for (const row of rows) {
    if (row.key === SETTING_KEYS.vaultGeneration) {
      try {
        const value: unknown = JSON.parse(row.value);
        if (typeof value === "number" && Number.isSafeInteger(value)) {
          generation = value;
        }
      } catch {
        // A corrupt counter reads as "no row": the next op's generation is a
        // guess either way, and a thrown error here would block every local
        // vault write over one damaged setting.
      }
    } else if (row.key === SETTING_KEYS.vaultVerify) {
      verifier = row.value;
    }
  }
  return { generation, verifier };
}

/**
 * Split a vault payload into the row's own fields and the envelope (§12.3).
 *
 * A vault row's write may only use the fields half: `vault_generation` and
 * `vault_verifier` are not columns, and `vaultMetadataStatements` is where they
 * belong. Every other table's payload is its row, unchanged.
 */
export function splitVaultMetadata(fields: Record<string, unknown>): {
  fields: Record<string, unknown>;
  metadata: VaultMetadata;
} {
  if (
    !Object.hasOwn(fields, VAULT_GENERATION_FIELD) &&
    !Object.hasOwn(fields, VAULT_VERIFIER_FIELD)
  ) {
    return { fields, metadata: { generation: null, verifier: null } };
  }
  const row: Record<string, unknown> = { ...fields };
  const raw = row[VAULT_GENERATION_FIELD];
  const sealed = row[VAULT_VERIFIER_FIELD];
  delete row[VAULT_GENERATION_FIELD];
  delete row[VAULT_VERIFIER_FIELD];
  return {
    fields: row,
    metadata: {
      generation:
        typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0
          ? raw
          : null,
      verifier: typeof sealed === "string" && sealed.length > 0 ? sealed : null,
    },
  };
}

/**
 * The RECEIVING side's own settings write for vault metadata (decision 2), for
 * the same batch that applies the items.
 *
 * Three rows, because the phone's existing `vault.ts` reads three: the verifier
 * (`unlock`'s only proof while the vault holds no item), the generation (what
 * the next comparison reads), and the setup marker — which `isSetUp()` reads,
 * so without it the phone would keep telling the user no vault exists while the
 * items sit right there. None of them crossed as a settings row; each is
 * written here from the envelope (§2.2 stands).
 */
export function vaultMetadataStatements(
  metadata: VaultMetadata,
): BatchStatement[] {
  const statements: BatchStatement[] = [];
  if (metadata.verifier !== null) {
    statements.push(
      settingsUpsertStatement(
        SETTING_KEYS.vaultSetup,
        JSON.stringify({ version: 1 }),
      ),
      settingsUpsertStatement(SETTING_KEYS.vaultVerify, metadata.verifier),
    );
  }
  if (metadata.generation !== null) {
    statements.push(
      settingsUpsertStatement(
        SETTING_KEYS.vaultGeneration,
        JSON.stringify(metadata.generation),
      ),
    );
  }
  return statements;
}

/**
 * The wholesale wipe a new generation's first operation runs (decision 3):
 * every local item and its stamp, because the incoming generation is a
 * complete re-seal and mixing the two sets is the F3 failure.
 *
 * Tombstones stay: they are delete proofs (§5.1), not items, and dropping them
 * would let a re-delivered delete resurrect nothing but also forget it.
 */
export function vaultWipeStatements(): BatchStatement[] {
  return [
    { sql: "DELETE FROM vault_items" },
    {
      sql: "DELETE FROM sync_row_stamps WHERE entity_table = ?",
      params: ["vault_items"],
    },
  ];
}

// ---------------------------------------------------------------------------
// §8.4 — adopting the desktop's snapshot.
// ---------------------------------------------------------------------------

/**
 * The synced tables' foreign keys, as a snapshot names them.
 *
 * A foreign key is not portable: `notes.collection_id` is a local integer that
 * means nothing on another device, so the snapshot carries the parent's uid as
 * `collection_uid` and this map is what turns it back into a local `id`. Only
 * the referenced tables appear here; every other table's keys are its own.
 */
export const FOREIGN_KEYS: Partial<
  Record<SyncTable, Record<string, SyncTable>>
> = {
  notes: { collection_uid: "collections" },
  income_entries: { category_uid: "income_categories", wallet_uid: "wallets" },
  expense_entries: {
    category_uid: "expense_categories",
    wallet_uid: "wallets",
  },
  jobs: { shop_uid: "shops" },
  job_payments: { job_uid: "jobs" },
  loan_repayments: { loan_uid: "loans" },
  shopping_items: { list_uid: "shopping_lists" },
  habit_logs: { habit_uid: "habits" },
  // Schema v20: a transfer names both of its wallets and, when it carries a
  // fee, the expense category that explains it.
  transfers: {
    from_wallet_uid: "wallets",
    to_wallet_uid: "wallets",
    fee_category_uid: "expense_categories",
  },
  // Schema v21: a draft belongs to the schedule that owes it and names the
  // category and wallet the approval would write money into.
  schedule_drafts: {
    schedule_uid: "schedules",
    category_uid: "expense_categories",
    wallet_uid: "wallets",
  },
  // Schema v21: a standing bill names the category and wallet it owes from.
  schedules: {
    category_uid: "expense_categories",
    wallet_uid: "wallets",
  },
  // Schema v22: a rule names what it prefills, and a split names the entry
  // it is a part of.
  entry_rules: {
    category_uid: "expense_categories",
    wallet_uid: "wallets",
  },
  entry_splits: {
    entry_uid: "expense_entries",
    category_uid: "expense_categories",
  },
  category_targets: { category_uid: "expense_categories" },
};

/**
 * The same foreign keys named by their LOCAL columns (`collection_id`, not
 * `collection_uid`) — what a reader of this device's own rows needs to turn
 * them into wire documents (§9.1's upload). Kept beside `FOREIGN_KEYS` so the
 * two maps are visibly one fact spelled two ways.
 */
export const LOCAL_FOREIGN_KEYS: Partial<
  Record<SyncTable, Record<string, SyncTable>>
> = {
  notes: { collection_id: "collections" },
  income_entries: { category_id: "income_categories", wallet_id: "wallets" },
  expense_entries: {
    category_id: "expense_categories",
    wallet_id: "wallets",
  },
  jobs: { shop_id: "shops" },
  job_payments: { job_id: "jobs" },
  loan_repayments: { loan_id: "loans" },
  shopping_items: { list_id: "shopping_lists" },
  habit_logs: { habit_id: "habits" },
  transfers: {
    from_wallet_id: "wallets",
    to_wallet_id: "wallets",
    fee_category_id: "expense_categories",
  },
  schedule_drafts: {
    schedule_id: "schedules",
    category_id: "expense_categories",
    wallet_id: "wallets",
  },
  schedules: {
    category_id: "expense_categories",
    wallet_id: "wallets",
  },
  entry_rules: {
    category_id: "expense_categories",
    wallet_id: "wallets",
  },
  entry_splits: {
    entry_id: "expense_entries",
    category_id: "expense_categories",
  },
  category_targets: { category_id: "expense_categories" },
};

/**
 * The synced tables whose `name` is the record's identity within a device.
 *
 * The schema says so itself: each of these declares `name TEXT NOT NULL
 * UNIQUE`, so two rows with the same name cannot coexist here — while the
 * baseline seeds every one of them on a fresh install under *random* uids
 * (§2.1's seed block). Two installs therefore hold the same `Cash` wallet as
 * two different records, and an incoming snapshot row whose name already
 * exists locally is that same record created twice, not a second one (§8.4).
 */
export const NATURAL_KEYS: Partial<Record<SyncTable, string>> = {
  collections: "name",
  wallets: "name",
  income_categories: "name",
  expense_categories: "name",
};

/**
 * Payload fields that ARE the uid of another record but are stored as a plain
 * text column here, not as a local row number with a foreign key. They travel
 * unchanged and are never mapped to an `_id` column (FixWave Session 1).
 */
export const PLAIN_UID_COLUMNS: Partial<Record<SyncTable, readonly string[]>> =
  {
    schedule_drafts: ["entry_uid"],
    medication_doses: ["medication_uid"],
  };

/** A SQL predicate naming the rows that collide on this record's natural key. */
export interface NaturalKeyMatch {
  sql: string;
  params: unknown[];
}

/**
 * The natural-key collision predicate for a record's fields (§8.4).
 *
 * Most tables collide on one UNIQUE `name`; a habit check-in has no uid-wide
 * uniqueness but its `(habit_id, log_date)` pair is unique, so two devices
 * checking in the same habit on the same day are one record spelled two ways
 * (FixWave Session 1). `habit_id` is resolved from the payload's habit uid.
 */
export function naturalKeyWhere(
  table: SyncTable,
  fields: Record<string, unknown>,
): NaturalKeyMatch | null {
  if (table === "habit_logs") {
    const habit = fields.habit_uid;
    const date = fields.log_date;
    if (typeof habit !== "string" || typeof date !== "string") return null;
    return {
      sql: `"habit_id" = (SELECT id FROM "habits" WHERE uid = ?) AND "log_date" = ?`,
      params: [habit, date],
    };
  }
  const key = NATURAL_KEYS[table];
  if (key === undefined) return null;
  const value = fields[key];
  if (typeof value !== "string" && typeof value !== "number") return null;
  return { sql: `"${key}" = ?`, params: [value] };
}

/**
 * One child table pointing at a parent through a local foreign key.
 *
 * Most children are synced tables, but two desktop-only tables (§2.2) also
 * reference synced parents: `recurring_payments` names an expense category
 * and a wallet, `payables` names a shop. They never travel, yet a parent
 * delete or a rename fold on the desktop still has to unlink or re-point
 * them — leaving them out wedged the whole apply batch on their foreign
 * keys, on every redelivery.
 */
export interface ChildReference {
  child: SyncTable | "recurring_payments" | "payables";
  column: string;
  nullable: boolean;
  /** False for the desktop-only children: no uid, no tombstone, no trace. */
  synced: boolean;
}

/** Desktop-only children of synced parents, keyed by the parent table. */
const DESKTOP_ONLY_CHILDREN: Partial<
  Record<
    SyncTable,
    readonly { child: ChildReference["child"]; column: string }[]
  >
> = {
  expense_categories: [{ child: "recurring_payments", column: "category_id" }],
  wallets: [{ child: "recurring_payments", column: "wallet_id" }],
  shops: [{ child: "payables", column: "shop_id" }],
};

/** The foreign keys a parent delete may clear instead of deleting the child. */
const NULLABLE_FOREIGN_KEYS: ReadonlySet<string> = new Set([
  "notes.collection_id",
  "jobs.shop_id",
  "transfers.fee_category_id",
  "entry_rules.wallet_id",
]);

/** True when the local key may legally be NULL (a parent delete unlinks it). */
export function isNullableForeignKey(
  table: SyncTable,
  column: string,
): boolean {
  return NULLABLE_FOREIGN_KEYS.has(`${table}.${column}`);
}

/** Every table that references `parent`, with its local key column. */
export function childReferencesOf(parent: SyncTable): ChildReference[] {
  const refs: ChildReference[] = [];
  for (const [childTable, columns] of Object.entries(LOCAL_FOREIGN_KEYS)) {
    for (const [column, target] of Object.entries(columns ?? {})) {
      if (target !== parent) continue;
      const child = childTable as SyncTable;
      refs.push({
        child,
        column,
        nullable: NULLABLE_FOREIGN_KEYS.has(`${childTable}.${column}`),
        synced: true,
      });
    }
  }
  for (const ref of DESKTOP_ONLY_CHILDREN[parent] ?? []) {
    refs.push({ ...ref, nullable: true, synced: false });
  }
  return refs;
}

/**
 * The assignments that unlink one nullable child key.
 *
 * A transfer's fee category is the one nullable key with a CHECK behind it:
 * `(fee_cents = 0 AND fee_category_id IS NULL) OR (fee_cents > 0 AND
 * fee_category_id IS NOT NULL)`. Nulling the category alone violates it and
 * wedges the batch for ever, so unlinking a fee category zeroes the fee in
 * the same statement. The transfer itself (and the fee's own expense row,
 * which is where the money actually sits) survives; only the explanation
 * of a fee whose category is gone is dropped.
 */
export function unlinkAssignments(child: string, column: string): string {
  return child === "transfers" && column === "fee_category_id"
    ? `"fee_category_id" = NULL, "fee_cents" = 0`
    : `"${column}" = NULL`;
}

/** Move every child row pointing at `fromUid`'s row onto `toUid`'s row. */
export function repointChildrenStatements(
  parent: SyncTable,
  fromUid: string,
  toUid: string,
): BatchStatement[] {
  const statements: BatchStatement[] = [];
  for (const ref of childReferencesOf(parent)) {
    if (ref.child === "category_targets") {
      // `category_id` is UNIQUE there: when the winner already holds a
      // target, the loser's target cannot move onto it — it is removed
      // instead of wedging the fold on the unique index. The winner's own
      // target is the surviving definition either way.
      statements.push({
        sql: `DELETE FROM "category_targets"
              WHERE "category_id" = (SELECT id FROM "${parent}" WHERE uid = ?)
                AND EXISTS (SELECT 1 FROM "category_targets" held
                             WHERE held."category_id" =
                               (SELECT id FROM "${parent}" WHERE uid = ?))`,
        params: [fromUid, toUid],
      });
    }
    statements.push({
      sql: `UPDATE "${ref.child}" SET "${ref.column}" = (SELECT id FROM "${parent}" WHERE uid = ?)
            WHERE "${ref.column}" = (SELECT id FROM "${parent}" WHERE uid = ?)
              AND EXISTS (SELECT 1 FROM "${parent}" WHERE uid = ?)`,
      params: [toUid, fromUid, toUid],
    });
  }
  if (parent === "expense_categories") {
    // `expense_limits` is desktop-only and UNIQUE per category, with an
    // ON DELETE CASCADE that would silently drop the loser's cap. Move it
    // onto the winner when the winner holds no cap of its own; when it
    // does, the winner's cap stands and the cascade takes the loser's.
    statements.push({
      sql: `UPDATE "expense_limits"
            SET "category_id" = (SELECT id FROM "expense_categories" WHERE uid = ?)
            WHERE "category_id" = (SELECT id FROM "expense_categories" WHERE uid = ?)
              AND EXISTS (SELECT 1 FROM "expense_categories" WHERE uid = ?)
              AND NOT EXISTS (SELECT 1 FROM "expense_limits" held
                               WHERE held."category_id" =
                                 (SELECT id FROM "expense_categories" WHERE uid = ?))`,
      params: [toUid, fromUid, toUid, toUid],
    });
  }
  return statements;
}

/** The one §4.2 stamp a snapshot row (or tombstone) carries. */
export interface SnapshotStamp {
  counter: number;
  deviceId: string;
  opId: string;
}

/** One record as the snapshot carries it (§8.4). */
export interface SnapshotOp {
  table: SyncTable;
  uid: string;
  stamp: SnapshotStamp;
  fields: Record<string, unknown>;
}

/** One deletion's proof as the snapshot carries it (§5.1). */
export interface SnapshotTombstoneOp {
  table: SyncTable;
  uid: string;
  stamp: SnapshotStamp;
}

/** A name a payload may name: lowercase, unquoted, and never SQL. */
const IDENTIFIER = /^[a-z][a-z0-9_]*$/;

function assertIdentifier(name: string, owner: string): void {
  if (!IDENTIFIER.test(name)) {
    throw new Error(
      `${JSON.stringify(name)} is not a name ${owner} may receive (§8.4).`,
    );
  }
}

/**
 * A uid a same-name fold retired, and the uid that survived it (schema v11).
 *
 * Exit gate ruling 1: the surviving uid is the §4 winner's, so exactly one of
 * the two uids becomes history — but the other device may still have ops queued
 * under it (a note inside that folder, an edit, a delete). This is the durable
 * mapping the engine records at the fold and reads wherever an op, a payload
 * parent or a tombstone names a record.
 *
 * Upserted rather than inserted: a fold can be reached again with the same loser
 * (a re-delivered create), and the winner is the same answer every time.
 */
export function uidAliasStatements(
  table: SyncTable,
  loserUid: string,
  winnerUid: string,
  now: Date = new Date(),
): BatchStatement[] {
  if (loserUid === winnerUid) return [];
  return [
    {
      sql: `INSERT INTO sync_uid_aliases (entity_table, loser_uid, winner_uid, updated_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(entity_table, loser_uid) DO UPDATE SET
              winner_uid = excluded.winner_uid,
              updated_at = excluded.updated_at`,
      params: [table, loserUid, winnerUid, nowIso(now)],
    },
  ];
}

/** The narrow read surface an alias lookup needs — a driver, or any reader. */
export interface AliasReader {
  query<T extends Queryable>(sql: string, params?: unknown[]): Promise<T[]>;
}

/** The uid a loser was folded onto, or undefined when this device never folded it. */
export async function readUidAlias(
  reader: AliasReader,
  table: SyncTable,
  uid: string,
): Promise<string | undefined> {
  const [row] = await reader.query<{ winner_uid: string }>(
    "SELECT winner_uid FROM sync_uid_aliases WHERE entity_table = ? AND loser_uid = ?",
    [table, uid],
  );
  return row?.winner_uid;
}

/**
 * Follow this device's own fold history to the uid that names a record NOW
 * (D-6, §8.4). A chain is possible — a row folded once can fold again onto a
 * third uid — and is walked with the same hop bound the engine uses.
 */
export async function resolveWireUid(
  reader: AliasReader,
  table: SyncTable,
  uid: string,
): Promise<string> {
  let current = uid;
  for (let hop = 0; hop < 8; hop += 1) {
    const winner = await readUidAlias(reader, table, current);
    if (winner === undefined || winner === current) return current;
    current = winner;
  }
  return current;
}

/**
 * D-6's send-time resolution: a payload's parent uids, rewritten through this
 * device's own `sync_uid_aliases` before the op leaves.
 *
 * Op payloads are never rewritten once recorded, so an op queued before a fold
 * still names the uid the sender had for the parent. The receiver would compose
 * a subselect for a uid it no longer holds — NULL into a NOT NULL foreign key,
 * a batch that fails every redelivery. The sender resolves what it knows: a uid
 * with an alias travels under its winner. Aliases themselves never travel; the
 * table is device-local bookkeeping.
 */
export async function resolveWireParentUids(
  reader: AliasReader,
  table: SyncTable,
  fields: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const parents = FOREIGN_KEYS[table];
  if (parents === undefined) return fields;
  let resolved: Record<string, unknown> | null = null;
  for (const [field, parent] of Object.entries(parents)) {
    const value = fields[field];
    if (typeof value !== "string") continue;
    const winner = await resolveWireUid(reader, parent, value);
    if (winner === value) continue;
    resolved ??= { ...fields };
    resolved[field] = winner;
  }
  return resolved ?? fields;
}

/**
 * §8.4's fold: the local row that already holds this natural key becomes the
 * incoming record.
 *
 * Shared by both borders that must obey the rule — the snapshot's row write
 * (`snapshotRowStatements`) and the Stage 1 op apply, which §8.4 says inherits
 * it (`composeOp`'s create branch). The caller passes the record it means to
 * write: the local row whose name matches is re-keyed onto that uid first.
 *
 * The two statements are a pair and always run before the row write:
 *
 * 1. the displaced row's stamp is removed, because the row write that follows
 *    records the record's stamp under its *new* uid — leaving the old one would
 *    orphan a stamp under a uid no row carries;
 * 2. the row is re-keyed in place. Its local `id` is untouched, so every child
 *    written against it (entries pointing at this wallet or category, notes
 *    pointing at this collection) stays attached, and the incoming fields then
 *    land through the ordinary upsert exactly as if the uid had matched.
 *
 * Both statements are guarded by `uid != ?`, so they match nothing in the two
 * ordinary cases — the incoming uid already exists here (a re-adoption), or no
 * local row carries the name (a genuinely new record) — and in those cases the
 * apply is byte-for-byte the pre-fold behaviour.
 */
export function foldStatements(
  op: Pick<SnapshotOp, "table" | "uid" | "fields">,
): BatchStatement[] {
  const match = naturalKeyWhere(op.table, op.fields);
  // No usable natural key in the incoming fields: nothing to fold.
  if (match === null) return [];
  const statements: BatchStatement[] = [
    {
      sql: `DELETE FROM sync_row_stamps
            WHERE entity_table = ?
              AND entity_uid IN (SELECT uid FROM "${op.table}" WHERE ${match.sql} AND uid IS NOT NULL AND uid != ?)`,
      params: [op.table, ...match.params, op.uid],
    },
  ];
  // A rename collision folds a row that already has its own children onto the
  // incoming record. When the target uid is already held, the loser row is
  // REMOVED and its children are re-pointed at the winner; when it is a new
  // uid, the loser row is re-keyed in place and keeps its id and children.
  for (const ref of childReferencesOf(op.table)) {
    if (ref.child === "category_targets") {
      // UNIQUE `category_id`: a loser target cannot move onto a winner
      // that already holds one (see `repointChildrenStatements`).
      statements.push({
        sql: `DELETE FROM "category_targets"
              WHERE "category_id" IN (SELECT id FROM "${op.table}" WHERE ${match.sql} AND uid IS NOT NULL AND uid != ?)
                AND EXISTS (SELECT 1 FROM "category_targets" held
                             WHERE held."category_id" =
                               (SELECT id FROM "${op.table}" WHERE uid = ?))`,
        params: [...match.params, op.uid, op.uid],
      });
    }
    statements.push({
      sql: `UPDATE "${ref.child}" SET "${ref.column}" = (SELECT id FROM "${op.table}" WHERE uid = ?)
            WHERE "${ref.column}" IN (SELECT id FROM "${op.table}" WHERE ${match.sql} AND uid IS NOT NULL AND uid != ?)
              AND EXISTS (SELECT 1 FROM "${op.table}" WHERE uid = ?)`,
      params: [op.uid, ...match.params, op.uid, op.uid],
    });
  }
  if (op.table === "expense_categories") {
    // The loser's desktop-only cap moves to the winner when the winner
    // holds none (see `repointChildrenStatements`); otherwise the
    // ON DELETE CASCADE below takes it with the loser row.
    statements.push({
      sql: `UPDATE "expense_limits"
            SET "category_id" = (SELECT id FROM "expense_categories" WHERE uid = ?)
            WHERE "category_id" IN (SELECT id FROM "expense_categories" WHERE ${match.sql} AND uid IS NOT NULL AND uid != ?)
              AND EXISTS (SELECT 1 FROM "expense_categories" WHERE uid = ?)
              AND NOT EXISTS (SELECT 1 FROM "expense_limits" held
                               WHERE held."category_id" =
                                 (SELECT id FROM "expense_categories" WHERE uid = ?))`,
      params: [op.uid, ...match.params, op.uid, op.uid, op.uid],
    });
  }
  statements.push(
    {
      sql: `DELETE FROM "${op.table}"
            WHERE ${match.sql} AND uid IS NOT NULL AND uid != ?
              AND EXISTS (SELECT 1 FROM "${op.table}" WHERE uid = ?)`,
      params: [...match.params, op.uid, op.uid],
    },
    {
      sql: `UPDATE "${op.table}" SET uid = ?
            WHERE ${match.sql} AND uid IS NOT NULL AND uid != ?
              AND NOT EXISTS (SELECT 1 FROM "${op.table}" WHERE uid = ?)`,
      params: [op.uid, ...match.params, op.uid, op.uid],
    },
  );
  return statements;
}

/**
 * One row's columns, values and params, shared by every apply that writes a
 * synced record (§8.4, §9.1).
 *
 * A foreign key is resolved by subselect — `(SELECT id FROM "collections"
 * WHERE uid = ?)` — never by a read before the transaction. That is what makes
 * "parents first" a property of the batch instead of a race: the parent is
 * inserted earlier in the SAME transaction, so the subselect finds it.
 *
 * An absent parent resolves to NULL. The `NOT NULL` foreign keys
 * (`income_entries`, `expense_entries`, `shopping_items`, `habit_logs`) then
 * refuse, and the whole batch adopts nothing; the nullable two
 * (`notes.collection_id`, `jobs.shop_id`) would land that record unlinked.
 * That is unreachable from a well-formed payload — the reader walks all 17
 * tables in one transaction, parents first — and a row with no parent at all
 * arrives as an explicit `null` `_uid`, which is written as a literal NULL
 * rather than a subselect, so the two cases cannot be confused.
 */
/**
 * A row's fields as a write may use them.
 *
 * The vault's two envelope keys are not columns (§12.3 decision 2): they are
 * written into this device's own settings by `vaultMetadataStatements`, never
 * into the row. Every other table's fields are its columns, unchanged.
 */
function writableFields(op: SnapshotOp): Record<string, unknown> {
  return op.table === "vault_items"
    ? splitVaultMetadata(op.fields).fields
    : op.fields;
}

function snapshotColumns(op: SnapshotOp): {
  columns: string[];
  values: string[];
  params: unknown[];
} {
  const foreignKeys = FOREIGN_KEYS[op.table] ?? {};
  const plainUids = PLAIN_UID_COLUMNS[op.table] ?? [];
  const columns: string[] = ["uid"];
  const values: string[] = ["?"];
  const params: unknown[] = [op.uid];
  for (const [key, value] of Object.entries(writableFields(op))) {
    if (key === "uid") continue;
    // Derived parent totals/status are recomputed by local triggers from the
    // child rows; an old peer that sends them does not overwrite the sum.
    if (isDerivedField(op.table, key)) continue;
    if (key === "id") {
      throw new Error(
        `a snapshot must not carry ${op.table}'s local id; the uid is its identity (§8.4).`,
      );
    }
    // A cents column is whole by contract (audit A3 / M14). The sync engine
    // checks its own ops, but the first-pairing snapshot is a different border:
    // a peer's `12.5` would bind here as a SQLite REAL and every SUM,
    // comparison and export over that column would drift from then on. Refused
    // before a statement is built, so the whole batch adopts nothing.
    if (
      key.endsWith("_cents") &&
      value !== null &&
      value !== undefined &&
      (typeof value !== "number" || !Number.isSafeInteger(value))
    ) {
      throw new Error(
        `the snapshot sent ${op.table}.${key} as ${JSON.stringify(value)}, which is not a whole number of cents (§8.4).`,
      );
    }
    const parent = foreignKeys[key];
    if (parent !== undefined) {
      assertIdentifier(parent, op.table);
      columns.push(`${key.slice(0, -"_uid".length)}_id`);
      if (
        op.table === "transfers" &&
        key === "fee_category_uid" &&
        !(Number(writableFields(op).fee_cents ?? 0) > 0)
      ) {
        // The other half of the fee CHECK: no fee, no fee category.
        values.push("NULL");
      } else if (value === null || value === undefined) {
        // An unlinked row: the sender's own `NULL` foreign key. Spelled as
        // NULL rather than a subselect, so it cannot be confused with a parent
        // this batch merely failed to find.
        values.push("NULL");
      } else {
        values.push(`(SELECT id FROM "${parent}" WHERE uid = ?)`);
        params.push(value);
      }
      continue;
    }
    if (key.endsWith("_uid") && !plainUids.includes(key)) {
      throw new Error(
        `the snapshot sent ${op.table}.${key}, which names no parent table this build keeps (§8.4).`,
      );
    }
    assertIdentifier(key, op.table);
    columns.push(key);
    if (op.table === "transfers" && key === "fee_cents") {
      // The fee CHECK: a fee with no category row here — the category was
      // deleted on this device, or the payload names none — cannot land.
      // Zero the fee in the same statement rather than wedging the whole
      // snapshot batch on the constraint (the transfer survives; only the
      // deleted category's explanation of its fee is dropped).
      const feeCategory = writableFields(op).fee_category_uid;
      if (typeof feeCategory === "string" && feeCategory.length > 0) {
        values.push(
          `(CASE WHEN (SELECT id FROM "expense_categories" WHERE uid = ?) IS NULL THEN 0 ELSE ? END)`,
        );
        params.push(feeCategory, value);
      } else {
        values.push("0");
      }
      continue;
    }
    values.push("?");
    params.push(value);
  }
  if (
    op.table === "inbox_items" &&
    writableFields(op).status === "converted" &&
    writableFields(op).converted_id == null &&
    !columns.includes("converted_id")
  ) {
    // `converted_id` is local and never crosses; a converted row still
    // needs one for the CHECK, and 0 is "no local target" (engine's rule).
    columns.push("converted_id");
    values.push("0");
  }
  if (columns.length === 1) {
    throw new Error(
      `the snapshot sent ${op.table} ${op.uid} with no fields (§8.4).`,
    );
  }
  return { columns, values, params };
}

/**
 * True when `op` is the pre-v27 synthetic child row: a payment or repayment
 * whose amount was once a `paid_cents` / `repaid_cents` counter and which no
 * local write ever stamped (FixWave Session 2).
 */
export function isBackfillPaymentOp(op: SnapshotOp): boolean {
  return (
    (op.table === "job_payments" || op.table === "loan_repayments") &&
    op.stamp.counter === 0 &&
    op.stamp.opId === "unstamped"
  );
}

/**
 * The deterministic uid of a v27 synthetic child: the parent's uid with its
 * first and last characters swapped (`backfillPaymentUid` in backup.ts and
 * MIGRATION_26_27 mint the same transform). Spelled here too because the
 * sync store must not import the backup module.
 */
function syntheticChildUid(parentUid: string): string {
  if (parentUid.length <= 1) return parentUid;
  return `${parentUid.slice(-1)}${parentUid.slice(1, -1)}${parentUid.slice(0, 1)}`;
}

/**
 * The dedup guard for already-migrated devices: an unstamped synthetic child
 * records money this device may already hold as its own synthetic child, so
 * applying it again would double that money. A real payment carries its
 * own stamp and is never skipped here.
 *
 * Two shapes are the same money:
 *
 * - the existing child sum equals the incoming amount (the original guard:
 *   the parent's whole paid total is this one synthetic row, spelled with
 *   whatever uid the other migration minted);
 * - this device already holds a synthetic child of the same amount — the
 *   deterministic uid, or a child no local write ever stamped — beside
 *   newer real payments. Sum equality alone missed that case: synthetic
 *   4000 + a real 1000 payment sums to 5000, so an incoming unstamped 4000
 *   was inserted and the total became 9000 instead of staying 5000.
 */
export async function isDuplicateBackfillChild(
  reader: AliasReader,
  op: SnapshotOp,
): Promise<boolean> {
  if (!isBackfillPaymentOp(op)) return false;
  const amount = op.fields.amount_cents;
  if (
    typeof amount !== "number" ||
    !Number.isSafeInteger(amount) ||
    amount <= 0
  ) {
    return false;
  }
  const job = op.table === "job_payments";
  const parentUid = job ? op.fields.job_uid : op.fields.loan_uid;
  if (typeof parentUid !== "string" || parentUid.length === 0) return false;
  const parentTable = job ? "jobs" : "loans";
  const childTable = job ? "job_payments" : "loan_repayments";
  const fk = job ? "job_id" : "loan_id";
  const [row] = await reader.query<{
    total: number | null;
    synthetic: number | null;
  }>(
    `SELECT (SELECT COALESCE(SUM(c.amount_cents), 0)
               FROM "${childTable}" c
              WHERE c."${fk}" = p.id AND c.uid <> ?) AS total,
            (SELECT count(*)
               FROM "${childTable}" c
              WHERE c."${fk}" = p.id AND c.uid <> ?
                AND c.amount_cents = ?
                AND (c.uid = ?
                     OR NOT EXISTS (SELECT 1 FROM sync_row_stamps s
                                     WHERE s.entity_table = ?
                                       AND s.entity_uid = c.uid
                                       AND s.counter > 0))) AS synthetic
       FROM "${parentTable}" p
      WHERE p.uid = ?`,
    [
      op.uid,
      op.uid,
      amount,
      syntheticChildUid(parentUid),
      childTable,
      parentUid,
    ],
  );
  return (
    row !== undefined &&
    (Number(row.total ?? 0) === amount || Number(row.synthetic ?? 0) > 0)
  );
}

/** §4.2's clock carry for the statement builders outside the op engine. */
export function lamportStatements(
  highest: number,
  now: Date = new Date(),
): BatchStatement[] {
  if (highest <= 0) return [];
  return [
    {
      sql: "UPDATE sync_state SET lamport = max(lamport, ?), updated_at = ? WHERE id = 1",
      params: [highest, nowIso(now)],
    },
  ];
}

/**
 * §13.1's border stamp for the two row-carrying borders that are not the
 * engine: a reminder whose payload carries no creator is stamped with the
 * SENDER's device id — the row came from that device, so that device is where
 * it was created (or, for a legacy row, the best evidence there is).
 *
 * A payload that already names a creator keeps it: a real creator id is never
 * overwritten by a passing border.
 */
function withSenderCreator(
  op: SnapshotOp,
  senderDeviceId?: string,
): SnapshotOp {
  if (op.table !== "reminders") return op;
  if (op.fields.created_by_device_id != null) return op;
  if (senderDeviceId === undefined || senderDeviceId.length === 0) return op;
  return {
    ...op,
    fields: { ...op.fields, created_by_device_id: senderDeviceId },
  };
}

/**
 * §8.4's row write: the record and its stamp, as two statements.
 *
 * The stamp is written too (§4.2): the row's value came from that write, and
 * a merge that read it as pre-history would let any edit win over it.
 * `field_stamps` stays empty because the snapshot carries a row stamp; claiming
 * per-field stamps here would claim more than the desktop sent.
 */
/**
 * D-6: the alias a SNAPSHOT fold must record, expressed in SQL so no read is
 * needed before the batch.
 *
 * `foldStatements` re-keys a same-name local row onto the incoming uid, and
 * without this the device that folded it keeps no memory of the uid it retired
 * — so an op queued under that uid (or a payload naming it as a parent) had
 * nothing to resolve against, which is how a pre-pairing edit could arrive
 * naming a parent the receiver no longer holds. The engine's fold records the
 * same fact through `uidAliasStatements`; this is the snapshot border's half.
 */
function foldAliasFromKeyStatements(
  op: SnapshotOp,
  now: Date,
): BatchStatement[] {
  const match = naturalKeyWhere(op.table, op.fields);
  if (match === null) return [];
  return [
    {
      sql: `INSERT INTO sync_uid_aliases (entity_table, loser_uid, winner_uid, updated_at)
            SELECT ?, uid, ?, ? FROM "${op.table}"
            WHERE ${match.sql} AND uid IS NOT NULL AND uid <> ?
            ON CONFLICT(entity_table, loser_uid) DO UPDATE SET
              winner_uid = excluded.winner_uid,
              updated_at = excluded.updated_at`,
      params: [op.table, op.uid, nowIso(now), ...match.params, op.uid],
    },
  ];
}

export function snapshotRowStatements(
  op: SnapshotOp,
  now: Date = new Date(),
  senderDeviceId?: string,
): BatchStatement[] {
  assertSyncTable(op.table);
  const { columns, values, params } = snapshotColumns(
    withSenderCreator(op, senderDeviceId),
  );
  const updates = columns
    .filter((column) => column !== "uid")
    .map((column) => `"${column}" = excluded."${column}"`);
  // §8.4's fold comes first: a seed this device minted under its own uid has to
  // become the incoming record before the upsert can find it by uid. The alias
  // is recorded in the same statement list (D-6), so the retired uid stays
  // resolvable on the device that folded it — and only there.
  const statements = [
    ...foldAliasFromKeyStatements(op, now),
    ...foldStatements(op),
  ];
  statements.push(
    {
      sql: `INSERT INTO "${op.table}" (${columns
        .map((column) => `"${column}"`)
        .join(", ")})
            VALUES (${values.join(", ")})
            ON CONFLICT(uid) DO UPDATE SET ${updates.join(", ")}`,
      params,
    },
    {
      sql: `INSERT INTO sync_row_stamps (entity_table, entity_uid, counter, device_id, op_id, field_stamps, updated_at)
            VALUES (?, ?, ?, ?, ?, '{}', ?)
            ON CONFLICT(entity_table, entity_uid) DO UPDATE SET
              counter = excluded.counter,
              device_id = excluded.device_id,
              op_id = excluded.op_id,
              field_stamps = excluded.field_stamps,
              updated_at = excluded.updated_at`,
      params: [
        op.table,
        op.uid,
        op.stamp.counter,
        op.stamp.deviceId,
        op.stamp.opId,
        nowIso(now),
      ],
    },
  );
  return statements;
}

/**
 * §9.1's row write, the upload direction — the SAME rule as §8.4's, by ruling:
 * a natural key folds, it never collides.
 *
 * The plan offers only uids this device does not hold, so the ordinary case is
 * a new record with the phone's stamp — the merge baseline for everything
 * Stage 1 later compares against it. But the plan was computed against a
 * snapshot, and the desktop can create a same-named record afterwards: a seed
 * wallet, a category, a folder. §8.4 already says what that is — the same
 * record, seen twice — so the local row keeps its `id` (its children stay
 * attached), its `uid` is re-keyed to the incoming one, and the incoming fields
 * and stamp land through the upsert, with the retired uid recorded as an alias.
 *
 * Before this ruling the two borders disagreed and the upload aborted whole on
 * the unique name. §8.4 wins: one merge rule, `foldStatements`, on both.
 */
export function uploadRowStatements(
  op: SnapshotOp,
  now: Date = new Date(),
  senderDeviceId?: string,
): BatchStatement[] {
  return snapshotRowStatements(op, now, senderDeviceId);
}

/**
 * §9.1's apply, whole: every uploaded row as ONE statement list, parents
 * first (the same `SYNC_TABLES` order the snapshot apply sorts by), for the
 * caller's one transaction. An uploaded child whose parent is itself in the
 * upload resolves by the same subselect; a parent this device already holds
 * resolves the same way.
 */
export function uploadStatements(
  ops: readonly SnapshotOp[],
  now: Date = new Date(),
  senderDeviceId?: string,
): BatchStatement[] {
  const order = new Map(
    (Object.keys(SYNC_TABLES) as SyncTable[]).map((table, index) => [
      table,
      index,
    ]),
  );
  const sorted = [...ops].sort(
    (left, right) =>
      (order.get(left.table) ?? 0) - (order.get(right.table) ?? 0),
  );
  const statements: BatchStatement[] = [];
  for (const op of sorted)
    statements.push(...uploadRowStatements(op, now, senderDeviceId));
  return statements;
}

// ---------------------------------------------------------------------------
// §13.2 — the losing side of a conflict, archived on the device that held it.
// ---------------------------------------------------------------------------

/**
 * The §13.2 sync tables whose losers archive, and the Trash type each lands
 * under.
 *
 * Deliberately not every synced table: habit check-ins are not content (§9.5),
 * Budget's append-only rows have no losing edit to keep, Vault is read-only
 * desktop-to-mobile, and an overwritten reminder definition is not content
 * either (§13.2). A table absent from this map produces no statements — the
 * loser is simply decided and dropped.
 */
export const CONFLICT_TRASH_TYPES: Partial<Record<SyncTable, TrashEntityType>> =
  {
    notes: "note",
    tasks: "task",
    shopping_lists: "shopping_list",
    shopping_items: "shopping_item",
    // Schema v28 (FixWave Session 1): money rows get the same trace copies, so
    // a dropped money op, a dropped split edit or a cascaded child is kept on
    // this device instead of vanishing.
    wallets: "wallet",
    income_categories: "income_category",
    expense_categories: "expense_category",
    income_entries: "income_entry",
    expense_entries: "expense_entry",
    transfers: "transfer",
    schedules: "schedule",
    schedule_drafts: "schedule_draft",
    entry_rules: "entry_rule",
    entry_splits: "entry_split",
    category_targets: "category_target",
    shops: "shop",
    jobs: "job",
    job_payments: "job_payment",
    loans: "loan",
    loan_repayments: "loan_repayment",
  };

/** The key a loser's locally held row is looked up by, §1.1's `(table, uid)`. */
export function conflictRowKey(table: SyncTable, uid: string): string {
  return `${table}\u0000${uid}`;
}

/**
 * One losing record as this device holds it: the local id and the full field
 * set, read by the caller BEFORE the winning apply overwrites the row.
 */
export interface HeldConflictRow {
  table: SyncTable;
  uid: string;
  row: Record<string, unknown>;
}

/**
 * §13.2's conflict copies, as statements to PREPEND to the winning apply's
 * `driver.batch`.
 *
 * Same transaction, copy first: §5.5 says the copy lands on the device that
 * held the losing value, in the same commit as the winning apply. Either both
 * are written or neither is — a batch that fails after the copy has been
 * prepared leaves no Trash row behind, because nothing here runs outside the
 * caller's transaction.
 *
 * Each statement is one `trash_items` INSERT whose snapshot is the ordinary
 * snapshot shape (empty child arrays — a conflict loser's children are not
 * archived) plus the §13.2 marker: the label, the losing uid, and the winning
 * field values, so the Trash page can show the copy beside what won. `won` is
 * carried verbatim from `conflictLosers()`; the UI derives the comparable text
 * from it.
 *
 * A loser whose table is not in `CONFLICT_TRASH_TYPES` produces nothing. A
 * loser whose locally held row was not supplied is a caller bug — the copy
 * cannot be built from the loser alone — so it throws instead of archiving a
 * half-record.
 */
export function conflictCopyStatements(
  losers: readonly ConflictLoser[],
  held: readonly HeldConflictRow[],
  today: string = todayLocal(),
): BatchStatement[] {
  const byKey = new Map(
    held.map((entry) => [conflictRowKey(entry.table, entry.uid), entry]),
  );
  const statements: BatchStatement[] = [];
  for (const loser of losers) {
    const type = CONFLICT_TRASH_TYPES[loser.table];
    if (type === undefined) continue;
    const entry = byKey.get(conflictRowKey(loser.table, loser.uid));
    if (entry === undefined) {
      throw new Error(
        `a ${loser.table} conflict copy needs the losing row as this device holds it; ${loser.uid} was not supplied (§13.2).`,
      );
    }
    const id = entry.row.id;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
      throw new Error(
        `the losing ${loser.table} row ${loser.uid} has no local id, so it cannot be archived (§13.2).`,
      );
    }
    const entity: Record<string, unknown> = {};
    for (const column of TRASH_SNAPSHOT_COLUMNS[type]) {
      entity[column] = entry.row[column] ?? null;
    }
    const conflict: TrashConflictCopy = {
      kind: TRASH_CONFLICT_KIND,
      label: loser.label || CONFLICT_COPY_LABEL,
      table: loser.table,
      uid: loser.uid,
      won: loser.won,
    };
    const snapshot = {
      version: TRASH_SNAPSHOT_VERSION,
      snapshotId: crypto.randomUUID(),
      entity,
      channels: [],
      tags: [],
      photoRefs: [],
      links: [],
      inboxRefs: [],
      conflict,
    };
    statements.push({
      sql: "INSERT INTO trash_items (entity_type, entity_id, snapshot, deleted_at, created_at) VALUES (?, ?, ?, ?, ?)",
      params: [type, id, JSON.stringify(snapshot), today, today],
    });
  }
  return statements;
}

/**
 * §13.2's copy of a record an operation NAMED but could not land — the
 * dropped-with-trace rule for an op whose parent is gone (PR #25, D-6).
 *
 * The op's parent is gone (after alias consultation), so the write would break
 * a foreign key and wedge every redelivery. The op is dropped, but not
 * silently: for a §13.2 mutable entity the fields it named are archived in
 * this device's own Trash, labelled as a copy, so the user's data survives in
 * the place the spec reserves for losing values. Other tables drop with no
 * copy, exactly as §13.2 scopes the archive.
 *
 * There is no local row behind this copy — the row was never written — so
 * `entity_id` is a fresh local Trash slot rather than "the id of the row it
 * lost to". Conflict copies are already excluded from every "is this id
 * claimed by Trash?" query (`NOT_A_CONFLICT_COPY`), so the number names
 * nothing live.
 */
export const DROPPED_OP_COPY_LABEL =
  "Conflict copy — its parent record is gone; kept on this device only";

/**
 * The same copy for a different absence (§5.3, SW-03): the op edited a record
 * this device does not hold at all. Nothing is written for the record, but the
 * values the op carried survive here rather than being acked and lost.
 */
export const ABSENT_ROW_COPY_LABEL =
  "Conflict copy — the record it edited is gone; kept on this device only";

export async function droppedOpCopyStatements(
  driver: DataDriver,
  table: SyncTable,
  uid: string,
  fields: Record<string, unknown>,
  today: string = todayLocal(),
  label: string = DROPPED_OP_COPY_LABEL,
): Promise<BatchStatement[]> {
  const type = CONFLICT_TRASH_TYPES[table];
  if (type === undefined) return [];
  const entity: Record<string, unknown> = {};
  const foreignKeys = LOCAL_FOREIGN_KEYS[table] ?? {};
  // A dropped UPDATE names only the fields it changed. When this device
  // still holds the row (the split-expense drop is the case that matters),
  // the trace is that row with the op's values overlaid — a whole record
  // the Trash restore can actually insert. Built from the op alone, the
  // copy carried `created_at: null` and restoring it died on a raw SQLite
  // NOT NULL error.
  const [held] = await driver.query<Record<string, unknown>>(
    `SELECT * FROM "${table}" WHERE uid = ?`,
    [uid],
  );
  for (const column of TRASH_SNAPSHOT_COLUMNS[type]) {
    const value = fields[column];
    if (value !== undefined && value !== null) {
      entity[column] = value;
      continue;
    }
    if (
      held !== undefined &&
      held[column] !== undefined &&
      held[column] !== null
    ) {
      entity[column] = held[column];
      continue;
    }
    // The payload names parents by uid; the snapshot stores the local row
    // number. Resolve the uid when the parent is held here, so a trace copy of
    // a split drop or an edit can be restored; when the parent is the thing
    // that is missing, null is the honest value.
    const parent = foreignKeys[column];
    const parentUid =
      parent === undefined
        ? undefined
        : fields[`${column.slice(0, -"_id".length)}_uid`];
    if (parent !== undefined && typeof parentUid === "string" && parentUid) {
      const [row] = await driver.query<{ id: number }>(
        `SELECT id FROM "${parent}" WHERE uid = ?`,
        [parentUid],
      );
      entity[column] = row?.id ?? null;
    } else {
      entity[column] = null;
    }
  }
  const conflict: TrashConflictCopy = {
    kind: TRASH_CONFLICT_KIND,
    label,
    table,
    uid,
    won: {},
  };
  const snapshot = {
    version: TRASH_SNAPSHOT_VERSION,
    snapshotId: crypto.randomUUID(),
    entity,
    channels: [],
    tags: [],
    photoRefs: [],
    links: [],
    inboxRefs: [],
    conflict,
  };
  // There is no live row behind this copy, so `entity_id` is a fresh Trash
  // slot; the snapshot's own `id` must name that same slot, or `list`'s
  // payload validation refuses the row as incomplete.
  const [slot] = await driver.query<{ next: number }>(
    "SELECT COALESCE(MAX(entity_id), 0) + 1 AS next FROM trash_items",
  );
  const entityId = slot?.next ?? 1;
  snapshot.entity = { ...entity, id: entityId };
  return [
    {
      sql: "INSERT INTO trash_items (entity_type, entity_id, snapshot, deleted_at, created_at) VALUES (?, ?, ?, ?, ?)",
      params: [type, entityId, JSON.stringify(snapshot), today, today],
    },
  ];
}

/**
 * §8.4's apply, whole: every staged row and tombstone as ONE statement list.
 *
 * The caller gives this to one `driver.batch`, which is the snapshot's single
 * transaction — a failure leaves no adopted row behind, and an interruption is
 * re-taken from the start rather than resumed.
 *
 * Rows are ordered parents-first (`UID_TABLES`'s own order) no matter what
 * order the batches arrived in, because a child's subselect only finds a parent
 * that was written earlier in the same batch.
 *
 * A tombstone is only ever written forward, under the SAME §4 order the
 * engine's `tombstoneStatement` uses — counter, then device id, then op id. The
 * counter-only clause this replaced disagreed with the op path at equal
 * counters, so the same two deletes resolved differently depending on which
 * route delivered them.
 */
/**
 * True when a batch-level vault carriage names an OLDER generation than a
 * vault this device already holds from its paired desktop (provenance-stamped
 * rows or tombstones). A re-delivered older carriage must not roll the local
 * vault back (FixWave Session 1).
 */
export async function vaultCarriageIsStale(
  reader: AliasReader,
  meta: VaultMetaWire,
  local: VaultMetadata,
): Promise<boolean> {
  if (local.generation === null || meta.generation >= local.generation) {
    return false;
  }
  const [provenance] = await reader.query<{ n: number }>(
    `SELECT
       (SELECT count(*) FROM sync_row_stamps
         WHERE entity_table = 'vault_items')
     + (SELECT count(*) FROM sync_tombstones
         WHERE entity_table = 'vault_items') AS n`,
  );
  return (provenance?.n ?? 0) > 0;
}

/** §12.3's batch-level carriage, with the stale-generation guard applied. */
export async function vaultCarriageStatements(
  reader: AliasReader,
  meta: VaultMetaWire,
): Promise<BatchStatement[]> {
  const local = await readVaultMetadata(reader);
  if (await vaultCarriageIsStale(reader, meta, local)) return [];
  return vaultMetaApplyStatements(meta, local);
}

export function snapshotStatements(
  ops: readonly SnapshotOp[],
  tombstones: readonly SnapshotTombstoneOp[] = [],
  now: Date = new Date(),
  senderDeviceId?: string,
  vaultCarriage?: {
    meta: VaultMetaWire;
    local: VaultMetadata;
  } | null,
): BatchStatement[] {
  // `SYNC_TABLES` is declared in `UID_TABLES`'s order — parents before children
  // — and `store.test.ts` pins the two against each other, so this sort cannot
  // quietly stop being parents-first.
  const order = new Map(
    (Object.keys(SYNC_TABLES) as SyncTable[]).map((table, index) => [
      table,
      index,
    ]),
  );
  const sorted = [...ops].sort(
    (left, right) =>
      (order.get(left.table) ?? 0) - (order.get(right.table) ?? 0),
  );
  const statements: BatchStatement[] = [];
  // §12.3 decision 5: the vault section is WHOLESALE. The phone's vault is a
  // copy of the desktop's, and an adoption is where the copy is taken — the
  // existing items and their stamps go first, in this same transaction, and
  // the snapshot's set lands under the generation it carries. A snapshot with
  // no vault rows leaves this device's vault alone: nothing here is the
  // desktop's to delete (§9.1), and an empty desktop vault would otherwise
  // wipe a vault this device created for itself.
  const vaultRows = sorted.filter((op) => op.table === "vault_items");
  for (const op of sorted) {
    if (op.table === "vault_items") continue;
    statements.push(...snapshotRowStatements(op, now, senderDeviceId));
  }
  if (vaultRows.length > 0) {
    statements.push(...vaultWipeStatements());
    // The envelope, once: every vault row of one snapshot carries the same
    // pair, and the first that names a generation is the snapshot's.
    const carried = vaultRows
      .map((op) => splitVaultMetadata(op.fields).metadata)
      .find(
        (metadata) =>
          metadata.generation !== null || metadata.verifier !== null,
      );
    statements.push(
      ...vaultMetadataStatements(
        carried ?? { generation: null, verifier: null },
      ),
    );
    for (const op of vaultRows)
      statements.push(...snapshotRowStatements(op, now, senderDeviceId));
  } else if (vaultCarriage) {
    // F-2: no vault rows, but the sender has a vault set up — the batch-level
    // carriage is the only way its generation and verifier can land here.
    // With rows present the envelope above already carried the same pair, so
    // the carriage is spent either way and never applied twice.
    statements.push(
      ...vaultMetaApplyStatements(vaultCarriage.meta, vaultCarriage.local),
    );
  }
  for (const tombstone of tombstones) {
    assertSyncTable(tombstone.table);
    const outranks = tombstoneOutranksRow(
      tombstone.table,
      tombstone.uid,
      tombstone.stamp,
    );
    statements.push({
      // `INSERT … SELECT … WHERE` rather than `VALUES`, because the tombstone
      // itself is guarded: one the live row outranks is not recorded at all.
      // §4 gives the newer write the win, and a tombstone row here would claim
      // the opposite. The conflict clause keeps an older tombstone from
      // replacing a newer one.
      sql: `INSERT INTO sync_tombstones (entity_table, entity_uid, counter, device_id, op_id, deleted_at)
            SELECT ?, ?, ?, ?, ?, ?
            WHERE ${outranks.sql}
            ON CONFLICT(entity_table, entity_uid) DO UPDATE SET
              counter = excluded.counter,
              device_id = excluded.device_id,
              op_id = excluded.op_id,
              deleted_at = excluded.deleted_at
            WHERE excluded.counter > sync_tombstones.counter
               OR (excluded.counter = sync_tombstones.counter AND excluded.device_id > sync_tombstones.device_id)
               OR (excluded.counter = sync_tombstones.counter AND excluded.device_id = sync_tombstones.device_id AND excluded.op_id > sync_tombstones.op_id)`,
      params: [
        tombstone.table,
        tombstone.uid,
        tombstone.stamp.counter,
        tombstone.stamp.deviceId,
        tombstone.stamp.opId,
        nowIso(now),
        ...outranks.params,
      ],
    });
    // Children first, under the same §4 guard: a row this device still
    // references — a transfer's fee category, a desktop-only recurring
    // payment's wallet, a payable's shop — would otherwise refuse the
    // parent delete on its foreign key and wedge every re-adoption.
    // Nullable keys unlink (a fee category zeroes its fee, see
    // `unlinkAssignments`); NOT NULL children go with the parent, exactly
    // as the engine's cascade-with-trace decides for an op delete.
    for (const ref of childReferencesOf(tombstone.table)) {
      const parentRows = `(SELECT id FROM "${tombstone.table}" WHERE uid = ? AND ${outranks.sql})`;
      if (ref.nullable) {
        statements.push({
          sql: `UPDATE "${ref.child}" SET ${unlinkAssignments(ref.child, ref.column)}
                WHERE "${ref.column}" IN ${parentRows}`,
          params: [tombstone.uid, ...outranks.params],
        });
      } else {
        if (ref.synced) {
          statements.push({
            sql: `DELETE FROM sync_row_stamps
                  WHERE entity_table = ?
                    AND entity_uid IN (SELECT uid FROM "${ref.child}"
                                        WHERE "${ref.column}" IN ${parentRows}
                                          AND uid IS NOT NULL)`,
            params: [ref.child, tombstone.uid, ...outranks.params],
          });
        }
        statements.push({
          sql: `DELETE FROM "${ref.child}" WHERE "${ref.column}" IN ${parentRows}`,
          params: [tombstone.uid, ...outranks.params],
        });
      }
    }
    statements.push({
      // §5: a tombstone means the row is **deleted**, not merely recorded. On a
      // first adoption this finds nothing — the phone's uids are its own — but
      // on a re-adopted snapshot (§9.4) it is the difference between a record
      // the desktop has deleted and one still on screen. The same §4 guard
      // decides: a row the tombstone does not outrank stays.
      sql: `DELETE FROM "${tombstone.table}" WHERE uid = ? AND ${outranks.sql}`,
      params: [tombstone.uid, ...outranks.params],
    });
  }
  return statements;
}

// ---------------------------------------------------------------------------
// §9.2 — the merge a (re-)pairing performs, and §9.4's named replacement.
// ---------------------------------------------------------------------------

/**
 * Which rule a snapshot apply follows, named rather than implied:
 *
 *  * `merge` — §9.2's first pairing / ordinary re-pair. A row this device
 *    already holds is the same record: §4's stamp comparison decides, the
 *    winner's values land, and a losing value on a §13.2 mutable entity is
 *    archived locally in the same batch.
 *  * `replace` — §9.4's re-adoption after a restore: the desktop's data line
 *    is a different line, so what the snapshot carries REPLACES what is here.
 */
export type SnapshotApplyMode = "merge" | "replace";

/** §4's "before any stamp": a row nothing has ever stamped loses to any write. */
const PRE_HISTORY: VersionStamp = { counter: 0, deviceId: "", opId: "" };

/** The stamp this device holds for a record, if it has one (§4.2). */
async function heldSnapshotStamp(
  reader: AliasReader,
  table: SyncTable,
  uid: string,
): Promise<VersionStamp | undefined> {
  const [row] = await reader.query<{
    counter: number;
    device_id: string;
    op_id: string;
  }>(
    "SELECT counter, device_id, op_id FROM sync_row_stamps WHERE entity_table = ? AND entity_uid = ?",
    [table, uid],
  );
  return row
    ? { counter: row.counter, deviceId: row.device_id, opId: row.op_id }
    : undefined;
}

/**
 * A held row's fields in the SNAPSHOT's shape, restricted to the keys the
 * incoming row carries — what `conflictLosers` compares to decide whether the
 * two sides actually disagree.
 *
 * A parent is compared by presence, never by number: the snapshot names it by
 * uid and this device holds a local id, so the uid is read back through the
 * parent table. Two rows that agree on every field produce no copy (§9.2: "a
 * UID both sides hold with identical values: nothing to do").
 */
async function wireFieldsOfHeld(
  reader: AliasReader,
  table: SyncTable,
  op: SnapshotOp,
  row: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const fields: Record<string, unknown> = {};
  for (const field of Object.keys(writableFields(op))) {
    if (field === "id" || field === "uid") continue;
    if (isDerivedField(table, field)) continue;
    if ((PLAIN_UID_COLUMNS[table] ?? []).includes(field)) {
      fields[field] = row[field] ?? null;
      continue;
    }
    const column = field.endsWith("_uid")
      ? `${field.slice(0, -"_uid".length)}_id`
      : field;
    const parent = LOCAL_FOREIGN_KEYS[table]?.[column];
    if (parent === undefined) {
      fields[field] = row[column] ?? null;
      continue;
    }
    const local = row[column];
    let uid: string | null = null;
    if (typeof local === "number") {
      const [parentRow] = await reader.query<{ uid: string | null }>(
        `SELECT uid FROM "${parent}" WHERE id = ?`,
        [local],
      );
      uid = parentRow?.uid ?? null;
    }
    fields[field] = uid;
  }
  return fields;
}

/**
 * One staged row, merged rather than overwritten (§9.2, §13.2).
 *
 * A uid this device does not hold is a new record and lands as §8.4 always
 * did. A uid it DOES hold is the same record seen by both devices: §4's order
 * decides, and only the winner's values are written. When this device holds
 * the losing value and the table is a §13.2 mutable entity, that value is
 * copied to local trash FIRST, in this same batch — so a re-pair can no longer
 * silently replace a newer local edit with the desktop's older copy.
 */
async function mergeSnapshotRow(
  reader: AliasReader,
  op: SnapshotOp,
  now: Date,
  senderDeviceId?: string,
): Promise<{ statements: BatchStatement[]; replaced: number }> {
  assertSyncTable(op.table);
  const [held] = await reader.query<Record<string, unknown>>(
    `SELECT * FROM "${op.table}" WHERE uid = ?`,
    [op.uid],
  );
  if (held === undefined) {
    return {
      statements: snapshotRowStatements(op, now, senderDeviceId),
      replaced: 0,
    };
  }

  const incoming: VersionStamp = {
    counter: op.stamp.counter,
    deviceId: op.stamp.deviceId,
    opId: op.stamp.opId,
  };
  const heldStamp = await heldSnapshotStamp(reader, op.table, op.uid);
  // Conversion is terminal, stamp order aside (the engine's rule, at the
  // snapshot border): a converted capture never un-converts to an archive,
  // and a conversion never loses to a higher archive stamp — the target
  // record already exists on the converting device either way.
  if (op.table === "inbox_items") {
    const heldConverted = held.status === "converted";
    const incomingConverted = op.fields.status === "converted";
    if (heldConverted && !incomingConverted) {
      return { statements: [], replaced: 0 };
    }
    if (incomingConverted && !heldConverted) {
      return {
        statements: snapshotRowStatements(
          {
            ...op,
            fields: {
              ...op.fields,
              // `converted_id` is a local row id and never crosses; the
              // marker 0 is "converted, no local target" (engine's rule).
              converted_id: op.fields.converted_id ?? 0,
            },
          },
          now,
          senderDeviceId,
        ),
        replaced: 0,
      };
    }
  }
  // This device's value stands (or the two agree): nothing is written, and
  // the losing value is the SENDER's — its device writes that copy (§13.2).
  if (compareStamps(incoming, heldStamp ?? PRE_HISTORY) <= 0) {
    return { statements: [], replaced: 0 };
  }

  const mobile: SyncedRow = {
    table: op.table,
    uid: op.uid,
    stamp: heldStamp ?? PRE_HISTORY,
    fields: await wireFieldsOfHeld(reader, op.table, op, held),
  };
  const losers = conflictLosers([
    { table: op.table, uid: op.uid, desktop: op, mobile },
  ]).filter((loser) => loser.loser === "mobile");
  return {
    statements: [
      ...losers.flatMap((loser) =>
        conflictCopyStatements(
          [loser],
          [{ table: op.table, uid: op.uid, row: held }],
        ),
      ),
      ...snapshotRowStatements(op, now, senderDeviceId),
    ],
    replaced: losers.length,
  };
}

/**
 * §8.4's apply with §9.2's merge, as one statement list for one transaction.
 *
 * Rows go parents-first (the child's subselect only finds a parent written
 * earlier in the SAME batch), the vault section stays §12.3's wholesale
 * replacement, and the tombstones keep their guarded writes. `mode` is explicit
 * because the two paths are different rules: `merge` is §9.2 (first pairing and
 * ordinary re-pair), `replace` is §9.4 (re-adoption after a restore).
 *
 * `replaced` is how many of THIS device's values the snapshot's newer rows
 * overwrote and archived (§13.2). It is reported rather than inferred, so the
 * pull can name a replaced edit the same way §6's `SyncOutcome.replaced` does
 * instead of letting it look like a record that vanished.
 */
export async function snapshotApplyStatements(
  reader: AliasReader,
  ops: readonly SnapshotOp[],
  tombstones: readonly SnapshotTombstoneOp[] = [],
  now: Date = new Date(),
  senderDeviceId?: string,
  mode: SnapshotApplyMode = "merge",
  vaultMeta?: VaultMetaWire | null,
): Promise<{ statements: BatchStatement[]; replaced: number }> {
  // F-2: the batch-level carriage matters only when the snapshot carries no
  // vault rows of its own; the local generation is read only in that case.
  const hasVaultRows = ops.some((op) => op.table === "vault_items");
  let carriage: { meta: VaultMetaWire; local: VaultMetadata } | null = null;
  if (vaultMeta && !hasVaultRows) {
    const local = await readVaultMetadata(reader);
    if (!(await vaultCarriageIsStale(reader, vaultMeta, local))) {
      carriage = { meta: vaultMeta, local };
    }
  }
  // FixWave Session 2: an unstamped backfill child that repeats this device's
  // existing child sum is the same money; skip it in either mode.
  const filteredOps: SnapshotOp[] = [];
  for (const op of ops) {
    assertSyncTable(op.table);
    if (await isDuplicateBackfillChild(reader, op)) continue;
    filteredOps.push(op);
  }
  // §4.2: the device's clock must cover every stamp the snapshot carried,
  // tombstones included, so its next local write orders after them.
  const highest = Math.max(
    0,
    ...ops.map((op) => op.stamp.counter),
    ...tombstones.map((tombstone) => tombstone.stamp.counter),
  );
  if (mode === "replace") {
    return {
      statements: [
        ...snapshotStatements(
          filteredOps,
          tombstones,
          now,
          senderDeviceId,
          carriage,
        ),
        ...lamportStatements(highest, now),
      ],
      // §9.4's wholesale replacement IS the rule, not a conflict: it archives
      // no copy, so there is nothing "replaced" to report.
      replaced: 0,
    };
  }
  const vault: SnapshotOp[] = [];
  const rows: SnapshotOp[] = [];
  for (const op of filteredOps) {
    (op.table === "vault_items" ? vault : rows).push(op);
  }
  const order = new Map(
    (Object.keys(SYNC_TABLES) as SyncTable[]).map((table, index) => [
      table,
      index,
    ]),
  );
  const sorted = [...rows].sort(
    (left, right) =>
      (order.get(left.table) ?? 0) - (order.get(right.table) ?? 0),
  );
  const statements: BatchStatement[] = [];
  let replaced = 0;
  for (const op of sorted) {
    const merged = await mergeSnapshotRow(reader, op, now, senderDeviceId);
    statements.push(...merged.statements);
    replaced += merged.replaced;
  }
  statements.push(
    ...snapshotStatements(vault, tombstones, now, senderDeviceId, carriage),
    ...lamportStatements(highest, now),
  );
  return { statements, replaced };
}

/**
 * §4's comparison as SQL: does `stamp` outrank the stamp recorded for
 * `table`/`uid`?
 *
 * `compareStamps`'s order exactly — counter, then device id, then op id — read
 * here by subselect inside the transaction, so it sees the row the same
 * statement list has just written rather than a snapshot taken before it. A
 * row with no stamp row is pre-history (counter 0), so any tombstone outranks
 * it: that is the first-adoption case, and the one a row that predates v9
 * stamps falls into.
 */
function tombstoneOutranksRow(
  table: string,
  uid: string,
  stamp: SnapshotStamp,
): { sql: string; params: unknown[] } {
  return {
    sql: `(
      SELECT CASE
               WHEN s.counter IS NULL THEN 1
               WHEN s.counter < ? THEN 1
               WHEN s.counter = ? AND s.device_id < ? THEN 1
               WHEN s.counter = ? AND s.device_id = ? AND s.op_id < ? THEN 1
               ELSE 0
             END
        FROM (SELECT 1) AS one
        LEFT JOIN sync_row_stamps s
          ON s.entity_table = ? AND s.entity_uid = ?
    ) = 1`,
    params: [
      stamp.counter,
      stamp.counter,
      stamp.deviceId,
      stamp.counter,
      stamp.deviceId,
      stamp.opId,
      table,
      uid,
    ],
  };
}
