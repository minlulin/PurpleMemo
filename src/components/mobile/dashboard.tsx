// The phone's Dashboard: money, due tasks, pinned notes, habit check-ins
// and the quick capture that opens Notes' compose form.

import { useCallback, useEffect, useState } from "react";
import {
  budgetRepo,
  habitsRepo,
  inboxRepo,
  journalRepo,
  notesRepo,
  tasksRepo,
  waterRepo,
} from "../../data/app.ts";
import { isAndroidPlatform } from "../../lib/android-reminders.ts";
import {
  buildWidgetMirror,
  publishWidgetMirror,
} from "../../lib/android-widgets.ts";
import { dayMoneyTotals, onThisDay } from "../../lib/dashboard.ts";
import { localISODateTime, todayLocal } from "../../lib/dates.ts";
import { formatDate, formatLongDate } from "../../lib/format.ts";
import type { SearchResult } from "../../lib/globalSearch.ts";
import { recordedBalanceCents } from "../../lib/mobileBudget.ts";
import { pinnedNotes, urgentTasks } from "../../lib/mobileDashboard.ts";
import { formatMMK } from "../../lib/money.ts";
import { buildTodayPlan } from "../../lib/today.ts";
import type { TaskRow } from "../../lib/types.ts";
import { dailyGoalMl } from "../../lib/water.ts";
import { onWidgetRefreshNeeded } from "../../lib/widgetEvents.ts";
import { EmptyState } from "../EmptyState.tsx";
import { HealthCheckinCard } from "../HealthCheckinCard.tsx";
import { HelpTip } from "../HelpTip.tsx";
import { useLocale, useT } from "../useTranslation.ts";
import { WaterCard } from "../WaterCard.tsx";
import {
  LoadingMessage,
  LoadMessage,
  SaveMessage,
  useLoad,
} from "./common.tsx";
import { HabitCheckinRow } from "./habits.tsx";
import { MobileSearch } from "./search.tsx";

export function DashboardScreen({
  onOpenNote,
  onOpenWater,
  onOpenResult,
}: {
  onOpenNote: (id: number) => void;
  /** A search result was tapped: open the phone screen it belongs to. */
  onOpenResult: (result: SearchResult) => void;
  /**
   * Where the water card's no-goal invitation leads: the phone's own setup
   * page, because water settings never sync and the desktop's goal cannot
   * arrive here.
   */
  onOpenWater: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const load = useCallback(async () => {
    const today = todayLocal();
    const [
      balances,
      tasks,
      notes,
      onDayNotes,
      onDayJournal,
      habits,
      waterSettings,
      waterLogs,
      waterWeek,
      reminders,
      dayEntries,
      inboxItems,
    ] = await Promise.all([
      budgetRepo.listWalletBalances(),
      tasksRepo.dueTasks(today),
      notesRepo.listNotes({ limit: 100 }),
      notesRepo.onThisDayNotes(today),
      journalRepo.onThisDay(today),
      habitsRepo.habitProgressList(today),
      waterRepo.settings(),
      waterRepo.logsForDay(today),
      waterRepo.dailyTotals(7, today),
      tasksRepo.dueReminders(localISODateTime(new Date())),
      budgetRepo.listDayEntries(today),
      inboxRepo.listOpen(),
    ]);
    return {
      today,
      balances,
      tasks,
      notes,
      habits,
      reminders,
      inboxWaiting: inboxItems.length,
      money: dayMoneyTotals(dayEntries),
      onThisDay: onThisDay(onDayJournal, onDayNotes, today),
      waterGoalMl: dailyGoalMl(waterSettings),
      waterTotalMl: waterLogs.reduce((sum, log) => sum + log.amount_ml, 0),
      waterDays: waterWeek,
      cupSizeMl: waterSettings.cupSizeMl,
    };
  }, []);
  const { data, failed, loading, reload } = useLoad(load);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [writeFailed, setWriteFailed] = useState(false);
  const [text, setText] = useState("");
  const [saved, setSaved] = useState(false);

  const completeTask = async (task: TaskRow) => {
    setBusyKey(`task:${task.id}`);
    setWriteFailed(false);
    try {
      await tasksRepo.completeTask(task.id);
      reload();
    } catch {
      setWriteFailed(true);
    } finally {
      setBusyKey(null);
    }
  };

  const logWater = async (amountMl: number) => {
    setWriteFailed(false);
    try {
      await waterRepo.log(amountMl);
      reload();
    } catch {
      setWriteFailed(true);
    }
  };

  const today = data?.today ?? todayLocal();
  const balances = data?.balances ?? [];
  const tasks = data === null ? [] : urgentTasks(data.tasks, data.today);
  const pinned = data === null ? [] : pinnedNotes(data.notes);
  const habits = data?.habits ?? [];

  // The day's asks, from the load above (Batch 3 S3). The phone shows the
  // summary only: the lists below it already carry the check-off controls,
  // and a second copy of every row would be a second thing to keep in step.
  const plan = buildTodayPlan(
    {
      tasks: data?.tasks ?? [],
      reminders: data?.reminders ?? [],
      habits: habits.map((progress) => ({
        id: progress.habit.id,
        name: progress.habit.name,
        targetAmount: progress.habit.target_amount ?? 0,
        due: progress.due,
      })),
      waterTotalMl: data?.waterTotalMl ?? 0,
      waterGoalMl: data?.waterGoalMl ?? null,
      incomeCents: data?.money.incomeCents ?? 0,
      expenseCents: data?.money.expenseCents ?? 0,
      onThisDayCount: data?.onThisDay.length ?? 0,
      inboxWaiting: data?.inboxWaiting ?? 0,
    },
    today,
  );
  const { waiting } = plan;

  /**
   * Publish the home screen's Today widget (Batch 7).
   *
   * The widget cannot read the encrypted database, so the app hands it the
   * summary it has just drawn: the same plan, clipped to a handful of rows. No
   * extra read, and the two surfaces cannot disagree about what asks for a tap
   * today. Off the phone this is a no-op (`publishWidgetMirror` checks), and a
   * failed publish is silent: a widget one refresh behind is not an error the
   * user could act on.
   */
  const publishMirror = useCallback(() => {
    if (!isAndroidPlatform() || data === null) return;
    const day = data.today;
    const progress = data.habits ?? [];
    const dayPlan = buildTodayPlan(
      {
        tasks: data.tasks,
        reminders: data.reminders,
        habits: progress.map((row) => ({
          id: row.habit.id,
          name: row.habit.name,
          targetAmount: row.habit.target_amount ?? 0,
          due: row.due,
        })),
        waterTotalMl: data.waterTotalMl,
        waterGoalMl: data.waterGoalMl,
        incomeCents: data.money.incomeCents,
        expenseCents: data.money.expenseCents,
        onThisDayCount: data.onThisDay.length,
        inboxWaiting: data.inboxWaiting,
      },
      day,
    );
    void publishWidgetMirror(
      buildWidgetMirror(dayPlan, {
        title: t("widget.title"),
        date: formatLongDate(locale, day),
        empty: t("widget.empty"),
        capture: t("widget.capture"),
      }),
    );
  }, [data, t, locale]);

  // Publish now, and again whenever the day may have changed elsewhere — a
  // sync from the desktop is the one case this screen cannot see for itself
  // (`widgetEvents.ts`). The refresh re-reads first, so the panel is drawn from
  // the same rows this screen would show after the sync. Both are
  // best-effort and Android-only.
  useEffect(() => {
    publishMirror();
  }, [publishMirror]);
  useEffect(() => onWidgetRefreshNeeded(reload), [reload]);

  const capture = async () => {
    const body = text.trim();
    if (body === "") return;
    try {
      await notesRepo.createNote({ title: "", content: body });
      setText("");
      setSaved(true);
      reload();
    } catch {
      setSaved(false);
      setWriteFailed(true);
    }
  };

  return (
    <section className="mobile-page">
      <LoadingMessage loading={loading && data === null} />
      <LoadMessage failed={failed} onRetry={reload} />
      <SaveMessage failed={writeFailed} />
      <MobileSearch onOpenResult={onOpenResult} />

      <div className="mobile-quick">
        <div className="mobile-section-head">
          <p className="mobile-section-kicker">{t("dashboard.nowHeading")}</p>
          <span className={waiting > 0 ? "badge badge-warn" : "badge"}>
            {waiting}
          </span>
          <HelpTip text={t("dashboard.nowHint")} />
        </div>
        {plan.empty ? (
          <p className="muted">{t("dashboard.nowEmpty")}</p>
        ) : (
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
              <span className="figure">
                {(data?.waterGoalMl ?? null) !== null
                  ? t("dashboard.nowWaterValue", {
                      total: data?.waterTotalMl ?? 0,
                      goal: data?.waterGoalMl ?? 0,
                    })
                  : t("dashboard.nowWaterNoGoal", {
                      total: data?.waterTotalMl ?? 0,
                    })}
              </span>
            </li>
            <li className="today-chip">
              <span className="today-chip-label">
                {t("dashboard.nowMoneyChip")}
              </span>
              <span className="figure">
                {t("dashboard.nowMoneyValue", {
                  income: formatMMK(data?.money.incomeCents ?? 0),
                  expense: formatMMK(data?.money.expenseCents ?? 0),
                })}
              </span>
            </li>
            <li className="today-chip">
              <span className="today-chip-label">
                {t("dashboard.nowOnThisDayChip")}
              </span>
              <span className="figure">{data?.onThisDay.length ?? 0}</span>
            </li>
          </ul>
        )}
      </div>

      <div className="mobile-quick">
        <HealthCheckinCard date={today} compact onChanged={reload} />
      </div>

      <div className="mobile-quick">
        <WaterCard
          compact
          totalMl={data?.waterTotalMl ?? 0}
          goalMl={data?.waterGoalMl ?? null}
          days={data?.waterDays ?? []}
          cupSizeMl={data?.cupSizeMl ?? 250}
          onLog={logWater}
          onSetup={onOpenWater}
        />
      </div>

      <div className="mobile-quick">
        <p className="mobile-section-kicker">
          {t("mobile.dashboard.recordedBalance")}
        </p>
        {data !== null && balances.length === 0 ? (
          <EmptyState>{t("mobile.dashboard.noWallets")}</EmptyState>
        ) : (
          <>
            <p className="mobile-balance">
              {formatMMK(recordedBalanceCents(balances), locale)}
            </p>
            <ul
              className="mobile-list"
              aria-label={t("mobile.dashboard.walletsAria")}
            >
              {balances.map((wallet) => (
                <li key={wallet.id} className="mobile-wallet-line">
                  <span className="mobile-row-text">{wallet.name}</span>
                  <span className="mobile-row-meta">
                    {formatMMK(wallet.balanceCents, locale)}
                  </span>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>

      <div className="mobile-quick">
        <p className="mobile-section-kicker">
          {t("mobile.dashboard.tasksHeading")}
        </p>
        {data !== null && tasks.length === 0 ? (
          <EmptyState>{t("mobile.dashboard.noTasks")}</EmptyState>
        ) : null}
        <ul
          className="mobile-list"
          aria-label={t("mobile.dashboard.tasksAria")}
        >
          {tasks.map((task) => (
            <li key={task.id}>
              <label className="mobile-row">
                <input
                  type="checkbox"
                  checked={false}
                  disabled={busyKey === `task:${task.id}`}
                  aria-label={t("mobile.markDoneOf", { title: task.title })}
                  onChange={() => void completeTask(task)}
                />
                <span className="mobile-row-text">
                  {task.title}
                  {task.due_date !== null ? (
                    <span className="mobile-row-meta">
                      {task.due_date < today
                        ? t("tasks.overdue")
                        : t("tasks.due", {
                            date: formatDate(locale, task.due_date),
                          })}
                    </span>
                  ) : null}
                </span>
              </label>
            </li>
          ))}
        </ul>
      </div>

      <div className="mobile-quick">
        <p className="mobile-section-kicker">
          {t("mobile.dashboard.pinnedHeading")}
        </p>
        {data !== null && pinned.length === 0 ? (
          <EmptyState>{t("mobile.dashboard.noPinned")}</EmptyState>
        ) : null}
        <ul
          className="mobile-list"
          aria-label={t("mobile.dashboard.pinnedAria")}
        >
          {pinned.map((note) => (
            <li key={note.id}>
              <button
                type="button"
                className="mobile-card mobile-card-btn"
                onClick={() => onOpenNote(note.id)}
              >
                <span className="mobile-card-title">
                  {note.title.trim() === "" ? t("notes.untitled") : note.title}
                </span>
                {note.content.trim() !== "" ? (
                  <span className="mobile-card-body">{note.content}</span>
                ) : null}
                <span className="mobile-card-meta">
                  {t("mobile.dashboard.openNote")}
                </span>
              </button>
            </li>
          ))}
        </ul>
      </div>

      {/* On This Day: nothing written on this day before means no card at
          all. A journal entry has no per-entry reader route on the phone, so
          it reads as plain text while a note opens in the reader, exactly as
          the pinned cards do. */}
      {data !== null && data.onThisDay.length > 0 ? (
        <div className="mobile-quick">
          <div className="mobile-section-head">
            <p className="mobile-section-kicker">
              {t("mobile.dashboard.onThisDayHeading")}
            </p>
            <HelpTip text={t("mobile.dashboard.onThisDayHint")} />
          </div>
          <ul
            className="mobile-list"
            aria-label={t("mobile.dashboard.onThisDayHeading")}
          >
            {data.onThisDay.map((item) =>
              item.kind === "note" ? (
                <li key={`on-this-day-note-${item.id}`}>
                  <button
                    type="button"
                    className="mobile-card mobile-card-btn"
                    onClick={() => onOpenNote(item.id)}
                  >
                    <span className="mobile-card-title">
                      {item.title.trim() === ""
                        ? t("notes.untitled")
                        : item.title}
                    </span>
                    {item.excerpt !== "" ? (
                      <span className="mobile-card-body">{item.excerpt}</span>
                    ) : null}
                    <span className="mobile-card-meta">
                      {t("mobile.dashboard.onThisDayNote", {
                        year: item.year,
                      })}
                    </span>
                  </button>
                </li>
              ) : (
                <li key={`on-this-day-journal-${item.id}`}>
                  <div className="mobile-row">
                    <span className="mobile-row-text">
                      {item.excerpt}
                      <span className="mobile-row-meta">
                        {t("mobile.dashboard.onThisDayJournal", {
                          year: item.year,
                        })}
                      </span>
                    </span>
                  </div>
                </li>
              ),
            )}
          </ul>
        </div>
      ) : null}

      <div className="mobile-quick">
        <p className="mobile-section-kicker">
          {t("mobile.dashboard.habitsHeading")}
        </p>
        {data !== null && habits.length === 0 ? (
          <EmptyState>{t("mobile.dashboard.noHabits")}</EmptyState>
        ) : null}
        <ul
          className="mobile-list"
          aria-label={t("mobile.dashboard.habitsAria")}
        >
          {habits.map((progress) => (
            <li key={progress.habit.id}>
              <HabitCheckinRow
                progress={progress}
                today={today}
                onChanged={reload}
                onFailed={() => setWriteFailed(true)}
              />
            </li>
          ))}
        </ul>
      </div>

      <div className="mobile-quick">
        <div className="mobile-section-head">
          <label className="mobile-quick-label" htmlFor="mobile-quick-capture">
            {t("mobile.quickCapture")}
          </label>
          <HelpTip text={t("mobile.quickCaptureHint")} />
        </div>
        <input
          id="mobile-quick-capture"
          className="input"
          type="text"
          value={text}
          placeholder={t("mobile.quickCapturePlaceholder")}
          onChange={(event) => {
            setText(event.currentTarget.value);
            setSaved(false);
          }}
          onFocus={(event) => {
            const field = event.currentTarget;
            requestAnimationFrame(() =>
              field.scrollIntoView({ block: "center" }),
            );
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              void capture();
            }
          }}
        />
        <div className="mobile-actions">
          <button
            type="button"
            className="btn"
            disabled={text.trim() === ""}
            onClick={() => void capture()}
          >
            {t("notes.save")}
          </button>
        </div>
        {saved ? (
          <p className="mobile-saved" role="status">
            {t("mobile.noteSaved")}
          </p>
        ) : null}
      </div>
    </section>
  );
}
