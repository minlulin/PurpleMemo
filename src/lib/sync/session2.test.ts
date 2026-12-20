/**
 * FixWave Session 2 — silent loss: v27 backfill dedup, Lamport carry on the
 * snapshot/upload borders, and the outbox retirement race.
 *
 * Every test runs against the real baseline schema, so the triggers that derive
 * `paid_cents` / `repaid_cents` and the real `sync_state` clock take part.
 */
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type {
  BatchStatement,
  DataDriver,
  PairingListenerInfo,
  PairingLocalInfo,
  UploadOutcomeInput,
  UploadTakeResult,
} from "../../data/driver.ts";
import { backfillPaymentUid } from "../backup.ts";
import { createNotesRepo } from "../notes.ts";
import type { SyncedRow } from "./bootstrap.ts";
import { pushUpload, type UploadTransport } from "./mobilePairing.ts";
import { applyStagedUpload, type PairingTransport } from "./pairingPanel.ts";
import type { SyncTable } from "./protocol.ts";
import {
  isDuplicateBackfillChild,
  readOutbox,
  readOutboxWatermark,
  readState,
  retireAdoptedOutboxStatements,
  type SnapshotOp,
  type SnapshotStamp,
  type SnapshotTombstoneOp,
  snapshotApplyStatements,
} from "./store.ts";
import { openBaselineStore } from "./testSchema.ts";

const PHONE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const DESKTOP = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const NOTE_UID = "11111111-1111-4111-8111-111111111111";
const TASK_UID = "22222222-2222-4222-8222-222222222222";

function stamp(
  counter: number,
  deviceId: string = DESKTOP,
  opId: string = `op-${counter}`,
): SnapshotStamp {
  return { counter, deviceId, opId };
}

function panelTransport(
  driver: DataDriver,
  staged: UploadTakeResult | null,
): { transport: PairingTransport; outcomes: UploadOutcomeInput[] } {
  const outcomes: UploadOutcomeInput[] = [];
  const transport = {
    pairingLocal: async () => ({}) as PairingLocalInfo,
    pairingOpen: async () => ({}) as PairingListenerInfo,
    pairingClose: async () => ({}) as PairingListenerInfo,
    pairingStatus: async () => ({}) as PairingListenerInfo,
    batch: (statements: BatchStatement[]) => driver.batch(statements),
    peers: async () => [],
    pendingFor: async () => 0,
    discardPendingFor: async () => 0,
    pairingUploadTake: async () => staged,
    pairingUploadOutcome: async (input: UploadOutcomeInput) => {
      outcomes.push(input);
    },
    existingUids: async (table: SyncTable, uids: readonly string[]) => {
      if (uids.length === 0) return [];
      const marks = uids.map(() => "?").join(", ");
      const rows = await driver.query<{ uid: string }>(
        `SELECT uid FROM "${table}" WHERE uid IN (${marks})`,
        [...uids],
      );
      return rows.map((row) => row.uid);
    },
    backfillDuplicate: (op: SnapshotOp) => isDuplicateBackfillChild(driver, op),
  } as unknown as PairingTransport;
  return { transport, outcomes };
}

// ---------------------------------------------------------------------------
// 1. v27 backfill: deterministic synthetic uid + dedup guard
// ---------------------------------------------------------------------------

function seedJobWithSyntheticChild(
  db: DatabaseSync,
  jobUid: string,
  childUid: string,
): void {
  db.exec("DELETE FROM job_payments; DELETE FROM jobs;");
  db.prepare(
    `INSERT INTO jobs (id, uid, title, total_cents, paid_cents, job_date, status, created_at)
     VALUES (1, ?, 'Fix roof', 100000, 0, '2026-12-01', 'open', '2026-12-01')`,
  ).run(jobUid);
  db.prepare(
    `INSERT INTO job_payments (uid, job_id, amount_cents, paid_date, created_at)
     VALUES (?, 1, 40000, '2026-12-01', '2026-12-01')`,
  ).run(childUid);
}

test("an already-migrated device does not double-count the synthetic payment on upload", async () => {
  const store = openBaselineStore();
  const jobUid = "a0000000-0000-4000-8000-00000000000f";
  seedJobWithSyntheticChild(
    store.db,
    jobUid,
    "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  );
  // The phone's old archive synthesized the deterministic child uid.
  const incoming: UploadTakeResult = {
    pairingId: "pair-1",
    ops: [
      {
        table: "job_payments",
        uid: backfillPaymentUid(jobUid),
        stamp: { counter: 0, deviceId: PHONE, opId: "unstamped" },
        fields: {
          job_uid: jobUid,
          amount_cents: 40_000,
          paid_date: "2026-12-01",
          created_at: "2026-12-01",
        },
      },
    ],
  };
  const { transport } = panelTransport(store.driver, incoming);
  const applied = await applyStagedUpload(transport, PHONE);
  assert.equal(
    applied?.inserted,
    0,
    "the duplicate backfill child is not inserted",
  );
  assert.equal(applied?.alreadyKnown, 1);
  assert.equal(
    store.db.prepare("SELECT count(*) AS n FROM job_payments").get()?.n,
    1,
    "only the desktop's original synthetic child remains",
  );
  assert.equal(
    store.db.prepare("SELECT paid_cents FROM jobs WHERE id = 1").get()
      ?.paid_cents,
    40_000,
    "the parent total is not doubled",
  );

  // A real, stamped payment with the same amount is a second payment and lands.
  const real: UploadTakeResult = {
    pairingId: "pair-1",
    ops: [
      {
        table: "job_payments",
        uid: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        stamp: stamp(4, PHONE, "op-real"),
        fields: {
          job_uid: jobUid,
          amount_cents: 40_000,
          paid_date: "2026-12-02",
          created_at: "2026-12-02",
        },
      },
    ],
  };
  const second = await applyStagedUpload(
    panelTransport(store.driver, real).transport,
    PHONE,
  );
  assert.equal(second?.inserted, 1);
  assert.equal(
    store.db.prepare("SELECT count(*) AS n FROM job_payments").get()?.n,
    2,
  );
  assert.equal(
    store.db.prepare("SELECT paid_cents FROM jobs WHERE id = 1").get()
      ?.paid_cents,
    80_000,
  );
});

test("a snapshot carrying the duplicate synthetic child leaves the existing sum alone", async () => {
  const store = openBaselineStore();
  const jobUid = "a0000000-0000-4000-8000-00000000000f";
  seedJobWithSyntheticChild(store.db, jobUid, backfillPaymentUid(jobUid));
  const duplicate: SnapshotOp = {
    table: "job_payments",
    uid: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
    stamp: { counter: 0, deviceId: DESKTOP, opId: "unstamped" },
    fields: {
      job_uid: jobUid,
      amount_cents: 40_000,
      paid_date: "2026-12-01",
      created_at: "2026-12-01",
    },
  };
  const skipped = await snapshotApplyStatements(
    store.driver,
    [duplicate],
    [],
    new Date("2026-12-20T10:00:00Z"),
    DESKTOP,
  );
  assert.equal(
    skipped.statements.length,
    0,
    "the duplicate child writes nothing",
  );
  await store.driver.batch(skipped.statements);
  assert.equal(
    store.db.prepare("SELECT count(*) AS n FROM job_payments").get()?.n,
    1,
  );
  assert.equal(
    store.db.prepare("SELECT paid_cents FROM jobs WHERE id = 1").get()
      ?.paid_cents,
    40_000,
  );

  // A stamped payment with its own stamp still applies.
  const real: SnapshotOp = {
    ...duplicate,
    uid: "ffffffff-ffff-4fff-8fff-ffffffffffff",
    stamp: stamp(5, DESKTOP, "op-real"),
    fields: { ...duplicate.fields, amount_cents: 10_000 },
  };
  const applied = await snapshotApplyStatements(
    store.driver,
    [real],
    [],
    new Date("2026-12-20T10:00:00Z"),
    DESKTOP,
  );
  await store.driver.batch(applied.statements);
  assert.equal(
    store.db.prepare("SELECT count(*) AS n FROM job_payments").get()?.n,
    2,
  );
  assert.equal(
    store.db.prepare("SELECT paid_cents FROM jobs WHERE id = 1").get()
      ?.paid_cents,
    50_000,
  );
});

// ---------------------------------------------------------------------------
// 2. Lamport clock carry on snapshot-apply and upload-apply
// ---------------------------------------------------------------------------

test("snapshot apply moves the Lamport clock to the highest stamp, tombstone included", async () => {
  const store = openBaselineStore();
  store.db.exec(
    "UPDATE sync_state SET lamport = 0, last_seq = 0 WHERE id = 1; DELETE FROM notes;",
  );
  const [seededTask] = store.db
    .prepare("SELECT uid FROM tasks WHERE uid IS NOT NULL LIMIT 1")
    .all() as { uid: string }[];
  const taskUid = seededTask?.uid ?? TASK_UID;
  const op: SnapshotOp = {
    table: "notes",
    uid: NOTE_UID,
    stamp: stamp(7),
    fields: {
      title: "From desktop",
      content: "",
      tags: "",
      created_at: "2026-12-01",
      updated_at: "2026-12-01",
      collection_uid: null,
    },
  };
  const tombstone: SnapshotTombstoneOp = {
    table: "tasks",
    uid: taskUid,
    stamp: stamp(11),
  };
  const applied = await snapshotApplyStatements(
    store.driver,
    [op],
    [tombstone],
    new Date("2026-12-20T10:00:00Z"),
    DESKTOP,
  );
  await store.driver.batch(applied.statements);
  assert.equal((await readState(store.driver)).lamport, 11);

  await createNotesRepo(store.driver).createNote({
    title: "Local after snapshot",
    content: "",
  });
  const created = (await readOutbox(store.driver))
    .filter((row) => row.entity_table === "notes")
    .at(-1);
  assert.equal(
    created?.counter,
    12,
    "the next local write orders after the highest stamp received",
  );
});

test("upload apply moves the desktop's Lamport clock over the phone's stamps", async () => {
  const store = openBaselineStore();
  store.db.exec(
    "UPDATE sync_state SET lamport = 0 WHERE id = 1; DELETE FROM notes;",
  );
  const staged: UploadTakeResult = {
    pairingId: "pair-1",
    ops: [
      {
        table: "notes",
        uid: NOTE_UID,
        stamp: stamp(8, PHONE, "op-phone"),
        fields: {
          title: "Phone note",
          content: "",
          tags: "",
          created_at: "2026-12-01",
          updated_at: "2026-12-01",
          collection_uid: null,
        },
      },
    ],
  };
  const applied = await applyStagedUpload(
    panelTransport(store.driver, staged).transport,
    PHONE,
  );
  assert.equal(applied?.inserted, 1);
  assert.equal((await readState(store.driver)).lamport, 8);
  const [stamped] = await store.driver.query<{ counter: number }>(
    "SELECT counter FROM sync_row_stamps WHERE entity_table = 'notes' AND entity_uid = ?",
    [NOTE_UID],
  );
  assert.equal(stamped?.counter, 8);
});

// ---------------------------------------------------------------------------
// 3. Outbox retirement race: watermark captured before readLocalRows
// ---------------------------------------------------------------------------

test("retiring adopted ops keeps an op written after the watermark", async () => {
  const store = openBaselineStore();
  store.db.exec(
    "DELETE FROM sync_outbox; DELETE FROM sync_outbox_delivery; DELETE FROM notes;",
  );
  const notes = createNotesRepo(store.driver);
  const adopted = await notes.createNote({ title: "Adopted", content: "" });
  await notes.createNote({ title: "Other", content: "" });
  const [adoptedRow] = await store.driver.query<{ uid: string }>(
    "SELECT uid FROM notes WHERE id = ?",
    [adopted],
  );
  assert.ok(adoptedRow?.uid);
  const watermark = await readOutboxWatermark(store.driver);
  assert.equal(watermark, 2, "two creates existed when the upload began");

  // A write that lands while the upload is in flight gets seq 3.
  await notes.updateNote(adopted, { title: "Edited during upload" });
  await store.driver.batch(
    retireAdoptedOutboxStatements(
      [{ table: "notes", uid: adoptedRow.uid }],
      watermark,
    ),
  );
  const left = await readOutbox(store.driver);
  assert.deepEqual(
    left.map((row) => row.seq),
    [2, 3],
    "only the adopted record's pre-watermark op is retired",
  );
  assert.equal(left[0]?.op, "create", "the other record's create stays queued");
  assert.equal(
    left[1]?.entity_uid,
    adoptedRow.uid,
    "the post-watermark edit for the adopted record stays queued",
  );
  assert.equal(left[1]?.op, "update");
});

test("pushUpload captures the watermark before reading local rows and passes it to retire", async () => {
  const calls: string[] = [];
  const local: SyncedRow[] = [
    {
      table: "notes",
      uid: NOTE_UID,
      stamp: stamp(1, PHONE, "op-local"),
      fields: {
        title: "Phone note",
        content: "",
        tags: "",
        created_at: "2026-12-01",
        updated_at: "2026-12-01",
        collection_uid: null,
      },
    },
  ];
  const transport: UploadTransport = {
    outboxWatermark: async () => {
      calls.push("watermark");
      return 42;
    },
    localRows: async () => {
      calls.push("localRows");
      return local;
    },
    uploadBatch: async (_input, batch, total) => {
      calls.push(`batch:${batch}/${total}`);
    },
    uploadCommit: async () => {
      calls.push("commit");
    },
    uploadStatus: async () => {
      calls.push("status");
      return { state: "uploaded", inserted: 1, alreadyKnown: 0, message: null };
    },
    retireAdopted: async (rows, watermark) => {
      calls.push(`retire:${rows.length}@${watermark}`);
    },
  };
  const outcome = await pushUpload(
    transport,
    { endpoint: "192.168.1.20:47820", desktopDeviceId: DESKTOP },
    [],
    { sleep: async () => undefined },
  );
  assert.equal(outcome.uploaded, true);
  assert.deepEqual(calls, [
    "watermark",
    "localRows",
    "batch:0/1",
    "commit",
    "status",
    "retire:1@42",
  ]);
});
