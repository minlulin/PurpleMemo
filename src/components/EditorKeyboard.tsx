// Keyboard shortcuts for the two writing pages (Session 3): Ctrl/Cmd+S
// saves, Ctrl/Cmd+P shows or hides the preview, Ctrl/Cmd+Shift+L inserts
// a [[link]], Ctrl/Cmd+B and Ctrl/Cmd+I wrap the chosen words in ** / *.
//
// One hook for Notes and Journal, so the guards cannot drift between
// them — the same shape as `ListKeyboard.tsx`, with the typing rule
// turned around: these chords exist FOR the moment of writing, so they
// fire while typing (the shell's typing guard returns before its own
// branches, which is also why Ctrl+Shift+L can never lock the app —
// the shell's lock demands no Shift, and this hook is the only handler
// the shifted chord reaches).
//
// The scope rules, stated once:
//   - only keystrokes inside the page root are ours (the Ctrl+E
//     precedent): the same chord on another page, or in a dialog that
//     took focus out of the page, belongs to whatever owns it there;
//   - a matched chord inside the page is always swallowed, even when
//     there is nothing to act on (no note open, a dialog up over the
//     page): left alone, Ctrl+S and Ctrl+P are the WebView's save-page
//     and print dialogs, and neither belongs in a notebook;
//   - while a dialog is open the editor is inert behind it — no saving
//     or editing under a question the writer has not answered yet. The
//     editor itself is a page, never a dialog, so there is no
//     editor-in-a-dialog case to serve: the pop-up reader is read-only
//     and keeps its own keys;
//   - the text chords (link, bold, italic) act only in the writing
//     field itself, marked `data-editor-text`: Ctrl+B in the title or
//     the tags must not sprinkle markers where markdown means nothing.
//     Save and preview act from anywhere on the page, title included.
//
// The pure decisions (which chord, what the edit does to the text) are
// `lib/editorKeyboard.ts`.

import { type RefObject, useEffect, useRef } from "react";
import {
  editorKeyAction,
  insertEditorWikiLink,
  wrapEditorSelection,
} from "../lib/editorKeyboard.ts";

interface EditorKeyboardOptions {
  /** The page root: keystrokes outside it are not this page's. */
  rootRef: RefObject<HTMLElement | null>;
  /** Whether an editor is actually open (a note chosen, the day loaded).
   *  While false the chords are still swallowed — see the header — but
   *  nothing acts. */
  enabled: boolean;
  /** Ctrl/Cmd+S: the page's own explicit save, the Save button's path. */
  onSave: () => void;
  /** Ctrl/Cmd+P: show or hide the preview beside the writing. */
  onTogglePreview: () => void;
  /** The writing field's new text after a link/bold/italic edit, through
   *  the page's single keystroke path (state, mirror, draft). */
  onEditContent: (text: string) => void;
}

export function useEditorKeyboard(options: EditorKeyboardOptions): void {
  const optionsRef = useRef(options);

  // The listener is bound once and reads the page as it stands now;
  // rebinding on every render would churn, and a stale closure would
  // save yesterday's text (the ListKeyboard arrangement).
  useEffect(() => {
    optionsRef.current = options;
  });

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const action = editorKeyAction(e.key, e);
      if (action === null) return;
      const page = optionsRef.current;
      const target = e.target as HTMLElement | null;
      if (target === null || !page.rootRef.current?.contains(target)) {
        return;
      }
      // Ours, and never the WebView's: no save-page dialog, no print
      // dialog, whatever happens next.
      e.preventDefault();
      // A dialog owns the keyboard while it is open; the editor does
      // not act behind it.
      if (document.querySelector("[role=dialog]") !== null) return;
      if (!page.enabled) return;
      if (action === "save") {
        page.onSave();
        return;
      }
      if (action === "preview") {
        page.onTogglePreview();
        return;
      }
      // The text chords need the writing field and its selection.
      if (
        !(target instanceof HTMLTextAreaElement) ||
        target.dataset.editorText === undefined
      ) {
        return;
      }
      const edit =
        action === "link"
          ? insertEditorWikiLink(
              target.value,
              target.selectionStart,
              target.selectionEnd,
            )
          : wrapEditorSelection(
              target.value,
              target.selectionStart,
              target.selectionEnd,
              action === "bold" ? "**" : "*",
            );
      page.onEditContent(edit.text);
      // The field is controlled, so the new text lands on the next
      // render and React would leave the cursor wherever the value
      // change puts it. Put the selection where the edit says, once
      // that render has happened — and only if the writer is still in
      // this field, so a fast click elsewhere is never yanked back.
      requestAnimationFrame(() => {
        if (document.activeElement === target) {
          target.setSelectionRange(edit.selectionStart, edit.selectionEnd);
        }
      });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}
