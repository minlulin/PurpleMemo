// Sync protocol v2 — docs/ANDROID_SYNC_PROTOCOL.md (Phase C Session 1;
// v2 expands the mobile update matrix for the standalone phone editors).
//
// The protocol's *pure* rules: the 32-table allowlist and the write authority
// each table grants, the clock-free version order that decides conflicts, the
// handshake, tombstone collection and the first-pair adoption plan.
//
// Nothing here reads a database, opens a socket or holds state. This module is
// what the failure-injection harness (./harness.ts) checks the spec against,
// and what Stage 1's engine must agree with — if the engine answers
// differently, the engine is wrong or the spec changed, and a spec change is a
// version bump (§14.6), not a quiet code choice.
//
// Clause numbers in comments point at the spec's headings. A test in
// ./harness.test.ts fails when a cited clause stops existing, so this file
// cannot drift away from the document it implements.

/** The only protocol version this build speaks (§8.2). */
export const SYNC_RULES_VERSION = 2;

/**
 * Bounds for a single batch (§8.3). Small enough that an interrupted batch is
 * cheap to redo and a phone on a bad network can make progress, large enough
 * that a first-pair snapshot is not thousands of round trips.
 */
export const MAX_BATCH_OPS = 200;
export const MAX_BATCH_BYTES = 256 * 1024;

/**
 * What a table lets the *phone* write (§2.3). "desktop-owned" and
 * "desktop-to-mobile" mean the phone reads but never writes; the desktop's own
 * writes are always allowed.
 */
export type SyncAuthority =
  | "two-way"
  | "append-only"
  | "create-only"
  | "desktop-owned"
  | "desktop-to-mobile";

/** The narrow sync core (docs/ANDROID_DESIGN.md decision 1), §2.1. Thirty-two
 * tables: the original seventeen, `water_logs` (schema v15), `inbox_items`
 * (schema v18), `saved_filters` (schema v19) and `transfers` (schema v20),
 * plus schema v24's four health tables, schema v25's additions and the six
 * money tables (v20-v23), then schema v27's additive payment rows at the end.
 * A drink is a create/delete
 * row like a habit check-in, so it earns the same two-way authority; a capture
 * is the same shape, and either device may archive or convert it (its local
 * `converted_id` never crosses the wire). A saved filter is a small named
 * query either device may keep, rename or drop.
 *
 * Protocol v2, FixWave Session 2 (money and definitions): standalone phone
 * editors now sync their money rows and definitions, so `income_entries`,
 * `expense_entries`, `transfers`, `shops`, `jobs`, `loans`, `wallets`,
 * `income_categories`, `expense_categories`, `habits` and `medications` are
 * two-way. Payments and repayments are append-only child rows (`job_payments`,
 * `loan_repayments`), so concurrent payments add up; the parent counters
 * `jobs.paid_cents`, `jobs.status` and `loans.repaid_cents` are derived from
 * the child sums and never trusted from the wire. The definitions the phone
 * has no editor for — `schedules`, `schedule_drafts`, `entry_rules`,
 * `entry_splits` and `category_targets` — stay desktop-owned. */
export const SYNC_TABLES = {
  collections: "two-way",
  notes: "two-way",
  tasks: "two-way",
  reminders: "two-way",
  wallets: "two-way",
  income_categories: "two-way",
  expense_categories: "two-way",
  income_entries: "two-way",
  expense_entries: "two-way",
  shops: "two-way",
  jobs: "two-way",
  loans: "two-way",
  habits: "two-way",
  habit_logs: "two-way",
  shopping_lists: "two-way",
  shopping_items: "two-way",
  vault_items: "desktop-to-mobile",
  // Schema v15. The order matches `schema::SYNCED_TABLES` (and, for the first
  // seventeen, `schema::UID_TABLES`); `store.test.ts` pins the two together.
  water_logs: "two-way",
  // Schema v18 (protocol v2): a capture is a record either device creates,
  // archives, converts and deletes. `status` and `converted_type` travel;
  // `converted_id` is a local row id and never crosses the wire.
  inbox_items: "two-way",
  // Schema v19 (D1): a saved search is a small named query the person keeps.
  // Both devices may create, rename and delete one.
  saved_filters: "two-way",
  // Schema v20: a transfer is a money record like a ledger row. Protocol v2
  // (FixWave Session 2) makes it two-way like the two ledger tables (§2.3,
  // §12.2).
  transfers: "two-way",
  // Schema v21: a standing bill is a definition the phone has no editor for.
  // Its drafts are what the person approves there, so the phone reads both
  // and writes neither.
  schedules: "desktop-owned",
  schedule_drafts: "desktop-owned",
  // Schema v22: a rule is a suggestion the form uses, and a split is a part
  // of one expense. Both are desktop-owned — the phone reads them and never
  // writes one, so a split can never be half-written from there.
  entry_rules: "desktop-owned",
  entry_splits: "desktop-owned",
  // Schema v23: what a category should cost this month. Desktop-owned — the
  // phone reads the plan and never writes one.
  category_targets: "desktop-owned",
  // Schema v24 (Batch 5): the health module. A check-in is what the phone is
  // FOR — one tap on the day it happened — so it is two-way, and a later edit
  // of that day's values is a plain update. A dose is the same shape (the
  // reminder acts on the phone), and its status fields are the only ones the
  // phone may change. Protocol v2 (FixWave Session 2) makes the medicine list
  // two-way too: the phone's Medicines card edits and deletes a medicine, and
  // those edits now reach the paired desktop. A health entry is the phone's
  // record too — it is the day's own note about the body.
  mood_logs: "two-way",
  medications: "two-way",
  medication_doses: "two-way",
  health_logs: "two-way",
  // Schema v27 (protocol v2, additive payments): each payment/repayment is its
  // own append-only child row from either device. The parent's total is the
  // sum of its children, derived by triggers.
  job_payments: "append-only",
  loan_repayments: "append-only",
} as const satisfies Record<string, SyncAuthority>;

/**
 * Parent columns derived from child sums (§2.3, §4.4, §12.2). A peer never
 * writes these, and a snapshot or payload that carries them has them ignored:
 * the local triggers recompute them from `job_payments` / `loan_repayments`.
 */
const DERIVED_PARENT_FIELDS: Partial<Record<SyncTable, readonly string[]>> = {
  jobs: ["paid_cents", "status"],
  loans: ["repaid_cents"],
};

/** True when `field` on `table` is derived from child sums, not stored input. */
export function isDerivedField(table: string, field: string): boolean {
  if (!isSyncTable(table)) return false;
  return DERIVED_PARENT_FIELDS[table]?.includes(field) ?? false;
}

export type SyncTable = keyof typeof SYNC_TABLES;

/**
 * Tables that exist in the shared schema and must never reach a peer, §2.2.
 *
 * `trash_items` is on this list for two reasons: it can hold snapshots of
 * excluded modules, and a conflict loser is device-local by decision (§13.2).
 */
export const DESKTOP_ONLY_TABLES = [
  "expense_limits",
  "recurring_payments",
  "payables",
  "settings",
  "links",
  "trash_items",
  "photos",
  "photo_refs",
  "notes_fts",
] as const;

/**
 * Excluded modules (§2.2). They are in the database, so a leak is always one
 * careless loop away; the leak test injects one on purpose and expects the
 * harness to see it.
 */
export const EXCLUDED_MODULE_TABLES = [
  "contacts",
  "contact_channels",
  "contact_tags",
  "journal_entries",
  "memories",
] as const;

export function isSyncTable(table: string): table is SyncTable {
  return Object.hasOwn(SYNC_TABLES, table);
}

export type OpKind = "create" | "update" | "toggle" | "delete";
export type Origin = "desktop" | "mobile";

export interface WriteVerdict {
  allowed: boolean;
  reason: string;
}

/**
 * The fields each two-way table allows the phone to update (§2.3).
 *
 * Protocol v2: the phone is a standalone editor (parity P1–P4), so the matrix
 * opens exactly the fields a phone editor actually emits — no more. Each
 * entry below names the phone surface that emits it:
 *
 *  - `notes`: the phone note editor saves `title` and `content` (with
 *    `updated_at`), and pins or archives a note (`pinned`, `archived`).
 *    `tags` and `collection_uid` stay closed: the phone has no tag or
 *    collection control.
 *  - `tasks`: the phone task editor saves `title`, `due_date`, `repeat` and
 *    `note`; completing a repeating task rolls `due_date`; a toggle carries
 *    `done`.
 *  - `shopping_lists`: the phone renames a list (`name`).
 *  - `shopping_items`: the phone toggles an item (`done`); it has no text
 *    edit or reorder control, so `text` and `sort_order` stay closed.
 *  - `reminders`: the phone editor saves `title`, `remind_at`, `repeat` (and
 *    `remind_at` also re-arms a reminder); a settle writes `fired`/`remind_at`.
 *    Definition edits travel from either device; a settle/fire (`fired` with
 *    no definition field) stays creator-only (§13.1) through
 *    `reminderSettleNeedsCreator` and the row's `created_by_device_id`. Delete
 *    follows the same rule as Edit: either device may delete one.
 *  - `inbox_items`: the phone archives a capture (`status`) and converts it
 *    (`status`, `converted_type`). `converted_id` is a local row id and stays
 *    phone-local — the phone records it without an op field, and the desktop
 *    never receives a dangling id.
 *  - `habit_logs`: a measurable check-in corrects an existing day's `amount`
 *    (`done`, `skipped`, `amount`).
 *  - `mood_logs` / `medication_doses`: schema v24 health check-ins, unchanged
 *    from v1.
 *  - `saved_filters`: schema v19 (D1) rename, unchanged from v1.
 *
 * Tables absent from this map have no mobile update at all: the phone creates
 * and deletes them only (e.g. `collections`, `health_logs`), or appends rows
 * (`water_logs`).
 *
 * Protocol v2, FixWave Session 2: money and definitions. The new entries
 * open exactly the fields the phone repositories emit for an update:
 *
 *  - `income_entries` / `expense_entries`: the entry editor saves
 *    `amount_cents`, `category_uid`, `wallet_uid`, `entry_date` and `note`.
 *    An expense that has `entry_splits` refuses a phone edit in the budget
 *    repository, so a split never disagrees with its row; `entry_splits`
 *    itself stays desktop-owned.
 *  - `transfers`: the transfer's own editable fields (`amount_cents`,
 *    `from_wallet_uid`, `to_wallet_uid`, `fee_cents`, `fee_category_uid`,
 *    `transfer_date`, `note`); `created_at` stays closed.
 *  - `shops`: `name`, `phone`, `address`, `notes` (the shop editor).
 *  - `jobs`: `title`, `shop_uid`, `total_cents`, `job_date`, `warranty_days`,
 *    `note`. `paid_cents` and `status` are derived from the `job_payments`
 *    child rows, never written from the wire.
 *  - `job_payments`: append-only create only (`job_uid`, `amount_cents`,
 *    `paid_date`, `created_at`); a delete is allowed only as the cascaded
 *    child tombstone of a parent delete (§5.2). Concurrent payments add up.
 *  - `loans`: `counterparty`, `direction`, `amount_cents`, `due_date`, `note`;
 *    `repaid_cents` is derived from the `loan_repayments` child rows.
 *  - `loan_repayments`: append-only create only (`loan_uid`, `amount_cents`,
 *    `repaid_date`, `created_at`); concurrent repayments add up.
 *  - `wallets` / `income_categories` / `expense_categories`: `name` (the
 *    rename control); the create carries the rest of the definition.
 *  - `habits`: the schedule and target fields the habit editor writes
 *    (`name`, `schedule_kind`, `schedule_days`, `weekly_target`, `target_amount`).
 *  - `medications`: every field `updateMedication` writes (`name`, `dose`,
 *    `times`, `start_date`, `end_date`, `notes`, `updated_at`).
 */
const MOBILE_TOGGLE_FIELDS: Partial<Record<SyncTable, readonly string[]>> = {
  notes: ["title", "content", "pinned", "archived", "updated_at"],
  tasks: ["done", "due_date", "title", "repeat", "note"],
  shopping_lists: ["name"],
  shopping_items: ["done"],
  reminders: ["fired", "remind_at", "title", "repeat"],
  inbox_items: ["status", "converted_type"],
  wallets: ["name"],
  income_categories: ["name"],
  expense_categories: ["name"],
  income_entries: [
    "amount_cents",
    "category_uid",
    "wallet_uid",
    "entry_date",
    "note",
  ],
  expense_entries: [
    "amount_cents",
    "category_uid",
    "wallet_uid",
    "entry_date",
    "note",
  ],
  transfers: [
    "amount_cents",
    "from_wallet_uid",
    "to_wallet_uid",
    "fee_cents",
    "fee_category_uid",
    "transfer_date",
    "note",
  ],
  shops: ["name", "phone", "address", "notes"],
  jobs: [
    "title",
    "shop_uid",
    "total_cents",
    "job_date",
    "warranty_days",
    "note",
  ],
  loans: ["counterparty", "direction", "amount_cents", "due_date", "note"],
  habits: [
    "name",
    "schedule_kind",
    "schedule_days",
    "weekly_target",
    "target_amount",
  ],
  medications: [
    "name",
    "dose",
    "times",
    "start_date",
    "end_date",
    "notes",
    "updated_at",
  ],
  habit_logs: ["done", "skipped", "amount"],
  // Schema v24: a check-in is the phone's own record, so the phone may correct
  // the day it recorded (the scale values, the tag list and the journal flag).
  mood_logs: [
    "mood",
    "energy",
    "sleep_hours",
    "activities",
    "show_in_journal",
    "updated_at",
  ],
  // Schema v24: answering a slot is the reminder action's whole job.
  medication_doses: ["status", "snoozed_to", "snoozes", "updated_at"],
  // Schema v19 (D1): both devices may keep a saved search, so the phone may
  // rename one. `updated_at` travels with the name so the receiving row says
  // when its value changed, exactly as a desktop rename does.
  saved_filters: ["name", "updated_at"],
};

/**
 * §13.1's per-row half of the reminder rule: a device may settle and re-arm
 * only a reminder it created. A NULL creator never matches a mobile op — a
 * NULL-creator row is the receiving device's own legacy-local row whose
 * creator was another device, or NULL for a pre-column local row, and only a
 * desktop-origin op may update it.
 */
export function reminderUpdateOwnedBy(
  createdBy: unknown,
  deviceId: string,
): boolean {
  return (
    typeof createdBy === "string" &&
    createdBy.length > 0 &&
    createdBy === deviceId
  );
}

/** Fields that are the reminder's definition, editable from either device. */
const REMINDER_DEFINITION_FIELDS = ["title", "remind_at", "repeat"] as const;

/**
 * True when an update is a settle/fire — it carries `fired` and no definition
 * field — which stays creator-only (§13.1). A time edit legitimately re-arms
 * the reminder (`remind_at` with `fired = 0`) and is a definition edit, so it
 * is allowed from either device. FixWave Session 1's ruling: definition edits
 * (title/time/repeat) from either device; settle/fire stays creator-only;
 * Delete follows the same rule as Edit.
 */
export function reminderSettleNeedsCreator(
  fields: Record<string, unknown>,
): boolean {
  if (!Object.hasOwn(fields, "fired")) return false;
  return !REMINDER_DEFINITION_FIELDS.some((field) =>
    Object.hasOwn(fields, field),
  );
}

/** May this device write this kind of operation to this table? (§2.3) */
export function writeAllowed(
  table: string,
  kind: OpKind,
  origin: Origin,
): WriteVerdict {
  if (!isSyncTable(table)) {
    return {
      allowed: false,
      reason: `${table} is not on the sync allowlist and never leaves a device (§2.1, §2.2).`,
    };
  }
  if (origin === "desktop") {
    return {
      allowed: true,
      reason: "the desktop is the authority for every synced table (§2.3).",
    };
  }

  const authority = SYNC_TABLES[table] as SyncAuthority;
  switch (authority) {
    case "two-way": {
      if (kind !== "update") {
        return {
          allowed: true,
          reason: `${table} is two-way; the phone may ${kind} (§2.3).`,
        };
      }
      const fields = MOBILE_TOGGLE_FIELDS[table] ?? [];
      return fields.length > 0
        ? {
            allowed: true,
            reason: `${table} accepts a mobile update only of ${fields.join(", ")} (§2.3).`,
          }
        : {
            allowed: false,
            reason: `the phone never edits an existing ${table} row; it creates and deletes (§2.3).`,
          };
    }
    case "append-only":
      return kind === "create" || kind === "delete"
        ? {
            allowed: true,
            reason:
              kind === "delete"
                ? `${table} accepts a cascaded child tombstone from the phone (§2.3, §5.2, §12.2).`
                : `${table} is append-only from the phone (§2.3, §12.2).`,
          }
        : {
            allowed: false,
            reason: `the phone never edits ${table}; corrections happen on the desktop (§2.3, §12.2).`,
          };
    case "create-only":
      return kind === "create"
        ? {
            allowed: true,
            reason: `${table} is create-only from the phone (§2.3, §12.2).`,
          }
        : {
            allowed: false,
            reason: `the phone never updates or deletes ${table}; payment and repayment fields are desktop-only (§2.3, §12.2).`,
          };
    case "desktop-owned":
      return {
        allowed: false,
        reason: `${table} is desktop-owned; the phone reads it and never writes it (§2.3).`,
      };
    case "desktop-to-mobile":
      return {
        allowed: false,
        reason: `${table} is one-way desktop-to-mobile; the phone never writes it (§2.3, §12.3).`,
      };
  }
}

/** Field-level half of the same rule, for update ops (§2.3, §4.3). */
export function updateFieldsAllowed(
  table: string,
  fields: readonly string[],
  origin: Origin,
): WriteVerdict {
  if (fields.length === 0) {
    return {
      allowed: false,
      reason: "an update op must name at least one field (§3.1).",
    };
  }
  const verdict = writeAllowed(table, "update", origin);
  if (!verdict.allowed || origin === "desktop") return verdict;
  const allowed = MOBILE_TOGGLE_FIELDS[table as SyncTable] ?? [];
  const refused = fields.filter((field) => !allowed.includes(field));
  return refused.length > 0
    ? {
        allowed: false,
        reason: `the phone cannot change ${refused.join(", ")} on ${table} (§2.3).`,
      }
    : verdict;
}

/**
 * A version stamp (§4.2): a Lamport counter, the device that wrote it, and the
 * operation that carried it. There is no timestamp in it on purpose — this is
 * the value conflicts are decided by, and a wall clock is exactly what F1
 * showed cannot decide them.
 */
export interface VersionStamp {
  counter: number;
  deviceId: string;
  opId: string;
}

/**
 * Total order over stamps (§4.2, §4.5). Counter first, then device id as the
 * deterministic tie-break, then the operation id so two writes from one device
 * still order. Every device computes the same answer for the same pair, no
 * matter which of them asks and in what order the ops arrived, which is what
 * makes the merge reproducible after an interrupted apply.
 */
export function compareStamps(a: VersionStamp, b: VersionStamp): number {
  if (a.counter !== b.counter) return a.counter < b.counter ? -1 : 1;
  if (a.deviceId !== b.deviceId) return a.deviceId < b.deviceId ? -1 : 1;
  if (a.opId !== b.opId) return a.opId < b.opId ? -1 : 1;
  return 0;
}

/** The Lamport rule: one past everything this device has seen (§4.2). */
export function nextCounter(seen: readonly number[]): number {
  return seen.reduce((max, value) => (value > max ? value : max), 0) + 1;
}

/**
 * Operation identity (§1.3): the pair a receiver dedups on. Retries re-send the
 * same pair, so "have I applied this already?" is a lookup, not a guess.
 */
export function opKey(op: { deviceId: string; seq: number }): string {
  return `${op.deviceId}#${op.seq}`;
}

export type HandshakeRefusal =
  | "same-device"
  | "protocol-unsupported"
  | "schema-mismatch"
  | "generation-mismatch";

export interface Hello {
  deviceId: string;
  protocolVersion: number;
  dataSchemaVersion: number;
  generation: number;
}

export type Handshake =
  | { ok: true; protocolVersion: number }
  | { ok: false; code: HandshakeRefusal; message: string };

/**
 * What a peer must prove before a single op crosses (§7.1, §8.2, §10.2).
 *
 * The generation check is the restore guard: an old backup restores the
 * *data*, bumps the generation, and everything the phone held about the old
 * data line — cursors, acks — becomes meaningless. Refusing is the only safe
 * answer; reconciling stale cursors is how a restored desktop decides a newer
 * mobile edit is already synced.
 */
export function handshake(local: Hello, remote: Hello): Handshake {
  if (remote.deviceId === local.deviceId) {
    return {
      ok: false,
      code: "same-device",
      message: "both endpoints claim the same device identity (§1.2).",
    };
  }
  if (
    remote.protocolVersion < SYNC_RULES_VERSION ||
    remote.protocolVersion > SYNC_RULES_VERSION
  ) {
    return {
      ok: false,
      code: "protocol-unsupported",
      message: `this build speaks sync protocol v${SYNC_RULES_VERSION}; the peer speaks v${remote.protocolVersion} — update both to the same version (§8.2).`,
    };
  }
  if (remote.dataSchemaVersion !== local.dataSchemaVersion) {
    return {
      ok: false,
      code: "schema-mismatch",
      message: `the peers hold schema v${local.dataSchemaVersion} and v${remote.dataSchemaVersion} — sync only between identical builds (§8.2).`,
    };
  }
  if (remote.generation !== local.generation) {
    return {
      ok: false,
      code: "generation-mismatch",
      message:
        "the desktop's data line changed (a restore or a reset, not a re-pair); re-pair this phone before syncing (§10.2, §10.5).",
    };
  }
  return { ok: true, protocolVersion: SYNC_RULES_VERSION };
}

/**
 * May a tombstone be collected? Only when every peer we know about has
 * acknowledged it (§5.4). A peer that has never synced is not in `peers`, and
 * an empty list therefore never collects — an abandoned pairing would
 * otherwise delete the only proof the record ever existed.
 */
export function tombstoneGcEligible(
  ackedBy: readonly string[],
  peers: readonly string[],
): boolean {
  return peers.length > 0 && peers.every((peer) => ackedBy.includes(peer));
}

export interface AdoptionPlan {
  /** Phone records the desktop has never seen: uploaded as new records. */
  upload: readonly string[];
  /** Shared UIDs: same record on both sides, merged by §4, not duplicated. */
  alreadyKnown: readonly string[];
  /** Always empty — first pairing never wipes (§9.1). */
  deletions: readonly string[];
}

/**
 * First pairing between two populated devices (§9.1, §9.4).
 *
 * The phone keeps everything it created offline and offers it as new records;
 * the desktop takes each one whose UID it does not already hold. `deletions` is
 * part of the shape, not an omission: it is the field a "bootstrap by wiping
 * the phone" implementation would fill in, and every test asserts it stays
 * empty.
 */
export function planAdoption(
  desktopUids: readonly string[],
  mobileUids: readonly string[],
): AdoptionPlan {
  const known = new Set(desktopUids);
  return {
    upload: mobileUids.filter((uid) => !known.has(uid)),
    alreadyKnown: mobileUids.filter((uid) => known.has(uid)),
    deletions: [],
  };
}

/** A decision the spec records instead of making (§13). */
export interface OpenDecision {
  id: string;
  clause: string;
  question: string;
  options: readonly string[];
  recommendation: string;
}

/**
 * A decision the spec HAS made, and where the ruling lives.
 *
 * These stay in code beside the open list for the same reason: a settled ruling
 * that falls out of the documents every later session reads is how it gets
 * re-opened by accident.
 */
export interface SettledDecision {
  id: string;
  clause: string;
  /** What was decided, in one line. */
  ruling: string;
  /** Where the built form is, so the ruling is not just prose. */
  built: string;
}

/**
 * Open decisions carried into MinLulin's review of the spec (§13.1).
 *
 * They live in code so a test can prove they are still recorded in both the
 * spec and the todo — an open question that quietly disappears from the
 * documents every later session reads is how it gets decided by accident.
 * Empty is a state worth asserting: a decision that has been made belongs in
 * `SETTLED_DECISIONS` instead, not left here to look pending.
 */
export const OPEN_DECISIONS: readonly OpenDecision[] = [];

/**
 * Decisions that are closed, with the clause that closed them.
 *
 * §13.1's `reminder-definition-owner` was Option A, and Option A is what the
 * code does: `created_by_device_id` travels, the engine refuses a mobile
 * reminder update on a row another device created (`reminderUpdateOwnedBy`),
 * and each device notifies only for its own reminders. Keeping it "open" in
 * this list made every later session re-read a question that had an answer.
 */
export const SETTLED_DECISIONS: readonly SettledDecision[] = [
  {
    id: "reminder-definition-owner",
    clause: "§13.1",
    ruling:
      "Option A: reminder definitions are two-way and editable from either device; each device arms, settles and fires only the reminders it created. Delete follows the same rule as Edit.",
    built:
      "schema v8's created_by_device_id column, engine.ts's reminderSettleNeedsCreator/reminderUpdateOwnedBy guard, and the snapshot/upload border stamp in store.ts.",
  },
];
