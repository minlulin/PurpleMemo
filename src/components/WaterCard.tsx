// The Dashboard's water card: a glass that fills with today's progress, the
// one-tap cup, a custom amount, and the last seven days against the goal.
//
// The same component is used on the desktop Dashboard and the phone's, with
// `compact` only changing density — the behaviour, the wording and the
// arithmetic are one implementation, so the two surfaces cannot disagree
// about what "today" means.

import { useState } from "react";
import { formatDate, formatNumber } from "../lib/format.ts";
import { goalMet, MAX_DRINK_ML, progressFraction } from "../lib/water.ts";
import { useLocale, useT } from "./useTranslation.ts";

export interface WaterCardProps {
  totalMl: number;
  /** Null when neither a weight nor an override is set. */
  goalMl: number | null;
  /** The last seven days ending today, oldest first. */
  days: { date: string; totalMl: number }[];
  cupSizeMl: number;
  onLog: (amountMl: number) => Promise<void> | void;
  /** Open the setup that sets the goal up: the desktop's Settings section, or
   *  the phone's own water setup page. */
  onSetup?: () => void;
  compact?: boolean;
}

export function WaterCard({
  totalMl,
  goalMl,
  days,
  cupSizeMl,
  onLog,
  onSetup,
  compact = false,
}: WaterCardProps) {
  const t = useT();
  const locale = useLocale();
  const [custom, setCustom] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  const fraction = progressFraction(totalMl, goalMl);
  const met = goalMet(totalMl, goalMl);
  const percent = Math.round(fraction * 100);
  const weekMax = Math.max(goalMl ?? 0, ...days.map((day) => day.totalMl), 1);

  const log = async (amount: number) => {
    if (
      busy ||
      !Number.isFinite(amount) ||
      amount <= 0 ||
      amount > MAX_DRINK_ML
    )
      return;
    setBusy(true);
    setFailed(false);
    try {
      await onLog(Math.round(amount));
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  const customAmount = Number(custom);
  const customValid =
    custom.trim() !== "" &&
    Number.isFinite(customAmount) &&
    customAmount > 0 &&
    customAmount <= MAX_DRINK_ML;

  return (
    <div className={compact ? "water-card is-compact" : "water-card"}>
      <div className="water-head">
        <span className="water-title">{t("water.title")}</span>
        <span className={met ? "badge badge-accent" : "badge"}>
          {met ? t("water.goalMetShort") : t("water.today")}
        </span>
      </div>

      <div className="water-body">
        <div
          className="water-glass"
          role="img"
          aria-label={
            goalMl === null
              ? t("water.glassNoGoalAria", {
                  total: formatNumber(locale, totalMl),
                })
              : t("water.glassAria", {
                  total: formatNumber(locale, totalMl),
                  goal: formatNumber(locale, goalMl),
                })
          }
        >
          <span
            className="water-glass-fill"
            style={{ blockSize: `${percent}%` }}
          />
        </div>

        <div className="water-figures">
          {goalMl === null ? (
            <>
              <p className="water-amount">{formatNumber(locale, totalMl)} ml</p>
              <p className="muted">{t("water.noGoal")}</p>
              {onSetup !== undefined ? (
                <button type="button" className="btn" onClick={onSetup}>
                  {t("water.setup")}
                </button>
              ) : null}
            </>
          ) : (
            <>
              <p className="water-amount">
                {t("water.progress", {
                  total: formatNumber(locale, totalMl),
                  goal: formatNumber(locale, goalMl),
                })}
              </p>
              <p className="muted">
                {met
                  ? t("water.goalMet")
                  : t("water.remaining", {
                      ml: formatNumber(locale, goalMl - totalMl),
                    })}
              </p>
            </>
          )}

          <div className="water-actions">
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy}
              aria-label={t("water.addAria", { ml: cupSizeMl })}
              onClick={() => void log(cupSizeMl)}
            >
              {t("water.addCup", { ml: cupSizeMl })}
            </button>
            <label className="water-custom">
              <span className="visually-hidden">{t("water.customLabel")}</span>
              <input
                className="input water-custom-input"
                type="number"
                min={1}
                step={10}
                inputMode="numeric"
                placeholder={t("water.customPlaceholder")}
                aria-label={t("water.customLabel")}
                value={custom}
                onChange={(event) => setCustom(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && customValid) {
                    event.preventDefault();
                    void log(customAmount).then(() => setCustom(""));
                  }
                }}
              />
              <button
                type="button"
                className="btn btn-ghost"
                disabled={busy || !customValid}
                onClick={() => void log(customAmount).then(() => setCustom(""))}
              >
                {t("water.add")}
              </button>
            </label>
          </div>
        </div>
      </div>

      <div className="water-week">
        <span className="visually-hidden">{t("water.weekHeading")}</span>
        {days.map((day) => {
          const fill = day.totalMl / weekMax;
          return (
            <span
              key={day.date}
              className="water-day"
              role="img"
              aria-label={
                goalMl === null
                  ? t("water.dayAria", {
                      date: formatDate(locale, day.date),
                      ml: formatNumber(locale, day.totalMl),
                    })
                  : t("water.dayAriaGoal", {
                      date: formatDate(locale, day.date),
                      ml: formatNumber(locale, day.totalMl),
                      goal: formatNumber(locale, goalMl),
                    })
              }
            >
              <span className="water-day-track">
                <span
                  className={
                    goalMl !== null && day.totalMl >= goalMl
                      ? "water-day-fill is-met"
                      : "water-day-fill"
                  }
                  style={{
                    blockSize: `${Math.max(4, Math.round(fill * 100))}%`,
                  }}
                />
              </span>
            </span>
          );
        })}
      </div>

      {failed ? (
        <p className="alert alert-error" role="alert">
          {t("water.logFailed")}
        </p>
      ) : null}
    </div>
  );
}
