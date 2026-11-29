// "A drink was logged" — the shell's reminder loop subscribes, so a new drink
// re-arms the next reminder at once instead of waiting for its next poll.
//
// A module-level listener set rather than a DOM event: the same code runs in
// the desktop webview and the phone's, and tests import it without a document.

type Listener = () => void;

const listeners = new Set<Listener>();

/** Subscribe; the returned function unsubscribes. */
export function onWaterChanged(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Tell the reminder loop that today's ledger changed. */
export function notifyWaterChanged(): void {
  for (const listener of listeners) listener();
}
