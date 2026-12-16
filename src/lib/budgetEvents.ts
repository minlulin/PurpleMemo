// "The money may have changed" — the sidebar wallet card subscribes, so a
// budget write redraws it without a page reload.
//
// A module-level listener set rather than a DOM event: the same code runs in
// the desktop webview and the phone's, and tests import it without a document.
// A listener that throws does not stop the others; one broken subscriber must
// not cost the card its refresh.

type Listener = () => void;

const listeners = new Set<Listener>();

/** Subscribe; the returned function unsubscribes. */
export function onBudgetChanged(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Tell the sidebar that a wallet, entry, transfer or sync changed money. */
export function notifyBudgetChanged(): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // Best-effort by design: a failed refresh leaves the last numbers on
      // screen, which the next change or page refresh replaces.
    }
  }
}
