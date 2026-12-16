// The sidebar card's markup, built with `createElement` so plain `node --test`
// can render every state with `renderToString` (this project has no React
// testing library, and a `.test.tsx` neither matches the test glob nor loads
// under plain node).

import { createElement, type ReactNode } from "react";
import { formatMMK } from "../lib/money.ts";
import type { SidebarWalletView } from "../lib/sidebarWallet.ts";
import { useT } from "./useTranslation.ts";

export function SidebarWalletCardView({ view }: { view: SidebarWalletView }) {
  const t = useT();
  if (view.state === "hidden") return null;

  const children: ReactNode[] = [
    createElement(
      "span",
      { className: "sidebar-wallet-title", key: "title" },
      t("shell.walletCardTitle"),
    ),
  ];

  if (view.state === "loading") {
    children.push(
      createElement(
        "span",
        { className: "visually-hidden", role: "status", key: "loading" },
        t("common.loading"),
      ),
      createElement("span", {
        className: "skeleton skeleton-text",
        key: "bar-1",
      }),
      createElement("span", {
        className: "skeleton skeleton-text is-short",
        key: "bar-2",
      }),
    );
  } else if (view.state === "error") {
    children.push(
      createElement(
        "p",
        { className: "sidebar-wallet-note", key: "error" },
        t("shell.walletCardError"),
      ),
    );
  } else {
    children.push(
      createElement(
        "span",
        { className: "sidebar-wallet-total figure", key: "total" },
        formatMMK(view.totalCents),
      ),
    );
    if (view.state === "empty") {
      children.push(
        createElement(
          "p",
          { className: "sidebar-wallet-note", key: "empty" },
          t("shell.walletCardEmpty"),
        ),
      );
    } else {
      children.push(
        createElement(
          "ul",
          { className: "sidebar-wallet-list", key: "list" },
          ...view.rows.map((row) =>
            createElement(
              "li",
              { className: "sidebar-wallet-row", key: row.id },
              createElement(
                "span",
                { className: "sidebar-wallet-name" },
                row.name,
              ),
              createElement(
                "span",
                { className: "sidebar-wallet-amount figure" },
                formatMMK(row.balanceCents),
              ),
            ),
          ),
        ),
      );
      if (view.hiddenCount > 0) {
        children.push(
          createElement(
            "span",
            { className: "sidebar-wallet-more", key: "more" },
            t("shell.walletCardMore", { count: view.hiddenCount }),
          ),
        );
      }
    }
  }

  return createElement(
    "section",
    { className: "sidebar-wallet", "aria-label": t("shell.walletCardTitle") },
    ...children,
  );
}
