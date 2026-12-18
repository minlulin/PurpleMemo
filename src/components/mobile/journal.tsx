// The phone's Journal screen: one entry per day, month grid, recent entries,
// prompt row, and delete with confirm. Journal stays on this phone (C2): the
// repo writes local rows only, and backup covers them.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { journalRepo, settingsRepo } from "../../data/app.ts";
import { shiftYearMonth, todayLocal, yearMonthOf } from "../../lib/dates.ts";
import { errText } from "../../lib/errors.ts";
import { formatDate } from "../../lib/format.ts";
import {
  buildMonthGrid,
  DAY_LABEL_KEYS,
  monthLabel,
  recentEntryDates,
  weekRowKey,
} from "../../lib/journal.ts";
import { pickerPrompts, seedContent } from "../../lib/templates.ts";
import { ConfirmButton } from "../ConfirmButton.tsx";
import { HelpTip } from "../HelpTip.tsx";
import { useLocale, useT } from "../useTranslation.ts";
import { LoadingMessage, LoadMessage } from "./common.tsx";

export function JournalScreen() {
  const t = useT();
  const locale = useLocale();
  const [month, setMonth] = useState(() => yearMonthOf(todayLocal()));
  const [entryDates, setEntryDates] = useState<string[]>([]);
  const [activeDate, setActiveDate] = useState(() => todayLocal());
  const [content, setContent] = useState("");
  const [savedContent, setSavedContent] = useState("");
  const [savedPrompts, setSavedPrompts] = useState<string[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pendingDate, setPendingDate] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const loadSeq = useRef(0);
  const savingRef = useRef(false);
  const today = todayLocal();

  const refreshGrid = useCallback(async (targetMonth: string) => {
    try {
      setEntryDates(await journalRepo.datesInMonth(targetMonth));
    } catch (e) {
      setError(errText(e));
    }
  }, []);

  useEffect(() => {
    void refreshGrid(month);
  }, [month, refreshGrid]);

  useEffect(() => {
    let cancelled = false;
    settingsRepo
      .getPrompts("journal")
      .then((prompts) => {
        if (!cancelled) setSavedPrompts(prompts);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    void reloadKey; // retry counter re-runs the load
    const seq = ++loadSeq.current;
    setLoading(true);
    setFailed(false);
    // Never show the previous day's text under the new date: a failed load
    // would otherwise leave a live editor that overwrites unseen.
    setContent("");
    setSavedContent("");
    journalRepo
      .getEntry(activeDate)
      .then((entry) => {
        if (seq !== loadSeq.current) return;
        setContent(entry?.content ?? "");
        setSavedContent(entry?.content ?? "");
        setError(null);
      })
      .catch((e) => {
        if (seq !== loadSeq.current) return;
        setFailed(true);
        setError(errText(e));
      })
      .finally(() => {
        if (seq === loadSeq.current) setLoading(false);
      });
  }, [activeDate, reloadKey]);

  const dirty = !loading && content !== savedContent;
  const prompts = useMemo(
    () => pickerPrompts("journal", savedPrompts, t),
    [savedPrompts, t],
  );
  const weeks = useMemo(
    () => buildMonthGrid(month, entryDates),
    [month, entryDates],
  );
  const entrySet = useMemo(() => new Set(entryDates), [entryDates]);
  const recent = useMemo(() => recentEntryDates(entryDates), [entryDates]);

  const applyDate = (date: string) => {
    setPendingDate(null);
    setActiveDate(date);
    setMonth(yearMonthOf(date));
  };

  const pickDate = (date: string) => {
    if (date === activeDate) return;
    if (dirty) {
      setPendingDate(date);
      return;
    }
    applyDate(date);
  };

  const save = async (): Promise<boolean> => {
    if (savingRef.current) return false;
    savingRef.current = true;
    setSaving(true);
    setError(null);
    const date = activeDate;
    const snapshot = content;
    try {
      const exists = savedContent !== "";
      if (!exists && snapshot.trim() === "") {
        // An empty day with nothing saved writes no row.
        return true;
      }
      await journalRepo.upsertEntry(date, snapshot);
      if (date === activeDate) setSavedContent(snapshot);
      await refreshGrid(month);
      return true;
    } catch (e) {
      setError(errText(e));
      return false;
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const remove = async () => {
    setError(null);
    try {
      await journalRepo.deleteEntry(activeDate);
      setContent("");
      setSavedContent("");
      await refreshGrid(month);
    } catch (e) {
      setError(errText(e));
    }
  };

  return (
    <section className="mobile-page">
      <div className="mobile-section-head">
        <p className="mobile-section-kicker">{t("nav.journal")}</p>
        <HelpTip text={t("mobile.journal.localHint")} />
      </div>
      <div className="mobile-actions">
        <button
          type="button"
          className="btn btn-ghost"
          onClick={() => {
            pickDate(today);
          }}
        >
          {t("journal.today")}
        </button>
      </div>
      <LoadingMessage loading={loading} />
      <LoadMessage failed={failed} onRetry={() => setReloadKey((k) => k + 1)} />
      <div className="mobile-quick">
        <div className="mobile-section-head">
          <p className="mobile-section-kicker">{t("journal.calendar")}</p>
        </div>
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
        <table className="month-grid">
          <caption className="visually-hidden">{monthLabel(month, t)}</caption>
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
            {weeks.map((week) => (
              <tr className="week-row" key={weekRowKey(week)}>
                {week.map((cell) =>
                  cell === null ? (
                    <td
                      key={`${weekRowKey(week)}-blank`}
                      className="day-cell is-blank"
                    />
                  ) : (
                    <td key={cell.date} className="day-td">
                      <button
                        type="button"
                        aria-label={formatDate(locale, cell.date)}
                        aria-pressed={cell.date === activeDate}
                        className={[
                          "day-cell",
                          cell.date === activeDate ? "is-active" : "",
                          cell.date === today ? "is-today" : "",
                          entrySet.has(cell.date) ? "has-entry" : "",
                        ]
                          .filter((c) => c.length > 0)
                          .join(" ")}
                        onClick={() => pickDate(cell.date)}
                      >
                        {Number(cell.date.slice(8, 10))}
                      </button>
                    </td>
                  ),
                )}
              </tr>
            ))}
          </tbody>
        </table>
        {recent.length > 0 ? (
          <>
            <p className="mobile-card-meta">{t("journal.recentEntries")}</p>
            <div className="mobile-actions">
              {recent.map((date) => (
                <button
                  key={date}
                  type="button"
                  className={
                    date === activeDate ? "btn is-on" : "btn btn-ghost"
                  }
                  onClick={() => pickDate(date)}
                >
                  {formatDate(locale, date)}
                </button>
              ))}
            </div>
          </>
        ) : null}
      </div>
      {pendingDate !== null ? (
        <div className="mobile-quick">
          <p className="mobile-note">{t("mobile.journal.unsavedSwitch")}</p>
          <div className="mobile-actions">
            <button
              type="button"
              className="btn btn-primary"
              disabled={saving}
              onClick={() => {
                void save().then((ok) => {
                  if (ok && pendingDate !== null) applyDate(pendingDate);
                });
              }}
            >
              {t("journal.save")}
            </button>
            <button
              type="button"
              className="btn"
              disabled={saving}
              onClick={() => {
                setContent(savedContent);
                if (pendingDate !== null) applyDate(pendingDate);
              }}
            >
              {t("journal.discard")}
            </button>
            <button
              type="button"
              className="btn btn-ghost"
              disabled={saving}
              onClick={() => setPendingDate(null)}
            >
              {t("common.cancel")}
            </button>
          </div>
        </div>
      ) : null}
      <div className="mobile-quick">
        <p className="mobile-card-title">{formatDate(locale, activeDate)}</p>
        {prompts.length > 0 ? (
          <div className="mobile-actions">
            {prompts.map((prompt) => (
              <button
                key={prompt}
                type="button"
                className="btn btn-ghost"
                disabled={loading || saving || failed}
                onClick={() =>
                  setContent((current) => seedContent(current, prompt))
                }
              >
                {prompt}
              </button>
            ))}
          </div>
        ) : null}
        <textarea
          className="input"
          rows={10}
          value={content}
          disabled={loading || saving || failed}
          placeholder={t("journal.placeholder")}
          aria-label={t("journal.contentAria")}
          onChange={(event) => setContent(event.currentTarget.value)}
        />
        {error !== null ? (
          <p className="mobile-error" role="alert">
            {error}
          </p>
        ) : null}
        <div className="row-actions">
          <button
            type="button"
            className="btn btn-primary"
            disabled={loading || saving || failed || !dirty}
            onClick={() => void save()}
          >
            {saving ? t("journal.saving") : t("journal.save")}
          </button>
          {savedContent !== "" ? (
            <ConfirmButton
              className="btn btn-ghost"
              what={t("journal.deleteWhat")}
              disabled={saving}
              onConfirm={() => remove()}
            >
              {t("common.moveToTrash")}
            </ConfirmButton>
          ) : null}
        </div>
      </div>
    </section>
  );
}
