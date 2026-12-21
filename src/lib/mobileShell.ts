// The mobile shell's rules, kept out of the React tree so they can be pinned by
// tests: which five tabs exist, what lives behind "More", what a back press
// means, which sections exist at all, the FAB's create-only actions, and how
// long a backgrounded session stays unlocked.
//
// Nothing here touches the DOM or Tauri. `MobileShell.tsx` is the wiring; this
// is the contract (docs/ANDROID_DESIGN.md §4 and decision 6).

import type { SearchResult } from "./globalSearch.ts";
import type { MessageKey } from "./i18n.ts";
import type { PageKey } from "./navigation.ts";

/** The five bottom tabs, in order. `dashboard` is the landing page. */
export type MobileTabKey =
  | "dashboard"
  | "tasks"
  | "budget"
  | "shopping"
  | "more";

export interface MobileTab {
  key: MobileTabKey;
  label: MessageKey;
}

export const MOBILE_TABS: readonly MobileTab[] = [
  { key: "dashboard", label: "nav.dashboard" },
  { key: "tasks", label: "nav.tasks" },
  { key: "budget", label: "nav.budget" },
  { key: "shopping", label: "nav.shopping" },
  { key: "more", label: "mobile.moreTab" },
];

/**
 * The sections behind the "More" sheet. Twelve items, in reading order — the
 * modules behind More plus Settings, minus the five that already have a tab or
 * are the sheet itself.
 */
export const MORE_SHEET_ITEMS: readonly { page: PageKey; label: MessageKey }[] =
  [
    { page: "calendar", label: "nav.calendar" },
    { page: "notes", label: "nav.notes" },
    { page: "business", label: "nav.business" },
    { page: "loans", label: "nav.loans" },
    { page: "habits", label: "nav.habits" },
    { page: "health", label: "nav.health" },
    { page: "journal", label: "nav.journal" },
    { page: "inbox", label: "nav.inbox" },
    { page: "memories", label: "nav.memories" },
    { page: "vault", label: "nav.vault" },
    { page: "trash", label: "nav.trash" },
    { page: "settings", label: "nav.settings" },
  ];

/**
 * The sections the phone is allowed to show: the modules designed for the
 * phone plus Dashboard and Settings (design §2), the phone-only water setup
 * page opened from Settings and from the Dashboard card's setup invitation,
 * Trash (the phone's own restore path), and the three modules added in Batch
 * P4: Journal and Memories (phone-local, no sync) and Inbox (captures waiting
 * to be converted). Gallery, Contacts and Exports stay desktop-only and are
 * *not* reachable from the shell — the list is the allowlist, so a navigation
 * path cannot smuggle one in.
 */
export const MOBILE_SECTIONS: readonly PageKey[] = [
  "dashboard",
  "tasks",
  "calendar",
  "budget",
  "shopping",
  "notes",
  "business",
  "loans",
  "habits",
  "health",
  "journal",
  "inbox",
  "memories",
  "vault",
  "settings",
  "water",
  "trash",
];

/** Title keys. Every page is named once, so desktop routes cannot fall back. */
export const SECTION_LABELS: Record<PageKey, MessageKey> = {
  dashboard: "nav.dashboard",
  inbox: "nav.inbox",
  tasks: "nav.tasks",
  notes: "nav.notes",
  journal: "nav.journal",
  calendar: "nav.calendar",
  budget: "nav.budget",
  business: "nav.business",
  loans: "nav.loans",
  habits: "nav.habits",
  health: "nav.health",
  shopping: "nav.shopping",
  contacts: "nav.contacts",
  memories: "nav.memories",
  trash: "nav.trash",
  gallery: "nav.gallery",
  vault: "nav.vault",
  exports: "nav.exports",
  more: "nav.more",
  settings: "nav.settings",
  water: "settings.section.water",
};

/** Which tab owns a section: the four tab sections keep their tab, the rest live under More. */
export function tabForPage(page: PageKey): MobileTabKey {
  if (page === "dashboard") return "dashboard";
  if (page === "tasks") return "tasks";
  if (page === "budget") return "budget";
  if (page === "shopping") return "shopping";
  return "more";
}

export function isMobileSection(page: PageKey): boolean {
  return MOBILE_SECTIONS.includes(page);
}

/** The title key for every page the shell can render. */
export function sectionLabel(page: PageKey): MessageKey {
  return SECTION_LABELS[page];
}

/**
 * One point in the shell's history. `page` is the section being viewed (null on
 * a tab's own screen); `compose` names the create form opened by the FAB — a
 * placeholder in this session, but part of the route so back returns to the
 * section it was opened from.
 */
export interface MobileRoute {
  tab: MobileTabKey;
  page: PageKey | null;
  compose: FabActionId | null;
  /**
   * The note the reader is showing, or null. It is a route (not local state)
   * so the Android back gesture closes the reader instead of leaving the app.
   */
  noteId: number | null;
  /**
   * The row a page screen focuses when opened from search: the task, job or
   * loan to open, or the shopping list that holds the found item. Null for
   * ordinary navigation.
   */
  focusId: number | null;
}

export const MOBILE_LANDING: MobileRoute = {
  tab: "dashboard",
  page: null,
  compose: null,
  noteId: null,
  focusId: null,
};

/** The only state from which a back press leaves the app. */
export function isLanding(route: MobileRoute): boolean {
  return (
    route.tab === "dashboard" &&
    route.page === null &&
    route.compose === null &&
    route.noteId === null &&
    route.focusId === null
  );
}

/** Pressing a tab shows that tab's own screen. */
export function routeForTab(tab: MobileTabKey): MobileRoute {
  return { tab, page: null, compose: null, noteId: null, focusId: null };
}

/**
 * The More sheet is open only on the More tab's own screen. A reader or a
 * compose form sitting on that tab (a converted inbox note opens exactly
 * there) is a screen of its own — the sheet must not cover it, steal its
 * focus, or hide the FAB rule behind it.
 */
export function isMoreSheetOpen(route: MobileRoute): boolean {
  return (
    route.tab === "more" &&
    route.page === null &&
    route.noteId === null &&
    route.compose === null
  );
}

/** What tapping a bottom tab means from the current route. */
export type TabTapAction = "stay" | "go" | "discard-confirm";

/**
 * A compose draft is unsaved whichever tab is tapped — including its own.
 * Tapping the owning tab used to fall through to `routeForTab` and discard
 * the draft with no confirm, while every other tab asked first. Outside a
 * compose form, tapping the current tab's own screen stays put (no history
 * entry); anything else goes to that tab's screen.
 */
export function tabTapAction(
  route: MobileRoute,
  tapped: MobileTabKey,
): TabTapAction {
  if (route.compose !== null) return "discard-confirm";
  if (tapped === route.tab && route.page === null) return "stay";
  return "go";
}

/** Opening a section keeps the tab that owns it, so the tab bar stays truthful. */
export function routeForPage(
  page: PageKey,
  focusId: number | null = null,
): MobileRoute {
  const focus =
    focusId !== null && Number.isInteger(focusId) && focusId > 0
      ? focusId
      : null;
  return {
    tab: tabForPage(page),
    page,
    compose: null,
    noteId: null,
    focusId: focus,
  };
}

/**
 * Opening a note in the reader. Pinned notes are previewed on the Dashboard,
 * so the reader sits on that tab and back returns to it.
 */
export function routeForNote(
  id: number,
  originTab: MobileTabKey = "dashboard",
): MobileRoute {
  return {
    tab: originTab,
    page: null,
    compose: null,
    noteId: id,
    focusId: null,
  };
}

/**
 * The phone route for a search result, or null when the phone has no surface
 * for its type. A note opens its reader; a task, job or loan opens on its own
 * edit surface; a shopping item selects the list that holds it.
 */
export function routeForSearchResult(result: SearchResult): MobileRoute | null {
  if (result.id === null) return null;
  switch (result.type) {
    case "note":
      return routeForNote(result.id);
    case "task":
      return routeForPage("tasks", result.id);
    case "job":
      return routeForPage("business", result.id);
    case "loan":
      return routeForPage("loans", result.id);
    case "shopping_item":
      return routeForPage("shopping", result.parentId ?? result.id);
    default:
      return null;
  }
}

/**
 * What the FAB can create. Creation only — habit check-ins are 1-tap toggles on
 * Dashboard/Habits (his correction, 2026-11-02). Jobs and loans are also
 * reachable from their own pages, per the Phase B Session 2 order. `shop`
 * (F-3) is reachable from the Business page only — it is in this union, and
 * in `COMPOSE_ACTIONS`, so the compose route can name it, and deliberately
 * NOT in FAB_ACTIONS, so the speed-dial itself is unchanged.
 */
export type FabActionId =
  | "note"
  | "task"
  | "income"
  | "expense"
  | "shopping"
  | "job"
  | "loan"
  | "shop";

export interface FabAction {
  id: FabActionId;
  label: MessageKey;
  page: PageKey;
  /** Budget groups both money actions on its tab. */
}

export const FAB_ACTIONS: readonly FabAction[] = [
  { id: "note", label: "mobile.fab.note", page: "notes" },
  { id: "task", label: "mobile.fab.task", page: "tasks" },
  { id: "income", label: "mobile.fab.income", page: "budget" },
  { id: "expense", label: "mobile.fab.expense", page: "budget" },
  { id: "shopping", label: "mobile.fab.shopping", page: "shopping" },
  { id: "job", label: "mobile.fab.job", page: "business" },
  { id: "loan", label: "mobile.fab.loan", page: "loans" },
];

/**
 * Everything the COMPOSE route can name — `FAB_ACTIONS` plus `shop` (F-3),
 * which the Business page opens itself and the speed-dial deliberately does
 * not list.
 *
 * This is the ONE table the three compose lookups read (route building,
 * history restore, the shell's heading/body). They used to read
 * `FAB_ACTIONS` alone, so a `shop` route fell through to the landing screen
 * and the Business page's "New shop" button navigated to the Dashboard
 * instead of opening the form.
 */
const COMPOSE_ACTIONS: readonly FabAction[] = [
  ...FAB_ACTIONS,
  { id: "shop", label: "mobile.shop.new", page: "business" },
];

const COMPOSE_IDS: readonly FabActionId[] = COMPOSE_ACTIONS.map(
  (action) => action.id,
);

/** The heading and section a compose id opens; null when no such id exists. */
export function composeActionFor(id: FabActionId | null): FabAction | null {
  if (id === null) return null;
  return COMPOSE_ACTIONS.find((action) => action.id === id) ?? null;
}

/** The route a compose action lands on: the owning section, with its form open. */
export function routeForCompose(id: FabActionId): MobileRoute {
  const action = composeActionFor(id);
  if (action === null) return MOBILE_LANDING;
  return {
    tab: tabForPage(action.page),
    page: action.page,
    compose: action.id,
    noteId: null,
    focusId: null,
  };
}

const MOBILE_TAB_KEYS: readonly string[] = MOBILE_TABS.map((tab) => tab.key);

/**
 * Read a route back out of `history.state`.
 *
 * Anything unrecognised — a foreign entry, a section that is not part of the
 * mobile allowlist, a compose id that does not exist — falls back to the
 * landing screen rather than rendering a page the shell was not meant to show.
 */
export function routeFromHistoryState(state: unknown): MobileRoute {
  if (typeof state !== "object" || state === null) return MOBILE_LANDING;
  const raw = state as {
    tab?: unknown;
    page?: unknown;
    compose?: unknown;
    noteId?: unknown;
    focusId?: unknown;
  };
  if (typeof raw.tab !== "string" || !MOBILE_TAB_KEYS.includes(raw.tab)) {
    return MOBILE_LANDING;
  }
  const tab = raw.tab as MobileTabKey;
  // A page that is present but is not a mobile section means the entry belongs
  // to another surface: fall back to the landing screen rather than showing a
  // tab that would mislabel it.
  const pageValue = raw.page ?? null;
  if (pageValue !== null && !isMobileSection(pageValue as PageKey)) {
    return MOBILE_LANDING;
  }
  const page = pageValue as PageKey | null;
  const compose =
    typeof raw.compose === "string" &&
    COMPOSE_IDS.includes(raw.compose as FabActionId)
      ? (raw.compose as FabActionId)
      : null;
  // A compose route without a page cannot be shown; a page that belongs to a
  // different tab would make the tab bar lie, so the tab is derived from it.
  if (compose !== null && page === null) return MOBILE_LANDING;
  // The reader can sit ON a page: a converted inbox note opens as
  // { tab: "more", page: "inbox", noteId } so Back returns to the Inbox.
  // Parse noteId before the page branch or that route loses the reader on
  // every history restore. A compose form never carries a reader.
  const noteId =
    typeof raw.noteId === "number" &&
    Number.isInteger(raw.noteId) &&
    raw.noteId > 0
      ? raw.noteId
      : null;
  if (page !== null) {
    const focusId =
      typeof raw.focusId === "number" &&
      Number.isInteger(raw.focusId) &&
      raw.focusId > 0
        ? raw.focusId
        : null;
    return {
      tab: tabForPage(page),
      page,
      compose,
      noteId: compose === null ? noteId : null,
      focusId,
    };
  }
  if (noteId !== null) {
    return routeForNote(noteId, tab);
  }
  return { tab, page: null, compose: null, noteId: null, focusId: null };
}

/** The value written to `history.state` for a route. */
export function historyStateFor(route: MobileRoute): Record<string, unknown> {
  return {
    purpleMemoMobile: true,
    tab: route.tab,
    page: route.page,
    compose: route.compose,
    noteId: route.noteId,
    focusId: route.focusId,
  };
}

/**
 * Background lock grace (decision 6): a session that was in the background for
 * less than a minute comes back unlocked; at or beyond a minute the PIN screen
 * is shown again.
 */
export const BACKGROUND_LOCK_GRACE_MS = 60_000;

/**
 * True when the app was away long enough to lock.
 *
 * `>=` rather than `>`: the boundary belongs to the safe side, so a session
 * hidden for exactly the grace period is locked rather than trusted. A negative
 * or non-finite duration (a clock that went backwards) also locks — failing
 * closed costs one PIN entry, failing open costs the session.
 */
export function shouldLockAfterBackground(hiddenMs: number): boolean {
  if (!Number.isFinite(hiddenMs) || hiddenMs < 0) return true;
  return hiddenMs >= BACKGROUND_LOCK_GRACE_MS;
}

/**
 * How long the app was hidden, from a monotonic stamp (`performance.now()`)
 * and a wall stamp (`Date.now()`) taken at hide and at show.
 *
 * Neither clock suffices alone on Android. The monotonic clock is the one
 * that cannot be wound back to stretch an unlocked session — but it stops
 * during deep sleep, so a phone left screen-off for an hour would measure
 * as seconds away and never lock. The wall clock counts sleep, and its
 * failure directions are asymmetric in the safe way: wound FORWARD it locks
 * early (a nuisance), wound BACK it understates — which the monotonic half
 * of the `max` then overrides. So the away time is whichever clock counted
 * more; a clock that produced no finite delta counts as nothing, and if
 * both failed the result is not finite and `shouldLockAfterBackground`
 * fails closed.
 */
export function backgroundAwayMs(
  monotonicStart: number,
  monotonicEnd: number,
  wallStart: number,
  wallEnd: number,
): number {
  const monotonic = monotonicEnd - monotonicStart;
  const wall = wallEnd - wallStart;
  return Math.max(
    Number.isFinite(monotonic) ? monotonic : Number.NEGATIVE_INFINITY,
    Number.isFinite(wall) ? wall : Number.NEGATIVE_INFINITY,
  );
}
