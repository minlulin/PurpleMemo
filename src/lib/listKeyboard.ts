// The pure half of list keyboard navigation (Session 2 shortcuts): which
// key means what, where the cursor lands, and when a keystroke is typing
// rather than a shortcut. The React half — the listener, the scroll, the
// confirm bar — is `components/ListKeyboard.tsx`; everything decidable
// without a DOM lives here so `node --test` can pin it.

export type ListKeyAction = "down" | "up" | "open" | "toggle" | "delete";

export interface ListKeyModifiers {
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

/**
 * Map a keydown to a list action, or `null` when it is not one.
 *
 * No modifier may ride along. Ctrl/Cmd chords belong to the shell
 * (Ctrl+J is nobody's list key), Alt chords to the OS, and Shift changes
 * the meaning of two of these keys outright: Shift+J is a capital letter
 * being typed somewhere the typing guard cannot see, and Shift+Delete is
 * the permanent-delete chord other apps use — this app's Delete always
 * asks first and moves to Trash, so the shifted form must do nothing
 * rather than something stronger.
 */
export function listKeyAction(
  key: string,
  modifiers: ListKeyModifiers,
): ListKeyAction | null {
  if (
    modifiers.ctrlKey ||
    modifiers.metaKey ||
    modifiers.altKey ||
    modifiers.shiftKey
  ) {
    return null;
  }
  switch (key) {
    case "ArrowDown":
    case "j":
      return "down";
    case "ArrowUp":
    case "k":
      return "up";
    case "Enter":
      return "open";
    case " ":
      return "toggle";
    case "Delete":
      return "delete";
    default:
      return null;
  }
}

/**
 * Whether a keystroke landed in a field, where list keys are text.
 * The same four shapes the shell's typing guard names (App.tsx `onKey`),
 * stated once here for the list listener.
 */
export function isTypingTarget(
  tagName: string | undefined,
  isContentEditable: boolean | undefined,
): boolean {
  return (
    tagName === "INPUT" ||
    tagName === "TEXTAREA" ||
    tagName === "SELECT" ||
    isContentEditable === true
  );
}

/**
 * Where the cursor goes on a move. No cursor yet (or a cursor whose row
 * left the list): Down lands on the first row, Up on the last — the
 * nearest end to where the eye already is. At either end the cursor
 * stays; it never wraps, because wrapping from the last row to the
 * first reads as the list jumping for no reason.
 */
export function moveListCursor(
  ids: readonly number[],
  cursorId: number | null,
  delta: 1 | -1,
): number | null {
  if (ids.length === 0) return null;
  const index = cursorId === null ? -1 : ids.indexOf(cursorId);
  if (index === -1)
    return delta === 1 ? (ids[0] ?? null) : (ids.at(-1) ?? null);
  const next = Math.min(ids.length - 1, Math.max(0, index + delta));
  return ids[next] ?? null;
}

/**
 * Keep the cursor on a real row when the list changes under it — a row
 * deleted, a task completed out of the open list, a search narrowed.
 * The cursor keeps its place by index (clamped to the new end), so
 * working down a list with Space or Delete never loses the spot; it
 * only clears when there is nothing left to point at. A cursor that was
 * never in the previous list is not resurrected into the new one.
 */
export function reconcileListCursor(
  ids: readonly number[],
  cursorId: number | null,
  previousIds: readonly number[],
): number | null {
  if (cursorId === null || ids.includes(cursorId)) return cursorId;
  if (ids.length === 0) return null;
  const oldIndex = previousIds.indexOf(cursorId);
  if (oldIndex === -1) return null;
  return ids[Math.min(oldIndex, ids.length - 1)] ?? null;
}
