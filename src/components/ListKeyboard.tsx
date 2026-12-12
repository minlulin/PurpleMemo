// Keyboard navigation for the four list pages (Notes, Tasks, Shopping,
// Contacts): ↑/↓ and j/k move a cursor, Enter opens, Space toggles done
// where the page has that idea, Delete asks before it deletes.
//
// One hook for all four, so the guards cannot drift between pages:
//   - typing in a field is never a shortcut (the shell's guard, shared
//     through `isTypingTarget`);
//   - while a dialog is open the list is inert — Escape and Tab belong
//     to the dialog, and no shortcut acts behind it;
//   - while the delete question below is up, the list is inert too, so
//     pressing Delete again cannot re-ask or stack a second question;
//     Escape answers "no", and Enter/Space belong to the question's own
//     buttons;
//   - Enter/Space on a button or link outside the cursor row belong to
//     that control (Tab to Import, press Enter, get Import — not the
//     cursor row opening over it).
//
// The cursor is keyboard-only state: it lives in this hook, is never
// persisted, and starts unset — the first move key lands on the nearest
// end of the list. Rows carry `data-kb-cursor="true"` and the
// `is-kb-cursor` class while they hold it; that attribute is also how
// the hook finds the row to scroll to and focus. The pure decisions
// (which key, where the cursor lands) are `lib/listKeyboard.ts`.

import { useCallback, useEffect, useRef, useState } from "react";
import {
  isTypingTarget,
  listKeyAction,
  moveListCursor,
  reconcileListCursor,
} from "../lib/listKeyboard.ts";
import { ConfirmButton } from "./ConfirmButton.tsx";
import { useT } from "./useTranslation.ts";

interface ListKeyboardOptions {
  /** Row ids in the order they are rendered, top to bottom. */
  ids: readonly number[];
  /** Enter: the same thing clicking the row does. */
  onOpen: (id: number) => void;
  /** Space: toggle done. Omit on pages with no done idea — Space then
   *  does nothing (it is still swallowed, so it cannot scroll the page
   *  or press the focused row button instead). */
  onToggle?: (id: number) => void;
  /** Delete: summon the confirm question for this row. Never delete
   *  directly here — the owner decided Delete always asks first. */
  onDeleteRequest: (id: number) => void;
  /** Whether that question is currently up. */
  confirmOpen: boolean;
  /** Escape while the question is up answers no. */
  onCancelDelete: () => void;
}

export function useListKeyboard(options: ListKeyboardOptions): {
  cursorId: number | null;
  setCursorId: (id: number | null) => void;
} {
  const [cursorId, setCursorIdState] = useState<number | null>(null);
  const cursorRef = useRef<number | null>(null);
  const optionsRef = useRef(options);
  const previousIdsRef = useRef<readonly number[]>(options.ids);
  /** Bumped by move keys only, so focus follows the keyboard — never a
   *  click, a search narrowing, or a row leaving the list. */
  const keyboardMovesRef = useRef(0);
  const handledMovesRef = useRef(0);
  const confirmWasOpenRef = useRef(false);

  // The listener is bound once and reads the page as it stands now;
  // rebinding on every render would churn for no gain, and a stale
  // closure would act on rows that have left the list.
  useEffect(() => {
    optionsRef.current = options;
  });

  const setCursorId = useCallback((id: number | null) => {
    cursorRef.current = id;
    setCursorIdState(id);
  }, []);

  // Keep the cursor on a real row when the list changes under it.
  useEffect(() => {
    const next = reconcileListCursor(
      options.ids,
      cursorRef.current,
      previousIdsRef.current,
    );
    previousIdsRef.current = options.ids;
    if (next !== cursorRef.current) setCursorId(next);
  }, [options.ids, setCursorId]);

  // A keyboard move focuses its row and scrolls it into view. Focus is
  // what makes the row the keyboard's place — a screen reader follows
  // it, and the next keystroke lands here, not wherever focus drifted.
  // biome-ignore lint/correctness/useExhaustiveDependencies: cursorId is the signal that the row rendered
  useEffect(() => {
    if (keyboardMovesRef.current === handledMovesRef.current) return;
    handledMovesRef.current = keyboardMovesRef.current;
    const row = document.querySelector<HTMLElement>('[data-kb-cursor="true"]');
    if (row === null) return;
    row.focus({ preventScroll: true });
    row.scrollIntoView({ block: "nearest" });
  }, [cursorId]);

  // When the delete question closes — answered either way — its buttons
  // unmount and focus would fall to the page body. Put it back on the
  // cursor row (the deleted row's neighbour, after a yes) so the
  // keyboard keeps its place in the list.
  useEffect(() => {
    const wasOpen = confirmWasOpenRef.current;
    confirmWasOpenRef.current = options.confirmOpen;
    if (!wasOpen || options.confirmOpen) return;
    document
      .querySelector<HTMLElement>('[data-kb-cursor="true"]')
      ?.focus({ preventScroll: true });
  }, [options.confirmOpen]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const page = optionsRef.current;
      // A dialog owns the keyboard while it is open (no stacking, no
      // acting behind it). Its own Escape/Tab are not ours to touch.
      if (document.querySelector("[role=dialog]") !== null) return;
      const target = e.target as HTMLElement | null;
      if (isTypingTarget(target?.tagName, target?.isContentEditable)) return;
      if (page.confirmOpen) {
        // The question is up: Delete must not re-ask it, movement must
        // not walk away from it, and Enter/Space belong to its buttons.
        // Escape is the keyboard's "no".
        if (e.key === "Escape") {
          e.preventDefault();
          page.onCancelDelete();
        }
        return;
      }
      const action = listKeyAction(e.key, e);
      if (action === null) return;
      if (action === "down" || action === "up") {
        e.preventDefault();
        const next = moveListCursor(
          page.ids,
          cursorRef.current,
          action === "down" ? 1 : -1,
        );
        if (next !== null) {
          keyboardMovesRef.current += 1;
          setCursorId(next);
        }
        return;
      }
      const cursor = cursorRef.current;
      if (cursor === null || !page.ids.includes(cursor)) return;
      if (
        action !== "delete" &&
        target?.closest("button, a, [role='button']") != null
      ) {
        // Enter/Space pressed on some other control is that control's
        // own activation. Inside the cursor row the shortcut wins, so
        // Space cannot both toggle done and press the row's button.
        const row = document.querySelector('[data-kb-cursor="true"]');
        if (row === null || target === null || !row.contains(target)) return;
      }
      e.preventDefault();
      // A held key repeats: movement above may repeat, but opening,
      // toggling and asking must fire once per press — a held Space
      // would otherwise flip done on and off under the finger.
      if (e.repeat) return;
      if (action === "open") page.onOpen(cursor);
      else if (action === "toggle") page.onToggle?.(cursor);
      else page.onDeleteRequest(cursor);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [setCursorId]);

  return { cursorId, setCursorId };
}

interface ListDeleteConfirmProps {
  /** The row's name, as the question reads it: Delete “{name}”? */
  name: string;
  /** The noun the confirm button names, the page's existing `what`. */
  what: string;
  onConfirm: () => void | Promise<void>;
  onCancel: () => void;
}

/**
 * The question the Delete key summons. It is the app's one deletion
 * pattern — `ConfirmButton`'s armed pair — already armed, because the
 * keypress was the first step; a resting button here would ask the
 * person to start the question over with the mouse. Focus lands on
 * Cancel, the safe answer, so a stray Enter or Space after Delete
 * keeps the row; deleting takes a deliberate Tab (or click) first.
 */
export function ListDeleteConfirm(p: ListDeleteConfirmProps) {
  const t = useT();
  const barRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const buttons = barRef.current?.querySelectorAll("button");
    // The armed pair is [Delete …, Cancel]; Cancel is the safe landing.
    buttons?.[buttons.length - 1]?.focus();
  }, []);
  return (
    <div
      className="alert alert-note list-delete-confirm"
      role="alert"
      ref={barRef}
    >
      <span>{t("common.deleteQuestion", { name: p.name })}</span>
      <span className="row-actions">
        <ConfirmButton
          startArmed
          what={p.what}
          onConfirm={p.onConfirm}
          onCancel={p.onCancel}
        >
          {t("common.moveToTrash")}
        </ConfirmButton>
      </span>
    </div>
  );
}
