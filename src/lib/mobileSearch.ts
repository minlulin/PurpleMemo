// The phone's search allowlist: Gallery and Contacts are desktop-only; Journal
// and Memories have phone-local screens but stay outside the phone search
// allowlist. No mobile search may show the data of an excluded entity.
//
// The desktop search contract already refuses the vault, settings, photos and
// money, but it *includes* contacts, journal entries, memories, jobs, payables,
// loans and shopping items — all legitimate on the desktop. The phone is
// narrower by design, so it does not filter results after the fact: it tells
// the engine which entities to query, which means an excluded table is never
// read at all. Filtering afterwards would still have put the rows on the IPC
// wire, and a filter is one refactor away from being dropped.

import type { DataDriver } from "../data/driver.ts";
import {
  globalSearch,
  type SearchGroup,
  type SearchOptions,
} from "./globalSearch.ts";

/**
 * The only entities the phone may search.
 *
 * Notes, Tasks, Jobs, Loans and Shopping items — the desktop entities that
 * have a mobile screen to open. Contacts stay excluded because they have no
 * phone surface; journal and memories have phone-local screens now but remain
 * outside this allowlist; the vault is never searchable.
 */
export const MOBILE_SEARCH_TYPES = [
  "note",
  "task",
  "job",
  "loan",
  "shopping_item",
] as const;

/** True when a result type may be shown on the phone. */
export function isMobileSearchType(
  type: string,
): type is (typeof MOBILE_SEARCH_TYPES)[number] {
  return (MOBILE_SEARCH_TYPES as readonly string[]).includes(type);
}

/**
 * Search, scoped to the phone's allowlist.
 *
 * A caller may narrow the set to one or two allowlisted types (a saved filter
 * that says `note` should search notes only), but it can never widen it: the
 * requested types are intersected with {@link MOBILE_SEARCH_TYPES}. An
 * unrecognised type therefore searches nothing rather than reading a table the
 * phone may not see.
 */
export function mobileSearch(
  driver: DataDriver,
  input: string,
  options: Omit<SearchOptions, "types"> & { types?: readonly string[] } = {},
): Promise<SearchGroup[]> {
  const allowed =
    options.types === undefined
      ? [...MOBILE_SEARCH_TYPES]
      : options.types.filter(isMobileSearchType);
  // An empty list means "every type" to `globalSearch`, which would widen the
  // allowlist. A caller asking only for desktop types gets no rows at all.
  if (allowed.length === 0) return Promise.resolve([]);
  return globalSearch(driver, input, {
    ...options,
    types: [...allowed],
  });
}
