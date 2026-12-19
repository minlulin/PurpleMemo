// The phone's Manage dialog: wallets and categories, through the same budget
// repo methods the desktop's Manage view calls. Entries themselves are edited
// and deleted on the Budget screen; these are definitions, and their delete
// rules (refuse while an entry uses the row) are the repo's.

import { useCallback, useRef, useState } from "react";
import { budgetRepo } from "../../data/app.ts";
import { cleanName } from "../../lib/budget.ts";
import { errText } from "../../lib/errors.ts";
import { walletDraftProblem } from "../../lib/mobileBudget.ts";
import { parseMMK } from "../../lib/money.ts";
import type { WalletKind } from "../../lib/types.ts";
import { ConfirmButton } from "../ConfirmButton.tsx";
import { Dialog } from "../Dialog.tsx";
import { useT } from "../useTranslation.ts";
import { LoadingMessage, LoadMessage, useLoad } from "./common.tsx";

const WALLET_KINDS: WalletKind[] = ["cash", "mobile", "bank", "other"];

const KIND_LABEL_KEYS = {
  cash: "budget.kind.cash",
  mobile: "budget.kind.mobile",
  bank: "budget.kind.bank",
  other: "budget.kind.other",
} as const;

type EditTarget = { table: "wallet" | "expense" | "income"; id: number };

/**
 * Create, rename and delete wallets, expense categories and income categories.
 *
 * Opened from the Budget tab and from the entry form's empty states, so a phone
 * with no wallet or category can make one without going to the desktop. Every
 * write goes through the shared budget repo and the lists reload after it.
 */
export function BudgetManageDialog({
  onClose,
  onChanged,
}: {
  onClose: () => void;
  onChanged?: () => void;
}) {
  const t = useT();
  const load = useCallback(async () => {
    const [wallets, expenseCategories, incomeCategories] = await Promise.all([
      budgetRepo.listWallets(),
      budgetRepo.listExpenseCategories(),
      budgetRepo.listIncomeCategories(),
    ]);
    return { wallets, expenseCategories, incomeCategories };
  }, []);
  const { data, failed, loading, reload } = useLoad(load);
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);
  const [editing, setEditing] = useState<EditTarget | null>(null);
  const [editName, setEditName] = useState("");
  const [walletName, setWalletName] = useState("");
  const [walletKind, setWalletKind] = useState<WalletKind>("cash");
  const [walletOpening, setWalletOpening] = useState("");
  const [expenseName, setExpenseName] = useState("");
  const [incomeName, setIncomeName] = useState("");

  const wallets = data?.wallets ?? [];
  const expenseCategories = data?.expenseCategories ?? [];
  const incomeCategories = data?.incomeCategories ?? [];

  const run = async (work: () => Promise<void>, done?: () => void) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setError(null);
    try {
      await work();
      done?.();
      reload();
      onChanged?.();
    } catch (e) {
      setError(errText(e));
    } finally {
      busyRef.current = false;
    }
  };

  const addWallet = () => {
    const problem = walletDraftProblem({
      name: walletName,
      openingRaw: walletOpening,
    });
    if (problem === "amount") {
      setError(t("budget.invalidAmount"));
      return;
    }
    const name = cleanName(walletName);
    if (name === null) return;
    const opening =
      walletOpening.trim() === "" ? 0 : (parseMMK(walletOpening) ?? 0);
    void run(
      async () => {
        await budgetRepo.createWallet(name, walletKind, opening);
      },
      () => {
        setWalletName("");
        setWalletOpening("");
      },
    );
  };

  const addCategory = (kind: "expense" | "income") => {
    const raw = kind === "expense" ? expenseName : incomeName;
    const name = cleanName(raw);
    if (name === null) return;
    void run(
      async () => {
        if (kind === "expense") {
          await budgetRepo.createExpenseCategory(name);
        } else {
          await budgetRepo.createIncomeCategory(name);
        }
      },
      () => {
        if (kind === "expense") setExpenseName("");
        else setIncomeName("");
      },
    );
  };

  const startRename = (target: EditTarget, name: string) => {
    setError(null);
    setEditing(target);
    setEditName(name);
  };

  const saveRename = (target: EditTarget) => {
    const name = cleanName(editName);
    if (name === null) return;
    void run(
      async () => {
        if (target.table === "wallet") {
          await budgetRepo.renameWallet(target.id, name);
        } else if (target.table === "expense") {
          await budgetRepo.renameExpenseCategory(target.id, name);
        } else {
          await budgetRepo.renameIncomeCategory(target.id, name);
        }
      },
      () => setEditing(null),
    );
  };

  const deleteRow = async (target: EditTarget) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setError(null);
    try {
      if (target.table === "wallet") {
        await budgetRepo.deleteWallet(target.id);
      } else if (target.table === "expense") {
        await budgetRepo.deleteExpenseCategory(target.id);
      } else {
        await budgetRepo.deleteIncomeCategory(target.id);
      }
      if (editing?.table === target.table && editing.id === target.id) {
        setEditing(null);
      }
      reload();
      onChanged?.();
    } catch (e) {
      setError(errText(e));
    } finally {
      busyRef.current = false;
    }
  };

  const rowActions = (target: EditTarget, name: string, kindLabel: string) => (
    <div className="row-actions">
      <button
        type="button"
        className="btn btn-ghost"
        onClick={() => startRename(target, name)}
      >
        {t("budget.rename")}
      </button>
      <ConfirmButton
        className="btn btn-ghost"
        what={t("budget.deleteWhat", { kind: kindLabel, name })}
        onConfirm={() => deleteRow(target)}
      >
        {t("common.delete")}
      </ConfirmButton>
    </div>
  );

  const editRow = (target: EditTarget, kindLabel: string) => (
    <form
      className="mobile-form"
      onSubmit={(event) => {
        event.preventDefault();
        saveRename(target);
      }}
    >
      <input
        className="input"
        type="text"
        value={editName}
        aria-label={t("budget.renameAria", { kind: kindLabel, id: target.id })}
        onChange={(event) => setEditName(event.currentTarget.value)}
      />
      <div className="row-actions">
        <button
          type="button"
          className="btn btn-ghost"
          onClick={() => setEditing(null)}
        >
          {t("common.cancel")}
        </button>
        <button type="submit" className="btn btn-primary">
          {t("budget.saveName")}
        </button>
      </div>
    </form>
  );

  const isEditing = (table: EditTarget["table"], id: number) =>
    editing !== null && editing.table === table && editing.id === id;

  return (
    <Dialog sheet labelledBy="mobile-manage-title" onClose={onClose}>
      <h2 className="editor-title" id="mobile-manage-title">
        {t("budget.manage.title")}
      </h2>
      <LoadingMessage loading={loading && data === null} />
      <LoadMessage failed={failed} onRetry={reload} />
      {error !== null ? (
        <p className="mobile-error" role="alert">
          {error}
        </p>
      ) : null}

      <h2 className="mobile-section-title">{t("budget.walletsHeading")}</h2>
      {data !== null && wallets.length === 0 ? (
        <p className="muted">{t("budget.noWallets")}</p>
      ) : null}
      <ul className="mobile-list" aria-label={t("budget.walletsHeading")}>
        {wallets.map((wallet) => (
          <li key={wallet.id} className="mobile-card">
            {isEditing("wallet", wallet.id) ? (
              editRow(
                { table: "wallet", id: wallet.id },
                t("budget.kind.wallet"),
              )
            ) : (
              <>
                <span className="mobile-wallet-line">
                  <span className="mobile-card-title">{wallet.name}</span>
                  <span className="mobile-row-meta">
                    {t(KIND_LABEL_KEYS[wallet.kind])}
                  </span>
                </span>
                {rowActions(
                  { table: "wallet", id: wallet.id },
                  wallet.name,
                  t("budget.kind.wallet"),
                )}
              </>
            )}
          </li>
        ))}
      </ul>
      <form
        className="mobile-form"
        onSubmit={(event) => {
          event.preventDefault();
          addWallet();
        }}
      >
        <label className="mobile-field">
          <span>{t("budget.addWallet")}</span>
          <input
            className="input"
            type="text"
            value={walletName}
            placeholder={t("budget.walletNamePlaceholder")}
            aria-label={t("budget.newWalletAria")}
            onChange={(event) => setWalletName(event.currentTarget.value)}
          />
        </label>
        <label className="mobile-field">
          <span>{t("budget.walletKindAria")}</span>
          <select
            className="input"
            value={walletKind}
            aria-label={t("budget.walletKindAria")}
            onChange={(event) =>
              setWalletKind(event.currentTarget.value as WalletKind)
            }
          >
            {WALLET_KINDS.map((kind) => (
              <option key={kind} value={kind}>
                {t(KIND_LABEL_KEYS[kind])}
              </option>
            ))}
          </select>
        </label>
        <label className="mobile-field">
          <span>{t("budget.openingBalance")}</span>
          <input
            className="input"
            type="text"
            inputMode="decimal"
            value={walletOpening}
            aria-label={t("budget.openingBalanceAria")}
            onChange={(event) => setWalletOpening(event.currentTarget.value)}
          />
        </label>
        <div className="mobile-actions">
          <button type="submit" className="btn btn-primary">
            {t("budget.addWallet")}
          </button>
        </div>
      </form>

      <h2 className="mobile-section-title">{t("budget.expenseCategories")}</h2>
      {data !== null && expenseCategories.length === 0 ? (
        <p className="muted">{t("budget.noExpenseCategories")}</p>
      ) : null}
      <ul className="mobile-list" aria-label={t("budget.expenseCategories")}>
        {expenseCategories.map((category) => (
          <li key={category.id} className="mobile-card">
            {isEditing("expense", category.id) ? (
              editRow(
                { table: "expense", id: category.id },
                t("budget.kind.expense"),
              )
            ) : (
              <>
                <span className="mobile-card-title">{category.name}</span>
                {rowActions(
                  { table: "expense", id: category.id },
                  category.name,
                  t("budget.kind.expense"),
                )}
              </>
            )}
          </li>
        ))}
      </ul>
      <form
        className="mobile-form"
        onSubmit={(event) => {
          event.preventDefault();
          addCategory("expense");
        }}
      >
        <input
          className="input"
          type="text"
          value={expenseName}
          placeholder={t("budget.newExpenseCategoryPlaceholder")}
          aria-label={t("budget.newExpenseCategoryAria")}
          onChange={(event) => setExpenseName(event.currentTarget.value)}
        />
        <div className="mobile-actions">
          <button type="submit" className="btn btn-primary">
            {t("budget.addCategory")}
          </button>
        </div>
      </form>

      <h2 className="mobile-section-title">{t("budget.incomeCategories")}</h2>
      {data !== null && incomeCategories.length === 0 ? (
        <p className="muted">{t("budget.noIncomeCategories")}</p>
      ) : null}
      <ul className="mobile-list" aria-label={t("budget.incomeCategories")}>
        {incomeCategories.map((category) => (
          <li key={category.id} className="mobile-card">
            {isEditing("income", category.id) ? (
              editRow(
                { table: "income", id: category.id },
                t("budget.kind.income"),
              )
            ) : (
              <>
                <span className="mobile-card-title">{category.name}</span>
                {rowActions(
                  { table: "income", id: category.id },
                  category.name,
                  t("budget.kind.income"),
                )}
              </>
            )}
          </li>
        ))}
      </ul>
      <form
        className="mobile-form"
        onSubmit={(event) => {
          event.preventDefault();
          addCategory("income");
        }}
      >
        <input
          className="input"
          type="text"
          value={incomeName}
          placeholder={t("budget.newIncomeCategoryPlaceholder")}
          aria-label={t("budget.newIncomeCategoryAria")}
          onChange={(event) => setIncomeName(event.currentTarget.value)}
        />
        <div className="mobile-actions">
          <button type="submit" className="btn btn-primary">
            {t("budget.addCategory")}
          </button>
        </div>
      </form>

      <div className="row-actions">
        <button type="button" className="btn" onClick={onClose}>
          {t("common.close")}
        </button>
      </div>
    </Dialog>
  );
}
