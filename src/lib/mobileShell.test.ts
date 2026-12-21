import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { SearchResult } from "./globalSearch.ts";
import {
  BACKGROUND_LOCK_GRACE_MS,
  backgroundAwayMs,
  composeActionFor,
  FAB_ACTIONS,
  historyStateFor,
  isLanding,
  isMoreSheetOpen,
  MOBILE_LANDING,
  MOBILE_SECTIONS,
  MOBILE_TABS,
  MORE_SHEET_ITEMS,
  routeForCompose,
  routeForNote,
  routeForPage,
  routeForSearchResult,
  routeForTab,
  routeFromHistoryState,
  sectionLabel,
  shouldLockAfterBackground,
  tabForPage,
  tabTapAction,
} from "./mobileShell.ts";
import type { PageKey } from "./navigation.ts";

test("the bottom bar is exactly the five agreed tabs, in order", () => {
  assert.deepEqual(
    MOBILE_TABS.map((tab) => tab.key),
    ["dashboard", "tasks", "budget", "shopping", "more"],
  );
  assert.equal(
    MOBILE_TABS[0]?.key,
    "dashboard",
    "Dashboard is the landing page",
  );
});

test("More holds the remaining sections and nothing desktop-only", () => {
  assert.deepEqual(
    MORE_SHEET_ITEMS.map((item) => item.page),
    [
      "calendar",
      "notes",
      "business",
      "loans",
      "habits",
      "health",
      "journal",
      "inbox",
      "memories",
      "vault",
      "trash",
      "settings",
    ],
  );
});

test("the mobile surface is the agreed sections plus water, trash and P4 modules", () => {
  // 10 modules + Dashboard + Settings, the phone-only water setup page
  // (water settings never sync), Trash (the phone's own restore path), and
  // Journal, Inbox and Memories (Batch P4).
  assert.equal(MOBILE_SECTIONS.length, 17);
  assert.ok(MOBILE_SECTIONS.includes("water"));
  assert.ok(MOBILE_SECTIONS.includes("health"));
  assert.ok(MOBILE_SECTIONS.includes("trash"));
  assert.ok(MOBILE_SECTIONS.includes("journal"));
  assert.ok(MOBILE_SECTIONS.includes("inbox"));
  assert.ok(MOBILE_SECTIONS.includes("memories"));
  for (const excluded of ["gallery", "contacts", "exports"]) {
    assert.ok(
      !MOBILE_SECTIONS.includes(excluded as never),
      `${excluded} must stay desktop-only`,
    );
  }
});

test("each section opens on the tab that owns it", () => {
  assert.equal(tabForPage("dashboard"), "dashboard");
  assert.equal(tabForPage("tasks"), "tasks");
  assert.equal(tabForPage("budget"), "budget");
  assert.equal(tabForPage("shopping"), "shopping");
  assert.equal(tabForPage("notes"), "more");
  assert.equal(tabForPage("settings"), "more");
  assert.equal(tabForPage("water"), "more");
  assert.equal(tabForPage("health"), "more");
  assert.equal(tabForPage("gallery"), "more");
});

test("every page has its own window and heading label", () => {
  const expected: Record<PageKey, string> = {
    dashboard: "nav.dashboard",
    inbox: "nav.inbox",
    notes: "nav.notes",
    journal: "nav.journal",
    calendar: "nav.calendar",
    budget: "nav.budget",
    business: "nav.business",
    loans: "nav.loans",
    habits: "nav.habits",
    health: "nav.health",
    tasks: "nav.tasks",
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
  for (const [page, label] of Object.entries(expected)) {
    assert.equal(sectionLabel(page as PageKey), label, page);
  }
});

test("only the landing state may leave the app on back", () => {
  assert.equal(isLanding(MOBILE_LANDING), true);
  assert.equal(isLanding(routeForTab("tasks")), false);
  assert.equal(isLanding(routeForPage("notes")), false);
  assert.equal(isLanding(routeForCompose("note")), false);
  assert.equal(isLanding(routeForNote(7)), false);
});

test("a note reader route survives history and is never the landing state", () => {
  const route = routeForNote(12);
  assert.deepEqual(routeFromHistoryState(historyStateFor(route)), route);
  assert.equal(route.noteId, 12);
  assert.deepEqual(routeFromHistoryState({ noteId: 0 }), MOBILE_LANDING);
  assert.deepEqual(routeFromHistoryState({ noteId: 2.5 }), MOBILE_LANDING);
  assert.deepEqual(routeFromHistoryState({ noteId: "12" }), MOBILE_LANDING);
});

test("the More sheet opens only on the More tab's own screen", () => {
  assert.equal(isMoreSheetOpen(routeForTab("more")), true);
  // A section under More, a reader on More (converted inbox note), and a
  // compose form on More are screens of their own — the sheet must not
  // cover them (it stole focus and hid the reader behind the scrim).
  assert.equal(isMoreSheetOpen(routeForPage("inbox")), false);
  assert.equal(
    isMoreSheetOpen({
      tab: "more",
      page: "inbox",
      compose: null,
      noteId: 7,
      focusId: null,
    }),
    false,
  );
  assert.equal(isMoreSheetOpen(routeForNote(7, "more")), false);
  assert.equal(isMoreSheetOpen(routeForCompose("shop")), false);
  assert.equal(isMoreSheetOpen(routeForTab("dashboard")), false);
  assert.equal(isMoreSheetOpen(MOBILE_LANDING), false);
});

test("tapping any tab from a compose form asks before discarding", () => {
  const compose = routeForCompose("task"); // tab: tasks, page: tasks
  // Its own tab included — that tap used to discard with no confirm.
  assert.equal(tabTapAction(compose, "tasks"), "discard-confirm");
  assert.equal(tabTapAction(compose, "dashboard"), "discard-confirm");
  assert.equal(tabTapAction(compose, "more"), "discard-confirm");
  const shop = routeForCompose("shop"); // tab: more
  assert.equal(tabTapAction(shop, "more"), "discard-confirm");
});

test("tapping the current tab's own screen stays; anything else goes", () => {
  assert.equal(tabTapAction(MOBILE_LANDING, "dashboard"), "stay");
  assert.equal(tabTapAction(routeForTab("more"), "more"), "stay");
  assert.equal(tabTapAction(MOBILE_LANDING, "tasks"), "go");
  // On a section under More, tapping More goes to the sheet screen.
  assert.equal(tabTapAction(routeForPage("notes"), "more"), "go");
  assert.equal(tabTapAction(routeForPage("notes"), "tasks"), "go");
});

test("a converted inbox note route survives history round-trip", () => {
  // openConverted's shape: reader on the Inbox page under More, so Back
  // returns to the Inbox. The page branch used to drop noteId.
  const route = {
    tab: "more",
    page: "inbox",
    compose: null,
    noteId: 7,
    focusId: null,
  } as const;
  assert.deepEqual(routeFromHistoryState(historyStateFor(route)), route);
  // A compose form never carries a reader through history.
  assert.equal(
    routeFromHistoryState({
      tab: "more",
      page: "business",
      compose: "shop",
      noteId: 7,
      focusId: null,
    }).noteId,
    null,
  );
});

test("the FAB creates seven things and never checks a habit in", () => {
  assert.deepEqual(
    FAB_ACTIONS.map((action) => action.id),
    ["note", "task", "income", "expense", "shopping", "job", "loan"],
  );
  // Phase B Session 2: jobs and loans are reachable from the speed-dial as well
  // as from their own screens.
  assert.equal(
    FAB_ACTIONS.find((action) => action.id === "job")?.page,
    "business",
  );
  assert.equal(
    FAB_ACTIONS.find((action) => action.id === "loan")?.page,
    "loans",
  );
  assert.ok(
    FAB_ACTIONS.every((action) => action.page !== "habits"),
    "habit check-ins are 1-tap toggles, not FAB entries",
  );
  assert.deepEqual(
    FAB_ACTIONS.filter((action) => action.page === "budget").map((a) => a.id),
    ["income", "expense"],
  );
});

test("a compose action lands on its module with the create form open", () => {
  const route = routeForCompose("shopping");
  assert.equal(route.page, "shopping");
  assert.equal(route.compose, "shopping");
  assert.equal(route.tab, "shopping");
  const income = routeForCompose("income");
  assert.equal(income.page, "budget");
  assert.equal(income.compose, "income");
});

test("the Business page's shop compose opens though the FAB does not offer it (F-3)", () => {
  // The speed-dial is unchanged by F-3: seven actions, no shop.
  assert.equal(
    FAB_ACTIONS.some((action) => action.id === "shop"),
    false,
  );

  const route = routeForCompose("shop");
  assert.equal(
    isLanding(route),
    false,
    "'New shop' must open the form, not fall through to the Dashboard",
  );
  assert.equal(route.page, "business");
  assert.equal(route.compose, "shop");
  assert.equal(route.tab, "more");

  // The shell's heading and body resolve the same id through the same table.
  assert.equal(composeActionFor("shop")?.label, "mobile.shop.new");
  assert.equal(composeActionFor(null), null);

  // …and the route survives back/forward through history state.
  assert.deepEqual(routeFromHistoryState(historyStateFor(route)), route);
});

test("routes survive a round trip through history state", () => {
  const route = routeForPage("vault");
  assert.deepEqual(routeFromHistoryState({ ...route }), route);
  assert.deepEqual(routeFromHistoryState(null), MOBILE_LANDING);
  assert.deepEqual(routeFromHistoryState({ tab: "gallery" }), MOBILE_LANDING);
  assert.deepEqual(
    routeFromHistoryState({ tab: "more", page: "gallery" }),
    MOBILE_LANDING,
    "a desktop-only section is not a mobile route",
  );
  assert.deepEqual(
    routeFromHistoryState({ tab: "more", compose: "note" }),
    MOBILE_LANDING,
    "a create form needs the section it belongs to",
  );
});

test("a section's tab is derived, never taken from a stale entry", () => {
  const route = routeFromHistoryState({ tab: "shopping", page: "notes" });
  assert.equal(route.tab, "more");
});

test("search results open the item surface the phone has, not only the section", () => {
  const base: SearchResult = {
    type: "note",
    label: "Note",
    id: 1,
    dateKey: null,
    title: "Found",
    excerpt: null,
    date: null,
    state: null,
    entity: null,
    parentId: null,
  };
  assert.deepEqual(
    routeForSearchResult({ ...base, type: "note", id: 7 }),
    routeForNote(7),
  );
  const task = routeForSearchResult({ ...base, type: "task", id: 3 });
  assert.equal(task?.page, "tasks");
  assert.equal(task?.focusId, 3);
  assert.equal(task?.tab, "tasks");
  const job = routeForSearchResult({ ...base, type: "job", id: 4 });
  assert.equal(job?.page, "business");
  assert.equal(job?.focusId, 4);
  const loan = routeForSearchResult({ ...base, type: "loan", id: 5 });
  assert.equal(loan?.page, "loans");
  assert.equal(loan?.focusId, 5);
  const item = routeForSearchResult({
    ...base,
    type: "shopping_item",
    id: 9,
    parentId: 2,
  });
  assert.equal(item?.page, "shopping");
  assert.equal(item?.focusId, 2, "selects the list that holds the item");
  const itemNoParent = routeForSearchResult({
    ...base,
    type: "shopping_item",
    id: 9,
  });
  assert.equal(itemNoParent?.focusId, 9);
  assert.equal(routeForSearchResult({ ...base, type: "journal" }), null);
  assert.equal(routeForSearchResult({ ...base, id: null }), null);
  assert.deepEqual(routeFromHistoryState(historyStateFor(task)), task);
  assert.equal(
    routeFromHistoryState({ tab: "tasks", page: "tasks", focusId: 0 }).focusId,
    null,
    "a non-positive focus id is ignored",
  );
});

test("the background grace is one minute and fails closed", () => {
  assert.equal(BACKGROUND_LOCK_GRACE_MS, 60_000);
  assert.equal(shouldLockAfterBackground(45_000), false);
  assert.equal(shouldLockAfterBackground(75_000), true);
  assert.equal(shouldLockAfterBackground(0), false);
  assert.equal(shouldLockAfterBackground(BACKGROUND_LOCK_GRACE_MS), true);
  assert.equal(shouldLockAfterBackground(Number.NaN), true);
  assert.equal(shouldLockAfterBackground(-1), true);
});

test("background away time counts deep sleep through the wall clock", () => {
  // An hour screen-off: Android's monotonic clock excludes suspend and
  // advances by seconds, while the wall clock counts the whole hour. The
  // session must lock — measuring with the monotonic clock alone (the old
  // behaviour) left it open.
  const wall0 = 1_700_000_000_000;
  const away = backgroundAwayMs(10_000, 40_000, wall0, wall0 + 3_600_000);
  assert.equal(away, 3_600_000);
  assert.equal(shouldLockAfterBackground(away), true);
});

test("background away time: a rolled-back wall clock cannot stretch the grace", () => {
  // The wall clock jumps five minutes backwards while hidden; the monotonic
  // delta (45 s, inside the grace) is the one that counts.
  const wall0 = 1_700_000_000_000;
  const away = backgroundAwayMs(0, 45_000, wall0, wall0 - 300_000);
  assert.equal(away, 45_000);
  assert.equal(shouldLockAfterBackground(away), false);
});
