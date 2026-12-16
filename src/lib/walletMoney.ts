// The one wallet-money sum: every wallet's balance added up, plus the rows a
// small card may show. Budget → Manage and the sidebar card both read this, so
// the total on the rail cannot drift from the total on the page.

/** The fields the sum needs; a full `WalletBalanceRow` fits. */
export interface WalletMoneyRow {
  id: number;
  name: string;
  balanceCents: number;
}

/** How many wallet rows the sidebar card shows before it says "N more". */
export const WALLET_CARD_LIMIT = 4;

export interface WalletMoneySummary {
  /** Every wallet's balance, including rows the card does not show. */
  totalCents: number;
  /** The first `limit` wallets, in the order the caller supplied. */
  rows: WalletMoneyRow[];
  /** Wallets left out of `rows`. */
  hiddenCount: number;
}

/**
 * Total every wallet, but cap only the rows a caller draws.
 *
 * The cap is deliberately separate from the total: a card that shows four
 * wallets must still count the fifth, or its "Actual In Hand Money" would be
 * wrong. Rows keep the caller's order (Budget → Manage's wallet-id order), so
 * the card does not reshuffle itself as balances move.
 */
export function walletMoneySummary(
  rows: readonly WalletMoneyRow[],
  limit: number = WALLET_CARD_LIMIT,
): WalletMoneySummary {
  const totalCents = rows.reduce((sum, row) => sum + row.balanceCents, 0);
  const shown =
    limit >= rows.length ? [...rows] : rows.slice(0, Math.max(0, limit));
  return { totalCents, rows: shown, hiddenCount: rows.length - shown.length };
}
