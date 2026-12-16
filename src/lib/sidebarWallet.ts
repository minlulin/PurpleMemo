// The sidebar wallet card's states, kept as a value so the no-wallet,
// one-wallet, several-wallet and collapsed cases can be tested without a
// browser or a database.

import { type WalletMoneyRow, walletMoneySummary } from "./walletMoney.ts";

export type SidebarWalletState =
  | "hidden"
  | "loading"
  | "empty"
  | "ready"
  | "error";

export interface SidebarWalletView {
  state: SidebarWalletState;
  totalCents: number;
  rows: WalletMoneyRow[];
  hiddenCount: number;
}

export interface SidebarWalletOptions {
  /** The rail has no room for amounts; the card is not drawn at all. */
  collapsed?: boolean;
  /** The read failed and there is no earlier answer to keep showing. */
  failed?: boolean;
  /** Override the row cap; the total always counts every wallet. */
  limit?: number;
}

/**
 * One card state from the rows the repository returned.
 *
 * `null` means "not read yet"; `failed` turns that into the error state. A
 * later failed refresh with rows already on screen keeps those rows, because
 * stale money is more useful than a blank card.
 */
export function sidebarWalletView(
  rows: readonly WalletMoneyRow[] | null,
  options: SidebarWalletOptions = {},
): SidebarWalletView {
  if (options.collapsed === true) {
    return { state: "hidden", totalCents: 0, rows: [], hiddenCount: 0 };
  }
  if (rows === null) {
    return {
      state: options.failed === true ? "error" : "loading",
      totalCents: 0,
      rows: [],
      hiddenCount: 0,
    };
  }
  const summary = walletMoneySummary(rows, options.limit);
  return {
    state: rows.length === 0 ? "empty" : "ready",
    ...summary,
  };
}
