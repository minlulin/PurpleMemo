// P3f Dashboard page: today at a glance — due tasks/reminders,
// today's money in-out, habit week progress, upcoming memories/birthdays,
// expiring warranties, total receivable. Every card links to its feature.

import { useCallback, useEffect, useState } from "react";
import { ConfirmButton } from "../components/ConfirmButton.tsx";
import { EmptyState } from "../components/EmptyState.tsx";
import { HealthCheckinCard } from "../components/HealthCheckinCard.tsx";
import { HelpTip } from "../components/HelpTip.tsx";
import {
  IconArrowRight,
  IconBudget,
  IconBusiness,
  IconCalendar,
  IconDashboard,
  IconDownload,
  IconHabits,
  IconJournal,
  IconMemories,
  IconTasks,
  IconTrendDown,
  IconTrendUp,
} from "../components/icons.tsx";
import { LoadErrorBanner } from "../components/LoadErrorBanner.tsx";
import { OnboardingGuide } from "../components/OnboardingGuide.tsx";
import { Skeleton } from "../components/Skeleton.tsx";
import { useToast } from "../components/Toast.tsx";
import { useLocale, usePlural, useT } from "../components/useTranslation.ts";
import { WaterCard } from "../components/WaterCard.tsx";
import {
  budgetRepo,
  businessRepo,
  contactsRepo,
  habitsRepo,
  inboxRepo,
  journalRepo,
  memoriesRepo,
  notesRepo,
  publishUiLocale,
  settingsRepo,
  tasksRepo,
  waterRepo,
} from "../data/app.ts";
import { exportBackupToFile } from "../lib/backupExport.ts";
import {
  describeBackupAge,
  type LastBackupRecord,
  needsBackupNudge,
} from "../lib/backupHistory.ts";
import type { PendingScheduleDraft } from "../lib/budget.ts";
import {
  dayMoneyTotals,
  expiringWarranties,
  type OnThisDayItem,
  onThisDay,
  TODAY_HORIZON_DAYS,
  upcomingRecurring,
} from "../lib/dashboard.ts";
import { addDays, localISODateTime, todayLocal } from "../lib/dates.ts";
import { errText } from "../lib/errors.ts";
import {
  formatDate,
  formatDateTime,
  formatLongDate,
  weekdayNarrow,
} from "../lib/format.ts";
import {
  isLocale,
  LOCALE_LABELS,
  LOCALES,
  type Locale,
  loadLocaleCatalogue,
  type MessageKey,
  setLocale,
} from "../lib/i18n.ts";
import { formatMMK } from "../lib/money.ts";
import type { PageKey } from "../lib/navigation.ts";
import { THEMES, type Theme } from "../lib/settings.ts";
import { applyThemeChrome } from "../lib/themeChrome.ts";
import { buildTodayPlan } from "../lib/today.ts";
import type {
  ContactRow,
  JobRow,
  MemoryRow,
  RecurringPaymentRow,
  ReminderRow,
  TaskRow,
} from "../lib/types.ts";
import { badgeFor, SOON_DAYS, urgencyFor } from "../lib/urgency.ts";
import { useDayRollover } from "../lib/useDayRollover.ts";
import { useRevealWithin } from "../lib/useReveal.ts";
import { dailyGoalMl } from "../lib/water.ts";
import {
  type WeeklyReview,
  weeklyReview,
  weekReviewWindow,
} from "../lib/weeklyReview.ts";

interface DashboardPageProps {
  notifyNote: string | null;
  onNavigate: (key: PageKey) => void;
  theme: Theme;
  /** Reload boot state (theme) after an appearance write, as Settings does. */
  onAppearanceChanged: () => void;
}

/**
 * What a per-row action needs from a task: the id. Both a `TaskRow` and the
 * Today list's row fit it, so one handler serves the card and the list.
 */
interface TaskRef {
  id: number;
}

interface HabitWeek {
  id: number;
  name: string;
  /** Its measurable target when it has one; 0 for a plain check-in. */
  targetAmount: number;
  /** Batch 1's due rule for today — a habit not due rests, and is not asked. */
  due: boolean;
  /** A skipped day reads as answered, so the strip never shows it as a miss. */
  week: { date: string; done: boolean; skipped?: boolean }[];
}

/**
 * Day-over-day change as a whole percentage, or null when there is no usable
 * baseline (nothing recorded yesterday) — an invented "0%" would be a lie.
 */
function trendPercent(now: number, prev: number): number | null {
  if (prev <= 0) return null;
  return Math.round(((now - prev) / prev) * 100);
}

function KpiTrend({
  now,
  prev,
  upIsGood,
}: {
  now: number;
  prev: number | null;
  upIsGood: boolean;
}) {
  const t = useT();
  const pct = prev === null ? null : trendPercent(now, prev);
  if (pct === null) return null;
  const up = pct > 0;
  const tone = pct === 0 ? "is-flat" : up === upIsGood ? "is-good" : "is-bad";
  return (
    <span className={`kpi-trend ${tone}`}>
      {pct > 0 ? <IconTrendUp /> : pct < 0 ? <IconTrendDown /> : null}
      {pct === 0
        ? t("dashboard.trendLevel")
        : t("dashboard.trendChange", { pct: Math.abs(pct) })}
    </span>
  );
}

export default function DashboardPage(p: DashboardPageProps) {
  const t = useT();
  const plural = usePlural();
  const locale = useLocale();
  // Appearance, changed right here instead of a trip into Settings. The
  // writes are the Settings page's own: theme persists then repaints the
  // chrome and reloads boot state; language switches first (presentation),
  // tells the tray/boot dialogs, then persists.
  const changeTheme = async (theme: Theme) => {
    try {
      await settingsRepo.setTheme(theme);
      document.documentElement.dataset.theme = theme;
      applyThemeChrome(theme);
      p.onAppearanceChanged();
    } catch (e) {
      setError(errText(e));
    }
  };
  const changeLocale = async (next: Locale) => {
    if (!isLocale(next)) return;
    await loadLocaleCatalogue(next);
    setLocale(next);
    publishUiLocale(next);
    try {
      await settingsRepo.setLocale(next);
    } catch (e) {
      setError(errText(e));
    }
  };
  /**
   * The day every card here is read against (C2 — the TasksPage B8 shape):
   * state rather than a value read in the render, so the badges and the rows
   * they grade always come from one load. A render-captured date went stale the
   * moment the page was left mounted past midnight; `reload` sets this together
   * with the rows, and the rollover tick below is what re-runs that load.
   * Writes deliberately do NOT use it — they take `todayLocal()` at the moment
   * they write, so even a click inside the tick's window books the real day.
   */
  const [today, setToday] = useState(() => todayLocal());
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [openTasks, setOpenTasks] = useState<TaskRow[]>([]);
  const [reminders, setReminders] = useState<ReminderRow[]>([]);
  const [money, setMoney] = useState({ incomeCents: 0, expenseCents: 0 });
  const [moneyPrev, setMoneyPrev] = useState<{
    incomeCents: number;
    expenseCents: number;
  } | null>(null);
  const [habitWeeks, setHabitWeeks] = useState<HabitWeek[]>([]);
  const [memories, setMemories] = useState<MemoryRow[]>([]);
  const [birthdays, setBirthdays] = useState<ContactRow[]>([]);
  const [warranties, setWarranties] = useState<
    { id: number; title: string; endDate: string }[]
  >([]);
  const [receivableCents, setReceivableCents] = useState(0);
  /** Today's water, its goal, the last seven days and the one-tap cup. */
  const [waterTotalMl, setWaterTotalMl] = useState(0);
  const [waterGoalMl, setWaterGoalMl] = useState<number | null>(null);
  const [waterDays, setWaterDays] = useState<
    { date: string; totalMl: number }[]
  >([]);
  const [cupSizeMl, setCupSizeMl] = useState(250);
  /** Captures still waiting for triage — the Today list's inbox line. */
  const [inboxWaiting, setInboxWaiting] = useState(0);
  /** Fired one-shots awaiting acknowledge/snooze. */
  const [fired, setFired] = useState<ReminderRow[]>([]);
  /** Active recurring payments due within the horizon. */
  const [recurring, setRecurring] = useState<RecurringPaymentRow[]>([]);
  /** Standing bills whose cycle is over and await a decision (D1). */
  const [pendingDrafts, setPendingDrafts] = useState<PendingScheduleDraft[]>(
    [],
  );
  /** The draft whose amount is being corrected right now. */
  const [editingDraft, setEditingDraft] = useState<number | null>(null);
  const [editingAmount, setEditingAmount] = useState("");
  /**
   * Earlier years' rows on today's month-day. Empty hides the whole card —
   * there is no placeholder for something that did not happen.
   */
  const [onThisDayItems, setOnThisDayItems] = useState<OnThisDayItem[]>([]);
  /** The last seven days' counts and money — read-only, nothing stored. */
  const [week, setWeek] = useState<WeeklyReview | null>(null);
  /**
   * When this device last backed up: `undefined` is "not read yet" and
   * `null` is "never", so the banner never claims a backup exists before
   * the row came back.
   */
  const [lastBackup, setLastBackup] = useState<
    LastBackupRecord | null | undefined
  >(undefined);
  const [backupBusy, setBackupBusy] = useState(false);
  const toast = useToast();
  /**
   * The row an action is in flight on (`task:3`, `rem:7`). Double-clicking
   * Complete on a repeating task would roll its due date two periods forward,
   * so every Today action shares this guard and raises it before its first
   * await (see the source-guard tests in submit-guards.test.ts).
   */
  const [busyRow, setBusyRow] = useState<string | null>(null);
  /** Draft reschedule dates (task rows) and snooze times (reminder rows). */
  const [taskDrafts, setTaskDrafts] = useState<Record<number, string>>({});
  const [snoozeDrafts, setSnoozeDrafts] = useState<Record<number, string>>({});
  // Reveal attaches once the cards exist, not while they are still skeletons.
  const pageRef = useRevealWithin<HTMLDivElement>(!loading);

  const reload = useCallback(async () => {
    // The day THIS load is for, read when the load runs — not in the render
    // that happened to be on screen (C2).
    const day = todayLocal();
    const window = weekReviewWindow(day);
    setLoadFailed(false);
    try {
      const [
        tasks,
        rems,
        dayEntries,
        prevDayEntries,
        upcoming,
        birthdayContacts,
        jobs,
        receivable,
        firedRows,
        recurringRows,
        journalOnDay,
        notesOnDay,
        weekEntries,
        weekTasksDone,
        weekMoney,
        openCaptures,
        draftRows,
      ] = await Promise.all([
        tasksRepo.openTasks(),
        tasksRepo.dueReminders(localISODateTime(new Date())),
        budgetRepo.listDayEntries(day),
        budgetRepo.listDayEntries(addDays(day, -1)),
        memoriesRepo.upcoming(day, TODAY_HORIZON_DAYS),
        contactsRepo.upcomingBirthdays(TODAY_HORIZON_DAYS, day),
        businessRepo.listJobs("open"),
        businessRepo.listReceivable(),
        tasksRepo.firedReminders(),
        budgetRepo.listRecurring(false),
        journalRepo.onThisDay(day),
        notesRepo.onThisDayNotes(day),
        journalRepo.countInRange(window.from, window.to),
        tasksRepo.doneInRange(window.from, window.to),
        budgetRepo.rangeMoneyTotals(window.from, window.to),
        inboxRepo.listOpen(),
        // A read: what awaited a decision before this open. The drafting pass
        // is a WRITE and runs after the paint (M8) — see the end of this try.
        budgetRepo.listPendingDrafts(),
      ]);
      setOpenTasks(tasks);
      setReminders(rems);
      setMoney(dayMoneyTotals(dayEntries));
      setMoneyPrev(dayMoneyTotals(prevDayEntries));
      // Every habit's week in one two-query pass instead of two queries per
      // habit; the list read moved into the same call.
      const habitProg = await habitsRepo.habitProgressList(day);
      setHabitWeeks(
        habitProg.map((p) => ({
          id: p.habit.id,
          name: p.habit.name,
          targetAmount: p.habit.target_amount ?? 0,
          due: p.due,
          week: p.week,
        })),
      );
      setPendingDrafts(draftRows);
      setInboxWaiting(openCaptures.length);
      setMemories(upcoming);
      setBirthdays(birthdayContacts);
      setFired(firedRows);
      setRecurring(upcomingRecurring(recurringRows, day));
      setOnThisDayItems(onThisDay(journalOnDay, notesOnDay, day));
      // Check-ins ride along in the habit batch pass: every done date is
      // already in hand, so the window is applied here, not in a query per
      // habit.
      setWeek(
        weeklyReview(day, {
          entries: weekEntries,
          tasksDone: weekTasksDone,
          incomeCents: weekMoney.incomeCents,
          expenseCents: weekMoney.expenseCents,
          checkInDates: habitProg.flatMap((p) => p.dates),
        }),
      );
      setWarranties(
        expiringWarranties(
          jobs.map((j: JobRow) => ({
            id: j.id,
            title: j.title,
            job_date: j.job_date,
            warranty_days: j.warranty_days,
          })),
          day,
          TODAY_HORIZON_DAYS,
        ),
      );
      setReceivableCents(
        receivable.reduce((sum, j) => sum + j.remaining_cents, 0),
      );
      // Water: the settings, today's rows and the week, read together so the
      // glass, its goal and the bars always describe one moment.
      const [waterSettings, waterLogs, waterWeek, backupRecord] =
        await Promise.all([
          waterRepo.settings(),
          waterRepo.logsForDay(day),
          waterRepo.dailyTotals(7, day),
          settingsRepo.getLastBackup(),
        ]);
      setLastBackup(backupRecord);
      setCupSizeMl(waterSettings.cupSizeMl);
      setWaterGoalMl(dailyGoalMl(waterSettings));
      setWaterTotalMl(waterLogs.reduce((sum, log) => sum + log.amount_ml, 0));
      setWaterDays(waterWeek);
      // The rows and the day they belong to land in the same batch.
      setToday(day);
      setError(null);
      // Draft every cycle the standing bills owe, AFTER the reads above have
      // painted (audit M8): drafting is a write, and holding the first paint
      // for it made the whole card wait on the budget module. The drafts it
      // makes are on the card in the same open (owner decision D1) — the card
      // is re-read once, and only when there was something to draft.
      void (async () => {
        try {
          const drafted = await budgetRepo.draftDueSchedules(day);
          if (drafted > 0)
            setPendingDrafts(await budgetRepo.listPendingDrafts());
        } catch (e) {
          setError(errText(e));
        }
      })();
    } catch (e) {
      setLoadFailed(true);
      setError(errText(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  // The shell keeps this page mounted across midnight, so nothing re-renders
  // it when the date rolls over (C2): this tick is what reloads "today at a
  // glance" — the date label, the overdue badge, the habit check-ins.
  useDayRollover((day) => {
    setToday(day);
    void reload();
  });

  // -- Today actions -------------------------------------------
  // Every action calls the same repository function its source page uses —
  // `completeTask` rolls repeats identically for Tasks and Today by being one
  // function (task 6), and snooze/acknowledge are the existing reminder repo
  // calls. Today stores nothing of its own; a reload re-reads the source rows.

  /**
   * The banner's one tap: the SAME export Settings runs, through the shared
   * `exportBackupToFile`, so a backup taken here is recorded here too.
   */
  const backUpNow = async () => {
    if (backupBusy) return;
    setBackupBusy(true);
    try {
      const exported = await exportBackupToFile({
        title: t("settings.saveBackupTitle"),
        filterName: t("settings.backupFilter"),
      });
      // A cancelled dialog wrote nothing, so the banner stays as it was.
      if (exported === null) return;
      setLastBackup(exported.record);
      toast.success(
        t("settings.backupSaved", {
          path: exported.path,
          rows: exported.rows,
          photos: exported.photos,
        }),
      );
    } catch (e) {
      setError(errText(e));
    } finally {
      setBackupBusy(false);
    }
  };

  /**
   * Approve a standing bill's draft: the repO writes the ordinary expense
   * row (D1) and the reload rereads both the drafts and today's money.
   */
  const approveDraft = async (draft: PendingScheduleDraft) => {
    if (busyRow !== null) return;
    setBusyRow(`draft:${draft.id}`);
    try {
      await budgetRepo.approveDraft(draft.id);
      toast.success(
        t("dashboard.draftApproved", { name: draft.schedule_name }),
      );
      await reload();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusyRow(null);
    }
  };

  /** Correct the amount before approving — the draft is money not yet written. */
  const saveDraftAmount = async (draft: PendingScheduleDraft) => {
    const amount = Number(editingAmount.replace(/\D/g, ""));
    if (!Number.isSafeInteger(amount) || amount <= 0) {
      setError(t("dashboard.draftAmountInvalid"));
      return;
    }
    try {
      await budgetRepo.updateDraft(draft.id, { amountCents: amount });
      setEditingDraft(null);
      setEditingAmount("");
      await reload();
    } catch (e) {
      setError(errText(e));
    }
  };

  /** Skip a draft: the decision is made, and no money is written. */
  const skipDraft = async (draft: PendingScheduleDraft) => {
    if (busyRow !== null) return;
    setBusyRow(`draft:${draft.id}`);
    try {
      await budgetRepo.skipDraft(draft.id);
      await reload();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusyRow(null);
    }
  };

  /** One tap (or a typed amount) adds a drink; the reload refills the glass. */
  const logWater = async (amountMl: number) => {
    await waterRepo.log(amountMl);
    await reload();
  };

  const completeTask = async (task: TaskRef) => {
    if (busyRow !== null) return;
    setBusyRow(`task:${task.id}`);
    try {
      // Read here rather than from `today` state (B8): the state is the day
      // the LIST was loaded for, while this write must book the real day —
      // `completeTask` re-anchors a repeating task off this date.
      await tasksRepo.completeTask(task.id, todayLocal());
      await reload();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusyRow(null);
    }
  };

  /**
   * The Today list's habit check-in: the Habits page's own `toggleLog`, on
   * today's real date. It shares `busyRow` with the task action, so a second
   * click cannot toggle a check-in straight back off.
   */
  const checkInHabit = async (habitId: number) => {
    if (busyRow !== null) return;
    setBusyRow(`habit:${habitId}`);
    try {
      await habitsRepo.toggleLog(habitId, todayLocal());
      await reload();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusyRow(null);
    }
  };

  const rescheduleTask = async (task: TaskRow) => {
    if (busyRow !== null) return;
    const dueDate = taskDrafts[task.id] ?? "";
    if (dueDate === "") return;
    setBusyRow(`task:${task.id}`);
    try {
      await tasksRepo.updateTask(task.id, { dueDate });
      setTaskDrafts((d) => ({ ...d, [task.id]: "" }));
      await reload();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusyRow(null);
    }
  };

  /**
   * Snooze/rearm to an explicit timestamp. One call covers pending and fired
   * rows: `rescheduleReminder` writes the time and clears `fired`, and a
   * repeating reminder keeps the `nextReminderAt` anchor — the same semantics
   * the reminders section on Tasks uses.
   */
  const snoozeReminder = async (r: ReminderRow) => {
    if (busyRow !== null) return;
    const remindAt = snoozeDrafts[r.id] ?? "";
    if (remindAt === "") return;
    setBusyRow(`rem:${r.id}`);
    try {
      await tasksRepo.rescheduleReminder(r.id, remindAt);
      setSnoozeDrafts((d) => ({ ...d, [r.id]: "" }));
      await reload();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusyRow(null);
    }
  };

  /**
   * Acknowledge a fired one-shot: resolve it by deleting
   * the row, with no new "seen" state that could disagree with the list.
   */
  const acknowledgeReminder = async (r: ReminderRow) => {
    if (busyRow !== null) return;
    setBusyRow(`rem:${r.id}`);
    try {
      await tasksRepo.deleteReminder(r.id);
      await reload();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusyRow(null);
    }
  };

  // The day's asks, from the same load the cards below read (Batch 3 S3):
  // no extra query, no new write path — the two actions are the Dashboard's
  // own task completion and the Habits page's check-in.
  const plan = buildTodayPlan(
    {
      tasks: openTasks,
      reminders,
      habits: habitWeeks,
      waterTotalMl,
      waterGoalMl,
      incomeCents: money.incomeCents,
      expenseCents: money.expenseCents,
      onThisDayCount: onThisDayItems.length,
      inboxWaiting,
    },
    today,
  );
  const { waiting } = plan;
  const waterValue =
    waterGoalMl !== null
      ? t("dashboard.nowWaterValue", {
          total: waterTotalMl,
          goal: waterGoalMl,
        })
      : t("dashboard.nowWaterNoGoal", { total: waterTotalMl });

  const dateLabel = formatLongDate(locale, today);

  if (loading) {
    return (
      <div className="budget-page">
        <header className="page-header">
          <div className="page-header-main">
            <div className="page-title-row">
              <span className="page-icon-badge">
                <IconDashboard className="icon" />
              </span>
              <div>
                <h2 className="editor-title">{t("dashboard.title")}</h2>
                <p className="page-subtitle">{dateLabel}</p>
              </div>
            </div>
          </div>
        </header>
        {/* Same grids the real page renders, so nothing reflows on load. */}
        <div className="kpi-grid">
          {[0, 1, 2, 3].map((i) => (
            <Skeleton key={`kpi-${i}`} variant="card" />
          ))}
        </div>
        <div className="dashboard-grid">
          {[0, 1, 2].map((i) => (
            <Skeleton key={`card-${i}`} variant="card" />
          ))}
        </div>
      </div>
    );
  }

  // A failed load shows the shared banner with Try again and no card stack:
  // every card would otherwise state a false zero or "nothing waiting".
  if (loadFailed) {
    return (
      <div className="budget-page">
        <header className="page-header">
          <div className="page-header-main">
            <div className="page-title-row">
              <span className="page-icon-badge">
                <IconDashboard className="icon" />
              </span>
              <div>
                <h2 className="editor-title">{t("dashboard.title")}</h2>
                <p className="page-subtitle">{dateLabel}</p>
              </div>
            </div>
          </div>
        </header>
        <LoadErrorBanner failed onRetry={() => void reload()} />
      </div>
    );
  }

  // Attention items (plan §A.3): overdue tasks + due reminders + fired
  // reminders. The open list itself is every color; only the red rows are
  // asking for action.
  const attentionCount =
    openTasks.filter((task) => urgencyFor(task.due_date, today) === "overdue")
      .length +
    reminders.length +
    fired.length;
  const habitsDoneToday = habitWeeks.filter((h) =>
    h.week.some((d) => d.date === today && d.done),
  ).length;
  const netTodayCents = money.incomeCents - money.expenseCents;
  // The same rule Settings uses for "never", earlier: no readable backup,
  // or one older than `BACKUP_WARNING_DAYS`. No banner until the row came
  // back — `undefined` is "not read", not "never".
  const backupAge =
    lastBackup === null || lastBackup === undefined
      ? null
      : describeBackupAge(locale, lastBackup.at);
  const backupNudge =
    lastBackup !== undefined && needsBackupNudge(backupAge?.days ?? null);

  return (
    <div className="budget-page" ref={pageRef}>
      <header className="page-header">
        <div className="page-header-main">
          <div className="page-title-row">
            <span className="page-icon-badge">
              <IconDashboard className="icon" />
            </span>
            <div>
              <h2 className="editor-title">{t("dashboard.title")}</h2>
              <p className="page-subtitle">{dateLabel}</p>
            </div>
          </div>
        </div>
        <div className="page-actions">
          <label className="dashboard-appearance">
            <span className="visually-hidden">{t("settings.theme")}</span>
            <select
              className="select"
              aria-label={t("settings.theme")}
              value={p.theme}
              onChange={(e) => void changeTheme(e.target.value as Theme)}
            >
              {THEMES.map((option) => (
                <option key={option.value} value={option.value}>
                  {t(`settings.${option.key}` as MessageKey)}
                </option>
              ))}
            </select>
          </label>
          <label className="dashboard-appearance">
            <span className="visually-hidden">{t("settings.language")}</span>
            <select
              className="select"
              aria-label={t("settings.language")}
              value={locale}
              onChange={(e) => void changeLocale(e.target.value as Locale)}
            >
              {LOCALES.map((code) => (
                <option key={code} value={code}>
                  {LOCALE_LABELS[code]}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => p.onNavigate("budget")}
          >
            <IconBudget className="icon" /> {t("dashboard.logTransaction")}
          </button>
        </div>
      </header>

      {error ? (
        <p className="alert alert-error" role="alert">
          {error}
        </p>
      ) : null}
      {p.notifyNote ? <p className="alert alert-note">{p.notifyNote}</p> : null}

      <OnboardingGuide />

      {backupNudge ? (
        <div className="alert alert-note dashboard-backup-nudge" role="status">
          <span>
            {lastBackup === null || lastBackup === undefined
              ? t("dashboard.backupNever")
              : t("dashboard.backupOld", {
                  age: backupAge?.age ?? "",
                })}
          </span>
          <button
            type="button"
            className="btn"
            disabled={backupBusy}
            onClick={() => void backUpNow()}
          >
            <IconDownload className="icon" /> {t("dashboard.backUpNow")}
          </button>
          <p className="alert alert-warn" role="status">
            {t("settings.backupPlainWarning")}
          </p>
        </div>
      ) : null}

      {/* Today's list: the day's asks in one place, aggregated from the load
          above. Ticking a task or a habit here reloads every card below. */}
      <section
        className="settings-section today-plan reveal-on-scroll"
        aria-label={t("dashboard.nowHeading")}
      >
        <div className="dash-card-top">
          <div className="dash-card-head">
            <div className="dash-card-title">
              <IconCalendar className="icon" />
              <h3 className="settings-heading">{t("dashboard.nowHeading")}</h3>
            </div>
            <div className="dash-card-head-actions">
              <span className={waiting > 0 ? "badge badge-warn" : "badge"}>
                {waiting}
              </span>
              <HelpTip text={t("dashboard.nowHint")} />
            </div>
          </div>

          <ul className="today-chips">
            <li className="today-chip">
              <span className="today-chip-label">
                {t("dashboard.nowTaskChip")}
              </span>
              <span className="figure">{plan.tasks.length}</span>
            </li>
            <li className="today-chip">
              <span className="today-chip-label">
                {t("dashboard.nowHabitChip")}
              </span>
              <span className="figure">{plan.habits.length}</span>
            </li>
            <li className="today-chip">
              <span className="today-chip-label">
                {t("dashboard.nowReminderChip")}
              </span>
              <span className="figure">{plan.reminders.length}</span>
            </li>
            <li className="today-chip">
              <span className="today-chip-label">
                {t("dashboard.nowWaterChip")}
              </span>
              <span className="figure">{waterValue}</span>
            </li>
            <li className="today-chip">
              <span className="today-chip-label">
                {t("dashboard.nowMoneyChip")}
              </span>
              <span className="figure">
                {t("dashboard.nowMoneyValue", {
                  income: formatMMK(money.incomeCents),
                  expense: formatMMK(money.expenseCents),
                })}
              </span>
            </li>
            <li className="today-chip">
              <span className="today-chip-label">
                {t("dashboard.nowOnThisDayChip")}
              </span>
              <span className="figure">{onThisDayItems.length}</span>
            </li>
            <li className="today-chip">
              <span className="today-chip-label">
                {t("dashboard.nowInboxChip")}
              </span>
              <span className="figure">{inboxWaiting}</span>
            </li>
          </ul>

          {plan.empty ? (
            <EmptyState>{t("dashboard.nowEmpty")}</EmptyState>
          ) : (
            <ul className="budget-list">
              {plan.tasks.map((task) => (
                <li key={`now-task-${task.id}`} className="budget-row">
                  <div className="row-main">
                    <span className="row-title">
                      <b>{task.title}</b>
                    </span>
                    <span className="row-sub">
                      {task.overdue
                        ? t("dashboard.nowOverdue", {
                            date: formatDate(locale, task.dueDate),
                          })
                        : t("dashboard.taskDue", {
                            date: formatDate(locale, task.dueDate),
                          })}
                    </span>
                    <span className="row-actions">
                      <button
                        type="button"
                        className="btn btn-ghost"
                        disabled={busyRow !== null}
                        onClick={() => void completeTask(task)}
                      >
                        {t("dashboard.complete")}
                      </button>
                    </span>
                  </div>
                  <span
                    className={
                      task.overdue ? "badge badge-warn" : "badge badge-accent"
                    }
                  >
                    {task.overdue
                      ? t("dashboard.nowOverdue", {
                          date: formatDate(locale, task.dueDate),
                        })
                      : t("dashboard.task")}
                  </span>
                </li>
              ))}
              {plan.habits.map((habit) => (
                <li key={`now-habit-${habit.id}`} className="budget-row">
                  <div className="row-main">
                    <span className="row-title">
                      <b>{habit.name}</b>
                    </span>
                    <span className="row-sub">
                      {habit.targetAmount > 0
                        ? t("habits.target", {
                            target: habit.targetAmount,
                          })
                        : t("dashboard.nowHabitChip")}
                    </span>
                    <span className="row-actions">
                      <button
                        type="button"
                        className="btn btn-ghost"
                        disabled={busyRow !== null}
                        onClick={() => void checkInHabit(habit.id)}
                      >
                        {t("dashboard.nowCheckIn")}
                      </button>
                    </span>
                  </div>
                  <span className="badge">{t("dashboard.nowHabitChip")}</span>
                </li>
              ))}
              {plan.reminders.map((reminder) => (
                <li key={`now-rem-${reminder.id}`} className="budget-row">
                  <div className="row-main">
                    <span className="row-title">
                      <b>{reminder.title}</b>
                    </span>
                    <span className="row-sub">
                      {t("dashboard.reminderAt", {
                        date: formatDateTime(locale, reminder.remindAt),
                      })}
                    </span>
                  </div>
                  <span className="badge badge-accent">
                    {t("dashboard.reminder")}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
        <div className="dash-card-foot">
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => p.onNavigate("tasks")}
          >
            {t("dashboard.openTasks")} <IconArrowRight className="icon" />
          </button>
          {inboxWaiting > 0 ? (
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => p.onNavigate("inbox")}
            >
              {t("dashboard.openInbox")} <IconArrowRight className="icon" />
            </button>
          ) : null}
        </div>
      </section>

      {/* Executive KPI Strip */}
      <h2 className="dashboard-section-title">{t("dashboard.overview")}</h2>
      <div className="kpi-grid">
        <div className="kpi-card reveal-on-scroll delay-1 is-income">
          <div className="kpi-head">
            <span className="kpi-label">{t("dashboard.moneyIn")}</span>
            <span className="kpi-icon is-income">
              <IconTrendUp className="icon" />
            </span>
          </div>
          <span className="kpi-value figure amount-income">
            +{formatMMK(money.incomeCents)}
          </span>
          <span className="kpi-trend-row">
            <KpiTrend
              now={money.incomeCents}
              prev={moneyPrev?.incomeCents ?? null}
              upIsGood
            />
            <span className="kpi-sub">{t("dashboard.cashInflow")}</span>
          </span>
        </div>

        <div className="kpi-card reveal-on-scroll delay-2 is-expense">
          <div className="kpi-head">
            <span className="kpi-label">{t("dashboard.moneyOut")}</span>
            <span className="kpi-icon is-expense">
              <IconTrendDown className="icon" />
            </span>
          </div>
          <span className="kpi-value figure amount-expense">
            −{formatMMK(money.expenseCents)}
          </span>
          <span className="kpi-trend-row">
            <KpiTrend
              now={money.expenseCents}
              prev={moneyPrev?.expenseCents ?? null}
              upIsGood={false}
            />
            <span className="kpi-sub">
              {t("dashboard.netToday", {
                amount: `${netTodayCents >= 0 ? "+" : "−"}${formatMMK(
                  Math.abs(netTodayCents),
                )}`,
              })}
            </span>
          </span>
        </div>

        <div className="kpi-card reveal-on-scroll delay-3">
          <div className="kpi-head">
            <span className="kpi-label">{t("dashboard.totalReceivable")}</span>
            <span className="kpi-icon">
              <IconBusiness className="icon" />
            </span>
          </div>
          <span className="kpi-value figure">{formatMMK(receivableCents)}</span>
          <span className="kpi-sub">
            {warranties.length > 0
              ? plural("dashboard.warrantiesSoon", warranties.length)
              : t("dashboard.openBalances")}
          </span>
        </div>

        <div className="kpi-card reveal-on-scroll delay-4 is-warn">
          <div className="kpi-head">
            <span className="kpi-label">{t("dashboard.actionItems")}</span>
            <span
              className={attentionCount > 0 ? "kpi-icon is-warn" : "kpi-icon"}
            >
              <IconTasks className="icon" />
            </span>
          </div>
          <span className="kpi-value figure">
            {plural("dashboard.itemsDue", attentionCount)}
          </span>
          <span className="kpi-sub">
            {habitWeeks.length > 0
              ? t("dashboard.habitsLogged", {
                  done: habitsDoneToday,
                  total: habitWeeks.length,
                })
              : t("dashboard.queue")}
          </span>
        </div>
      </div>

      {/* Bento Dashboard Sections */}
      <h2 className="dashboard-section-title">{t("dashboard.todayHeading")}</h2>
      <div className="dashboard-grid">
        <section className="settings-section reveal-on-scroll delay-5">
          <HealthCheckinCard date={todayLocal()} compact />
        </section>

        <section className="settings-section reveal-on-scroll delay-5">
          <WaterCard
            totalMl={waterTotalMl}
            goalMl={waterGoalMl}
            days={waterDays}
            cupSizeMl={cupSizeMl}
            onLog={logWater}
            onSetup={() => p.onNavigate("settings")}
          />
        </section>

        <section className="settings-section reveal-on-scroll delay-5">
          <div className="dash-card-top">
            <div className="dash-card-head">
              <div className="dash-card-title">
                <IconTasks className="icon" />
                <h3 className="settings-heading">
                  {t("dashboard.tasksRemindersHeading")}
                </h3>
              </div>
              <div className="dash-card-head-actions">
                <span
                  className={attentionCount > 0 ? "badge badge-warn" : "badge"}
                >
                  {attentionCount}
                </span>
                <HelpTip
                  text={t("dashboard.urgencyLegend", { days: SOON_DAYS })}
                />
              </div>
            </div>
            {openTasks.length === 0 &&
            reminders.length === 0 &&
            fired.length === 0 ? (
              <EmptyState
                actionLabel={t("dashboard.openTasks")}
                onAction={() => p.onNavigate("tasks")}
              >
                {t("dashboard.noOpenTasks")}
              </EmptyState>
            ) : (
              <>
                <ul className="budget-list">
                  {openTasks.map((task) => (
                    <li key={`task-${task.id}`} className="budget-row">
                      <div className="row-main">
                        <span className="row-title">
                          <b>{task.title}</b>
                        </span>
                        <span className="row-sub">
                          {task.due_date
                            ? t("dashboard.taskDue", {
                                date: formatDate(locale, task.due_date),
                              })
                            : t("dashboard.task")}
                        </span>
                        <span className="row-actions">
                          <button
                            type="button"
                            className="btn btn-ghost"
                            disabled={busyRow !== null}
                            onClick={() => void completeTask(task)}
                          >
                            {t("dashboard.complete")}
                          </button>
                          <input
                            type="date"
                            aria-label={t("dashboard.newDueDate", {
                              title: task.title,
                            })}
                            value={taskDrafts[task.id] ?? ""}
                            onChange={(e) =>
                              setTaskDrafts((d) => ({
                                ...d,
                                [task.id]: e.target.value,
                              }))
                            }
                          />
                          <button
                            type="button"
                            className="btn btn-ghost"
                            disabled={
                              busyRow !== null ||
                              (taskDrafts[task.id] ?? "") === ""
                            }
                            onClick={() => void rescheduleTask(task)}
                          >
                            {t("dashboard.reschedule")}
                          </button>
                        </span>
                      </div>
                      <span
                        className={badgeFor(urgencyFor(task.due_date, today))}
                      >
                        {t("dashboard.task")}
                      </span>
                    </li>
                  ))}
                  {reminders.map((r) => (
                    <li key={`rem-${r.id}`} className="budget-row">
                      <div className="row-main">
                        <span className="row-title">
                          <b>{r.title}</b>
                        </span>
                        <span className="row-sub">
                          {t("dashboard.reminderAt", {
                            date: formatDateTime(locale, r.remind_at),
                          })}
                        </span>
                        <span className="row-actions">
                          <input
                            type="datetime-local"
                            aria-label={t("tasks.snoozeUntil", {
                              title: r.title,
                            })}
                            value={snoozeDrafts[r.id] ?? ""}
                            onChange={(e) =>
                              setSnoozeDrafts((d) => ({
                                ...d,
                                [r.id]: e.target.value,
                              }))
                            }
                          />
                          <button
                            type="button"
                            className="btn btn-ghost"
                            disabled={
                              busyRow !== null ||
                              (snoozeDrafts[r.id] ?? "") === ""
                            }
                            onClick={() => void snoozeReminder(r)}
                          >
                            {t("tasks.snooze")}
                          </button>
                        </span>
                      </div>
                      <span className="badge badge-accent">
                        {t("dashboard.reminder")}
                      </span>
                    </li>
                  ))}
                </ul>
                {/* Fired one-shots stay visible until resolved (task 4): the
                    poll marks them fired, which means handed to the OS — never
                    "seen" — so hiding them would drop exactly the reminders
                    the user missed. */}
                {fired.length > 0 ? (
                  <div className="contact-section">
                    <h4 className="side-heading">
                      {t("dashboard.firedHeading")}
                    </h4>
                    <ul className="budget-list">
                      {fired.map((r) => (
                        <li key={`fired-${r.id}`} className="budget-row">
                          <div className="row-main">
                            <span className="row-title">
                              <b>{r.title}</b>
                            </span>
                            <span className="row-sub">
                              {t("dashboard.firedInfo", {
                                date: formatDateTime(locale, r.remind_at),
                              })}
                            </span>
                            <span className="row-actions">
                              <input
                                type="datetime-local"
                                aria-label={t("tasks.snoozeUntil", {
                                  title: r.title,
                                })}
                                value={snoozeDrafts[r.id] ?? ""}
                                onChange={(e) =>
                                  setSnoozeDrafts((d) => ({
                                    ...d,
                                    [r.id]: e.target.value,
                                  }))
                                }
                              />
                              <button
                                type="button"
                                className="btn btn-ghost"
                                disabled={
                                  busyRow !== null ||
                                  (snoozeDrafts[r.id] ?? "") === ""
                                }
                                onClick={() => void snoozeReminder(r)}
                              >
                                {t("tasks.snooze")}
                              </button>
                              <ConfirmButton
                                className="btn btn-ghost"
                                what={t("tasks.acknowledgeWhat")}
                                onConfirm={() => acknowledgeReminder(r)}
                              >
                                {t("tasks.acknowledge")}
                              </ConfirmButton>
                            </span>
                          </div>
                          <span className="badge badge-warn">
                            {t("tasks.fired")}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </>
            )}
          </div>
          <div className="dash-card-foot">
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => p.onNavigate("tasks")}
            >
              {t("dashboard.openTasks")} <IconArrowRight className="icon" />
            </button>
          </div>
        </section>

        <section className="settings-section reveal-on-scroll delay-6">
          <div className="dash-card-top">
            <div className="dash-card-head">
              <div className="dash-card-title">
                <IconBudget className="icon" />
                <h3 className="settings-heading">
                  {t("dashboard.todaysMoney")}
                </h3>
              </div>
              <span className="badge badge-accent">MMK</span>
            </div>
            <div className="summary-figures">
              <div>
                <span className="muted">{t("dashboard.in")}</span>
                <span className="figure amount-income">
                  {formatMMK(money.incomeCents)}
                </span>
              </div>
              <div>
                <span className="muted">{t("dashboard.out")}</span>
                <span className="figure amount-expense">
                  {formatMMK(money.expenseCents)}
                </span>
              </div>
            </div>
          </div>
          <div className="dash-card-foot">
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => p.onNavigate("budget")}
            >
              {t("dashboard.openBudget")} <IconArrowRight className="icon" />
            </button>
          </div>
        </section>

        <section className="settings-section reveal-on-scroll delay-7">
          <div className="dash-card-top">
            <div className="dash-card-head">
              <div className="dash-card-title">
                <IconHabits className="icon" />
                <h3 className="settings-heading">
                  {t("dashboard.habitWeekHeading")}
                </h3>
              </div>
              <span className="badge">{habitWeeks.length}</span>
            </div>
            {habitWeeks.length === 0 ? (
              <EmptyState
                actionLabel={t("dashboard.openHabits")}
                onAction={() => p.onNavigate("habits")}
              >
                {t("dashboard.noHabits")}
              </EmptyState>
            ) : (
              <ul className="budget-list">
                {habitWeeks.map((h) => {
                  const doneCount = h.week.filter((d) => d.done).length;
                  return (
                    <li key={h.name} className="budget-row">
                      <div className="row-main">
                        <span className="row-title">
                          <b>{h.name}</b>
                        </span>
                        <span className="row-sub">
                          {t("dashboard.habitWeekProgress", {
                            done: doneCount,
                          })}
                        </span>
                      </div>
                      <div className="habit-week-mini" aria-hidden="true">
                        {h.week.map((d) => {
                          return (
                            <span
                              key={d.date}
                              className={
                                d.done ? "habit-dot is-done" : "habit-dot"
                              }
                              title={d.date}
                            >
                              {d.done
                                ? "✓"
                                : d.skipped
                                  ? "–"
                                  : weekdayNarrow(locale, d.date)}
                            </span>
                          );
                        })}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
          <div className="dash-card-foot">
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => p.onNavigate("habits")}
            >
              {t("dashboard.openHabits")} <IconArrowRight className="icon" />
            </button>
          </div>
        </section>

        {/* On This Day: hidden entirely when no earlier year wrote something
            on today's day — a placeholder would be noise about nothing. */}
        {onThisDayItems.length > 0 ? (
          <section className="settings-section reveal-on-scroll delay-7">
            <div className="dash-card-top">
              <div className="dash-card-head">
                <div className="dash-card-title">
                  <IconJournal className="icon" />
                  <h3 className="settings-heading">
                    {t("dashboard.onThisDayHeading")}
                  </h3>
                </div>
                <div className="dash-card-head-actions">
                  <span className="badge">{onThisDayItems.length}</span>
                  <HelpTip text={t("dashboard.onThisDayHint")} />
                </div>
              </div>
              <ul className="budget-list">
                {onThisDayItems.map((item) => (
                  <li
                    key={`on-this-day-${item.kind}-${item.id}`}
                    className="budget-row"
                  >
                    <div className="row-main">
                      <button
                        type="button"
                        className="row-title btn btn-ghost"
                        onClick={() =>
                          p.onNavigate(
                            item.kind === "journal" ? "journal" : "notes",
                          )
                        }
                      >
                        <b>
                          {item.title.trim() !== "" ? item.title : item.excerpt}
                        </b>
                      </button>
                      <span className="row-sub">
                        {t(
                          item.kind === "journal"
                            ? "dashboard.onThisDayJournal"
                            : "dashboard.onThisDayNote",
                          { year: item.year },
                        )}
                      </span>
                      {item.title.trim() !== "" && item.excerpt !== "" ? (
                        <span className="row-sub">{item.excerpt}</span>
                      ) : null}
                    </div>
                  </li>
                ))}
              </ul>
            </div>
            <div className="dash-card-foot">
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => p.onNavigate("journal")}
              >
                {t("dashboard.openJournal")} <IconArrowRight className="icon" />
              </button>
            </div>
          </section>
        ) : null}

        {/* The weekly review: read-only aggregation over the last seven days.
            Nothing here is stored, and nothing is editable. */}
        {week !== null ? (
          <section className="settings-section reveal-on-scroll delay-8">
            <div className="dash-card-top">
              <div className="dash-card-head">
                <div className="dash-card-title">
                  <IconCalendar className="icon" />
                  <h3 className="settings-heading">
                    {t("dashboard.weeklyHeading")}
                  </h3>
                </div>
                <div className="dash-card-head-actions">
                  <span className="badge badge-accent">
                    {t("dashboard.weeklyDays", { days: week.days })}
                  </span>
                  <HelpTip text={t("dashboard.weeklyHint")} />
                </div>
              </div>
              <div className="summary-figures">
                <div>
                  <span className="muted">{t("dashboard.weeklyEntries")}</span>
                  <span className="figure">{week.entries}</span>
                </div>
                <div>
                  <span className="muted">{t("dashboard.weeklyTasks")}</span>
                  <span className="figure">{week.tasksDone}</span>
                </div>
                <div>
                  <span className="muted">{t("dashboard.weeklyCheckIns")}</span>
                  <span className="figure">{week.checkIns}</span>
                </div>
                <div>
                  <span className="muted">{t("dashboard.weeklyIn")}</span>
                  <span className="figure amount-income">
                    {formatMMK(week.incomeCents)}
                  </span>
                </div>
                <div>
                  <span className="muted">{t("dashboard.weeklyOut")}</span>
                  <span className="figure amount-expense">
                    {formatMMK(week.expenseCents)}
                  </span>
                </div>
              </div>
            </div>
          </section>
        ) : null}
      </div>

      <h2 className="dashboard-section-title">{t("dashboard.comingUp")}</h2>
      <div className="dashboard-grid">
        <section className="settings-section reveal-on-scroll delay-8">
          <div className="dash-card-top">
            <div className="dash-card-head">
              <div className="dash-card-title">
                <IconMemories className="icon" />
                <h3 className="settings-heading">
                  {t("dashboard.upcomingHeading")}
                </h3>
              </div>
              <span className="badge">
                {memories.length + birthdays.length}
              </span>
            </div>
            {memories.length === 0 && birthdays.length === 0 ? (
              <EmptyState
                actionLabel={t("dashboard.openMemories")}
                onAction={() => p.onNavigate("memories")}
              >
                {t("dashboard.nothingNext", { days: TODAY_HORIZON_DAYS })}
              </EmptyState>
            ) : (
              <ul className="budget-list">
                {memories.map((m) => (
                  <li key={`mem-${m.id}`} className="budget-row">
                    <div className="row-main">
                      <span className="row-title">
                        <b>{m.title}</b>
                      </span>
                      <span className="row-sub figure">
                        {formatDate(locale, m.memory_date)}
                      </span>
                    </div>
                    <span className="badge">{t("dashboard.memory")}</span>
                  </li>
                ))}
                {birthdays.map((c) => (
                  <li key={`bday-${c.id}`} className="budget-row">
                    <div className="row-main">
                      <span className="row-title">
                        <b>{c.name}</b>
                      </span>
                      <span className="row-sub">
                        {c.birthday
                          ? t("dashboard.birthdayWithDate", {
                              date: formatDate(locale, c.birthday),
                            })
                          : t("dashboard.birthday")}
                      </span>
                    </div>
                    <span className="badge badge-accent">
                      {t("dashboard.birthday")}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div className="dash-card-foot">
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => p.onNavigate("memories")}
            >
              {t("dashboard.openMemories")} <IconArrowRight className="icon" />
            </button>
          </div>
        </section>

        {pendingDrafts.length > 0 && (
          <section className="settings-section">
            <div className="dash-card-top">
              <div className="dash-card-head">
                <div className="dash-card-title">
                  <IconBudget className="icon" />
                  <h3 className="settings-heading">
                    {t("dashboard.draftsHeading")}
                  </h3>
                  <HelpTip text={t("dashboard.draftsHint")} />
                </div>
                <span className="badge badge-accent">
                  {pendingDrafts.length}
                </span>
              </div>
              <ul className="budget-list">
                {pendingDrafts.map((d) => (
                  <li key={`draft-${d.id}`} className="budget-row">
                    <div className="row-main">
                      <span className="row-title">
                        <b>{d.schedule_name}</b>
                      </span>
                      <span className="row-sub figure">
                        {formatMMK(d.amount_cents)} ·{" "}
                        {t("dashboard.dueOn", {
                          date: formatDate(locale, d.due_date),
                        })}
                      </span>
                    </div>
                    <div className="row-actions">
                      {editingDraft === d.id ? (
                        <>
                          <input
                            type="text"
                            inputMode="numeric"
                            aria-label={t("dashboard.draftAmountAria")}
                            value={editingAmount}
                            onChange={(e) => setEditingAmount(e.target.value)}
                          />
                          <button
                            type="button"
                            className="btn btn-ghost"
                            onClick={() => void saveDraftAmount(d)}
                          >
                            {t("budget.saveName")}
                          </button>
                        </>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="btn btn-primary"
                            disabled={busyRow !== null}
                            onClick={() => void approveDraft(d)}
                          >
                            {t("dashboard.draftApprove")}
                          </button>
                          <button
                            type="button"
                            className="btn btn-ghost"
                            onClick={() => {
                              setEditingDraft(d.id);
                              setEditingAmount(String(d.amount_cents));
                            }}
                          >
                            {t("budget.edit")}
                          </button>
                          <button
                            type="button"
                            className="btn btn-ghost"
                            disabled={busyRow !== null}
                            onClick={() => void skipDraft(d)}
                          >
                            {t("dashboard.draftSkip")}
                          </button>
                        </>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            </div>
            <div className="dash-card-foot">
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => p.onNavigate("budget")}
              >
                {t("dashboard.openBudget")} <IconArrowRight className="icon" />
              </button>
            </div>
          </section>
        )}

        <section className="settings-section">
          <div className="dash-card-top">
            <div className="dash-card-head">
              <div className="dash-card-title">
                <IconBudget className="icon" />
                <h3 className="settings-heading">
                  {t("dashboard.recurringHeading")}
                </h3>
              </div>
              <span className="badge">{recurring.length}</span>
            </div>
            {/* Read-only: marking a rule paid books real
                money, so Today links to the Budget page where the existing,
                tested mark-paid flow lives instead of duplicating it. */}
            {recurring.length === 0 ? (
              <EmptyState
                actionLabel={t("dashboard.openBudget")}
                onAction={() => p.onNavigate("budget")}
              >
                {t("dashboard.noRecurring", { days: TODAY_HORIZON_DAYS })}
              </EmptyState>
            ) : (
              <ul className="budget-list">
                {recurring.map((r) => (
                  <li key={`rec-${r.id}`} className="budget-row">
                    <div className="row-main">
                      <span className="row-title">
                        <b>{r.title}</b>
                      </span>
                      <span className="row-sub figure">
                        {formatMMK(r.amount_cents)} ·{" "}
                        {t("dashboard.dueOn", {
                          date: formatDate(locale, r.next_due_date),
                        })}
                      </span>
                    </div>
                    <span className="badge badge-accent">
                      {t("dashboard.recurring")}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div className="dash-card-foot">
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => p.onNavigate("budget")}
            >
              {t("dashboard.openBudget")} <IconArrowRight className="icon" />
            </button>
          </div>
        </section>

        <section className="settings-section">
          <div className="dash-card-top">
            <div className="dash-card-head">
              <div className="dash-card-title">
                <IconBusiness className="icon" />
                <h3 className="settings-heading">
                  {t("dashboard.warrantiesHeading")}
                </h3>
              </div>
              <span className="badge">{warranties.length}</span>
            </div>
            {warranties.length === 0 ? (
              <EmptyState
                actionLabel={t("dashboard.openBusiness")}
                onAction={() => p.onNavigate("business")}
              >
                {t("dashboard.noWarranties", { days: TODAY_HORIZON_DAYS })}
              </EmptyState>
            ) : (
              <ul className="budget-list">
                {warranties.map((w) => (
                  <li key={w.id} className="budget-row">
                    <div className="row-main">
                      <span className="row-title">
                        <b>{w.title}</b>
                      </span>
                      <span className="row-sub figure">
                        {t("dashboard.until", {
                          date: formatDate(locale, w.endDate),
                        })}
                      </span>
                    </div>
                    <span className="badge badge-warn">
                      {t("dashboard.warranty")}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div className="dash-card-foot">
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => p.onNavigate("business")}
            >
              {t("dashboard.openBusiness")} <IconArrowRight className="icon" />
            </button>
          </div>
        </section>

        <section className="settings-section">
          <div className="dash-card-top">
            <div className="dash-card-head">
              <div className="dash-card-title">
                <IconBusiness className="icon" />
                <h3 className="settings-heading">
                  {t("dashboard.totalReceivableHeading")}
                </h3>
              </div>
              <div className="dash-card-head-actions">
                <span className="badge badge-accent">
                  {t("dashboard.outstanding")}
                </span>
                <HelpTip text={t("dashboard.receivableNote")} />
              </div>
            </div>
            <p className="figure amount-large">{formatMMK(receivableCents)}</p>
          </div>
          <div className="dash-card-foot">
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => p.onNavigate("business")}
            >
              {t("dashboard.openReceivable")}{" "}
              <IconArrowRight className="icon" />
            </button>
          </div>
        </section>
      </div>
    </div>
  );
}
