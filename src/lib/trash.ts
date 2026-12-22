import type { BatchStatement, DataDriver, Row } from "../data/driver.ts";
import { addDays, todayLocal } from "./dates.ts";
import {
  canonicalPair,
  LINK_ENTITY_TABLES,
  LINKABLE_TYPES,
} from "./entityLinks.ts";
import type { MessageKey } from "./i18n.ts";
import { createKeyedMutex } from "./mutex.ts";
import { RefusalError } from "./refusal.ts";
import {
  isSyncTable,
  type Origin,
  type SyncTable,
  writeAllowed,
} from "./sync/protocol.ts";
import { LOCAL_FOREIGN_KEYS, outboxStatements } from "./sync/store.ts";
import type {
  LinkRow,
  PhotoRefRow,
  TrashEntityType,
  TrashItemRow,
} from "./types.ts";
import { newUid } from "./uid.ts";

// The row types live in types.ts with every other table's; these re-exports
// keep the call sites that already import them from here working.
export type { TrashEntityType, TrashItemRow };

export const TRASH_RETENTION_DAYS = 30;
export const TRASH_MAX_ITEMS = 1_000;
export const TRASH_SNAPSHOT_VERSION = 1;

/**
 * §13.2's conflict marker: the `snapshot.conflict.kind` a conflict copy carries
 * and an ordinary Trash item does not.
 *
 * It is what the restore path branches on. An ordinary Trash item comes back as
 * the same record under the same uid; a conflict copy comes back as a NEW
 * record under a NEW uid, because the losing value never resurrects the uid the
 * winner now owns.
 */
export const TRASH_CONFLICT_KIND = "conflict_loser";

/** Every type the `trash_items.entity_type` CHECK names (schema v28). */
const MONEY_TRASH_TYPES = [
  "wallet",
  "income_category",
  "expense_category",
  "income_entry",
  "expense_entry",
  "transfer",
  "schedule",
  "schedule_draft",
  "entry_rule",
  "entry_split",
  "category_target",
  "shop",
  "job",
  "job_payment",
  "loan",
  "loan_repayment",
] as const satisfies readonly TrashEntityType[];

const TRASH_ENTITY_TYPES: readonly TrashEntityType[] = [
  "note",
  "task",
  "contact",
  "memory",
  "journal_entry",
  "shopping_list",
  "shopping_item",
  ...MONEY_TRASH_TYPES,
];

interface InboxReference {
  id: number;
  converted_type: string;
  converted_id: number;
}

/**
 * The §13.2 marker a conflict copy carries inside its snapshot.
 *
 * `won` is the winning record's field values, stored so the Trash page can show
 * the copy beside what actually won — the user's decision to keep the copy is
 * informed, not blind. Nothing here is a live link: the copy is device-local
 * and never syncs (§2.2, §13.2).
 */
export interface TrashConflictCopy {
  kind: "conflict_loser";
  /** §13.2's sentence, shown verbatim beside the copy. */
  label: string;
  /** The sync table the losing value came from. */
  table: string;
  /** The uid the loser held. A restore never reuses it. */
  uid: string;
  /** The winning record's field values. */
  won: Row;
}

interface TrashSnapshot {
  version: 1;
  snapshotId: string;
  entity: Row;
  channels: Row[];
  tags: Row[];
  photoRefs: PhotoRefRow[];
  links: LinkRow[];
  inboxRefs: InboxReference[];
  /** Set only on a conflict copy; absent on every ordinary Trash item. */
  conflict?: TrashConflictCopy;
}

export interface TrashListItem extends TrashItemRow {
  /** The row's own title or name. Empty when `titleKey` carries the fallback. */
  title: string;
  /** Keyed fallback for an unnamed row, rendered in the active locale. */
  titleKey: MessageKey | null;
  /**
   * §13.2: for a conflict copy, its label and the winning value's title; null
   * for an ordinary Trash item. `wonKey` is the keyed fallback when `won` is
   * empty.
   */
  conflict: {
    label: string;
    won: string;
    wonKey: MessageKey | null;
  } | null;
}

const TABLES: Record<TrashEntityType, string> = {
  note: "notes",
  task: "tasks",
  contact: "contacts",
  memory: "memories",
  journal_entry: "journal_entries",
  shopping_list: "shopping_lists",
  shopping_item: "shopping_items",
  wallet: "wallets",
  income_category: "income_categories",
  expense_category: "expense_categories",
  income_entry: "income_entries",
  expense_entry: "expense_entries",
  transfer: "transfers",
  schedule: "schedules",
  schedule_draft: "schedule_drafts",
  entry_rule: "entry_rules",
  entry_split: "entry_splits",
  category_target: "category_targets",
  shop: "shops",
  job: "jobs",
  job_payment: "job_payments",
  loan: "loans",
  loan_repayment: "loan_repayments",
};

const COLUMNS: Record<TrashEntityType, string[]> = {
  note: [
    "id",
    // Identity travels with the snapshot, so a restore brings the record back
    // as the same record instead of a copy (UID contract). Snapshots written
    // before schema v7 have no `uid`; restore mints one for those instead of
    // rejecting a Trash item the user can see on screen.
    "uid",
    "title",
    "content",
    "tags",
    "collection_id",
    "pinned",
    "archived",
    "created_at",
    "updated_at",
    // Schema v25: the text read off the note's pages travels with the snapshot,
    // so restoring a document restores what search can find in it.
    "ocr_text",
  ],
  task: [
    "id",
    "uid",
    "title",
    "due_date",
    "done",
    "repeat",
    "note",
    "created_at",
  ],
  contact: [
    "id",
    "name",
    "address",
    "birthday",
    "notes",
    "created_at",
    // Schema v16 — a trashed contact must restore with its vCard fields.
    "org",
    "title",
    "nickname",
    "photo",
  ],
  memory: ["id", "title", "memory_date", "note", "created_at"],
  journal_entry: ["id", "entry_date", "content", "created_at", "updated_at"],
  // §13.2's two: a conflict copy stores the row whole, uid included, so the
  // ordinary restore path could rebuild it — the copy's own restore mints a
  // new uid on purpose (see `restoreUnlocked`).
  shopping_list: ["id", "uid", "name", "created_at"],
  shopping_item: ["id", "uid", "list_id", "text", "done", "sort_order"],
  // Schema v28: money rows carry every column so a trace copy restores whole.
  wallet: ["id", "uid", "name", "created_at", "kind", "opening_balance_cents"],
  income_category: ["id", "uid", "name", "created_at"],
  expense_category: ["id", "uid", "name", "created_at"],
  income_entry: [
    "id",
    "uid",
    "amount_cents",
    "category_id",
    "wallet_id",
    "entry_date",
    "note",
    "created_at",
  ],
  expense_entry: [
    "id",
    "uid",
    "amount_cents",
    "category_id",
    "wallet_id",
    "entry_date",
    "note",
    "created_at",
  ],
  transfer: [
    "id",
    "uid",
    "from_wallet_id",
    "to_wallet_id",
    "amount_cents",
    "fee_cents",
    "fee_category_id",
    "transfer_date",
    "note",
    "created_at",
  ],
  schedule: [
    "id",
    "uid",
    "name",
    "amount_cents",
    "category_id",
    "wallet_id",
    "note",
    "day_kind",
    "day_of_month",
    "weekday",
    "start_date",
    "end_date",
    "active",
    "next_due_date",
    "created_at",
  ],
  schedule_draft: [
    "id",
    "uid",
    "schedule_id",
    "due_date",
    "amount_cents",
    "category_id",
    "wallet_id",
    "note",
    "status",
    "entry_uid",
    "created_at",
  ],
  entry_rule: [
    "id",
    "uid",
    "match_text",
    "category_id",
    "wallet_id",
    "created_at",
  ],
  entry_split: [
    "id",
    "uid",
    "entry_id",
    "category_id",
    "amount_cents",
    "created_at",
  ],
  category_target: [
    "id",
    "uid",
    "category_id",
    "target_cents",
    "rollover",
    "goal_cents",
    "goal_date",
    "created_at",
  ],
  shop: ["id", "uid", "name", "phone", "address", "notes", "created_at"],
  job: [
    "id",
    "uid",
    "title",
    "shop_id",
    "total_cents",
    "paid_cents",
    "job_date",
    "warranty_days",
    "status",
    "note",
    "created_at",
  ],
  job_payment: [
    "id",
    "uid",
    "job_id",
    "amount_cents",
    "paid_date",
    "created_at",
  ],
  loan: [
    "id",
    "uid",
    "counterparty",
    "direction",
    "amount_cents",
    "repaid_cents",
    "due_date",
    "note",
    "created_at",
  ],
  loan_repayment: [
    "id",
    "uid",
    "loan_id",
    "amount_cents",
    "repaid_date",
    "created_at",
  ],
};

const CONTACT_CHANNEL_COLUMNS = [
  "id",
  "contact_id",
  "kind",
  "value",
  "is_primary",
  "sort_order",
];
const CONTACT_TAG_COLUMNS = ["id", "contact_id", "tag"];
const PHOTO_REF_COLUMNS = ["id", "photo_id", "entity_type", "entity_id"];
const LINK_COLUMNS = [
  "id",
  "kind",
  "type_a",
  "id_a",
  "type_b",
  "id_b",
  "created_at",
];
const INBOX_REF_COLUMNS = ["id", "converted_type", "converted_id"];

/**
 * The snapshot column lists, exported so a test can compare them to the DDL
 * in `schema.rs`.
 *
 * They are hand-maintained on purpose — a snapshot is a historical record and
 * an explicit list keeps its shape readable — but "hand-maintained" is exactly
 * why a migration that adds a column would silently drop it on the next
 * restore. The test is the thing that keeps them honest.
 */
export const TRASH_SNAPSHOT_COLUMNS: Record<TrashEntityType, string[]> =
  COLUMNS;

/** Child-table projections a snapshot stores, for the same test. */
export const TRASH_CHILD_COLUMNS = {
  contact_channels: CONTACT_CHANNEL_COLUMNS,
  contact_tags: CONTACT_TAG_COLUMNS,
  photo_refs: PHOTO_REF_COLUMNS,
  links: LINK_COLUMNS,
} as const;

/**
 * A Trash row that is not a §13.2 conflict copy — the only kind that owns an
 * entity id in the ordinary sense.
 *
 * A conflict copy is stamped with the id of the row it lost to, and that row is
 * still live. Every query that asks "is this id claimed by Trash?" has to skip
 * those copies, or a live row would read as trashed.
 */
const NOT_A_CONFLICT_COPY = "json_extract(snapshot, '$.conflict') IS NULL";

function jsonObjectSql(alias: string, columns: string[]): string {
  return `json_object(${columns.map((column) => `'${column}', ${alias}.${column}`).join(", ")})`;
}

function jsonArraySql(
  table: string,
  alias: string,
  columns: string[],
  predicate: string,
): string {
  return `json(COALESCE((SELECT json_group_array(${jsonObjectSql(alias, columns)}) FROM ${table} ${alias} WHERE ${predicate}), '[]'))`;
}

function snapshotJsonSql(
  type: TrashEntityType,
  snapshotId: string,
): { sql: string; params: unknown[] } {
  const entity = jsonObjectSql("source", COLUMNS[type]);
  const channels =
    type === "contact"
      ? jsonArraySql(
          "contact_channels",
          "child",
          CONTACT_CHANNEL_COLUMNS,
          "child.contact_id = source.id",
        )
      : "json('[]')";
  const tags =
    type === "contact"
      ? jsonArraySql(
          "contact_tags",
          "child",
          CONTACT_TAG_COLUMNS,
          "child.contact_id = source.id",
        )
      : "json('[]')";
  const photoRefs =
    type === "note" || type === "memory"
      ? jsonArraySql(
          "photo_refs",
          "child",
          PHOTO_REF_COLUMNS,
          "child.entity_type = ? AND child.entity_id = source.id",
        )
      : "json('[]')";
  const links = linkType(type)
    ? jsonArraySql(
        "links",
        "child",
        LINK_COLUMNS,
        "(child.type_a = ? AND child.id_a = source.id) OR (child.type_b = ? AND child.id_b = source.id)",
      )
    : "json('[]')";
  const inboxRefs = jsonArraySql(
    "inbox_items",
    "child",
    INBOX_REF_COLUMNS,
    "child.converted_id = source.id AND child.converted_type = ?",
  );
  const params: unknown[] = [snapshotId];
  if (type === "note" || type === "memory") params.push(type);
  if (linkType(type)) params.push(type, type);
  params.push(type === "journal_entry" ? "journal" : type);
  return {
    sql: `json_object(
    'version', ${TRASH_SNAPSHOT_VERSION},
    'snapshotId', ?,
    'entity', ${entity},
    'channels', ${channels},
    'tags', ${tags},
    'photoRefs', ${photoRefs},
    'links', ${links},
    'inboxRefs', ${inboxRefs}
  )`,
    params,
  };
}

function asSnapshot(raw: string): TrashSnapshot {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new RefusalError("refusal.trashCorrupt");
  }
  if (
    typeof value !== "object" ||
    value === null ||
    (value as Record<string, unknown>).version !== TRASH_SNAPSHOT_VERSION ||
    typeof (value as Record<string, unknown>).snapshotId !== "string" ||
    typeof (value as Record<string, unknown>).entity !== "object" ||
    (value as Record<string, unknown>).entity === null
  ) {
    throw new RefusalError("refusal.trashUnsupported");
  }
  const snapshot = value as TrashSnapshot;
  for (const key of [
    "channels",
    "tags",
    "photoRefs",
    "links",
    "inboxRefs",
  ] as const) {
    if (!Array.isArray(snapshot[key])) {
      throw new RefusalError("refusal.trashIncomplete");
    }
  }
  const conflict = (value as { conflict?: unknown }).conflict;
  if (conflict !== undefined && !isConflictCopy(conflict)) {
    throw new RefusalError("refusal.trashConflictCorrupt");
  }
  return snapshot;
}

/** The §13.2 marker's shape, checked once so both read paths agree. */
function isConflictCopy(value: unknown): value is TrashConflictCopy {
  if (typeof value !== "object" || value === null) return false;
  const copy = value as Record<string, unknown>;
  return (
    copy.kind === TRASH_CONFLICT_KIND &&
    typeof copy.label === "string" &&
    typeof copy.table === "string" &&
    typeof copy.uid === "string" &&
    typeof copy.won === "object" &&
    copy.won !== null &&
    !Array.isArray(copy.won)
  );
}

interface EntityLabel {
  text: string;
  key: MessageKey | null;
}

/** Every TypeScript type that reaches the unnamed fallback below. */
type UntitledTrashType =
  | "note"
  | "task"
  | "contact"
  | "memory"
  | "shopping_list"
  | "shopping_item"
  | "wallet"
  | "income_category"
  | "expense_category"
  | "schedule"
  | "shop"
  | "job"
  | "entry_rule"
  | "loan";

/**
 * Fallback labels for a Trash row with no title or name. The three linkable
 * types reuse the shared link keys; the rest have their own key so the Burmese
 * wording reads naturally for each kind of row.
 */
const UNTITLED_KEYS: Record<UntitledTrashType, MessageKey> = {
  note: "links.untitledNote",
  task: "links.untitledTask",
  contact: "links.unnamedContact",
  memory: "trash.untitled.memory",
  shopping_list: "trash.untitled.shoppingList",
  shopping_item: "trash.untitled.shoppingItem",
  wallet: "trash.untitled.wallet",
  income_category: "trash.untitled.incomeCategory",
  expense_category: "trash.untitled.expenseCategory",
  schedule: "trash.untitled.schedule",
  shop: "trash.untitled.shop",
  job: "trash.untitled.job",
  entry_rule: "trash.untitled.entryRule",
  loan: "trash.untitled.loan",
};

/**
 * The one text a row shows for an entity of this type: a title, a contact's or
 * list's name, an item's text, or a journal entry's date. An unnamed fallback
 * is a key rendered by the UI in the active locale, never hardcoded English.
 */
function entityLabel(type: TrashEntityType, entity: Row): EntityLabel {
  if (type === "journal_entry") {
    return {
      text: `Journal entry · ${String(entity.entry_date ?? "unknown date")}`,
      key: null,
    };
  }
  if (type === "job_payment") {
    return {
      text: `Payment · ${String(entity.paid_date ?? "unknown date")}`,
      key: null,
    };
  }
  if (type === "loan_repayment") {
    return {
      text: `Repayment · ${String(entity.repaid_date ?? "unknown date")}`,
      key: null,
    };
  }
  if (type === "schedule_draft") {
    return {
      text: `Draft · ${String(entity.due_date ?? "unknown date")}`,
      key: null,
    };
  }
  if (type === "entry_split") {
    return {
      text: `Split · ${String(entity.amount_cents ?? "")}`,
      key: null,
    };
  }
  if (type === "category_target") {
    return { text: "Category plan", key: null };
  }
  if (type === "transfer") {
    const note = typeof entity.note === "string" ? entity.note.trim() : "";
    return {
      text:
        note || `Transfer · ${String(entity.transfer_date ?? "unknown date")}`,
      key: null,
    };
  }
  if (type === "income_entry" || type === "expense_entry") {
    const note = typeof entity.note === "string" ? entity.note.trim() : "";
    return {
      text:
        note ||
        `${type === "income_entry" ? "Income" : "Expense"} · ${String(entity.entry_date ?? "unknown date")}`,
      key: null,
    };
  }
  let name: unknown;
  switch (type) {
    case "contact":
    case "shopping_list":
    case "wallet":
    case "income_category":
    case "expense_category":
    case "schedule":
    case "shop":
      name = entity.name;
      break;
    case "shopping_item":
      name = entity.text;
      break;
    case "entry_rule":
      name = entity.match_text;
      break;
    case "loan":
      name = entity.counterparty;
      break;
    default:
      name = entity.title;
  }
  if (typeof name === "string" && name.trim()) {
    return { text: name, key: null };
  }
  return {
    text: "",
    key: UNTITLED_KEYS[type as UntitledTrashType] ?? null,
  };
}

function snapshotTitle(
  type: TrashEntityType,
  snapshot: TrashSnapshot,
): EntityLabel {
  return entityLabel(type, snapshot.entity);
}

function linkType(type: TrashEntityType): type is "note" | "task" | "contact" {
  return (LINKABLE_TYPES as string[]).includes(type);
}

export interface TrashPayloadContext {
  photoIds?: Set<number>;
  liveEntities?: Map<string, Set<number>>;
  inboxRows?: Row[];
}

export function validateTrashPayload(
  rows: unknown[],
  context: TrashPayloadContext = {},
): void {
  const allowed = new Set<TrashEntityType>(TRASH_ENTITY_TYPES);
  const trashEntities = new Set<string>();
  for (const candidate of rows) {
    if (
      typeof candidate === "object" &&
      candidate !== null &&
      !Array.isArray(candidate)
    ) {
      const row = candidate as Row;
      if (
        typeof row.entity_type === "string" &&
        Number.isSafeInteger(row.entity_id)
      ) {
        trashEntities.add(`${row.entity_type}:${row.entity_id}`);
      }
    }
  }
  for (const candidate of rows) {
    if (
      typeof candidate !== "object" ||
      candidate === null ||
      Array.isArray(candidate)
    ) {
      throw new RefusalError("refusal.backupTrashRow");
    }
    const row = candidate as Row;
    if (
      typeof row.entity_type !== "string" ||
      !allowed.has(row.entity_type as TrashEntityType) ||
      !Number.isSafeInteger(row.entity_id) ||
      Number(row.entity_id) <= 0 ||
      typeof row.snapshot !== "string" ||
      typeof row.deleted_at !== "string" ||
      !/^\d{4}-\d{2}-\d{2}$/.test(row.deleted_at)
    ) {
      throw new RefusalError("refusal.backupTrashRow");
    }
    const type = row.entity_type as TrashEntityType;
    const entityId = Number(row.entity_id);
    const snapshot = asSnapshot(row.snapshot);
    if (
      Number(snapshot.entity.id) !== entityId ||
      COLUMNS[type].some(
        (column) =>
          // Two columns may legitimately be absent from an older snapshot:
          // `uid` before schema v7 (a restore mints one), and `ocr_text` before
          // v25 (a restored note simply has no page text). Both are additive,
          // so an archive written by an older build still imports.
          column !== "uid" &&
          column !== "ocr_text" &&
          !(column in snapshot.entity),
      )
    ) {
      throw new RefusalError("refusal.backupTrashSnapshot");
    }
    if (
      type !== "contact" &&
      (snapshot.channels.length || snapshot.tags.length)
    ) {
      throw new RefusalError("refusal.backupTrashForeign");
    }
    if (type !== "note" && type !== "memory" && snapshot.photoRefs.length) {
      throw new RefusalError("refusal.backupTrashForeign");
    }
    for (const ref of snapshot.photoRefs) {
      if (
        !Number.isSafeInteger(ref.photo_id) ||
        ref.photo_id <= 0 ||
        ref.entity_type !== type ||
        ref.entity_id !== entityId
      ) {
        throw new RefusalError("refusal.backupTrashPhoto");
      }
      if (context.photoIds && !context.photoIds.has(ref.photo_id)) {
        throw new RefusalError("refusal.backupTrashPhoto");
      }
    }
    if (!linkType(type) && snapshot.links.length) {
      throw new RefusalError("refusal.backupTrashForeign");
    }
    for (const link of snapshot.links) {
      const ownsA = link.type_a === type && link.id_a === entityId;
      const ownsB = link.type_b === type && link.id_b === entityId;
      const canonical =
        link.type_a < link.type_b ||
        (link.type_a === link.type_b && link.id_a < link.id_b);
      if (
        (!ownsA && !ownsB) ||
        !canonical ||
        (link.type_a === link.type_b && link.id_a === link.id_b) ||
        !LINKABLE_TYPES.includes(link.type_a) ||
        !LINKABLE_TYPES.includes(link.type_b)
      ) {
        throw new RefusalError("refusal.backupTrashLink");
      }
      const otherType = ownsA ? link.type_b : link.type_a;
      const otherId = ownsA ? link.id_b : link.id_a;
      const otherIsLive =
        context.liveEntities?.get(otherType)?.has(otherId) ?? false;
      if (
        context.liveEntities &&
        !otherIsLive &&
        !trashEntities.has(`${otherType}:${otherId}`)
      ) {
        throw new RefusalError("refusal.trashRelatedGone");
      }
    }
    for (const ref of snapshot.inboxRefs) {
      const expectedType = type === "journal_entry" ? "journal" : type;
      if (
        !Number.isSafeInteger(ref.id) ||
        ref.id <= 0 ||
        ref.converted_type !== expectedType ||
        ref.converted_id !== entityId
      ) {
        throw new RefusalError("refusal.backupTrashInbox");
      }
      if (
        context.inboxRows &&
        !context.inboxRows.some(
          (inbox) =>
            inbox.id === ref.id &&
            inbox.converted_type === ref.converted_type &&
            inbox.converted_id === ref.converted_id,
        )
      ) {
        throw new RefusalError("refusal.backupTrashInbox");
      }
    }
    if (type === "contact") {
      for (const child of [...snapshot.channels, ...snapshot.tags]) {
        if (child.contact_id !== entityId || !Number.isSafeInteger(child.id)) {
          throw new RefusalError("refusal.backupTrashForeign");
        }
      }
    }
  }
}

function insertStatement(
  table: string,
  columns: string[],
  row: Row,
): BatchStatement {
  return {
    sql: `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
    params: columns.map((column) => row[column] ?? null),
  };
}

/**
 * §2.3's rule for the op a restore implies.
 *
 * A restore is a create BY THIS DEVICE — the row comes back under its old uid
 * with this device's own fresh stamp — so it may record only where this
 * device's origin may create on that table. A refusal does not refuse the
 * restore: the row returns locally either way, it simply records nothing,
 * because the peer would refuse the op and the batch carrying it would fail
 * whole (§7.7). Notes, Tasks and both Shopping tables are two-way, so today
 * every Trash type records from either device; the rule is what keeps that
 * true if a desktop-owned table ever becomes trashable.
 */
export function restoreOpAllowed(table: SyncTable, origin: Origin): boolean {
  return writeAllowed(table, "create", origin).allowed;
}

/**
 * `origin` is this device's side of a pairing (§2.3), supplied by the caller —
 * `data/app.ts` resolves it from the platform once, at composition. The
 * default is the desktop's because the Trash is a desktop surface (the phone
 * has none), so a library default and a test fixture describe the same device.
 */
export function createTrashRepo(
  driver: DataDriver,
  origin: Origin = "desktop",
) {
  // One repository-level mutex for the whole trash lifecycle (J3). Every
  // multi-await mutation shares the key "trash" because they share
  // invariants, not rows: `App.tsx` fires a detached `purge()` the moment
  // the user unlocks while `TrashPage` can be mid-`restore`, and
  // `restore`/`removePermanently` read `trash_items` (and photo files)
  // across many awaits before writing — interleave them and `allocateIds`
  // can hand out colliding IDs, sibling `trash_items.snapshot` link arrays
  // can be overwritten, or a purge can delete rows a restore already
  // validated. The internals below stay callable from inside the lock
  // (`trashEntity` and `restore` both finish with a maintenance purge) —
  // `mutex.ts` forbids nesting the same key, so they are the `*Unlocked`
  // variants and only the exported wrappers take the lock.
  const mutex = createKeyedMutex();

  async function allocateIds(
    table: string,
    requested: number[],
  ): Promise<number[]> {
    const distinct = [...new Set(requested)];
    const occupiedRows = distinct.length
      ? await driver.query<{ id: number }>(
          `SELECT id FROM ${table} WHERE id IN (${distinct.map(() => "?").join(", ")})`,
          distinct,
        )
      : [];
    const occupied = new Set(occupiedRows.map((row) => row.id));
    const [maximum] = await driver.query<{ id: number }>(
      `SELECT COALESCE(MAX(id), 0) AS id FROM ${table}`,
    );
    let next = (maximum?.id ?? 0) + 1;
    const reserved = new Set<number>();
    return requested.map((id) => {
      if (
        Number.isSafeInteger(id) &&
        id > 0 &&
        !occupied.has(id) &&
        !reserved.has(id)
      ) {
        reserved.add(id);
        return id;
      }
      while (occupied.has(next) || reserved.has(next)) next += 1;
      if (!Number.isSafeInteger(next) || next <= 0) {
        throw new RefusalError("refusal.trashNoId");
      }
      reserved.add(next);
      return next++;
    });
  }

  /**
   * Move a row into Trash.
   *
   * `extraStatements` are appended to the SAME batch, last: sync's delete op
   * and its tombstone (§5.1) have to commit with the row's removal (§6.1), and
   * a caller that wrote them in a second transaction would break that promise
   * the moment a batch failed in between. The caller reads the uid first; the
   * trash statements here address the row by its local id, as ever.
   */
  async function trashEntitiesUnlocked(
    type: TrashEntityType,
    ids: readonly number[],
    extraStatements: readonly BatchStatement[] = [],
  ): Promise<void> {
    const uniqueIds = [...new Set(ids)];
    if (uniqueIds.length === 0) return;
    const table = TABLES[type];
    const today = todayLocal();
    const snapshotGuard =
      "EXISTS (SELECT 1 FROM trash_items WHERE json_extract(snapshot, '$.snapshotId') = ?)";
    const statements: BatchStatement[] = [];
    for (const id of uniqueIds) {
      const snapshotId = crypto.randomUUID();
      const snapshot = snapshotJsonSql(type, snapshotId);
      statements.push({
        sql: `INSERT INTO trash_items (entity_type, entity_id, snapshot, deleted_at, created_at) SELECT ?, source.id, ${snapshot.sql}, ?, ? FROM ${table} source WHERE source.id = ?`,
        params: [type, ...snapshot.params, today, today, id],
      });
      if (linkType(type)) {
        statements.push({
          sql: `DELETE FROM links WHERE ((type_a = ? AND id_a = ?) OR (type_b = ? AND id_b = ?)) AND ${snapshotGuard}`,
          params: [type, id, type, id, snapshotId],
        });
      }
      if (type === "note" || type === "memory") {
        statements.push({
          sql: `DELETE FROM photo_refs WHERE entity_type = ? AND entity_id = ? AND ${snapshotGuard}`,
          params: [type, id, snapshotId],
        });
      }
      statements.push({
        sql: `DELETE FROM ${table} WHERE id = ? AND ${snapshotGuard}`,
        params: [id, snapshotId],
      });
    }
    statements.push(...extraStatements);
    await driver.batch(statements);
    try {
      await purgeUnlocked();
    } catch {
      // The user deletion is already committed; maintenance must not mask it.
    }
  }

  async function trashEntityUnlocked(
    type: TrashEntityType,
    id: number,
    extraStatements: readonly BatchStatement[] = [],
  ): Promise<void> {
    await trashEntitiesUnlocked(type, [id], extraStatements);
  }

  /**
   * Newest deletions first, at most `limit` of them (audit M8). The page grows
   * the cap from "Show more"; unset answers the whole list, which is what the
   * tests and the export paths ask for.
   */
  /**
   * How many items the Trash holds in total — the number the bulk
   * restore/empty confirmations must state. `list(limit)` is a page; a
   * confirm built from its length understates what restore-all/empty-all
   * (which act on every row) will touch once the page cap bites.
   */
  async function count(): Promise<number> {
    const rows = await driver.query<{ n: number }>(
      "SELECT COUNT(*) AS n FROM trash_items",
    );
    return rows[0]?.n ?? 0;
  }

  async function list(limit?: number): Promise<TrashListItem[]> {
    const rows = await driver.query<TrashItemRow>(
      `SELECT * FROM trash_items ORDER BY deleted_at DESC, id DESC${limit !== undefined ? " LIMIT ?" : ""}`,
      limit !== undefined ? [limit] : undefined,
    );
    validateTrashPayload(rows);
    return rows.map((row) => {
      const snapshot = asSnapshot(row.snapshot);
      const title = snapshotTitle(row.entity_type, snapshot);
      const won = snapshot.conflict
        ? entityLabel(row.entity_type, snapshot.conflict.won)
        : null;
      return {
        ...row,
        title: title.text,
        titleKey: title.key,
        // §13.2: the copy is shown with its label and the value that won, so
        // the user compares them instead of guessing which one is live.
        conflict:
          snapshot.conflict !== undefined && won !== null
            ? {
                label: snapshot.conflict.label,
                won: won.text,
                wonKey: won.key,
              }
            : null,
      };
    });
  }

  /**
   * §6.2's payload for a restored row: its columns, with every foreign key
   * named by uid instead of by this device's row number (§3.4, §8.4).
   *
   * A Trash type that is not a sync table (a contact, a memory, a journal
   * entry) produces nothing: those tables never leave this device (§2.2).
   */
  async function restoreOpStatements(
    type: TrashEntityType,
    restored: Row,
  ): Promise<BatchStatement[]> {
    const table = TABLES[type];
    if (!isSyncTable(table)) return [];
    // §2.3: only an origin allowed to create on this table may record the
    // resurrection. The restore itself is unaffected — this returns no
    // statements, and the row is already in the caller's batch.
    if (!restoreOpAllowed(table, origin)) return [];
    const uid = restored.uid;
    if (typeof uid !== "string" || uid.length === 0) return [];
    const foreignKeys = LOCAL_FOREIGN_KEYS[table as SyncTable] ?? {};
    const fields: Record<string, unknown> = {};
    for (const column of COLUMNS[type]) {
      if (column === "id" || column === "uid") continue;
      const parent = foreignKeys[column];
      const value = restored[column];
      if (parent !== undefined) {
        fields[`${column.slice(0, -"_id".length)}_uid`] =
          value === null || value === undefined
            ? null
            : ((
                await driver.query<{ uid: string | null }>(
                  `SELECT uid FROM "${parent}" WHERE id = ?`,
                  [value],
                )
              )[0]?.uid ?? null);
        continue;
      }
      fields[column] = value ?? null;
    }
    return outboxStatements([
      { table: table as SyncTable, uid, kind: "create", fields },
    ]);
  }

  /** Foreign keys a money snapshot may safely drop to NULL when the parent is gone. */
  const OPTIONAL_PARENT_KEYS: Partial<Record<SyncTable, readonly string[]>> = {
    jobs: ["shop_id"],
    transfers: ["fee_category_id"],
    entry_rules: ["wallet_id"],
  };

  /** UNIQUE keys a money row must not duplicate on restore. */
  const RESTORE_UNIQUE_KEYS: Partial<Record<SyncTable, readonly string[]>> = {
    wallets: ["name"],
    income_categories: ["name"],
    expense_categories: ["name"],
    entry_rules: ["match_text"],
    category_targets: ["category_id"],
    schedule_drafts: ["schedule_id", "due_date"],
  };

  /**
   * Restore checks for a money row (schema v28).
   *
   * A trace copy can name a parent that no longer exists, or a conflict copy
   * can collide with the live winner on a UNIQUE key. Both would otherwise fail
   * at INSERT with a raw SQLite error and leave the Trash item in place with no
   * explanation. A missing optional parent is unlinked; a missing required
   * parent or a duplicate key refuses with a keyed sentence instead.
   */
  async function validateMoneyRestore(
    driver: DataDriver,
    type: TrashEntityType,
    restored: Row,
    rootId: number,
  ): Promise<void> {
    const table = TABLES[type] as SyncTable;
    // A trace copy of a dropped partial update can lack the columns the op
    // never named — `created_at` above all. Fill the ones with an honest
    // default (today, empty text, zero) so the restore works; refuse
    // plainly, by key, when an essential value (a name, an amount, a
    // date the record is about) is missing instead of dying at INSERT
    // with a raw SQLite NOT NULL / CHECK error.
    const defaults: Record<string, unknown> = {
      created_at: todayLocal(),
      note: "",
      notes: "",
      phone: "",
      address: "",
      fee_cents: 0,
      paid_cents: 0,
      repaid_cents: 0,
      opening_balance_cents: 0,
      active: 1,
      rollover: 0,
      status: table === "jobs" ? "open" : "pending",
      kind: "cash",
    };
    for (const column of COLUMNS[type]) {
      if (
        (restored[column] === null || restored[column] === undefined) &&
        column in defaults
      ) {
        restored[column] = defaults[column];
      }
    }
    const essential = [
      "name",
      "title",
      "match_text",
      "counterparty",
      "amount_cents",
      "total_cents",
      "entry_date",
      "transfer_date",
      "job_date",
      "paid_date",
      "repaid_date",
      "start_date",
      "next_due_date",
      "day_kind",
      "direction",
    ];
    for (const column of essential) {
      if (!COLUMNS[type].includes(column)) continue;
      const value = restored[column];
      if (value === null || value === undefined || value === "") {
        throw new RefusalError("refusal.trashIncomplete");
      }
      if (
        (column === "amount_cents" || column === "total_cents") &&
        !(typeof value === "number" && Number.isSafeInteger(value) && value > 0)
      ) {
        throw new RefusalError("refusal.trashIncomplete");
      }
    }
    if (
      table === "category_targets" &&
      restored.target_cents == null &&
      restored.goal_cents == null
    ) {
      throw new RefusalError("refusal.trashIncomplete");
    }
    if (table === "schedule_drafts" && restored.due_date == null) {
      throw new RefusalError("refusal.trashIncomplete");
    }
    if (
      table === "schedule_drafts" &&
      restored.status === "approved" &&
      restored.entry_uid == null
    ) {
      // The draft CHECK pairs approval with the entry it wrote; a trace
      // that lost that link comes back pending, not as a raw CHECK error.
      restored.status = "pending";
    }
    const foreignKeys = LOCAL_FOREIGN_KEYS[table];
    const optional = new Set(OPTIONAL_PARENT_KEYS[table] ?? []);
    for (const [column, parent] of Object.entries(foreignKeys ?? {})) {
      const value = restored[column];
      if (value === null || value === undefined) {
        if (!optional.has(column)) {
          throw new RefusalError("refusal.trashParentGone");
        }
        continue;
      }
      const [row] = await driver.query<{ id: number }>(
        `SELECT id FROM "${parent}" WHERE id = ?`,
        [value],
      );
      if (row !== undefined) continue;
      if (!optional.has(column)) {
        throw new RefusalError("refusal.trashParentGone");
      }
      restored[column] = null;
    }
    if (
      table === "transfers" &&
      Number(restored.fee_cents ?? 0) > 0 &&
      restored.fee_category_id === null
    ) {
      throw new RefusalError("refusal.trashParentGone");
    }
    if (typeof restored.uid === "string" && restored.uid.length > 0) {
      const [same] = await driver.query<{ id: number }>(
        `SELECT id FROM "${table}" WHERE uid = ? AND id <> ? LIMIT 1`,
        [restored.uid, rootId],
      );
      if (same !== undefined) {
        throw new RefusalError("refusal.trashDuplicate");
      }
    }
    const unique = RESTORE_UNIQUE_KEYS[table];
    if (unique !== undefined) {
      const [same] = await driver.query<{ id: number }>(
        `SELECT id FROM "${table}" WHERE ${unique.map((column) => `"${column}" = ?`).join(" AND ")} AND id <> ? LIMIT 1`,
        [...unique.map((column) => restored[column]), rootId],
      );
      if (same !== undefined) {
        throw new RefusalError("refusal.trashDuplicate");
      }
    }
  }

  async function restoreUnlocked(trashId: number): Promise<void> {
    const [item] = await driver.query<TrashItemRow>(
      "SELECT * FROM trash_items WHERE id = ?",
      [trashId],
    );
    if (!item) throw new RefusalError("refusal.itemGone");
    validateTrashPayload([item]);
    const snapshot = asSnapshot(item.snapshot);
    // §13.2: a conflict copy is restored differently from an ordinary Trash
    // item, and the marker is the only thing that says which one this is.
    const conflict = snapshot.conflict !== undefined;
    const type = item.entity_type;
    const columns = COLUMNS[type];
    const sourceId = item.entity_id;
    if (Number(snapshot.entity.id) !== sourceId) {
      throw new RefusalError("refusal.trashMismatch");
    }

    const [rootId] = await allocateIds(TABLES[type], [sourceId]);
    if (rootId === undefined) throw new RefusalError("refusal.trashNoId");
    const restored: Row = { ...snapshot.entity, id: rootId };
    if (conflict) {
      // §13.2: restoring a conflict copy creates a NEW record with a NEW uid.
      // The loser's snapshot still names the uid the winner now owns, so
      // reusing it would collide with the winner and resurrect a value the
      // merge already decided against. From here on it is an ordinary record
      // that syncs as new.
      restored.uid = newUid();
    } else if (columns.includes("uid") && restored.uid === undefined) {
      restored.uid = newUid();
    }
    if (type === "note" && typeof restored.ocr_text !== "string") {
      // A snapshot written before schema v25 carries no page text. The note
      // comes back (its photos and their bytes are untouched) and the column
      // takes the empty default instead of the insert failing on NOT NULL.
      restored.ocr_text = "";
    }
    if (type === "note" && restored.collection_id !== null) {
      const collections = await driver.query<{ id: number }>(
        "SELECT id FROM collections WHERE id = ?",
        [restored.collection_id],
      );
      if (!collections.length) {
        throw new RefusalError("refusal.trashCollectionGone");
      }
    }
    if (type === "journal_entry") {
      const dateRows = await driver.query<{ id: number }>(
        "SELECT id FROM journal_entries WHERE entry_date = ?",
        [restored.entry_date],
      );
      if (dateRows.length) {
        throw new RefusalError("refusal.trashJournalDate");
      }
    }
    if ((MONEY_TRASH_TYPES as readonly string[]).includes(type)) {
      await validateMoneyRestore(driver, type, restored, rootId);
    }

    const statements: BatchStatement[] = [
      insertStatement(TABLES[type], columns, restored),
    ];

    if (type === "contact") {
      const channelIds = await allocateIds(
        "contact_channels",
        snapshot.channels.map((channel) => Number(channel.id)),
      );
      for (const [index, channel] of snapshot.channels.entries()) {
        const channelId = channelIds[index];
        if (channelId === undefined)
          throw new RefusalError("refusal.trashChildMap");
        statements.push(
          insertStatement(
            "contact_channels",
            ["id", "contact_id", "kind", "value", "is_primary", "sort_order"],
            {
              ...channel,
              id: channelId,
              contact_id: rootId,
            },
          ),
        );
      }
      const tagIds = await allocateIds(
        "contact_tags",
        snapshot.tags.map((tag) => Number(tag.id)),
      );
      for (const [index, tag] of snapshot.tags.entries()) {
        const tagId = tagIds[index];
        if (tagId === undefined)
          throw new RefusalError("refusal.trashChildMap");
        statements.push(
          insertStatement("contact_tags", ["id", "contact_id", "tag"], {
            ...tag,
            id: tagId,
            contact_id: rootId,
          }),
        );
      }
    }

    if (type === "note" || type === "memory") {
      for (const ref of snapshot.photoRefs) {
        const photos = await driver.query<{ id: number; rel_path: string }>(
          "SELECT id, rel_path FROM photos WHERE id = ?",
          [ref.photo_id],
        );
        const photo = photos[0];
        if (!photo) {
          throw new RefusalError("refusal.trashPhotoGone");
        }
        try {
          await driver.readPhoto(photo.rel_path);
        } catch {
          throw new RefusalError("refusal.trashPhotoFileGone");
        }
        statements.push({
          sql: "INSERT INTO photo_refs (photo_id, entity_type, entity_id) VALUES (?, ?, ?)",
          params: [ref.photo_id, type, rootId],
        });
      }
    }

    // A conflict copy carries no Inbox references (its snapshot is built with
    // empty child arrays), and nothing it holds may be re-pointed.
    if (!conflict && sourceId !== rootId) {
      for (const ref of snapshot.inboxRefs) {
        statements.push({
          sql: "UPDATE inbox_items SET converted_id = ? WHERE id = ? AND converted_type = ? AND converted_id = ?",
          params: [rootId, ref.id, ref.converted_type, sourceId],
        });
      }
    }

    for (const link of snapshot.links) {
      const endpointA =
        link.type_a === type && link.id_a === sourceId ? rootId : link.id_a;
      const endpointB =
        link.type_b === type && link.id_b === sourceId ? rootId : link.id_b;
      const [first, second] = canonicalPair(
        { type: link.type_a, id: endpointA },
        { type: link.type_b, id: endpointB },
      );
      const normalizedLink = {
        ...link,
        type_a: first.type,
        id_a: first.id,
        type_b: second.type,
        id_b: second.id,
      };
      // Determine the other endpoint by identity (not type alone): for a
      // same-type link, `type_a === type` can be true for BOTH endpoints, so
      // type-only matching would select the trashed entity itself when it is
      // endpoint B. Mirror validateTrashPayload's ownsA/ownsB check.
      const ownsA = link.type_a === type && link.id_a === sourceId;
      const otherType = ownsA ? link.type_b : link.type_a;
      const otherId = ownsA ? link.id_b : link.id_a;
      const otherTable = LINK_ENTITY_TABLES[otherType];
      // M1: notes and tasks use INTEGER PRIMARY KEY without AUTOINCREMENT, so
      // SQLite recycles a freed number. A live row carrying the other
      // endpoint's old number therefore only proves the endpoint is back
      // while no Trash snapshot still claims that number — a claim means the
      // id was reused and the live row is an unrelated item that must not
      // receive this relationship.
      const [other] = await driver.query<{ id: number }>(
        `SELECT id FROM ${otherTable} WHERE id = ? AND NOT EXISTS (SELECT 1 FROM trash_items WHERE entity_type = ? AND entity_id = ? AND ${NOT_A_CONFLICT_COPY})`,
        [otherId, otherType, otherId],
      );
      if (other) {
        statements.push({
          sql: `INSERT OR IGNORE INTO links (kind, type_a, id_a, type_b, id_b, created_at) SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM ${LINK_ENTITY_TABLES[link.type_a]} WHERE id = ?) AND EXISTS (SELECT 1 FROM ${LINK_ENTITY_TABLES[link.type_b]} WHERE id = ?)`,
          params: [
            normalizedLink.kind,
            normalizedLink.type_a,
            normalizedLink.id_a,
            normalizedLink.type_b,
            normalizedLink.id_b,
            link.created_at,
            endpointA,
            endpointB,
          ],
        });
        continue;
      }

      const [otherTrash] = await driver.query<TrashItemRow>(
        `SELECT * FROM trash_items WHERE entity_type = ? AND entity_id = ? AND id <> ? AND ${NOT_A_CONFLICT_COPY} ORDER BY id DESC LIMIT 1`,
        [otherType, otherId, trashId],
      );
      if (otherTrash) {
        const otherSnapshot = asSnapshot(otherTrash.snapshot);
        // M1: the endpoint still in Trash holds this relationship snapshotted
        // under OUR old number. Remap it to the restored id, replacing the
        // stale entry: when this endpoint is restored later it would otherwise
        // rebuild the link against whatever reused that number — or fail, if
        // the number now belongs to no row at all.
        const theirs = `${otherType}:${otherId}`;
        const ours = new Set([`${type}:${sourceId}`, `${type}:${rootId}`]);
        const stalePair = (candidate: LinkRow) => {
          if (candidate.kind !== normalizedLink.kind) return false;
          const a = `${candidate.type_a}:${candidate.id_a}`;
          const b = `${candidate.type_b}:${candidate.id_b}`;
          return (ours.has(a) && b === theirs) || (ours.has(b) && a === theirs);
        };
        const links = otherSnapshot.links.filter(
          (candidate) => !stalePair(candidate),
        );
        const recorded = links.some(
          (candidate) =>
            candidate.kind === normalizedLink.kind &&
            candidate.type_a === normalizedLink.type_a &&
            candidate.id_a === normalizedLink.id_a &&
            candidate.type_b === normalizedLink.type_b &&
            candidate.id_b === normalizedLink.id_b,
        );
        if (!recorded) links.push(normalizedLink);
        const snapshot = JSON.stringify({ ...otherSnapshot, links });
        if (snapshot !== otherTrash.snapshot) {
          statements.push({
            sql: "UPDATE trash_items SET snapshot = ? WHERE id = ?",
            params: [snapshot, otherTrash.id],
          });
        }
        continue;
      }
      throw new RefusalError("refusal.trashRelatedGone");
    }

    // M1: this item came back under a NEW number, and snapshots taken BEFORE
    // it was trashed still pair it with the old one. A trash row is only
    // created while its entity is live, so `id < trashId` snapshots could only
    // have captured that number while it belonged to THIS row — the newer
    // snapshots (higher trash id) describe whatever reused the number and are
    // left alone. Rewrite the old pairings to the restored id, or the later
    // restore of that endpoint would attach the relationship to the reuse.
    // M1's remapping is about the entity that MOVED: it rewrites older
    // snapshots that still pair the old id with the restored one. A conflict
    // copy never moved — `sourceId` still belongs to the winner, which was not
    // restored — so rewriting those pairings would point them at a new record
    // the relationship never described.
    if (!conflict && rootId !== sourceId) {
      const otherClaims = await driver.query<{ id: number }>(
        `SELECT id FROM trash_items WHERE entity_type = ? AND entity_id = ? AND id <> ? AND ${NOT_A_CONFLICT_COPY}`,
        [type, sourceId, trashId],
      );
      if (!otherClaims.length) {
        const referencing = await driver.query<TrashItemRow>(
          `SELECT * FROM trash_items WHERE id < ? AND EXISTS (SELECT 1 FROM json_each(trash_items.snapshot, '$.links') AS ref WHERE (json_extract(ref.value, '$.type_a') = ? AND json_extract(ref.value, '$.id_a') = ?) OR (json_extract(ref.value, '$.type_b') = ? AND json_extract(ref.value, '$.id_b') = ?))`,
          [trashId, type, sourceId, type, sourceId],
        );
        for (const row of referencing) {
          const older = asSnapshot(row.snapshot);
          let remapped = false;
          const links = older.links.map((candidate) => {
            const ownsA =
              candidate.type_a === type && candidate.id_a === sourceId;
            const ownsB =
              candidate.type_b === type && candidate.id_b === sourceId;
            if (!ownsA && !ownsB) return candidate;
            remapped = true;
            const [first, second] = canonicalPair(
              { type: candidate.type_a, id: ownsA ? rootId : candidate.id_a },
              { type: candidate.type_b, id: ownsB ? rootId : candidate.id_b },
            );
            return {
              ...candidate,
              type_a: first.type,
              id_a: first.id,
              type_b: second.type,
              id_b: second.id,
            };
          });
          if (remapped) {
            statements.push({
              sql: "UPDATE trash_items SET snapshot = ? WHERE id = ?",
              params: [JSON.stringify({ ...older, links }), row.id],
            });
          }
        }
      }
    }

    // §5.3/§6.1: a restore is a resurrection, and it records as one — a
    // create-kind op under the SAME uid whose fresh stamp outranks the
    // tombstone the delete left, so a peer that applied the delete brings the
    // record back instead of keeping it dead. A conflict copy came back under
    // a NEW uid above, so it records that new record's create (§13.2).
    // Purge records nothing: the delete was recorded when the row was trashed.
    statements.push(...(await restoreOpStatements(type, restored)));

    statements.push({
      sql: "DELETE FROM trash_items WHERE id = ?",
      params: [trashId],
    });
    await driver.batch(statements);
    try {
      await purgeUnlocked();
    } catch {
      // Restore is committed; a failed maintenance pass is retried on next load.
    }
  }

  async function removePermanentlyUnlocked(trashId: number): Promise<void> {
    const [item] = await driver.query<TrashItemRow>(
      "SELECT * FROM trash_items WHERE id = ?",
      [trashId],
    );
    if (!item) return;
    validateTrashPayload([item]);
    await removeTrashRows([item]);
  }

  /**
   * D1 (Batch 12): Gallery owns its photos. Dropping a Trash row — permanent
   * delete or retention purge — never touches photo rows or files: the photo
   * survives as "Not linked to anything yet", which the Gallery UI already
   * treats as a legitimate state. With no photo GC on this path there is no
   * check-then-unlink race against a concurrent Gallery save (M3), so this
   * deliberately does NOT coordinate a save: the GC it would coordinate no
   * longer exists. Deleting a photo remains an explicit Gallery action, and
   * gallery.ts deletePhoto keeps its guard for snapshots that still name it.
   */
  async function removeTrashRows(items: TrashItemRow[]): Promise<void> {
    const trashIds = items.map((item) => item.id);
    // Narrow projection on purpose: the link bookkeeping below needs the
    // entity key and the snapshot, and nothing else in the row.
    const remainingItems = await driver.query<{
      id: number;
      entity_type: TrashEntityType;
      entity_id: number;
      snapshot: string;
    }>(
      `SELECT id, entity_type, entity_id, snapshot FROM trash_items WHERE id NOT IN (${trashIds.map(() => "?").join(", ")})`,
      trashIds,
    );
    const remainingByEntity = new Set(
      remainingItems.map((item) => `${item.entity_type}:${item.entity_id}`),
    );
    const permanentlyRemoved = new Set(
      items
        .filter(
          (item) =>
            !remainingByEntity.has(`${item.entity_type}:${item.entity_id}`),
        )
        .map((item) => `${item.entity_type}:${item.entity_id}`),
    );
    const snapshotUpdates: BatchStatement[] = [];
    for (const item of remainingItems) {
      const snapshot = asSnapshot(item.snapshot);
      const links = snapshot.links.filter(
        (link) =>
          !permanentlyRemoved.has(`${link.type_a}:${link.id_a}`) &&
          !permanentlyRemoved.has(`${link.type_b}:${link.id_b}`),
      );
      if (links.length !== snapshot.links.length) {
        snapshotUpdates.push({
          sql: "UPDATE trash_items SET snapshot = ? WHERE id = ?",
          params: [JSON.stringify({ ...snapshot, links }), item.id],
        });
      }
    }
    // A note's version history goes with it (schema v26): once the note is
    // gone for good, its uid will never be that record again, so the snapshots
    // are bytes nobody can reach. Purge and permanent delete share this path,
    // so a retention expiry forgets the history too.
    const noteUids = items
      .filter((item) => item.entity_type === "note")
      .map((item) => asSnapshot(item.snapshot).entity.uid)
      .filter(
        (uid): uid is string => typeof uid === "string" && uid.length > 0,
      );
    const statements: BatchStatement[] = [
      ...snapshotUpdates,
      ...noteUids.map((uid) => ({
        sql: "DELETE FROM note_versions WHERE note_uid = ?",
        params: [uid],
      })),
      ...items.map((item) => ({
        sql: "DELETE FROM trash_items WHERE id = ?",
        params: [item.id],
      })),
    ];
    if (statements.length) await driver.batch(statements);
  }

  async function purgeUnlocked(today = todayLocal()): Promise<number> {
    // Decide the policy from the small columns only. This runs on every
    // workspace load (and after every restore), and it used to pull every
    // snapshot through IPC and JSON-parse each one just to discover that
    // nothing had expired. The usual answer is "no
    // rows to purge", which now touches no snapshot at all.
    const policy = await driver.query<{ id: number; deleted_at: string }>(
      "SELECT id, deleted_at FROM trash_items ORDER BY deleted_at DESC, id DESC",
    );
    const cutoff = addDays(today, -TRASH_RETENTION_DAYS);
    const expired = policy.filter((item) => item.deleted_at <= cutoff);
    const overflow = policy.slice(TRASH_MAX_ITEMS);
    const ids = [...new Set([...expired, ...overflow].map((item) => item.id))];
    if (!ids.length) return 0;
    const placeholders = ids.map(() => "?").join(", ");
    const rows = await driver.query<TrashItemRow>(
      `SELECT * FROM trash_items WHERE id IN (${placeholders})`,
      ids,
    );
    if (!rows.length) return 0;
    validateTrashPayload(rows);
    await removeTrashRows(rows);
    return rows.length;
  }

  async function purgeForReset(): Promise<void> {
    await driver.execute("DELETE FROM trash_items");
  }

  // The exported surface takes the lock; see the mutex's comment above.
  return {
    /**
     * Run a multi-step operation under the Trash lock. `locked.trashEntity`
     * appends its extra statements to the same trash batch, which lets a
     * caller commit related edits and the move to Trash as one transaction.
     */
    withLock: <T>(
      work: (locked: {
        trashEntity: (
          type: TrashEntityType,
          id: number,
          extraStatements?: readonly BatchStatement[],
        ) => Promise<void>;
        trashEntities: (
          type: TrashEntityType,
          ids: readonly number[],
          extraStatements?: readonly BatchStatement[],
        ) => Promise<void>;
      }) => Promise<T>,
    ) =>
      mutex.withLock("trash", () =>
        work({
          trashEntity: (type, id, extraStatements = []) =>
            trashEntityUnlocked(type, id, extraStatements),
          trashEntities: (type, ids, extraStatements = []) =>
            trashEntitiesUnlocked(type, ids, extraStatements),
        }),
      ),
    trashEntity: (
      type: TrashEntityType,
      id: number,
      extraStatements: readonly BatchStatement[] = [],
    ) =>
      mutex.withLock("trash", () =>
        trashEntityUnlocked(type, id, extraStatements),
      ),
    list,
    count,
    restore: (trashId: number) =>
      mutex.withLock("trash", () => restoreUnlocked(trashId)),
    restoreAll: () =>
      mutex.withLock("trash", async () => {
        const rows = await driver.query<{ id: number }>(
          "SELECT id FROM trash_items ORDER BY deleted_at DESC, id DESC",
        );
        for (const row of rows) await restoreUnlocked(row.id);
      }),
    removePermanently: (trashId: number) =>
      mutex.withLock("trash", () => removePermanentlyUnlocked(trashId)),
    emptyAll: () =>
      mutex.withLock("trash", async () => {
        const rows = await driver.query<TrashItemRow>(
          "SELECT * FROM trash_items",
        );
        if (rows.length === 0) return;
        validateTrashPayload(rows);
        await removeTrashRows(rows);
      }),
    purge: (today?: string) =>
      mutex.withLock("trash", () => purgeUnlocked(today)),
    purgeForReset,
  };
}
