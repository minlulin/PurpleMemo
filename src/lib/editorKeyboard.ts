// The pure half of the editor shortcuts (Session 3): which chord means
// what, and what a wrap or a link insert does to the text and the cursor.
// The React half — the listener, the guards, putting the cursor back — is
// `components/EditorKeyboard.tsx`; everything decidable without a DOM
// lives here so `node --test` can pin it, the same split as
// `lib/listKeyboard.ts`.

export type EditorKeyAction = "save" | "preview" | "link" | "bold" | "italic";

export interface EditorKeyModifiers {
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

/**
 * Map a keydown to an editor action, or `null` when it is not one.
 *
 * Ctrl and Cmd are both accepted (`||`, never `&&` — the Ctrl+Shift+M
 * lesson), Alt disqualifies (Alt chords belong to the OS), and Shift is
 * required exactly where the binding names it and nowhere else. That
 * exactness is what keeps the neighbours apart:
 *   - Ctrl+Shift+L inserts a link; Ctrl+L alone is the shell's lock, so
 *     the link chord must never read as lock, nor lock as link.
 *   - Ctrl+S saves; Ctrl+Shift+S is the shell's sync.
 *   - Ctrl+B is bold; Ctrl+Shift+B is the shell's backup.
 * A shifted S or B reaching this mapper is the shell's keystroke passing
 * by, and it must fall through untouched.
 */
export function editorKeyAction(
  key: string,
  modifiers: EditorKeyModifiers,
): EditorKeyAction | null {
  if (!(modifiers.ctrlKey || modifiers.metaKey) || modifiers.altKey) {
    return null;
  }
  switch (key.toLowerCase()) {
    case "s":
      return modifiers.shiftKey ? null : "save";
    case "p":
      return modifiers.shiftKey ? null : "preview";
    case "l":
      return modifiers.shiftKey ? "link" : null;
    case "b":
      return modifiers.shiftKey ? null : "bold";
    case "i":
      return modifiers.shiftKey ? null : "italic";
    default:
      return null;
  }
}

/** The text after an edit, and where the selection sits inside it. */
export interface EditorTextEdit {
  text: string;
  selectionStart: number;
  selectionEnd: number;
}

/**
 * A selection clamped into the text and put in order, so a stale or
 * reversed range can never slice the string into nonsense. A missing
 * range (the field reported none) reads as the end of the text.
 */
function orderedRange(
  text: string,
  start: number | null,
  end: number | null,
): { start: number; end: number } {
  const clamp = (value: number | null) =>
    Math.min(text.length, Math.max(0, value ?? text.length));
  const a = clamp(start);
  const b = clamp(end);
  return a <= b ? { start: a, end: b } : { start: b, end: a };
}

/**
 * Wrap the selection in a markdown marker (`**` for bold, `*` for
 * italic), keeping the selection on the words themselves so the writer
 * sees what changed and can keep typing over it. With no selection the
 * pair is inserted and the cursor lands between the markers, ready for
 * the words. Plain text only — the preview's markdown does the rest,
 * and pressing the chord again wraps again rather than unwrapping: the
 * binding was asked to wrap, and guessing at an unwrap could eat
 * markers the writer typed on purpose.
 */
export function wrapEditorSelection(
  text: string,
  start: number | null,
  end: number | null,
  marker: string,
): EditorTextEdit {
  const range = orderedRange(text, start, end);
  const chosen = text.slice(range.start, range.end);
  return {
    text:
      text.slice(0, range.start) +
      marker +
      chosen +
      marker +
      text.slice(range.end),
    selectionStart: range.start + marker.length,
    selectionEnd: range.end + marker.length,
  };
}

/**
 * Insert a wiki link at the cursor: `[[]]` with the cursor between the
 * brackets, ready for the note's name. A selection becomes the name —
 * `[[chosen words]]`, still selected — because linking the words already
 * written is the same gesture. Plain text only; the existing link
 * parsing resolves it in the preview.
 */
export function insertEditorWikiLink(
  text: string,
  start: number | null,
  end: number | null,
): EditorTextEdit {
  const range = orderedRange(text, start, end);
  const chosen = text.slice(range.start, range.end);
  return {
    text: `${text.slice(0, range.start)}[[${chosen}]]${text.slice(range.end)}`,
    selectionStart: range.start + 2,
    selectionEnd: range.end + 2,
  };
}
