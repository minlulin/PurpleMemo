import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { SidebarWalletCardView } from "../components/sidebarWalletView.ts";
import {
  type SidebarWalletOptions,
  sidebarWalletView,
} from "./sidebarWallet.ts";
import type { WalletMoneyRow } from "./walletMoney.ts";

function row(
  id: number,
  balanceCents: number,
  name = `Wallet ${id}`,
): WalletMoneyRow {
  return { id, name, balanceCents };
}

function render(
  rows: readonly WalletMoneyRow[] | null,
  options: SidebarWalletOptions = {},
): string {
  return renderToString(
    createElement(SidebarWalletCardView, {
      view: sidebarWalletView(rows, options),
    }),
  );
}

test("no wallets: total zero and a plain empty note", () => {
  const html = render([]);
  assert.match(html, /Actual In Hand Money/);
  assert.match(html, /0\.00/);
  assert.match(html, /No wallets yet/);
});

test("one wallet: its name and amount under the total", () => {
  const html = render([row(1, 150_000, "Cash")]);
  assert.match(html, /Cash/);
  assert.match(html, /1,500\.00/);
  assert.doesNotMatch(html, /more/);
});

test("several wallets: total counts all, rows cap, the rest are named", () => {
  const rows = [
    row(1, 1_000),
    row(2, 2_000),
    row(3, 3_000),
    row(4, 4_000),
    row(5, 5_000),
  ];
  const html = render(rows);
  assert.match(html, /150\.00/, "the total includes the fifth wallet");
  assert.match(html, /Wallet 4/);
  assert.doesNotMatch(html, /Wallet 5/);
  assert.match(html, /1 more/);
});

test("collapsed: the card renders nothing", () => {
  assert.equal(render([row(1, 1_000)], { collapsed: true }), "");
});

test("loading and failed reads have their own states", () => {
  assert.match(render(null), /Loading/);
  assert.match(render(null, { failed: true }), /Could not read money/);
});

test("the shell hides the card in the collapsed rail and at narrow widths", () => {
  const app = readFileSync(new URL("../App.tsx", import.meta.url), "utf8");
  const css = readFileSync(
    new URL("../styles/app.css", import.meta.url),
    "utf8",
  );
  assert.match(app, /!sidebarCollapsed \? \(\s*<SidebarWalletCard/);
  assert.match(
    css,
    /\.app-sidebar\.is-collapsed \.sidebar-wallet\s*\{[^}]*display:\s*none/,
  );
  assert.match(
    css,
    /@media \(max-width: 60rem\)[\s\S]*?\.sidebar-wallet\s*\{[^}]*display:\s*none/,
  );
});
