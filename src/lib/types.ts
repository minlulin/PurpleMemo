// Row/domain types for the 37-table schema — the 38th, `notes_fts`, is the
// trigger-maintained FTS index. The six device-local sync-storage tables added
// in SCHEMA_VERSION 8 (`sync_*`: outbox, tombstones, peers, device identity)
// are typed where they are read, in `sync/store.ts`, and are never in a backup
// payload. Every other table in that schema
// has a `*Row` here, including the two ledger tables, `settings` and
// `trash_items`. Money is integer cents
// everywhere; dates are local `yyyy-mm-dd` strings unless the field says
// otherwise — `ReminderRow.remind_at` is `yyyy-mm-ddTHH:mm` and
// `ContactRow.birthday` is `yyyy-mm-dd` or yearless `mm-dd`. Domain objects
// mirror rows — major units appear only at display/parse edges.

import type { MessageKey } from "./i18n.ts";

/**
 * Cross-device identity (docs/ANDROID_DESIGN.md, "Cross-device UID contract").
 * Every synced table has this column and every creation path mints one; it is
 * optional on the row types because a projection with an explicit column list
 * (`listNotes`, the title picker) does not select it, and fixtures written
 * before schema v7 carry none.
 */
interface SyncedRow {
  uid?: string | null;
}

export interface CollectionRow extends SyncedRow {
  id: number;
  name: string;
  created_at: string;
}

export interface NoteRow extends SyncedRow {
  id: number;
  title: string;
  content: string;
  tags: string; // comma-separated
  collection_id: number | null;
  pinned: number; // 0 | 1
  archived: number; // 0 | 1
  created_at: string;
  updated_at: string;
}

/**
 * The `"title"` projection (`listNoteTitles`): SQL selects only `id, title`,
 * so the other seven `NoteRow` columns are ABSENT at runtime — reading
 * `row.content` off one is a `TypeError`. Typed separately so the compiler
 * refuses exactly that (J1).
 */
export type NoteTitleRow = Pick<NoteRow, "id" | "title">;

/**
 * The `"list"` projection (`listNotes`' default): every column, but `content`
 * is cut by SQL to a 200-character prefix — enough for the 140-char excerpt
 * every list view renders, never the stored body. Structurally a `NoteRow`
 * (the type system cannot express "truncated"), so this alias names the
 * contract instead: read a body through `getNote`, never off a list row (J1).
 */
export type NoteListRow = NoteRow;

/**
 * The narrow projection On This Day (Dashboard) reads off a note: its
 * identity, its title, a content preview cut in SQL and the day it was written.
 * Deliberately not a `NoteListRow` — that row carries `tags`, `collection_id`,
 * `pinned`, `archived` and `updated_at`, none of which the card renders, and a
 * projection that selects more than it shows is a query the reader pays for.
 */
export type OnThisDayNoteRow = Pick<
  NoteRow,
  "id" | "title" | "content" | "created_at"
>;

export interface JournalEntryRow {
  id: number;
  entry_date: string; // yyyy-mm-dd, UNIQUE — one entry per calendar day
  content: string;
  created_at: string;
  updated_at: string;
}

/** Where the money sits, in the plain words a person uses (schema v20). */
export type WalletKind = "cash" | "mobile" | "bank" | "other";

export interface WalletRow {
  id: number;
  name: string;
  /** Schema v20: cash, mobile money, bank or other. */
  kind: WalletKind;
  /** Schema v20: what the wallet held the day it was counted. */
  opening_balance_cents: number;
  created_at: string;
}

/**
 * One `transfers` row (schema v20): money out of one wallet and into another.
 *
 * `fee_cents` is what the cash-out cost; the fee itself is written as an
 * ordinary expense row in the sending wallet (that is what keeps the month's
 * expense total honest), and `fee_category_id` is the category that row names.
 */
export interface TransferRow {
  id: number;
  /** The record's cross-device identity, minted at creation. */
  uid: string | null;
  from_wallet_id: number;
  to_wallet_id: number;
  amount_cents: number;
  fee_cents: number;
  fee_category_id: number | null;
  transfer_date: string; // yyyy-mm-dd
  note: string;
  created_at: string;
}

export interface IncomeCategoryRow {
  id: number;
  name: string;
  created_at: string;
}

export interface ExpenseCategoryRow {
  id: number;
  name: string;
  created_at: string;
}

export interface ExpenseLimitRow {
  id: number;
  category_id: number;
  limit_cents: number;
}

export type RecurringFrequency = "weekly" | "monthly" | "quarterly" | "yearly";

export interface RecurringPaymentRow {
  id: number;
  title: string;
  amount_cents: number;
  category_id: number | null;
  wallet_id: number | null;
  frequency: RecurringFrequency;
  next_due_date: string;
  note: string;
  active: number; // 0 | 1
  created_at: string;
}

/**
 * One `category_targets` row (schema v23): what a category should cost.
 *
 * Exactly one shape per row: a monthly `target_cents`, or a goal-by-date
 * (`goal_cents` + `goal_date`) whose monthly amount is computed. `rollover`
 * carries the previous month's difference into this month's plan.
 */
export interface CategoryTargetRow {
  id: number;
  uid: string | null;
  category_id: number;
  target_cents: number | null;
  /** `0` | `1`: unspent adds to the plan, an overspend reduces it. */
  rollover: number;
  goal_cents: number | null;
  /** yyyy-mm-dd, NULL unless this row is a goal-by-date. */
  goal_date: string | null;
  /** yyyy-mm-dd the plan was written. */
  created_at: string;
}

/**
 * One `entry_rules` row (schema v22): a phrase and where the form starts.
 *
 * A rule is a PREFILL, never a rewrite: it fires only while a new entry is
 * being filled in, and no existing entry is ever changed.
 */
export interface EntryRuleRow {
  id: number;
  uid: string | null;
  /** What the note must contain, already lowercased and trimmed. */
  match_text: string;
  category_id: number;
  /** The wallet to start at; NULL leaves the person's choice alone. */
  wallet_id: number | null;
  created_at: string;
}

/**
 * One `entry_splits` row (schema v22): a part of one expense.
 *
 * The parts of an entry sum to its `amount_cents`, and a category report
 * counts the parts in place of the entry.
 */
export interface EntrySplitRow {
  id: number;
  uid: string | null;
  entry_id: number;
  category_id: number;
  amount_cents: number;
  created_at: string;
}

/** How often a standing bill falls due (schema v21). */
export type ScheduleDayKind = "monthly" | "weekly";

/** What became of a schedule's draft (schema v21). */
export type ScheduleDraftStatus = "pending" | "approved" | "skipped";

/**
 * One `schedules` row (schema v21): a standing bill that DRAFTS.
 *
 * It is a definition, not money. A due cycle becomes a `schedule_drafts` row
 * the person approves, and approving writes an ordinary expense row (owner
 * decision D1: a schedule never posts money on its own).
 */
export interface ScheduleRow {
  id: number;
  /** The record's cross-device identity, minted at creation. */
  uid: string | null;
  name: string;
  amount_cents: number;
  category_id: number;
  wallet_id: number;
  note: string;
  day_kind: ScheduleDayKind;
  /** `1`–`31` for a monthly schedule; NULL for a weekly one. */
  day_of_month: number | null;
  /** ISO weekday (`1` = Monday … `7` = Sunday); NULL for a monthly one. */
  weekday: number | null;
  start_date: string; // yyyy-mm-dd
  end_date: string | null; // yyyy-mm-dd, NULL = never ends
  active: number; // 0 | 1
  /** The next cycle a draft is owed for; advanced as drafts are made. */
  next_due_date: string; // yyyy-mm-dd
  created_at: string;
}

/** One `schedule_drafts` row (schema v21): money owed and NOT yet written. */
export interface ScheduleDraftRow {
  id: number;
  uid: string | null;
  schedule_id: number;
  /** The cycle this draft is for — the day the money was owed. */
  due_date: string; // yyyy-mm-dd
  amount_cents: number;
  category_id: number;
  wallet_id: number;
  note: string;
  status: ScheduleDraftStatus;
  /** The expense row an approval wrote; NULL until then. */
  entry_uid: string | null;
  created_at: string;
}

export interface ShopRow {
  id: number;
  /** Cross-device identity (§1.1); NULL only on a pre-v7 row. */
  uid: string | null;
  name: string;
  phone: string;
  address: string;
  notes: string;
  created_at: string;
}

export type JobStatus = "open" | "paid";

export interface JobRow {
  id: number;
  /** Cross-device identity (§1.1); NULL only on a pre-v7 row. */
  uid: string | null;
  title: string;
  shop_id: number | null;
  total_cents: number;
  paid_cents: number;
  job_date: string;
  warranty_days: number | null;
  status: JobStatus;
  note: string;
  created_at: string;
}

export interface PayableRow {
  id: number;
  title: string;
  amount_cents: number;
  shop_id: number | null;
  due_date: string | null;
  paid: number; // 0 | 1
  note: string;
  created_at: string;
}

export type LoanDirection = "lent" | "borrowed";
export type LoanState = "open" | "partial" | "overdue" | "closed";

export interface LoanRow {
  id: number;
  /** Cross-device identity (§1.1); NULL only on a pre-v7 row. */
  uid: string | null;
  counterparty: string;
  direction: LoanDirection;
  amount_cents: number;
  repaid_cents: number;
  due_date: string | null;
  note: string;
  created_at: string;
}

export interface ShoppingListRow extends SyncedRow {
  id: number;
  name: string;
  created_at: string;
}

export interface ShoppingItemRow extends SyncedRow {
  id: number;
  list_id: number;
  text: string;
  done: number; // 0 | 1
  sort_order: number;
}

export interface HabitRow extends SyncedRow {
  id: number;
  name: string;
  created_at: string;
  /** Schema v17: how often a check-in is asked for (`lib/habits.ts`). */
  schedule_kind: "daily" | "weekdays" | "weekly";
  /** ISO weekdays (`1` = Monday … `7` = Sunday), comma separated. */
  schedule_days: string;
  /** Check-ins per week for a `weekly` habit; NULL for the other kinds. */
  weekly_target: number | null;
  /** A measurable habit's target per check-in; 0 means not measurable. */
  target_amount: number;
}

export interface HabitLogRow extends SyncedRow {
  id: number;
  habit_id: number;
  log_date: string;
  done: number; // 0 | 1 — 0 on a skipped day too, never a check-in
  /** Schema v17: 1 marks the scheduled day skipped (sick, travel). */
  skipped: number; // 0 | 1
  /** Schema v17: the measurable check-in's amount; 0 for a plain "done". */
  amount: number;
}

/**
 * One drink (schema v15). `uid` is the record's identity — the table has no
 * surrogate local id, because nothing refers to a drink by row number.
 */
export interface WaterLogRow {
  uid: string;
  amount_ml: number;
  logged_at: string;
  created_at: string;
}

/** One `mood_logs` row: a day's check-in (schema v24, `lib/health.ts`). */
export interface MoodLogRow {
  uid: string;
  /** Local day, `yyyy-MM-dd`. One check-in per day is the writer's rule. */
  log_date: string;
  mood: number;
  energy: number;
  sleep_hours: number;
  /** Comma-separated `lib/health.ts` activity ids. */
  activities: string;
  /** 0 | 1: whether the check-in shows beside the day's journal entry. */
  show_in_journal: number;
  created_at: string;
  updated_at: string;
}

/** One `medications` row: a medicine and the times it is taken. */
export interface MedicationRow {
  uid: string;
  name: string;
  dose: string;
  /** Comma-separated local `HH:mm` times, ascending. */
  times: string;
  /** Local `yyyy-MM-dd`, `''` for open. */
  start_date: string;
  end_date: string;
  notes: string;
  created_at: string;
  updated_at: string;
}

/** One `medication_doses` row: an answer to one scheduled slot. */
export interface MedicationDoseRow {
  uid: string;
  medication_uid: string;
  /** Local `yyyy-MM-ddTHH:mm`, the slot's own instant. */
  due_at: string;
  status: "taken" | "missed" | "snoozed";
  /** Where a snooze moved the slot to, or null. */
  snoozed_to: string | null;
  /** Snoozes recorded for this slot; one is the ceiling. */
  snoozes: number;
  created_at: string;
  updated_at: string;
}

/** One `health_logs` row: a symptom, sick day, clinic visit or weight. */
export interface HealthLogRow {
  uid: string;
  log_date: string;
  kind: "symptom" | "sick_day" | "clinic" | "weight";
  note: string;
  /** Kilograms for `weight`; null for the other kinds. */
  value: number | null;
  created_at: string;
}

export interface TaskRow extends SyncedRow {
  id: number;
  title: string;
  due_date: string | null;
  done: number; // 0 | 1
  repeat: "none" | "daily" | "weekly" | "monthly";
  note: string;
  created_at: string;
}

/** What a quick-capture row can become. */
export type InboxTarget = "note" | "task" | "journal" | "expense";

export type InboxStatus = "open" | "converted" | "archived";

/**
 * One captured memo.
 *
 * `converted_type` / `converted_id` are HISTORICAL, not a live link: they
 * record which row this capture produced, so a retry answers with that row
 * instead of creating a second one, and an audit can trace the capture. They
 * survive the target being deleted, which is why the table carries no foreign
 * key — the page shows such a target as unavailable rather than reconverting.
 */
export interface InboxRow {
  id: number;
  /** Schema v18: the record's cross-device identity. */
  uid: string | null;
  body: string;
  status: InboxStatus;
  converted_type: InboxTarget | null;
  converted_id: number | null;
  created_at: string;
}

/**
 * What a relationship may connect.
 *
 * Deliberately NOT `PhotoRefEntity`: photos keep their own relationship system
 * (`photo_refs`, with real foreign keys and cascade), and a second, overlapping
 * representation for them is exactly what this phase must not create.
 */
export type LinkableEntityType = "note" | "task" | "contact";

/** One end of a relationship. Both ends are always full keys, never bare ids. */
export interface LinkableEntity {
  type: LinkableEntityType;
  id: number;
}

export interface LinkRow {
  id: number;
  kind: "related";
  type_a: LinkableEntityType;
  id_a: number;
  type_b: LinkableEntityType;
  id_b: number;
  created_at: string;
}

/**
 * What a page shows for one relationship: the other end, a label to click, and
 * enough state to disambiguate two rows with the same title.
 */
export interface RelatedItem {
  entity: LinkableEntity;
  /**
   * The row's own title/name. Empty when `labelKey` carries the fallback
   * (untitled/unnamed) and when `gone` — no hardcoded English label ever
   * reaches the UI.
   */
  label: string;
  /** Fallback label key for a row with no title/name, else null. */
  labelKey: MessageKey | null;
  /**
   * State disambiguator key (`search.state.archived` / `search.state.done`),
   * or null when the row is plainly live.
   */
  detailKey: MessageKey | null;
  /**
   * The other end no longer exists. The relationship stays — deleting a target
   * must not silently retarget or invent one — and the UI says so, rendering
   * `links.unavailable` itself; the repo supplies no label for a gone row.
   */
  gone: boolean;
}

export interface ReminderRow extends SyncedRow {
  id: number;
  title: string;
  remind_at: string; // local `yyyy-mm-ddTHH:mm`, not a date-only day
  repeat: "none" | "daily" | "weekly" | "monthly";
  note: string;
  fired: number; // 0 | 1
  created_at: string;
  /**
   * §13.1 Option A: the device that created the reminder, and so the only one
   * that arms it, notifies it and settles it. NULL is a legacy-local row from
   * before the column existed, which reads as this device's.
   */
  created_by_device_id?: string | null;
}

export type ContactChannelKind = "phone" | "email" | "other";

export interface ContactRow {
  id: number;
  name: string;
  address: string;
  birthday: string | null; // full date or month-day
  notes: string;
  created_at: string;
  /** Schema v16: imported from a vCard's ORG / TITLE / NICKNAME / PHOTO. */
  org: string;
  title: string;
  nickname: string;
  /** A `data:` URI or an http(s) URL; `""` when the contact has no photo. */
  photo: string;
}

export interface ContactChannelRow {
  id: number;
  contact_id: number;
  kind: ContactChannelKind;
  value: string;
  is_primary: number; // 0 | 1
  sort_order: number;
}

export interface ContactTagRow {
  id: number;
  contact_id: number;
  tag: string;
}

export interface MemoryRow {
  id: number;
  title: string;
  memory_date: string;
  note: string;
  created_at: string;
}

export interface PhotoRow {
  id: number;
  rel_path: string;
  sha256: string;
  ext: string;
  size_bytes: number;
  taken_date: string | null;
  note: string;
  created_at: string;
}

export type PhotoRefEntity = "note" | "memory" | "job";

export interface PhotoRefRow {
  id: number;
  photo_id: number;
  entity_type: PhotoRefEntity;
  entity_id: number;
}

export interface VaultItemRow {
  id: number;
  /**
   * The row's cross-device identity (§1.1). NULL only for a row written before
   * the column existed — such a row cannot be named by an op until an edit
   * gives it one.
   */
  uid: string | null;
  title: string;
  ciphertext: string; // base64 AES-256-GCM
  salt: string; // base64, vault-password salt
  iv: string; // base64, per-item IV
  created_at: string;
  updated_at: string;
}

/**
 * One `expense_entries` row. The two ledger tables (`income_entries` and
 * `expense_entries`) have identical columns by design; they are separate
 * tables so a category id can never be read against the wrong category list.
 */
export interface ExpenseEntryRow {
  id: number;
  amount_cents: number;
  category_id: number;
  wallet_id: number;
  entry_date: string; // yyyy-mm-dd
  note: string;
  created_at: string;
}

/** One `settings` row. `value` is TEXT NOT NULL — see the import canary. */
export interface SettingRow {
  key: string;
  value: string;
}

/**
 * Entity types Trash can hold — the `trash_items.entity_type` CHECK list.
 *
 * The two shopping types are schema v10's addition (§13.2): a conflict loser
 * from a mutable Shopping record archives like a note's or a task's. Ordinary
 * shopping deletes still do not go to Trash — no Shopping screen calls them.
 */
export type TrashEntityType =
  | "note"
  | "task"
  | "contact"
  | "memory"
  | "journal_entry"
  | "shopping_list"
  | "shopping_item"
  // Schema v28 (FixWave Session 1): trace copies for dropped money-row ops,
  // split drops and cascaded money children.
  | "wallet"
  | "income_category"
  | "expense_category"
  | "income_entry"
  | "expense_entry"
  | "transfer"
  | "schedule"
  | "schedule_draft"
  | "entry_rule"
  | "entry_split"
  | "category_target"
  | "shop"
  | "job"
  | "job_payment"
  | "loan"
  | "loan_repayment";

/** One `trash_items` row. `snapshot` is JSON text. */
export interface TrashItemRow {
  id: number;
  entity_type: TrashEntityType;
  entity_id: number;
  snapshot: string;
  deleted_at: string;
  created_at: string;
}
