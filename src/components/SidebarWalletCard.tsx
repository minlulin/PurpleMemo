// The desktop sidebar's wallet card: Actual In Hand Money, total first, then
// the first few wallets. It reads the same `listWalletBalances` rows and the
// same `walletMoneySummary` total as Budget → Manage, so the two cannot drift.
//
// The budget module is imported on mount, not at shell startup (audit M7):
// the lock screen must not parse the budget repository before it is needed.

import { useEffect, useRef, useState } from "react";
import { driver } from "../data/boot.ts";
import { onBudgetChanged } from "../lib/budgetEvents.ts";
import { sidebarWalletView } from "../lib/sidebarWallet.ts";
import type { WalletMoneyRow } from "../lib/walletMoney.ts";
import { SidebarWalletCardView } from "./sidebarWalletView.ts";

interface BudgetRepo {
  listWalletBalances(): Promise<WalletMoneyRow[]>;
}

let repoPromise: Promise<BudgetRepo> | null = null;

function budgetRepo(): Promise<BudgetRepo> {
  repoPromise ??= import("../lib/budget.ts")
    .then(({ createBudgetRepo }) => createBudgetRepo(driver))
    .catch((error: unknown) => {
      // A failed chunk load must not poison every later refresh.
      repoPromise = null;
      throw error;
    });
  return repoPromise;
}

export function SidebarWalletCard({
  refreshToken,
}: {
  /** F5/Ctrl+R remounts the page; the card re-reads with it. */
  refreshToken: number;
}) {
  const [rows, setRows] = useState<WalletMoneyRow[] | null>(null);
  const [failed, setFailed] = useState(false);
  const loadSeq = useRef(0);

  useEffect(() => {
    // The token is the trigger; reading it here keeps the dependency honest.
    void refreshToken;
    let live = true;
    const load = async () => {
      const seq = ++loadSeq.current;
      try {
        const repo = await budgetRepo();
        const next = await repo.listWalletBalances();
        if (!live || seq !== loadSeq.current) return;
        setRows(next);
        setFailed(false);
      } catch {
        if (!live || seq !== loadSeq.current) return;
        setFailed(true);
      }
    };
    void load();
    const stop = onBudgetChanged(() => void load());
    return () => {
      live = false;
      stop();
    };
  }, [refreshToken]);

  return <SidebarWalletCardView view={sidebarWalletView(rows, { failed })} />;
}
