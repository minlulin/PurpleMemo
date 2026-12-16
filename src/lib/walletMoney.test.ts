import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  WALLET_CARD_LIMIT,
  type WalletMoneyRow,
  walletMoneySummary,
} from "./walletMoney.ts";

function row(id: number, balanceCents: number): WalletMoneyRow {
  return { id, name: `Wallet ${id}`, balanceCents };
}

test("walletMoneySummary totals every wallet and caps only the rows", () => {
  const rows = [
    row(1, 1_000),
    row(2, 2_000),
    row(3, 3_000),
    row(4, 4_000),
    row(5, 5_000),
  ];
  const summary = walletMoneySummary(rows);
  assert.equal(summary.totalCents, 15_000, "the hidden wallet still counts");
  assert.equal(summary.rows.length, WALLET_CARD_LIMIT);
  assert.deepEqual(
    summary.rows.map((wallet) => wallet.id),
    [1, 2, 3, 4],
    "rows keep the caller's order",
  );
  assert.equal(summary.hiddenCount, 1);
});

test("walletMoneySummary keeps every row when the list is short", () => {
  const rows = [row(1, 1_000), row(2, 2_500)];
  const summary = walletMoneySummary(rows);
  assert.equal(summary.totalCents, 3_500);
  assert.deepEqual(summary.rows, rows);
  assert.equal(summary.hiddenCount, 0);
});

test("walletMoneySummary of no wallets is zero", () => {
  const summary = walletMoneySummary([]);
  assert.equal(summary.totalCents, 0);
  assert.deepEqual(summary.rows, []);
  assert.equal(summary.hiddenCount, 0);
});

test("Budget Manage uses the shared total, not a second sum", () => {
  const page = readFileSync(
    new URL("../pages/BudgetPage.tsx", import.meta.url),
    "utf8",
  );
  assert.match(page, /walletMoneySummary\(balances\)\.totalCents/);
  assert.doesNotMatch(page, /balances\.reduce/);
});
