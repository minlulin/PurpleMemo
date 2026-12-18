// The phone's Notes screens: the list, the compose form, and the reader a
// Dashboard preview opens as its own route, so the Android back gesture
// closes it instead of leaving the app.

import { useCallback, useEffect, useState } from "react";
import ReactMarkdown from "react-markdown";
import { notesRepo, settingsRepo } from "../../data/app.ts";
import { formatDateTime } from "../../lib/format.ts";
import type { MessageKey } from "../../lib/i18n.ts";
import { wikiLinksToMarkdown } from "../../lib/noteLinks.ts";
import { pickerPrompts, seedContent } from "../../lib/templates.ts";
import { ConfirmButton } from "../ConfirmButton.tsx";
import { DocumentPagesCard } from "../DocumentPagesCard.tsx";
import { EmptyState } from "../EmptyState.tsx";
import {
  MarkdownDocument,
  markdownComponents,
  markdownUrlTransform,
} from "../MarkdownLink.tsx";
import { useLocale, useT } from "../useTranslation.ts";
import { VoiceNoteCard } from "../VoiceNoteCard.tsx";
import {
  useWikiLinkClick,
  useWikiTitles,
  WikiLinkNotice,
} from "../WikiLink.tsx";
import { WikiLinkProvider } from "../WikiLinkContext.tsx";
import {
  LoadingMessage,
  LoadMessage,
  SaveMessage,
  useLoad,
} from "./common.tsx";

export function NotesScreen({
  onCompose,
  onOpenNote,
}: {
  onCompose: () => void;
  onOpenNote: (id: number) => void;
}) {
  const t = useT();
  const locale = useLocale();
  const [showArchived, setShowArchived] = useState(false);
  const load = useCallback(
    () => notesRepo.listNotes({ limit: 100, includeArchived: showArchived }),
    [showArchived],
  );
  const { data, failed, loading, reload } = useLoad(load);

  return (
    <section className="mobile-page">
      <p className="mobile-section-kicker">{t("nav.notes")}</p>
      <div className="mobile-actions">
        <button type="button" className="btn btn-primary" onClick={onCompose}>
          {t("notes.newNote")}
        </button>
      </div>
      <div className="mobile-actions">
        <button
          type="button"
          className={showArchived ? "btn is-on" : "btn btn-ghost"}
          aria-pressed={showArchived}
          onClick={() => setShowArchived((value) => !value)}
        >
          {t("notes.archivedBadge")}
        </button>
      </div>
      <LoadingMessage loading={loading && data === null} />
      <LoadMessage failed={failed} onRetry={reload} />
      {data !== null && data.length === 0 ? (
        <EmptyState>{t("notes.noNotes")}</EmptyState>
      ) : null}
      <ul className="mobile-list" aria-label={t("notes.notesAria")}>
        {(data ?? []).map((note) => (
          <li key={note.id}>
            <button
              type="button"
              className="mobile-card mobile-card-btn"
              onClick={() => onOpenNote(note.id)}
            >
              <span className="mobile-card-title">
                {note.title.trim() === "" ? t("notes.untitled") : note.title}
                {note.pinned === 1 ? ` · ${t("notes.pinned")}` : ""}
                {note.archived === 1 ? ` · ${t("notes.archivedBadge")}` : ""}
              </span>
              <span className="mobile-card-body">
                {note.content.trim() === ""
                  ? t("notes.noExcerpt")
                  : note.content
                      .replace(/[#>*`]/g, "")
                      .replace(/\[\[|\]\]/g, "")}
              </span>
              <span className="mobile-card-meta">
                {formatDateTime(locale, note.updated_at)}
              </span>
            </button>
          </li>
        ))}
      </ul>
      {data !== null && data.length >= 100 ? (
        <p className="muted">{t("mobile.notes.capNote")}</p>
      ) : null}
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

export function NoteCompose({ onDone }: { onDone: () => void }) {
  const t = useT();
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  /**
   * This phone's own note prompts (`null` = none saved): the list lives in
   * `settings`, which never syncs, so each device keeps its own. A failure
   * leaves the built-ins in place — a prompt row is an aid, never a reason to
   * refuse the editor.
   */
  const [savedPrompts, setSavedPrompts] = useState<string[] | null>(null);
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
  const prompts = pickerPrompts("note", savedPrompts, t);
  const empty = title.trim() === "" && content.trim() === "";

  const save = async () => {
    if (empty || busy) return;
    setBusy(true);
    setFailed(false);
    try {
      await notesRepo.createNote({ title: title.trim(), content });
      onDone();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="mobile-page">
      <form
        className="mobile-form"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <label className="mobile-field">
          <span>{t("notes.titleAria")}</span>
          <input
            className="input"
            type="text"
            value={title}
            placeholder={t("mobile.noteTitlePlaceholder")}
            onChange={(event) => setTitle(event.currentTarget.value)}
          />
        </label>
        {prompts.length > 0 ? (
          <div className="mobile-field">
            <span>{t("templates.pickNote")}</span>
            <div className="mobile-chips">
              {prompts.map((prompt) => (
                <button
                  key={prompt}
                  type="button"
                  className="mobile-chip"
                  title={prompt}
                  onClick={() =>
                    setContent((current) => seedContent(current, prompt))
                  }
                >
                  {prompt}
                </button>
              ))}
            </div>
          </div>
        ) : null}
        <label className="mobile-field">
          <span>{t("notes.contentAria")}</span>
          <textarea
            className="input mobile-textarea"
            value={content}
            placeholder={t("notes.contentPlaceholder")}
            rows={6}
            onChange={(event) => setContent(event.currentTarget.value)}
          />
        </label>
        <SaveMessage failed={failed} />
        <div className="mobile-actions">
          <button
            type="submit"
            className="btn btn-primary"
            disabled={busy || empty}
          >
            {busy ? t("notes.saving") : t("notes.save")}
          </button>
        </div>
      </form>
    </section>
  );
}

/**
 * A note opened from the Dashboard preview. Its own screen (a route, not a
 * dialog) so the Android back gesture closes it instead of leaving the app.
 */
export function NoteReaderScreen({
  noteId,
  onOpenNote,
  onDeleted,
}: {
  noteId: number;
  /** A wiki link in the body: push that note's reader route (back returns). */
  onOpenNote?: (id: number) => void;
  /** The note went to Trash: leave the reader (back returns to the list). */
  onDeleted?: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const load = useCallback(() => notesRepo.getNote(noteId), [noteId]);
  const { data, failed, loading, reload } = useLoad(load);
  const [editing, setEditing] = useState(false);
  const [editTitle, setEditTitle] = useState("");
  const [editContent, setEditContent] = useState("");
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<MessageKey | null>(null);
  // Wiki links (`[[Note name]]`): the same resolver as the desktop, with the
  // phone's own navigation — opening pushes a reader route, creating pushes
  // the compose form's route back to the list. The link text already synced
  // with the body, so no new sync surface exists.
  const { titles: wikiTitles, refresh: refreshWikiTitles } = useWikiTitles();
  const wiki = useWikiLinkClick(wikiTitles, {
    onOpenNote: (id) => onOpenNote?.(id),
    onCreateNote: async (name) => {
      const id = await notesRepo.createNoteFromWikiLink(name);
      await refreshWikiTitles();
      onOpenNote?.(id);
    },
  });
  const wikiValue = {
    onWikiClick: wiki.onWikiClick,
    actions: {
      onOpenNote: (id: number) => onOpenNote?.(id),
      onCreateNote: async (name: string) => {
        const id = await notesRepo.createNoteFromWikiLink(name);
        await refreshWikiTitles();
        onOpenNote?.(id);
      },
    },
  };

  const startEdit = () => {
    if (data === null || data === undefined) return;
    setEditTitle(data.title);
    setEditContent(data.content);
    setActionError(null);
    setEditing(true);
  };

  const saveEdit = async () => {
    if (busy) return;
    setBusy(true);
    setActionError(null);
    try {
      await notesRepo.updateNote(noteId, {
        title: editTitle.trim(),
        content: editContent,
      });
      setEditing(false);
      reload();
    } catch {
      setActionError("mobile.note.saveFailed");
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (busy) return;
    setBusy(true);
    setActionError(null);
    try {
      await notesRepo.deleteNote(noteId);
      onDeleted?.();
    } catch {
      setActionError("mobile.note.deleteFailed");
      setBusy(false);
    }
  };

  const setFlag = async (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setActionError(null);
    try {
      await work();
      reload();
    } catch {
      setActionError("mobile.note.flagFailed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="mobile-page">
      <LoadingMessage loading={loading && data === null} />
      <LoadMessage failed={failed} onRetry={reload} />
      <button
        type="button"
        className="mobile-link-btn"
        onClick={reload}
        hidden={!failed}
      >
        {t("common.tryAgain")}
      </button>
      {actionError !== null ? (
        <p className="mobile-error" role="alert">
          {t(actionError)}
        </p>
      ) : null}
      {data === null ? null : data === undefined ? (
        <EmptyState>{t("mobile.noteReader.notFound")}</EmptyState>
      ) : (
        <article className="mobile-reader">
          <h2 className="mobile-reader-title">
            {data.title.trim() === "" ? t("notes.untitled") : data.title}
          </h2>
          <p className="mobile-card-meta">
            {formatDateTime(locale, data.updated_at)}
            {data.pinned === 1 ? ` · ${t("notes.pinned")}` : ""}
            {data.archived === 1 ? ` · ${t("notes.archivedBadge")}` : ""}
          </p>
          {editing ? (
            <form
              className="mobile-form"
              onSubmit={(event) => {
                event.preventDefault();
                void saveEdit();
              }}
            >
              <label className="mobile-field">
                <span>{t("notes.titleAria")}</span>
                <input
                  className="input"
                  type="text"
                  value={editTitle}
                  placeholder={t("mobile.noteTitlePlaceholder")}
                  onChange={(event) => setEditTitle(event.currentTarget.value)}
                />
              </label>
              <label className="mobile-field">
                <span>{t("notes.contentAria")}</span>
                <textarea
                  className="input mobile-textarea"
                  value={editContent}
                  placeholder={t("notes.contentPlaceholder")}
                  rows={8}
                  onChange={(event) =>
                    setEditContent(event.currentTarget.value)
                  }
                />
              </label>
              <div className="mobile-actions">
                <button
                  type="button"
                  className="btn btn-ghost"
                  disabled={busy}
                  onClick={() => {
                    setEditing(false);
                    setActionError(null);
                  }}
                >
                  {t("common.cancel")}
                </button>
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={busy}
                >
                  {busy ? t("notes.saving") : t("notes.save")}
                </button>
              </div>
            </form>
          ) : (
            <div className="mobile-actions">
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={startEdit}
              >
                {t("common.edit")}
              </button>
              <button
                type="button"
                className="btn btn-ghost"
                disabled={busy}
                onClick={() =>
                  void setFlag(() =>
                    notesRepo.setPinned(noteId, data.pinned === 0),
                  )
                }
              >
                {data.pinned === 0 ? t("notes.pin") : t("notes.unpin")}
              </button>
              <button
                type="button"
                className="btn btn-ghost"
                disabled={busy}
                onClick={() =>
                  void setFlag(() =>
                    notesRepo.setArchived(noteId, data.archived === 0),
                  )
                }
              >
                {data.archived === 0
                  ? t("notes.archive")
                  : t("notes.unarchive")}
              </button>
              <ConfirmButton
                className="btn btn-ghost"
                what={t("notes.deleteWhat")}
                disabled={busy}
                onConfirm={remove}
              >
                {t("common.moveToTrash")}
              </ConfirmButton>
            </div>
          )}
          {editing ? null : data.content.trim() === "" ? (
            <EmptyState>{t("mobile.noteReader.empty")}</EmptyState>
          ) : (
            <>
              <WikiLinkNotice
                notice={wiki.notice}
                pendingName={wiki.pendingName}
                onCreate={() => void wiki.createPending()}
                onDismiss={wiki.dismissNotice}
              />
              <div className="mobile-reader-body">
                {/* One heading-id scope per note, so each note's own
                    `#introduction` anchors resolve (audit A4). */}
                <MarkdownDocument documentKey={`note:${noteId}`}>
                  <WikiLinkProvider value={wikiValue}>
                    <ReactMarkdown
                      components={markdownComponents}
                      urlTransform={markdownUrlTransform}
                    >
                      {wikiLinksToMarkdown(data.content)}
                    </ReactMarkdown>
                  </WikiLinkProvider>
                </MarkdownDocument>
              </div>
            </>
          )}
        </article>
      )}
      {data === null || data === undefined ? null : (
        // Pages on the phone too: the same card, and its file input is what
        // opens the camera here. Reading text stays a desktop job (there is no
        // engine on this build), and the card says so where it matters.
        <>
          <DocumentPagesCard noteId={noteId} />
          {/* A voice note is part of the note's attachments (Batch 7): the same
              card the desktop shows, recording through the phone's own
              microphone when the webview is allowed to use it. */}
          <VoiceNoteCard noteId={noteId} />
        </>
      )}
    </section>
  );
}
