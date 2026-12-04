// The phone's Habits screen: 1-tap check-ins, no creation.
//
// One row component serves this screen and the Dashboard's habit card, so a
// habit behaves the same wherever the phone shows it: a scheduled day offers
// a live check-in, a day the schedule skips rests, and a habit with a target
// asks for the amount instead of silently writing zero.

import { useCallback, useState } from "react";
import { habitsRepo } from "../../data/app.ts";
import { todayLocal } from "../../lib/dates.ts";
import { phoneHabitState } from "../../lib/mobileDashboard.ts";
import type { HabitRow } from "../../lib/types.ts";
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

export function HabitsScreen() {
  const t = useT();
  const today = todayLocal();
  const load = useCallback(() => habitsRepo.habitProgressList(today), [today]);
  const { data, failed, reload } = useLoad(load);
  const [writeFailed, setWriteFailed] = useState(false);

  const habits = data ?? [];

  return (
    <section className="mobile-page">
      <div className="mobile-section-head">
        <p className="mobile-section-kicker">{t("nav.habits")}</p>
        <HelpTip text={t("mobile.habits.noCreate")} />
      </div>
      <LoadMessage failed={failed || writeFailed} />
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
    </section>
  );
}
