// P3a Journal page: one entry per day, month grid navigation,
// markdown editor + live preview. Talks only to the journal repo

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import { ConfirmButton } from "../components/ConfirmButton.tsx";
import { useEditorKeyboard } from "../components/EditorKeyboard.tsx";
import {
  IconCalendar,
  IconChevronLeft,
  IconChevronRight,
  IconJournal,
} from "../components/icons.tsx";
import { LoadErrorBanner } from "../components/LoadErrorBanner.tsx";
import {
  MarkdownDocument,
  markdownComponents,
  markdownUrlTransform,
} from "../components/MarkdownLink.tsx";
import { PromptPicker } from "../components/PromptPicker.tsx";
import { Skeleton } from "../components/Skeleton.tsx";
import { useToast } from "../components/Toast.tsx";
import { useLocale, usePlural, useT } from "../components/useTranslation.ts";
import {
  useWikiLinkClick,
  useWikiTitles,
  WikiLinkNotice,
} from "../components/WikiLink.tsx";
import { WikiLinkProvider } from "../components/WikiLinkContext.tsx";
import {
  healthRepo,
  journalRepo,
  notesRepo,
  settingsRepo,
} from "../data/app.ts";
import {
  localISODateTime,
  shiftYearMonth,
  todayLocal,
  yearMonthOf,
} from "../lib/dates.ts";
import {
  clearJournalDraft,
  draftBaseMatches,
  loadJournalDraft,
  saveJournalDraft,
} from "../lib/drafts.ts";
import { draftWriteFailed } from "../lib/draftWrite.ts";
import { errText } from "../lib/errors.ts";
import { formatLongDate } from "../lib/format.ts";
import { type DayHealthSummary, summarizeDayHealth } from "../lib/health.ts";
import type { MessageKey } from "../lib/i18n.ts";
import {
  buildMonthGrid,
  DAY_LABEL_KEYS,
  monthLabel,
  recentEntryDates,
  weekRowKey,
} from "../lib/journal.ts";
import { myanmarDaysOn } from "../lib/myanmarCalendar.ts";
import { wikiLinksToMarkdown } from "../lib/noteLinks.ts";
import { BUILT_IN_TEMPLATES, seedContent } from "../lib/templates.ts";
import { useDayRollover } from "../lib/useDayRollover.ts";
import { useSettledMessage } from "../lib/useSettledMessage.ts";

export default function JournalPage({
  focusDate = null,
  focusToken = 0,
  onOpenNote: shellOpenNote,
}: {
  focusDate?: string | null;
  focusToken?: number;
  /** A wiki-link click in the preview: open that note (shell navigation). */
  onOpenNote?: (id: number) => void;
}) {
  const t = useT();
  const toast = useToast();
  const plural = usePlural();
  const locale = useLocale();
  const [month, setMonth] = useState(() => yearMonthOf(todayLocal()));
  const [entryDates, setEntryDates] = useState<string[]>([]);
  const [activeDate, setActiveDate] = useState(() => todayLocal());
  /**
   * The day the grid's "is-today" ring marks (D9 — the C2 family): state with
   * a rollover tick, because the app leaves this page mounted across midnight
   * and nothing else re-renders it — the ring used to sit on yesterday's cell
   * until the first interaction. The Today button re-reads `todayLocal()` at
   * click time, and no write depends on this value.
   */
  const [today, setToday] = useState(() => todayLocal());
  const [content, setContent] = useState("");
  /** The entry's stored content — `dirty` is `content !== savedContent`. */
  const [savedContent, setSavedContent] = useState("");
  /**
   * The saved journal prompts (`null` = never saved). Resolved against the
   * built-ins at render, so a language switch relabels them without a reload.
   */
  const [savedPrompts, setSavedPrompts] = useState<string[] | null>(null);
  /** The entry row's `updated_at` (null = no row yet): the draft base. */
  const [entryBase, setEntryBase] = useState<string | null>(null);
  /**
   * The day's health check-in, shown beside the writing (Batch 5). Read only:
   * the day view reports what was recorded, it never edits it — the check-in
   * itself lives on Today and on the Health page.
   */
  const [dayHealth, setDayHealth] = useState<DayHealthSummary | null>(null);
  const [loading, setLoading] = useState(true);
  /** Ctrl/Cmd+P: the preview beside the writing, shown unless hidden.
   *  Session-only, like the split it hides — the journal has no stored
   *  view preference, and a fresh visit starts with the preview up. */
  const [showPreview, setShowPreview] = useState(true);
  /** The page root: scopes the editor chords to this page's keystrokes. */
  const pageRootRef = useRef<HTMLDivElement>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [searchMissing, setSearchMissing] = useState(false);
  /** Mirror of the textarea for decisions made after an awaited save —
   *  closures cannot see keystrokes typed while a save is in flight. */
  const contentRef = useRef("");
  /** Monotonic load token: a slow load for day A must never clobber day B. */
  const loadSeqRef = useRef(0);
  /**
   * The day the editor's text was actually loaded for (D2). `activeDate`
   * flips on the click; `content` two awaits later. A Save in that window
   * would upsert the PREVIOUS day's text into the day just clicked —
   * overwriting its entry if it had one, creating a phantom entry if not.
   */
  const loadedForRef = useRef<string | null>(null);
  /**
   * `handleSave` in-flight guard (D8): the ref is authoritative, `saving` is
   * what the button reads. A double click writes the same `(date, content)`
   * twice today — idempotent — but the convention is the invariant, and the
   * next non-idempotent addition to this handler must inherit a guard.
   */
  const savingRef = useRef(false);

  /**
   * The month the grid on screen shows (D5). Save/Delete used to refresh
   * `yearMonthOf(date)` — the month of the date they were CLICKED on — so
   * navigating while a save was in flight installed the edited date's month
   * under whatever heading was showing. Handlers read this ref AFTER their
   * awaits, so it can never be a stale render's capture.
   */
  const monthRef = useRef(month);
  /** Monotonic token for the grid read: only the newest one may install (D5). */
  const gridSeqRef = useRef(0);

  const refreshGrid = useCallback(async () => {
    const seq = ++gridSeqRef.current;
    try {
      const dates = await journalRepo.datesInMonth(monthRef.current);
      if (seq !== gridSeqRef.current) return; // superseded — newest wins
      setEntryDates(dates);
    } catch (e) {
      if (seq === gridSeqRef.current) setError(errText(e));
    }
  }, []);

  // One read at mount; a failure leaves the built-ins in place, because a
  // prompt row is an aid, never a reason to refuse the editor.
  useEffect(() => {
    let cancelled = false;
    void settingsRepo
      .getPrompts("journal")
      .then((list) => {
        if (!cancelled) setSavedPrompts(list);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  // Effects run in declaration order, so this mirror lands before the grid
  // effect below reads it on the same month change.
  useEffect(() => {
    monthRef.current = month;
  }, [month]);

  const loadEntry = useCallback(
    async (date: string) => {
      const seq = ++loadSeqRef.current;
      setLoading(true);
      setError(null);
      setLoadFailed(false);
      try {
        const row = await journalRepo.getEntry(date);
        // The day's health, best-effort: a failed read must not stop the entry
        // from loading — the page's job is the writing. One read of each
        // table, then the same pure summary the Health page would draw.
        const [moodRow, medications, doses, entries] = await Promise.all([
          healthRepo.checkinForDay(date).catch(() => undefined),
          healthRepo.listMedications().catch(() => []),
          healthRepo.dosesForDay(date).catch(() => []),
          healthRepo.healthEntriesForDay(date).catch(() => []),
        ]);
        if (focusDate === date) setSearchMissing(row === null);
        const base = row?.updated_at ?? null;
        const rowContent = row?.content ?? "";
        // Restore an unsaved draft written before the last lock/navigation,
        // but only onto the exact entry state it was written for.
        // Best-effort: a failed draft read leaves the stored entry in place.
        let draftContent: string | null = null;
        let staleDraft = false;
        try {
          const draft = await loadJournalDraft(settingsRepo, date);
          if (draft !== null) {
            if (draftBaseMatches(draft.baseUpdatedAt, base)) {
              draftContent = draft.content;
            } else {
              staleDraft = true;
            }
          }
        } catch {
          // Best-effort: the stored entry still loads without the draft.
        }
        if (seq !== loadSeqRef.current) return; // superseded by a newer load
        if (staleDraft) {
          void clearJournalDraft(settingsRepo, date).catch(() => undefined);
        }
        setDayHealth(
          summarizeDayHealth({
            checkin: moodRow ?? null,
            medications,
            doses,
            entries,
            date,
            now: localISODateTime(new Date()),
          }),
        );
        setEntryBase(base);
        setSavedContent(rowContent);
        loadedForRef.current = date;
        contentRef.current = draftContent ?? rowContent;
        setContent(draftContent ?? rowContent);
      } catch {
        if (seq === loadSeqRef.current) setLoadFailed(true);
      } finally {
        if (seq === loadSeqRef.current) setLoading(false);
      }
    },
    [focusDate],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: `month` is the deliberate trigger — refreshGrid reads monthRef at execution time
  useEffect(() => {
    void refreshGrid();
  }, [month, refreshGrid]);

  // D9: nothing re-renders a parked page when the date rolls over — this tick
  // moves the "today" ring without hijacking the day the user is editing.
  useDayRollover((day) => setToday(day));

  // biome-ignore lint/correctness/useExhaustiveDependencies: focusToken retriggers a jump to the same journal date
  useEffect(() => {
    if (focusDate === null) {
      setSearchMissing(false);
      return;
    }
    setActiveDate(focusDate);
    setMonth(yearMonthOf(focusDate));
  }, [focusDate, focusToken]);

  useEffect(() => {
    void loadEntry(activeDate);
  }, [activeDate, loadEntry]);

  // Wiki links (`[[Note name]]`) in the day's text: the same resolver the
  // Notes page uses. Opening a note is the shell's job (a page switch); a
  // missing name is created here and then handed up.
  const { titles: wikiTitles, refresh: refreshWikiTitles } = useWikiTitles();
  const creatingWikiRef = useRef(false);
  const openWikiNote = useCallback(
    (id: number) => {
      shellOpenNote?.(id);
    },
    [shellOpenNote],
  );
  const createWikiNote = useCallback(
    async (name: string) => {
      if (creatingWikiRef.current) return;
      creatingWikiRef.current = true;
      try {
        const id = await notesRepo.createNoteFromWikiLink(name);
        await refreshWikiTitles();
        shellOpenNote?.(id);
      } catch (e) {
        setError(errText(e));
      } finally {
        creatingWikiRef.current = false;
      }
    },
    [refreshWikiTitles, shellOpenNote],
  );
  const wiki = useWikiLinkClick(wikiTitles, {
    onOpenNote: openWikiNote,
    onCreateNote: createWikiNote,
  });
  const wikiValue = useMemo(
    () => ({
      onWikiClick: wiki.onWikiClick,
      actions: { onOpenNote: openWikiNote, onCreateNote: createWikiNote },
    }),
    [wiki.onWikiClick, openWikiNote, createWikiNote],
  );

  const dirty = !loading && content !== savedContent;
  // The only thing a screen reader hears while typing: the unsaved state,
  // once the writing pauses (M11). The preview below is a plain region — a
  // live one re-announced the whole entry per keystroke.
  const announcement = useSettledMessage(dirty ? t("journal.unsaved") : "");

  /**
   * Single keystroke path: update state and mirror a draft against the entry
   * state the editor was loaded from. Best-effort — typing never
   * waits on it; the explicit Save still reports its own errors.
   */
  function editContent(value: string): void {
    contentRef.current = value;
    setContent(value);
    const op =
      value === savedContent
        ? clearJournalDraft(settingsRepo, activeDate)
        : saveJournalDraft(settingsRepo, activeDate, {
            baseUpdatedAt: entryBase,
            savedAt: Date.now(),
            content: value,
          });
    // Best-effort, but not silent (review #34): one notice per session if the
    // draft stops landing, so the writer never trusts a draft that is not there.
    void op.catch(() =>
      draftWriteFailed(() => toast.error(t("notes.draftFailed"))),
    );
  }

  /** Explicit escape hatch for a restored draft: reload the stored entry. */
  function handleDiscardDraft(): void {
    // Refused while a save is in flight (review P2-6) — the same
    // interleaving NotesPage has: `handleSave` snapshots `content`, and on
    // resume writes a draft if the CURRENT content differs from that snapshot.
    // A discard in between puts the pre-save entry text back in `contentRef`,
    // so the comparison reads as "the editor moved on" and the save
    // re-persists the discarded draft — showing the user text they had just
    // thrown away, labelled unsaved, restored again on the next visit.
    if (saving) return;
    contentRef.current = savedContent;
    setContent(savedContent);
    void clearJournalDraft(settingsRepo, activeDate).catch(() => undefined);
  }

  async function handleSave(): Promise<void> {
    if (savingRef.current) return;
    // Refuse while the day the editor was loaded for is not the day on
    // screen (D2): `activeDate` has already flipped but `content` still holds
    // the previous day's text — the window spans the whole load (two awaits)
    // plus the effect gap before it starts.
    if (loadedForRef.current !== activeDate) return;
    const date = activeDate;
    const snapshot = content; // what this save persists
    // The load generation this text belongs to: a day switch that starts
    // while the write is in flight now owns the editor.
    const seq = loadSeqRef.current;
    savingRef.current = true;
    setSaving(true);
    setError(null);
    try {
      await journalRepo.upsertEntry(date, snapshot);
      // upsertEntry stamped updated_at = todayLocal(); rebase every later
      // draft onto the new entry state.
      const base = todayLocal();
      if (seq === loadSeqRef.current) {
        setEntryBase(base);
        setSavedContent(snapshot);
        // Keystrokes typed while the save was in flight keep their draft.
        const movedOn = contentRef.current !== snapshot;
        const op = movedOn
          ? saveJournalDraft(settingsRepo, date, {
              baseUpdatedAt: base,
              savedAt: Date.now(),
              content: contentRef.current,
            })
          : clearJournalDraft(settingsRepo, date);
        await op.catch(() => undefined);
      }
      // The month ON SCREEN, read now — not the saved date's month (D5).
      await refreshGrid();
    } catch (e) {
      setError(errText(e));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  // The editor chords (Session 3), shared with Notes: Ctrl/Cmd+S saves
  // through the Save button's own path (its in-flight and wrong-day
  // guards included), Ctrl/Cmd+P shows or hides the preview,
  // Ctrl/Cmd+Shift+L / B / I edit the text in place. They fire while
  // typing; the guards live in the shared hook.
  useEditorKeyboard({
    rootRef: pageRootRef,
    enabled: !loading,
    onSave: () => void handleSave(),
    onTogglePreview: () => setShowPreview((shown) => !shown),
    onEditContent: editContent,
  });

  async function handleDelete(): Promise<void> {
    const date = activeDate;
    setError(null);
    try {
      await journalRepo.deleteEntry(date);
      // A deleted day's draft is meaningless — never let it reappear.
      await clearJournalDraft(settingsRepo, date).catch(() => undefined);
      contentRef.current = "";
      setEntryBase(null);
      setSavedContent("");
      setContent("");
      // The month ON SCREEN, read now — not the deleted date's month (D5).
      await refreshGrid();
    } catch (e) {
      setError(errText(e));
    }
  }

  const weeks = useMemo(
    () => buildMonthGrid(month, entryDates),
    [month, entryDates],
  );
  const label = monthLabel(month, t);
  const entrySet = useMemo(() => new Set(entryDates), [entryDates]);
  // The sidebar's recent-entries list: it fills the space below the
  // calendar that used to sit empty, and a tap jumps straight to that day.
  const recentEntries = useMemo(
    () => recentEntryDates(entryDates),
    [entryDates],
  );
  // The legend only appears in a month that has a mark: explaining two dots
  // that are nowhere on screen would be noise.
  const monthHasMarks = weeks.some((week) =>
    week.some((cell) => cell !== null && myanmarDaysOn(cell.date).length > 0),
  );
  const readableActiveDate = formatLongDate(locale, activeDate);

  return (
    <div className="feature-split" ref={pageRootRef}>
      <aside className="feature-side" aria-label={t("journal.monthGrid")}>
        <div className="dash-card-head">
          <div className="dash-card-title">
            <IconCalendar className="icon" />
            <span className="side-heading">{t("journal.calendar")}</span>
          </div>
          <span className="badge badge-accent">
            {plural("journal.entries", entryDates.length)}
          </span>
        </div>
        <div className="month-nav">
          <button
            type="button"
            className="btn btn-icon"
            aria-label={t("month.previous")}
            title={t("month.previous")}
            onClick={() => setMonth((m) => shiftYearMonth(m, -1))}
          >
            <IconChevronLeft className="icon" />
          </button>
          <h2 className="side-heading month-label">{label}</h2>
          <button
            type="button"
            className="btn btn-icon"
            aria-label={t("month.next")}
            title={t("month.next")}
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
            {weeks.map((week) => {
              const rowKey = weekRowKey(week);
              let blanks = 0;
              return (
                <tr className="week-row" key={rowKey}>
                  {week.map((cell) => {
                    if (cell === null) {
                      blanks += 1;
                      const blankPos = blanks;
                      return (
                        <td
                          key={`${String(rowKey)}-blank-${blankPos}`}
                          className="day-cell is-blank"
                        />
                      );
                    }
                    // Myanmar public holidays and full-moon days: the marks
                    // come from the built-in list, never from a network call.
                    const observances = myanmarDaysOn(cell.date);
                    const observed = observances
                      .map((day) => t(day.nameKey))
                      .join(" · ");
                    return (
                      <td key={cell.date} className="day-td">
                        <button
                          type="button"
                          title={observed === "" ? undefined : observed}
                          aria-label={
                            observed === ""
                              ? cell.date
                              : `${cell.date} — ${observed}`
                          }
                          aria-pressed={cell.date === activeDate}
                          className={[
                            "day-cell",
                            cell.date === activeDate ? "is-active" : "",
                            cell.date === today ? "is-today" : "",
                            entrySet.has(cell.date) ? "has-entry" : "",
                          ]
                            .filter((c) => c.length > 0)
                            .join(" ")}
                          onClick={() => {
                            setActiveDate(cell.date);
                            setMonth(yearMonthOf(cell.date));
                          }}
                        >
                          {Number(cell.date.slice(8, 10))}
                          {observances.some((day) => day.kind === "holiday") ? (
                            <span
                              className="day-mark is-holiday"
                              aria-hidden="true"
                            />
                          ) : null}
                          {observances.some(
                            (day) => day.kind === "fullMoon",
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
        {monthHasMarks ? (
          <p className="day-marks-legend muted">
            <span className="day-mark is-holiday" aria-hidden="true" />
            {t("journal.holidayLegend")}
            <span className="day-mark is-full-moon" aria-hidden="true" />
            {t("journal.fullMoonLegend")}
          </p>
        ) : null}
        <button
          type="button"
          className="btn"
          onClick={() => {
            const day = todayLocal();
            setActiveDate(day);
            setMonth(yearMonthOf(day));
          }}
        >
          {t("journal.today")}
        </button>
        <div className="journal-recent">
          <h3 className="side-heading">{t("journal.recentEntries")}</h3>
          {recentEntries.length === 0 ? (
            <p className="muted">{t("journal.noEntries")}</p>
          ) : (
            <ul className="side-list">
              {recentEntries.map((date) => (
                <li key={date} className="side-item">
                  <button
                    type="button"
                    className={[
                      "side-btn",
                      date === activeDate ? "is-active" : "",
                    ]
                      .filter((c) => c.length > 0)
                      .join(" ")}
                    aria-pressed={date === activeDate}
                    onClick={() => {
                      setActiveDate(date);
                      setMonth(yearMonthOf(date));
                    }}
                  >
                    <span>{formatLongDate(locale, date)}</span>
                    {date === today ? (
                      <span className="badge">{t("journal.today")}</span>
                    ) : null}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </aside>

      <section className="notes-main" aria-label={t("journal.entryAria")}>
        {searchMissing && focusDate === activeDate ? (
          <p className="alert alert-error" role="status">
            {t("journal.missing")}
          </p>
        ) : null}

        {/* The day's health beside the writing, as one line of plain facts:
            the check-in (when the person asked for it to show), the doses
            answered, and how many notes the day holds. */}
        {dayHealth !== null &&
        (dayHealth.checkin === null ||
          dayHealth.checkin.show_in_journal === 1) &&
        (dayHealth.checkin !== null ||
          dayHealth.dosesTotal > 0 ||
          dayHealth.entries.length > 0) ? (
          <p className="journal-health-line muted">
            <span className="journal-health-label">
              {t("journal.dayHealthHeading")}
            </span>
            {dayHealth.checkin !== null ? (
              <span>
                {t("journal.dayMood", {
                  mood: t(
                    `health.mood.${dayHealth.checkin.mood}` as MessageKey,
                  ),
                  energy: dayHealth.checkin.energy,
                  sleep: dayHealth.checkin.sleep_hours,
                })}
              </span>
            ) : null}
            {dayHealth.dosesTotal > 0 ? (
              <span>
                {t("journal.dayDoses", {
                  taken: String(dayHealth.dosesTaken),
                  total: String(dayHealth.dosesTotal),
                })}
              </span>
            ) : null}
            {dayHealth.entries.length > 0 ? (
              <span>
                {t("journal.dayHealthLog", {
                  count: String(dayHealth.entries.length),
                })}
              </span>
            ) : null}
          </p>
        ) : null}
        <div className="notes-toolbar">
          <div className="dash-card-title">
            <IconJournal className="icon" />
            <h2 className="entry-date">{readableActiveDate}</h2>
            <span className="badge figure" title={activeDate}>
              {activeDate}
            </span>
            {entrySet.has(activeDate) ? (
              <span className="badge badge-accent">{t("journal.saved")}</span>
            ) : null}
          </div>
          <span className="toolbar-spacer" />
          {dirty && (
            <span className="badge badge-warn">{t("journal.unsaved")}</span>
          )}
          <span className="visually-hidden" role="status">
            {announcement}
          </span>
          {dirty && (
            <button
              type="button"
              className="btn"
              title={t("journal.discardTitle")}
              disabled={saving}
              onClick={handleDiscardDraft}
            >
              {t("journal.discard")}
            </button>
          )}
          <button
            type="button"
            className="btn btn-primary"
            disabled={saving || loading}
            onClick={() => void handleSave()}
          >
            {saving ? t("journal.saving") : t("journal.save")}
          </button>
          <ConfirmButton
            className="btn btn-danger"
            what={t("journal.deleteWhat")}
            onConfirm={() => handleDelete()}
          >
            {t("common.moveToTrash")}
          </ConfirmButton>
        </div>

        <LoadErrorBanner
          failed={loadFailed}
          onRetry={() => {
            void loadEntry(activeDate);
            void refreshGrid();
          }}
        />
        {error !== null ? (
          <p className="alert alert-error" role="alert">
            {error}
          </p>
        ) : null}

        {loading ? (
          <div className="editor-split journal-split">
            <div className="editor-pane-box">
              <span className="editor-pane-label">
                {t("journal.reflection")}
              </span>
              <Skeleton variant="card" />
            </div>
            <div className="editor-pane-box">
              <span className="editor-pane-label">{t("journal.history")}</span>
              <Skeleton count={4} />
            </div>
          </div>
        ) : (
          <div
            className={`editor-split journal-split${showPreview ? "" : " mode-edit"}`}
          >
            <div className="editor-pane-box">
              <span className="editor-pane-label">
                {t("journal.reflection")}
              </span>
              <PromptPicker
                kind="journal"
                prompts={
                  savedPrompts ??
                  BUILT_IN_TEMPLATES.journal.map((key) => t(key))
                }
                onPick={(text) =>
                  editContent(seedContent(contentRef.current, text))
                }
              />
              <textarea
                className="textarea editor-input"
                data-editor-text
                value={content}
                onChange={(e) => editContent(e.target.value)}
                placeholder={t("journal.placeholder")}
                aria-label={t("journal.contentAria")}
              />
            </div>
            <div className="editor-pane-box">
              <span className="editor-pane-label">{t("journal.preview")}</span>
              <div className="editor-preview markdown">
                {content.trim().length === 0 ? (
                  <p className="empty-state">{t("journal.previewEmpty")}</p>
                ) : (
                  // One scope per entry: the preview stays mounted while the
                  // date changes, and each day's `#introduction` must be its
                  // own anchor (audit A4).
                  <MarkdownDocument documentKey={`journal:${activeDate}`}>
                    <WikiLinkProvider value={wikiValue}>
                      <ReactMarkdown
                        components={markdownComponents}
                        urlTransform={markdownUrlTransform}
                      >
                        {wikiLinksToMarkdown(content)}
                      </ReactMarkdown>
                    </WikiLinkProvider>
                  </MarkdownDocument>
                )}
              </div>
            </div>
          </div>
        )}
        <WikiLinkNotice
          notice={wiki.notice}
          pendingName={wiki.pendingName}
          onCreate={() => void wiki.createPending()}
          onDismiss={wiki.dismissNotice}
        />
      </section>
    </div>
  );
}
