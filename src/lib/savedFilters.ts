// Saved searches (schema v19, owner decision D1): a small synced table.
//
// A saved filter is the dialog's whole state — the text (operators included),
// the entity type, the two date bounds and the inactive switch — under a name.
// The row is a synced record like a drink: `uid` is its identity and every
// write carries its outbox statement in the same batch (sync §6.1).

import type { DataDriver } from "../data/driver.ts";
import { localISODateTime } from "./dates.ts";
import { RefusalError } from "./refusal.ts";
import type { SearchEntitySpec } from "./searchContract.ts";
import { deleteStatements, outboxStatements } from "./sync/store.ts";
import { newUid } from "./uid.ts";

/** The entity filter the dialog stores; `all` means every contract type. */
export const SAVED_FILTER_TYPES = [
  "all",
  "note",
  "task",
  "contact",
  "journal",
  "memory",
  "job",
  "payable",
  "loan",
  "shopping_item",
] as const satisfies readonly (SearchEntitySpec["type"] | "all")[];

export type SavedFilterType = (typeof SAVED_FILTER_TYPES)[number];

/** The longest name the form accepts; a chip has to stay readable. */
export const MAX_SAVED_FILTER_NAME = 80;

/** A row as SQLite stores it. */
export interface SavedFilterRow {
  uid: string;
  name: string;
  query: string;
  entity_type: string;
  since: string;
  until: string;
  include_inactive: number;
  created_at: string;
  updated_at: string;
}

/** The shape the UI reads and writes. */
export interface SavedFilter {
  uid: string;
  name: string;
  query: string;
  entityType: SavedFilterType;
  since: string;
  until: string;
  includeInactive: boolean;
}

export interface SavedFilterInput {
  name: string;
  query: string;
  entityType: SavedFilterType;
  since: string;
  until: string;
  includeInactive: boolean;
}

/**
 * Validate and normalize what the form submits.
 *
 * The name is trimmed and its runs of whitespace collapsed, because a name of
 * spaces is not a name and two spaces read as one. The query is trimmed but
 * otherwise kept verbatim: its operators are the user's own words. The date
 * bounds are validated by the search dialog before they reach here; this layer
 * only refuses a reversed pair, which can never match anything.
 */
export function normalizeSavedFilter(
  input: SavedFilterInput,
): SavedFilterInput {
  const name = normalizeSavedFilterName(input.name);
  const query = input.query.trim();
  if (query.length === 0) {
    throw new RefusalError("refusal.searchNeedsQuery");
  }
  const entityType = SAVED_FILTER_TYPES.includes(input.entityType)
    ? input.entityType
    : "all";
  if (input.since !== "" && input.until !== "" && input.since > input.until) {
    throw new RefusalError("refusal.searchDateOrder");
  }
  return {
    name,
    query,
    entityType,
    since: input.since,
    until: input.until,
    includeInactive: input.includeInactive,
  };
}

/** Trim, collapse whitespace and enforce the length the form promises. */
export function normalizeSavedFilterName(name: string): string {
  const clean = name.replace(/\s+/g, " ").trim();
  if (clean.length === 0) {
    throw new RefusalError("refusal.searchNeedsName");
  }
  if (clean.length > MAX_SAVED_FILTER_NAME) {
    throw new RefusalError("refusal.searchNameTooLong", {
      max: MAX_SAVED_FILTER_NAME,
    });
  }
  return clean;
}

/** A stored row as the UI reads it. An unknown type reads as `all`. */
export function savedFilterFromRow(row: SavedFilterRow): SavedFilter {
  const entityType = SAVED_FILTER_TYPES.includes(
    row.entity_type as SavedFilterType,
  )
    ? (row.entity_type as SavedFilterType)
    : "all";
  return {
    uid: row.uid,
    name: row.name,
    query: row.query,
    entityType,
    since: row.since,
    until: row.until,
    includeInactive: row.include_inactive === 1,
  };
}

/** The columns a snapshot carries, in the order the table declares them. */
const ROW_COLUMNS =
  "uid, name, query, entity_type, since, until, include_inactive, created_at, updated_at";

export function createSavedFiltersRepo(driver: DataDriver) {
  return {
    /** Every saved search, by name; a name tie falls back to the uid. */
    async list(): Promise<SavedFilter[]> {
      const rows = await driver.query<SavedFilterRow>(
        `SELECT ${ROW_COLUMNS} FROM saved_filters
          ORDER BY name COLLATE NOCASE, uid`,
      );
      return rows.map(savedFilterFromRow);
    },

    async create(input: SavedFilterInput): Promise<string> {
      const clean = normalizeSavedFilter(input);
      const uid = newUid();
      const now = localISODateTime(new Date());
      const fields = {
        name: clean.name,
        query: clean.query,
        entity_type: clean.entityType,
        since: clean.since,
        until: clean.until,
        include_inactive: clean.includeInactive ? 1 : 0,
        created_at: now,
        updated_at: now,
      };
      await driver.batch([
        {
          sql: `INSERT INTO saved_filters (${ROW_COLUMNS})
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          params: [
            uid,
            fields.name,
            fields.query,
            fields.entity_type,
            fields.since,
            fields.until,
            fields.include_inactive,
            fields.created_at,
            fields.updated_at,
          ],
        },
        ...outboxStatements([
          { table: "saved_filters", uid, kind: "create", fields },
        ]),
      ]);
      return uid;
    },

    /** Rename one saved search; the query and bounds stay as they were. */
    async rename(uid: string, name: string): Promise<void> {
      const clean = normalizeSavedFilterName(name);
      const now = localISODateTime(new Date());
      await driver.batch([
        {
          sql: "UPDATE saved_filters SET name = ?, updated_at = ? WHERE uid = ?",
          params: [clean, now, uid],
        },
        ...outboxStatements([
          {
            table: "saved_filters",
            uid,
            kind: "update",
            fields: { name: clean, updated_at: now },
          },
        ]),
      ]);
    },

    async remove(uid: string): Promise<void> {
      await driver.batch([
        { sql: "DELETE FROM saved_filters WHERE uid = ?", params: [uid] },
        ...deleteStatements([{ table: "saved_filters", uid }]),
      ]);
    },
  };
}
