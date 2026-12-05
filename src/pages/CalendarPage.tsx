// P3g Calendar page: one month across everything the app keeps.
//
// Tasks by due date, journal entries, habit check-ins, money by day, water
// against its goal, and the Myanmar holidays the Journal grid already marks.
// The grid itself is pure (`lib/calendar.ts`) and tested there; this page
// loads the month, paints it and lists the day the user picked. Read-only:
// a task is completed on Tasks and a check-in is made on Habits, so this
// surface has no write path of its own.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { EmptyState } from "../components/EmptyState.tsx";
import { HelpTip } from "../components/HelpTip.tsx";
import {
  IconCalendar,
  IconChevronLeft,
  IconChevronRight,
} from "../components/icons.tsx";
import { Skeleton } from "../components/Skeleton.tsx";
import { useLocale, useT } from "../components/useTranslation.ts";
import {
  budgetRepo,
  habitsRepo,
  journalRepo,
  tasksRepo,
  waterRepo,
} from "../data/app.ts";
import {
  buildCalendarMonth,
  type CalendarCell,
  type CalendarSource,
  calendarDayHabits,
  calendarDaySummary,
  calendarDayTasks,
} from "../lib/calendar.ts";
import {
  addDays,
  monthRange,
  shiftYearMonth,
  todayLocal,
  yearMonthOf,
} from "../lib/dates.ts";
import { errText } from "../lib/errors.ts";
import { formatLongDate } from "../lib/format.ts";
import { DAY_LABEL_KEYS, monthLabel } from "../lib/journal.ts";
import { formatMMK } from "../lib/money.ts";
import { useDayRollover } from "../lib/useDayRollover.ts";
import { dailyGoalMl } from "../lib/water.ts";

/** A month with nothing in it yet, so the first paint is a real empty grid. */
const EMPTY_SOURCE: CalendarSource = {
  tasks: [],
  journalDates: [],
  habitCheckIns: [],
  money: [],
  water: [],
  waterGoalMl: null,
};

/** How many things a day recorded — the cell's accessible label. */
function recordedCount(cell: Extract<CalendarCell, { date: string }>): number {
  const summary = cell.summary;
  return (
    summary.taskCount +
    (summary.hasJournal ? 1 : 0) +
    summary.habitCount +
    (summary.incomeCents > 0 || summary.expenseCents > 0 ? 1 : 0) +
    (summary.waterGoalMet ? 1 : 0)
  );
}

export default function CalendarPage() {
  const t = useT();
  const locale = useLocale();
  const [month, setMonth] = useState(() => yearMonthOf(todayLocal()));
  const [today, setToday] = useState(() => todayLocal());
  const [activeDate, setActiveDate] = useState(() => todayLocal());
  const [source, setSource] = useState<CalendarSource>(EMPTY_SOURCE);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  /**
   * Monotonic load token: a slow read for the old month must never install its
   * rows over the month now on screen (the Journal page's D5 rule).
   */
  const loadSeq = useRef(0);

  const load = useCallback(async (yearMonth: string) => {
    const seq = ++loadSeq.current;
    const { from, to } = monthRange(yearMonth);
    // `to` is exclusive; the last day is what the water window ends on.
    const lastDay = addDays(to, -1);
    const dayCount = Number(lastDay.slice(8, 10));
    try {
      const [tasks, journalDates, habitCheckIns, money, water, settings] =
        await Promise.all([
          tasksRepo.listTasks(),
          journalRepo.datesInMonth(yearMonth),
          habitsRepo.checkInsInRange(from, to),
          budgetRepo.dailyMoneyTotals(from, to),
          waterRepo.dailyTotals(dayCount, lastDay),
          waterRepo.settings(),
        ]);
      if (seq !== loadSeq.current) return;
      setSource({
        tasks,
        journalDates,
        habitCheckIns,
        money,
        water,
        waterGoalMl: dailyGoalMl(settings),
      });
      setError(null);
    } catch (e) {
      if (seq === loadSeq.current) setError(errText(e));
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(month);
  }, [month, load]);

  // The shell keeps this page mounted across midnight: the ring and the
  // "today" shortcut must follow the real day, not the day it loaded on.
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
  const dayTasks = calendarDayTasks(activeDate, source);
  const dayHabits = calendarDayHabits(activeDate, source);
  const day = calendarDaySummary(activeDate, source);
  const hasMoney = day.incomeCents > 0 || day.expenseCents > 0;
  const dayIsEmpty =
    day.taskCount === 0 &&
    !day.hasJournal &&
    day.habitCount === 0 &&
    !hasMoney &&
    day.waterTotalMl === 0 &&
    day.holidays.length === 0;

  // The legend explains only marks that are on screen.
  const monthMarks = useMemo(() => {
    const marks = {
      tasks: false,
      journal: false,
      habits: false,
      money: false,
      water: false,
      holidays: false,
    };
    for (const cell of weeks.flat()) {
      if (cell === null) continue;
      if (cell.summary.taskCount > 0) marks.tasks = true;
      if (cell.summary.hasJournal) marks.journal = true;
      if (cell.summary.habitCount > 0) marks.habits = true;
      if (cell.summary.incomeCents > 0 || cell.summary.expenseCents > 0) {
        marks.money = true;
      }
      if (cell.summary.waterGoalMet) marks.water = true;
      if (cell.summary.holidays.length > 0) marks.holidays = true;
    }
    return marks;
  }, [weeks]);

  if (loading) {
    return (
      <div className="budget-page">
        <header className="page-header">
          <div className="page-header-main">
            <div className="page-title-row">
              <span className="page-icon-badge">
                <IconCalendar className="icon" />
              </span>
              <div>
                <h2 className="editor-title">{t("calendar.title")}</h2>
                <p className="page-subtitle">{label}</p>
              </div>
            </div>
          </div>
        </header>
        <div className="dashboard-grid">
          {[0, 1].map((i) => (
            <Skeleton key={i} variant="card" />
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="budget-page">
      <header className="page-header">
        <div className="page-header-main">
          <div className="page-title-row">
            <span className="page-icon-badge">
              <IconCalendar className="icon" />
            </span>
            <div>
              <h2 className="editor-title">{t("calendar.title")}</h2>
              <p className="page-subtitle">{t("calendar.subtitle")}</p>
            </div>
          </div>
        </div>
      </header>

      {error ? (
        <p className="alert alert-error" role="alert">
          {error}
        </p>
      ) : null}

      <div className="feature-split">
        <aside className="feature-side" aria-label={t("calendar.gridAria")}>
          <div className="dash-card-head">
            <div className="dash-card-title">
              <IconCalendar className="icon" />
              <span className="side-heading">{label}</span>
            </div>
            <HelpTip text={t("calendar.hint")} />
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
          <table className="month-grid">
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
                // Every week of a real month holds a dated cell (leading blanks
                // are at most six, a month is at least 28 days); the index is
                // only there so the type has a key to offer.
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
                      const count = recordedCount(cell);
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
                                    date: cell.date,
                                  })
                                : t("calendar.dayAria", {
                                    date: cell.date,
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
          <p className="day-marks-legend muted">
            {monthMarks.tasks ? (
              <>
                <span className="cal-mark is-tasks" aria-hidden="true" />
                {t("calendar.legendTasks")}
              </>
            ) : null}
            {monthMarks.journal ? (
              <>
                <span className="cal-mark is-journal" aria-hidden="true" />
                {t("calendar.legendJournal")}
              </>
            ) : null}
            {monthMarks.habits ? (
              <>
                <span className="cal-mark is-habits" aria-hidden="true" />
                {t("calendar.legendHabits")}
              </>
            ) : null}
            {monthMarks.money ? (
              <>
                <span className="cal-mark is-money" aria-hidden="true" />
                {t("calendar.legendMoney")}
              </>
            ) : null}
            {monthMarks.water ? (
              <>
                <span className="cal-mark is-water" aria-hidden="true" />
                {t("calendar.legendWater")}
              </>
            ) : null}
            {monthMarks.holidays ? (
              <>
                <span className="day-mark is-holiday" aria-hidden="true" />
                {t("journal.holidayLegend")}
                <span className="day-mark is-full-moon" aria-hidden="true" />
                {t("journal.fullMoonLegend")}
              </>
            ) : null}
          </p>
          <button
            type="button"
            className="btn"
            onClick={() => {
              const dayNow = todayLocal();
              setToday(dayNow);
              setActiveDate(dayNow);
              setMonth(yearMonthOf(dayNow));
            }}
          >
            {t("calendar.today")}
          </button>
        </aside>

        <section className="notes-main" aria-label={t("calendar.title")}>
          <div className="notes-toolbar">
            <div className="dash-card-title">
              <IconCalendar className="icon" />
              <h2 className="entry-date figure">{activeDate}</h2>
              <span className="badge">
                {formatLongDate(locale, activeDate)}
              </span>
            </div>
          </div>

          {dayIsEmpty ? (
            <EmptyState>{t("calendar.dayEmpty")}</EmptyState>
          ) : (
            <div className="cal-day">
              {day.holidays.length > 0 ? (
                <section className="settings-section">
                  <h3 className="settings-heading">
                    {t("calendar.holidaysHeading")}
                  </h3>
                  <ul className="budget-list">
                    {day.holidays.map((entry) => (
                      <li
                        key={`${entry.date}-${entry.kind}`}
                        className="budget-row"
                      >
                        <span className="row-main">
                          <span className="row-title">
                            <b>{t(entry.nameKey)}</b>
                          </span>
                        </span>
                        <span
                          className={
                            entry.kind === "holiday"
                              ? "badge badge-warn"
                              : "badge badge-accent"
                          }
                        >
                          {t(
                            entry.kind === "holiday"
                              ? "journal.holidayLegend"
                              : "journal.fullMoonLegend",
                          )}
                        </span>
                      </li>
                    ))}
                  </ul>
                </section>
              ) : null}

              {dayTasks.length > 0 ? (
                <section className="settings-section">
                  <h3 className="settings-heading">{t("calendar.dayTasks")}</h3>
                  <ul className="budget-list">
                    {dayTasks.map((task) => (
                      <li key={`task-${task.id}`} className="budget-row">
                        <span className="row-main">
                          <span className="row-title">
                            <b>{task.title}</b>
                          </span>
                        </span>
                      </li>
                    ))}
                  </ul>
                </section>
              ) : null}

              <section className="settings-section">
                <h3 className="settings-heading">{t("calendar.dayJournal")}</h3>
                <p className="cal-day-line">
                  <span className="badge badge-accent">
                    {t(
                      day.hasJournal
                        ? "calendar.dayJournalWritten"
                        : "calendar.dayJournalMissing",
                    )}
                  </span>
                </p>
              </section>

              {dayHabits.length > 0 ? (
                <section className="settings-section">
                  <h3 className="settings-heading">
                    {t("calendar.dayHabits")}
                  </h3>
                  <ul className="budget-list">
                    {dayHabits.map((name) => (
                      <li key={name} className="budget-row">
                        <span className="row-main">
                          <span className="row-title">
                            <b>{name}</b>
                          </span>
                        </span>
                      </li>
                    ))}
                  </ul>
                </section>
              ) : null}

              {hasMoney ? (
                <section className="settings-section">
                  <h3 className="settings-heading">{t("calendar.dayMoney")}</h3>
                  <div className="summary-figures">
                    {day.incomeCents > 0 ? (
                      <div>
                        <span className="muted">
                          {t("calendar.dayMoneyIn", {
                            amount: formatMMK(day.incomeCents, locale),
                          })}
                        </span>
                        <span className="figure amount-income">
                          {formatMMK(day.incomeCents, locale)}
                        </span>
                      </div>
                    ) : null}
                    {day.expenseCents > 0 ? (
                      <div>
                        <span className="muted">
                          {t("calendar.dayMoneyOut", {
                            amount: formatMMK(day.expenseCents, locale),
                          })}
                        </span>
                        <span className="figure amount-expense">
                          {formatMMK(day.expenseCents, locale)}
                        </span>
                      </div>
                    ) : null}
                  </div>
                </section>
              ) : null}

              {day.waterTotalMl > 0 ? (
                <section className="settings-section">
                  <h3 className="settings-heading">{t("calendar.dayWater")}</h3>
                  <p className="cal-day-line">
                    <span className="figure">
                      {day.waterGoalMl !== null
                        ? t("calendar.dayWaterGoal", {
                            total: day.waterTotalMl,
                            goal: day.waterGoalMl,
                          })
                        : t("calendar.dayWaterNoGoal", {
                            total: day.waterTotalMl,
                          })}
                    </span>
                    {day.waterGoalMet ? (
                      <span className="badge badge-accent">
                        {t("calendar.dayWaterMet")}
                      </span>
                    ) : null}
                  </p>
                </section>
              ) : null}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
