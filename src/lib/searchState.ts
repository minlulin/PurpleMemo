// Search results arrive with a plain-word state label from the contract
// ("Archived", "Done", "Paid", "Closed"). The UI translates it at render so
// Burmese users never see an English word in a result row.

import type { MessageKey } from "./i18n.ts";

const STATE_KEYS: Record<string, MessageKey> = {
  Archived: "search.state.archived",
  Done: "search.state.done",
  Paid: "search.state.paid",
  Closed: "search.state.closed",
};

/** The message key for a contract state label, or null for an unknown one. */
export function searchStateKey(state: string | null): MessageKey | null {
  if (state === null) return null;
  return STATE_KEYS[state] ?? null;
}
