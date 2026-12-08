// "The day may have changed — redraw the home screen."
//
// The home screen's Today panel is a summary the app publishes from the plan the
// Dashboard already built (`android-widgets.ts`). A sync from the desktop can
// change that plan while the Dashboard is not the screen in front of the user,
// so the phone needs a way to ask for a fresh publish without knowing how one is
// built. This is the seam: the pairing card says "something changed", the
// Dashboard — which holds the plan — answers by publishing.
//
// A one-line event bus rather than a prop chain, for the same reason
// `waterEvents.ts` exists: the writer and the builder are in different screens
// and neither should learn about the other.

const listeners = new Set<() => void>();

/**
 * Ask whoever holds today's plan to publish the widget mirror again.
 *
 * A listener that throws does not stop the others: one broken subscriber must
 * not cost every other panel its refresh.
 */
export function requestWidgetRefresh(): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // Best-effort by design: a refresh that failed leaves the panel showing
      // the last summary, which the next Dashboard load replaces anyway.
    }
  }
}

/** Subscribe; returns the unsubscribe function prints (`useEffect` shape). */
export function onWidgetRefreshNeeded(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
