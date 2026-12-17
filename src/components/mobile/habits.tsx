// The phone's Habits screen: 1-tap check-ins, creating a habit with its plain
// schedule picker, and deleting one with its history.
//
// One row component serves this screen and the Dashboard's habit card, so a
// habit behaves the same wherever the phone shows it: a scheduled day offers
// a live check-in, a day the schedule skips rests, and a habit with a target
// asks for the amount instead of silently writing zero.

import { useCallback, useRef, useState } from "react";
import { habitsRepo } from "../../data/app.ts";
import { todayLocal } from "../../lib/dates.ts";
import type { HabitScheduleKind } from "../../lib/habits.ts";
import { DAY_LABEL_KEYS } from "../../lib/journal.ts";
import { phoneHabitState } from "../../lib/mobileDashboard.ts";
import { habitDraftProblem, habitDraftValues } from "../../lib/mobileHabits.ts";
import type { HabitRow } from "../../lib/types.ts";
import { ConfirmButton } from "../ConfirmButton.tsx";
import { Dialog } from "../Dialog.tsx";
import { EmptyState } from "../EmptyState.tsx";
import { HelpTip } from "../HelpTip.tsx";
import { useT } from "../useTranslation.ts";
import { LoadMessage, useLoad } from "./common.tsx";

/** The progress row `habitProgressList` returns, as the row reads it. */
export interface HabitProgressRow {
  habit: HabitRow;
  current: number;
  best: number;
  week: { date: string; done: boolean; skipped: boolean }[];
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
  onClose,
  onCreated,
}: {
  onClose: () => void;
  onCreated: () => void;
}) {
  const t = useT();
  const [name, setName] = useState("");
  const [kind, setKind] = useState<HabitScheduleKind>("daily");
  const [days, setDays] = useState<ReadonlySet<number>>(() => new Set());
  const [timesPerWeek, setTimesPerWeek] = useState("3");
  const [target, setTarget] = useState("");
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
      await habitsRepo.createHabit(draft.name.trim(), schedule, targetAmount);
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
        {t("habits.add")}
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
            {saving ? t("notes.saving") : t("habits.add")}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

export function HabitsScreen() {
  const t = useT();
  const today = todayLocal();
  const load = useCallback(() => habitsRepo.habitProgressList(today), [today]);
  const { data, failed, reload } = useLoad(load);
  const [writeFailed, setWriteFailed] = useState(false);
  const [deleteFailed, setDeleteFailed] = useState(false);
  const [creating, setCreating] = useState(false);

  const habits = data ?? [];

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
      </div>
      <LoadMessage failed={failed || writeFailed} />
      {deleteFailed ? (
        <p className="mobile-error" role="alert">
          {t("mobile.habits.deleteFailed")}
        </p>
      ) : null}
      {data !== null && habits.length === 0 ? (
        <EmptyState>{t("mobile.habits.empty")}</EmptyState>
      ) : null}
      <ul className="mobile-list" aria-label={t("mobile.habits.listAria")}>
        {habits.map((progress) => (
          <li key={progress.habit.id}>
            <HabitCheckinRow
              progress={progress}
              today={today}
              onChanged={reload}
              onFailed={() => setWriteFailed(true)}
            />
            <div className="row-actions">
              <ConfirmButton
                className="btn btn-ghost"
                what={t("habits.deleteWhat", { name: progress.habit.name })}
                onConfirm={() => removeHabit(progress.habit.id)}
              >
                {t("common.delete")}
              </ConfirmButton>
            </div>
          </li>
        ))}
      </ul>
      <button
        type="button"
        className="mobile-link-btn"
        onClick={reload}
        hidden={!failed}
      >
        {t("common.tryAgain")}
      </button>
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
