// Backlinks: every note and journal day that links TO the note on screen
// with a `[[Title]]` wiki link (0.7.0).
//
// The scan is a read, not a table: the links live as text in note and journal
// bodies, so resolving them at read time is the only way the list stays true
// when a title is renamed or a body edited. A personal library is thousands
// of notes — the same bounded trade the On This Day reads make.
//
// Rows open their source: a note row selects that note, a journal row lands
// on its day. The heading sits with the other note sections (relationships,
// pages, voice) so the page stays one list of facts about the note.

import { useCallback, useEffect, useRef, useState } from "react";
import { notesRepo } from "../data/app.ts";
import { errText } from "../lib/errors.ts";
import type { Backlink } from "../lib/noteLinks.ts";
import { useT } from "./useTranslation.ts";

interface BacklinksSectionProps {
  /** The selected note's title — the name other bodies link to. */
  title: string;
  /** Open a linking note. */
  onOpenNote: (id: number) => void;
  /** Open a linking journal day. */
  onOpenJournal: (date: string) => void;
}

export function BacklinksSection(p: BacklinksSectionProps) {
  const t = useT();
  const [items, setItems] = useState<Backlink[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** Monotonic load token: a superseded load may not write (L2). */
  const seqRef = useRef(0);

  const reload = useCallback(async () => {
    const seq = ++seqRef.current;
    const title = p.title.trim();
    if (title.length === 0) {
      setItems([]);
      setError(null);
      return;
    }
    try {
      const found = await notesRepo.listBacklinks(title);
      if (seq !== seqRef.current) return; // superseded — newest wins
      setItems(found);
      setError(null);
    } catch (e) {
      if (seq === seqRef.current) setError(errText(e));
    }
  }, [p.title]);

  useEffect(() => {
    setItems(null);
    void reload();
  }, [reload]);

  if (p.title.trim().length === 0) return null;

  return (
    <section className="settings-section" aria-label={t("notes.backlinks")}>
      <div className="dash-card-head">
        <h3 className="settings-heading">{t("notes.backlinks")}</h3>
        {items !== null ? <span className="badge">{items.length}</span> : null}
      </div>
      {error !== null ? (
        <p className="alert alert-error" role="alert">
          {error}
        </p>
      ) : null}
      {items === null ? (
        <p className="muted" role="status">
          …
        </p>
      ) : items.length === 0 ? (
        <p className="muted">{t("notes.backlinksEmpty")}</p>
      ) : (
        <ul className="budget-list">
          {items.map((item) =>
            item.kind === "note" ? (
              <li key={`note-${item.key}`} className="budget-row">
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => p.onOpenNote(item.key as number)}
                >
                  {item.label.trim().length > 0
                    ? item.label
                    : t("notes.untitled")}
                </button>
              </li>
            ) : (
              <li key={`journal-${item.key}`} className="budget-row">
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => p.onOpenJournal(item.key as string)}
                >
                  {t("notes.backlinkJournal", { date: item.key as string })}
                </button>
              </li>
            ),
          )}
        </ul>
      )}
    </section>
  );
}
