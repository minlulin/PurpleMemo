// The phone's Budget screen: wallets, actual in hand money, day browsing with
// entry edit/delete, the month report, transfers, and the entry composer.

import { useCallback, useEffect, useMemo, useState } from "react";
import { budgetRepo } from "../../data/app.ts";
import {
  type DayEntry,
  type MonthDisplay,
  monthSummaryDisplay,
  targetStatuses,
  type WalletEntryRow,
} from "../../lib/budget.ts";
import { onBudgetChanged } from "../../lib/budgetEvents.ts";
import { shiftYearMonth, todayLocal, yearMonthOf } from "../../lib/dates.ts";
import { errText } from "../../lib/errors.ts";
import { formatDate } from "../../lib/format.ts";
import { monthLabel } from "../../lib/journal.ts";
import { createLoadGuard } from "../../lib/loads.ts";
import { amountInputText, entryFormReady } from "../../lib/mobileBudget.ts";
import { shiftISODate } from "../../lib/mobileHabits.ts";
import { formatMMK, parseMMK } from "../../lib/money.ts";
import type {
  ExpenseCategoryRow,
  IncomeCategoryRow,
  TransferRow,
  WalletRow,
} from "../../lib/types.ts";
import { walletMoneySummary } from "../../lib/walletMoney.ts";
import { ConfirmButton } from "../ConfirmButton.tsx";
import { Dialog } from "../Dialog.tsx";
import { EmptyState } from "../EmptyState.tsx";
import { HelpTip } from "../HelpTip.tsx";
import { QuickAddChips, useQuickAdd } from "../QuickAddChips.tsx";
import { useToast } from "../Toast.tsx";
import { useLocale, useT } from "../useTranslation.ts";
import { BudgetManageDialog } from "./budgetManage.tsx";
import {
  LoadingMessage,
  LoadMessage,
  SaveMessage,
  useLoad,
} from "./common.tsx";

import { MobileScreen } from "./ui.tsx";
/**
 * The Budget tab: actual in hand money, the month report, day browsing with
 * entry edit/delete, transfers between wallets, and every wallet with its
 * recorded balance. All money logic stays in the shared budget repository.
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
      transfers,
    ] = await Promise.all([
      budgetRepo.listWallets(),
      budgetRepo.listWalletBalances(),
      budgetRepo.listIncomeCategories(),
      budgetRepo.listExpenseCategories(),
      budgetRepo.listTargets(),
      budgetRepo.monthlySummary(month),
      budgetRepo.monthlySummary(shiftYearMonth(month, -1)),
      budgetRepo.listTransfers(),
    ]);
    return {
      wallets,
      balances,
      incomeCategories,
      expenseCategories,
      targets,
      thisMonth,
      prevMonth,
      transfers,
    };
  }, []);
  const { data, failed, loading, reload } = useLoad(load);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [entries, setEntries] = useState<WalletEntryRow[]>([]);
  const [manageOpen, setManageOpen] = useState(false);
  const [selectedDate, setSelectedDate] = useState(() => todayLocal());
  const [dayEntries, setDayEntries] = useState<DayEntry[]>([]);
  // Null until a day read lands: a header of 0 / 0 before that (or after a
  // failed read) states a false zero for the day.
  const [dayTotals, setDayTotals] = useState<{
    incomeCents: number;
    expenseCents: number;
  } | null>(null);
  const [editingEntry, setEditingEntry] = useState<DayEntry | null>(null);
  const [dayFailed, setDayFailed] = useState(false);
  /** A delete that failed — a write error, never the day load's banner. */
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [dayLoading, setDayLoading] = useState(false);
  /** Only the newest day read may install its rows (date flips race). */
  const dayGuard = useMemo(() => createLoadGuard(), []);
  const [monthFailed, setMonthFailed] = useState(false);
  const [entriesFailed, setEntriesFailed] = useState(false);
  const [entriesLoading, setEntriesLoading] = useState(false);
  const [displayMonth, setDisplayMonth] = useState(() =>
    yearMonthOf(todayLocal()),
  );
  const [monthDisplay, setMonthDisplay] = useState<MonthDisplay | null>(null);
  // Bumped after every ledger write, so the month report and an expanded
  // wallet re-read even though neither the month nor the selected wallet moved.
  const [refreshVersion, setRefreshVersion] = useState(0);

  const wallets = data?.wallets ?? [];
  const balances = data?.balances ?? [];
  const balanceById = new Map(
    balances.map((wallet) => [wallet.id, wallet.balanceCents]),
  );
  const walletNames = new Map(
    wallets.map((wallet) => [wallet.id, wallet.name]),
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
  const money = walletMoneySummary(balances);
  // Each plan as the month measures it: the plan (with rollover) and what is
  // still needed. Read-only on the phone — editing a plan is the desktop's.
  const plans = targetStatuses(
    data?.targets ?? [],
    data?.thisMonth.expenseByCategory ?? [],
    data?.prevMonth.expenseByCategory ?? [],
    yearMonthOf(todayLocal()),
  );

  /**
   * The one day-read state machine. `reset` (a date switch, or Try again
   * after a failure) starts clean: yesterday's rows and totals are never
   * shown as this day's while the read is in flight. A same-day refresh
   * keeps the rows and totals on screen until the read lands — success
   * clears the failure, failure nulls the totals instead of stating 0 / 0.
   * Never throws: every caller can simply `void` it.
   */
  const loadDay = useCallback(
    async (date: string, reset = false) => {
      const token = dayGuard.begin();
      if (reset) {
        setDayEntries([]);
        setDayTotals(null);
        setDayFailed(false);
        setDayLoading(true);
      }
      try {
        const [rows, totals] = await Promise.all([
          budgetRepo.listDayEntries(date),
          budgetRepo.dayTotals(date),
        ]);
        if (!dayGuard.isCurrent(token)) return;
        setDayEntries(rows);
        setDayTotals(totals);
        setDayFailed(false);
      } catch {
        if (!dayGuard.isCurrent(token)) return;
        setDayEntries([]);
        setDayTotals(null);
        setDayFailed(true);
      } finally {
        if (dayGuard.isCurrent(token)) setDayLoading(false);
      }
    },
    [dayGuard],
  );

  useEffect(() => {
    void loadDay(selectedDate, true);
  }, [selectedDate, loadDay]);

  useEffect(() => {
    void refreshVersion; // the counter is the reason this effect re-reads
    let cancelled = false;
    setMonthFailed(false);
    Promise.all([
      budgetRepo.monthlySummary(displayMonth),
      budgetRepo.listIncomeCategories(),
      budgetRepo.listExpenseCategories(),
    ])
      .then(([summary, incomeCategories, expenseCategories]) => {
        if (cancelled) return;
        setMonthDisplay(
          monthSummaryDisplay(summary, incomeCategories, expenseCategories),
        );
        setMonthFailed(false);
      })
      .catch(() => {
        if (!cancelled) {
          setMonthDisplay(null);
          setMonthFailed(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [displayMonth, refreshVersion]);

  useEffect(() => {
    void refreshVersion; // the counter is the reason this effect re-reads
    setEntriesFailed(false);
    if (selectedId === null) {
      setEntries([]);
      setEntriesLoading(false);
      return;
    }
    let cancelled = false;
    setEntries([]);
    setEntriesLoading(true);
    budgetRepo
      .listWalletEntries(selectedId)
      .then((rows) => {
        if (!cancelled) setEntries(rows);
      })
      .catch(() => {
        if (!cancelled) {
          setEntries([]);
          setEntriesFailed(true);
        }
      })
      .finally(() => {
        if (!cancelled) setEntriesLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedId, refreshVersion]);

  const refreshAll = useCallback(async () => {
    setRefreshVersion((version) => version + 1);
    reload();
    await loadDay(selectedDate);
  }, [loadDay, reload, selectedDate]);

  // Another surface can write money while this screen is mounted — for
  // example, the Undo toast after adding an expense deletes it here after the
  // compose screen closes. Repository writes announce themselves, so re-read
  // the month, wallets and day when one lands.
  useEffect(() => {
    const stop = onBudgetChanged(() => void refreshAll());
    return stop;
  }, [refreshAll]);

  const removeEntry = async (entry: DayEntry) => {
    setDeleteError(null);
    try {
      if (entry.kind === "income") {
        await budgetRepo.deleteIncomeEntry(entry.id);
      } else {
        await budgetRepo.deleteExpenseEntry(entry.id);
      }
      if (
        editingEntry !== null &&
        editingEntry.id === entry.id &&
        editingEntry.kind === entry.kind
      ) {
        setEditingEntry(null);
      }
    } catch (error) {
      setDeleteError(errText(error));
    }
  };

  return (
    <MobileScreen>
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
        <HelpTip text={t("mobile.budget.appendOnly")} />
      </div>
      <LoadingMessage loading={loading && data === null} />
      <LoadMessage failed={failed} onRetry={reload} />
      {data !== null ? (
        <div className="mobile-card">
          <span className="mobile-card-meta">{t("shell.walletCardTitle")}</span>
          <span className="mobile-card-title">
            {formatMMK(money.totalCents, locale)}
          </span>
        </div>
      ) : null}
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
      {data !== null ? (
        <div className="mobile-quick">
          <h2 className="mobile-section-title">{t("budget.month.title")}</h2>
          <div className="mobile-actions mobile-nav-row">
            <button
              type="button"
              className="btn btn-ghost"
              aria-label={t("month.previous")}
              onClick={() => setDisplayMonth((m) => shiftYearMonth(m, -1))}
            >
              {t("month.previous")}
            </button>
            <span className="mobile-card-title">
              {monthLabel(displayMonth, t)}
            </span>
            <button
              type="button"
              className="btn btn-ghost"
              aria-label={t("month.next")}
              onClick={() => setDisplayMonth((m) => shiftYearMonth(m, 1))}
            >
              {t("month.next")}
            </button>
          </div>
          {monthFailed ? (
            <div className="mobile-error" role="alert">
              <p>{t("mobile.budget.monthFailed")}</p>
              <button
                type="button"
                className="btn"
                onClick={() => setRefreshVersion((version) => version + 1)}
              >
                {t("common.tryAgain")}
              </button>
            </div>
          ) : null}
          {monthDisplay !== null ? (
            <div className="mobile-card">
              <span className="mobile-wallet-line">
                <span className="mobile-card-meta">{t("budget.income")}</span>
                <span className="mobile-card-title">
                  {formatMMK(monthDisplay.incomeCents, locale)}
                </span>
              </span>
              <span className="mobile-wallet-line">
                <span className="mobile-card-meta">{t("budget.expense")}</span>
                <span className="mobile-card-title">
                  {formatMMK(monthDisplay.expenseCents, locale)}
                </span>
              </span>
              <span className="mobile-wallet-line">
                <span className="mobile-card-meta">{t("budget.net")}</span>
                <span className="mobile-card-title">
                  {formatMMK(monthDisplay.netCents, locale)}
                </span>
              </span>
              <span className="mobile-card-meta">
                {t("budget.expensesByCategory")}
              </span>
              {monthDisplay.expenseRows.length === 0 ? (
                <p className="muted">{t("budget.noExpenses")}</p>
              ) : (
                monthDisplay.expenseRows.map((row) => (
                  <span
                    key={`expense-${row.categoryId}`}
                    className="mobile-wallet-line"
                  >
                    <span className="mobile-row-meta">{row.name}</span>
                    <span>{formatMMK(row.totalCents, locale)}</span>
                  </span>
                ))
              )}
              <span className="mobile-card-meta">
                {t("budget.incomeByCategory")}
              </span>
              {monthDisplay.incomeRows.length === 0 ? (
                <p className="muted">{t("budget.noIncome")}</p>
              ) : (
                monthDisplay.incomeRows.map((row) => (
                  <span
                    key={`income-${row.categoryId}`}
                    className="mobile-wallet-line"
                  >
                    <span className="mobile-row-meta">{row.name}</span>
                    <span>{formatMMK(row.totalCents, locale)}</span>
                  </span>
                ))
              )}
            </div>
          ) : null}
        </div>
      ) : null}
      {data !== null ? (
        <div className="mobile-quick">
          <h2 className="mobile-section-title">{t("budget.entries.title")}</h2>
          <div className="mobile-actions">
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => setSelectedDate((d) => shiftISODate(d, -1))}
            >
              {t("budget.previousDay")}
            </button>
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => setSelectedDate((d) => shiftISODate(d, 1))}
            >
              {t("budget.nextDay")}
            </button>
            {selectedDate !== todayLocal() ? (
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => setSelectedDate(todayLocal())}
              >
                {t("budget.today")}
              </button>
            ) : null}
          </div>
          <p className="mobile-card-meta">
            {t("budget.entriesFor", {
              date: formatDate(locale, selectedDate),
            })}
          </p>
          {dayTotals !== null ? (
            <>
              <span className="mobile-wallet-line">
                <span className="mobile-row-meta">{t("budget.income")}</span>
                <span>{formatMMK(dayTotals.incomeCents, locale)}</span>
              </span>
              <span className="mobile-wallet-line">
                <span className="mobile-row-meta">{t("budget.expense")}</span>
                <span>{formatMMK(dayTotals.expenseCents, locale)}</span>
              </span>
            </>
          ) : null}
          {deleteError !== null ? (
            <p className="mobile-error" role="alert">
              {deleteError}
            </p>
          ) : null}
          {dayFailed ? (
            <div className="mobile-error" role="alert">
              <p>{t("mobile.budget.dayFailed")}</p>
              <button
                type="button"
                className="btn"
                onClick={() => void loadDay(selectedDate, true)}
              >
                {t("common.tryAgain")}
              </button>
            </div>
          ) : dayLoading ? (
            <p className="muted" role="status">
              {t("common.loading")}
            </p>
          ) : dayEntries.length === 0 ? (
            <p className="muted">{t("budget.noTransactions")}</p>
          ) : (
            <ul
              className="mobile-list"
              aria-label={t("budget.transactionsOn", {
                date: formatDate(locale, selectedDate),
              })}
            >
              {dayEntries.map((entry) => (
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
                        {" · "}
                        {walletNames.get(entry.wallet_id) ?? ""}
                      </span>
                      {entry.note.trim() !== "" ? (
                        <span className="mobile-row-meta">{entry.note}</span>
                      ) : null}
                    </span>
                    <span className="mobile-card-title">
                      {formatMMK(entry.amount_cents, locale)}
                    </span>
                  </span>
                  <span className="row-actions">
                    <button
                      type="button"
                      className="btn btn-ghost"
                      onClick={() => setEditingEntry(entry)}
                    >
                      {t("budget.edit")}
                    </button>
                    <ConfirmButton
                      className="btn btn-ghost"
                      what={t("budget.deleteEntryWhat", {
                        kind:
                          entry.kind === "income"
                            ? t("budget.income")
                            : t("budget.expense"),
                      })}
                      onConfirm={() => removeEntry(entry)}
                    >
                      {t("common.delete")}
                    </ConfirmButton>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
      {data !== null ? (
        <TransferSection
          wallets={wallets}
          expenseCategories={data.expenseCategories}
          transfers={data.transfers}
          walletNames={walletNames}
        />
      ) : null}
      {plans.length > 0 ? (
        <div className="mobile-quick">
          <h2 className="mobile-section-title">
            {t("mobile.budget.plansHeading")}
          </h2>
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
      {wallets.length > 0 ? (
        <h2 className="mobile-section-title">
          {t("mobile.budget.walletsAria")}
        </h2>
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
          <h2 className="mobile-section-title">
            {t("mobile.budget.entriesHeading")}
          </h2>
          {entriesFailed ? (
            <div className="mobile-error" role="alert">
              <p>{t("mobile.budget.entriesFailed")}</p>
              <button
                type="button"
                className="btn"
                onClick={() => setRefreshVersion((version) => version + 1)}
              >
                {t("common.tryAgain")}
              </button>
            </div>
          ) : entriesLoading ? (
            <p className="muted" role="status">
              {t("common.loading")}
            </p>
          ) : entries.length === 0 ? (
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
        <BudgetManageDialog onClose={() => setManageOpen(false)} />
      ) : null}
      {editingEntry !== null && data !== null ? (
        <EntryEditDialog
          entry={editingEntry}
          wallets={wallets}
          incomeCategories={data.incomeCategories}
          expenseCategories={data.expenseCategories}
          onClose={() => setEditingEntry(null)}
          onSaved={() => setEditingEntry(null)}
        />
      ) : null}
    </MobileScreen>
  );
}

/** Edit one day entry over the shared update wrapper for its kind. */
function EntryEditDialog({
  entry,
  wallets,
  incomeCategories,
  expenseCategories,
  onClose,
  onSaved,
}: {
  entry: DayEntry;
  wallets: WalletRow[];
  incomeCategories: IncomeCategoryRow[];
  expenseCategories: ExpenseCategoryRow[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const t = useT();
  const [amount, setAmount] = useState(amountInputText(entry.amount_cents));
  const [walletId, setWalletId] = useState(entry.wallet_id);
  const [categoryId, setCategoryId] = useState(entry.category_id);
  const [entryDate, setEntryDate] = useState(entry.entry_date);
  const [note, setNote] = useState(entry.note);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const categories =
    entry.kind === "income" ? incomeCategories : expenseCategories;
  const amountCents = parseMMK(amount);
  const ready =
    entryFormReady({
      amountCents,
      walletId,
      categoryId,
    }) && entryDate !== "";

  const save = async () => {
    if (!ready || saving || amountCents === null) return;
    setSaving(true);
    setError(null);
    try {
      const fields = {
        amountCents,
        walletId,
        categoryId,
        entryDate,
        note: note.trim(),
      };
      if (entry.kind === "income") {
        await budgetRepo.updateIncomeEntry(entry.id, fields);
      } else {
        await budgetRepo.updateExpenseEntry(entry.id, fields);
      }
      onSaved();
    } catch (e) {
      setError(errText(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      sheet
      labelledBy="mobile-entry-edit-title"
      onClose={onClose}
      locked={saving}
    >
      <h2 className="editor-title" id="mobile-entry-edit-title">
        {t("budget.editTransaction")}
      </h2>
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
            disabled={saving}
            aria-invalid={amount.trim() !== "" && !ready}
            onChange={(event) => setAmount(event.currentTarget.value)}
          />
        </label>
        <label className="mobile-field">
          <span>{t("mobile.entry.walletLabel")}</span>
          <select
            className="input"
            value={String(walletId)}
            disabled={saving}
            onChange={(event) => setWalletId(Number(event.currentTarget.value))}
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
            value={String(categoryId)}
            disabled={saving}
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
        <label className="mobile-field">
          <span>{t("mobile.entry.dateLabel")}</span>
          <input
            className="input"
            type="date"
            value={entryDate}
            disabled={saving}
            onChange={(event) => setEntryDate(event.currentTarget.value)}
          />
        </label>
        <label className="mobile-field">
          <span>{t("mobile.entry.noteLabel")}</span>
          <input
            className="input"
            type="text"
            value={note}
            disabled={saving}
            onChange={(event) => setNote(event.currentTarget.value)}
          />
        </label>
        {error !== null ? (
          <p className="mobile-error" role="alert">
            {error}
          </p>
        ) : null}
        <div className="row-actions">
          <button
            type="button"
            className="btn btn-ghost"
            disabled={saving}
            onClick={onClose}
          >
            {t("common.cancel")}
          </button>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={saving || !ready}
          >
            {saving ? t("notes.saving") : t("budget.updateEntry")}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/** Move money between two wallets over the shared atomic transfer write. */
function TransferSection({
  wallets,
  expenseCategories,
  transfers,
  walletNames,
}: {
  wallets: WalletRow[];
  expenseCategories: ExpenseCategoryRow[];
  transfers: TransferRow[];
  walletNames: Map<number, string>;
}) {
  const t = useT();
  const locale = useLocale();
  const [fromId, setFromId] = useState<number | null>(null);
  const [toId, setToId] = useState<number | null>(null);
  const [amount, setAmount] = useState("");
  const [fee, setFee] = useState("");
  const [feeCategoryId, setFeeCategoryId] = useState<number | null>(null);
  const [transferDate, setTransferDate] = useState(() => todayLocal());
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const move = async () => {
    if (busy) return;
    const amountCents = parseMMK(amount);
    const feeCents = fee.trim() === "" ? 0 : parseMMK(fee);
    if (
      fromId === null ||
      toId === null ||
      amountCents === null ||
      amountCents <= 0
    ) {
      setError(t("budget.transferIncomplete"));
      return;
    }
    if (feeCents === null || feeCents < 0) {
      setError(t("budget.invalidAmount"));
      return;
    }
    if (feeCents > 0 && feeCategoryId === null) {
      setError(t("budget.transferFeeNeedsCategory"));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await budgetRepo.createTransfer({
        fromWalletId: fromId,
        toWalletId: toId,
        amountCents,
        feeCents,
        feeCategoryId: feeCents > 0 ? feeCategoryId : null,
        transferDate: transferDate === "" ? todayLocal() : transferDate,
        note: note.trim(),
      });
      setAmount("");
      setFee("");
      setFeeCategoryId(null);
      setNote("");
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  if (wallets.length < 2) {
    return (
      <div className="mobile-quick">
        <h2 className="mobile-section-title">{t("budget.transfersHeading")}</h2>
        <p className="muted">{t("mobile.budget.noWallets")}</p>
      </div>
    );
  }
  return (
    <div className="mobile-quick">
      <h2 className="mobile-section-title">{t("budget.transfersHeading")}</h2>
      {error !== null ? (
        <p className="mobile-error" role="alert">
          {error}
        </p>
      ) : null}
      <form
        className="mobile-form"
        onSubmit={(event) => {
          event.preventDefault();
          void move();
        }}
      >
        <label className="mobile-field">
          <span>{t("budget.transferFromAria")}</span>
          <select
            className="input"
            value={fromId === null ? "" : String(fromId)}
            disabled={busy}
            onChange={(event) =>
              setFromId(
                event.currentTarget.value === ""
                  ? null
                  : Number(event.currentTarget.value),
              )
            }
          >
            <option value="">{t("budget.transferFrom")}</option>
            {wallets.map((wallet) => (
              <option key={wallet.id} value={wallet.id}>
                {wallet.name}
              </option>
            ))}
          </select>
        </label>
        <label className="mobile-field">
          <span>{t("budget.transferToAria")}</span>
          <select
            className="input"
            value={toId === null ? "" : String(toId)}
            disabled={busy}
            onChange={(event) =>
              setToId(
                event.currentTarget.value === ""
                  ? null
                  : Number(event.currentTarget.value),
              )
            }
          >
            <option value="">{t("budget.transferTo")}</option>
            {wallets.map((wallet) => (
              <option key={wallet.id} value={wallet.id}>
                {wallet.name}
              </option>
            ))}
          </select>
        </label>
        <label className="mobile-field">
          <span>{t("budget.transferAmount")}</span>
          <input
            className="input"
            type="text"
            inputMode="decimal"
            value={amount}
            disabled={busy}
            onChange={(event) => setAmount(event.currentTarget.value)}
          />
        </label>
        <label className="mobile-field">
          <span>{t("budget.transferFee")}</span>
          <input
            className="input"
            type="text"
            inputMode="decimal"
            value={fee}
            disabled={busy}
            onChange={(event) => setFee(event.currentTarget.value)}
          />
        </label>
        {fee.trim() !== "" && fee.trim() !== "0" ? (
          <label className="mobile-field">
            <span>{t("budget.transferFeeCategoryAria")}</span>
            <select
              className="input"
              value={feeCategoryId === null ? "" : String(feeCategoryId)}
              disabled={busy}
              onChange={(event) =>
                setFeeCategoryId(
                  event.currentTarget.value === ""
                    ? null
                    : Number(event.currentTarget.value),
                )
              }
            >
              <option value="">{t("budget.transferFeeCategory")}</option>
              {expenseCategories.map((category) => (
                <option key={category.id} value={category.id}>
                  {category.name}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        <label className="mobile-field">
          <span>{t("budget.transferDateAria")}</span>
          <input
            className="input"
            type="date"
            value={transferDate}
            disabled={busy}
            onChange={(event) => setTransferDate(event.currentTarget.value)}
          />
        </label>
        <label className="mobile-field">
          <span>{t("mobile.entry.noteLabel")}</span>
          <input
            className="input"
            type="text"
            value={note}
            disabled={busy}
            onChange={(event) => setNote(event.currentTarget.value)}
          />
        </label>
        <div className="mobile-actions">
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy ? t("notes.saving") : t("budget.addTransfer")}
          </button>
        </div>
      </form>
      {transfers.length === 0 ? (
        <p className="muted">{t("budget.noTransfers")}</p>
      ) : (
        <ul className="mobile-list" aria-label={t("budget.transfersHeading")}>
          {transfers.map((transfer) => (
            <li key={transfer.id} className="mobile-card">
              <span className="mobile-wallet-line">
                <span className="mobile-card-title">
                  {walletNames.get(transfer.from_wallet_id) ?? ""}
                  {" → "}
                  {walletNames.get(transfer.to_wallet_id) ?? ""}
                </span>
                <span className="mobile-card-title">
                  {formatMMK(transfer.amount_cents, locale)}
                </span>
              </span>
              <span className="mobile-card-meta">
                {formatDate(locale, transfer.transfer_date)}
                {transfer.fee_cents > 0
                  ? ` · ${t("budget.transferFeeLine", {
                      amount: formatMMK(transfer.fee_cents, locale),
                    })}`
                  : ""}
                {transfer.note.trim() !== "" ? ` — ${transfer.note}` : ""}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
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
  const { data, failed, loading, reload } = useLoad(load);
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
    <MobileScreen>
      <LoadingMessage loading={loading && data === null} />
      <LoadMessage failed={failed} onRetry={reload} />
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
        <SaveMessage failed={saveFailed} />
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
          <HelpTip text={t("mobile.budget.appendOnly")} />
        </div>
      </form>
      {manageOpen ? (
        <BudgetManageDialog
          onClose={() => setManageOpen(false)}
          onChanged={reload}
        />
      ) : null}
    </MobileScreen>
  );
}
