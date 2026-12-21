// P3a Notes page: markdown editor + live preview, collections, tags,
// pin/archive, FTS search, 140-char excerpts. Talks only to the notes repo
// from the composition root — never to the driver or IPC directly.

import type { CSSProperties } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import { BacklinksSection } from "../components/BacklinksSection.tsx";
import { ConfirmButton } from "../components/ConfirmButton.tsx";
import { DocumentPagesCard } from "../components/DocumentPagesCard.tsx";
import { useEditorKeyboard } from "../components/EditorKeyboard.tsx";
import { EmptyState } from "../components/EmptyState.tsx";
import {
  IconChevronLeft,
  IconChevronRight,
  IconExpand,
  IconEye,
  IconFolder,
  IconMarkdown,
  IconNotes,
  IconPin,
  IconPlus,
  IconSearch,
} from "../components/icons.tsx";
import { LinksSection } from "../components/LinksSection.tsx";
import {
  ListDeleteConfirm,
  useListKeyboard,
} from "../components/ListKeyboard.tsx";
import { LoadErrorBanner } from "../components/LoadErrorBanner.tsx";
import { LoadMore } from "../components/LoadMore.tsx";
import {
  MarkdownDocument,
  markdownComponents,
  markdownUrlTransform,
} from "../components/MarkdownLink.tsx";
import { NoteHistoryDialog } from "../components/NoteHistoryDialog.tsx";
import { NoteReaderDialog } from "../components/NoteReaderDialog.tsx";
import { PromptPicker } from "../components/PromptPicker.tsx";
import { Skeleton } from "../components/Skeleton.tsx";
import { useToast } from "../components/Toast.tsx";
import { useLocale, usePlural, useT } from "../components/useTranslation.ts";
import { VoiceNoteCard } from "../components/VoiceNoteCard.tsx";
import {
  useWikiLinkClick,
  useWikiTitles,
  WikiLinkNotice,
} from "../components/WikiLink.tsx";
import { WikiLinkProvider } from "../components/WikiLinkContext.tsx";
import { journalRepo, notesRepo, settingsRepo } from "../data/app.ts";
import { todayLocal } from "../lib/dates.ts";
import {
  appendJournalBlock,
  clearNoteDraft,
  draftBaseMatches,
  loadJournalDraft,
  loadNoteDraft,
  type NoteEditorFields,
  noteEditorDiffersFromRow,
  noteRowToEditor,
  saveJournalDraft,
  saveNoteDraft,
  storedNoteForm,
} from "../lib/drafts.ts";
import { draftWriteFailed } from "../lib/draftWrite.ts";
import { errText } from "../lib/errors.ts";
import { formatDate } from "../lib/format.ts";
import { createLoadGuard } from "../lib/loads.ts";
import { wikiLinksToMarkdown } from "../lib/noteLinks.ts";
import {
  countWords,
  getAdjacentNoteIndices,
  resolveReaderView,
} from "../lib/noteReader.ts";
import { noteExcerpt, parseTags } from "../lib/notes.ts";
import {
  DEFAULT_VIEW_MODE,
  type NotesViewMode,
  previewToggleMode,
  toggleViewMode,
} from "../lib/notesView.ts";
import { LIST_PAGE_SIZE, moreRows } from "../lib/paging.ts";
import { SEARCH_DEBOUNCE_MS } from "../lib/searchContract.ts";
import { BUILT_IN_TEMPLATES, seedContent } from "../lib/templates.ts";
import type { CollectionRow, LinkableEntity, NoteRow } from "../lib/types.ts";
import { useSettledMessage } from "../lib/useSettledMessage.ts";

interface EditorProps {
  title: string;
  content: string;
  tags: string;
  collection: number | "none";
  saving: boolean;
  pinned: boolean;
  archived: boolean;
  /** Editor differs from the stored note (a draft exists or edits are live). */
  dirty: boolean;
  collections: CollectionRow[];
  onTitle: (v: string) => void;
  onContent: (v: string) => void;
  onTags: (v: string) => void;
  onCollection: (v: number | "none") => void;
  onSave: () => void;
  onPin: () => void;
  onArchive: () => void;
  onToJournal: () => void;
  /** The journal append is in flight (review P3-29) — disables its button. */
  sendingToJournal: boolean;
  onDelete: () => void;
  /** Discard the unsaved draft and reload the stored note. */
  onDiscard: () => void;
  /** Open the note's earlier versions (schema v26). */
  onHistory: () => void;
  /** Editor/preview split, owned by the page so it survives note switches. */
  splitRatio: number;
  onSplitRatio: (ratio: number) => void;
  /** Edit | Split | Read — page-owned too, persisted in settings. */
  viewMode: NotesViewMode;
  onViewMode: (mode: NotesViewMode) => void;
  /** Open dedicated pop-up modal reader. */
  onOpenReader: () => void;
  /** Wiki-link click (`[[Note name]]`): resolve and open/create that note. */
  wikiValue: import("../components/WikiLinkContext.tsx").WikiLinkContextValue;
  /**
   * Which document the preview is rendering (the note's id). Each note gets its
   * own heading-id scope, so its `#introduction` anchors resolve even after a
   * session has shown another note with the same heading (audit A4).
   */
  documentKey: string;
  /** The note prompts, in the reader's language (built-ins when unsaved). */
  prompts: string[];
  /** Seed the editor with a picked prompt — the page owns the text. */
  onPickPrompt: (text: string) => void;
}

function NoteEditor(p: EditorProps) {
  const t = useT();
  const locale = useLocale();
  const plural = usePlural();
  const splitRef = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState(false);
  const clamp = (r: number) => Math.min(0.75, Math.max(0.25, r));

  /** Pointer-driven pane split; keeps both panes at least 25% wide. */
  const resizeTo = (clientX: number) => {
    const box = splitRef.current?.getBoundingClientRect();
    if (!box || box.width === 0) return;
    p.onSplitRatio(clamp((clientX - box.left) / box.width));
  };

  const words = useMemo(
    () => countWords(p.content, locale),
    [p.content, locale],
  );
  // The only thing a screen reader hears while typing: the count and the
  // unsaved state, once the writing pauses (M11). The preview below is a
  // plain region — a live one re-announced the whole document per keystroke.
  const announcement = useSettledMessage(
    p.dirty ? `${t("notes.unsaved")} ${plural("notes.wordCount", words)}` : "",
  );

  return (
    <>
      <input
        className="input editor-title"
        value={p.title}
        onChange={(e) => p.onTitle(e.target.value)}
        placeholder={t("notes.untitled")}
        aria-label={t("notes.titleAria")}
      />
      <div className="editor-row">
        <input
          className="input"
          value={p.tags}
          onChange={(e) => p.onTags(e.target.value)}
          placeholder={t("notes.tagsPlaceholder")}
          aria-label={t("notes.tagsAria")}
        />
        <select
          className="select"
          value={p.collection}
          onChange={(e) =>
            p.onCollection(
              e.target.value === "none" ? "none" : Number(e.target.value),
            )
          }
          aria-label={t("notes.collectionAria")}
        >
          <option value="none">{t("notes.noCollection")}</option>
          {p.collections.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
      </div>
      <div className="editor-viewbar">
        <button
          type="button"
          className="btn"
          title={t("notes.openReader")}
          aria-label={t("notes.openReaderAria")}
          onClick={p.onOpenReader}
        >
          <IconExpand className="icon" /> {t("notes.openReader")}
        </button>
        {/* A fieldset IS the ARIA `group` role (the spec's ask) and is what
            biome's useSemanticElements demands — same shape as the Settings
            theme switch. */}
        <fieldset className="editor-viewmodes">
          <legend className="visually-hidden">{t("notes.viewAria")}</legend>
          <button
            type="button"
            className={p.viewMode === "edit" ? "btn is-on" : "btn"}
            aria-pressed={p.viewMode === "edit"}
            onClick={() => p.onViewMode("edit")}
          >
            <IconMarkdown className="icon" /> {t("notes.viewEdit")}
          </button>
          <button
            type="button"
            className={p.viewMode === "split" ? "btn is-on" : "btn"}
            aria-pressed={p.viewMode === "split"}
            onClick={() => p.onViewMode("split")}
          >
            {t("notes.viewSplit")}
          </button>
          <button
            type="button"
            className={p.viewMode === "read" ? "btn is-on" : "btn"}
            aria-pressed={p.viewMode === "read"}
            onClick={() => p.onViewMode("read")}
          >
            <IconEye className="icon" /> {t("notes.viewRead")}
          </button>
        </fieldset>
      </div>
      {/* Draft safety: both panes stay MOUNTED in every mode — the mode is a
          CSS class below, never a conditional render, so the draft, undo
          history, cursor and scroll position survive a switch. */}
      <div
        className={`editor-split mode-${p.viewMode}`}
        ref={splitRef}
        style={
          { "--editor-split-ratio": `${p.splitRatio * 100}%` } as CSSProperties
        }
      >
        <div className="editor-pane-box">
          <PromptPicker
            kind="note"
            prompts={p.prompts}
            onPick={p.onPickPrompt}
          />
          <textarea
            className="textarea editor-input"
            data-editor-text
            value={p.content}
            onChange={(e) => p.onContent(e.target.value)}
            placeholder={t("notes.contentPlaceholder")}
            aria-label={t("notes.contentAria")}
          />
        </div>
        <hr
          className={`editor-resize-handle${dragging ? " is-dragging" : ""}`}
          aria-label={t("notes.resizeAria")}
          tabIndex={0}
          onPointerDown={(e) => {
            e.preventDefault();
            e.currentTarget.setPointerCapture(e.pointerId);
            setDragging(true);
            resizeTo(e.clientX);
          }}
          onPointerMove={(e) => {
            if (dragging) resizeTo(e.clientX);
          }}
          onPointerUp={(e) => {
            e.currentTarget.releasePointerCapture(e.pointerId);
            setDragging(false);
          }}
          onPointerCancel={() => setDragging(false)}
          onKeyDown={(e) => {
            if (e.key === "ArrowLeft") {
              e.preventDefault();
              p.onSplitRatio(clamp(p.splitRatio - 0.05));
            } else if (e.key === "ArrowRight") {
              e.preventDefault();
              p.onSplitRatio(clamp(p.splitRatio + 0.05));
            }
          }}
        />
        <div className="editor-pane-box">
          <span className="editor-pane-label">
            <IconEye className="icon" /> {t("notes.livePreview")}
          </span>
          <div className="editor-preview markdown">
            {p.content.trim().length === 0 ? (
              <p className="empty-state">{t("notes.previewEmpty")}</p>
            ) : (
              <WikiLinkProvider value={p.wikiValue}>
                <MarkdownDocument documentKey={p.documentKey}>
                  <ReactMarkdown
                    components={markdownComponents}
                    urlTransform={markdownUrlTransform}
                  >
                    {wikiLinksToMarkdown(p.content)}
                  </ReactMarkdown>
                </MarkdownDocument>
              </WikiLinkProvider>
            )}
          </div>
        </div>
      </div>
      <div className="editor-actions">
        <button
          type="button"
          className="btn btn-primary"
          disabled={p.saving}
          onClick={p.onSave}
        >
          {p.saving ? t("notes.saving") : t("notes.save")}
        </button>
        {p.dirty && (
          <span className="badge badge-warn">{t("notes.unsaved")}</span>
        )}
        {p.dirty && (
          <button
            type="button"
            className="btn"
            title={t("notes.discardTitle")}
            disabled={p.saving}
            onClick={p.onDiscard}
          >
            {t("notes.discard")}
          </button>
        )}
        <button
          type="button"
          className={p.pinned ? "btn is-on" : "btn"}
          onClick={p.onPin}
        >
          {p.pinned ? t("notes.unpin") : t("notes.pin")}
        </button>
        <button
          type="button"
          className={p.archived ? "btn is-on" : "btn"}
          onClick={p.onArchive}
        >
          {p.archived ? t("notes.unarchive") : t("notes.archive")}
        </button>
        <button
          type="button"
          className="btn"
          title={t("notes.toJournalTitle")}
          disabled={p.sendingToJournal}
          onClick={p.onToJournal}
        >
          {p.sendingToJournal ? t("notes.adding") : t("notes.sendToJournal")}
        </button>
        <button type="button" className="btn" onClick={p.onHistory}>
          {t("notes.history")}
        </button>
        <span className="toolbar-spacer" />
        <span className="editor-word-count">
          {plural("notes.wordCount", words)}
        </span>
        <span className="visually-hidden" role="status">
          {announcement}
        </span>
        <ConfirmButton
          className="btn btn-danger"
          what={t("notes.deleteWhat")}
          onConfirm={p.onDelete}
        >
          {t("common.moveToTrash")}
        </ConfirmButton>
      </div>
    </>
  );
}

interface NotesPageProps {
  /**
   * The note to select on arrival, from a relationship click.
   *
   * Null on an ordinary visit. The note is fetched by id and the filters are
   * widened so it is actually in the list — this page selects by scanning the
   * loaded rows, so a note hidden by a collection filter or a search would
   * otherwise resolve to nothing and look like a broken link.
   */
  focusId: number | null;
  focusToken?: number;
  /**
   * The shell's Ctrl/Cmd+N ask, as a token: non-null means "create a note
   * now", through the same `handleNew` the New note button runs. Consumed
   * the moment it is acted on, so a later visit creates nothing unasked.
   */
  createIntentToken?: number | null;
  onCreateIntentConsumed?: (token: number) => void;
  onOpenEntity: (entity: LinkableEntity) => void;
  /** A backlink that points at a journal day: land on that day. */
  onOpenJournalDay?: (date: string) => void;
}

export default function NotesPage(p: NotesPageProps) {
  const t = useT();
  const toast = useToast();
  const locale = useLocale();
  const [collections, setCollections] = useState<CollectionRow[]>([]);
  const [activeCollection, setActiveCollection] = useState<number | "all">(
    "all",
  );
  const [notes, setNotes] = useState<NoteRow[]>([]);
  // Bounded browse read (audit M8): one page per read, grown by "Show more".
  const [limit, setLimit] = useState(LIST_PAGE_SIZE);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  /** The note the Delete key asked about; the question above the list. */
  const [pendingDeleteId, setPendingDeleteId] = useState<number | null>(null);
  const [search, setSearch] = useState("");
  // What the loader actually queries. Typing updates `search` on every
  // keystroke but only settles here after a pause: the search ran one query
  // per character, and a one-character FTS prefix match is the most expensive
  // kind there is.
  const [searchTerm, setSearchTerm] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [splitRatio, setSplitRatio] = useState(0.5);
  /** The note's earlier versions (schema v26). */
  const [historyOpen, setHistoryOpen] = useState(false);
  /** Edit | Split | Read — page-owned (survives note switches), persisted. */
  const [viewMode, setViewMode] = useState<NotesViewMode>(DEFAULT_VIEW_MODE);
  /** Collections sidebar collapsed — page preference, persisted. */
  const [collectionsCollapsed, setCollectionsCollapsed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [newCollection, setNewCollection] = useState("");
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [tags, setTags] = useState("");
  /**
   * The saved note prompts (`null` = never saved): the built-ins are
   * resolved at render, so a language switch relabels them without a reload.
   */
  const [savedPrompts, setSavedPrompts] = useState<string[] | null>(null);
  // One read at mount; a failure leaves the built-ins in place, because a
  // prompt row is an aid, never a reason to refuse the editor.
  useEffect(() => {
    let cancelled = false;
    void settingsRepo
      .getPrompts("note")
      .then((list) => {
        if (!cancelled) setSavedPrompts(list);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);
  const notePrompts =
    savedPrompts ?? BUILT_IN_TEMPLATES.note.map((key) => t(key));
  const [noteCollection, setNoteCollection] = useState<number | "none">("none");
  /** Id of the note currently reflected in `title`/`content`/`tags`/`noteCollection`. */
  const [editorNoteId, setEditorNoteId] = useState<number | null>(null);
  /**
   * The note id the editor was last populated from. List refreshes (search,
   * filter, pin/archive) replace the `notes` array with new row objects —
   * repopulating on every refresh would wipe an unsaved draft, so the
   * editor only repopulates when the SELECTED NOTE changes.
   */
  const populatedIdRef = useRef<number | null>(null);
  /** Mirror of the editor fields for decisions made after an awaited save —
   *  closures over state cannot see keystrokes typed while a save is in
   *  flight (those keystrokes must keep their draft). */
  const editorRef = useRef<NoteEditorFields>({
    title: "",
    content: "",
    tags: "",
    collection: "none",
  });
  /** The row's `updated_at` the editor — and every draft written from it —
   *  is based on. Refreshed when the note is populated and after each save
   *  (updateNote stamps `updated_at = todayLocal()`). */
  const baseRef = useRef<string>("");
  /** Set by any keystroke; stops a slow draft read from clobbering typing. */
  const touchedRef = useRef(false);
  /** Bumped on populate and on discard: a stale draft read must never
   *  resurrect text over a discard that landed while it was in flight. */
  const draftSeqRef = useRef(0);
  /** Guards the list against an out-of-order search result. */
  const listGuard = useMemo(() => createLoadGuard(), []);
  /** Set when a relationship sent us to a note that is not there. */
  const [focusMissing, setFocusMissing] = useState(false);
  /** Open pop-up full-view reader dialog. */
  const [readerOpen, setReaderOpen] = useState(false);

  /**
   * Set the moment a writer CHOOSES a preference — the mount read below
   * then skips that preference (K9). The read and the click are two writers
   * of the same state with no ordering between them: the read is an IPC
   * round trip that can queue behind a write, so it can resolve AFTER the
   * click and hand back the value the click just replaced. The store already
   * holds the new value then, so the UI and the repository disagree and the
   * choice is lost on the next launch. One ref per preference: choosing the
   * view mode must not freeze the collapse flag the read still owns, and
   * vice versa.
   */
  const viewModeChosenRef = useRef(false);
  const collectionsChosenRef = useRef(false);

  const persistViewMode = useCallback(
    (mode: NotesViewMode): void => {
      void settingsRepo
        .setNotesViewMode(mode)
        .catch(() => toast.error(t("common.somethingWentWrong")));
    },
    [t, toast],
  );

  const persistCollectionsCollapsed = useCallback(
    (collapsed: boolean): void => {
      void settingsRepo
        .setNotesCollectionsCollapsed(collapsed)
        .catch(() => toast.error(t("common.somethingWentWrong")));
    },
    [t, toast],
  );

  /**
   * Load the two Notes-page view preferences once on mount. A missing or
   * malformed stored value falls back inside `settingsRepo` (split /
   * expanded) — no error reaches the writer. Best-effort like drafts: a
   * failed read leaves the defaults rather than blocking the page.
   *
   * A preference the writer chose while this read was in flight keeps its
   * chosen value (K9): the store already carries that choice, so applying
   * the older read would revert it — the exact race the refs above close.
   */
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [mode, collapsed] = await Promise.all([
          settingsRepo.getNotesViewMode(),
          settingsRepo.getNotesCollectionsCollapsed(),
        ]);
        if (cancelled) return;
        // Yield to the writer: a preference with a human decision behind it
        // is left alone (K9).
        if (!viewModeChosenRef.current) setViewMode(mode);
        if (!collectionsChosenRef.current) setCollectionsCollapsed(collapsed);
      } catch {
        // Defaults (split / expanded) already stand.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  /** Persist on every change; state already applied either way. */
  function changeViewMode(mode: NotesViewMode): void {
    // Raised BEFORE the state write: the in-flight mount read must never
    // undo this choice (K9).
    viewModeChosenRef.current = true;
    setViewMode(mode);
    persistViewMode(mode);
  }

  function changeCollectionsCollapsed(collapsed: boolean): void {
    // Raised for the same reason (K9) — this writer owns only the flag it
    // sets, so the read may still land the other one.
    collectionsChosenRef.current = true;
    setCollectionsCollapsed(collapsed);
    persistCollectionsCollapsed(collapsed);
  }

  /** The page root: scopes the Ctrl+E listener to keystrokes inside it. */
  const pageRootRef = useRef<HTMLDivElement>(null);

  /**
   * Ctrl/Cmd+E toggles the view mode while the editor is shown:
   * Read → Edit, Edit → Read, Split → Read (see `toggleViewMode`).
   *
   * Scoped three ways, matching how the shell treats global keys
   * (App.tsx `onKey`): only while this page is mounted and a note is open,
   * only when the keystroke lands inside the page root (so Ctrl+E stays
   * free everywhere else in the app), and never while an app dialog is
   * open. Unlike the shell's typing guard, typing is exactly when this
   * shortcut is wanted — it is bound INSIDE the root, where a keystroke
   * can only have come from this page's own controls.
   */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // No Shift: Ctrl/Cmd+Shift+E is the shell's new-expense chord, and it
      // must not also flip this page's view mode on its way past.
      if (!(e.ctrlKey || e.metaKey) || e.shiftKey) return;
      if (e.key.toLowerCase() !== "e") return;
      if (selectedId === null) return;
      const target = e.target as HTMLElement | null;
      if (target === null || !pageRootRef.current?.contains(target)) return;
      if (document.querySelector("[role=dialog]") !== null) return;
      e.preventDefault();
      const next = toggleViewMode(viewMode);
      // A writer like the buttons above, so the mount read yields to it too
      // (K9): Ctrl+E can land while the preference read is still in flight.
      viewModeChosenRef.current = true;
      setViewMode(next);
      persistViewMode(next);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [persistViewMode, selectedId, viewMode]);

  /**
   * Arrive at one exact note.
   *
   * Fetches the row by id, clears whatever could hide it, and puts it in the
   * list before selecting — `selected` below is derived from `notes`, so
   * selecting without the row would render the empty state and look like the
   * link was broken. The list guard is taken here too, so this load wins
   * against the page's own first refresh instead of racing it.
   */
  // biome-ignore lint/correctness/useExhaustiveDependencies: focusToken retriggers a jump to the same note
  useEffect(() => {
    if (p.focusId === null) return;
    const token = listGuard.begin();
    let cancelled = false;
    (async () => {
      try {
        const note = await notesRepo.getNote(p.focusId as number);
        if (cancelled || !listGuard.isCurrent(token)) return;
        if (!note) {
          setFocusMissing(true);
          setError(t("notes.missing"));
          return;
        }
        setFocusMissing(false);
        setSearch("");
        setActiveCollection("all");
        setShowArchived(note.archived === 1);
        const [list, cols] = await Promise.all([
          notesRepo.listNotes({ includeArchived: true }),
          notesRepo.listCollections(),
        ]);
        if (cancelled || !listGuard.isCurrent(token)) return;
        setNotes(list);
        setCollections(cols);
        setSelectedId(note.id);
      } catch (e) {
        if (!cancelled && listGuard.isCurrent(token)) setError(errText(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [p.focusId, p.focusToken, listGuard]);

  const refresh = useCallback(async () => {
    // Every keystroke in the search box starts a load, so a slow query for
    // "a" could otherwise resolve after a fast one for "abc" and leave the
    // list showing the old result set.
    const token = listGuard.begin();
    setLoading(true);
    setError(null);
    setLoadFailed(false);
    try {
      // One filter for BOTH paths (review P2-13): the sidebar selection used to
      // be applied only when the search box was empty, so clicking a collection
      // during a search highlighted it and then showed matches from every
      // collection. Deriving it once keeps the two branches from disagreeing.
      const collectionId =
        activeCollection === "all" ? undefined : activeCollection;
      const listPromise =
        searchTerm.length > 0
          ? notesRepo.search(searchTerm, {
              includeArchived: showArchived,
              collectionId,
              limit,
            })
          : notesRepo.listNotes({
              collectionId,
              includeArchived: showArchived,
              limit,
            });
      // Parallelize the two independent reads instead of awaiting them in
      // sequence (perf: cold load no longer waits for collections first).
      const [cols, list] = await Promise.all([
        notesRepo.listCollections(),
        listPromise,
      ]);
      if (!listGuard.isCurrent(token)) return; // superseded by a newer search
      setCollections(cols);
      setNotes(list);
    } catch {
      if (listGuard.isCurrent(token)) setLoadFailed(true);
    } finally {
      if (listGuard.isCurrent(token)) setLoading(false);
    }
  }, [activeCollection, limit, listGuard, searchTerm, showArchived]);

  // Debounce: the first keystroke schedules the query, later keystrokes
  // cancel and reschedule it, and a pause of SEARCH_DEBOUNCE_MS settles the
  // value the loader depends on. Mount and whitespace-only edits schedule
  // nothing, so a cold load still starts immediately.
  useEffect(() => {
    const next = search.trim();
    if (next === searchTerm) return;
    const timer = window.setTimeout(
      () => setSearchTerm(next),
      SEARCH_DEBOUNCE_MS,
    );
    return () => window.clearTimeout(timer);
  }, [search, searchTerm]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const [selected, setSelected] = useState<NoteRow | null>(null);
  useEffect(() => {
    if (selectedId === null) {
      setSelected(null);
      return;
    }
    let cancelled = false;
    void notesRepo
      .getNote(selectedId)
      .then((row) => {
        if (!cancelled) setSelected(row ?? null);
      })
      .catch(() => {
        if (!cancelled) setSelected(null);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedId]);

  // Wiki links (`[[Note name]]`): the live titles, the click that opens or
  // offers to create, and the notice under the preview. One resolver for the
  // page, the pop-up reader and the backlinks below it.
  const { titles: wikiTitles, refresh: refreshWikiTitles } = useWikiTitles();
  const creatingWikiNoteRef = useRef(false);
  const openWikiNote = useCallback((id: number) => {
    setSelectedId(id);
    setSearch("");
    setActiveCollection("all");
    setShowArchived(true);
  }, []);
  const createWikiNote = useCallback(
    async (name: string) => {
      if (creatingWikiNoteRef.current) return;
      creatingWikiNoteRef.current = true;
      setError(null);
      try {
        const id = await notesRepo.createNoteFromWikiLink(name);
        await refreshWikiTitles();
        await refresh();
        setSelectedId(id);
      } catch (e) {
        setError(errText(e));
      } finally {
        creatingWikiNoteRef.current = false;
      }
    },
    [refresh, refreshWikiTitles],
  );
  const wiki = useWikiLinkClick(wikiTitles, {
    onOpenNote: openWikiNote,
    onCreateNote: createWikiNote,
  });
  /** The value both previews (editor + pop-up reader) share. */
  const wikiValue = useMemo(
    () => ({
      onWikiClick: wiki.onWikiClick,
      actions: { onOpenNote: openWikiNote, onCreateNote: createWikiNote },
    }),
    [wiki.onWikiClick, openWikiNote, createWikiNote],
  );

  const { hasPrev, hasNext, prevId, nextId } = useMemo(
    () => getAdjacentNoteIndices(notes, selected?.id ?? null),
    [notes, selected],
  );
  const handlePrevNote = useCallback(() => {
    if (prevId !== null) setSelectedId(prevId);
  }, [prevId]);
  const handleNextNote = useCallback(() => {
    if (nextId !== null) setSelectedId(nextId);
  }, [nextId]);

  const readerView = useMemo(
    () =>
      resolveReaderView(
        selected,
        editorNoteId,
        { title, content, tags, collection: noteCollection },
        collections,
      ),
    [selected, editorNoteId, title, content, tags, noteCollection, collections],
  );
  useEffect(() => {
    if (selected && selected.id !== populatedIdRef.current) {
      populatedIdRef.current = selected.id;
      touchedRef.current = false;
      baseRef.current = selected.updated_at;
      const rowFields: NoteEditorFields = {
        title: selected.title,
        content: selected.content,
        tags: selected.tags,
        collection: selected.collection_id ?? "none",
      };
      editorRef.current = rowFields;
      setEditorNoteId(selected.id);
      setTitle(rowFields.title);
      setContent(rowFields.content);
      setTags(rowFields.tags);
      setNoteCollection(rowFields.collection);
      // Overlay an unsaved draft written before the last lock/navigation,
      // but only onto the exact row state it was written for. A
      // failed or stale draft read leaves the saved row in the editor.
      const noteId = selected.id;
      const rowBase = selected.updated_at;
      const seq = ++draftSeqRef.current;
      void loadNoteDraft(settingsRepo, noteId)
        .then((draft) => {
          if (draft === null) return;
          if (seq !== draftSeqRef.current) return;
          if (populatedIdRef.current !== noteId || touchedRef.current) return;
          if (!draftBaseMatches(draft.baseUpdatedAt, rowBase)) {
            // The row moved on since the draft was written — drop it rather
            // than resurrect stale text over newer content.
            void clearNoteDraft(settingsRepo, noteId).catch(() => undefined);
            return;
          }
          const draftFields: NoteEditorFields = {
            title: draft.title,
            content: draft.content,
            tags: draft.tags,
            collection: draft.collection,
          };
          editorRef.current = draftFields;
          setEditorNoteId(noteId);
          setTitle(draftFields.title);
          setContent(draftFields.content);
          setTags(draftFields.tags);
          setNoteCollection(draftFields.collection);
        })
        .catch(() => undefined);
    }
    if (!selected) {
      populatedIdRef.current = null;
      setEditorNoteId(null);
    }
  }, [selected]);

  /** True when the editor holds changes the stored note does not have. */
  const dirty =
    selected !== null &&
    noteEditorDiffersFromRow(
      { title, content, tags, collection: noteCollection },
      selected,
    );

  /**
   * The single path for every editor keystroke: update state, mirror it into
   * `editorRef`, and persist a draft against the row state the editor was
   * populated from. Draft persistence is best-effort — typing must
   * never wait on it, and the explicit Save still reports its own errors.
   */
  function editNote(patch: Partial<NoteEditorFields>): void {
    touchedRef.current = true;
    const next: NoteEditorFields = {
      title: patch.title ?? title,
      content: patch.content ?? content,
      tags: patch.tags ?? tags,
      collection: patch.collection ?? noteCollection,
    };
    if (patch.title !== undefined) setTitle(patch.title);
    if (patch.content !== undefined) setContent(patch.content);
    if (patch.tags !== undefined) setTags(patch.tags);
    if (patch.collection !== undefined) setNoteCollection(patch.collection);
    editorRef.current = next;
    if (selected === null) return;
    const op = noteEditorDiffersFromRow(next, selected)
      ? saveNoteDraft(settingsRepo, selected.id, {
          baseUpdatedAt: baseRef.current,
          savedAt: Date.now(),
          ...next,
        })
      : clearNoteDraft(settingsRepo, selected.id);
    // Best-effort, but not silent (review #34): one notice per session if the
    // draft stops landing, so the writer never trusts a draft that is not there.
    void op.catch(() =>
      draftWriteFailed(() => toast.error(t("notes.draftFailed"))),
    );
  }

  /** Explicit escape hatch for a restored draft: reload the saved note. */
  function handleDiscardDraft(): void {
    // Refused while a save is in flight (review P2-6). The interleaving was a
    // real bug, not a theoretical one: `handleSave` snapshots the editor, then
    // on resume compares the CURRENT editor against that snapshot to decide
    // whether to keep a draft. A discard in between puts the pre-save row text
    // in the editor, so the comparison says "the editor moved on" and the save
    // writes a draft — resurrecting, verbatim, the draft the user had just
    // explicitly thrown away, and leaving the editor showing it as unsaved
    // work. Refusing the two actions from overlapping is simpler than ordering
    // them, and a save that is already landing makes "discard" meaningless
    // anyway.
    if (saving || selected === null) return;
    touchedRef.current = false;
    draftSeqRef.current += 1;
    baseRef.current = selected.updated_at;
    const rowFields = noteRowToEditor(selected);
    editorRef.current = rowFields;
    setTitle(rowFields.title);
    setContent(rowFields.content);
    setTags(rowFields.tags);
    setNoteCollection(rowFields.collection);
    void clearNoteDraft(settingsRepo, selected.id).catch(() => undefined);
  }

  const creatingNoteRef = useRef(false);
  const [creatingNote, setCreatingNote] = useState(false);
  async function handleNew(): Promise<void> {
    if (creatingNoteRef.current) return;
    creatingNoteRef.current = true;
    setCreatingNote(true);
    setError(null);
    try {
      const id = await notesRepo.createNote({
        title: "Untitled",
        content: "",
        tags: [],
        collectionId: activeCollection === "all" ? null : activeCollection,
      });
      await refresh();
      setSelectedId(id);
    } catch (e) {
      setError(errText(e));
    } finally {
      creatingNoteRef.current = false;
      setCreatingNote(false);
    }
  }

  // Ctrl/Cmd+N from anywhere: the shell hands the ask over as a token, and
  // this page runs the exact create its New note button runs. Consumed
  // before the create starts, so a remount mid-create cannot ask twice;
  // `handleNew`'s own guard refuses a second press while one is in flight.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the token is the trigger; handleNew reads the page as it stands
  useEffect(() => {
    if (p.createIntentToken == null) return;
    p.onCreateIntentConsumed?.(p.createIntentToken);
    void handleNew();
  }, [p.createIntentToken]);

  async function handleSave(): Promise<void> {
    if (selectedId === null) return;
    setSaving(true);
    setError(null);
    // Snapshot what this save persists: closures may predate keystrokes
    // typed while the save is in flight (see editorRef).
    const savedFields: NoteEditorFields = {
      title,
      content,
      tags,
      collection: noteCollection,
    };
    try {
      await notesRepo.updateNote(selectedId, {
        title: title.trim().length > 0 ? title : "Untitled",
        content,
        tags: parseTags(tags),
        collectionId: noteCollection === "none" ? null : noteCollection,
      });
      // updateNote stamped updated_at = todayLocal(); rebase every later
      // draft onto the new row state.
      baseRef.current = todayLocal();
      const movedOn = noteEditorDiffersFromRow(
        editorRef.current,
        storedNoteForm(savedFields),
      );
      const op = movedOn
        ? // Keystrokes landed while the save was in flight: keep them as a
          // draft against the freshly saved row rather than losing them.
          saveNoteDraft(settingsRepo, selectedId, {
            baseUpdatedAt: baseRef.current,
            savedAt: Date.now(),
            ...editorRef.current,
          })
        : clearNoteDraft(settingsRepo, selectedId);
      // Draft bookkeeping is best-effort, exactly as `JournalPage` already
      // treats it (review P3-9). The note is already saved by this point, so a
      // failed draft write must not be reported as a failed save — it used to
      // land in this `catch` and show "could not save" over a note that was
      // saved perfectly well, which is the one message a writer must never get
      // wrong. The draft is reconstructed on the next keystroke regardless.
      await op.catch(() => undefined);
      await refresh();
    } catch (e) {
      setError(errText(e));
    } finally {
      setSaving(false);
    }
  }

  // The editor chords (Session 3): Ctrl/Cmd+S saves through the Save
  // button's own path, Ctrl/Cmd+P shows or hides the preview beside the
  // writing, Ctrl/Cmd+Shift+L / B / I edit the text in place. They fire
  // while typing — that is their moment — and stay inside this page;
  // the guards live in the shared hook. Save is refused while one is
  // already in flight, as the disabled button refuses it.
  useEditorKeyboard({
    rootRef: pageRootRef,
    enabled: selectedId !== null,
    onSave: () => {
      if (!saving) void handleSave();
    },
    onTogglePreview: () => changeViewMode(previewToggleMode(viewMode)),
    onEditContent: (text) => editNote({ content: text }),
  });

  async function handlePin(note: NoteRow): Promise<void> {
    setError(null);
    try {
      await notesRepo.setPinned(note.id, note.pinned === 0);
      await refresh();
    } catch (e) {
      setError(errText(e));
    }
  }

  async function handleArchive(note: NoteRow): Promise<void> {
    setError(null);
    try {
      await notesRepo.setArchived(note.id, note.archived === 0);
      await refresh();
    } catch (e) {
      setError(errText(e));
    }
  }

  async function handleDelete(id: number): Promise<void> {
    setError(null);
    try {
      await notesRepo.deleteNote(id);
      // A deleted note's draft is meaningless — never let it reappear.
      await clearNoteDraft(settingsRepo, id).catch(() => undefined);
      // Only the open note closing empties the editor: the Delete key can
      // ask about a note that is not the one being edited.
      if (selectedId === id) setSelectedId(null);
      await refresh();
    } catch (e) {
      setError(errText(e));
    }
  }

  const creatingCollectionRef = useRef(false);
  const [creatingCollection, setCreatingCollection] = useState(false);
  async function handleNewCollection(): Promise<void> {
    if (creatingCollectionRef.current) return;
    const name = newCollection.trim();
    if (name.length === 0) return;
    creatingCollectionRef.current = true;
    setCreatingCollection(true);
    setError(null);
    try {
      await notesRepo.createCollection(name);
      setNewCollection("");
      await refresh();
    } catch (e) {
      setError(errText(e));
    } finally {
      creatingCollectionRef.current = false;
      setCreatingCollection(false);
    }
  }

  async function handleDeleteCollection(id: number): Promise<void> {
    setError(null);
    try {
      await notesRepo.deleteCollection(id);
      if (activeCollection === id) setActiveCollection("all");
      await refresh();
    } catch (e) {
      setError(errText(e));
    }
  }

  /**
   * Append the note to today's journal entry. Uses the current editor draft
   * (what the user sees) — not the last saved row — so unsaved edits are
   * included.
   *
   * Guarded and confirmed (review P3-29). This appends to a day that is
   * *shared*: a second click before the first lands re-reads the pre-append
   * entry and appends the same block again, so today's reflection ends up
   * carrying the note twice, with nothing on screen to say so. Same in-flight
   * guard as the money forms (`savingRef`, the authoritative half), and a toast
   * on success — an action with no visible result and no confirmation is an
   * action people fire twice out of sheer uncertainty.
   */
  const toJournalRef = useRef(false);
  const [sendingToJournal, setSendingToJournal] = useState(false);

  async function handleToJournal(): Promise<void> {
    if (toJournalRef.current || selectedId === null) return;
    toJournalRef.current = true;
    setSendingToJournal(true);
    setError(null);
    try {
      const today = todayLocal();
      const existing = await journalRepo.getEntry(today);
      const baseBefore = existing?.updated_at ?? null;
      const heading = title.trim().length > 0 ? title.trim() : "Untitled";
      const block = `# ${heading}\n\n${content}`.trim();
      await journalRepo.upsertEntry(
        today,
        appendJournalBlock(existing?.content ?? "", block),
      );
      // The day's unsaved journal draft (if any) was written against the
      // pre-append entry — fold the same block into it so restoring the draft
      // keeps both the reflection and the appended note. Best-effort:
      // the entry append above already succeeded.
      try {
        const draft = await loadJournalDraft(settingsRepo, today);
        if (
          draft !== null &&
          draftBaseMatches(draft.baseUpdatedAt, baseBefore)
        ) {
          await saveJournalDraft(settingsRepo, today, {
            baseUpdatedAt: todayLocal(),
            savedAt: Date.now(),
            content: appendJournalBlock(draft.content, block),
          });
        }
      } catch {
        // Best-effort: the appended entry is already stored.
      }
      toast.success(t("notes.addedToJournal", { title: heading }));
    } catch (e) {
      setError(errText(e));
    } finally {
      toJournalRef.current = false;
      setSendingToJournal(false);
    }
  }

  // 140-character excerpts were rebuilt for every note on every render — one
  // per keystroke before the search was debounced. They only change when the
  // note list does.
  const excerpts = useMemo(
    () => new Map(notes.map((n) => [n.id, noteExcerpt(n.content)])),
    [notes],
  );

  // List keys: ↑/↓ and j/k move the cursor without opening anything —
  // the editor keeps the note it has until Enter, which opens the
  // cursor note exactly as clicking its card does. Notes have no done
  // idea, so Space is a no-op here. Delete asks first, always.
  const noteIds = useMemo(() => notes.map((n) => n.id), [notes]);
  const { cursorId, setCursorId } = useListKeyboard({
    ids: noteIds,
    onOpen: (id) => setSelectedId(id),
    onDeleteRequest: (id) => setPendingDeleteId(id),
    confirmOpen: pendingDeleteId !== null,
    onCancelDelete: () => setPendingDeleteId(null),
  });
  const pendingDeleteNote = notes.find((n) => n.id === pendingDeleteId) ?? null;

  const listBody =
    loadFailed && notes.length === 0 ? null : notes.length === 0 ? (
      <li className="note-list-empty">
        <IconNotes className="icon" />
        <span>
          {search.trim().length > 0 ? t("notes.noMatch") : t("notes.noNotes")}
        </span>
      </li>
    ) : (
      notes.map((note) => {
        const isActive = note.id === selectedId;
        const isCursor = note.id === cursorId;
        const excerpt = excerpts.get(note.id) ?? "";
        return (
          <li key={note.id}>
            <button
              type="button"
              className={`note-card${note.pinned === 1 ? " note-card-pin-indicator" : ""}${isActive ? " is-active" : ""}${isCursor ? " is-kb-cursor" : ""}`}
              data-kb-cursor={isCursor || undefined}
              onClick={() => {
                setSelectedId(note.id);
                setCursorId(note.id);
              }}
              onDoubleClick={() => {
                setSelectedId(note.id);
                setReaderOpen(true);
              }}
            >
              <span className="note-card-title">
                {note.pinned === 1 && (
                  <>
                    <IconPin className="icon note-pin" />
                    <span className="visually-hidden">{t("notes.pinned")}</span>
                  </>
                )}
                <span className="title-text">
                  {note.title.length > 0 ? note.title : t("notes.untitled")}
                </span>
                {note.archived === 1 && (
                  <span className="badge">{t("notes.archivedBadge")}</span>
                )}
              </span>
              <span className="note-excerpt">
                {excerpt.length > 0 ? excerpt : t("notes.noExcerpt")}
              </span>
              <span className="note-meta">
                {note.tags.length > 0 && (
                  <span className="tag-row">#{note.tags}</span>
                )}
                <span className="meta-date figure">
                  {formatDate(locale, note.updated_at)}
                </span>
              </span>
            </button>
          </li>
        );
      })
    );

  return (
    <div className="feature-split" ref={pageRootRef}>
      {collectionsCollapsed ? (
        // Slim expand affordance at the left edge: the sidebar can always
        // come back, even from a layout where the aside itself has no room.
        <button
          type="button"
          className="btn feature-side-expand"
          aria-label={t("notes.expandCollections")}
          aria-expanded={false}
          title={t("notes.expandCollections")}
          onClick={() => changeCollectionsCollapsed(false)}
        >
          <IconChevronRight className="icon" />
        </button>
      ) : (
        <aside className="feature-side" aria-label={t("notes.collections")}>
          <div className="dash-card-head">
            <div className="dash-card-title">
              <IconFolder className="icon" />
              <h2 className="side-heading">{t("notes.collections")}</h2>
            </div>
            <span className="side-head-actions">
              <span className="badge">{collections.length}</span>
              <button
                type="button"
                className="btn btn-icon"
                aria-label={t("notes.collapseCollections")}
                aria-expanded={true}
                title={t("notes.collapseCollections")}
                onClick={() => changeCollectionsCollapsed(true)}
              >
                <IconChevronLeft className="icon" />
              </button>
            </span>
          </div>
          <ul className="side-list">
            <li>
              <button
                type="button"
                className={
                  activeCollection === "all" ? "side-btn is-active" : "side-btn"
                }
                onClick={() => setActiveCollection("all")}
              >
                <span>{t("notes.allNotes")}</span>
              </button>
            </li>
            {collections.map((c) => (
              <li className="side-item" key={c.id}>
                <button
                  type="button"
                  className={
                    activeCollection === c.id
                      ? "side-btn is-active"
                      : "side-btn"
                  }
                  onClick={() => setActiveCollection(c.id)}
                >
                  <span>{c.name}</span>
                </button>
                <ConfirmButton
                  className="side-remove"
                  what={t("notes.deleteCollectionWhat", { name: c.name })}
                  aria-label={t("notes.deleteCollectionAria", { name: c.name })}
                  onConfirm={() => handleDeleteCollection(c.id)}
                >
                  ×
                </ConfirmButton>
              </li>
            ))}
          </ul>
          <div className="side-form">
            <input
              className="input"
              value={newCollection}
              onChange={(e) => setNewCollection(e.target.value)}
              placeholder={t("notes.newCollectionPlaceholder")}
              aria-label={t("notes.newCollectionAria")}
              onKeyDown={(e) => {
                if (e.key === "Enter") void handleNewCollection();
              }}
            />
            <button
              type="button"
              className="btn"
              disabled={creatingCollection || newCollection.trim().length === 0}
              onClick={() => void handleNewCollection()}
            >
              {t("notes.add")}
            </button>
          </div>
        </aside>
      )}
      <section className="notes-main" aria-label={t("notes.notesAria")}>
        <div className="notes-toolbar">
          <div className="dash-card-title">
            <IconNotes className="icon" />
            <strong>{t("notes.notesHeading")}</strong>
            <span className="badge">
              {notes.length >= limit ? `${notes.length}+` : notes.length}
            </span>
          </div>
          <span className="input-icon-wrap">
            <input
              className="input"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t("notes.searchPlaceholder")}
              aria-label={t("notes.searchAria")}
            />
            <IconSearch className="icon input-icon" />
          </span>
          <label className="check-label">
            <input
              type="checkbox"
              checked={showArchived}
              onChange={(e) => setShowArchived(e.target.checked)}
            />
            {t("notes.showArchived")}
          </label>
          <span className="toolbar-spacer" />
          <button
            type="button"
            className="btn btn-primary"
            disabled={creatingNote}
            onClick={() => void handleNew()}
          >
            <IconPlus className="icon" /> {t("notes.newNote")}
          </button>
        </div>
        <LoadErrorBanner failed={loadFailed} onRetry={() => void refresh()} />
        {error !== null ? (
          <p className="alert alert-error" role="alert">
            {error}
          </p>
        ) : null}
        {pendingDeleteNote !== null && (
          <ListDeleteConfirm
            name={
              pendingDeleteNote.title.length > 0
                ? pendingDeleteNote.title
                : t("notes.untitled")
            }
            what={t("notes.deleteWhat")}
            onConfirm={async () => {
              await handleDelete(pendingDeleteNote.id);
              setPendingDeleteId(null);
            }}
            onCancel={() => setPendingDeleteId(null)}
          />
        )}
        {loading ? (
          <div className="notes-body">
            <ul className="note-list" aria-label={t("notes.noteListAria")}>
              <li>
                <Skeleton count={5} />
              </li>
            </ul>
            <div className="editor-and-links">
              <section
                className="editor-pane"
                aria-label={t("notes.editorAria")}
              >
                <Skeleton variant="card" />
              </section>
            </div>
          </div>
        ) : (
          <div className="notes-body">
            <ul className="note-list" aria-label={t("notes.noteListAria")}>
              {listBody}
            </ul>
            <LoadMore
              shown={notes.length}
              limit={limit}
              onMore={() => setLimit(moreRows(limit))}
            />
            <div className="editor-and-links">
              <section
                className="editor-pane animate-fade-in"
                aria-label={t("notes.editorAria")}
                key={selected?.id ?? "empty"}
              >
                {selected === null ? (
                  focusMissing ? (
                    <EmptyState>{t("notes.missing")}</EmptyState>
                  ) : loadFailed ? null : (
                    <EmptyState>{t("notes.selectPrompt")}</EmptyState>
                  )
                ) : (
                  // No `key` here (review P3-22): the wrapping section is already
                  // keyed by note id, so it remounts this subtree on every note
                  // change. A second key on the child was a duplicate source of
                  // truth for "which note is shown", and one that could only ever
                  // agree with the outer one.
                  <NoteEditor
                    title={title}
                    content={content}
                    tags={tags}
                    collection={noteCollection}
                    saving={saving}
                    pinned={selected.pinned === 1}
                    archived={selected.archived === 1}
                    dirty={dirty}
                    collections={collections}
                    onTitle={(v) => editNote({ title: v })}
                    onContent={(v) => editNote({ content: v })}
                    onTags={(v) => editNote({ tags: v })}
                    onCollection={(v) => editNote({ collection: v })}
                    onSave={() => void handleSave()}
                    onPin={() => void handlePin(selected)}
                    onArchive={() => void handleArchive(selected)}
                    onToJournal={() => void handleToJournal()}
                    sendingToJournal={sendingToJournal}
                    onDelete={() => void handleDelete(selected.id)}
                    onDiscard={handleDiscardDraft}
                    onHistory={() => setHistoryOpen(true)}
                    splitRatio={splitRatio}
                    onSplitRatio={setSplitRatio}
                    viewMode={viewMode}
                    onViewMode={changeViewMode}
                    onOpenReader={() => setReaderOpen(true)}
                    documentKey={`note:${selected.id}`}
                    prompts={notePrompts}
                    wikiValue={wikiValue}
                    onPickPrompt={(text) =>
                      editNote({ content: seedContent(content, text) })
                    }
                  />
                )}
              </section>
              {selected === null ? null : (
                <>
                  <WikiLinkNotice
                    notice={wiki.notice}
                    pendingName={wiki.pendingName}
                    onCreate={() => void wiki.createPending()}
                    onDismiss={wiki.dismissNotice}
                  />
                  {/* Relationships belong to the note, not to the editor: this sits
                      below the editor pane so the layout above is untouched. */}
                  <LinksSection
                    entity={{ type: "note", id: selected.id }}
                    onOpenEntity={p.onOpenEntity}
                  />
                  <BacklinksSection
                    title={selected.title}
                    onOpenNote={openWikiNote}
                    onOpenJournal={(date) => p.onOpenJournalDay?.(date)}
                  />
                  {/* Page text from the note's photos (Batch 6). Renders nothing
                      for a note with no pages, so a plain note looks as it did. */}
                  <DocumentPagesCard noteId={selected.id} />
                  {/* Voice notes are attachments too (Batch 7): recorded through
                      the webview's own recorder and kept on this device. */}
                  <VoiceNoteCard noteId={selected.id} />
                </>
              )}
            </div>
          </div>
        )}
      </section>
      {historyOpen && selected !== null && (
        <NoteHistoryDialog
          noteId={selected.id}
          onClose={() => setHistoryOpen(false)}
          // A restore goes through the save path, so the stored note is what
          // the editor must show next — the same reload a discarded draft does.
          onRestored={handleDiscardDraft}
        />
      )}
      {readerOpen && readerView !== null && (
        <NoteReaderDialog
          note={readerView.note}
          collectionName={readerView.collectionName}
          hasPrev={hasPrev}
          hasNext={hasNext}
          onPrev={handlePrevNote}
          onNext={handleNextNote}
          onClose={() => setReaderOpen(false)}
          wikiValue={wikiValue}
          wikiNotice={wiki.notice}
          wikiPendingName={wiki.pendingName}
          onWikiCreate={() => void wiki.createPending()}
          onWikiDismiss={wiki.dismissNotice}
        />
      )}
    </div>
  );
}
