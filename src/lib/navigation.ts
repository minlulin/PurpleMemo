// Where the app shell can go, and what "go there" can mean.
//
// Two levels, deliberately. `PageKey` answers "which screen"; a focused
// row answers "which screen, and which exact row in it" — the difference
// between a dashboard button that opens Tasks and a relationship click
// that opens the one task.
//
// The shell holds these as separate state (J8): `page` plus a `focus`
// entity, where a plain page switch clears the focus and opening an entity
// sets both. `<main>` is keyed by page and remounts the whole subtree on
// every navigation, so the focus lives in the shell, not in a page — an
// intent kept inside a page would be gone before the page could read it.

import type { LinkableEntity, LinkableEntityType } from "./types.ts";

/** Pages addressable by the app shell and cross-feature links. */
export type PageKey =
  | "dashboard"
  | "inbox"
  | "notes"
  | "journal"
  | "calendar"
  | "budget"
  | "business"
  | "loans"
  | "habits"
  | "health"
  | "tasks"
  | "shopping"
  | "contacts"
  | "memories"
  | "trash"
  | "gallery"
  | "vault"
  | "exports"
  | "more"
  | "settings"
  // Phone-only: the water goal setup page (water settings never sync, so this
  // installation needs its own surface). Desktop reaches the same settings
  // through a section on its Settings page, never through this route.
  | "water";

/** Which page shows which kind of entity. The whole map, in one place. */
export const ENTITY_PAGE: Record<LinkableEntityType, PageKey> = {
  note: "notes",
  task: "tasks",
  contact: "contacts",
};

/**
 * The row a page should select, or null.
 *
 * `type` is the page's own entity kind, so a focus for a task never
 * selects note 7 — the two pages both take an `id`, and nothing else
 * distinguishes them. An id that could not name a real row (0, negative,
 * fractional, `NaN`) selects nothing rather than handing the page a target
 * its list cannot contain.
 */
export function focusedRowFor(
  focus: LinkableEntity | null,
  type: LinkableEntityType,
): number | null {
  if (focus === null || focus.type !== type) return null;
  return Number.isSafeInteger(focus.id) && focus.id > 0 ? focus.id : null;
}

/**
 * Page-level back/forward history for the shell (Ctrl/Cmd+[ and ]).
 *
 * Pages only, deliberately: a focus intent (which exact row) is not history,
 * so stepping back lands on the page the way the sidebar would — plain, with
 * no row selected. The shell owns one of these beside `page`; every ordinary
 * page change records the page being left, and a step moves the current page
 * onto the opposite stack. Pure and immutable, so the shell can hold it in a
 * ref and the rules are testable without mounting the shell.
 */
export interface PageHistory {
  /** Pages behind the current one, oldest first. */
  back: readonly PageKey[];
  /** Pages ahead of the current one, nearest first. */
  forward: readonly PageKey[];
}

export const EMPTY_PAGE_HISTORY: PageHistory = { back: [], forward: [] };

/** How many pages back the shell remembers; older ones fall off. */
const PAGE_HISTORY_LIMIT = 50;

/**
 * Record an ordinary move from one page to another. Moving to the page
 * already showing records nothing (a sidebar press on the current section is
 * not a visit), and any fresh move clears the forward stack — the way every
 * browser's history behaves.
 */
export function recordPageVisit(
  history: PageHistory,
  from: PageKey,
  to: PageKey,
): PageHistory {
  if (from === to) return history;
  return {
    back: [...history.back, from].slice(-PAGE_HISTORY_LIMIT),
    forward: [],
  };
}

/** One back/forward step: the history after it, and the page to show. */
export interface PageHistoryStep {
  history: PageHistory;
  page: PageKey;
}

/** Step back one page; null when there is nowhere behind. */
export function pageHistoryBack(
  history: PageHistory,
  current: PageKey,
): PageHistoryStep | null {
  const page = history.back[history.back.length - 1];
  if (page === undefined) return null;
  return {
    history: {
      back: history.back.slice(0, -1),
      forward: [current, ...history.forward],
    },
    page,
  };
}

/** Step forward one page; null when there is nowhere ahead. */
export function pageHistoryForward(
  history: PageHistory,
  current: PageKey,
): PageHistoryStep | null {
  const page = history.forward[0];
  if (page === undefined) return null;
  return {
    history: {
      back: [...history.back, current].slice(-PAGE_HISTORY_LIMIT),
      forward: history.forward.slice(1),
    },
    page,
  };
}
