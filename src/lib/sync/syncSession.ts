/**
 * One sync session — the phone's half driving `/pair/sync`
 * (`docs/ANDROID_SYNC_PROTOCOL.md` §6, §7).
 *
 * A session is a value with an order, not a promise in a comment:
 *
 * 1. this device's outbox rows past the desktop's acknowledgement are pushed,
 *    filtered to the tables Stages 1–2 move (§12.1, §12.2) — an operation for
 *    a table a later stage moves can exist here (a Trash restore records for
 *    any synced table) and it stays home, because the engine on the other side
 *    would only refuse it;
 * 2. the desktop's operations are pulled from this device's `cursor_in`, one
 *    wire batch at a time, and applied with `applyOps` in ONE batch per wire
 *    batch — foreign keys resolve inside the apply, so the sender's seq order
 *    is the order to apply in, never a re-sort;
 * 3. the highest applied seq is reported, so the desktop can record it (§6.5);
 * 4. the push's verdict is polled, and only a sealed `applied` records the
 *    desktop's acknowledgement of what was pushed.
 *
 * Nothing here is remembered between sessions: `cursor_in` moved inside each
 * apply batch (§6.4) and `cursor_out` moves with the acknowledgement, so an
 * interrupted session resumes from the cursors and never from memory.
 */
import type {
  BatchStatement,
  DataDriver,
  PairingDriver,
  SnapshotPullInput,
  SyncStatusResult,
} from "../../data/driver.ts";
import { refusalDetailText } from "../errors.ts";
import { MAX_PAIRING_SNAPSHOT_BYTES } from "./bootstrap.ts";
import { applyOps, type PeerOp, UNLOCKED_TABLES } from "./engine.ts";
import { isSyncTable, MAX_BATCH_OPS } from "./protocol.ts";
import {
  ackStatements,
  collectTombstonesStatements,
  type OutboxRow,
  readOutbox,
  readPeers,
  readVaultMetaWire,
  resolveWireParentUids,
  type VaultMetaWire,
  vaultCarriageStatements,
} from "./store.ts";

/** The driver surface one session uses — one method per Rust command. */
export interface SyncTransport {
  syncPush(
    input: SnapshotPullInput,
    batch: number,
    total: number,
    ops: readonly PeerOp[],
  ): Promise<void>;
  syncCommit(input: SnapshotPullInput): Promise<void>;
  syncPull(
    input: SnapshotPullInput,
    batch: number,
    afterSeq: number,
  ): Promise<{
    pairingId: string;
    batch: number;
    total: number;
    ops: unknown[];
    /** F-2: the desktop's vault pair at batch level, when it has one. */
    vaultMeta?: unknown;
  }>;
  syncApplied(input: SnapshotPullInput, throughSeq: number): Promise<void>;
  syncStatus(input: SnapshotPullInput): Promise<SyncStatusResult>;
  batch(statements: BatchStatement[]): Promise<void>;
}

/** How long the phone asks for the push verdict before it stops (§9.4's cadence). */
const STATUS_ATTEMPTS = 30;
const STATUS_WAIT_MS = 1_000;

export interface SyncRefusal {
  code: string;
  message: string;
}

/** What one session did — a value, so the order can be tested. */
export interface SyncOutcome {
  /** True only once the desktop's sealed verdict said `applied`. */
  confirmed: boolean;
  /** Operations this device sent (0 when it had nothing past the cursor). */
  pushed: number;
  /** Operations the desktop sent, across every batch. */
  pulled: number;
  /**
   * This device's own values the desktop's newer versions replaced, archived
   * here as §13.2 copies. The phone has no Trash screen, so the card has to
   * say it: otherwise a replaced edit looks like a record that vanished.
   */
  replaced: number;
  /** The highest seq this device applied of the desktop's. */
  appliedThrough: number;
  /** The desktop's acknowledged position, once a verdict settled it. */
  ackThrough: number;
  /** `applied`, `failed`, `pending` (the poll gave up), or `refused`. */
  state: "applied" | "failed" | "pending" | "refused";
  refusal: SyncRefusal | null;
}

const refuse = (code: string, message: string, pushed = 0): SyncOutcome => ({
  confirmed: false,
  pushed,
  pulled: 0,
  replaced: 0,
  appliedThrough: 0,
  ackThrough: 0,
  state: "refused",
  refusal: { code, message },
});

/** The desktop's words carry the code (`upload-busy: …`); split it back off. */
function splitRefusal(message: string): SyncRefusal {
  const match = /^([a-z][a-z0-9-]*):\s+(.*)$/s.exec(message);
  return match
    ? { code: match[1] ?? "refused", message: match[2] ?? message }
    : { code: "refused", message };
}

/**
 * One outbox row as the wire's operation document (§6.2). The stored JSON is
 * passed through untouched: the receiver's engine parses it, and a payload it
 * cannot parse is that engine's refusal to make, not this sender's to repair.
 */
function wireOp(row: OutboxRow): PeerOp {
  return {
    device_id: row.device_id,
    seq: row.seq,
    op_id: row.op_id,
    entity_table: row.entity_table,
    entity_uid: row.entity_uid,
    op: row.op as PeerOp["op"],
    base_counter: row.base_counter,
    counter: row.counter,
    field_stamps: row.field_stamps,
    payload: row.payload,
  };
}

/**
 * D-6's send-time resolution: an op's payload parent uids are rewritten through
 * this device's own `sync_uid_aliases` before it leaves.
 *
 * Payloads are never rewritten once recorded, so an op queued before a fold
 * still names the uid the sender had. The receiver cannot resolve that uid, and
 * a NULL parent in a NOT NULL foreign key would wedge the batch for ever; the
 * sender does know — it folded the row — so it sends the winner's uid instead.
 *
 * A payload this device cannot parse is passed through untouched: that is the
 * receiver's §7.7 refusal to make, not this sender's to repair.
 */
async function resolvedWireOp(
  driver: DataDriver,
  row: OutboxRow,
): Promise<PeerOp> {
  const op = wireOp(row);
  if (!isSyncTable(op.entity_table)) return op;
  let parsed: unknown;
  try {
    parsed = JSON.parse(op.payload);
  } catch {
    return op;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return op;
  }
  const fields = await resolveWireParentUids(
    driver,
    op.entity_table,
    parsed as Record<string, unknown>,
  );
  return fields === parsed ? op : { ...op, payload: JSON.stringify(fields) };
}

/**
 * Split the operations into frames of at most `MAX_BATCH_OPS` and at most
 * `MAX_PAIRING_SNAPSHOT_BYTES`, in order — the same bound every other wire
 * batch obeys (§8.3). A single operation too large for a frame is sent alone:
 * the receiver's frame cap is the one that decides whether it is admissible.
 */
export function batchSyncOps(ops: readonly PeerOp[]): PeerOp[][] {
  const batches: PeerOp[][] = [];
  let current: PeerOp[] = [];
  let bytes = 0;
  for (const op of ops) {
    const size = new TextEncoder().encode(JSON.stringify(op)).length;
    if (
      current.length > 0 &&
      (current.length >= MAX_BATCH_OPS ||
        bytes + size > MAX_PAIRING_SNAPSHOT_BYTES)
    ) {
      batches.push(current);
      current = [];
      bytes = 0;
    }
    current.push(op);
    bytes += size;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/**
 * Narrow wire documents to operations before the engine sees them, so a
 * malformed batch is refused by name rather than half-applied. The engine
 * validates the semantics (§7.7); this is the shape.
 */
export function readSyncOps(
  raw: unknown[],
): { ok: true; ops: PeerOp[] } | { ok: false; reason: string } {
  const bad = (reason: string) => ({ ok: false as const, reason });
  if (!Array.isArray(raw))
    return bad("a sync batch carries its operations as a list.");
  if (raw.length > MAX_BATCH_OPS) {
    return bad(`a batch carries at most ${MAX_BATCH_OPS} operations (§8.3).`);
  }
  const ops: PeerOp[] = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      return bad("an operation is not a document.");
    }
    const doc = entry as Record<string, unknown>;
    const text = [
      "device_id",
      "op_id",
      "entity_table",
      "entity_uid",
      "field_stamps",
      "payload",
      "op",
    ];
    if (text.some((key) => typeof doc[key] !== "string")) {
      return bad("an operation does not carry the fields §6.2 names.");
    }
    const numbers = ["seq", "base_counter", "counter"];
    if (
      numbers.some(
        (key) =>
          typeof doc[key] !== "number" || !Number.isSafeInteger(doc[key]),
      )
    ) {
      return bad("an operation does not carry its sequence and stamps.");
    }
    ops.push(doc as unknown as PeerOp);
  }
  return { ok: true, ops };
}

/** Narrow one pulled batch's documents to operations before the engine sees them. */
export function readSyncBatch(
  raw: {
    pairingId: string;
    batch: number;
    total: number;
    ops: unknown[];
    vaultMeta?: unknown;
  },
  expected: { pairingId: string; batch: number },
):
  | { ok: true; ops: PeerOp[]; total: number; vaultMeta: VaultMetaWire | null }
  | { ok: false; refusal: SyncRefusal } {
  const bad = (message: string, code = "malformed") => ({
    ok: false as const,
    refusal: { code, message },
  });
  if (raw.pairingId !== expected.pairingId) {
    return bad(
      "that batch belongs to a different pairing.",
      "pairing-mismatch",
    );
  }
  if (raw.batch !== expected.batch) {
    return bad(
      "the desktop answered with a different batch than the one asked for.",
    );
  }
  if (
    typeof raw.total !== "number" ||
    !Number.isSafeInteger(raw.total) ||
    raw.total < 1 ||
    expected.batch >= raw.total
  ) {
    return bad("the desktop's batch names no usable batch count.");
  }
  const read = readSyncOps(raw.ops);
  if (!read.ok) return bad(read.reason);
  // F-2: the batch-level vault carriage rides the same reply; absent is
  // fine (an older desktop, or none set up), malformed is not.
  const carriage = readVaultMetaWire(raw.vaultMeta);
  if (!carriage.ok)
    return bad("the desktop's vault carriage is not usable (F-2).");
  return {
    ok: true,
    ops: read.ops,
    total: raw.total,
    vaultMeta: carriage.meta,
  };
}

/**
 * Run one session (§6). The phone drives every step; the desktop only answers.
 *
 * Refusals come back as a value with the desktop's own words — a sync that
 * could not finish says so rather than reporting success, and nothing is
 * marked delivered on the strength of having sent it.
 */
export async function runSync(
  driver: DataDriver,
  transport: SyncTransport,
  input: SnapshotPullInput,
  options: {
    sleep?: (ms: number) => Promise<void>;
    /** Aborts between steps; no local write or network call starts after it. */
    signal?: AbortSignal;
  } = {},
): Promise<SyncOutcome> {
  const aborted = () => options.signal?.aborted === true;
  const cancelled = (): SyncOutcome =>
    refuse(
      "cancelled",
      "this sync was cancelled because the pairing was forgotten.",
    );
  if (aborted()) return cancelled();
  const peer = (await readPeers(driver)).find(
    (row) => row.device_id === input.desktopDeviceId,
  );
  if (peer === undefined || peer.revoked_at !== null) {
    return refuse(
      "unpaired",
      "this device has not pinned that desktop, or the pairing was revoked (§11.2).",
    );
  }
  const pairingId = peer.pairing_id ?? "";
  /**
   * The pairing epoch this session started under, re-read before every
   * local write. Forget deletes the pin (and the replay floor) in one
   * batch; a session that only checked the abort signal could still land
   * its apply/ack batch after that delete if the forget came from a
   * surface that does not hold this session's controller. The card also
   * serializes Forget behind the in-flight session, so the check and the
   * write cannot straddle the delete there; this re-read is the guard
   * for every other path. A re-pair under a new pairing id is a new
   * epoch: this session's batches belong to the old one and must not land.
   */
  const pairingGone = async (): Promise<boolean> => {
    if (aborted()) return true;
    const current = (await readPeers(driver)).find(
      (row) => row.device_id === input.desktopDeviceId,
    );
    return (
      current === undefined ||
      current.revoked_at !== null ||
      (current.pairing_id ?? "") !== pairingId
    );
  };

  // 1. Push. Only the tables Stages 1–2 move travel (§12.1, §12.2, decision
  // 3): an op for a later stage can exist here (a Trash restore records for
  // any synced table) and stays in the outbox for later, because the engine on
  // the other side would only refuse it.
  const movable = new Set<string>(UNLOCKED_TABLES);
  const pending = (await readOutbox(driver)).filter(
    (row) => row.seq > peer.cursor_out && movable.has(row.entity_table),
  );
  const pushing: PeerOp[] = [];
  for (const row of pending) pushing.push(await resolvedWireOp(driver, row));
  if (pushing.length > 0) {
    if (aborted()) return cancelled();
    const batches = batchSyncOps(pushing);
    for (let batch = 0; batch < batches.length; batch += 1) {
      if (aborted()) return cancelled();
      try {
        await transport.syncPush(
          input,
          batch,
          batches.length,
          batches[batch] ?? [],
        );
      } catch (error) {
        return {
          ...refuse("push-refused", refusalDetailText(error), pushing.length),
          refusal: splitRefusal(refusalDetailText(error)),
        };
      }
    }
    if (aborted()) return cancelled();
    try {
      await transport.syncCommit(input);
    } catch (error) {
      return {
        ...refuse("push-refused", refusalDetailText(error), pushing.length),
        refusal: splitRefusal(refusalDetailText(error)),
      };
    }
  }

  // 2. Pull, from the cursor this device's last apply left (§6.4).
  const afterSeq = peer.cursor_in;
  let appliedThrough = afterSeq;
  let pulled = 0;
  let replaced = 0;
  let batch = 0;
  // F-2: every pull batch of one held read carries the same vault pair; the
  // first one seen is the session's, applied once the pull completes.
  let vaultMeta: VaultMetaWire | null = null;
  for (;;) {
    if (aborted()) return cancelled();
    let raw: Awaited<ReturnType<SyncTransport["syncPull"]>>;
    try {
      raw = await transport.syncPull(input, batch, afterSeq);
    } catch (error) {
      return {
        ...refuse("pull-refused", refusalDetailText(error), pushing.length),
        pulled,
        replaced,
        appliedThrough,
        refusal: splitRefusal(refusalDetailText(error)),
      };
    }
    const read = readSyncBatch(raw, { pairingId, batch });
    if (!read.ok) {
      return {
        ...refuse(read.refusal.code, read.refusal.message, pushing.length),
        pulled,
        replaced,
        appliedThrough,
        refusal: read.refusal,
      };
    }
    pulled += read.ops.length;
    if (vaultMeta === null) vaultMeta = read.vaultMeta;
    if (read.ops.length > 0) {
      let statements: BatchStatement[];
      // What this batch would replace, read only once it has committed: a
      // rolled-back apply archived nothing, so it must report nothing.
      const committing = { count: 0 };
      try {
        // The engine reads this device's rows and stamps through the driver,
        // so it needs the store — not just the transport's batch.
        statements = await applyOps(driver, {
          peerId: input.desktopDeviceId,
          origin: "desktop",
          ops: read.ops,
          replaced: committing,
        });
      } catch (error) {
        return {
          ...refuse("apply-refused", refusalDetailText(error), pushing.length),
          pulled,
          appliedThrough,
          refusal: splitRefusal(refusalDetailText(error)),
        };
      }
      // Check again after the (possibly awaited) apply plan and before the
      // write: a Forget during this batch must leave the database untouched.
      if (await pairingGone()) return cancelled();
      try {
        await transport.batch(statements);
      } catch (error) {
        return {
          ...refuse("apply-refused", refusalDetailText(error), pushing.length),
          pulled,
          appliedThrough,
          refusal: splitRefusal(refusalDetailText(error)),
        };
      }
      replaced += committing.count;
      for (const op of read.ops) {
        if (op.seq > appliedThrough) appliedThrough = op.seq;
      }
    }
    batch += 1;
    if (batch >= read.total) break;
  }

  // F-2: the vault carriage lands after the pull, in its own batch — the
  // generation rule's wipe and the metadata write are one transaction, and a
  // failure here is an apply failure like any other, never a silent skip.
  if (vaultMeta !== null) {
    if (await pairingGone()) return cancelled();
    try {
      await transport.batch(await vaultCarriageStatements(driver, vaultMeta));
    } catch (error) {
      return {
        ...refuse("apply-refused", refusalDetailText(error), pushing.length),
        pulled,
        replaced,
        appliedThrough,
        refusal: splitRefusal(refusalDetailText(error)),
      };
    }
  }

  // 3. Report the position. The desktop turns it into an acknowledgement on
  // its own tick; sending the unchanged cursor is a no-op there (§6.5).
  if (await pairingGone()) return cancelled();
  try {
    await transport.syncApplied(input, appliedThrough);
  } catch (error) {
    return {
      ...refuse("applied-refused", refusalDetailText(error), pushing.length),
      pulled,
      appliedThrough,
      refusal: splitRefusal(refusalDetailText(error)),
    };
  }

  // 4. The verdict. Nothing pushed is nothing to wait for: the pull stands on
  // its own, and the cursor is already where it should be.
  if (pushing.length === 0) {
    return {
      confirmed: true,
      pushed: 0,
      pulled,
      replaced,
      appliedThrough,
      ackThrough: peer.cursor_out,
      state: "applied",
      refusal: null,
    };
  }

  // Only the sealed `applied` moves `cursor_out`.
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 0; attempt < STATUS_ATTEMPTS; attempt += 1) {
    // A sealed verdict's floor persist would re-create the floor row a
    // Forget just deleted, so the poll stops with the pairing too.
    if (await pairingGone()) return cancelled();
    let status: SyncStatusResult;
    try {
      status = await transport.syncStatus(input);
    } catch (error) {
      return {
        ...refuse("status-refused", refusalDetailText(error), pushing.length),
        pulled,
        replaced,
        appliedThrough,
        refusal: splitRefusal(refusalDetailText(error)),
      };
    }
    if (status.state === "applied") {
      // The verdict is sealed, but the acknowledgement is a local write like
      // any other. If it fails, the caller must still get the structured result
      // (what was pushed, pulled and applied) instead of a raw exception —
      // otherwise the one step that makes the rows prunable reports itself as a
      // crash and loses everything the session had already learned.
      if (await pairingGone()) return cancelled();
      try {
        await transport.batch([
          ...ackStatements(input.desktopDeviceId, status.throughSeq),
          // §5.4: once everything is acked the tombstones every live peer has
          // acknowledged are collected (FixWave Session 1: this had no caller).
          ...collectTombstonesStatements(),
        ]);
      } catch (error) {
        return {
          ...refuse("ack-refused", refusalDetailText(error), pushing.length),
          pulled,
          appliedThrough,
          ackThrough: peer.cursor_out,
          refusal: splitRefusal(refusalDetailText(error)),
        };
      }
      return {
        confirmed: true,
        pushed: pushing.length,
        pulled,
        replaced,
        appliedThrough,
        ackThrough: status.throughSeq,
        state: "applied",
        refusal: null,
      };
    }
    if (status.state === "failed") {
      return {
        confirmed: false,
        pushed: pushing.length,
        pulled,
        replaced,
        appliedThrough,
        ackThrough: peer.cursor_out,
        state: "failed",
        refusal: {
          code: "sync-failed",
          message: status.message ?? "the desktop could not apply the push.",
        },
      };
    }
    await sleep(STATUS_WAIT_MS);
  }
  // Silence is not success: this device keeps everything it pushed, marks
  // nothing delivered, and says so — the next session re-sends the same ops.
  return {
    confirmed: false,
    pushed: pushing.length,
    pulled,
    replaced,
    appliedThrough,
    ackThrough: peer.cursor_out,
    state: "pending",
    refusal: {
      code: "sync-unconfirmed",
      message:
        "the desktop did not confirm the sync in time — your changes stay on this device, and running a sync again is safe.",
    },
  };
}

/** Bind the session to the one production driver (`data/app.ts`). */
export function createSyncRepo(driver: DataDriver & PairingDriver) {
  const transport: SyncTransport = {
    syncPush: (input, batch, total, ops) =>
      driver.pairingSyncPush(input, batch, total, [...ops]),
    syncCommit: (input) => driver.pairingSyncCommit(input),
    syncPull: (input, batch, afterSeq) =>
      driver.pairingSyncPull(input, batch, afterSeq),
    syncApplied: (input, throughSeq) =>
      driver.pairingSyncApplied(input, throughSeq),
    syncStatus: (input) => driver.pairingSyncStatus(input),
    batch: (statements) => driver.batch(statements),
  };
  return {
    run: (input: SnapshotPullInput, options?: { signal?: AbortSignal }) =>
      runSync(driver, transport, input, options),
  };
}
