// The phone's Calendar: the month, then the day's list underneath it.
//
// The same pure grid the desktop uses (`lib/calendar.ts`), painted small: one
// dot per kind of record, holidays in the Journal grid's own marks. Read-only
// — a task is finished on Tasks and a check-in is made on Habits.
//
// No week strip here: the panel is a phone's width, and a month plus the
// day's list is what reads at that size.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { calendarMonthSource } from "../../data/app.ts";
import {
  buildCalendarMonth,
  type CalendarSource,
  calendarDayHabits,
  calendarDayRecordedCount,
  calendarDaySummary,
  calendarDayTasks,
  calendarMonthMarks,
  EMPTY_CALENDAR_SOURCE,
} from "../../lib/calendar.ts";
import {
  addDays,
  shiftYearMonth,
  todayLocal,
  yearMonthOf,
} from "../../lib/dates.ts";
import { formatDate, formatLongDate } from "../../lib/format.ts";
import { DAY_LABEL_KEYS, monthLabel } from "../../lib/journal.ts";
import { formatMMK } from "../../lib/money.ts";
import { useDayRollover } from "../../lib/useDayRollover.ts";
import { EmptyState } from "../EmptyState.tsx";
import { HelpTip } from "../HelpTip.tsx";
import { IconCalendar, IconChevronLeft, IconChevronRight } from "../icons.tsx";
import { useLocale, useT } from "../useTranslation.ts";
import { LoadingMessage, LoadMessage } from "./common.tsx";

import { MobileScreen } from "./ui.tsx";
export function CalendarScreen() {
  const t = useT();
  const locale = useLocale();
  const [month, setMonth] = useState(() => yearMonthOf(todayLocal()));
  const [activeDate, setActiveDate] = useState(() => todayLocal());
  // The day the grid rings, kept in step with the clock like the desktop's:
  // the phone shell can stay mounted across midnight.
  const [today, setToday] = useState(() => todayLocal());
  const [source, setSource] = useState<CalendarSource>(EMPTY_CALENDAR_SOURCE);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const loadSeq = useRef(0);

  const load = useCallback(async (yearMonth: string) => {
    const seq = ++loadSeq.current;
    setLoading(true);
    try {
      const month = await calendarMonthSource(yearMonth);
      if (seq !== loadSeq.current) return;
      setSource(month);
      setFailed(false);
    } catch {
      if (seq === loadSeq.current) setFailed(true);
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(month);
  }, [month, load]);

  useDayRollover((day) => {
    setToday(day);
    setActiveDate(day);
    setMonth(yearMonthOf(day));
  });

  const weeks = useMemo(
    () => buildCalendarMonth(month, source),
    [month, source],
  );
  const label = monthLabel(month, t);
  const day = calendarDaySummary(activeDate, source);
  const dayTasks = calendarDayTasks(activeDate, source);
  const dayHabits = calendarDayHabits(activeDate, source);
  const hasMoney = day.incomeCents > 0 || day.expenseCents > 0;
  const marks = calendarMonthMarks(weeks);
  const dayIsEmpty =
    day.taskCount === 0 &&
    !day.hasJournal &&
    day.habitCount === 0 &&
    !hasMoney &&
    day.waterTotalMl === 0 &&
    day.holidays.length === 0;

  return (
    <MobileScreen>
      <div className="mobile-help-row">
        <HelpTip text={t("calendar.hint")} />
      </div>
      <LoadMessage failed={failed} onRetry={() => void load(month)} />
      <LoadingMessage loading={loading} />

      <div className="mobile-quick">
        <div className="mobile-day-nav">
          <button
            type="button"
            className="btn"
            aria-label={t("health.previousDay")}
            onClick={() => {
              const next = addDays(activeDate, -1);
              setActiveDate(next);
              setMonth(yearMonthOf(next));
            }}
          >
            <IconChevronLeft className="icon" /> {t("health.previousDay")}
          </button>
          <button
            type="button"
            className="btn"
            aria-label={t("health.nextDay")}
            onClick={() => {
              const next = addDays(activeDate, 1);
              setActiveDate(next);
              setMonth(yearMonthOf(next));
            }}
          >
            {t("health.nextDay")} <IconChevronRight className="icon" />
          </button>
        </div>
        <div className="month-nav">
          <button
            type="button"
            className="btn btn-icon"
            aria-label={t("calendar.previous")}
            title={t("calendar.previous")}
            onClick={() => setMonth((m) => shiftYearMonth(m, -1))}
          >
            <IconChevronLeft className="icon" />
          </button>
          <h2 className="side-heading month-label">{label}</h2>
          <button
            type="button"
            className="btn btn-icon"
            aria-label={t("calendar.next")}
            title={t("calendar.next")}
            onClick={() => setMonth((m) => shiftYearMonth(m, 1))}
          >
            <IconChevronRight className="icon" />
          </button>
        </div>
        <table className="month-grid mobile-cal-grid">
          <caption className="visually-hidden">{label}</caption>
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
            {weeks.map((week, weekIndex) => {
              const rowKey =
                week.find((cell) => cell !== null)?.date ??
                `${month}-week-${weekIndex}`;
              let blanks = 0;
              return (
                <tr className="week-row" key={rowKey}>
                  {week.map((cell) => {
                    if (cell === null) {
                      blanks += 1;
                      return (
                        <td
                          key={`${rowKey}-blank-${blanks}`}
                          className="day-cell is-blank"
                        />
                      );
                    }
                    const count = calendarDayRecordedCount(cell.summary);
                    const summary = cell.summary;
                    const observed = summary.holidays
                      .map((entry) => t(entry.nameKey))
                      .join(" · ");
                    return (
                      <td key={cell.date} className="day-td">
                        <button
                          type="button"
                          title={observed === "" ? undefined : observed}
                          aria-label={
                            count === 0
                              ? t("calendar.dayAriaEmpty", {
                                  date: formatDate(locale, cell.date),
                                })
                              : t("calendar.dayAria", {
                                  date: formatDate(locale, cell.date),
                                  count,
                                })
                          }
                          aria-pressed={cell.date === activeDate}
                          className={[
                            "day-cell",
                            cell.date === activeDate ? "is-active" : "",
                            cell.date === today ? "is-today" : "",
                          ]
                            .filter((c) => c.length > 0)
                            .join(" ")}
                          onClick={() => {
                            setActiveDate(cell.date);
                            setMonth(yearMonthOf(cell.date));
                          }}
                        >
                          {Number(cell.date.slice(8, 10))}
                          <span className="cal-marks" aria-hidden="true">
                            {summary.taskCount > 0 ? (
                              <span className="cal-mark is-tasks" />
                            ) : null}
                            {summary.hasJournal ? (
                              <span className="cal-mark is-journal" />
                            ) : null}
                            {summary.habitCount > 0 ? (
                              <span className="cal-mark is-habits" />
                            ) : null}
                            {summary.incomeCents > 0 ||
                            summary.expenseCents > 0 ? (
                              <span className="cal-mark is-money" />
                            ) : null}
                            {summary.waterGoalMet ? (
                              <span className="cal-mark is-water" />
                            ) : null}
                          </span>
                          {/* The holiday and full-moon marks are the desktop
                              calendar's own, so one day wears one symbol on
                              both surfaces. */}
                          {summary.holidays.some(
                            (entry) => entry.kind === "holiday",
                          ) ? (
                            <span
                              className="day-mark is-holiday"
                              aria-hidden="true"
                            />
                          ) : null}
                          {summary.holidays.some(
                            (entry) => entry.kind === "fullMoon",
                          ) ? (
                            <span
                              className="day-mark is-full-moon"
                              aria-hidden="true"
                            />
                          ) : null}
                        </button>
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
        {/* The same legend the desktop paints, and only for marks actually
            on screen: explaining a dot that is nowhere is noise. */}
        {Object.values(marks).some(Boolean) ? (
          <p className="day-marks-legend muted">
            {marks.tasks ? (
              <>
                <span className="cal-mark is-tasks" aria-hidden="true" />
                {t("calendar.legendTasks")}
              </>
            ) : null}
            {marks.journal ? (
              <>
                <span className="cal-mark is-journal" aria-hidden="true" />
                {t("calendar.legendJournal")}
              </>
            ) : null}
            {marks.habits ? (
              <>
                <span className="cal-mark is-habits" aria-hidden="true" />
                {t("calendar.legendHabits")}
              </>
            ) : null}
            {marks.money ? (
              <>
                <span className="cal-mark is-money" aria-hidden="true" />
                {t("calendar.legendMoney")}
              </>
            ) : null}
            {marks.water ? (
              <>
                <span className="cal-mark is-water" aria-hidden="true" />
                {t("calendar.legendWater")}
              </>
            ) : null}
            {marks.holidays ? (
              <>
                <span className="day-mark is-holiday" aria-hidden="true" />
                {t("journal.holidayLegend")}
                <span className="day-mark is-full-moon" aria-hidden="true" />
                {t("journal.fullMoonLegend")}
              </>
            ) : null}
          </p>
        ) : null}
        <button
          type="button"
          className="btn"
          onClick={() => {
            const dayNow = todayLocal();
            setActiveDate(dayNow);
            setMonth(yearMonthOf(dayNow));
          }}
        >
          <IconCalendar className="icon" /> {t("calendar.today")}
        </button>
      </div>

      <div className="mobile-quick">
        <p className="mobile-row-meta">{formatLongDate(locale, activeDate)}</p>
        {dayIsEmpty ? (
          <EmptyState>{t("calendar.dayEmpty")}</EmptyState>
        ) : (
          <>
            {day.holidays.length > 0 ? (
              <>
                <h2 className="mobile-section-title">
                  {t("calendar.holidaysHeading")}
                </h2>
                <ul className="mobile-list">
                  {day.holidays.map((entry) => (
                    <li
                      key={`${entry.date}-${entry.kind}`}
                      className="mobile-row"
                    >
                      <span className="mobile-row-text">
                        {t(entry.nameKey)}
                        <span className="mobile-row-meta">
                          {t(
                            entry.kind === "holiday"
                              ? "journal.holidayLegend"
                              : "journal.fullMoonLegend",
                          )}
                        </span>
                      </span>
                    </li>
                  ))}
                </ul>
              </>
            ) : null}
            {dayTasks.length > 0 ? (
              <>
                <h2 className="mobile-section-title">
                  {t("calendar.dayTasks")}
                </h2>
                <ul className="mobile-list">
                  {dayTasks.map((task) => (
                    <li key={`task-${task.id}`} className="mobile-row">
                      <span className="mobile-row-text">{task.title}</span>
                    </li>
                  ))}
                </ul>
              </>
            ) : null}
            <p className="mobile-row">
              <span className="mobile-row-text">
                {t("calendar.dayJournal")}
                <span className="mobile-row-meta">
                  {t(
                    day.hasJournal
                      ? "calendar.dayJournalWritten"
                      : "calendar.dayJournalMissing",
                  )}
                </span>
              </span>
            </p>
            {dayHabits.length > 0 ? (
              <>
                <h2 className="mobile-section-title">
                  {t("calendar.dayHabits")}
                </h2>
                <ul className="mobile-list">
                  {dayHabits.map((name) => (
                    <li key={name} className="mobile-row">
                      <span className="mobile-row-text">{name}</span>
                    </li>
                  ))}
                </ul>
              </>
            ) : null}
            {hasMoney ? (
              <p className="mobile-row">
                <span className="mobile-row-text">
                  {t("calendar.dayMoney")}
                  <span className="mobile-row-meta">
                    {[
                      day.incomeCents > 0
                        ? t("calendar.dayMoneyIn", {
                            amount: formatMMK(day.incomeCents),
                          })
                        : null,
                      day.expenseCents > 0
                        ? t("calendar.dayMoneyOut", {
                            amount: formatMMK(day.expenseCents),
                          })
                        : null,
                    ]
                      .filter((line) => line !== null)
                      .join(" · ")}
                  </span>
                </span>
              </p>
            ) : null}
            {day.waterTotalMl > 0 ? (
              <p className="mobile-row">
                <span className="mobile-row-text">
                  {t("calendar.dayWater")}
                  <span className="mobile-row-meta">
                    {source.waterGoalMl !== null
                      ? t("calendar.dayWaterGoal", {
                          total: day.waterTotalMl,
                          goal: source.waterGoalMl,
                        })
                      : t("calendar.dayWaterNoGoal", {
                          total: day.waterTotalMl,
                        })}
                  </span>
                </span>
              </p>
            ) : null}
          </>
        )}
      </div>
    </MobileScreen>
  );
}
