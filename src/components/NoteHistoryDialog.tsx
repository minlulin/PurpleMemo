// A note's earlier versions, and one tap to put one back.
//
// The list is the last ten saves that changed the note's words (schema v26,
// `lib/noteVersions.ts`), newest first. Restoring is an ordinary save: it goes
// through the same path as typing, so it syncs, and it snapshots what it
// replaces — which means a restore can itself be undone from this same dialog.
//
// Two things the hint says rather than leaving to be discovered: the oldest
// version is dropped silently at ten, and a vault item keeps no history at all
// (it is stored encrypted, so a "previous version" would be a previous blob of
// ciphertext).

import { useCallback, useEffect, useId, useState } from "react";
import { notesRepo } from "../data/app.ts";
import { errText } from "../lib/errors.ts";
import { formatDateTime } from "../lib/format.ts";
import type { NoteVersionSummary } from "../lib/noteVersions.ts";
import { Dialog } from "./Dialog.tsx";
import { EmptyState } from "./EmptyState.tsx";
import { HelpTip } from "./HelpTip.tsx";
import { Skeleton } from "./Skeleton.tsx";
import { useLocale, useT } from "./useTranslation.ts";

export function NoteHistoryDialog({
  noteId,
  onClose,
  onRestored,
}: {
  noteId: number;
  onClose: () => void;
  /** The page reloads the stored note after a restore. */
  onRestored: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const titleId = useId();
  const [versions, setVersions] = useState<NoteVersionSummary[] | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setVersions(await notesRepo.listVersions(noteId));
      setError(null);
    } catch (cause) {
      setError(errText(cause));
      setVersions([]);
    }
  }, [noteId]);

  useEffect(() => {
    void load();
  }, [load]);

  const restore = async (version: NoteVersionSummary) => {
    if (busyId !== null) return;
    setBusyId(version.id);
    setError(null);
    try {
      const restored = await notesRepo.restoreVersion(noteId, version.id);
      if (!restored) {
        setError(t("notes.restoreMissing"));
        return;
      }
      onRestored();
      onClose();
    } catch (cause) {
      setError(errText(cause));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <Dialog labelledBy={titleId} onClose={onClose} className="help-tip-modal">
      <div className="dash-card-head">
        <h3 className="settings-heading" id={titleId}>
          {t("notes.historyTitle")}
        </h3>
        <HelpTip text={t("notes.historyHint")} />
      </div>
      {error === null ? null : (
        <p className="alert alert-error" role="alert">
          {error}
        </p>
      )}
      {versions === null ? (
        <Skeleton count={3} />
      ) : versions.length === 0 ? (
        <EmptyState>{t("notes.historyEmpty")}</EmptyState>
      ) : (
        <ul className="note-version-list">
          {versions.map((version) => (
            <li key={version.id} className="note-version-row">
              <div className="note-version-main">
                <p className="note-version-date">
                  {formatDateTime(locale, version.saved_at)}
                </p>
                <p className="note-version-title">
                  {version.fields.title.trim() === ""
                    ? t("notes.untitled")
                    : version.fields.title}
                </p>
                <p className="note-version-excerpt">
                  {version.fields.content
                    .replace(/\s+/g, " ")
                    .trim()
                    .slice(0, 140) || t("notes.historyBlank")}
                </p>
              </div>
              <button
                type="button"
                className="btn"
                disabled={busyId !== null}
                onClick={() => void restore(version)}
              >
                {busyId === version.id
                  ? t("notes.restoring")
                  : t("notes.restore")}
              </button>
            </li>
          ))}
        </ul>
      )}
    </Dialog>
  );
}
