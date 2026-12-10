// The one announcement rule for the two markdown editors.
//
// Both previews used to be live regions (`aria-live="polite"`), and the
// preview re-renders on every keystroke, so a screen reader read the whole
// document again for each letter typed. The word count and the "unsaved"
// badge had the same problem. The preview is now a plain region, and only a
// short settled message is announced: the count and the unsaved state, after
// the typing stops.
//
// The delay is the point. Announcing "42 words" at every keystroke would be
// the same noise in a smaller place, so the message changes only once the
// text has been quiet for `ANNOUNCE_DELAY_MS`.

import { useEffect, useState } from "react";

/** How long the editors wait after the last keystroke before announcing. */
export const ANNOUNCE_DELAY_MS = 800;

/**
 * The message to show in a live region: it follows `message`, but only after
 * `delay` ms with no further change.
 *
 * The returned value starts empty, so a page that loads quietly announces
 * nothing. The effect compares against the settled value and returns early
 * when they match, so an unchanged message never re-announces.
 */
export function useSettledMessage(
  message: string,
  delay: number = ANNOUNCE_DELAY_MS,
): string {
  const [settled, setSettled] = useState("");
  useEffect(() => {
    if (message === settled) return;
    const timer = setTimeout(() => setSettled(message), delay);
    return () => clearTimeout(timer);
  }, [message, delay, settled]);
  return settled;
}
