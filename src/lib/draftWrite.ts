// A draft write that fails must not be silent (review #34).
//
// Draft persistence is best-effort by design: typing must never wait on the
// settings write, and the explicit Save reports its own errors. That leaves one
// bad failure mode — the writer types for ten minutes, the write fails every
// time, and nothing says so. One notice per session fixes it without turning a
// per-keystroke retry into a wall of toasts.

let noticed = false;

/** Test hook: the notice is once per session, so a test starts a session. */
export function resetDraftWriteNotice(): void {
  noticed = false;
}

/**
 * Report a failed draft write, at most once per session. `notify` builds the
 * message at the call site (it needs `t` and the toast), so this module stays
 * free of React and of the catalogue.
 */
export function draftWriteFailed(notify: () => void): void {
  if (noticed) return;
  noticed = true;
  notify();
}
