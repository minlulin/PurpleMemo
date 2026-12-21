// Shared modal shell. GalleryPage's photo inspector and
// the shortcut overlay both need the same thing: a scrim, a keyboard-
// reachable way out, a focus trap, Escape, and focus returned to whatever
// opened it. Keeping that in one place means the second modal cannot ship a
// weaker version of the first.

import type { ReactNode } from "react";
import { useCallback, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { useT } from "./useTranslation.ts";

interface DialogProps {
  /** Id of the element naming the dialog. */
  labelledBy: string;
  onClose: () => void;
  children: ReactNode;
  /** Extra class on the `.modal-content` card. */
  className?: string;
  /**
   * While true, every close path the dialog owns — Escape, the backdrop
   * button, anything routed through `close` — returns early (G3). A caller
   * with a write in flight cannot be dismissed out from under it; the
   * caller's own SUCCESS path may still call `onClose` directly, because
   * that close means "finished", not "abandoned".
   */
  locked?: boolean;
  /**
   * Phone shape (Phase 2): the card rises from the bottom edge as a sheet
   * instead of sitting centered. Phone callers pass it; desktop dialogs keep
   * the centered card.
   */
  sheet?: boolean;
}

const FOCUSABLE =
  'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';

/**
 * Open dialogs, in mount order. A HelpTip inside a dialog (ImportDialog,
 * the capture dialog) opens a second Dialog on top of the first, and both
 * listen on `window` keydown — without a stack, one Escape closes both
 * and the outer trap fights the inner one for Tab. Only the topmost
 * dialog answers the keyboard.
 */
const dialogStack: object[] = [];

/** Sequence for the history entries phone dialogs push (see below). */
let dialogHistorySeq = 0;

/**
 * History-entry ids of the dialogs currently mounted. A popstate landing on
 * an id that is NOT in here is the dialog-to-dialog race: dialog A closed by
 * button while dialog B opened in the same commit (backup import's password
 * → confirm), A's cleanup `history.back()` is async, so it executes AFTER B
 * pushed its entry and pops B's entry instead — landing on A's stale entry.
 * B must not read that as a back press aimed at it. Landing on a MOUNTED
 * dialog's id is the genuine stacked case (back from an inner dialog to the
 * outer one) and still closes.
 */
const mountedDialogIds = new Set<number>();

export function Dialog({
  labelledBy,
  onClose,
  children,
  className,
  locked = false,
  sheet = false,
}: DialogProps) {
  const t = useT();
  const contentRef = useRef<HTMLDivElement | null>(null);
  // This dialog's place in the stack (see dialogStack above).
  const stackTokenRef = useRef<object | null>(null);
  if (stackTokenRef.current === null) stackTokenRef.current = {};
  // Whatever had focus when the dialog opened gets it back on close.
  const triggerRef = useRef<HTMLElement | null>(null);

  // Latest props for the popstate listener, which is registered once.
  const lockedRef = useRef(locked);
  lockedRef.current = locked;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const close = useCallback(() => {
    // A locked dialog ignores its own close controls (G3): Escape and the
    // backdrop must not unmount a dialog while its write is in flight.
    if (locked) return;
    onClose();
  }, [locked, onClose]);

  // The opener is captured ONCE, on mount (G5). It used to live in the
  // `[close]` effect below, and `close` depends on `onClose` — which every
  // caller passes as a fresh inline closure. Each re-render (picking a file,
  // stepping to the next note, any AppShell re-render) re-ran the capture and
  // overwrote the stored opener with an element INSIDE the dialog, so focus
  // restoration pointed at the wrong thing or at nothing.
  //
  // Restored in the CLEANUP, not in `close` (G5): unmount is the one moment
  // every close path shares — Escape, backdrop, `×`, Cancel, Done — including
  // the explicit buttons that call `onClose` directly and never went through
  // `close` at all, which used to leave `document.activeElement` on `<body>`.
  useEffect(() => {
    triggerRef.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const token = stackTokenRef.current as object;
    dialogStack.push(token);
    return () => {
      const at = dialogStack.indexOf(token);
      if (at >= 0) dialogStack.splice(at, 1);
      triggerRef.current?.focus();
    };
  }, []);

  // Move focus into the dialog when it opens, so a keyboard or switch user
  // starts on the first field or action instead of the page behind the scrim.
  useEffect(() => {
    const dialog = contentRef.current;
    if (!dialog) return;
    if (dialog.contains(document.activeElement)) return;
    const target =
      dialog.querySelector<HTMLElement>("[data-autofocus]") ??
      dialog.querySelector<HTMLElement>(FOCUSABLE);
    target?.focus();
  }, []);

  // A dialog whose content swaps stages in place (the phone reset's
  // confirm → erase) changes its heading id; the button that advanced the
  // stage unmounts with the old content and focus falls to <body>, outside
  // the trap. Follow the heading so keyboard/switch users land on the new
  // step, not behind the scrim.
  const firstLabelRef = useRef(true);
  useEffect(() => {
    if (firstLabelRef.current) {
      firstLabelRef.current = false;
      return;
    }
    document.getElementById(labelledBy)?.focus?.();
    const dialog = contentRef.current;
    if (dialog && !dialog.contains(document.activeElement)) {
      dialog.querySelector<HTMLElement>("[data-autofocus]")?.focus();
      if (!dialog.contains(document.activeElement)) dialog.focus();
    }
  }, [labelledBy]);

  // Android back closes the top dialog first. The phone shell's history is
  // the back stack (MobileShell), and a dialog that pushes no entry is
  // invisible to it: back popped the screen under the sheet, losing edits,
  // and a locked dialog's lock could be walked around. So on the phone
  // (the shell's `purpleMemoMobile` marker is in history.state) each dialog
  // pushes a duplicate entry tagged with its own id — the FAB menu's shape.
  // Back pops that entry: an unlocked top dialog closes, a locked one
  // re-pushes its entry and stays. Closing by button consumes the entry in
  // the cleanup, but only while it is still on top: if a navigation already
  // pushed above it, the entry is left as a harmless duplicate of its route.
  // Desktop history carries no marker, so desktop dialogs push nothing.
  useEffect(() => {
    const state = history.state as Record<string, unknown> | null;
    if (state?.purpleMemoMobile !== true) return;
    const id = ++dialogHistorySeq;
    mountedDialogIds.add(id);
    history.pushState({ ...state, purpleMemoDialog: id }, "");
    let consumed = false;
    const onPop = (event: PopStateEvent) => {
      if (dialogStack[dialogStack.length - 1] !== stackTokenRef.current) {
        return;
      }
      const landed = (event.state as Record<string, unknown> | null)
        ?.purpleMemoDialog;
      // Landed back on this dialog's own entry (an inner dialog consumed
      // its entry), or our entry is still on top (a stray pop): not a back
      // press aimed at this dialog.
      if (landed === id) return;
      if (typeof landed === "number" && !mountedDialogIds.has(landed)) {
        // The dialog-to-dialog race (see mountedDialogIds): a previous
        // dialog's async cleanup back popped THIS entry and landed on its
        // stale one. Re-push ours and stay open — no back press happened.
        const current = history.state as Record<string, unknown> | null;
        history.pushState({ ...current, purpleMemoDialog: id }, "");
        return;
      }
      if (
        (history.state as Record<string, unknown> | null)?.purpleMemoDialog ===
        id
      ) {
        return;
      }
      consumed = true;
      if (lockedRef.current) {
        // Locked: re-trap the back press. The dialog stays until its own
        // success path closes it.
        const current = history.state as Record<string, unknown> | null;
        history.pushState({ ...current, purpleMemoDialog: id }, "");
        consumed = false;
        return;
      }
      onCloseRef.current();
    };
    window.addEventListener("popstate", onPop);
    return () => {
      mountedDialogIds.delete(id);
      window.removeEventListener("popstate", onPop);
      if (
        !consumed &&
        (history.state as Record<string, unknown> | null)?.purpleMemoDialog ===
          id
      ) {
        history.back();
      }
    };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // A dialog under another one stays quiet: the topmost owns Escape
      // and the Tab trap (see dialogStack above).
      if (dialogStack[dialogStack.length - 1] !== stackTokenRef.current) {
        return;
      }
      if (e.key === "Escape") {
        close();
        return;
      }
      if (e.key !== "Tab") return;
      const dialog = contentRef.current;
      if (!dialog) return;
      const stops = Array.from(
        dialog.querySelectorAll<HTMLElement>(FOCUSABLE),
      ).filter((el) => !el.hasAttribute("disabled"));
      const first = stops[0];
      const last = stops[stops.length - 1];
      if (!first || !last) {
        // Nothing focusable left INSIDE the dialog (G5): every control may be
        // disabled — CSV Import does exactly that while its batch runs.
        // `aria-modal` promises focus cannot leave, so hold it on the
        // container itself rather than letting Tab walk out into the page
        // behind. (`el.hasAttribute("disabled")` above already ignores the
        // container's own `tabIndex={-1}`.)
        e.preventDefault();
        if (!dialog.contains(document.activeElement)) {
          dialog.focus();
        }
        return;
      }
      // Focus that has left the dialog entirely comes back before anything is
      // allowed to wrap (review P3-33). Clicking non-focusable text inside the
      // modal moves `activeElement` to `body`, so neither of the wraps below
      // matched and Tab walked straight out into the page behind — which is
      // the one thing `aria-modal` promises cannot happen. Check containment
      // FIRST rather than only comparing against the two ends.
      if (!dialog.contains(document.activeElement)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
        return;
      }
      if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      } else if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      }
    };

    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [close]);

  // Portalled to <body>: pages render inside `.app-main`, whose fade-in
  // animation creates a stacking context — a backdrop rendered in place
  // sits UNDER the sidebar (z-index 10) no matter its own z-index, so at
  // small window sizes the dialog slid behind the rail and was cut off.
  return createPortal(
    <div className={sheet ? "modal-backdrop modal-sheet" : "modal-backdrop"}>
      {/* A real button, so "click outside to close" is keyboard reachable. */}
      <button
        type="button"
        className="modal-dismiss"
        aria-label={t("common.closeDialog")}
        onClick={close}
      />
      <div
        className={`modal-content animate-scale-in${className ? ` ${className}` : ""}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={labelledBy}
        // Focusable only programmatically (never a Tab stop), so the trap
        // above can hold focus here when the dialog has no enabled control
        // left (G5).
        tabIndex={-1}
        ref={contentRef}
      >
        {children}
      </div>
    </div>,
    document.body,
  );
}
