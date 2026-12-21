// P3d Habits page: daily logs, current/best streaks, week progress,
// month grid. Pure streak/week math lives in lib/habits.ts; the month grid
// is reused from the journal (same Sunday-start grid).

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ConfirmButton } from "../components/ConfirmButton.tsx";
import { EmptyState } from "../components/EmptyState.tsx";
import { HelpTip } from "../components/HelpTip.tsx";
import {
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconHabits,
  IconPlus,
} from "../components/icons.tsx";
import { LoadErrorBanner } from "../components/LoadErrorBanner.tsx";
import { Skeleton } from "../components/Skeleton.tsx";
import { useLocale, useT } from "../components/useTranslation.ts";
import { habitsRepo } from "../data/app.ts";
import { shiftYearMonth, todayLocal, yearMonthOf } from "../lib/dates.ts";
import { errText } from "../lib/errors.ts";
import { formatDate } from "../lib/format.ts";
import {
  type HabitDayLog,
  type HabitScheduleKind,
  parseSchedule,
} from "../lib/habits.ts";
import {
  buildMonthGrid,
  DAY_LABEL_KEYS,
  monthLabel,
  weekRowKey,
} from "../lib/journal.ts";
import { createLoadGuard } from "../lib/loads.ts";
import type { HabitRow } from "../lib/types.ts";
import { useDayRollover } from "../lib/useDayRollover.ts";

interface HabitProgress {
  current: number;
  best: number;
  week: { date: string; done: boolean; skipped: boolean }[];
  score: number;
  due: boolean;
  logs: HabitDayLog[];
}

export default function HabitsPage() {
  const t = useT();
  const locale = useLocale();
  /**
   * The day the loaded week and the check-in buttons are read against (C2 —
   * the TasksPage B8 shape): state, so the "Done today" state and the log rows
   * behind it always come from one load. `reload` sets it with the rows; the
   * rollover tick below re-runs that load. The two write paths take
   * `todayLocal()` themselves, so they book the real day.
   */
  const [today, setToday] = useState(() => todayLocal());
  const [habits, setHabits] = useState<HabitRow[]>([]);
  const [progress, setProgress] = useState<Map<number, HabitProgress>>(
    new Map(),
  );
  const [dates, setDates] = useState<Map<number, string[]>>(new Map());
  const [gridMonth, setGridMonth] = useState(() => yearMonthOf(todayLocal()));
  const [expanded, setExpanded] = useState<Set<number>>(() => new Set());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [name, setName] = useState("");
  /** The schedule the add form will create: daily, certain days, or N a week. */
  const [scheduleKind, setScheduleKind] = useState<HabitScheduleKind>("daily");
  const [scheduleDays, setScheduleDays] = useState<Set<number>>(
    () => new Set(),
  );
  const [timesPerWeek, setTimesPerWeek] = useState("3");
  const [target, setTarget] = useState("");
  /** The amount typed per measurable habit, keyed by habit id. */
  const [amounts, setAmounts] = useState<Record<number, string>>({});
  /** Add-habit submit guard: ref authoritative, state for the button (P3-6). */
  const savingRef = useRef(false);
  const [saving, setSaving] = useState(false);
  /**
   * A toggle is in flight (D3). `toggleLog` is read-then-write: a second tap
   * deletes what the first insert wrote — one intent, no log — or, interleaved
   * before either write, both inserts trip UNIQUE (habit_id, log_date) and
   * surface as a raw SQLite banner. Same shape as InboxPage's
   * `convertingRef`: the ref is authoritative, the state is what the buttons
   * read. Deliberately page-level, not per-row: one toggle ends in a reload of
   * the whole page, so every toggle button waits for it rather than looking
   * live while its tap would be refused.
   */
  const togglingRef = useRef<boolean>(false);
  const [toggling, setToggling] = useState(false);
  /**
   * Sequence token for `reload`: two toggles may not install out of order
   * (D3). The shared guard instead of a hand-rolled counter
   * — same monotonic token, one implementation.
   */
  const reloadGuard = useMemo(() => createLoadGuard(), []);

  const reload = useCallback(async () => {
    // The day THIS load is for, read when the load runs (C2).
    const day = todayLocal();
    const token = reloadGuard.begin();
    setLoadFailed(false);
    try {
      // One two-query pass covers every habit: the old shape was
      // progress (2 queries) plus calendar dates (1 query) per habit — 3N IPC
      // round trips on first paint. `habitProgressList` already reads all the
      // log rows it needs, so the dates ride along at no extra cost.
      const progs = await habitsRepo.habitProgressList(day);
      if (!reloadGuard.isCurrent(token)) return; // a newer load owns the view
      const hs = progs.map((p) => p.habit);
      setHabits(hs);
      setProgress(
        new Map<number, HabitProgress>(
          progs.map((p): [number, HabitProgress] => [
            p.habit.id,
            {
              current: p.current,
              best: p.best,
              week: p.week,
              score: p.score,
              due: p.due,
              logs: p.logs,
            },
          ]),
        ),
      );
      setDates(
        new Map<number, string[]>(
          progs.map((p): [number, string[]] => [p.habit.id, p.dates]),
        ),
      );
      // The rows and the day they belong to land in the same batch.
      setToday(day);
      setError(null);
      setLoadFailed(false);
    } catch {
      if (reloadGuard.isCurrent(token)) setLoadFailed(true);
    } finally {
      if (reloadGuard.isCurrent(token)) setLoading(false);
    }
  }, [reloadGuard]);

  useEffect(() => {
    void reload();
  }, [reload]);

  // The page stays mounted across midnight, so nothing re-renders it when the
  // date rolls over (C2): this tick is what makes "Mark done today" and the
  // week strip talk about the new day.
  useDayRollover((day) => {
    setToday(day);
    void reload();
  });

  const addHabit = async () => {
    if (savingRef.current) return;
    const trimmed = name.trim();
    if (trimmed.length === 0) return;
    // A "certain days" habit with no day would never be due again, so it is
    // refused here with its reason instead of being stored that way.
    if (scheduleKind === "weekdays" && scheduleDays.size === 0) {
      setError(t("habits.daysRequired"));
      return;
    }
    savingRef.current = true;
    setSaving(true);
    try {
      const weekly = Number(timesPerWeek);
      await habitsRepo.createHabit(
        trimmed,
        {
          kind: scheduleKind,
          days:
            scheduleKind === "weekdays"
              ? [...scheduleDays].sort((a, b) => a - b)
              : [],
          timesPerWeek:
            Number.isFinite(weekly) && weekly >= 1
              ? Math.min(7, Math.round(weekly))
              : 1,
        },
        Math.max(0, Math.round(Number(target) || 0)),
      );
      setName("");
      setTarget("");
      await reload();
    } catch (e) {
      setError(errText(e));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  /** Skip (or un-skip) today: no penalty to the streak or the score. */
  const skip = async (habitId: number, date: string) => {
    if (togglingRef.current) return;
    togglingRef.current = true;
    setToggling(true);
    try {
      await habitsRepo.skipDay(habitId, date);
      await reload();
    } catch (e) {
      setError(errText(e));
    } finally {
      togglingRef.current = false;
      setToggling(false);
    }
  };

  /** A measurable check-in: the amount typed, credited against the target. */
  const logAmount = async (habitId: number, date: string) => {
    const raw = amounts[habitId] ?? "";
    const amount = Math.round(Number(raw));
    if (raw.trim() === "" || !Number.isFinite(amount) || amount <= 0) return;
    if (togglingRef.current) return;
    togglingRef.current = true;
    setToggling(true);
    try {
      await habitsRepo.logAmount(habitId, date, amount);
      setAmounts((current) => ({ ...current, [habitId]: "" }));
      await reload();
    } catch (e) {
      setError(errText(e));
    } finally {
      togglingRef.current = false;
      setToggling(false);
    }
  };

  const toggle = async (habitId: number, date: string) => {
    if (togglingRef.current) return;
    togglingRef.current = true;
    setToggling(true);
    try {
      await habitsRepo.toggleLog(habitId, date);
      await reload();
    } catch (e) {
      setError(errText(e));
    } finally {
      togglingRef.current = false;
      setToggling(false);
    }
  };

  const removeHabit = async (id: number) => {
    try {
      await habitsRepo.deleteHabit(id);
      await reload();
    } catch (e) {
      setError(errText(e));
    }
  };

  const shiftMonth = (delta: number) => {
    setGridMonth(shiftYearMonth(gridMonth, delta));
  };

  return (
    <div className="budget-page">
      <header className="page-header">
        <div className="page-header-main">
          <div className="page-title-row">
            <span className="page-icon-badge">
              <IconHabits className="icon" />
            </span>
            <div>
              <h2 className="editor-title">{t("habits.title")}</h2>
              <HelpTip text={t("habits.upgradesHint")} />
            </div>
          </div>
        </div>
        <form
          className="inline-form"
          onSubmit={(e) => {
            e.preventDefault();
            void addHabit();
          }}
        >
          <input
            aria-label={t("habits.newNameAria")}
            placeholder={t("habits.namePlaceholder")}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <select
            className="select"
            value={scheduleKind}
            aria-label={t("habits.scheduleAria")}
            onChange={(e) =>
              setScheduleKind(e.target.value as HabitScheduleKind)
            }
          >
            <option value="daily">{t("habits.scheduleDaily")}</option>
            <option value="weekdays">{t("habits.scheduleWeekdays")}</option>
            <option value="weekly">{t("habits.scheduleWeekly")}</option>
          </select>
          {scheduleKind === "weekly" ? (
            <input
              className="input habit-number"
              type="number"
              min={1}
              max={7}
              value={timesPerWeek}
              aria-label={t("habits.timesPerWeekAria")}
              onChange={(e) => setTimesPerWeek(e.target.value)}
            />
          ) : null}
          <input
            className="input habit-number"
            type="number"
            min={1}
            value={target}
            placeholder={t("habits.targetPlaceholder")}
            aria-label={t("habits.targetAria")}
            onChange={(e) => setTarget(e.target.value)}
          />
          <button
            type="submit"
            className="btn btn-primary"
            disabled={saving || name.trim().length === 0}
          >
            <IconPlus className="icon" /> {t("habits.add")}
          </button>
        </form>
        {scheduleKind === "weekdays" ? (
          // Same shape as the editor's view modes: a fieldset IS the ARIA
          // `group`, and the seven toggles are the ISO weekdays.
          <fieldset className="editor-viewmodes">
            <legend className="visually-hidden">{t("habits.daysAria")}</legend>
            {DAY_LABEL_KEYS.map((key, index) => {
              const day = index === 0 ? 7 : index;
              const on = scheduleDays.has(day);
              return (
                <button
                  key={key}
                  type="button"
                  className={on ? "btn is-on" : "btn"}
                  aria-pressed={on}
                  onClick={() =>
                    setScheduleDays((prev) => {
                      const next = new Set(prev);
                      if (next.has(day)) next.delete(day);
                      else next.add(day);
                      return next;
                    })
                  }
                >
                  {t(key)}
                </button>
              );
            })}
          </fieldset>
        ) : null}
      </header>

      {loading ? (
        <div className="dashboard-grid">
          {[0, 1, 2].map((i) => (
            <Skeleton key={`habit-${i}`} variant="card" />
          ))}
        </div>
      ) : null}
      <LoadErrorBanner failed={loadFailed} onRetry={() => void reload()} />
      {error !== null ? (
        <p className="alert alert-error" role="alert">
          {error}
        </p>
      ) : null}

      {loadFailed || loading ? null : habits.length === 0 ? (
        <section className="settings-section">
          <EmptyState>{t("habits.empty")}</EmptyState>
        </section>
      ) : (
        <div className="dashboard-grid">
          {habits.map((h) => {
            const p = progress.get(h.id);
            const todayCell = p?.week.find((d) => d.date === today);
            const doneToday = todayCell?.done ?? false;
            const skippedToday = todayCell?.skipped ?? false;
            const open = expanded.has(h.id);
            const sched = parseSchedule(h);
            const schedText =
              sched.kind === "weekly"
                ? t("habits.timesPerWeekShort", { count: sched.timesPerWeek })
                : sched.kind === "weekdays"
                  ? sched.days
                      .map((day) => {
                        const key = DAY_LABEL_KEYS[day === 7 ? 0 : day];
                        return key === undefined ? "" : t(key);
                      })
                      .filter((label) => label !== "")
                      .join(" ")
                  : "";
            return (
              <section key={h.id} className="budget-manage" aria-label={h.name}>
                <div className="dash-card-head">
                  <div className="row-main">
                    <span className="row-title">
                      <b>{h.name}</b>
                    </span>
                    <span className="row-sub figure">
                      {t("habits.strength", { score: p?.score ?? 100 })} ·{" "}
                      {t("habits.streak", {
                        current: p?.current ?? 0,
                        best: p?.best ?? 0,
                      })}
                      {h.target_amount > 0
                        ? ` · ${t("habits.target", { target: h.target_amount })}`
                        : ""}
                      {schedText === "" ? "" : ` · ${schedText}`}
                    </span>
                  </div>
                  <span className="row-actions">
                    <button
                      type="button"
                      className={doneToday ? "btn is-on" : "btn btn-primary"}
                      aria-pressed={doneToday}
                      disabled={toggling}
                      onClick={() => void toggle(h.id, todayLocal())}
                    >
                      {doneToday
                        ? t("habits.doneToday")
                        : t("habits.markDoneToday")}
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost"
                      aria-pressed={skippedToday}
                      disabled={toggling}
                      onClick={() => void skip(h.id, todayLocal())}
                    >
                      {skippedToday
                        ? t("habits.skippedToday")
                        : t("habits.skipToday")}
                    </button>
                    {/* Cascades to every `habit_logs` row, so the streak history
                        goes with it and cannot be rebuilt (review P2-10). */}
                    <ConfirmButton
                      className="btn btn-ghost"
                      what={t("habits.deleteWhat", { name: h.name })}
                      onConfirm={() => removeHabit(h.id)}
                    >
                      {t("common.delete")}
                    </ConfirmButton>
                  </span>
                </div>

                {h.target_amount > 0 ? (
                  <div className="editor-row">
                    <input
                      className="input"
                      type="number"
                      min={1}
                      value={amounts[h.id] ?? ""}
                      placeholder={t("habits.amountPlaceholder", {
                        target: h.target_amount,
                      })}
                      aria-label={t("habits.amountAria", { name: h.name })}
                      onChange={(e) => {
                        const value = e.target.value;
                        setAmounts((current) => ({
                          ...current,
                          [h.id]: value,
                        }));
                      }}
                    />
                    <button
                      type="button"
                      className="btn"
                      disabled={toggling || (amounts[h.id] ?? "").trim() === ""}
                      onClick={() => void logAmount(h.id, todayLocal())}
                    >
                      {t("habits.logAmount")}
                    </button>
                  </div>
                ) : null}

                <div className="habit-week-block">
                  <span className="editor-pane-label">{t("habits.last7")}</span>
                  <div className="habit-week-strip">
                    {(p?.week ?? []).map((d) => {
                      const dayIdx = new Date(`${d.date}T00:00:00`).getDay();
                      return (
                        <button
                          key={d.date}
                          type="button"
                          className={
                            d.done
                              ? "habit-day-btn is-on"
                              : d.skipped
                                ? "habit-day-btn is-skipped"
                                : "habit-day-btn"
                          }
                          aria-pressed={d.done || d.skipped}
                          aria-label={formatDate(locale, d.date)}
                          disabled={toggling}
                          onClick={() => void toggle(h.id, d.date)}
                        >
                          <span>
                            {DAY_LABEL_KEYS[dayIdx] === undefined
                              ? ""
                              : t(DAY_LABEL_KEYS[dayIdx])}
                          </span>
                          <span>
                            {d.done
                              ? "✓"
                              : d.skipped
                                ? "–"
                                : Number(d.date.slice(8))}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="habit-month-toggle">
                  <div className="month-nav">
                    <span className="editor-pane-label">
                      {t("habits.monthHistory")}
                    </span>
                    <button
                      type="button"
                      className="btn btn-ghost"
                      aria-expanded={open}
                      onClick={() =>
                        setExpanded((prev) => {
                          const next = new Set(prev);
                          if (next.has(h.id)) next.delete(h.id);
                          else next.add(h.id);
                          return next;
                        })
                      }
                    >
                      {open ? (
                        <IconChevronDown className="icon" />
                      ) : (
                        <IconChevronRight className="icon" />
                      )}
                      {open ? t("habits.hideMonth") : t("habits.showMonth")}
                    </button>
                  </div>
                  {open ? (
                    <>
                      <div className="month-nav">
                        <button
                          type="button"
                          className="btn btn-icon"
                          aria-label={t("month.previous")}
                          title={t("month.previous")}
                          onClick={() => shiftMonth(-1)}
                        >
                          <IconChevronLeft className="icon" />
                        </button>
                        <span className="side-heading month-label">
                          {monthLabel(gridMonth, t)}
                        </span>
                        <button
                          type="button"
                          className="btn btn-icon"
                          aria-label={t("month.next")}
                          title={t("month.next")}
                          onClick={() => shiftMonth(1)}
                        >
                          <IconChevronRight className="icon" />
                        </button>
                      </div>

                      <table className="month-grid">
                        <caption className="visually-hidden">
                          {t("month.gridCaption", {
                            month: monthLabel(gridMonth, t),
                            name: h.name,
                          })}
                        </caption>
                        <thead>
                          <tr className="week-row week-head">
                            {DAY_LABEL_KEYS.map((key) => (
                              <th key={key} className="day-head" scope="col">
                                {t(key)}
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {buildMonthGrid(gridMonth, dates.get(h.id) ?? []).map(
                            (week) => (
                              <tr className="week-row" key={weekRowKey(week)}>
                                {week.map((cell, ci) => (
                                  <td
                                    key={cell?.date ?? `blank-${ci}`}
                                    className="day-td"
                                  >
                                    {cell === null ? (
                                      <span className="day-cell is-blank" />
                                    ) : (
                                      <button
                                        type="button"
                                        className={[
                                          "day-cell",
                                          cell.hasEntry ? "is-active" : "",
                                          cell.date === today ? "is-today" : "",
                                        ]
                                          .filter((c) => c.length > 0)
                                          .join(" ")}
                                        aria-pressed={cell.hasEntry}
                                        aria-label={formatDate(
                                          locale,
                                          cell.date,
                                        )}
                                        disabled={toggling || cell.date > today}
                                        onClick={() =>
                                          void toggle(h.id, cell.date)
                                        }
                                      >
                                        {Number(cell.date.slice(8))}
                                      </button>
                                    )}
                                  </td>
                                ))}
                              </tr>
                            ),
                          )}
                        </tbody>
                      </table>
                    </>
                  ) : null}
                </div>
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}
