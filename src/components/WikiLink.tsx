// The click behind a `[[Note name]]` link, shared by every preview.
//
// A wiki link arrives as an `<a href="purple-memo-note:<name>">` (the rewrite
// in `lib/noteLinks.ts`). This component resolves the name against the live
// titles and acts on the verdict:
//
// - one note — open it;
// - no note — offer to create one with that title (the caller writes it);
// - several notes share the name — refuse to guess and say so.
//
// The resolver and the create live with the caller (a page or a shell),
// because "open" means a different thing on the desktop Notes page, in the
// pop-up reader and on the phone. What is shared is the decision and the
// warning — one place, so the surfaces cannot disagree about what a dashed
// link means.

import type { MouseEvent } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { notesRepo } from "../data/app.ts";
import { resolveWikiLink } from "../lib/noteLinks.ts";
import { useT } from "./useTranslation.ts";

/** The titles the resolver reads: every note, archived included. */
export type WikiTitles = Array<{ id: number; title: string }>;

/**
 * Read the live titles once and keep them for the resolver. The read goes
 * through the notes repo's title projection, so the page never touches the
 * driver itself; `refresh` re-reads after a create, so the new note's link
 * opens instead of offering to create it again.
 */
export function useWikiTitles(): {
  titles: WikiTitles;
  refresh: () => Promise<void>;
} {
  const [titles, setTitles] = useState<WikiTitles>([]);
  const seqRef = useRef(0);

  const refresh = useCallback(async () => {
    const seq = ++seqRef.current;
    try {
      const list = await notesRepo.listNoteTitles({ includeArchived: true });
      if (seq !== seqRef.current) return; // superseded — newest wins
      setTitles(list);
    } catch {
      // A failed title read leaves the last list (or none): a link then reads
      // as missing, which is recoverable, rather than crashing the preview.
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return { titles, refresh };
}

/** What a preview hands a wiki click: open an id, or create under a name. */
export interface WikiLinkActions {
  onOpenNote: (id: number) => void;
  onCreateNote: (name: string) => Promise<void>;
}

/**
 * The click handler and its notice state, in one hook so every preview gets
 * the same behaviour: resolve against the titles it was handed, then open,
 * warn (ambiguous), or offer to create (missing).
 */
export function useWikiLinkClick(
  titles: WikiTitles,
  actions: WikiLinkActions,
): {
  onWikiClick: (event: MouseEvent, name: string) => void;
  notice: string | null;
  pendingName: string | null;
  createPending: () => Promise<void>;
  dismissNotice: () => void;
} {
  const t = useT();
  const [notice, setNotice] = useState<string | null>(null);
  const [pendingName, setPendingName] = useState<string | null>(null);

  const onWikiClick = useCallback(
    (event: MouseEvent, name: string) => {
      event.preventDefault();
      const target = resolveWikiLink(name, titles);
      if (target.kind === "one") {
        setNotice(null);
        setPendingName(null);
        actions.onOpenNote(target.id);
        return;
      }
      if (target.kind === "ambiguous") {
        setNotice(
          t("notes.wikiAmbiguous", { name, count: String(target.count) }),
        );
        setPendingName(null);
        return;
      }
      // Missing: stash the name so the notice's Create button acts on the
      // exact title that was clicked, never on a re-typed one.
      setPendingName(name);
      setNotice(t("notes.wikiMissing", { name }));
    },
    [actions, t, titles],
  );

  const createPending = useCallback(async () => {
    if (pendingName === null) return;
    const name = pendingName;
    setNotice(null);
    setPendingName(null);
    await actions.onCreateNote(name);
  }, [actions, pendingName]);

  const dismissNotice = useCallback(() => {
    setNotice(null);
    setPendingName(null);
  }, []);

  return { onWikiClick, notice, pendingName, createPending, dismissNotice };
}

/**
 * The warning under a preview: a missing name offers to create it, an
 * ambiguous name only explains. Rendered by the page under the preview so
 * the notice survives the editor re-renders a keystroke causes.
 */
export function WikiLinkNotice({
  notice,
  pendingName,
  onCreate,
  onDismiss,
}: {
  notice: string | null;
  pendingName: string | null;
  onCreate: () => void;
  onDismiss: () => void;
}) {
  const t = useT();
  if (notice === null) return null;
  return (
    <p className="alert alert-warn wiki-link-notice" role="status">
      <span>{notice}</span>
      {pendingName !== null ? (
        <button type="button" className="btn" onClick={onCreate}>
          {t("notes.wikiCreate", { name: pendingName })}
        </button>
      ) : null}
      <button type="button" className="btn btn-ghost" onClick={onDismiss}>
        {t("common.close")}
      </button>
    </p>
  );
}
