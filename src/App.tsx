import {
  isPermissionGranted,
  requestPermission,
  sendNotification,
} from "@tauri-apps/plugin-notification";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { CaptureDialog } from "./components/CaptureDialog.tsx";
import { Dialog } from "./components/Dialog.tsx";
import {
  IconBudget,
  IconCalendar,
  IconChevronLeft,
  IconChevronRight,
  IconClose,
  IconDashboard,
  IconInbox,
  IconKeyboard,
  IconLock,
  IconMore,
  IconNotes,
  IconSearch,
  IconSettings,
  IconShopping,
  IconTasks,
} from "./components/icons.tsx";
import {
  LockedScreen,
  LockScreen,
  SetupScreen,
} from "./components/LockScreens.tsx";
import { useQuickAdd } from "./components/QuickAddChips.tsx";
import { ResetResultScreen } from "./components/ResetScreen.tsx";
import { SidebarWalletCard } from "./components/SidebarWalletCard.tsx";
import { Skeleton } from "./components/Skeleton.tsx";
import { ToastProvider, useToast } from "./components/Toast.tsx";
import { usePlural, useT } from "./components/useTranslation.ts";
import {
  ensurePairedPhoneReachableNow,
  habitsRepo,
  healthRepo,
  inboxRepo,
  localDeviceId,
  pairedPhoneReachabilityEnabled,
  pairingRepo,
  publishUiLocale,
  readBootStatus,
  retryBoot,
  settingsRepo,
  tasksRepo,
  trashRepo,
  vaultRepo,
  waitForBoot,
  waterRepo,
} from "./data/boot.ts";
import { keyLossWipe } from "./data/driver.ts";
import {
  ANDROID_REMINDER_SYNC_MS,
  isAndroidPlatform,
  missedOutcomes,
  reminderSyncRows,
  syncAndroidReminders,
} from "./lib/android-reminders.ts";
import { takeSharedText } from "./lib/android-share.ts";
import {
  applyWidgetAction,
  clearWidgetMirror,
  getWidgetEpoch,
  takeWidgetAction,
} from "./lib/android-widgets.ts";
import {
  classifyPin,
  DEFAULT_AUTO_LOCK_MINUTES,
  isIdle,
  type PinState,
  reloadOpensEntry,
  type SecurityReload,
  shellStage,
  showReloadWarning,
} from "./lib/appLock.ts";
import type { PinHash } from "./lib/crypto.ts";
import { localISODateTime, todayLocal } from "./lib/dates.ts";
import { errText } from "./lib/errors.ts";
import type { SearchResult } from "./lib/globalSearch.ts";
import {
  detectInitialLocale,
  loadLocaleCatalogue,
  type MessageKey,
  setLocale,
  translate,
} from "./lib/i18n.ts";
import {
  medAlarmRows,
  medDeliveredSlots,
  medNotificationBody,
  planMedReminder,
  shouldNotifyMed,
} from "./lib/medReminder.ts";
import { sectionLabel } from "./lib/mobileShell.ts";
import {
  EMPTY_PAGE_HISTORY,
  ENTITY_PAGE,
  focusedRowFor,
  type PageHistory,
  type PageKey,
  pageHistoryBack,
  pageHistoryForward,
  recordPageVisit,
} from "./lib/navigation.ts";
import { type ResetAttempt, resetAttemptFromOutcome } from "./lib/reset.ts";
import { specFor } from "./lib/searchContract.ts";
import {
  createReminderTicker,
  lockSession,
  type ReminderMessages,
  reminderPollsEnabled,
} from "./lib/session.ts";
import { SETTING_KEYS, type Theme } from "./lib/settings.ts";
import { remindableHere } from "./lib/sync/reminderDelivery.ts";
import { applyThemeChrome } from "./lib/themeChrome.ts";
import type { LinkableEntity } from "./lib/types.ts";
import { onWaterChanged } from "./lib/waterEvents.ts";
import {
  planWaterReminder,
  shouldNotifyWater,
  type WaterReminderPlan,
  waterAlarmId,
  waterAlarmRows,
  waterLogInstants,
  waterTotalMl,
} from "./lib/waterReminder.ts";

// Every page (including Dashboard, which sits behind the lock screen inside
// `<Suspense>`) is split into its own chunk so the initial shell + lock screen
// paint without parsing the workspace pages first. Lazy pages stay cached by
// the WebView after first visit.
//
// The phone shell is the desktop's one eager branch that should not be: it
// pulls every mobile screen and, with them, `react-markdown`. Lazying it
// behind the platform check keeps that whole tree out of the desktop's
// startup graph — desktop never asks for the chunk, and the phone pays once.
const MobileShell = lazy(() =>
  import("./components/MobileShell.tsx").then((module) => ({
    default: module.MobileShell,
  })),
);

// The search dialog reads the saved-filter repo and the whole search module,
// but it opens only on Ctrl+K or a tap. Lazying it keeps those out of startup
// (audit M7) — it paints before the user can finish typing.
const GlobalSearchDialog = lazy(() =>
  import("./components/GlobalSearchDialog.tsx").then((module) => ({
    default: module.GlobalSearchDialog,
  })),
);

const BudgetPage = lazy(() => import("./pages/BudgetPage"));
const CalendarPage = lazy(() => import("./pages/CalendarPage"));
const BusinessPage = lazy(() => import("./pages/BusinessPage"));
const ContactsPage = lazy(() => import("./pages/ContactsPage"));
const DashboardPage = lazy(() => import("./pages/DashboardPage"));
const ExportsPage = lazy(() => import("./pages/ExportsPage"));
const GalleryPage = lazy(() => import("./pages/GalleryPage"));
const HabitsPage = lazy(() => import("./pages/HabitsPage"));
const HealthPage = lazy(() => import("./pages/HealthPage"));
const InboxPage = lazy(() => import("./pages/InboxPage"));
const JournalPage = lazy(() => import("./pages/JournalPage"));
const LoansPage = lazy(() => import("./pages/LoansPage"));
const MemoriesPage = lazy(() => import("./pages/MemoriesPage"));
const MorePage = lazy(() => import("./pages/MorePage"));
const NotesPage = lazy(() => import("./pages/NotesPage"));
const SettingsPage = lazy(() => import("./pages/SettingsPage"));
const ShoppingPage = lazy(() => import("./pages/ShoppingPage"));
const TasksPage = lazy(() => import("./pages/TasksPage"));
const TrashPage = lazy(() => import("./pages/TrashPage"));
const VaultPage = lazy(() => import("./pages/VaultPage"));

interface NavItem {
  key: PageKey;
  label: MessageKey;
  Icon: typeof IconNotes;
}

/**
 * Seven top-level sections, in one flat list (Phase 4). The nineteen items in
 * four labelled groups became this: the five sections the phone already keeps
 * as tabs, plus Notes and Calendar, plus More. Every other section is one
 * press away on the More page, which lists it with a line of description.
 *
 * Labels are keys, resolved at render time, not at import time.
 */
const NAV_ITEMS: readonly NavItem[] = [
  { key: "dashboard", label: "nav.dashboard", Icon: IconDashboard },
  { key: "tasks", label: "nav.tasks", Icon: IconTasks },
  { key: "budget", label: "nav.budget", Icon: IconBudget },
  { key: "shopping", label: "nav.shopping", Icon: IconShopping },
  { key: "notes", label: "nav.notes", Icon: IconNotes },
  { key: "calendar", label: "nav.calendar", Icon: IconCalendar },
  { key: "more", label: "nav.more", Icon: IconMore },
];

/**
 * The item the sidebar lights up. A primary page lights itself; every other
 * page lights "All tools", because that is the list it is opened from. Without
 * this, Settings (and the other twelve secondary pages) left the sidebar with
 * nothing selected and no answer to "where am I".
 */
function activeNavKey(page: PageKey): PageKey {
  if (page === "settings") return "settings";
  return NAV_ITEMS.some((item) => item.key === page) ? page : "more";
}

/** Whether notification permission is already granted; never asks. */
async function notifyPermissionGranted(): Promise<boolean> {
  try {
    return await isPermissionGranted();
  } catch {
    return false;
  }
}

/** Ask once for notification permission; false when denied. */
async function ensureNotifyPermission(): Promise<boolean> {
  try {
    if (await isPermissionGranted()) return true;
    return (await requestPermission()) === "granted";
  } catch {
    return false;
  }
}

/**
 * How long a security read may take before it is treated as failed (review
 * P3-8). Generous on purpose — a cold database on a slow disk, with SQLCipher
 * opening, is still well under this — because the cost of waiting is only a
 * slightly longer skeleton, whereas the cost of cutting a live read short is a
 * false error. Pure and exported so the rule is testable without a timer.
 */
export const SECURITY_LOAD_TIMEOUT_MS = 10_000;

/** A promise that rejects after `ms`, for racing against a read that may hang. */
function rejectAfter(ms: number): Promise<never> {
  return new Promise<never>((_, reject) => {
    setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
  });
}

/**
 * Budget for the post-reset database probe (H6). Short on purpose: a probe
 * that answers does so in one local IPC round-trip, and one that hangs should
 * fall back to today's behaviour (hold the attempt, show the terminal screen)
 * rather than stall the reset result for the 10 s the boot read allows.
 */
export const RESET_DB_PROBE_TIMEOUT_MS = 3_000;

/**
 * Task reminder notification loop. Lives in the app shell — not in
 * TasksPage — so navigating to another section never stops the polling, and
 * pauses while locked so task notifications never surface over the lock
 * screen. Water and medicine reminders poll separately
 * (`useWaterMedPoll`) and keep firing while locked.
 *
 * The rules — permission asked once, ticks that never stack, and the re-arm
 * walk for a repeating reminder left overdue for many periods — are in
 * `lib/session.ts`, where the suite can reach them; this hook is
 * only the wiring and the timer.
 */
/**
 * The water reminder as the delivery paths need it: the stored settings, the
 * day's drink rows and the shared pure schedule. Read fresh every time — a log
 * on another screen is exactly what moves the next reminder.
 */
async function readWaterPlan(now: string): Promise<WaterReminderPlan | null> {
  const settings = await waterRepo.settings();
  const logs = await waterRepo.logsForDay(now.slice(0, 10));
  return planWaterReminder({
    logsToday: waterLogInstants(logs),
    totalMl: waterTotalMl(logs),
    settings,
    now,
  });
}

/**
 * The pace slot this device last notified for. Read from the settings row, not
 * held in the effect: the reminder effect re-runs on every lock/unlock (its
 * `enabled` is the live workspace), and a closure-local marker would start
 * from null again and re-notify the same overdue slot.
 */
async function lastNotifiedWaterSlot(): Promise<string | null> {
  const stored = await settingsRepo.getJSON<unknown>(
    SETTING_KEYS.waterLastReminderSlot,
  );
  return typeof stored === "string" && stored.length > 0 ? stored : null;
}

/**
 * The phone's water alarm rows for the rest of today — every remaining pace
 * slot, armed in one set.
 *
 * The bridge cancels any armed id a sync does not send, and its receiver
 * cannot re-arm the next slot, so each sync hands over the whole remaining
 * day or the chain breaks after the first alert. A slot the clock has
 * already reached is not among them (the bridge arms only future rows); the
 * caller delivers that one itself, once per slot.
 */
async function readWaterAlarmInput(now: string) {
  const settings = await waterRepo.settings();
  const logs = await waterRepo.logsForDay(now.slice(0, 10));
  return {
    logsToday: waterLogInstants(logs),
    totalMl: waterTotalMl(logs),
    settings,
  };
}

async function readWaterAlarmRows(now: string) {
  return waterAlarmRows({ ...(await readWaterAlarmInput(now)), now });
}

/**
 * The phone's medicine alarm rows for the rest of today, on the same terms:
 * every remaining unanswered dose in one set, so no dose depends on the app
 * being opened again to be armed.
 */
async function readMedAlarmInput(now: string) {
  const [medications, doses, stored] = await Promise.all([
    healthRepo.listMedications(),
    healthRepo.dosesForDay(now.slice(0, 10)),
    settingsRepo.getJSON<unknown>(SETTING_KEYS.medRemindersEnabled),
  ]);
  return { medications, doses, enabled: stored !== false };
}

async function readMedAlarmRows(now: string, preview: boolean) {
  return medAlarmRows({ ...(await readMedAlarmInput(now)), now, preview });
}

/**
 * Medicine slots this phone has already announced today, whether by an OS
 * alarm or by the in-app fallback. The whole day is armed at once, so a
 * single last-slot marker cannot remember every dose that already fired.
 */
async function readMedNotifiedSlots(now: string): Promise<string[]> {
  const stored = await settingsRepo.getJSON<unknown>(
    SETTING_KEYS.medNotifiedSlots,
  );
  if (!Array.isArray(stored)) return [];
  const day = `@${now.slice(0, 10)}T`;
  return stored.filter(
    (value): value is string =>
      typeof value === "string" && value.includes(day),
  );
}

async function rememberMedNotifiedSlots(
  slots: readonly string[],
  now: string,
): Promise<void> {
  if (slots.length === 0) return;
  try {
    const existing = await readMedNotifiedSlots(now);
    await settingsRepo.setJSON(SETTING_KEYS.medNotifiedSlots, [
      ...new Set([...existing, ...slots]),
    ]);
  } catch {
    // Best effort: a failed write must not fail the rest of the sync.
  }
}

/**
 * The medicine reminder's plan: the list, today's answers and the switch, read
 * fresh every pass — a dose answered on the Health page is exactly what moves
 * the next reminder.
 */
async function readMedPlan(
  now: string,
  lastSlot: string | null,
): Promise<ReturnType<typeof planMedReminder>> {
  const input = await readMedAlarmInput(now);
  return planMedReminder({
    ...input,
    lastSlot,
    now,
  });
}

/**
 * The dose slot this device last notified for, from the settings row rather
 * than a closure: the effect re-runs on every lock/unlock, and a local mark
 * would start from null and repeat the same overdue slot.
 */
async function lastNotifiedMedSlot(): Promise<string | null> {
  const stored = await settingsRepo.getJSON<unknown>(
    SETTING_KEYS.medLastReminderSlot,
  );
  return typeof stored === "string" && stored.length > 0 ? stored : null;
}

function useReminderPoll(
  setNotifyNote: (note: string | null) => void,
  /** Desktop task poll: only while the workspace is open. */
  enabled: boolean,
  /** Android reconcile: water/medicine need the database, not the lock. */
  androidEnabled: boolean,
  locked: boolean,
  onFired: () => void,
  messages: ReminderMessages,
  permissionDeniedNote: string,
): void {
  // The Android reconcile's single-flight guard lives in a ref, not in the
  // effect: locking re-runs the effect, and a per-effect guard would let the
  // locked pass race the still-running unlocked one — whose preview-title
  // alarms could then land after the lock and sit on the lock screen until
  // the next poll. A trigger that arrives mid-run asks for one rerun with
  // the newest closure instead, so the locked (generic-title) pass still
  // happens as soon as the old one finishes.
  const androidSyncGuard = useRef<{
    running: boolean;
    rerun: boolean;
    latest: (() => Promise<void>) | null;
  }>({ running: false, rerun: false, latest: null });
  useEffect(() => {
    if (isAndroidPlatform() ? !androidEnabled : !enabled) return;
    let cancelled = false;
    // Android delivers reminders through the OS alarm clock, not this poll: the
    // process gets Dozed or killed, so a webview timer cannot fire. The bridge
    // reconciles the armed alarms with the pending rows and hands back the ids
    // that fired since the last sync; those settle here, without a second
    // notification. Desktop keeps the poll below unchanged.
    if (isAndroidPlatform()) {
      let denialReported = false;
      const guard = androidSyncGuard.current;
      const sync = async () => {
        // Mount, visibility, the interval and a water change can all ask at
        // once; one reconcile at a time keeps the armed set from racing —
        // across lock/unlock too, via the shared guard above.
        if (guard.running) {
          guard.rerun = true;
          return;
        }
        guard.running = true;
        try {
          // Never ask for permission over the lock screen. The reconcile still
          // runs while locked (the database is readable) and arms water and
          // medicine alarms, so a permission granted later in system Settings
          // already has alarms waiting, without an unlock.
          const granted = locked
            ? await notifyPermissionGranted()
            : await ensureNotifyPermission();
          if (cancelled) return;
          if (!granted && !locked && !denialReported) {
            denialReported = true;
            setNotifyNote(permissionDeniedNote);
          }
          // §13.1: only the reminders this device created are armed, notified
          // and settled here; a peer's reminder converges from its creator.
          const rows = remindableHere(
            await tasksRepo.listReminders(false),
            await localDeviceId(),
          );
          if (cancelled) return;
          const previewStored = await settingsRepo
            .getNotificationPreview()
            .catch(() => false);
          // Task titles follow the lock and preview rules even when this pass
          // runs for water/medicine behind the lock.
          const preview = locked ? false : previewStored;
          const now = localISODateTime(new Date());
          // No catch here: sending a sync without these rows would make the
          // bridge cancel the day's armed alarms, so a failed read aborts
          // the pass and the next poll retries with the set untouched.
          const [waterInput, medInput, notifiedBefore] = await Promise.all([
            readWaterAlarmInput(now),
            readMedAlarmInput(now),
            readMedNotifiedSlots(now),
          ]);
          if (cancelled) return;
          const plan = planWaterReminder({ ...waterInput, now });
          const medPlan = planMedReminder({
            ...medInput,
            lastSlot: null,
            notifiedSlots: notifiedBefore,
            now,
          });
          const waterRows = waterAlarmRows({ ...waterInput, now });
          const medRows = medAlarmRows({ ...medInput, now, preview });
          // A lock that landed while the rows were read must not let this
          // pass arm preview-title alarms behind it; the rerun the locked
          // effect asked for arms the generic set instead.
          if (cancelled) return;
          const { report, outcomes } = await syncAndroidReminders(
            rows,
            preview,
            now,
            [...waterRows, ...medRows],
          );
          if (cancelled) return;
          // Permission off: the future alarms above are armed (a later grant
          // finds them waiting), but nothing due may be consumed invisibly.
          // The fallback notifications below would show nothing, yet marking
          // their slots and settling their rows would spend reminders the
          // user never saw — so due water/medicine slots stay unmarked and
          // due task rows stay pending until permission is granted, when
          // the missed path notifies and settles them late.
          if (!granted) return;
          const delivered = report.delivered ?? [];
          // A future slot is left to the OS alarm. Once its time has passed,
          // the delivered ids say whether that exact slot was shown; only a
          // slot with no delivered alarm is shown late by the app, once.
          if (plan !== null && plan.due <= now) {
            const notified = await lastNotifiedWaterSlot();
            if (cancelled) return;
            const shownByOs = delivered.includes(waterAlarmId(plan.slot));
            if (shownByOs) {
              await settingsRepo
                .setJSON(SETTING_KEYS.waterLastReminderSlot, plan.slot)
                .catch(() => undefined);
            } else if (shouldNotifyWater(plan, notified, now)) {
              await sendNotification({ title: plan.title, body: plan.body });
              await settingsRepo
                .setJSON(SETTING_KEYS.waterLastReminderSlot, plan.slot)
                .catch(() => undefined);
            }
          }
          // Medicine is the same, except the fallback must remember every
          // dose the OS already showed this day, not just one slot.
          const deliveredMedSlots = medDeliveredSlots({
            ...medInput,
            deliveredIds: delivered,
            now,
          });
          await rememberMedNotifiedSlots(deliveredMedSlots, now);
          if (cancelled) return;
          if (medPlan !== null && medPlan.due <= now) {
            const handled = new Set([...notifiedBefore, ...deliveredMedSlots]);
            if (!handled.has(medPlan.slot)) {
              await sendNotification({
                title: medPlan.title,
                body: medNotificationBody(medPlan, locked || !previewStored),
              });
              await rememberMedNotifiedSlots([medPlan.slot], now);
            }
          }
          // Rows that came due while no alarm could fire (phone off, app
          // force-stopped): the bridge skips past-due rows and reports
          // nothing for them, so they settle here — notified late, as the
          // desktop ticker does when it next runs, with the same preview
          // rule the bridge rows follow — instead of pending forever.
          const missed = missedOutcomes(rows, report.delivered ?? [], now);
          if (missed.length > 0) {
            const text = new Map(
              reminderSyncRows(rows, preview).map((row) => [row.id, row]),
            );
            for (const outcome of missed) {
              // A lock mid-burst stops the rest: preview titles must not
              // keep landing on the lock screen.
              if (cancelled) return;
              const row = text.get(outcome.id);
              if (row) {
                await sendNotification({ title: row.title, body: row.body });
              }
            }
          }
          const settled = [...outcomes, ...missed];
          if (settled.length > 0) {
            await tasksRepo.settleReminders(settled);
            if (!cancelled) onFired();
            // Settling re-arms a repeating reminder to its next future
            // occurrence (and closes missed rows the bridge may still hold
            // an inexact alarm for): reconcile once more with the fresh
            // rows, so that state is armed — or cancelled — now, not at
            // the next app open.
            const fresh = remindableHere(
              await tasksRepo.listReminders(false),
              await localDeviceId(),
            );
            if (!cancelled) {
              const rearmedNow = localISODateTime(new Date());
              const rearmedWater = await readWaterAlarmRows(rearmedNow);
              const rearmedMed = await readMedAlarmRows(
                rearmedNow,
                locked ? false : previewStored,
              );
              if (!cancelled) {
                await syncAndroidReminders(fresh, preview, rearmedNow, [
                  ...rearmedWater,
                  ...rearmedMed,
                ]);
              }
            }
          }
        } catch {
          // Best-effort, like the desktop poll: the rows stay listed.
        } finally {
          guard.running = false;
          if (guard.rerun) {
            guard.rerun = false;
            void guard.latest?.();
          }
        }
      };
      guard.latest = sync;
      void sync();
      const nativeTimer = setInterval(
        () => void sync(),
        ANDROID_REMINDER_SYNC_MS,
      );
      // A drink moves the next reminder out; re-arm now rather than at the
      // next poll, so the OS is never holding an alarm the pace has passed.
      const stopWatchingWater = onWaterChanged(() => void sync());
      return () => {
        cancelled = true;
        clearInterval(nativeTimer);
        stopWatchingWater();
        // The next effect (lock/unlock) installs its own closure as latest;
        // until then a finishing run must not rerun this cancelled one.
        if (guard.latest === sync) guard.latest = null;
      };
    }
    const tick = createReminderTicker({
      messages,
      now: () => localISODateTime(new Date()),
      // §13.1: the same rule the Android pass applies, from the same
      // function — a reminder another device created is never due here, so it
      // is never notified and never settled here either.
      due: async (now) =>
        remindableHere(
          await tasksRepo.dueReminders(now),
          await localDeviceId(),
        ),
      settle: (outcomes) => tasksRepo.settleReminders(outcomes),
      requestPermission: ensureNotifyPermission,
      notify: ({ title, body }) => sendNotification({ title, body }),
      // Re-read every tick, so flipping the Settings toggle applies within one
      // poll. An unreadable setting answers false — the private default.
      previewEnabled: () => settingsRepo.getNotificationPreview(),
      onPermissionDenied: () => setNotifyNote(permissionDeniedNote),
      // The poll lives here so it survives navigation; an open Tasks page does
      // not, so it is told when a reminder changed (review P3-32).
      onFired,
      isCancelled: () => cancelled,
    });
    void tick();
    const timer = setInterval(() => void tick(), 30_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [
    setNotifyNote,
    enabled,
    androidEnabled,
    locked,
    onFired,
    messages,
    permissionDeniedNote,
  ]);
}

/**
 * Desktop water and medicine reminder polls. Unlike task reminders, these
 * keep firing while the app is locked (owner decision, 2026-12-16): their
 * words are generic — the medicine body goes generic while locked, so no
 * name or dose sits on the lock screen — and a reminder that waits for an
 * unlock is a reminder missed. `enabled` is therefore "the database is
 * readable" (`reminderPollsEnabled`), not the live workspace; `locked` only
 * chooses the medicine wording and forbids asking for notification
 * permission over the lock screen (an ungranted permission simply defers
 * the slot until the next unlocked tick — it is not recorded as shown).
 *
 * Android is not here: its water and medicine alarms are armed with the OS
 * by the sync in `useReminderPoll` and already fire over the lock screen.
 */
function useWaterMedPoll(enabled: boolean, locked: boolean): void {
  useEffect(() => {
    if (!enabled || isAndroidPlatform()) return;
    let cancelled = false;
    const permission = () =>
      locked ? notifyPermissionGranted() : ensureNotifyPermission();
    // Same schedule as the phone's alarms, notified through the same plugin
    // as task reminders, and polled on the same 30-second beat. The dedupe
    // is the persisted pace slot, not the arm time (which is clamped to the
    // asking minute) and not a closure variable (the effect re-runs
    // whenever the app locks or unlocks).
    let waterInFlight = false;
    const waterTick = async () => {
      if (waterInFlight) return;
      waterInFlight = true;
      try {
        const now = localISODateTime(new Date());
        const plan = await readWaterPlan(now);
        if (cancelled || plan === null) return;
        const notified = await lastNotifiedWaterSlot();
        if (cancelled || !shouldNotifyWater(plan, notified, now)) return;
        if (!(await permission())) return;
        if (cancelled) return;
        await sendNotification({ title: plan.title, body: plan.body });
        // Record the slot after showing it. A failed write is swallowed: the
        // notification was shown, and re-notifying would be the worse failure.
        await settingsRepo
          .setJSON(SETTING_KEYS.waterLastReminderSlot, plan.slot)
          .catch(() => undefined);
      } catch {
        // Best-effort, like the reminder poll: the ledger is the truth.
      } finally {
        waterInFlight = false;
      }
    };
    void waterTick();
    const waterTimer = setInterval(() => void waterTick(), 30_000);
    const stopWatchingWater = onWaterChanged(() => void waterTick());
    // The medicine reminder: the same beat, its own switch, and the same
    // persisted slot — a dose answered on the Health page moves the next one
    // in at most one tick, because the plan re-reads the answers.
    let medInFlight = false;
    const medTick = async () => {
      if (medInFlight) return;
      medInFlight = true;
      try {
        const now = localISODateTime(new Date());
        const lastSlot = await lastNotifiedMedSlot();
        const plan = await readMedPlan(now, lastSlot);
        if (cancelled || plan === null) return;
        if (!shouldNotifyMed(plan, lastSlot, now)) return;
        const preview = await settingsRepo
          .getNotificationPreview()
          .catch(() => false);
        if (!(await permission())) return;
        if (cancelled) return;
        await sendNotification({
          title: plan.title,
          body: medNotificationBody(plan, locked || !preview),
        });
        // Shown, so the slot is spent. A failed write is swallowed: repeating
        // the notification would be the worse failure.
        await settingsRepo
          .setJSON(SETTING_KEYS.medLastReminderSlot, plan.slot)
          .catch(() => undefined);
      } catch {
        // Best-effort, like the water tick: the dose rows are the truth.
      } finally {
        medInFlight = false;
      }
    };
    void medTick();
    const medTimer = setInterval(() => void medTick(), 30_000);
    return () => {
      cancelled = true;
      clearInterval(waterTimer);
      clearInterval(medTimer);
      stopWatchingWater();
    };
  }, [enabled, locked]);
}

interface BootState {
  ready: boolean;
  /** Set when the settings read itself failed — distinct from "no PIN set". */
  error: string | null;
  /**
   * Tri-state, not `PinHash | null`: the lock shell must be able
   * to tell "no PIN was ever stored" (setup is allowed) from "a PIN is stored
   * but cannot be trusted" (setup must be refused). A nullable hash cannot.
   */
  pin: PinState;
  answerHash: PinHash | null;
  question: string;
  theme: Theme;
  autoLockMinutes: number;
}

/**
 * App shell: PIN lock gates everything — first run requires
 * setting a PIN + security question, later launches show the lock screen
 * (with the question fallback). Unlocked, the shell holds the header nav,
 * the reminder polls (task paused while locked; water and medicine
 * firing through the lock) and the configurable idle
 * auto-lock. Navigation is state-based — the stack locks and has no
 * router dependency.
 */
function AppShell() {
  const [boot, setBoot] = useState<BootState>({
    ready: false,
    error: null,
    pin: { kind: "absent" },
    answerHash: null,
    question: "",
    theme: "dark",
    autoLockMinutes: DEFAULT_AUTO_LOCK_MINUTES,
  });
  const [unlocked, setUnlocked] = useState(false);
  /**
   * The finished factory-reset attempt, held in the shell's
   * TOP-LEVEL state on purpose: once `factoryReset()` resolves or throws, the
   * engine has closed the database connection, the session is over, and the
   * terminal screen below replaces the workspace with no path back. Held in
   * navigation or page state it would be reversible state for an irreversible
   * event — so it outranks every stage, including a failed boot read.
   */
  const [resetAttempt, setResetAttempt] = useState<ResetAttempt | null>(null);
  /** A "Try again" on the boot-error screen is in flight (review P3-7). */
  const [retrying, setRetrying] = useState(false);
  /**
   * The cause Rust recorded for a failed boot, when there is one (F13).
   *
   * The error screen below was written for a renderer-side read failure —
   * "the database is open, Rust never refused to boot" — but on the phone a
   * failed boot reaches the same screen, and its own first query's error
   * ("state not managed …") names the symptom, not the cause. When Rust has
   * recorded a cause, the screen shows that instead and its Try again runs
   * Rust's boot retry rather than re-reading settings that cannot answer.
   */
  const [bootFailure, setBootFailure] = useState<string | null>(null);
  /** Android key loss: fail-closed screen until the user taps wipe. */
  const [bootKeyLost, setBootKeyLost] = useState(false);
  const [keyLossBusy, setKeyLossBusy] = useState(false);
  const [keyLossError, setKeyLossError] = useState(false);
  /** First tap arms the wipe; only the second tap erases. */
  const [keyLossArmed, setKeyLossArmed] = useState(false);
  const [page, setPage] = useState<PageKey>("dashboard");
  /**
   * Where a relationship click goes: a page AND the exact row to select.
   *
   * It lives in the shell rather than inside a page because `<main>` is keyed
   * by page and remounts the whole subtree on every navigation — an intent kept
   * in a page would be gone before the page could read it. `focusedRowFor` hands
   * each page only the id that belongs to its own entity type, so a task target
   * can never select note 7.
   */
  const [focus, setFocus] = useState<LinkableEntity | null>(null);
  const [focusToken, setFocusToken] = useState(0);
  const [searchTarget, setSearchTarget] = useState<SearchResult | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  /**
   * Page history for Ctrl/Cmd+[ and ]: the pages behind and ahead of the
   * current one. A ref, not state — nothing renders from it, and the
   * navigation callbacks below read and replace it synchronously, the same
   * reason `pageRef` mirrors `page` for them.
   */
  const historyRef = useRef<PageHistory>(EMPTY_PAGE_HISTORY);
  const pageRef = useRef<PageKey>("dashboard");
  /**
   * The one way the shell changes page. Every ordinary move records the page
   * being left, so back/forward retraces sidebar presses, relationship
   * clicks and search jumps alike; a move to the page already showing
   * records nothing.
   */
  const showPage = useCallback((key: PageKey) => {
    historyRef.current = recordPageVisit(
      historyRef.current,
      pageRef.current,
      key,
    );
    pageRef.current = key;
    setPage(key);
  }, []);
  /**
   * A create shortcut's intent, held in the shell like `focus`: the page that
   * owns the form may not be mounted yet (its chunk may still be loading), so
   * the ask waits here and the page consumes it on arrival. The token makes
   * each press a fresh ask; consumption (or any ordinary navigation) clears
   * it, so revisiting the page later never creates a second item unasked.
   */
  const [createIntent, setCreateIntent] = useState<{
    kind: "note" | "task" | "expense";
    token: number;
  } | null>(null);
  const createTokenRef = useRef(0);
  const startCreate = useCallback(
    (kind: "note" | "task" | "expense") => {
      createTokenRef.current += 1;
      setCreateIntent({ kind, token: createTokenRef.current });
      setFocus(null);
      setSearchTarget(null);
      showPage(
        kind === "note" ? "notes" : kind === "task" ? "tasks" : "budget",
      );
    },
    [showPage],
  );
  const consumeCreateIntent = useCallback((token: number) => {
    setCreateIntent((current) => (current?.token === token ? null : current));
  }, []);
  /** Bumped by the refresh shortcut; part of `<main>`'s key, so the page remounts and re-reads. */
  const [refreshToken, setRefreshToken] = useState(0);
  const openEntity = useCallback(
    (entity: LinkableEntity) => {
      setFocusToken((token) => token + 1);
      setSearchTarget(null);
      setCreateIntent(null);
      setFocus(entity);
      showPage(ENTITY_PAGE[entity.type]);
    },
    [showPage],
  );
  const navigate = useCallback(
    (key: PageKey) => {
      setFocus(null);
      setSearchTarget(null);
      setCreateIntent(null);
      showPage(key);
    },
    [showPage],
  );
  /** One Ctrl/Cmd+[ or ] step: the page alone, no focus intent rides along. */
  const stepHistory = useCallback((direction: "back" | "forward") => {
    const step =
      direction === "back"
        ? pageHistoryBack(historyRef.current, pageRef.current)
        : pageHistoryForward(historyRef.current, pageRef.current);
    if (step === null) return;
    historyRef.current = step.history;
    pageRef.current = step.page;
    setFocus(null);
    setSearchTarget(null);
    setCreateIntent(null);
    setPage(step.page);
  }, []);
  /**
   * A day a backlink or a wiki link points at: the journal page, on that day.
   * Held in the shell like the search target, because `<main>` remounts and
   * the journal page can only read an intent handed to it on arrival.
   */
  const [journalFocusDate, setJournalFocusDate] = useState<string | null>(null);
  const openJournalDay = useCallback(
    (date: string) => {
      setFocusToken((token) => token + 1);
      setFocus(null);
      setSearchTarget(null);
      setCreateIntent(null);
      setJournalFocusDate(date);
      showPage("journal");
    },
    [showPage],
  );
  /** A note a wiki link named, from the Journal preview. */
  const openNoteById = useCallback(
    (id: number) => openEntity({ type: "note", id }),
    [openEntity],
  );
  const openSearchResult = useCallback(
    (result: SearchResult) => {
      setSearchOpen(false);
      if (result.entity) {
        openEntity(result.entity);
        return;
      }
      const page = specFor(result.type)?.opens.page;
      if (page === undefined) return;
      setFocusToken((token) => token + 1);
      setFocus(null);
      setCreateIntent(null);
      setSearchTarget(result);
      showPage(page);
    },
    [openEntity, showPage],
  );
  const [notifyNote, setNotifyNote] = useState<string | null>(null);
  /**
   * A synchronous mirror of `unlocked`. The listener teardown scheduled by
   * `lockNow` runs detached in the background — through locks, unlocks and
   * re-renders — so it cannot learn that the shell moved on from React state;
   * it reads this ref instead (H4).
   */
  const unlockedRef = useRef(false);
  /**
   * Generation counter for the listener teardown: every lock takes the
   * current number, so a retry loop still sleeping from an earlier lock is
   * recognised as stale the moment a newer one starts, instead of waking up
   * and closing a pairing window that was opened after it (H4).
   */
  const listenerStopEpoch = useRef(0);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  // Manual sidebar collapse to the icon rail (the ≤60rem media query does
  // the same automatically). Session-only: a small window is a momentary
  // arrangement, not a preference to store.
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [shortcutRows, setShortcutRows] = useState<
    { keys: string; label: string }[]
  >([]);
  const lastActivity = useRef(performance.now());

  /**
   * Bumped whenever the shell's reminder poll fires one. `TasksPage` keys its
   * reminders list off this (review P3-32): the poll lives in the shell so it
   * survives navigation, which means a `RemindersSection` already on screen had
   * no way to learn a reminder had been marked fired — so it kept showing a
   * fired reminder as pending until the user navigated away and back.
   */
  const [remindersFired, setRemindersFired] = useState(0);
  const onReminderFired = useCallback(
    () => setRemindersFired((n) => n + 1),
    [],
  );

  /**
   * Quick capture, from anywhere.
   *
   * The dialog lives in the shell rather than on the Inbox page because the
   * point of capture is that you do not have to go somewhere first: one
   * keystroke anywhere writes the memo. `capturesMade` tells an Inbox page that
   * is already on screen to re-read, the same channel the reminder poll uses.
   */
  const toast = useToast();
  const t = useT();
  const plural = usePlural();
  const reminderMessages = useMemo<ReminderMessages>(
    () => ({
      remindersTitle: t("session.remindersTitle"),
      remindersDue: (count) => plural("session.remindersDue", count),
      previewTitle: (title) => t("session.previewTitle", { title }),
      dueTitle: t("session.dueTitle"),
      dueBody: t("session.dueBody"),
    }),
    [t, plural],
  );
  // The window title names the screen (review #30): the shell has one h1 and a
  // sidebar, but the OS window and the browser tab offered only "Purple Memo".
  const pageLabel = t(sectionLabel(page));
  const windowTitle =
    unlocked && resetAttempt === null
      ? `${pageLabel} — Purple Memo`
      : "Purple Memo";
  useEffect(() => {
    document.title = windowTitle;
    // `document.title` does not move a Tauri window: the native title is the
    // one in the taskbar, and it needs `setTitle` (checked in the running app,
    // 2026-12-13). Mobile has no title bar, so the webview document is enough.
    if (isAndroidPlatform()) return;
    void import("@tauri-apps/api/window")
      .then(({ getCurrentWindow }) => getCurrentWindow().setTitle(windowTitle))
      .catch(() => undefined);
  }, [windowTitle]);
  const notificationsBlocked = t("shell.notificationsBlocked");
  const listenerStopFailed = t("shell.listenerStopFailed");
  const [captureOpen, setCaptureOpen] = useState(false);
  const [captureText, setCaptureText] = useState("");
  const [captureError, setCaptureError] = useState<string | null>(null);
  const capturingRef = useRef(false);
  /** One in-flight widget claim at a time across poll triggers. */
  const widgetPollBusyRef = useRef(false);
  const [capturing, setCapturing] = useState(false);
  const [capturesMade, setCapturesMade] = useState(0);
  /** What the line reads as, shown as removable chips under the memo. */
  const captureQuick = useQuickAdd(captureText, "capture");

  const openCapture = useCallback(() => {
    setCaptureError(null);
    setCaptureOpen(true);
  }, []);

  const submitCapture = async () => {
    if (capturingRef.current) return;
    if (captureText.trim().length === 0) {
      setCaptureError(t("capture.empty"));
      return;
    }
    capturingRef.current = true;
    setCapturing(true);
    setCaptureError(null);
    try {
      const id = await inboxRepo.create(captureText);
      setCaptureText("");
      captureQuick.reset();
      setCaptureOpen(false);
      setCapturesMade((n) => n + 1);
      // One tap reverses a reading the writer did not mean: the capture is
      // deleted, and the inbox re-reads because `capturesMade` moved again.
      toast.success(t("capture.saved"), {
        label: t("common.undo"),
        run: () => {
          void inboxRepo
            .deleteItem(id)
            .then(() => setCapturesMade((n) => n + 1))
            .catch(() => undefined);
        },
      });
    } catch (e) {
      setCaptureError(errText(e));
    } finally {
      capturingRef.current = false;
      setCapturing(false);
    }
  };

  /**
   * Back up now (Ctrl/Cmd+Shift+B): the same one-tap export Today's banner
   * runs — save dialog, archive, record — through the shared
   * `exportBackupToFile`. The password choice stays a Settings decision; this
   * is the plain backup. Imported lazily so the backup module stays out of
   * the shell's startup graph (audit M7), the way the search dialog is.
   */
  const backingUpRef = useRef(false);
  const backUpNow = useCallback(async () => {
    if (backingUpRef.current) return;
    backingUpRef.current = true;
    try {
      const { exportBackupToFile } = await import("./lib/backupExport.ts");
      const exported = await exportBackupToFile({
        title: t("settings.saveBackupTitle"),
        filterName: t("settings.backupFilter"),
      });
      // A cancelled dialog wrote nothing, so there is nothing to announce.
      if (exported === null) return;
      toast.success(
        t("settings.backupSaved", {
          path: exported.path,
          rows: exported.rows,
          photos: exported.photos,
        }),
      );
    } catch (e) {
      toast.error(errText(e));
    } finally {
      backingUpRef.current = false;
    }
  }, [t, toast]);

  /**
   * Sync now (Ctrl/Cmd+Shift+S). The desktop is the side that listens — the
   * phone connects and syncs — so the desktop's half of "sync now" is making
   * sure the paired phone's window is up, the same reachability call unlock
   * makes, and saying plainly what stands in the way when it cannot be.
   */
  const syncingRef = useRef(false);
  const syncNow = useCallback(async () => {
    if (syncingRef.current) return;
    syncingRef.current = true;
    try {
      const outcome = await ensurePairedPhoneReachableNow();
      if (outcome === "opened" || outcome === "busy") {
        toast.info(t("shortcuts.syncReady"));
      } else if (outcome === "no-pin") {
        toast.info(t("shortcuts.syncNoPhone"));
      } else if (outcome === "off") {
        toast.info(t("shortcuts.syncOff"));
      } else if (outcome === "failed") {
        toast.error(t("shortcuts.syncFailed"));
      }
      // "mobile" cannot happen here: this handler is desktop-only, and the
      // phone shell owns its own sync surface.
    } catch (e) {
      toast.error(errText(e));
    } finally {
      syncingRef.current = false;
    }
  }, [t, toast]);

  /**
   * Shared text becomes a capture — but only once the workspace is unlocked.
   *
   * The native side drops the share in `ShareIntake` and never writes it: the
   * pull happens here, behind the lock-screen check, so a share delivered while
   * the notebook is locked waits instead of bypassing the PIN.
   *
   * The webview has no event for a share — the activity stores it and says
   * nothing — so the pull runs on unlock, on coming back to the foreground (the
   * writer just left the other app), and on a slow poll for a share that arrives
   * with Purple Memo already on screen.
   */
  useEffect(() => {
    if (!isAndroidPlatform() || !unlocked) return;
    let cancelled = false;
    const pull = () => {
      void takeSharedText().then(async (shared) => {
        if (shared === null || cancelled) return;
        try {
          // A share over the size bound is kept, not dropped: the capture says
          // in the active locale that only its beginning arrived.
          const body = shared.truncated
            ? `${shared.text}\n\n${t("capture.shareTruncated")}`
            : shared.text;
          await inboxRepo.create(body);
          if (cancelled) return;
          setCapturesMade((n) => n + 1);
          toast.success(t("capture.shared"));
        } catch {
          // Best-effort: the text was taken, and there is nowhere to put it back.
        }
      });
    };
    pull();
    const check = () => {
      if (document.visibilityState === "visible") pull();
    };
    document.addEventListener("visibilitychange", check);
    const timer = setInterval(check, 15_000);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", check);
      clearInterval(timer);
    };
  }, [unlocked, toast, t]);

  /**
   * A home-screen widget's tap is one action waiting behind the lock (Batch 7).
   *
   * The widget itself stores nothing but the action string and opens the app;
   * the write happens here, and only once `unlocked` is true — the same gate the
   * share sheet above already passes. A tap that arrives while the notebook is
   * locked waits in the slot, and `applyWidgetAction` refuses outright if it is
   * ever called without the lock open.
   *
   * `capture` opens the memo box rather than writing, because a capture is a
   * text the user is about to type.
   */
  useEffect(() => {
    if (!isAndroidPlatform() || !unlocked) return;
    let cancelled = false;
    const pull = () => {
      if (cancelled || widgetPollBusyRef.current) return;
      widgetPollBusyRef.current = true;
      void (async () => {
        try {
          // Claim first (native take is one atomic read-and-remove), then
          // check the lock and workspace epoch again before any dispatch. A
          // write already committed before a lock/reset is an accepted
          // pre-lock write; a discarded action gets no notice at all.
          const action = await takeWidgetAction();
          if (action === null || cancelled || !unlockedRef.current) return;
          const currentEpoch = await getWidgetEpoch();
          if (
            cancelled ||
            !unlockedRef.current ||
            currentEpoch !== action.epoch
          ) {
            return;
          }
          const outcome = await applyWidgetAction(action, {
            unlocked: unlockedRef.current,
            currentEpoch,
            today: todayLocal(),
            done: (uid, day) => tasksRepo.completeTaskByUid(uid, day),
            markHabitDone: (uid, day) => habitsRepo.markDoneByUid(uid, day),
          });
          if (cancelled || !unlockedRef.current) return;
          if (outcome === "capture" || outcome === "done") {
            // Never open a box or show a success notice after the epoch moved.
            if ((await getWidgetEpoch()) !== action.epoch) return;
            if (cancelled || !unlockedRef.current) return;
            if (outcome === "capture") {
              openCapture();
              return;
            }
            toast.success(
              t(
                action.kind === "task" ? "widget.taskDone" : "widget.habitDone",
              ),
            );
            return;
          }
          if (outcome === "failed") {
            if ((await getWidgetEpoch()) !== action.epoch) return;
            toast.error(t("widget.tapFailed"));
          }
          // "noop" (row deleted/moved/already answered), "locked" and
          // "stale" wrote nothing: no notice, success or otherwise.
        } finally {
          widgetPollBusyRef.current = false;
        }
      })();
    };
    pull();
    const check = () => {
      if (document.visibilityState === "visible") pull();
    };
    document.addEventListener("visibilitychange", check);
    const timer = setInterval(check, 15_000);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", check);
      clearInterval(timer);
    };
  }, [unlocked, toast, t, openCapture]);

  const loadSecurity = useCallback(async (): Promise<SecurityReload> => {
    try {
      // The PIN is read RAW and classified: `getJSON` returns
      // null for a row that does not exist AND for one whose JSON is
      // unparseable, and telling those apart is the whole fail-closed rule.
      //
      // Raced against a timeout (review P3-8). These are five local reads
      // against an open database, so they are fast or they have failed — and a
      // hung `invoke` used to leave the user on the skeleton for the life of
      // the process, with no error and no way forward. Timing out turns that
      // into the error screen, which is both honest and retryable.
      const [pinRaw, answerRaw, question, theme, minutes, locale] =
        await Promise.race([
          Promise.all([
            settingsRepo.getRaw(SETTING_KEYS.pinHash),
            settingsRepo.getRaw(SETTING_KEYS.securityAnswerHash),
            settingsRepo.getJSON<string>(SETTING_KEYS.securityQuestion),
            settingsRepo.getTheme(),
            settingsRepo.getAutoLockMinutes(),
            settingsRepo.getLocale(),
          ]),
          rejectAfter(SECURITY_LOAD_TIMEOUT_MS),
        ]);
      // The stored choice wins; with no stored row, keep the browser language
      // detected at startup. Rust learns it too (D7): the tray and the
      // boot-failure dialogs are built before this catalogue exists.
      const activeLocale = locale ?? detectInitialLocale();
      // A Burmese install needs its catalogue before the shell paints (M7).
      // English is built in, so this resolves at once for most users.
      await loadLocaleCatalogue(activeLocale);
      setLocale(activeLocale);
      publishUiLocale(activeLocale);
      const nextTheme = theme ?? "dark";
      document.documentElement.dataset.theme = nextTheme;
      applyThemeChrome(nextTheme);
      // `error: null` here is the ONLY place that error is cleared, so a
      // failed reload can never be forgotten by a later unrelated state
      // update (review P2-2).
      //
      // The answer hash is classified exactly like the PIN (G1): `getJSON`
      // would collapse corrupt JSON to `null` and pass any parseable value
      // ({}, 42, `{ iterations: 1 }`) straight through as a `PinHash`, so a
      // downgraded or malformed row from a crafted backup would reach
      // `verifyAnswer` as trusted material. Absent and unreadable both
      // normalise to `null` — recovery unavailable, lock screen fails closed —
      // and `pinResetBlocked` re-checks the shape before any write.
      const answerState = classifyPin(answerRaw);
      setBootFailure(null);
      setBoot({
        ready: true,
        error: null,
        pin: classifyPin(pinRaw),
        answerHash: answerState.kind === "stored" ? answerState.hash : null,
        question:
          typeof question === "string" && question.length > 0
            ? question
            : translate(activeLocale, "lock.setup.question"),
        theme: nextTheme,
        autoLockMinutes: minutes ?? DEFAULT_AUTO_LOCK_MINUTES,
      });
      return { ok: true };
    } catch (e) {
      // A failed settings read is NOT "first run". Falling through to the
      // setup screen would invite a PIN overwrite — e.g. right after a
      // backup import reload. Surface the failure instead
      //
      // The raw reason is stored; the prefix is translated at the point of
      // display so switching language does not require re-reading the database.
      const error = errText(e);
      setBoot((b) => ({ ...b, ready: true, error }));
      // F13: when Rust's boot is what failed, its recorded cause is the
      // honest error for the screen — this read's own error only names the
      // symptom ("state not managed …"). Async and best-effort: no recorded
      // failure leaves the screen exactly as it was.
      void readBootStatus().then((status) => {
        setBootFailure(status.state === "failed" ? status.error : null);
        setBootKeyLost(status.state === "failed" && status.keyLost === true);
      });
      return { ok: false, error };
    }
  }, []);

  useEffect(() => {
    // F13: the first read waits for Rust's boot to settle. The WebView can
    // be live half a second before the database key is even unwrapped, and
    // a read issued in that window fails with "state not managed" — which
    // this shell then showed as a database error for the whole session,
    // even though boot succeeded moments later. Later reads (unlock,
    // settings changes, retries) call `loadSecurity` directly: boot has
    // long settled by then.
    void (async () => {
      await waitForBoot();
      await loadSecurity();
    })();
  }, [loadSecurity]);

  /**
   * Try again after a recorded boot failure (F13): ask Rust to run boot
   * again — the retry its own boot-failure dialog offers — then wait for
   * the recorded phase to settle and read once. A successful boot also
   * reloads the window, which restarts this shell on the managed state, so
   * the read is the fallback for a window that stays up. If the attempt
   * fails too, Rust records the new cause and the screen shows it.
   */
  const retryAfterBootFailure = useCallback(async (): Promise<void> => {
    setRetrying(true);
    try {
      await retryBoot();
      const status = await waitForBoot();
      if (status.state === "failed") {
        setBootFailure(status.error);
        setBootKeyLost(status.keyLost === true);
        return;
      }
      await loadSecurity();
    } catch {
      // The retry could not even be invoked; the recorded cause (if any)
      // is still the screen's text, and the button below is live again.
    } finally {
      setRetrying(false);
    }
  }, [loadSecurity]);

  /**
   * Whether the engine's database is still reachable (H6).
   *
   * `factoryReset()` throws both BEFORE the engine closed anything — it could
   * not record the reset marker, so the row it returns says "nothing was
   * deleted" — and AFTER: a worker panic with the connection already gone.
   * The two arrive here as the same `ipc-error`, and only the second one has a
   * closed database. A read that answers proves the first, so the probe is the
   * missing signal: the engine's own error paths run either before the close
   * or after it, never "deleted everything but left the connection open".
   *
   * Bounded and fail-closed: a probe that hangs or fails reads as "closed",
   * which is exactly the behaviour the app had before this existed — hold the
   * attempt and show the terminal screen.
   */
  const databaseStillOpen = async (): Promise<boolean> => {
    try {
      await Promise.race([
        settingsRepo.getRaw(SETTING_KEYS.pinHash),
        rejectAfter(RESET_DB_PROBE_TIMEOUT_MS),
      ]);
      return true;
    } catch {
      return false;
    }
  };

  /**
   * D1's "Retry reset": drop the attempt and go back to Settings → Danger
   * zone — the workspace re-arms the moment the attempt is gone (the gates
   * below key off it), and the page is forced so a stale `page` cannot drop
   * the user onto a dead screen over a database the engine may have closed.
   * Deliberately not a second path to `factoryReset()`: the ack checkbox and
   * the two-step ConfirmButton stay in the desktop's SettingsPage, the phone's
   * two-step confirmation stays in the mobile Settings, and this is never a
   * restart.
   */
  const retryReset = () => {
    setResetAttempt(null);
    showPage("settings");
    // Key-loss wipe retry returns to the fail-closed key-loss screen: the
    // database never opened, so Settings behind it is never shown.
    if (bootKeyLost) return;
    // The workspace behind the result screen is not a place back should
    // return to; history starts again from Settings.
    historyRef.current = EMPTY_PAGE_HISTORY;
  };

  /**
   * Where every finished factory-reset attempt lands — the desktop Settings
   * handler and the phone Settings' danger zone are both paths onto this one
   * terminal screen.
   *
   * Two decisions ride here rather than in the page:
   *
   * - **A throw is terminal only when the database is actually gone (H6).**
   *   If a read still answers, the engine aborted before it closed or deleted
   *   anything, so the session is intact: the user stays where they are, the
   *   vault keys stay usable, and the engine's own reason is shown where they
   *   still stand — beside the button they will press again. Evicting them
   *   onto a screen that asserts "the database connection is closed" would be
   *   false, and its "close Purple Memo and start it yourself" would hide the
   *   window to the tray instead of quitting (H6).
   * - **Holding the attempt ends the workspace behind it (H3).** Vault keys
   *   are dropped and the shell's modals closed the moment the screen takes
   *   over: a completed wipe must not leave CryptoKeys in renderer memory,
   *   and a blocked one must not leave a Ctrl+K dialog armed behind the
   *   result screen.
   */
  const handleResetFinished = async (attempt: ResetAttempt) => {
    if (attempt.kind === "ipc-error" && (await databaseStillOpen())) {
      toast.error(attempt.error);
      return;
    }
    setCaptureOpen(false);
    setSearchOpen(false);
    setShortcutsOpen(false);
    // Best-effort, for the reason `lockSession` catches it: the cache is
    // memory, and the terminal screen must appear whether or not clearing
    // it worked.
    try {
      vaultRepo.lockVault();
    } catch {
      // Nothing is left decryptable by this failing; the attempt still has
      // to be held.
    }
    setResetAttempt(attempt);
  };

  /**
   * Lock now: drops the vault keys too (auto-lock bounds) and ends
   * the pairing window. The rules live in `lockSession`, which
   * is tested — including that the shell locks even if a step fails.
   */
  const lockNow = useCallback(() => {
    const epoch = listenerStopEpoch.current + 1;
    listenerStopEpoch.current = epoch;
    lockSession({
      lockVault: () => vaultRepo.lockVault(),
      // §11.5: locking ends the pairing window, and `pairing_close`
      // resolves only once the port is refused — so the lock screen is never
      // raised over a socket that still accepts a phone. A close that fails
      // is retried and reported by the teardown instead of being swallowed
      // (N4).
      // Durable pairing: when the toggle says the paired phone may stay
      // connected, the port STAYS UP across a lock — the lock screen is a
      // locked notebook, not a sleeping radio (the approved design). With
      // the toggle off, this is the §11.5 stop as before.
      stopListeners: () =>
        pairedPhoneReachabilityEnabled().then((reachable) => {
          if (reachable) return undefined;
          // The lock-scoped close (D2a): raises the epoch first, so a
          // pairing_open in flight cannot bind behind the lock screen.
          return pairingRepo.closeForLock();
        }),
      onLocked: () => {
        unlockedRef.current = false;
        setUnlocked(false);
        // The home-screen widgets must not keep showing task and habit titles
        // once the workspace is locked; publish a blank mirror beside the lock.
        void clearWidgetMirror();
      },
      // A listener that survived every retry still accepts a phone,
      // and the shell is locked. `notifyNote` renders only
      // on the Dashboard and Tasks pages — never on the lock screen where this
      // lands — so it is ALSO raised as a toast: `ToastProvider` wraps the
      // whole shell, including the lock screen, and says it out loud the moment
      // it happens. The note stays behind for the unlocked workspace.
      onListenerStopFailed: () => {
        setNotifyNote(listenerStopFailed);
        toast.error(listenerStopFailed);
      },
      // This teardown belongs to this lock. Once the shell unlocks — or a
      // newer lock supersedes it — it retires silently: a retry still
      // sleeping from the previous session must never wake up and close a
      // pairing window the user has just opened (H4). Only the attempt
      // already in flight (bounded by `LISTENER_STOP_TIMEOUT_MS`) can still
      // land after the flip.
      isCancelled: () =>
        unlockedRef.current || listenerStopEpoch.current !== epoch,
    });
  }, [listenerStopFailed, toast]);

  // §11.5: app background ends the pairing window, exactly like the lock —
  // unless durable pairing says the phone may stay connected. The webview
  // reports a hidden document when the window is minimised or the phone app
  // leaves the foreground; closing is idempotent.
  useEffect(() => {
    const onHidden = () => {
      if (document.visibilityState !== "hidden") return;
      void pairedPhoneReachabilityEnabled()
        .then((reachable) => {
          if (!reachable) return pairingRepo.close();
          return undefined;
        })
        .catch(() => {});
    };
    document.addEventListener("visibilitychange", onHidden);
    return () => document.removeEventListener("visibilitychange", onHidden);
  }, []);

  /**
   * Cache eviction on pause (decision 6): when the phone goes to the background
   * nothing decrypted may linger in memory, even inside the 1-minute grace that
   * keeps the session itself unlocked. Best-effort — the timer that decides the
   * lock must not depend on this succeeding.
   */
  const evictCachesOnBackground = useCallback(() => {
    try {
      vaultRepo.lockVault();
    } catch (e) {
      toast.error(errText(e));
    }
  }, [toast]);

  /**
   * Entering the shell always re-reads the security state first,
   * and may only do so on a SUCCESSFUL read (review P2-2).
   *
   * `LockScreen` writes a NEW pin hash on the forgot-PIN reset path before
   * calling this, so unlocking without reloading left `boot.pin` pointing at
   * the old hash: the very next lock rejected the user's new PIN and still
   * accepted the old one. This used to call `setUnlocked(true)` unconditionally
   * — so when the reload itself failed the error was set but never shown, the
   * shell stayed on the pre-reload trust root, and the failure was invisible.
   * `reloadOpensEntry` is the gate; the message it leaves behind is what
   * `shellStage` puts on screen.
   */
  const enterWorkspace = useCallback(async () => {
    const reload = await loadSecurity();
    if (!reloadOpensEntry(reload)) return;
    lastActivity.current = performance.now();
    unlockedRef.current = true;
    setUnlocked(true);
    // Durable pairing: the remembered phone's window comes back up on
    // unlock (and on every unlock — a laptop that slept mid-sync rebinds it
    // here). Best-effort: an unreachable phone is a retry away, never a
    // workspace that fails to open.
    void ensurePairedPhoneReachableNow().catch(() => undefined);
    void trashRepo.purge().catch((e) => {
      toast.error(errText(e));
    });
  }, [loadSecurity, toast]);

  // While the terminal reset screen holds an attempt, this is not a
  // workspace session any more (H3): no poller may keep reading the database
  // the engine closed, no idle timer may `lockNow()` underneath the result
  // screen — which would strand "Retry reset" on the lock screen — and no
  // shortcut may arm a modal that is not on screen. Dropping the attempt (the
  // Retry button) re-arms all of it, which is the whole of D1's return path.
  const workspaceLive = unlocked && resetAttempt === null;

  // Idle auto-lock: any pointer/keyboard/scroll activity resets the
  // clock; a tick every 15 s checks the configured window (0 = never).
  //
  // Scrolling counts as activity. Reading a long note is the one
  // thing a user does without ever clicking or typing, and it used to be the
  // way to be locked out mid-page — the wheel is the app's busiest input. Both
  // new listeners are passive: they never call `preventDefault`, and scrolling
  // must not wait on a lock-timer bookkeeping write.
  useEffect(() => {
    if (!workspaceLive) return;
    lastActivity.current = performance.now();
    const markActive = () => {
      lastActivity.current = performance.now();
    };
    window.addEventListener("pointerdown", markActive);
    window.addEventListener("keydown", markActive);
    window.addEventListener("wheel", markActive, { passive: true });
    window.addEventListener("touchmove", markActive, { passive: true });
    const timer = setInterval(() => {
      if (
        isIdle(lastActivity.current, performance.now(), boot.autoLockMinutes)
      ) {
        lockNow();
      }
    }, 15_000);
    return () => {
      window.removeEventListener("pointerdown", markActive);
      window.removeEventListener("keydown", markActive);
      window.removeEventListener("wheel", markActive);
      window.removeEventListener("touchmove", markActive);
      clearInterval(timer);
    };
  }, [workspaceLive, boot.autoLockMinutes, lockNow]);

  const reminderPolls = reminderPollsEnabled({
    bootReady: boot.ready,
    bootError: boot.error !== null,
    resetActive: resetAttempt !== null,
    unlocked,
  });
  useReminderPoll(
    setNotifyNote,
    reminderPolls.task,
    reminderPolls.waterMed,
    !unlocked,
    onReminderFired,
    reminderMessages,
    notificationsBlocked,
  );
  useWaterMedPoll(reminderPolls.waterMed, !unlocked);

  // The overlay lists shortcuts by reading `data-shortcut` off the controls
  // themselves, so the help can never drift from what the app actually binds.
  useEffect(() => {
    if (!shortcutsOpen) return;
    setShortcutRows(
      Array.from(document.querySelectorAll<HTMLElement>("[data-shortcut]")).map(
        (el) => ({
          keys: el.dataset.shortcut ?? "",
          label: (el.getAttribute("aria-label") ?? el.textContent ?? "")
            .replace(/\s+/g, " ")
            .trim(),
        }),
      ),
    );
  }, [shortcutsOpen]);

  // Shortcuts: `?` opens the list, Ctrl/Cmd+1..7 walk the sidebar,
  // Ctrl/Cmd+, is Settings, Ctrl/Cmd+[ and ] step through page history, the
  // create chords (N, Shift+T/E/J) open the same forms their pages open,
  // Shift+B backs up, Shift+S gets ready to sync, F5/Ctrl+R refreshes the
  // page, Ctrl/Cmd+L locks, Ctrl/Cmd+Shift+M captures a memo from anywhere.
  //
  // All are ignored while typing in a field — the create/app chords follow
  // the Ctrl+Shift+M precedent rather than firing mid-sentence — and all do
  // nothing while a dialog is open, so no shortcut stacks a second dialog or
  // navigates out from under one (Escape/Tab belong to the dialog itself).
  // Refresh is the one exception to the typing rule: F5 and Ctrl+R are
  // always swallowed, because left alone the WebView reloads the whole app
  // back to the lock screen, draft and all; while typing or in a dialog the
  // swallow is all that happens.
  //
  // `data-shortcut` on the sidebar buttons (and the row source beside them
  // for shortcuts with no button of their own) is what the help overlay
  // reads, so a shortcut cannot exist without being listed.
  //
  // Modifiers are `||`, never `&&`: Ctrl+Meta is a chord no desktop keyboard
  // sends, so the capture shortcut silently never fired on Windows — the label
  // said Ctrl+Shift+M and the handler wanted Ctrl+Cmd+Shift+M.
  useEffect(() => {
    if (!workspaceLive) return;
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const typing =
        target?.tagName === "INPUT" ||
        target?.tagName === "TEXTAREA" ||
        target?.tagName === "SELECT" ||
        target?.isContentEditable === true;
      const dialogOpen = document.querySelector("[role=dialog]") !== null;
      const mod = (e.ctrlKey || e.metaKey) && !e.altKey;
      const key = e.key.toLowerCase();
      // Refresh first, before the typing guard, so the WebView never gets
      // the keystroke. The phone shell owns its own surface, so on Android
      // even this stays out of the way.
      if (
        !isAndroidPlatform() &&
        (e.key === "F5" || (mod && !e.shiftKey && key === "r"))
      ) {
        e.preventDefault();
        if (!typing && !dialogOpen) {
          setRefreshToken((token) => token + 1);
        }
        return;
      }
      // App-wide modifier chords still work while typing: Ctrl+K, Ctrl+L
      // and Ctrl+Shift+M take no printable text, so a focused field has no
      // claim on them. Every other shortcut stays out of the user's typing.
      if (!dialogOpen && mod && !e.shiftKey && key === "k") {
        e.preventDefault();
        setSearchOpen(true);
        return;
      }
      if (!dialogOpen && mod && !e.shiftKey && key === "l") {
        e.preventDefault();
        lockNow();
        return;
      }
      if (!dialogOpen && mod && e.shiftKey && key === "m") {
        e.preventDefault();
        openCapture();
        return;
      }
      if (typing) return;
      // Don't stack a second dialog on top of an open one, or act behind it.
      if (dialogOpen) return;
      if (e.key === "?") {
        e.preventDefault();
        setShortcutsOpen(true);
      } else if (isAndroidPlatform()) {
        // Everything below is the desktop shell's: the phone has its tabs
        // and FAB, and its page state is not this shell's to move.
        return;
      } else if (mod && !e.shiftKey && /^[1-7]$/.test(key)) {
        // The sidebar's own table, in its own order — no second list to drift.
        const item = NAV_ITEMS[Number(key) - 1];
        if (item === undefined) return;
        e.preventDefault();
        navigate(item.key);
      } else if (mod && !e.shiftKey && key === ",") {
        e.preventDefault();
        navigate("settings");
      } else if (mod && !e.shiftKey && key === "[") {
        e.preventDefault();
        stepHistory("back");
      } else if (mod && !e.shiftKey && key === "]") {
        e.preventDefault();
        stepHistory("forward");
      } else if (mod && !e.shiftKey && key === "n") {
        e.preventDefault();
        startCreate("note");
      } else if (mod && e.shiftKey && key === "t") {
        e.preventDefault();
        startCreate("task");
      } else if (mod && e.shiftKey && key === "e") {
        e.preventDefault();
        startCreate("expense");
      } else if (mod && e.shiftKey && key === "j") {
        e.preventDefault();
        openJournalDay(todayLocal());
      } else if (mod && e.shiftKey && key === "b") {
        e.preventDefault();
        void backUpNow();
      } else if (mod && e.shiftKey && key === "s") {
        e.preventDefault();
        void syncNow();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [
    workspaceLive,
    lockNow,
    openCapture,
    navigate,
    stepHistory,
    startCreate,
    openJournalDay,
    backUpNow,
    syncNow,
  ]);

  // Every branch below comes from `shellStage`, so the order in which the
  // shell prefers screens — a failed security read ahead of every lock screen,
  // an open session ahead of both — is stated once and tested, not implied by
  // the order of these branches (review P2-2).
  const stage = shellStage({
    ready: boot.ready,
    unlocked,
    error: boot.error,
    pin: boot.pin,
    answerHash: boot.answerHash,
  });

  // The terminal reset screen comes FIRST: after any factory-reset
  // attempt — complete, blocked, or thrown — every DB command fails closed and
  // there is no path back into the workspace, so nothing below may render.
  // "Retry reset" on that screen returns here with the outcome dropped: the
  // desktop workspace remounts at Settings with the acknowledgement freshly
  // unticked, and the phone shell remounts at its own landing route (its tab
  // state lives inside the shell this branch unmounts).
  if (resetAttempt !== null) {
    return <ResetResultScreen attempt={resetAttempt} onRetry={retryReset} />;
  }

  if (stage === "booting") {
    return (
      <div className="lock-wrap">
        <div className="entry-form vault-narrow">
          <Skeleton variant="icon" />
          <Skeleton variant="card" />
        </div>
      </div>
    );
  }

  // FixWave Session 3: Android key loss is fail-closed and silent destruction
  // is gone. The recovery area is erased only after this explicit tap, which
  // runs the recorded-only-until-complete reset coordinator.
  if (stage === "error" && bootKeyLost && bootFailure !== null) {
    return (
      <div className="lock-wrap">
        <div className="entry-form vault-narrow">
          <div className="lock-brand-head">
            <h1 className="editor-title">{t("reset.keyLossTitle")}</h1>
            <p className="page-subtitle">{t("reset.keyLossBody")}</p>
          </div>
          {/* No raw Rust diagnostic here: the body above already says, in
              the chosen language, what happened and what the wipe does. */}
          {keyLossError && (
            <p className="alert alert-error" role="alert">
              {t("reset.keyLossFailed")}
            </p>
          )}
          <div className="editor-actions">
            <button
              type="button"
              className="btn btn-danger"
              disabled={keyLossBusy}
              onClick={() => {
                if (keyLossBusy) return;
                if (!keyLossArmed) {
                  setKeyLossArmed(true);
                  return;
                }
                setKeyLossBusy(true);
                setKeyLossError(false);
                void keyLossWipe()
                  .then((outcome) => {
                    // Keep bootKeyLost true so a retry from an incomplete
                    // outcome returns to this fail-closed screen, not to a
                    // workspace whose database never opened.
                    setResetAttempt(resetAttemptFromOutcome(outcome));
                  })
                  .catch(() => {
                    setKeyLossArmed(false);
                    setKeyLossError(true);
                  })
                  .finally(() => setKeyLossBusy(false));
              }}
            >
              {keyLossBusy
                ? t("reset.keyLossWiping")
                : keyLossArmed
                  ? t("reset.keyLossConfirm")
                  : t("reset.keyLossWipe")}
            </button>
          </div>
        </div>
      </div>
    );
  }

  // The settings read failed while locked: show the error, never the setup
  // screen — setup would overwrite an existing PIN. This is also where a
  // failure that happened mid-session lands the moment the app locks.
  if (stage === "error") {
    return (
      <div className="lock-wrap">
        <div className="entry-form vault-narrow">
          <p className="alert alert-error" role="alert">
            {bootFailure !== null
              ? t("shell.error.bootFailed", { error: bootFailure })
              : t("shell.error.readDb", { error: boot.error ?? "" })}
          </p>
          {/* Retry rather than "restart and hope" (review P3-7). This screen is
              the frontend's own failure to read the settings — the database is
              open, Rust never refused to boot — so the read is genuinely worth
              trying again: a transient SQLITE_BUSY or a momentarily locked
              credential store both clear on their own, and telling someone to
              relaunch a desktop app over it costs them their session. */}
          <div className="editor-actions">
            <button
              type="button"
              className="btn btn-primary"
              disabled={retrying}
              onClick={() => {
                if (bootFailure !== null) {
                  // F13: the database never opened, so re-reading settings
                  // cannot succeed — run Rust's boot retry instead.
                  void retryAfterBootFailure();
                } else {
                  setRetrying(true);
                  void loadSecurity().finally(() => setRetrying(false));
                }
              }}
            >
              {retrying ? t("common.retrying") : t("common.tryAgain")}
            </button>
            {/* With a recorded boot failure there is no open workspace to
                lock; the button only decorated the dead end (F13). */}
            {bootFailure === null && (
              <button type="button" className="btn btn-ghost" onClick={lockNow}>
                {t("shell.lock")}
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  if (stage !== "workspace") {
    // Fail closed: the setup screen overwrites the PIN without
    // verifying the old one, so it is reachable ONLY when no PIN has ever
    // been stored. `classifyPin` is what makes that checkable.
    if (stage === "setup") {
      // Passed directly, not wrapped in `void` (G4): the screen awaits the
      // returned promise so a failed entry surfaces as an error on the form
      // instead of a dropped promise.
      return <SetupScreen onDone={enterWorkspace} initialTheme={boot.theme} />;
    }
    if (stage === "locked" && boot.pin.kind === "unreadable") {
      return <LockedScreen reason={boot.pin.reason} />;
    }
    return (
      <LockScreen
        pinHash={boot.pin.kind === "stored" ? boot.pin.hash : undefined}
        question={boot.question}
        answerHash={boot.answerHash}
        onUnlock={enterWorkspace}
      />
    );
  }

  // Android runs the mobile shell — bottom tabs, the More sheet, the creation
  // FAB and the 1-minute background grace. Desktop keeps the sidebar workspace
  // exactly as it was, so nothing below this branch changes there.
  if (isAndroidPlatform()) {
    return (
      <Suspense
        fallback={
          <div className="page-loading" role="status" aria-busy="true">
            <Skeleton variant="card" />
          </div>
        }
      >
        <MobileShell
          onLock={lockNow}
          onBackground={evictCachesOnBackground}
          onResetFinished={handleResetFinished}
          onSecurityChanged={() => void loadSecurity()}
        />
        <CaptureDialog
          open={captureOpen}
          text={captureText}
          error={captureError}
          capturing={capturing}
          quick={captureQuick}
          onText={setCaptureText}
          onSubmit={() => void submitCapture()}
          onClose={() => setCaptureOpen(false)}
        />
      </Suspense>
    );
  }

  return (
    <div className="app-shell">
      <a className="skip-to-content" href="#main-content">
        {t("shell.skipToContent")}
      </a>
      <aside
        className={`app-sidebar${sidebarCollapsed ? " is-collapsed" : ""}`}
        aria-label={t("shell.sidebar")}
      >
        <div className="app-brand">
          <img className="app-mark" src="/brand/purple-memo-mark.png" alt="" />
          <div className="app-brand-text">
            <span className="app-name">Purple Memo</span>
          </div>
        </div>
        <nav className="app-nav" aria-label={t("shell.sections")}>
          {NAV_ITEMS.map((tab, index) => {
            const active = activeNavKey(page) === tab.key;
            return (
              <button
                key={tab.key}
                type="button"
                className={active ? "nav-item is-active" : "nav-item"}
                aria-current={active ? "page" : undefined}
                title={t(tab.label)}
                data-shortcut={`Ctrl+${index + 1}`}
                onClick={() => navigate(tab.key)}
              >
                <tab.Icon className="icon" />
                <span className="nav-label">{t(tab.label)}</span>
              </button>
            );
          })}
        </nav>
        {!sidebarCollapsed ? (
          <SidebarWalletCard refreshToken={refreshToken} />
        ) : null}
        <div className="sidebar-foot">
          <button
            type="button"
            className={
              activeNavKey(page) === "settings"
                ? "nav-item is-active"
                : "nav-item"
            }
            aria-current={page === "settings" ? "page" : undefined}
            title={t("nav.settings")}
            data-shortcut="Ctrl+,"
            onClick={() => navigate("settings")}
          >
            <IconSettings className="icon" />
            <span className="nav-label">{t("nav.settings")}</span>
          </button>
          <button
            type="button"
            className="nav-item"
            title={t("shell.searchTitle")}
            data-shortcut="Ctrl+K"
            aria-label={t("shell.searchAria")}
            onClick={() => setSearchOpen(true)}
          >
            <IconSearch className="icon" />
            <span className="nav-label">{t("shell.search")}</span>
          </button>
          <button
            type="button"
            className="nav-item"
            title={t("shell.newMemoTitle")}
            data-shortcut="Ctrl+Shift+M"
            aria-label={t("shell.newMemo")}
            onClick={openCapture}
          >
            <IconInbox className="icon" />
            <span className="nav-label">{t("shell.newMemo")}</span>
          </button>
          <button
            type="button"
            className="nav-item"
            title={t("shell.lockTitle")}
            data-shortcut="Ctrl+L"
            onClick={lockNow}
          >
            <IconLock className="icon" />
            <span className="nav-label">{t("shell.lock")}</span>
          </button>
          <button
            type="button"
            className="nav-item"
            aria-expanded={!sidebarCollapsed}
            aria-label={t(
              sidebarCollapsed
                ? "shell.expandSidebar"
                : "shell.collapseSidebar",
            )}
            onClick={() => setSidebarCollapsed((v) => !v)}
          >
            {sidebarCollapsed ? (
              <IconChevronRight className="icon" />
            ) : (
              <IconChevronLeft className="icon" />
            )}
            <span className="nav-label">
              {t(
                sidebarCollapsed
                  ? "shell.expandSidebar"
                  : "shell.collapseSidebar",
              )}
            </span>
          </button>
          <button
            type="button"
            className="nav-item"
            title={t("shell.shortcutsTitle")}
            data-shortcut="?"
            onClick={() => setShortcutsOpen(true)}
          >
            <IconKeyboard className="icon" />
            <span className="nav-label">{t("shell.shortcuts")}</span>
          </button>
        </div>
        {/* Row source for the shortcuts with no sidebar button of their own:
            the help overlay scrapes `data-shortcut`, so these spans are how
            a binding with no control still lists itself — a shortcut cannot
            exist without appearing there. Hidden from sight and from
            assistive tech; the dialog is the listing. */}
        <div className="visually-hidden" aria-hidden="true">
          <span data-shortcut="Ctrl+[">{t("shortcuts.back")}</span>
          <span data-shortcut="Ctrl+]">{t("shortcuts.forward")}</span>
          <span data-shortcut="Ctrl+N">{t("notes.newNote")}</span>
          <span data-shortcut="Ctrl+Shift+T">{t("tasks.newTask")}</span>
          <span data-shortcut="Ctrl+Shift+E">{t("shortcuts.newExpense")}</span>
          <span data-shortcut="Ctrl+Shift+J">
            {t("shortcuts.journalToday")}
          </span>
          <span data-shortcut="Ctrl+Shift+B">{t("dashboard.backUpNow")}</span>
          <span data-shortcut="Ctrl+Shift+S">{t("shortcuts.syncNow")}</span>
          <span data-shortcut="Ctrl+R">{t("shortcuts.refresh")}</span>
          <span data-shortcut="F5">{t("shortcuts.refresh")}</span>
          <span data-shortcut="Ctrl+E">{t("shortcuts.editNote")}</span>
          {/* The list keys are handled by the list pages themselves
              (components/ListKeyboard.tsx), not this shell — listed
              here all the same, so no shortcut exists unlisted. */}
          <span data-shortcut="↑ / ↓">{t("shortcuts.listMove")}</span>
          <span data-shortcut="J / K">{t("shortcuts.listMove")}</span>
          <span data-shortcut="Enter">{t("shortcuts.listOpen")}</span>
          <span data-shortcut="Space">{t("shortcuts.listToggle")}</span>
          <span data-shortcut="Delete">{t("shortcuts.listDelete")}</span>
          {/* The editor chords are handled by the writing pages
              themselves (components/EditorKeyboard.tsx) — listed here
              all the same, so no shortcut exists unlisted. */}
          <span data-shortcut="Ctrl+S">{t("shortcuts.editorSave")}</span>
          <span data-shortcut="Ctrl+P">{t("shortcuts.editorPreview")}</span>
          <span data-shortcut="Ctrl+Shift+L">{t("shortcuts.editorLink")}</span>
          <span data-shortcut="Ctrl+B">{t("shortcuts.editorBold")}</span>
          <span data-shortcut="Ctrl+I">{t("shortcuts.editorItalic")}</span>
        </div>
      </aside>
      {/* Keyed by page so the workspace re-fades on every route change
          (13.8), and by refresh token so F5/Ctrl+R remounts the page and it
          re-reads its data instead of the WebView reloading the app. */}
      <main
        className="app-main animate-fade-in"
        id="main-content"
        tabIndex={-1}
        key={`${page}:${refreshToken}`}
      >
        {/* One h1 on every route: the sidebar shows where you are, but a screen
            reader's heading list had nothing to announce (review #30). Hidden
            from sight, because the page headings are the visible text. */}
        <h1 className="visually-hidden">{pageLabel}</h1>
        {/* A reload that failed while this session is open: not fatal now, but
            it must not be invisible, and the next lock lands on the error
            screen until it succeeds (review P2-2). */}
        {showReloadWarning({ stage, error: boot.error }) && (
          <p className="alert alert-error" role="alert">
            {t("shell.error.reloadWarning", { error: boot.error ?? "" })}
          </p>
        )}
        {/* The first visit to a lazy page fetches its chunk, which on a slow
            disk is a real wait — a spinner-less flash of empty main would read
            as a broken link. The fallback is the same skeleton the boot screen
            uses, so the wait looks like the app. */}
        <Suspense
          fallback={
            <div className="page-loading" role="status" aria-busy="true">
              <Skeleton variant="card" />
            </div>
          }
        >
          {page === "dashboard" ? (
            <DashboardPage
              onNavigate={navigate}
              notifyNote={notifyNote}
              theme={boot.theme}
              onAppearanceChanged={() => void loadSecurity()}
            />
          ) : page === "inbox" ? (
            <InboxPage
              capturesMade={capturesMade}
              onOpenConverted={(type, id) => {
                if (type === "note") openEntity({ type: "note", id });
                else if (type === "task") openEntity({ type: "task", id });
                else if (type === "journal") navigate("journal");
                else navigate("budget");
              }}
            />
          ) : page === "notes" ? (
            <NotesPage
              focusToken={focusToken}
              focusId={focusedRowFor(focus, "note")}
              createIntentToken={
                createIntent?.kind === "note" ? createIntent.token : null
              }
              onCreateIntentConsumed={consumeCreateIntent}
              onOpenEntity={openEntity}
              onOpenJournalDay={openJournalDay}
            />
          ) : page === "journal" ? (
            <JournalPage
              focusToken={focusToken}
              focusDate={
                journalFocusDate ??
                (searchTarget?.type === "journal" ? searchTarget.dateKey : null)
              }
              onOpenNote={openNoteById}
            />
          ) : page === "calendar" ? (
            <CalendarPage />
          ) : page === "budget" ? (
            <BudgetPage
              createIntentToken={
                createIntent?.kind === "expense" ? createIntent.token : null
              }
              onCreateIntentConsumed={consumeCreateIntent}
            />
          ) : page === "business" ? (
            <BusinessPage
              focusToken={focusToken}
              searchTarget={
                searchTarget?.type === "job" || searchTarget?.type === "payable"
                  ? searchTarget
                  : null
              }
            />
          ) : page === "loans" ? (
            <LoansPage
              focusToken={focusToken}
              focusId={searchTarget?.type === "loan" ? searchTarget.id : null}
            />
          ) : page === "more" ? (
            <MorePage onNavigate={navigate} />
          ) : page === "settings" ? (
            <SettingsPage
              theme={boot.theme}
              autoLockMinutes={boot.autoLockMinutes}
              onChanged={() => void loadSecurity()}
              onNavigate={navigate}
              onResetFinished={handleResetFinished}
            />
          ) : page === "habits" ? (
            <HabitsPage />
          ) : page === "health" ? (
            <HealthPage />
          ) : page === "tasks" ? (
            <TasksPage
              focusToken={focusToken}
              notifyNote={notifyNote}
              remindersFired={remindersFired}
              focusId={focusedRowFor(focus, "task")}
              createIntentToken={
                createIntent?.kind === "task" ? createIntent.token : null
              }
              onCreateIntentConsumed={consumeCreateIntent}
              onOpenEntity={openEntity}
            />
          ) : page === "shopping" ? (
            <ShoppingPage
              focusToken={focusToken}
              focusItemId={
                searchTarget?.type === "shopping_item" ? searchTarget.id : null
              }
              focusListId={
                searchTarget?.type === "shopping_item"
                  ? searchTarget.parentId
                  : null
              }
            />
          ) : page === "contacts" ? (
            <ContactsPage
              focusToken={focusToken}
              focusId={focusedRowFor(focus, "contact")}
              onOpenEntity={openEntity}
            />
          ) : page === "memories" ? (
            <MemoriesPage
              focusToken={focusToken}
              focusId={searchTarget?.type === "memory" ? searchTarget.id : null}
            />
          ) : page === "gallery" ? (
            <GalleryPage />
          ) : page === "exports" ? (
            <ExportsPage />
          ) : page === "trash" ? (
            <TrashPage />
          ) : (
            <VaultPage />
          )}
        </Suspense>
      </main>
      {/* Capture from anywhere. A Dialog, so Escape, the focus trap
          and focus restore come from the one place that owns them. */}
      <CaptureDialog
        open={captureOpen}
        text={captureText}
        error={captureError}
        capturing={capturing}
        quick={captureQuick}
        onText={setCaptureText}
        onSubmit={() => void submitCapture()}
        onClose={() => setCaptureOpen(false)}
      />
      {searchOpen && (
        <Suspense fallback={null}>
          <GlobalSearchDialog
            onClose={() => setSearchOpen(false)}
            onOpen={openSearchResult}
          />
        </Suspense>
      )}
      {shortcutsOpen && (
        <Dialog
          labelledBy="shortcuts-title"
          className="shortcuts-modal"
          onClose={() => setShortcutsOpen(false)}
        >
          <div className="modal-head">
            <h2 className="side-heading" id="shortcuts-title">
              {t("shell.shortcutsTitle")}
            </h2>
            <button
              type="button"
              className="btn btn-icon"
              aria-label={t("shell.shortcutsClose")}
              title={t("common.close")}
              // biome-ignore lint/a11y/noAutofocus: the dialog's first stop
              autoFocus
              onClick={() => setShortcutsOpen(false)}
            >
              <IconClose className="icon" />
            </button>
          </div>
          {/* Element-triggered shortcuts are scraped from `data-shortcut`, so
              adding a shortcut to a control lists itself here. */}
          <dl className="shortcut-list">
            {shortcutRows.map((row) => (
              <div className="shortcut-row" key={row.keys}>
                <dt>{row.keys}</dt>
                <dd>{row.label}</dd>
              </div>
            ))}
            <div className="shortcut-row">
              <dt>Esc</dt>
              <dd>{t("shortcuts.esc")}</dd>
            </div>
            <div className="shortcut-row">
              <dt>Tab</dt>
              <dd>{t("shortcuts.tab")}</dd>
            </div>
          </dl>
          <p className="muted">{t("shortcuts.scopeNote")}</p>
        </Dialog>
      )}
    </div>
  );
}

/**
 * The toast host wraps everything — including the lock and boot screens — so a
 * provider is never missing from a branch. All shell state lives in AppShell.
 */
export default function App() {
  return (
    <ToastProvider>
      <AppShell />
    </ToastProvider>
  );
}
