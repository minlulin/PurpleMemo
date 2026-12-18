// The phone Budget screen's rules, kept out of the React tree so they can be
// pinned by tests.
//
// The phone Budget screen creates, edits and deletes entries and transfers
// money through the shared ledger repo. These helpers describe the numbers
// that surface shows and when its forms may submit. Wallets and categories are
// definitions, not entries: the phone's Manage panel creates, renames and
// deletes them through the same repo the desktop uses.

import { parseMMK } from "./money.ts";

/**
 * The amount field text for an existing ledger entry, in whole MMK where the
 * stored amount is whole (the way the money inputs are typed), keeping cents
 * only when the row actually carries them so an edit never rounds money away.
 */
export function amountInputText(cents: number): string {
  const major = cents / 100;
  return Number.isInteger(major) ? String(major) : major.toFixed(2);
}

/**
 * The recorded balance: the sum of the wallet balances the records produce.
 *
 * Each wallet's own figure is the repo's: schema v20 made it the opening
 * balance the wallet was counted at, plus entries and transfers. This is only
 * the sum across wallets, and still a plain sum with no fallback — the F9
 * decision says the Dashboard may only show what the records say. No wallets
 * at all sums to 0, and the screen then shows its guided empty state instead
 * of a figure, because a wallet list that does not exist is not a balance of
 * zero.
 */
export function recordedBalanceCents(
  balances: { balanceCents: number }[],
): number {
  return balances.reduce((sum, wallet) => sum + wallet.balanceCents, 0);
}

export interface EntryFormState {
  amountCents: number | null;
  walletId: number | null;
  categoryId: number | null;
}

/**
 * True when a ledger entry may be saved: a positive amount and real wallet and
 * category rows. The ids are the ones the form read from the database, so an
 * entry can never reference a wallet or category that does not exist.
 */
export function entryFormReady(state: EntryFormState): boolean {
  return (
    state.amountCents !== null &&
    state.amountCents > 0 &&
    state.walletId !== null &&
    state.categoryId !== null
  );
}

export interface WalletDraft {
  name: string;
  /** Opening balance as typed (MMK); blank means zero. */
  openingRaw: string;
}

export type WalletDraftProblem = "name" | "amount";

/**
 * Why the new-wallet form cannot submit yet, or `null`. Mirrors the desktop
 * Manage form: a name that trims to nothing is refused, and an opening balance
 * that is not blank must parse as MMK (blank means zero).
 */
export function walletDraftProblem(
  draft: WalletDraft,
): WalletDraftProblem | null {
  if (draft.name.trim() === "") return "name";
  if (draft.openingRaw.trim() !== "" && parseMMK(draft.openingRaw) === null) {
    return "amount";
  }
  return null;
}
