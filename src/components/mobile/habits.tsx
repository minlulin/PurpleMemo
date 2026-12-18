// The phone's Habits screen: 1-tap check-ins, skip, a 7-day week strip with
// backfill, the month history, creating a habit with its plain schedule
// picker, and deleting one with its history.

import { useCallback, useRef, useState } from "react";
import { habitsRepo } from "../../data/app.ts";
import { shiftYearMonth, todayLocal, yearMonthOf } from "../../lib/dates.ts";
import { formatDate } from "../../lib/format.ts";
import {
  type HabitDayLog,
  type HabitScheduleKind,
  parseSchedule,
} from "../../lib/habits.ts";
import { DAY_LABEL_KEYS, monthLabel } from "../../lib/journal.ts";
import { phoneHabitState } from "../../lib/mobileDashboard.ts";
import {
  habitDraftProblem,
  habitDraftValues,
  habitMonthGrid,
} from "../../lib/mobileHabits.ts";
import type { HabitRow } from "../../lib/types.ts";
import { ConfirmButton } from "../ConfirmButton.tsx";
import { Dialog } from "../Dialog.tsx";
import { EmptyState } from "../EmptyState.tsx";
import { HelpTip } from "../HelpTip.tsx";
import { useLocale, useT } from "../useTranslation.ts";
import {
  LoadingMessage,
  LoadMessage,
  SaveMessage,
  useLoad,
} from "./common.tsx";

/** The progress row `habitProgressList` returns, as the row reads it. */
export interface HabitProgressRow {
  habit: HabitRow;
  current: number;
  best: number;
  week: { date: string; done: boolean; skipped: boolean }[];
  dates: string[];
  skips: string[];
  logs: HabitDayLog[];
  score: number;
  due: boolean;
}

/**
 * One habit on the phone.
 *
 * `due` decides whether a check-in is offered at all: a habit scheduled for
 * other weekdays (or a weekly habit whose week is answered) shows as resting
 * with "not due today" rather than a live box that would record an off-day.
 * The strength score leads the meta line, the same figure the desktop shows.
 *
 * A measurable habit (target above zero) opens a small inline amount field
 * instead of writing `amount = 0`; saving writes through `logAmount`, which
 * upserts the day's row. Habits without a target keep the one-tap toggle,
 * and an already-done row keeps its box so the check-in can be undone.
 */
export function HabitCheckinRow({
  progress,
  today,
  onChanged,
  onFailed,
}: {
  progress: HabitProgressRow;
  today: string;
  onChanged: () => void;
  onFailed: () => void;
}) {
  const t = useT();
  const state = phoneHabitState(progress, today);
  const [busy, setBusy] = useState(false);
  const [amountOpen, setAmountOpen] = useState(false);
  const [amount, setAmount] = useState("");

  const run = async (write: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await write();
      onChanged();
    } catch {
      onFailed();
    } finally {
      setBusy(false);
    }
  };

  const toggle = () => {
    if (state.target > 0 && !state.done) {
      setAmountOpen((open) => !open);
      return;
    }
    setAmountOpen(false);
    void run(() => habitsRepo.toggleLog(progress.habit.id, today));
  };

  const saveAmount = () => {
    const value = Number(amount);
    if (!Number.isFinite(value) || value <= 0) return;
    void run(async () => {
      await habitsRepo.logAmount(progress.habit.id, today, value);
      setAmount("");
      setAmountOpen(false);
    });
  };

  const meta = (
    <span className="mobile-row-meta">
      {t("habits.strength", { score: progress.score })}
      {" · "}
      {t("mobile.habits.streak", { count: String(progress.current) })}
      {" · "}
      {t("mobile.habits.best", { count: String(progress.best) })}
    </span>
  );

  // Not due: no live check-in today, just the habit and how it stands.
  if (!state.done && !state.due) {
    return (
      <div className="mobile-row is-rest">
        <span className="mobile-row-text">
          {progress.habit.name}
          <span className="mobile-row-meta">{t("mobile.habits.notDue")}</span>
          {meta}
        </span>
      </div>
    );
  }

  return (
    <>
      <label className={state.done ? "mobile-row is-done" : "mobile-row"}>
        <input
          type="checkbox"
          checked={state.done}
          disabled={busy}
          aria-label={
            state.done
              ? t("mobile.markNotDoneOf", { title: progress.habit.name })
              : t("mobile.markDoneOf", { title: progress.habit.name })
          }
          onChange={toggle}
        />
        <span className="mobile-row-text">
          {progress.habit.name}
          {meta}
        </span>
      </label>
      {amountOpen ? (
        <div className="mobile-habit-amount">
          <input
            className="input"
            type="number"
            min={1}
            inputMode="numeric"
            value={amount}
            disabled={busy}
            placeholder={t("habits.amountPlaceholder", {
              target: state.target,
            })}
            aria-label={t("habits.amountAria", {
              name: progress.habit.name,
            })}
            onChange={(event) => setAmount(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                saveAmount();
              }
            }}
          />
          <button
            type="button"
            className="btn"
            disabled={busy || amount.trim() === ""}
            onClick={saveAmount}
          >
            {t("habits.logAmount")}
          </button>
          <button
            type="button"
            className="btn btn-ghost"
            disabled={busy}
            onClick={() => setAmountOpen(false)}
          >
            {t("common.cancel")}
          </button>
        </div>
      ) : null}
    </>
  );
}

/**
 * The create-habit dialog: name, the plain schedule picker (every day, certain
 * days, or times per week) and an optional target. The schedule and target are
 * normalized by `lib/mobileHabits.ts`, the same rules the desktop form applies,
 * before `habitsRepo.createHabit` writes the row.
 */
function HabitCreateDialog({
  habit = null,
  onClose,
  onCreated,
}: {
  habit?: HabitRow | null;
  onClose: () => void;
  onCreated: () => void;
}) {
  const t = useT();
  const initial = habit === null ? null : parseSchedule(habit);
  const [name, setName] = useState(habit?.name ?? "");
  const [kind, setKind] = useState<HabitScheduleKind>(initial?.kind ?? "daily");
  const [days, setDays] = useState<ReadonlySet<number>>(
    () => new Set(initial?.days ?? []),
  );
  const [timesPerWeek, setTimesPerWeek] = useState(
    String(initial?.timesPerWeek ?? 3),
  );
  const [target, setTarget] = useState(
    habit !== null && habit.target_amount > 0
      ? String(habit.target_amount)
      : "",
  );
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);

  const toggleDay = (day: number) => {
    setDays((current) => {
      const next = new Set(current);
      if (next.has(day)) next.delete(day);
      else next.add(day);
      return next;
    });
  };

  const submit = async () => {
    if (savingRef.current) return;
    const draft = {
      name,
      kind,
      days: [...days].sort((a, b) => a - b),
      timesPerWeek,
      target,
    };
    const problem = habitDraftProblem(draft);
    if (problem === "name") return;
    if (problem === "days") {
      setError(t("habits.daysRequired"));
      return;
    }
    savingRef.current = true;
    setSaving(true);
    setError(null);
    try {
      const { schedule, targetAmount } = habitDraftValues(draft);
      if (habit === null) {
        await habitsRepo.createHabit(draft.name.trim(), schedule, targetAmount);
      } else {
        await habitsRepo.updateHabit(
          habit.id,
          draft.name.trim(),
          schedule,
          targetAmount,
        );
      }
      onCreated();
    } catch {
      setError(t("mobile.habits.saveFailed"));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  return (
    <Dialog
      labelledBy="mobile-habit-create-title"
      onClose={onClose}
      locked={saving}
    >
      <h2 className="editor-title" id="mobile-habit-create-title">
        {habit === null ? t("habits.add") : t("common.edit")}
      </h2>
      <form
        className="mobile-form"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <label className="mobile-field">
          <span>{t("habits.newNameAria")}</span>
          <input
            className="input"
            type="text"
            value={name}
            placeholder={t("habits.namePlaceholder")}
            disabled={saving}
            onChange={(event) => setName(event.currentTarget.value)}
          />
        </label>
        <label className="mobile-field">
          <span>{t("habits.scheduleAria")}</span>
          <select
            className="input"
            value={kind}
            disabled={saving}
            onChange={(event) =>
              setKind(event.currentTarget.value as HabitScheduleKind)
            }
          >
            <option value="daily">{t("habits.scheduleDaily")}</option>
            <option value="weekdays">{t("habits.scheduleWeekdays")}</option>
            <option value="weekly">{t("habits.scheduleWeekly")}</option>
          </select>
        </label>
        {kind === "weekdays" ? (
          <fieldset className="editor-viewmodes">
            <legend className="visually-hidden">{t("habits.daysAria")}</legend>
            {DAY_LABEL_KEYS.map((key, index) => {
              const day = index === 0 ? 7 : index;
              const on = days.has(day);
              return (
                <button
                  key={key}
                  type="button"
                  className={on ? "btn is-on" : "btn"}
                  aria-pressed={on}
                  disabled={saving}
                  onClick={() => toggleDay(day)}
                >
                  {t(key)}
                </button>
              );
            })}
          </fieldset>
        ) : null}
        {kind === "weekly" ? (
          <label className="mobile-field">
            <span>{t("habits.timesPerWeekAria")}</span>
            <input
              className="input"
              type="number"
              min={1}
              max={7}
              inputMode="numeric"
              value={timesPerWeek}
              disabled={saving}
              onChange={(event) => setTimesPerWeek(event.currentTarget.value)}
            />
          </label>
        ) : null}
        <label className="mobile-field">
          <span>{t("habits.targetAria")}</span>
          <input
            className="input"
            type="number"
            min={1}
            inputMode="numeric"
            value={target}
            placeholder={t("habits.targetPlaceholder")}
            disabled={saving}
            onChange={(event) => setTarget(event.currentTarget.value)}
          />
        </label>
        {error !== null ? (
          <p className="mobile-error" role="alert">
            {error}
          </p>
        ) : null}
        <div className="row-actions">
          <button
            type="button"
            className="btn btn-ghost"
            disabled={saving}
            onClick={onClose}
          >
            {t("common.cancel")}
          </button>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={saving || name.trim() === ""}
          >
            {saving
              ? t("notes.saving")
              : habit === null
                ? t("habits.add")
                : t("common.save")}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

export function HabitsScreen() {
  const t = useT();
  const locale = useLocale();
  const today = todayLocal();
  const load = useCallback(() => habitsRepo.habitProgressList(today), [today]);
  const { data, failed, loading, reload } = useLoad(load);
  const [writeFailed, setWriteFailed] = useState(false);
  const [deleteFailed, setDeleteFailed] = useState(false);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<HabitRow | null>(null);
  const [showMonth, setShowMonth] = useState(false);
  const [month, setMonth] = useState(() => yearMonthOf(today));
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [weekAmountFor, setWeekAmountFor] = useState<{
    habitId: number;
    logDate: string;
  } | null>(null);
  const [weekAmount, setWeekAmount] = useState("");

  const habits = data ?? [];

  const runRow = async (key: string, write: () => Promise<unknown>) => {
    if (busyKey !== null) return;
    setBusyKey(key);
    setWriteFailed(false);
    try {
      await write();
      reload();
    } catch {
      setWriteFailed(true);
    } finally {
      setBusyKey(null);
    }
  };

  const skip = (habitId: number) =>
    runRow(`skip-${habitId}`, () => habitsRepo.skipDay(habitId, today));

  const toggleDate = (habitId: number, date: string) =>
    runRow(`day-${habitId}-${date}`, () => habitsRepo.toggleLog(habitId, date));

  const saveWeekAmount = (habitId: number, date: string) => {
    const value = Number(weekAmount);
    if (!Number.isFinite(value) || value <= 0) return;
    void runRow(`amount-${habitId}-${date}`, async () => {
      await habitsRepo.logAmount(habitId, date, value);
      setWeekAmountFor(null);
      setWeekAmount("");
    });
  };

  const removeHabit = async (id: number) => {
    setDeleteFailed(false);
    try {
      await habitsRepo.deleteHabit(id);
      reload();
    } catch {
      setDeleteFailed(true);
    }
  };

  return (
    <section className="mobile-page">
      <div className="mobile-section-head">
        <p className="mobile-section-kicker">{t("nav.habits")}</p>
        <HelpTip text={t("mobile.habits.noCreate")} />
      </div>
      <div className="mobile-actions">
        <button
          type="button"
          className="btn btn-primary"
          onClick={() => setCreating(true)}
        >
          {t("habits.add")}
        </button>
        <button
          type="button"
          className={showMonth ? "btn btn-ghost is-on" : "btn btn-ghost"}
          aria-pressed={showMonth}
          onClick={() => setShowMonth((open) => !open)}
        >
          {showMonth ? t("habits.hideMonth") : t("habits.showMonth")}
        </button>
      </div>
      {showMonth ? (
        <div className="mobile-quick">
          <p className="mobile-section-kicker">{t("habits.monthHistory")}</p>
          <div className="mobile-actions mobile-nav-row">
            <button
              type="button"
              className="btn btn-ghost"
              aria-label={t("month.previous")}
              onClick={() => setMonth((m) => shiftYearMonth(m, -1))}
            >
              {t("month.previous")}
            </button>
            <span className="mobile-card-title">{monthLabel(month, t)}</span>
            <button
              type="button"
              className="btn btn-ghost"
              aria-label={t("month.next")}
              onClick={() => setMonth((m) => shiftYearMonth(m, 1))}
            >
              {t("month.next")}
            </button>
          </div>
          <span className="mobile-card-meta">
            {t("mobile.habits.legendDone")}
            {" · "}
            {t("mobile.habits.legendSkipped")}
            {" · "}
            {t("mobile.habits.legendMissed")}
          </span>
        </div>
      ) : null}
      <LoadingMessage loading={loading && data === null} />
      <LoadMessage failed={failed} onRetry={reload} />
      <SaveMessage failed={writeFailed} />
      {deleteFailed ? (
        <p className="mobile-error" role="alert">
          {t("mobile.habits.deleteFailed")}
        </p>
      ) : null}
      {data !== null && habits.length === 0 ? (
        <EmptyState>{t("mobile.habits.empty")}</EmptyState>
      ) : null}
      <ul className="mobile-list" aria-label={t("mobile.habits.listAria")}>
        {habits.map((progress) => {
          const todayCell = progress.week.find((d) => d.date === today);
          const doneToday = todayCell?.done ?? false;
          const skippedToday = todayCell?.skipped ?? false;
          const habitState = phoneHabitState(progress, today);
          const weekTarget = progress.habit.target_amount ?? 0;
          const cells = habitMonthGrid(
            progress.habit,
            progress.dates,
            progress.skips,
            month,
            today,
          );
          return (
            <li key={progress.habit.id}>
              <div className="mobile-card">
                <HabitCheckinRow
                  progress={progress}
                  today={today}
                  onChanged={reload}
                  onFailed={() => setWriteFailed(true)}
                />
                {!doneToday && (habitState.due || skippedToday) ? (
                  <div className="row-actions">
                    <button
                      type="button"
                      className={skippedToday ? "btn is-on" : "btn btn-ghost"}
                      aria-pressed={skippedToday}
                      disabled={busyKey !== null}
                      onClick={() => void skip(progress.habit.id)}
                    >
                      {skippedToday
                        ? t("habits.skippedToday")
                        : t("habits.skipToday")}
                    </button>
                  </div>
                ) : null}
                <div className="habit-week-block">
                  <span className="editor-pane-label">{t("habits.last7")}</span>
                  <div className="habit-week-strip">
                    {progress.week.map((d) => {
                      const dayIdx = new Date(`${d.date}T00:00:00`).getDay();
                      const dayKey = DAY_LABEL_KEYS[dayIdx];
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
                          disabled={
                            busyKey !== null ||
                            (d.date === today &&
                              !habitState.due &&
                              !d.done &&
                              !d.skipped)
                          }
                          onClick={() => {
                            if (weekTarget > 0 && !d.done && !d.skipped) {
                              setWeekAmountFor({
                                habitId: progress.habit.id,
                                logDate: d.date,
                              });
                              setWeekAmount("");
                              return;
                            }
                            if (
                              weekAmountFor?.habitId === progress.habit.id &&
                              weekAmountFor.logDate === d.date
                            ) {
                              setWeekAmountFor(null);
                              setWeekAmount("");
                            }
                            void toggleDate(progress.habit.id, d.date);
                          }}
                        >
                          <span>{dayKey === undefined ? "" : t(dayKey)}</span>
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
                  {weekAmountFor?.habitId === progress.habit.id ? (
                    <div className="mobile-habit-amount">
                      <input
                        className="input"
                        type="number"
                        min={1}
                        inputMode="numeric"
                        value={weekAmount}
                        disabled={busyKey !== null}
                        placeholder={t("habits.amountPlaceholder", {
                          target: weekTarget,
                        })}
                        aria-label={t("habits.amountAria", {
                          name: progress.habit.name,
                        })}
                        onChange={(event) =>
                          setWeekAmount(event.currentTarget.value)
                        }
                        onKeyDown={(event) => {
                          if (event.key === "Enter") {
                            event.preventDefault();
                            if (weekAmountFor !== null) {
                              saveWeekAmount(
                                weekAmountFor.habitId,
                                weekAmountFor.logDate,
                              );
                            }
                          }
                        }}
                      />
                      <button
                        type="button"
                        className="btn"
                        disabled={busyKey !== null || weekAmount.trim() === ""}
                        onClick={() =>
                          saveWeekAmount(
                            weekAmountFor.habitId,
                            weekAmountFor.logDate,
                          )
                        }
                      >
                        {t("habits.logAmount")}
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost"
                        disabled={busyKey !== null}
                        onClick={() => {
                          setWeekAmountFor(null);
                          setWeekAmount("");
                        }}
                      >
                        {t("common.cancel")}
                      </button>
                    </div>
                  ) : null}
                </div>
                {showMonth ? (
                  <section
                    className="mobile-habit-month"
                    aria-label={progress.habit.name}
                  >
                    {cells.map((week) => {
                      const first = week.find((cell) => cell !== null);
                      let blank = 0;
                      return (
                        <div
                          className="mobile-habit-month-row"
                          key={first?.date ?? "blank"}
                        >
                          {week.map((cell) => {
                            if (cell === null) {
                              blank += 1;
                              return (
                                <span
                                  key={`${first?.date ?? "week"}-blank-${blank}`}
                                  className="mobile-habit-month-cell is-blank"
                                />
                              );
                            }
                            return (
                              <span
                                key={cell.date}
                                className={`mobile-habit-month-cell is-${cell.status}`}
                                title={t(
                                  cell.status === "done"
                                    ? "mobile.habits.dayDone"
                                    : cell.status === "skipped"
                                      ? "mobile.habits.daySkipped"
                                      : cell.status === "missed"
                                        ? "mobile.habits.dayMissed"
                                        : "mobile.habits.dayNotRecorded",
                                )}
                              >
                                {Number(cell.date.slice(8))}
                                {cell.status === "done"
                                  ? " ✓"
                                  : cell.status === "skipped"
                                    ? " –"
                                    : cell.status === "missed"
                                      ? " ×"
                                      : ""}
                              </span>
                            );
                          })}
                        </div>
                      );
                    })}
                  </section>
                ) : null}
                <div className="row-actions">
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={() => setEditing(progress.habit)}
                  >
                    {t("common.edit")}
                  </button>
                  <ConfirmButton
                    className="btn btn-ghost"
                    what={t("habits.deleteWhat", {
                      name: progress.habit.name,
                    })}
                    onConfirm={() => removeHabit(progress.habit.id)}
                  >
                    {t("common.delete")}
                  </ConfirmButton>
                </div>
              </div>
            </li>
          );
        })}
      </ul>
      <button
        type="button"
        className="mobile-link-btn"
        onClick={reload}
        hidden={!failed}
      >
        {t("common.tryAgain")}
      </button>
      {editing !== null ? (
        <HabitCreateDialog
          habit={editing}
          onClose={() => setEditing(null)}
          onCreated={() => {
            setEditing(null);
            reload();
          }}
        />
      ) : null}
      {creating ? (
        <HabitCreateDialog
          onClose={() => setCreating(false)}
          onCreated={() => {
            setCreating(false);
            reload();
          }}
        />
      ) : null}
    </section>
  );
}
