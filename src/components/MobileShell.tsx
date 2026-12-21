// The phone's workspace: bottom tabs, the More sheet, the creation FAB and the
// Android back stack.
//
// Rules (tabs, sections, FAB map, background grace) live in `lib/mobileShell.ts`
// where tests reach them; this file is the wiring — history entries for the back
// gesture, the visual-viewport inset for the keyboard, and the markup.

import { useCallback, useEffect, useRef, useState } from "react";
import type { SearchResult } from "../lib/globalSearch.ts";
import {
  backgroundAwayMs,
  composeActionFor,
  FAB_ACTIONS,
  type FabActionId,
  historyStateFor,
  isMoreSheetOpen,
  MOBILE_LANDING,
  MOBILE_TABS,
  MORE_SHEET_ITEMS,
  type MobileRoute,
  type MobileTabKey,
  routeForCompose,
  routeForNote,
  routeForPage,
  routeForSearchResult,
  routeForTab,
  routeFromHistoryState,
  sectionLabel,
  shouldLockAfterBackground,
  tabTapAction,
} from "../lib/mobileShell.ts";
import type { PageKey } from "../lib/navigation.ts";
import type { ResetAttempt } from "../lib/reset.ts";
import { Dialog } from "./Dialog.tsx";
import { EmptyState } from "./EmptyState.tsx";
import {
  IconBudget,
  IconBusiness,
  IconCalendar,
  IconCheck,
  IconChevronLeft,
  IconClose,
  IconDashboard,
  IconHabits,
  IconInbox,
  IconJournal,
  IconLoans,
  IconLock,
  IconMemories,
  IconMore,
  IconNotes,
  IconPlus,
  IconSettings,
  IconShopping,
  IconTasks,
  IconTrash,
  IconVault,
} from "./icons.tsx";
import {
  BudgetScreen,
  BusinessScreen,
  CalendarScreen,
  DashboardScreen,
  EntryCompose,
  HabitsScreen,
  HealthScreen,
  InboxScreen,
  JobCompose,
  JournalScreen,
  LoanCompose,
  LoansScreen,
  MemoriesScreen,
  NoteCompose,
  NoteReaderScreen,
  NotesScreen,
  SettingsScreen,
  ShopCompose,
  ShoppingItemCompose,
  ShoppingScreen,
  TaskCompose,
  TasksScreen,
  TrashScreen,
  VaultScreen,
  WaterSetupScreen,
} from "./MobileScreens.tsx";
import { useT } from "./useTranslation.ts";

const TAB_ICONS: Record<MobileTabKey, typeof IconDashboard> = {
  dashboard: IconDashboard,
  tasks: IconTasks,
  budget: IconBudget,
  shopping: IconShopping,
  more: IconMore,
};

const SECTION_ICONS: Partial<Record<PageKey, typeof IconDashboard>> = {
  notes: IconNotes,
  business: IconBusiness,
  loans: IconLoans,
  habits: IconHabits,
  health: IconCheck,
  journal: IconJournal,
  inbox: IconInbox,
  memories: IconMemories,
  calendar: IconCalendar,
  vault: IconVault,
  trash: IconTrash,
  settings: IconSettings,
};

interface MobileShellProps {
  /** Locks the session now — the end of the 1-minute grace calls this. */
  onLock: () => void;
  /** Drops decrypted caches the moment the app goes to the background. */
  onBackground: () => void;
  /**
   * Where a finished factory-reset attempt lands — the shell's top-level
   * handler (F-1): the phone's Settings danger zone runs the same engine the
   * desktop's does, and both hand the attempt to the same place, which
   * replaces the workspace with the terminal result screen.
   */
  onResetFinished: (attempt: ResetAttempt) => void;
  /**
   * Re-reads the shell's security state after a Settings change that touches
   * the PIN or the security-question fallback.
   */
  onSecurityChanged: () => void;
}

export function MobileShell({
  onLock,
  onBackground,
  onResetFinished,
  onSecurityChanged,
}: MobileShellProps) {
  const t = useT();
  const [route, setRoute] = useState<MobileRoute>(MOBILE_LANDING);
  const [fabOpen, setFabOpen] = useState(false);
  const [pendingTab, setPendingTab] = useState<MobileTabKey | null>(null);
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const fabOpenRef = useRef(false);
  const sheetCloseRef = useRef<HTMLButtonElement | null>(null);
  const mainRef = useRef<HTMLElement | null>(null);
  // 0 = no navigation of the user's own, 1 = forward, -1 = back. The screen
  // transition only runs for 1 and -1.
  const direction = useRef<0 | 1 | -1>(0);

  // History is the back stack. The generated Android activity already turns the
  // system back gesture into `goBack()` whenever the webview can go back
  // (`WryActivity.setWebView`), so every in-app navigation is a history entry
  // and a back press pops exactly one. On the landing entry the webview cannot
  // go back, which is when Android finishes the activity — the "exits only from
  // the landing tab with nothing open" rule, enforced by the platform rather
  // than by a handler that could get it wrong.
  useEffect(() => {
    if (history.state?.purpleMemoMobile !== true) {
      history.replaceState(historyStateFor(MOBILE_LANDING), "");
    }
    setRoute(routeFromHistoryState(history.state));
    const onPop = (event: PopStateEvent) => {
      if (fabOpenRef.current) {
        // Back closes the create menu first, without leaving the screen.
        fabOpenRef.current = false;
        setFabOpen(false);
        return;
      }
      setFabOpen(false);
      direction.current = -1;
      setRoute(routeFromHistoryState(event.state));
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  const go = useCallback((next: MobileRoute) => {
    fabOpenRef.current = false;
    setFabOpen(false);
    direction.current = 1;
    history.pushState(historyStateFor(next), "");
    setRoute(next);
  }, []);

  // Choosing a FAB action replaces the open menu's history entry instead of
  // stacking above it: Back from the compose form would otherwise land on the
  // closed menu (a dead press) before reaching the screen it came from.
  const goFromFab = useCallback((next: MobileRoute) => {
    fabOpenRef.current = false;
    setFabOpen(false);
    direction.current = 1;
    history.replaceState(historyStateFor(next), "");
    setRoute(next);
  }, []);

  const goBack = useCallback(() => {
    history.back();
  }, []);

  // Tapping a search result opens the phone surface for that item where one
  // exists: a note opens its reader, a task/job/loan opens on its edit surface,
  // and a shopping item selects its list. The phone search allowlist never
  // includes vault, contacts, journal or memories.
  const openSearchResult = useCallback(
    (result: SearchResult) => {
      const next = routeForSearchResult(result);
      if (next !== null) go(next);
    },
    [go],
  );

  // A converted inbox item opens its live target. Notes open in the reader
  // on the Inbox tab so Back returns there; tasks open on Tasks with focus;
  // journal and expense open their own section.
  const openConverted = useCallback(
    (type: "note" | "task" | "journal" | "expense", id: number) => {
      if (type === "note")
        go({
          tab: "more",
          page: "inbox",
          compose: null,
          noteId: id,
          focusId: null,
        });
      else if (type === "task") go(routeForPage("tasks", id));
      else if (type === "journal") go(routeForPage("journal"));
      else go(routeForPage("budget", id));
    },
    [go],
  );

  // Screen transition (Phase 3): a 200 ms push/pop, the length Material 3
  // gives a screen change. The element is animated where it stands, so nothing
  // remounts and the scroll position is kept. `--dur-mobile` and
  // `--ease-emphasized` in tokens.css carry the same two values; the Web
  // Animations API needs them as plain numbers, so they are repeated here.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `route` is the trigger — the effect animates the screen each time the route changes; the callback reads a ref, not `route`.
  useEffect(() => {
    const step = direction.current;
    direction.current = 0;
    if (step === 0) return;
    const el = mainRef.current;
    if (el === null || typeof el.animate !== "function") return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const from = step === 1 ? "1.5rem" : "-1.5rem";
    el.animate(
      [{ transform: `translateX(${from})` }, { transform: "translateX(0)" }],
      { duration: 200, easing: "cubic-bezier(0.05, 0.7, 0.1, 1)" },
    );
  }, [route]);

  // 1-minute background grace (decision 6): away for less than a minute and the
  // session is still open; at or past a minute the PIN screen returns. Caches are
  // dropped on the way out either way.
  useEffect(() => {
    // Both clocks are stamped: the monotonic one cannot be wound back, the
    // wall one counts deep sleep, which the monotonic one misses entirely
    // (see `backgroundAwayMs`).
    let hiddenAt: { monotonic: number; wall: number } | null = null;
    const onVisibility = () => {
      if (document.hidden) {
        hiddenAt = { monotonic: performance.now(), wall: Date.now() };
        onBackground();
        return;
      }
      if (hiddenAt === null) return;
      const away = backgroundAwayMs(
        hiddenAt.monotonic,
        performance.now(),
        hiddenAt.wall,
        Date.now(),
      );
      hiddenAt = null;
      if (shouldLockAfterBackground(away)) onLock();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [onBackground, onLock]);

  // Keyboard-aware layout. The native side pads the content host by the IME
  // inset (MainActivity), which is what shrinks the webview when the keyboard
  // opens — Android 15+ ignores `adjustResize` for edge-to-edge apps. This effect
  // covers the other shape: a webview whose visual viewport shrinks *within* a
  // full-height layout viewport (the usual browser behaviour). Either way the
  // shell sizes itself as viewport minus `--mobile-kb-inset`, so the focused
  // field and the tab bar stay above the keys instead of behind them.
  useEffect(() => {
    const root = document.documentElement;
    const viewport = window.visualViewport;
    if (viewport === null) return;
    const sync = () => {
      const inset = Math.max(
        0,
        window.innerHeight - viewport.height - viewport.offsetTop,
      );
      root.style.setProperty("--mobile-kb-inset", `${inset}px`);
    };
    sync();
    viewport.addEventListener("resize", sync);
    viewport.addEventListener("scroll", sync);
    return () => {
      viewport.removeEventListener("resize", sync);
      viewport.removeEventListener("scroll", sync);
      root.style.removeProperty("--mobile-kb-inset");
    };
  }, []);

  const sheetOpen = isMoreSheetOpen(route);
  useEffect(() => {
    if (!sheetOpen) return;
    sheetCloseRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        history.back();
        return;
      }
      if (event.key !== "Tab") return;
      const sheet = sheetRef.current;
      if (sheet === null) return;
      const focusable = [
        ...sheet.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select, textarea, [tabindex]:not([tabindex="-1"])',
        ),
      ];
      if (focusable.length === 0) return;
      const first = focusable[0] as HTMLElement;
      const last = focusable[focusable.length - 1] as HTMLElement;
      const active = document.activeElement;
      if (event.shiftKey && (active === first || !sheet.contains(active))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [sheetOpen]);

  const composeAction = composeActionFor(route.compose);
  const tabLabel =
    MOBILE_TABS.find((tab) => tab.key === route.tab)?.label ?? "mobile.moreTab";
  const heading =
    route.noteId !== null
      ? t("mobile.noteReader.title")
      : composeAction !== null
        ? t(composeAction.label)
        : route.page !== null
          ? t(sectionLabel(route.page))
          : t(tabLabel);
  // The create FAB belongs to list screens only: never over a compose form, a
  // note reader, Settings, the water setup page or under the More sheet.
  const showFab =
    route.compose === null &&
    route.noteId === null &&
    route.page !== "settings" &&
    route.page !== "water" &&
    !sheetOpen;

  return (
    <div className="mobile-shell">
      <header className="mobile-header">
        {route.page !== null || route.noteId !== null ? (
          <button
            type="button"
            className="mobile-icon-btn"
            aria-label={t("common.back")}
            onClick={goBack}
          >
            <IconChevronLeft className="icon" />
          </button>
        ) : null}
        <h1 className="mobile-title">{heading}</h1>
        <button
          type="button"
          className="mobile-icon-btn"
          aria-label={t("shell.lock")}
          title={t("shell.lockTitle")}
          onClick={onLock}
        >
          <IconLock className="icon" />
        </button>
      </header>

      <main
        className="mobile-main"
        id="main-content"
        ref={mainRef}
        tabIndex={-1}
      >
        {route.noteId !== null ? (
          <NoteReaderScreen
            noteId={route.noteId}
            onOpenNote={(id) => go(routeForNote(id, route.tab))}
            onDeleted={goBack}
          />
        ) : composeAction !== null ? (
          <ComposeBody
            id={composeAction.id}
            label={t(composeAction.label)}
            onDone={goBack}
          />
        ) : route.page !== null ? (
          <SectionBody
            page={route.page}
            focusId={route.focusId}
            onCompose={(id) => go(routeForCompose(id))}
            onOpenNote={(id) => go(routeForNote(id, route.tab))}
            onOpenResult={openSearchResult}
            onOpenConverted={openConverted}
            onOpenWater={() => go(routeForPage("water"))}
            onResetFinished={onResetFinished}
            onSecurityChanged={onSecurityChanged}
          />
        ) : route.tab === "more" ? (
          <section className="mobile-page"></section>
        ) : (
          <SectionBody
            page={route.tab}
            focusId={route.focusId}
            onCompose={(id) => go(routeForCompose(id))}
            onOpenNote={(id) => go(routeForNote(id, route.tab))}
            onOpenResult={openSearchResult}
            onOpenConverted={openConverted}
            onOpenWater={() => go(routeForPage("water"))}
            onResetFinished={onResetFinished}
            onSecurityChanged={onSecurityChanged}
          />
        )}
      </main>

      {sheetOpen ? (
        <>
          <button
            type="button"
            className="mobile-sheet-scrim"
            aria-label={t("mobile.more.close")}
            onClick={goBack}
          />
          <div
            ref={sheetRef}
            className="mobile-sheet"
            role="dialog"
            aria-modal="true"
            aria-labelledby="mobile-more-title"
          >
            <div className="mobile-sheet-head">
              <h2 className="mobile-sheet-title" id="mobile-more-title">
                {t("mobile.more.title")}
              </h2>
              <button
                ref={sheetCloseRef}
                type="button"
                className="mobile-icon-btn"
                aria-label={t("mobile.more.close")}
                onClick={goBack}
              >
                <IconClose className="icon" />
              </button>
            </div>
            <div className="mobile-sheet-list">
              {MORE_SHEET_ITEMS.map((item) => {
                const Icon = SECTION_ICONS[item.page] ?? IconMore;
                return (
                  <button
                    key={item.page}
                    type="button"
                    className="mobile-sheet-item"
                    onClick={() => go(routeForPage(item.page))}
                  >
                    <Icon className="icon" />
                    <span>{t(item.label)}</span>
                  </button>
                );
              })}
            </div>
          </div>
        </>
      ) : null}

      {showFab && fabOpen ? (
        <button
          type="button"
          className="mobile-sheet-scrim"
          aria-label={t("mobile.fab.close")}
          onClick={() => history.back()}
        />
      ) : null}
      {showFab && fabOpen ? (
        <div className="mobile-fab-list">
          {FAB_ACTIONS.map((action) => (
            <button
              key={action.id}
              type="button"
              className="mobile-fab-action"
              onClick={() => goFromFab(routeForCompose(action.id))}
            >
              {t(action.label)}
            </button>
          ))}
        </div>
      ) : null}

      {showFab ? (
        <button
          type="button"
          className={fabOpen ? "mobile-fab is-open" : "mobile-fab"}
          aria-expanded={fabOpen}
          aria-label={fabOpen ? t("mobile.fab.close") : t("mobile.fab.open")}
          onClick={() => {
            if (fabOpen) {
              history.back();
            } else {
              fabOpenRef.current = true;
              history.pushState(history.state, "");
              setFabOpen(true);
            }
          }}
        >
          {fabOpen ? (
            <IconClose className="icon" />
          ) : (
            <IconPlus className="icon" />
          )}
        </button>
      ) : null}

      <nav className="mobile-tabs" aria-label={t("shell.sections")}>
        {MOBILE_TABS.map((tab) => {
          const Icon = TAB_ICONS[tab.key];
          const active = route.tab === tab.key;
          return (
            <button
              key={tab.key}
              type="button"
              className={active ? "mobile-tab is-active" : "mobile-tab"}
              aria-current={active ? "page" : undefined}
              onClick={() => {
                // Leaving a compose form asks first whichever tab is
                // tapped — its own included: the draft is unsaved, and
                // the tab bar is one tap away (see `tabTapAction`).
                const action = tabTapAction(route, tab.key);
                if (action === "stay") return;
                if (action === "discard-confirm") {
                  setPendingTab(tab.key);
                  return;
                }
                go(routeForTab(tab.key));
              }}
            >
              <span className="mobile-tab-icon">
                <Icon className="icon" />
              </span>
              <span className="mobile-tab-label">{t(tab.label)}</span>
            </button>
          );
        })}
      </nav>
      {pendingTab !== null ? (
        <Dialog
          sheet
          labelledBy="mobile-discard-title"
          onClose={() => setPendingTab(null)}
        >
          <h2 className="editor-title" id="mobile-discard-title">
            {t("mobile.discardTitle")}
          </h2>
          <p className="muted">{t("mobile.discardBody")}</p>
          <div className="row-actions">
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => setPendingTab(null)}
            >
              {t("common.cancel")}
            </button>
            <button
              type="button"
              className="btn btn-danger"
              onClick={() => {
                const next = pendingTab;
                setPendingTab(null);
                go(routeForTab(next));
              }}
            >
              {t("mobile.discardAction")}
            </button>
          </div>
        </Dialog>
      ) : null}
    </div>
  );
}

/**
 * A section's body. The screens with real data render themselves; the rest keep
 * the honest placeholder, because their screens are later work and a half-built
 * one would be worse than none.
 */
function SectionBody({
  page,
  focusId,
  onCompose,
  onOpenNote,
  onOpenResult,
  onOpenConverted,
  onOpenWater,
  onResetFinished,
  onSecurityChanged,
}: {
  page: PageKey;
  /** The row a search result asked this screen to focus, when any. */
  focusId: number | null;
  onCompose: (id: FabActionId) => void;
  onOpenNote: (id: number) => void;
  /** A search result opens its mobile screen. */
  onOpenResult: (result: SearchResult) => void;
  onOpenConverted: (
    type: "note" | "task" | "journal" | "expense",
    id: number,
  ) => void;
  /**
   * The phone's own water setup page. Settings opens it from its Water entry,
   * and the Dashboard card's setup invitation opens it when no goal is set —
   * water settings never sync, so the phone's goal can only be set here.
   */
  onOpenWater: () => void;
  /** Forwarded to Settings, the only screen here that can finish a reset. */
  onResetFinished: (attempt: ResetAttempt) => void;
  /** Forwarded to Settings for a PIN or security-question change. */
  onSecurityChanged: () => void;
}) {
  const t = useT();
  const label = t(sectionLabel(page));
  if (page === "notes") return <NotesScreen onOpenNote={onOpenNote} />;
  if (page === "tasks") return <TasksScreen focusId={focusId} />;
  if (page === "shopping") {
    return (
      <ShoppingScreen
        onCompose={() => onCompose("shopping")}
        focusId={focusId}
      />
    );
  }
  if (page === "budget") return <BudgetScreen onCompose={onCompose} />;
  if (page === "business")
    return <BusinessScreen onCompose={onCompose} focusId={focusId} />;
  if (page === "loans")
    return (
      <LoansScreen onCompose={() => onCompose("loan")} focusId={focusId} />
    );
  if (page === "habits") return <HabitsScreen />;
  if (page === "health") return <HealthScreen />;
  if (page === "journal") return <JournalScreen />;
  if (page === "inbox")
    return <InboxScreen onOpenConverted={onOpenConverted} />;
  if (page === "memories") return <MemoriesScreen />;
  if (page === "calendar") return <CalendarScreen />;
  if (page === "vault") return <VaultScreen />;
  if (page === "settings")
    return (
      <SettingsScreen
        onOpenWater={onOpenWater}
        onResetFinished={onResetFinished}
        onSecurityChanged={onSecurityChanged}
      />
    );
  if (page === "dashboard")
    return (
      <DashboardScreen
        onOpenNote={onOpenNote}
        onOpenWater={onOpenWater}
        onOpenResult={onOpenResult}
      />
    );
  if (page === "water") return <WaterSetupScreen />;
  if (page === "trash") return <TrashScreen />;
  return (
    <section className="mobile-page">
      <EmptyState>{label}</EmptyState>
    </section>
  );
}

/**
 * The create screen a FAB action (or a section button) opens. Every action now
 * saves for real and returns to where it was opened from.
 */
function ComposeBody({
  id,
  label,
  onDone,
}: {
  id: FabActionId;
  label: string;
  onDone: () => void;
}) {
  if (id === "note") return <NoteCompose onDone={onDone} />;
  if (id === "task") return <TaskCompose onDone={onDone} />;
  if (id === "shopping") return <ShoppingItemCompose onDone={onDone} />;
  if (id === "income" || id === "expense") {
    return <EntryCompose kind={id} onDone={onDone} />;
  }
  if (id === "job") return <JobCompose onDone={onDone} />;
  if (id === "shop") return <ShopCompose onDone={onDone} />;
  if (id === "loan") return <LoanCompose onDone={onDone} />;
  return (
    <section className="mobile-page">
      <EmptyState>{label}</EmptyState>
    </section>
  );
}
