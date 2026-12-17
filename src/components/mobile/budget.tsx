// The phone's Budget screen (wallets and the append-only entries) and the
// entry composer it appends through.

import { useCallback, useEffect, useState } from "react";
import { budgetRepo } from "../../data/app.ts";
import { targetStatuses, type WalletEntryRow } from "../../lib/budget.ts";
import { shiftYearMonth, todayLocal, yearMonthOf } from "../../lib/dates.ts";
import { formatDate } from "../../lib/format.ts";
import { entryFormReady } from "../../lib/mobileBudget.ts";
import { formatMMK, parseMMK } from "../../lib/money.ts";
import { EmptyState } from "../EmptyState.tsx";
import { HelpTip } from "../HelpTip.tsx";
import { QuickAddChips, useQuickAdd } from "../QuickAddChips.tsx";
import { useToast } from "../Toast.tsx";
import { useLocale, useT } from "../useTranslation.ts";
import { BudgetManageDialog } from "./budgetManage.tsx";
import { LoadMessage, useLoad } from "./common.tsx";

/**
 * The Budget tab: every wallet with its recorded balance, and the entries of
 * the wallet that was tapped.
 *
 * Append-only (decision 4): the screen offers the two create forms and nothing
 * else. There is no edit or delete control anywhere on the mobile surface, and
 * the repo methods behind it (`createIncomeEntry` / `createExpenseEntry`) only
 * INSERT.
 */
export function BudgetScreen({
  onCompose,
}: {
  onCompose: (id: "income" | "expense") => void;
}) {
  const t = useT();
  const locale = useLocale();
  const load = useCallback(async () => {
    // This month and last month, so a plan with rollover can carry the
    // previous month's difference — the phone reads the plan, never writes it.
    const month = yearMonthOf(todayLocal());
    const [
      wallets,
      balances,
      incomeCategories,
      expenseCategories,
      targets,
      thisMonth,
      prevMonth,
    ] = await Promise.all([
      budgetRepo.listWallets(),
      budgetRepo.listWalletBalances(),
      budgetRepo.listIncomeCategories(),
      budgetRepo.listExpenseCategories(),
      budgetRepo.listTargets(),
      budgetRepo.monthlySummary(month),
      budgetRepo.monthlySummary(shiftYearMonth(month, -1)),
    ]);
    return {
      wallets,
      balances,
      incomeCategories,
      expenseCategories,
      targets,
      thisMonth,
      prevMonth,
    };
  }, []);
  const { data, failed, reload } = useLoad(load);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [entries, setEntries] = useState<WalletEntryRow[]>([]);
  const [manageOpen, setManageOpen] = useState(false);

  const wallets = data?.wallets ?? [];
  const balanceById = new Map(
    (data?.balances ?? []).map((wallet) => [wallet.id, wallet.balanceCents]),
  );
  // Income and expense categories are separate id spaces (the schema keeps
  // them in separate tables), so they need separate maps: merged by id, an
  // income entry could be labelled with an unrelated expense category.
  const incomeNames = new Map(
    (data?.incomeCategories ?? []).map((row) => [row.id, row.name]),
  );
  const expenseNames = new Map(
    (data?.expenseCategories ?? []).map((row) => [row.id, row.name]),
  );
  const selected = wallets.find((wallet) => wallet.id === selectedId) ?? null;
  // Each plan as the month measures it: the plan (with rollover) and what is
  // still needed. Read-only on the phone — editing a plan is the desktop's.
  const plans = targetStatuses(
    data?.targets ?? [],
    data?.thisMonth.expenseByCategory ?? [],
    data?.prevMonth.expenseByCategory ?? [],
    yearMonthOf(todayLocal()),
  );

  useEffect(() => {
    if (selectedId === null) {
      setEntries([]);
      return;
    }
    let cancelled = false;
    budgetRepo
      .listWalletEntries(selectedId)
      .then((rows) => {
        if (!cancelled) setEntries(rows);
      })
      .catch(() => {
        if (!cancelled) setEntries([]);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedId]);

  return (
    <section className="mobile-page">
      <div className="mobile-section-head">
        <p className="mobile-section-kicker">{t("nav.budget")}</p>
        <HelpTip text={t("mobile.budget.appendOnly")} />
      </div>
      <div className="mobile-actions">
        <button
          type="button"
          className="btn btn-primary"
          onClick={() => onCompose("income")}
        >
          {t("mobile.fab.income")}
        </button>
        <button
          type="button"
          className="btn"
          onClick={() => onCompose("expense")}
        >
          {t("mobile.fab.expense")}
        </button>
        <button
          type="button"
          className="btn"
          onClick={() => setManageOpen(true)}
        >
          {t("budget.view.manage")}
        </button>
      </div>
      <LoadMessage failed={failed} />
      {data !== null && wallets.length === 0 ? (
        <>
          <EmptyState>{t("mobile.budget.noWallets")}</EmptyState>
          <div className="mobile-actions">
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => setManageOpen(true)}
            >
              {t("budget.addWallet")}
            </button>
          </div>
        </>
      ) : null}
      {plans.length > 0 ? (
        <div className="mobile-quick">
          <p className="mobile-section-kicker">
            {t("mobile.budget.plansHeading")}
          </p>
          <ul
            className="mobile-list"
            aria-label={t("mobile.budget.plansHeading")}
          >
            {plans.map((plan) => (
              <li key={plan.categoryId} className="mobile-card">
                <span className="mobile-wallet-line">
                  <span className="mobile-card-title">
                    {expenseNames.get(plan.categoryId) ?? "—"}
                  </span>
                  <span className="mobile-card-title">
                    {formatMMK(plan.planCents, locale)}
                  </span>
                </span>
                <span className="mobile-card-meta">
                  {plan.neededCents >= 0
                    ? t("budget.targets.needed", {
                        amount: formatMMK(plan.neededCents, locale),
                      })
                    : t("budget.targets.over", {
                        amount: formatMMK(-plan.neededCents, locale),
                      })}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <ul className="mobile-list" aria-label={t("mobile.budget.walletsAria")}>
        {wallets.map((wallet) => {
          const isOpen = selected?.id === wallet.id;
          return (
            <li key={wallet.id}>
              <button
                type="button"
                className={
                  isOpen
                    ? "mobile-card mobile-card-btn is-open"
                    : "mobile-card mobile-card-btn"
                }
                aria-expanded={isOpen}
                onClick={() => setSelectedId(isOpen ? null : wallet.id)}
              >
                <span className="mobile-wallet-line">
                  <span className="mobile-card-title">{wallet.name}</span>
                  <span className="mobile-card-title">
                    {formatMMK(balanceById.get(wallet.id) ?? 0, locale)}
                  </span>
                </span>
                <span className="mobile-card-meta">
                  {isOpen
                    ? t("mobile.budget.hideEntries")
                    : t("mobile.budget.showEntries")}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      {selected !== null ? (
        <div className="mobile-quick">
          <p className="mobile-section-kicker">
            {t("mobile.budget.entriesHeading")}
          </p>
          {entries.length === 0 ? (
            <p className="muted">{t("mobile.budget.noEntries")}</p>
          ) : (
            <ul
              className="mobile-list"
              aria-label={t("mobile.budget.entriesAria")}
            >
              {entries.map((entry) => (
                <li key={`${entry.kind}-${entry.id}`} className="mobile-card">
                  <span className="mobile-wallet-line">
                    <span className="mobile-row-text">
                      <span>
                        {entry.kind === "income"
                          ? t("mobile.entry.kindIncome")
                          : t("mobile.entry.kindExpense")}
                        {" · "}
                        {(entry.kind === "income"
                          ? incomeNames
                          : expenseNames
                        ).get(entry.category_id) ?? ""}
                      </span>
                      {entry.note.trim() !== "" ? (
                        <span className="mobile-row-meta">{entry.note}</span>
                      ) : null}
                    </span>
                    <span className="mobile-card-title">
                      {formatMMK(entry.amount_cents, locale)}
                    </span>
                  </span>
                  <span className="mobile-card-meta">
                    {formatDate(locale, entry.entry_date)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
      <button
        type="button"
        className="mobile-link-btn"
        onClick={reload}
        hidden={!failed}
      >
        {t("common.tryAgain")}
      </button>
      {manageOpen ? (
        <BudgetManageDialog
          onClose={() => setManageOpen(false)}
          onChanged={reload}
        />
      ) : null}
    </section>
  );
}

/**
 * The create form for one ledger side, opened from the FAB or the Budget tab.
 *
 * The wallet and category lists come from the database. When either is empty
 * the form offers the Manage dialog to create one, and refuses to save — it
 * never invents a wallet, a category or a balance.
 */
export function EntryCompose({
  kind,
  onDone,
}: {
  kind: "income" | "expense";
  onDone: () => void;
}) {
  const t = useT();
  const load = useCallback(async () => {
    const [wallets, incomeCategories, expenseCategories] = await Promise.all([
      budgetRepo.listWallets(),
      budgetRepo.listIncomeCategories(),
      budgetRepo.listExpenseCategories(),
    ]);
    return { wallets, incomeCategories, expenseCategories };
  }, []);
  const { data, failed, reload } = useLoad(load);
  const [manageOpen, setManageOpen] = useState(false);
  const [amount, setAmount] = useState("");
  const [walletId, setWalletId] = useState<number | null>(null);
  const [categoryId, setCategoryId] = useState<number | null>(null);
  const [entryDate, setEntryDate] = useState(() => todayLocal());
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const toast = useToast();
  /** Only an amount is taken from the note line on this side of the form. */
  const quick = useQuickAdd(note, "expense");

  // A parsed amount prefills the field while it is still empty — never over
  // something already typed.
  useEffect(() => {
    if (kind !== "expense" || quick.amount === null) return;
    setAmount((current) =>
      current.trim() === "" ? String(quick.amount) : current,
    );
  }, [kind, quick.amount]);

  const wallets = data?.wallets ?? [];
  const categories =
    (kind === "income" ? data?.incomeCategories : data?.expenseCategories) ??
    [];
  const targetWallet = walletId ?? wallets[0]?.id ?? null;
  const targetCategory = categoryId ?? categories[0]?.id ?? null;
  const amountCents = parseMMK(amount);
  const ready = entryFormReady({
    amountCents,
    walletId: targetWallet,
    categoryId: targetCategory,
  });
  const amountProblem =
    amount.trim() !== "" && (amountCents === null || amountCents <= 0);

  const save = async () => {
    if (!ready || busy || targetWallet === null || targetCategory === null) {
      return;
    }
    setBusy(true);
    setSaveFailed(false);
    try {
      const input = {
        amountCents: amountCents ?? 0,
        categoryId: targetCategory,
        walletId: targetWallet,
        entryDate: entryDate === "" ? todayLocal() : entryDate,
        note: kind === "expense" ? quick.title.trim() : note.trim(),
      };
      if (kind === "income") {
        await budgetRepo.createIncomeEntry(input);
      } else {
        const id = await budgetRepo.createExpenseEntry(input);
        toast.success(t("budget.added"), {
          label: t("common.undo"),
          run: () => {
            void budgetRepo
              .deleteExpenseEntry(id)
              .catch(() => toast.error(t("common.somethingWentWrong")));
          },
        });
      }
      quick.reset();
      onDone();
    } catch {
      setSaveFailed(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="mobile-page">
      <div className="mobile-section-head">
        <p className="mobile-section-kicker">{t("nav.budget")}</p>
        <HelpTip text={t("mobile.budget.appendOnly")} />
      </div>
      <LoadMessage failed={failed} />
      {data !== null && wallets.length === 0 ? (
        <>
          <EmptyState>{t("mobile.entry.noWalletGuide")}</EmptyState>
          <div className="mobile-actions">
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => setManageOpen(true)}
            >
              {t("budget.addWallet")}
            </button>
          </div>
        </>
      ) : null}
      {data !== null && wallets.length > 0 && categories.length === 0 ? (
        <>
          <EmptyState>
            {t("mobile.entry.noCategoryGuide", {
              kind:
                kind === "income"
                  ? t("mobile.entry.kindIncome")
                  : t("mobile.entry.kindExpense"),
            })}
          </EmptyState>
          <div className="mobile-actions">
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => setManageOpen(true)}
            >
              {t("budget.addCategory")}
            </button>
          </div>
        </>
      ) : null}
      <form
        className="mobile-form"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <label className="mobile-field">
          <span>{t("mobile.entry.amountLabel")}</span>
          <input
            className="input"
            type="text"
            inputMode="decimal"
            value={amount}
            placeholder={t("mobile.entry.amountPlaceholder")}
            aria-invalid={amountProblem}
            onChange={(event) => setAmount(event.currentTarget.value)}
          />
        </label>
        {amountProblem ? (
          <p className="mobile-error" role="alert">
            {t("mobile.entry.invalidAmount")}
          </p>
        ) : null}
        {wallets.length > 0 && categories.length > 0 ? (
          <>
            <label className="mobile-field">
              <span>{t("mobile.entry.walletLabel")}</span>
              <select
                className="input"
                value={String(targetWallet ?? "")}
                onChange={(event) =>
                  setWalletId(Number(event.currentTarget.value))
                }
              >
                {wallets.map((wallet) => (
                  <option key={wallet.id} value={wallet.id}>
                    {wallet.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="mobile-field">
              <span>{t("mobile.entry.categoryLabel")}</span>
              <select
                className="input"
                value={String(targetCategory ?? "")}
                onChange={(event) =>
                  setCategoryId(Number(event.currentTarget.value))
                }
              >
                {categories.map((category) => (
                  <option key={category.id} value={category.id}>
                    {category.name}
                  </option>
                ))}
              </select>
            </label>
          </>
        ) : null}
        <label className="mobile-field">
          <span>{t("mobile.entry.dateLabel")}</span>
          <input
            className="input"
            type="date"
            value={entryDate}
            onChange={(event) => setEntryDate(event.currentTarget.value)}
          />
        </label>
        <label className="mobile-field">
          <span>{t("mobile.entry.noteLabel")}</span>
          <input
            className="input"
            type="text"
            value={note}
            placeholder={t("mobile.entry.notePlaceholder")}
            onChange={(event) => setNote(event.currentTarget.value)}
          />
          <QuickAddChips parts={quick.parts} onRemove={quick.dismiss} />
        </label>
        <LoadMessage failed={saveFailed} />
        <div className="mobile-actions">
          <button
            type="submit"
            className="btn btn-primary"
            disabled={busy || !ready}
          >
            {busy
              ? t("notes.saving")
              : kind === "income"
                ? t("mobile.entry.saveIncome")
                : t("mobile.entry.saveExpense")}
          </button>
        </div>
      </form>
      {manageOpen ? (
        <BudgetManageDialog
          onClose={() => setManageOpen(false)}
          onChanged={reload}
        />
      ) : null}
    </section>
  );
}
