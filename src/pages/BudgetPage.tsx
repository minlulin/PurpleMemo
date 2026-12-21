// P3b Budget page: wallets, income/expense entries, categories,
// monthly/yearly views, expense limits + warnings, recurring payments.
// Talks only to the budget repo

import { useCallback, useEffect, useRef, useState } from "react";
import { ConfirmButton } from "../components/ConfirmButton.tsx";
import { EmptyState } from "../components/EmptyState.tsx";
import { HelpTip } from "../components/HelpTip.tsx";
import {
  IconBudget,
  IconCalendar,
  IconChevronLeft,
  IconChevronRight,
  IconWallet,
} from "../components/icons.tsx";
import { LoadErrorBanner } from "../components/LoadErrorBanner.tsx";
import { QuickAddChips, useQuickAdd } from "../components/QuickAddChips.tsx";
import { Skeleton } from "../components/Skeleton.tsx";
import { useToast } from "../components/Toast.tsx";
import {
  type Translate,
  useLocale,
  useT,
} from "../components/useTranslation.ts";
import { budgetRepo } from "../data/app.ts";
import {
  bestRule,
  cleanName,
  type DayEntry,
  type LimitStatus,
  limitDisplayRows,
  monthSummaryDisplay,
  prospectiveStatus,
  recurringDisplay,
  resolveEntryDate,
  type SplitPart,
  splitProblem,
  type WalletBalanceRow,
  yearDisplay,
} from "../lib/budget.ts";
import {
  addDays,
  shiftYearMonth,
  todayLocal,
  yearMonthOf,
} from "../lib/dates.ts";
import { errText } from "../lib/errors.ts";
import { formatDate } from "../lib/format.ts";
import type { MessageKey } from "../lib/i18n.ts";
import { monthLabel } from "../lib/journal.ts";
import {
  formatMMK,
  fromCents,
  isPartialAmount,
  parseMMK,
} from "../lib/money.ts";
import type {
  EntryRuleRow,
  EntrySplitRow,
  ExpenseCategoryRow,
  IncomeCategoryRow,
  RecurringFrequency,
  RecurringPaymentRow,
  ScheduleDayKind,
  ScheduleRow,
  TransferRow,
  WalletKind,
  WalletRow,
} from "../lib/types.ts";
import { walletMoneySummary } from "../lib/walletMoney.ts";
import { TargetsCard } from "./BudgetTargetsCard.tsx";

/** Monday-first, the order the `weekday.*` keys are declared in. */
const WEEKDAY_KEYS = [
  "weekday.mon",
  "weekday.tue",
  "weekday.wed",
  "weekday.thu",
  "weekday.fri",
  "weekday.sat",
  "weekday.sun",
] as const;

type BudgetView =
  | "entries"
  | "month"
  | "year"
  | "limits"
  | "recurring"
  | "manage";

const VIEWS: { key: BudgetView; labelKey: MessageKey }[] = [
  { key: "entries", labelKey: "budget.view.entries" },
  { key: "month", labelKey: "budget.view.month" },
  { key: "year", labelKey: "budget.view.year" },
  { key: "limits", labelKey: "budget.view.limits" },
  { key: "recurring", labelKey: "budget.view.recurring" },
  { key: "manage", labelKey: "budget.view.manage" },
];

/**
 * The lower-case noun for a kind, in the active locale. One rename/delete
 * control serves wallets and both category kinds, and its noun lands inside a
 * confirm label ("Delete wallet “Cash”"), so it is translated rather than
 * built from the code name.
 */
function kindNoun(t: Translate, kind: "wallet" | "expense" | "income"): string {
  return t(
    kind === "wallet"
      ? "budget.kind.wallet"
      : kind === "expense"
        ? "budget.kind.expense"
        : "budget.kind.income",
  );
}

export default function BudgetPage({
  createIntentToken = null,
  onCreateIntentConsumed,
}: {
  /**
   * The shell's Ctrl/Cmd+Shift+E ask, as a token: non-null means "put me in
   * a fresh expense form". This page switches to the entries view; the form
   * itself consumes the token. Consumed the moment it is acted on.
   */
  createIntentToken?: number | null;
  onCreateIntentConsumed?: (token: number) => void;
} = {}) {
  const [view, setView] = useState<BudgetView>("entries");
  const t = useT();

  // The expense form lives in the entries view; a shortcut press while
  // looking at the month or the limits still lands on the form.
  useEffect(() => {
    if (createIntentToken !== null) setView("entries");
  }, [createIntentToken]);

  return (
    <div className="budget-page">
      <header className="page-header">
        <div className="page-header-main">
          <div className="page-title-row">
            <span className="page-icon-badge">
              <IconBudget className="icon" />
            </span>
            <div>
              <h2 className="editor-title">{t("budget.title")}</h2>
            </div>
          </div>
        </div>
        <nav className="budget-viewnav" aria-label={t("budget.viewsAria")}>
          {VIEWS.map((v) => (
            <button
              key={v.key}
              type="button"
              className={view === v.key ? "nav-tab is-active" : "nav-tab"}
              aria-current={view === v.key ? "page" : undefined}
              onClick={() => setView(v.key)}
            >
              {t(v.labelKey)}
            </button>
          ))}
        </nav>
      </header>

      {view === "entries" ? (
        <EntriesView
          createIntentToken={createIntentToken}
          onCreateIntentConsumed={onCreateIntentConsumed}
        />
      ) : view === "month" ? (
        <MonthView />
      ) : view === "year" ? (
        <YearView />
      ) : view === "limits" ? (
        <LimitsView />
      ) : view === "recurring" ? (
        <RecurringView />
      ) : view === "manage" ? (
        <ManageView />
      ) : null}
    </div>
  );
}

/** Wallets + balances, expense/income categories, and their create forms. */
function ManageView() {
  const t = useT();
  const locale = useLocale();
  const [wallets, setWallets] = useState<WalletRow[]>([]);
  const [balances, setBalances] = useState<WalletBalanceRow[]>([]);
  const [transfers, setTransfers] = useState<TransferRow[]>([]);
  const [expenseCats, setExpenseCats] = useState<ExpenseCategoryRow[]>([]);
  const [incomeCats, setIncomeCats] = useState<IncomeCategoryRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [walletDraft, setWalletDraft] = useState("");
  const [walletKind, setWalletKind] = useState<WalletKind>("cash");
  const [walletOpening, setWalletOpening] = useState("");
  const [transferFrom, setTransferFrom] = useState<number | "">("");
  const [transferTo, setTransferTo] = useState<number | "">("");
  const [transferAmount, setTransferAmount] = useState("");
  const [transferFee, setTransferFee] = useState("");
  const [transferFeeCategory, setTransferFeeCategory] = useState<number | "">(
    "",
  );
  const [transferDate, setTransferDate] = useState(() => todayLocal());
  const [transferNote, setTransferNote] = useState("");
  const [moving, setMoving] = useState(false);
  const moveRef = useRef(false);
  const [expenseDraft, setExpenseDraft] = useState("");
  const [incomeDraft, setIncomeDraft] = useState("");
  const addWalletRef = useRef(false);
  const [addingWallet, setAddingWallet] = useState(false);
  const addExpenseRef = useRef(false);
  const [addingExpense, setAddingExpense] = useState(false);
  const addIncomeRef = useRef(false);
  const [addingIncome, setAddingIncome] = useState(false);
  // Standing bills (schema v21): a definition that DRAFTS, never posts.
  const [schedules, setSchedules] = useState<ScheduleRow[]>([]);
  const [scheduleName, setScheduleName] = useState("");
  const [scheduleAmount, setScheduleAmount] = useState("");
  const [scheduleCategory, setScheduleCategory] = useState<number | "">("");
  const [scheduleWallet, setScheduleWallet] = useState<number | "">("");
  const [scheduleDayKind, setScheduleDayKind] =
    useState<ScheduleDayKind>("monthly");
  const [scheduleDay, setScheduleDay] = useState("1");
  const [scheduleWeekday, setScheduleWeekday] = useState("5");
  const [scheduleStart, setScheduleStart] = useState(() => todayLocal());
  const addScheduleRef = useRef(false);
  const [addingSchedule, setAddingSchedule] = useState(false);
  // Schema v22: rules that prefill the entry form, and never rewrite one.
  const [rules, setRules] = useState<EntryRuleRow[]>([]);
  const [ruleMatch, setRuleMatch] = useState("");
  const [ruleCategory, setRuleCategory] = useState<number | "">("");
  const [ruleWallet, setRuleWallet] = useState<number | "">("");
  const addRuleRef = useRef(false);
  const [addingRule, setAddingRule] = useState(false);

  const refresh = useCallback(async () => {
    setLoadFailed(false);
    try {
      const [ws, ec, ic, walletBalances, transferRows, scheduleRows, ruleRows] =
        await Promise.all([
          budgetRepo.listWallets(),
          budgetRepo.listExpenseCategories(),
          budgetRepo.listIncomeCategories(),
          // Every wallet's balance in one grouped query. The old
          // shape issued `walletBalanceCents` once per wallet on first paint —
          // N IPC round trips through the single SQL mutex to draw one list.
          budgetRepo.listWalletBalances(),
          budgetRepo.listTransfers(),
          budgetRepo.listSchedules(true),
          budgetRepo.listRules(),
        ]);
      setWallets(ws);
      setBalances(walletBalances);
      setTransfers(transferRows);
      setSchedules(scheduleRows);
      setRules(ruleRows);
      setExpenseCats(ec);
      setIncomeCats(ic);
      setError(null);
      setLoadFailed(false);
    } catch {
      setLoadFailed(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const addWallet = async () => {
    if (addWalletRef.current) return;
    const name = cleanName(walletDraft);
    if (!name) return;
    const opening = parseMMK(walletOpening);
    if (walletOpening.trim() !== "" && opening === null) {
      setError(t("budget.invalidAmount"));
      return;
    }
    addWalletRef.current = true;
    setAddingWallet(true);
    try {
      await budgetRepo.createWallet(name, walletKind, opening ?? 0);
      setWalletDraft("");
      setWalletOpening("");
      setWalletKind("cash");
      await refresh();
    } catch (e) {
      // A duplicate name is a UNIQUE failure — without this the rejection was
      // unhandled and the form gave no feedback at all (review P3-7).
      setError(errText(e));
    } finally {
      addWalletRef.current = false;
      setAddingWallet(false);
    }
  };

  const addExpenseCategory = async () => {
    if (addExpenseRef.current) return;
    const name = cleanName(expenseDraft);
    if (!name) return;
    addExpenseRef.current = true;
    setAddingExpense(true);
    try {
      await budgetRepo.createExpenseCategory(name);
      setExpenseDraft("");
      await refresh();
    } catch (e) {
      setError(errText(e));
    } finally {
      addExpenseRef.current = false;
      setAddingExpense(false);
    }
  };

  const addIncomeCategory = async () => {
    if (addIncomeRef.current) return;
    const name = cleanName(incomeDraft);
    if (!name) return;
    addIncomeRef.current = true;
    setAddingIncome(true);
    try {
      await budgetRepo.createIncomeCategory(name);
      setIncomeDraft("");
      await refresh();
    } catch (e) {
      setError(errText(e));
    } finally {
      addIncomeRef.current = false;
      setAddingIncome(false);
    }
  };

  /**
   * Create a standing bill: a name, an amount, where it goes, and when it
   * falls due. It writes no money — the draft job does that later, and only
   * a draft the person approves becomes an expense row (owner decision D1).
   */
  const addSchedule = async () => {
    if (addScheduleRef.current) return;
    const name = cleanName(scheduleName);
    const amount = parseMMK(scheduleAmount);
    if (
      !name ||
      amount === null ||
      scheduleCategory === "" ||
      scheduleWallet === ""
    ) {
      setError(t("budget.scheduleIncomplete"));
      return;
    }
    addScheduleRef.current = true;
    setAddingSchedule(true);
    try {
      await budgetRepo.createSchedule({
        name,
        amountCents: amount,
        categoryId: scheduleCategory,
        walletId: scheduleWallet,
        dayKind: scheduleDayKind,
        dayOfMonth: scheduleDayKind === "monthly" ? Number(scheduleDay) : null,
        weekday: scheduleDayKind === "weekly" ? Number(scheduleWeekday) : null,
        startDate: scheduleStart,
      });
      setScheduleName("");
      setScheduleAmount("");
      await refresh();
    } catch (e) {
      setError(errText(e));
    } finally {
      addScheduleRef.current = false;
      setAddingSchedule(false);
    }
  };

  /** Pause or resume a standing bill; its drafts follow from `active`. */
  const toggleSchedule = async (id: number, active: boolean) => {
    try {
      await budgetRepo.setScheduleActive(id, active);
      await refresh();
    } catch (e) {
      setError(errText(e));
    }
  };

  /**
   * Add a rule: a phrase and the category (and wallet) the entry form starts
   * at. It changes no entry — it only prefeeds a new one.
   */
  const addRule = async () => {
    if (addRuleRef.current) return;
    const matchText = ruleMatch.trim().toLowerCase();
    if (matchText === "" || ruleCategory === "") {
      setError(t("budget.ruleIncomplete"));
      return;
    }
    addRuleRef.current = true;
    setAddingRule(true);
    try {
      await budgetRepo.createRule({
        matchText,
        categoryId: ruleCategory,
        walletId: ruleWallet === "" ? null : ruleWallet,
      });
      setRuleMatch("");
      setRuleCategory("");
      setRuleWallet("");
      await refresh();
    } catch (e) {
      setError(errText(e));
    } finally {
      addRuleRef.current = false;
      setAddingRule(false);
    }
  };

  const removeRule = async (id: number) => {
    try {
      await budgetRepo.deleteRule(id);
      await refresh();
    } catch (e) {
      setError(errText(e));
    }
  };

  /** Delete refuses while a draft is still waiting for a decision. */
  const removeSchedule = async (id: number) => {
    try {
      await budgetRepo.deleteSchedule(id);
      await refresh();
    } catch (e) {
      setError(errText(e));
    }
  };

  /**
   * Rename / delete, for wallets and both kinds of category (review P2-9).
   *
   * Rename is always safe — entries reference the row by id, so every past
   * entry simply starts showing the new name. Delete is only offered while a
   * row is unused, and the repo refuses it otherwise with a count, so the
   * button explains itself before it is clicked rather than only in the error
   * afterwards. `editing`/`draft` is one pair for all three lists: they are the
   * same operation on three tables, and three copies of an inline rename form
   * is three places for them to drift.
   */
  const [editing, setEditing] = useState<{
    kind: "wallet" | "expense" | "income";
    id: number;
    name: string;
  } | null>(null);
  const [draft, setDraft] = useState("");

  const startRename = (
    kind: "wallet" | "expense" | "income",
    id: number,
    name: string,
  ) => {
    setEditing({ kind, id, name });
    setDraft(name);
    setError(null);
  };

  const saveRename = async () => {
    if (editing === null) return;
    const name = cleanName(draft);
    if (!name) return;
    try {
      if (editing.kind === "wallet") {
        await budgetRepo.renameWallet(editing.id, name);
      } else if (editing.kind === "expense") {
        await budgetRepo.renameExpenseCategory(editing.id, name);
      } else {
        await budgetRepo.renameIncomeCategory(editing.id, name);
      }
      setEditing(null);
      setDraft("");
      await refresh();
    } catch (e) {
      setError(errText(e));
    }
  };

  const removeRow = async (
    kind: "wallet" | "expense" | "income",
    id: number,
  ) => {
    try {
      if (kind === "wallet") {
        await budgetRepo.deleteWallet(id);
      } else if (kind === "expense") {
        await budgetRepo.deleteExpenseCategory(id);
      } else {
        await budgetRepo.deleteIncomeCategory(id);
      }
      if (editing?.id === id && editing.kind === kind) setEditing(null);
      await refresh();
    } catch (e) {
      setError(errText(e));
    }
  };

  /**
   * Move money between two wallets.
   *
   * A fee is written as an expense row in the sending wallet (see
   * `budgetRepo.createTransfer`), which is why typing a fee asks for the
   * category that row belongs to.
   */
  const addTransfer = async () => {
    if (moveRef.current) return;
    const from = transferFrom === "" ? null : transferFrom;
    const to = transferTo === "" ? null : transferTo;
    const amount = parseMMK(transferAmount);
    const fee = transferFee.trim() === "" ? 0 : parseMMK(transferFee);
    if (from === null || to === null || amount === null || amount <= 0) {
      setError(t("budget.transferIncomplete"));
      return;
    }
    if (fee === null) {
      setError(t("budget.invalidAmount"));
      return;
    }
    if (fee > 0 && transferFeeCategory === "") {
      setError(t("budget.transferFeeNeedsCategory"));
      return;
    }
    moveRef.current = true;
    setMoving(true);
    try {
      await budgetRepo.createTransfer({
        fromWalletId: from,
        toWalletId: to,
        amountCents: amount,
        feeCents: fee,
        feeCategoryId: fee > 0 ? (transferFeeCategory as number) : null,
        transferDate: resolveEntryDate(transferDate, todayLocal()),
        note: transferNote.trim(),
      });
      setTransferAmount("");
      setTransferFee("");
      setTransferFeeCategory("");
      setTransferNote("");
      await refresh();
    } catch (e) {
      setError(errText(e));
    } finally {
      moveRef.current = false;
      setMoving(false);
    }
  };

  /** The plain label for a wallet's kind, in the active locale. */
  const kindLabel = (kind: WalletKind): string =>
    t(
      kind === "cash"
        ? "budget.kind.cash"
        : kind === "mobile"
          ? "budget.kind.mobile"
          : kind === "bank"
            ? "budget.kind.bank"
            : "budget.kind.other",
    );

  /** The rename input + its controls, shared by all three lists. */
  const renameControls = (kind: "wallet" | "expense" | "income", id: number) =>
    editing?.kind === kind && editing.id === id ? (
      <span className="inline-form">
        <input
          aria-label={t("budget.renameAria", { kind: kindNoun(t, kind), id })}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
        />
        <button
          type="button"
          className="btn btn-primary"
          disabled={!cleanName(draft)}
          onClick={() => void saveRename()}
        >
          {t("budget.saveName")}
        </button>
        <button
          type="button"
          className="btn btn-ghost"
          onClick={() => setEditing(null)}
        >
          {t("common.cancel")}
        </button>
      </span>
    ) : (
      <span className="row-actions">
        <button
          type="button"
          className="btn btn-ghost"
          onClick={() => {
            const row =
              kind === "wallet"
                ? wallets.find((w) => w.id === id)
                : kind === "expense"
                  ? expenseCats.find((c) => c.id === id)
                  : incomeCats.find((c) => c.id === id);
            startRename(kind, id, row?.name ?? "");
          }}
        >
          {t("budget.rename")}
        </button>
        <ConfirmButton
          className="btn btn-ghost"
          what={t("budget.deleteWhat", {
            kind: kindNoun(t, kind),
            name:
              kind === "wallet"
                ? (wallets.find((w) => w.id === id)?.name ?? "")
                : kind === "expense"
                  ? (expenseCats.find((c) => c.id === id)?.name ?? "")
                  : (incomeCats.find((c) => c.id === id)?.name ?? ""),
          })}
          onConfirm={() => removeRow(kind, id)}
        >
          {t("common.delete")}
        </ConfirmButton>
      </span>
    );

  return (
    <section className="budget-manage" aria-label={t("budget.manage.title")}>
      {loading ? <Skeleton count={3} /> : null}
      <LoadErrorBanner failed={loadFailed} onRetry={() => void refresh()} />
      {error !== null ? (
        <p className="alert alert-error" role="alert">
          {error}
        </p>
      ) : null}

      <section aria-label={t("budget.walletsHeading")} className="surface-card">
        <div className="dash-card-head">
          <div className="dash-card-title">
            <IconWallet className="icon" />
            <h2 className="side-heading">{t("budget.walletsHeading")}</h2>
          </div>
          <span className="badge">{wallets.length}</span>
        </div>
        {wallets.length === 0 ? (
          loadFailed || loading ? null : (
            <p className="muted">{t("budget.noWallets")}</p>
          )
        ) : (
          <>
            <div className="wallet-grid">
              {wallets.map((w) => {
                const row = balances.find((b) => b.id === w.id);
                return (
                  <div key={w.id} className="wallet-card wallet-card-gradient">
                    <div className="wallet-card-head">
                      <span>{w.name}</span>
                      <IconWallet className="icon" />
                    </div>
                    <IconWallet className="icon wallet-card-icon" />
                    <span className="wallet-card-balance figure amount-large">
                      {formatMMK(row?.balanceCents ?? 0)}
                    </span>
                    <span className="muted">
                      {t("budget.walletMeta", {
                        kind: kindLabel(row?.kind ?? w.kind),
                        amount: formatMMK(
                          row?.openingBalanceCents ?? w.opening_balance_cents,
                        ),
                      })}
                    </span>
                    {renameControls("wallet", w.id)}
                  </div>
                );
              })}
            </div>
            <p className="wallet-total">
              <span className="muted">{t("budget.balanceTotal")}</span>{" "}
              <span className="figure amount-large">
                {formatMMK(walletMoneySummary(balances).totalCents)}
              </span>
            </p>
          </>
        )}
        <form
          className="inline-form"
          onSubmit={(e) => {
            e.preventDefault();
            void addWallet();
          }}
        >
          <label className="inline-field">
            <span>{t("budget.newWalletAria")}</span>
            <input
              placeholder={t("budget.walletNamePlaceholder")}
              value={walletDraft}
              onChange={(e) => setWalletDraft(e.target.value)}
            />
          </label>
          <label className="inline-field">
            <span>{t("budget.walletKindAria")}</span>
            <select
              value={walletKind}
              onChange={(e) => setWalletKind(e.target.value as WalletKind)}
            >
              <option value="cash">{t("budget.kind.cash")}</option>
              <option value="mobile">{t("budget.kind.mobile")}</option>
              <option value="bank">{t("budget.kind.bank")}</option>
              <option value="other">{t("budget.kind.other")}</option>
            </select>
          </label>
          <label className="inline-field">
            <span>{t("budget.openingBalanceAria")}</span>
            <input
              inputMode="decimal"
              placeholder={t("budget.openingBalance")}
              value={walletOpening}
              onChange={(e) => setWalletOpening(e.target.value)}
            />
          </label>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={!cleanName(walletDraft) || addingWallet}
          >
            {t("budget.addWallet")}
          </button>
        </form>
      </section>

      <section
        aria-label={t("budget.transfersHeading")}
        className="surface-card"
      >
        <div className="dash-card-head">
          <div className="dash-card-title">
            <IconWallet className="icon" />
            <h2 className="side-heading">{t("budget.transfersHeading")}</h2>
          </div>
          <span className="badge">{transfers.length}</span>
        </div>
        {transfers.length === 0 ? (
          loadFailed || loading ? null : (
            <p className="muted">{t("budget.noTransfers")}</p>
          )
        ) : (
          <ul className="budget-list">
            {transfers.map((row) => (
              <li key={row.id} className="budget-row">
                <span>
                  {wallets.find((w) => w.id === row.from_wallet_id)?.name ??
                    "—"}{" "}
                  →{" "}
                  {wallets.find((w) => w.id === row.to_wallet_id)?.name ?? "—"}
                </span>
                <span className="muted">
                  {formatDate(locale, row.transfer_date)}
                </span>
                {row.fee_cents > 0 ? (
                  <span className="badge">
                    {t("budget.transferFeeLine", {
                      amount: formatMMK(row.fee_cents),
                    })}
                  </span>
                ) : null}
                <span className="figure">{formatMMK(row.amount_cents)}</span>
              </li>
            ))}
          </ul>
        )}
        <form
          className="inline-form"
          onSubmit={(e) => {
            e.preventDefault();
            void addTransfer();
          }}
        >
          <label className="inline-field">
            <span>{t("budget.transferFromAria")}</span>
            <select
              value={transferFrom}
              onChange={(e) =>
                setTransferFrom(
                  e.target.value === "" ? "" : Number(e.target.value),
                )
              }
            >
              <option value="">{t("budget.transferFrom")}</option>
              {wallets.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
            </select>
          </label>
          <label className="inline-field">
            <span>{t("budget.transferToAria")}</span>
            <select
              value={transferTo}
              onChange={(e) =>
                setTransferTo(
                  e.target.value === "" ? "" : Number(e.target.value),
                )
              }
            >
              <option value="">{t("budget.transferTo")}</option>
              {wallets.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
            </select>
          </label>
          <label className="inline-field">
            <span>{t("budget.transferAmountAria")}</span>
            <input
              inputMode="decimal"
              placeholder={t("budget.transferAmount")}
              value={transferAmount}
              onChange={(e) => setTransferAmount(e.target.value)}
            />
          </label>
          <label className="inline-field">
            <span>{t("budget.transferFeeAria")}</span>
            <input
              inputMode="decimal"
              placeholder={t("budget.transferFee")}
              value={transferFee}
              onChange={(e) => setTransferFee(e.target.value)}
            />
          </label>
          {(parseMMK(transferFee) ?? 0) > 0 ? (
            <label className="inline-field">
              <span>{t("budget.transferFeeCategoryAria")}</span>
              <select
                value={transferFeeCategory}
                onChange={(e) =>
                  setTransferFeeCategory(
                    e.target.value === "" ? "" : Number(e.target.value),
                  )
                }
              >
                <option value="">{t("budget.transferFeeCategory")}</option>
                {expenseCats.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          <label className="inline-field">
            <span>{t("budget.transferDateAria")}</span>
            <input
              type="date"
              value={transferDate}
              onChange={(e) => setTransferDate(e.target.value)}
            />
          </label>
          <label className="inline-field">
            <span>{t("budget.note")}</span>
            <input
              placeholder={t("budget.notePlaceholder")}
              value={transferNote}
              onChange={(e) => setTransferNote(e.target.value)}
            />
          </label>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={
              moving ||
              transferFrom === "" ||
              transferTo === "" ||
              parseMMK(transferAmount) === null
            }
          >
            {t("budget.addTransfer")}
          </button>
        </form>
      </section>

      <section
        aria-label={t("budget.schedulesHeading")}
        className="surface-card"
      >
        <div className="dash-card-head">
          <div className="dash-card-title">
            <IconCalendar className="icon" />
            <h2 className="side-heading">{t("budget.schedulesHeading")}</h2>
            <HelpTip text={t("budget.schedulesHint")} />
          </div>
          <span className="badge">{schedules.length}</span>
        </div>
        {schedules.length === 0 ? (
          loadFailed || loading ? null : (
            <p className="muted">{t("budget.noSchedules")}</p>
          )
        ) : (
          <ul className="budget-list">
            {schedules.map((s) => (
              <li key={s.id} className="budget-row">
                <div className="row-main">
                  <span className="row-title">
                    <b>{s.name}</b>
                  </span>
                  <span className="row-sub figure">
                    {formatMMK(s.amount_cents)} ·{" "}
                    {s.day_kind === "monthly"
                      ? t("budget.scheduleMonthlyDay", {
                          day: s.day_of_month ?? 1,
                        })
                      : t("budget.scheduleWeeklyDay", {
                          day: t(
                            WEEKDAY_KEYS[(s.weekday ?? 1) - 1] ?? "weekday.mon",
                          ),
                        })}
                  </span>
                </div>
                {s.active === 0 ? (
                  <span className="badge">{t("budget.schedulePaused")}</span>
                ) : null}
                <div className="row-actions">
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={() => void toggleSchedule(s.id, s.active === 0)}
                  >
                    {s.active === 0
                      ? t("budget.scheduleResume")
                      : t("budget.schedulePause")}
                  </button>
                  <ConfirmButton
                    className="btn btn-ghost"
                    what={t("budget.deleteWhat", {
                      kind: t("budget.scheduleNoun"),
                      name: s.name,
                    })}
                    onConfirm={() => removeSchedule(s.id)}
                  >
                    {t("common.delete")}
                  </ConfirmButton>
                </div>
              </li>
            ))}
          </ul>
        )}
        <form
          className="inline-form"
          onSubmit={(e) => {
            e.preventDefault();
            void addSchedule();
          }}
        >
          <label className="inline-field">
            <span>{t("budget.scheduleNameAria")}</span>
            <input
              placeholder={t("budget.scheduleName")}
              value={scheduleName}
              onChange={(e) => setScheduleName(e.target.value)}
            />
          </label>
          <label className="inline-field">
            <span>{t("budget.scheduleAmountAria")}</span>
            <input
              inputMode="decimal"
              placeholder={t("budget.scheduleAmount")}
              value={scheduleAmount}
              onChange={(e) => setScheduleAmount(e.target.value)}
            />
          </label>
          <label className="inline-field">
            <span>{t("budget.scheduleCategoryAria")}</span>
            <select
              value={scheduleCategory}
              onChange={(e) =>
                setScheduleCategory(
                  e.target.value === "" ? "" : Number(e.target.value),
                )
              }
            >
              <option value="">{t("budget.scheduleCategory")}</option>
              {expenseCats.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
          <label className="inline-field">
            <span>{t("budget.scheduleWalletAria")}</span>
            <select
              value={scheduleWallet}
              onChange={(e) =>
                setScheduleWallet(
                  e.target.value === "" ? "" : Number(e.target.value),
                )
              }
            >
              <option value="">{t("budget.scheduleWallet")}</option>
              {wallets.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
            </select>
          </label>
          <label className="inline-field">
            <span>{t("budget.scheduleDayKindAria")}</span>
            <select
              value={scheduleDayKind}
              onChange={(e) =>
                setScheduleDayKind(e.target.value as ScheduleDayKind)
              }
            >
              <option value="monthly">{t("budget.scheduleMonthly")}</option>
              <option value="weekly">{t("budget.scheduleWeekly")}</option>
            </select>
          </label>
          {scheduleDayKind === "monthly" ? (
            <label className="inline-field">
              <span>{t("budget.scheduleDayAria")}</span>
              <input
                inputMode="numeric"
                placeholder={t("budget.scheduleDayLabel")}
                value={scheduleDay}
                onChange={(e) => setScheduleDay(e.target.value)}
              />
            </label>
          ) : (
            <label className="inline-field">
              <span>{t("budget.scheduleWeekdayAria")}</span>
              <select
                value={scheduleWeekday}
                onChange={(e) => setScheduleWeekday(e.target.value)}
              >
                {WEEKDAY_KEYS.map((key, index) => (
                  <option key={key} value={index + 1}>
                    {t(key)}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className="inline-field">
            <span>{t("budget.scheduleStartAria")}</span>
            <input
              type="date"
              value={scheduleStart}
              onChange={(e) => setScheduleStart(e.target.value)}
            />
          </label>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={
              addingSchedule ||
              !cleanName(scheduleName) ||
              parseMMK(scheduleAmount) === null
            }
          >
            {t("budget.addSchedule")}
          </button>
        </form>
      </section>

      <section aria-label={t("budget.rulesHeading")} className="surface-card">
        <div className="dash-card-head">
          <div className="dash-card-title">
            <IconBudget className="icon" />
            <h2 className="side-heading">{t("budget.rulesHeading")}</h2>
            <HelpTip text={t("budget.rulesHint")} />
          </div>
          <span className="badge">{rules.length}</span>
        </div>
        {rules.length === 0 ? (
          loadFailed || loading ? null : (
            <p className="muted">{t("budget.noRules")}</p>
          )
        ) : (
          <ul className="budget-list">
            {rules.map((rule) => (
              <li key={rule.id} className="budget-row">
                <div className="row-main">
                  <span className="row-title">
                    <b>“{rule.match_text}”</b>
                  </span>
                  <span className="row-sub">
                    {expenseCats.find((c) => c.id === rule.category_id)?.name ??
                      "—"}
                    {rule.wallet_id !== null
                      ? ` · ${wallets.find((w) => w.id === rule.wallet_id)?.name ?? "—"}`
                      : ""}
                  </span>
                </div>
                <div className="row-actions">
                  <ConfirmButton
                    className="btn btn-ghost"
                    what={t("budget.deleteWhat", {
                      kind: t("budget.ruleNoun"),
                      name: rule.match_text,
                    })}
                    onConfirm={() => removeRule(rule.id)}
                  >
                    {t("common.delete")}
                  </ConfirmButton>
                </div>
              </li>
            ))}
          </ul>
        )}
        <form
          className="inline-form"
          onSubmit={(e) => {
            e.preventDefault();
            void addRule();
          }}
        >
          <label className="inline-field">
            <span>{t("budget.ruleMatchAria")}</span>
            <input
              placeholder={t("budget.ruleMatch")}
              value={ruleMatch}
              onChange={(e) => setRuleMatch(e.target.value)}
            />
          </label>
          <label className="inline-field">
            <span>{t("budget.ruleCategoryAria")}</span>
            <select
              value={ruleCategory}
              onChange={(e) =>
                setRuleCategory(
                  e.target.value === "" ? "" : Number(e.target.value),
                )
              }
            >
              <option value="">{t("budget.scheduleCategory")}</option>
              {expenseCats.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
          <label className="inline-field">
            <span>{t("budget.ruleWalletAria")}</span>
            <select
              value={ruleWallet}
              onChange={(e) =>
                setRuleWallet(
                  e.target.value === "" ? "" : Number(e.target.value),
                )
              }
            >
              <option value="">{t("budget.ruleWallet")}</option>
              {wallets.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
            </select>
          </label>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={
              addingRule || ruleMatch.trim() === "" || ruleCategory === ""
            }
          >
            {t("budget.addRule")}
          </button>
        </form>
      </section>

      <div className="summary-breakdowns">
        <section aria-label={t("budget.expenseCategories")}>
          <div className="dash-card-head">
            <h2 className="side-heading">{t("budget.expenseCategories")}</h2>
            <span className="badge">{expenseCats.length}</span>
          </div>
          {expenseCats.length === 0 ? (
            loadFailed || loading ? null : (
              <p className="muted">{t("budget.noExpenseCategories")}</p>
            )
          ) : (
            <ul className="budget-list">
              {expenseCats.map((c) => (
                <li key={c.id} className="budget-row">
                  <span>{c.name}</span>
                  <span className="badge">{t("budget.expense")}</span>
                  {renameControls("expense", c.id)}
                </li>
              ))}
            </ul>
          )}
          <form
            className="inline-form"
            onSubmit={(e) => {
              e.preventDefault();
              void addExpenseCategory();
            }}
          >
            <label className="inline-field">
              <span>{t("budget.newExpenseCategoryAria")}</span>
              <input
                placeholder={t("budget.newExpenseCategoryPlaceholder")}
                value={expenseDraft}
                onChange={(e) => setExpenseDraft(e.target.value)}
              />
            </label>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={!cleanName(expenseDraft) || addingExpense}
            >
              {t("budget.addCategory")}
            </button>
          </form>
        </section>

        <section aria-label={t("budget.incomeCategories")}>
          <div className="dash-card-head">
            <h2 className="side-heading">{t("budget.incomeCategories")}</h2>
            <span className="badge">{incomeCats.length}</span>
          </div>
          {incomeCats.length === 0 ? (
            loadFailed || loading ? null : (
              <p className="muted">{t("budget.noIncomeCategories")}</p>
            )
          ) : (
            <ul className="budget-list">
              {incomeCats.map((c) => (
                <li key={c.id} className="budget-row">
                  <span>{c.name}</span>
                  <span className="badge badge-success">
                    {t("budget.income")}
                  </span>
                  {renameControls("income", c.id)}
                </li>
              ))}
            </ul>
          )}
          <form
            className="inline-form"
            onSubmit={(e) => {
              e.preventDefault();
              void addIncomeCategory();
            }}
          >
            <label className="inline-field">
              <span>{t("budget.newIncomeCategoryAria")}</span>
              <input
                placeholder={t("budget.newIncomeCategoryPlaceholder")}
                value={incomeDraft}
                onChange={(e) => setIncomeDraft(e.target.value)}
              />
            </label>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={!cleanName(incomeDraft) || addingIncome}
            >
              {t("budget.addCategory")}
            </button>
          </form>
        </section>
      </div>
    </section>
  );
}

/** Daily entries: day navigation, income/expense entry form + CRUD, limit warning. */
function EntriesView({
  createIntentToken = null,
  onCreateIntentConsumed,
}: {
  createIntentToken?: number | null;
  onCreateIntentConsumed?: (token: number) => void;
} = {}) {
  const t = useT();
  const locale = useLocale();
  const [date, setDate] = useState(() => todayLocal());
  const [entries, setEntries] = useState<DayEntry[]>([]);
  const [wallets, setWallets] = useState<WalletRow[]>([]);
  const [expenseCats, setExpenseCats] = useState<ExpenseCategoryRow[]>([]);
  const [incomeCats, setIncomeCats] = useState<IncomeCategoryRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);

  const [kind, setKind] = useState<"income" | "expense">("expense");
  const [amountRaw, setAmountRaw] = useState("");
  /** The amount field: where Ctrl/Cmd+Shift+E lands. */
  const amountInputRef = useRef<HTMLInputElement>(null);
  const [categoryId, setCategoryId] = useState<number | "">("");
  const [walletId, setWalletId] = useState<number | "">("");
  const [note, setNote] = useState("");
  // Schema v22: rules prefill the form, and one payment may be split across
  // categories. A part is written with its entry, never beside it.
  const [rules, setRules] = useState<EntryRuleRow[]>([]);
  const [daySplits, setDaySplits] = useState<EntrySplitRow[]>([]);
  const [splitOn, setSplitOn] = useState(false);
  // A part's `key` is its client-side identity (its row may move or be
  // removed), never a stored id: a new part has none until it is written.
  const [parts, setParts] = useState<
    { key: number; categoryId: number | ""; amount: string }[]
  >([]);
  const partSeq = useRef(0);
  const newPart = (categoryId: number | "", amount: string) => ({
    key: partSeq.current++,
    categoryId,
    amount,
  });
  const toast = useToast();
  /** What the note line reads as; only an amount is taken for an entry. */
  const quick = useQuickAdd(note, "expense");
  const [editing, setEditing] = useState<{
    kind: "income" | "expense";
    id: number;
  } | null>(null);
  const [limitInfo, setLimitInfo] = useState<{
    spentCents: number;
    limitCents: number | null;
    status: LimitStatus;
  } | null>(null);

  const amountCents = parseMMK(amountRaw);
  const categories = kind === "income" ? incomeCats : expenseCats;
  const editingExpenseCents =
    editing?.kind === "expense"
      ? (entries.find((e) => e.kind === "expense" && e.id === editing.id)
          ?.amount_cents ?? 0)
      : 0;

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [ws, ec, ic, ruleRows] = await Promise.all([
          budgetRepo.listWallets(),
          budgetRepo.listExpenseCategories(),
          budgetRepo.listIncomeCategories(),
          budgetRepo.listRules(),
        ]);
        if (cancelled) return;
        setWallets(ws);
        setExpenseCats(ec);
        setIncomeCats(ic);
        setRules(ruleRows);
      } catch (e) {
        if (!cancelled) setError(errText(e));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const refreshDay = useCallback(async (d: string) => {
    setLoadFailed(false);
    try {
      const [rows, splitRows] = await Promise.all([
        budgetRepo.listDayEntries(d),
        budgetRepo.listDaySplits(d),
      ]);
      setEntries(rows);
      setDaySplits(splitRows);
      setError(null);
      setLoadFailed(false);
    } catch {
      setLoadFailed(true);
    }
  }, []);

  useEffect(() => {
    void refreshDay(date);
  }, [date, refreshDay]);

  // A parsed amount prefills the field while it is still empty and this is a
  // new entry. An edit keeps its stored amount, and typing is never
  // overwritten: the parser offers a number, it does not own the field.
  useEffect(() => {
    if (kind !== "expense" || editing !== null || quick.amount === null) return;
    setAmountRaw((current) =>
      current.trim() === "" ? String(quick.amount) : current,
    );
  }, [kind, editing, quick.amount]);

  // Prospective limit warning for the expense being drafted (warn at
  // 80%, warn again when exceeded — never blocks the entry).
  useEffect(() => {
    let cancelled = false;
    if (
      kind !== "expense" ||
      typeof categoryId !== "number" ||
      amountCents === null ||
      amountCents <= 0
    ) {
      setLimitInfo(null);
      return;
    }
    (async () => {
      try {
        const info = await budgetRepo.limitStatusFor(
          categoryId,
          yearMonthOf(date),
        );
        if (cancelled) return;
        setLimitInfo({
          ...info,
          status: prospectiveStatus(
            info.spentCents - editingExpenseCents,
            info.limitCents,
            amountCents,
          ),
        });
      } catch {
        // Warning display is best-effort — it must never block entry
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [kind, categoryId, amountCents, date, editingExpenseCents]);

  // A rule prefills the form while nothing has been chosen yet — it never
  // overwrites a category or wallet the person picked, and it never runs
  // while an entry is being edited (a rule rewrites no history).
  useEffect(() => {
    if (editing !== null || kind !== "expense") return;
    const text = quick.title.trim() !== "" ? quick.title : note;
    if (text.trim() === "") return;
    const rule = bestRule(text, rules);
    if (!rule) return;
    setCategoryId((current) => (current === "" ? rule.category_id : current));
    if (rule.wallet_id !== null) {
      const wallet = rule.wallet_id;
      setWalletId((current) => (current === "" ? wallet : current));
    }
  }, [kind, editing, note, quick.title, rules]);

  const resetForm = () => {
    setAmountRaw("");
    setCategoryId("");
    setNote("");
    setEditing(null);
    setSplitOn(false);
    setParts([]);
    quick.reset();
  };

  // Ctrl/Cmd+Shift+E from anywhere: a fresh expense form for today, amount
  // field focused. Fresh means fresh — an edit in progress is left behind
  // (its row is untouched) and the day returns to today, so the expense
  // cannot land silently on a past day the person was only browsing.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the token is the trigger; resetForm reads the form as it stands
  useEffect(() => {
    if (createIntentToken === null) return;
    onCreateIntentConsumed?.(createIntentToken);
    resetForm();
    setKind("expense");
    setDate(todayLocal());
    amountInputRef.current?.focus();
  }, [createIntentToken]);

  /** The split rows as amounts, keeping only the ones that were filled in. */
  const splitParts = (): SplitPart[] =>
    parts
      .map((part) => ({
        categoryId: part.categoryId === "" ? NaN : part.categoryId,
        amountCents: parseMMK(part.amount) ?? -1,
      }))
      .filter(
        (part) => Number.isSafeInteger(part.categoryId) && part.categoryId > 0,
      );

  /** What the form says about its split, in the active locale. */
  const splitMessage = (): string | null => {
    if (!splitOn) return null;
    const problem = splitProblem(amountCents ?? 0, splitParts());
    if (problem === null) return null;
    if (problem.kind === "tooFew") return t("budget.splitTooFew");
    if (problem.kind === "part") return t("budget.splitPartInvalid");
    return t("budget.splitSum", {
      sum: formatMMK(problem.sumCents),
      total: formatMMK(amountCents ?? 0),
    });
  };

  const submit = async () => {
    if (saving) return;
    if (
      amountCents === null ||
      amountCents <= 0 ||
      typeof categoryId !== "number" ||
      typeof walletId !== "number"
    ) {
      return;
    }
    if (splitMessage() !== null) {
      setError(splitMessage());
      return;
    }
    setSaving(true);
    try {
      const entryDate = resolveEntryDate(date, todayLocal());
      const writeSplits =
        kind === "expense" && splitOn ? splitParts() : undefined;
      const input = {
        amountCents,
        categoryId,
        walletId,
        entryDate,
        note:
          editing === null && kind === "expense"
            ? quick.title.trim()
            : note.trim(),
      };
      if (editing) {
        if (editing.kind !== kind) {
          // The toggle is enabled while editing (review P2-9), so this is the
          // branch it exists for: the entry moves between the two tables in one
          // transaction, carrying its amount, date and note. Previously the
          // buttons were disabled here and the only way out was delete + retype,
          // which quietly lost the note and date.
          await budgetRepo.convertEntry(editing.kind, editing.id, input);
        } else if (editing.kind === "income") {
          await budgetRepo.updateIncomeEntry(editing.id, input);
        } else {
          await budgetRepo.updateExpenseEntry(editing.id, input, writeSplits);
        }
      } else if (kind === "income") {
        await budgetRepo.createIncomeEntry(input);
      } else {
        const id = await budgetRepo.createExpenseEntry(input, writeSplits);
        toast.success(t("budget.added"), {
          label: t("common.undo"),
          run: () => {
            void budgetRepo
              .deleteExpenseEntry(id)
              .then(() => refreshDay(entryDate))
              .catch(() => undefined);
          },
        });
      }
      resetForm();
      if (date === entryDate) {
        await refreshDay(entryDate);
      } else {
        setDate(entryDate);
      }
    } catch (e) {
      setError(errText(e));
    } finally {
      setSaving(false);
    }
  };

  const remove = async (entry: DayEntry) => {
    try {
      if (entry.kind === "income") {
        await budgetRepo.deleteIncomeEntry(entry.id);
      } else {
        await budgetRepo.deleteExpenseEntry(entry.id);
      }
      if (editing?.id === entry.id && editing.kind === entry.kind) resetForm();
      await refreshDay(date);
    } catch (e) {
      setError(errText(e));
    }
  };

  const startEdit = (entry: DayEntry) => {
    setKind(entry.kind);
    setAmountRaw(fromCents(entry.amount_cents).toFixed(2));
    setCategoryId(entry.category_id);
    setWalletId(entry.wallet_id);
    setNote(entry.note);
    // An entry that already has parts opens with its split unfolded, so
    // editing it corrects the parts rather than flattening them.
    const own = daySplits.filter((s) => s.entry_id === entry.id);
    setSplitOn(own.length > 0);
    setParts(
      own.map((s) =>
        newPart(s.category_id, fromCents(s.amount_cents).toFixed(2)),
      ),
    );
    setEditing({ kind: entry.kind, id: entry.id });
  };

  const splitsFor = (entryId: number): EntrySplitRow[] =>
    daySplits.filter((part) => part.entry_id === entryId);

  const catName = (id: number, of: "income" | "expense"): string => {
    const list = of === "income" ? incomeCats : expenseCats;
    return list.find((c) => c.id === id)?.name ?? "—";
  };
  const walletName = (id: number): string =>
    wallets.find((w) => w.id === id)?.name ?? "—";

  const dayIn = entries
    .filter((e) => e.kind === "income")
    .reduce((sum, e) => sum + e.amount_cents, 0);
  const dayOut = entries
    .filter((e) => e.kind === "expense")
    .reduce((sum, e) => sum + e.amount_cents, 0);

  return (
    <section className="budget-entries" aria-label={t("budget.entries.title")}>
      <div className="dash-card-head">
        <div className="day-nav">
          <button
            type="button"
            className="btn btn-icon"
            aria-label={t("budget.previousDay")}
            title={t("budget.previousDay")}
            onClick={() => setDate(addDays(date, -1))}
          >
            <IconChevronLeft className="icon" />
          </button>
          <span className="input-icon-wrap">
            <input
              type="date"
              aria-label={t("budget.entryDateAria")}
              value={date}
              onChange={(e) => setDate(e.target.value)}
            />
            <IconCalendar className="icon input-icon is-end" />
          </span>
          <button
            type="button"
            className="btn btn-icon"
            aria-label={t("budget.nextDay")}
            title={t("budget.nextDay")}
            onClick={() => setDate(addDays(date, 1))}
          >
            <IconChevronRight className="icon" />
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => setDate(todayLocal())}
          >
            {t("budget.today")}
          </button>
        </div>
        <div className="row-actions">
          <span className="badge badge-success figure">
            {t("budget.inBadge", { amount: formatMMK(dayIn) })}
          </span>
          <span className="badge badge-danger figure">
            {t("budget.outBadge", { amount: formatMMK(dayOut) })}
          </span>
        </div>
      </div>

      {loading ? <Skeleton count={3} /> : null}
      <LoadErrorBanner
        failed={loadFailed}
        onRetry={() => void refreshDay(date)}
      />
      {error !== null ? (
        <p className="alert alert-error" role="alert">
          {error}
        </p>
      ) : null}

      <div className="split-workspace-grid">
        <section
          aria-label={t("budget.entriesFor", {
            date: formatDate(locale, date),
          })}
        >
          <div className="dash-card-head">
            <h3 className="side-heading">
              {t("budget.transactionsOn", { date: formatDate(locale, date) })}
            </h3>
            <span className="badge">{entries.length}</span>
          </div>
          {loadFailed || loading ? null : entries.length === 0 ? (
            <EmptyState>{t("budget.noTransactions")}</EmptyState>
          ) : (
            <ul className="budget-list">
              {entries.map((e) => (
                <li key={`${e.kind}-${e.id}`} className="budget-row">
                  <div className="row-main">
                    <span className="row-title">
                      <b>{catName(e.category_id, e.kind)}</b>
                      <span className="chip">{walletName(e.wallet_id)}</span>
                    </span>
                    {e.note ? <span className="row-sub">{e.note}</span> : null}
                    {splitsFor(e.id).length > 0 ? (
                      <details className="split-parts">
                        <summary>
                          {t("budget.splitPartsCount", {
                            count: splitsFor(e.id).length,
                          })}
                        </summary>
                        <ul className="budget-list">
                          {splitsFor(e.id).map((part) => (
                            <li key={part.id} className="budget-row">
                              <span>
                                {catName(part.category_id, "expense")}
                              </span>
                              <span className="figure">
                                {formatMMK(part.amount_cents)}
                              </span>
                            </li>
                          ))}
                        </ul>
                      </details>
                    ) : null}
                  </div>
                  <div className="row-end">
                    <span
                      className={
                        e.kind === "income"
                          ? "figure amount-income"
                          : "figure amount-expense"
                      }
                    >
                      {e.kind === "income" ? "+" : "−"}
                      {formatMMK(e.amount_cents)}
                    </span>
                    <span className="row-actions">
                      <button
                        type="button"
                        className="btn btn-ghost"
                        onClick={() => startEdit(e)}
                      >
                        {t("budget.edit")}
                      </button>
                      <ConfirmButton
                        className="btn btn-ghost"
                        what={t("budget.deleteEntryWhat", {
                          kind: kindNoun(t, e.kind),
                        })}
                        onConfirm={() => remove(e)}
                      >
                        {t("common.delete")}
                      </ConfirmButton>
                    </span>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>

        <form
          className="entry-form"
          onSubmit={(ev) => {
            ev.preventDefault();
            void submit();
          }}
        >
          <div className="dash-card-head">
            <h2 className="side-heading">
              {t(editing ? "budget.editTransaction" : "budget.newTransaction")}
            </h2>
            <fieldset className="kind-toggle">
              <legend className="visually-hidden">
                {t("budget.entryKind")}
              </legend>
              {/* Enabled while editing since P2-9: switching kind now converts
                  the entry in place (see `convertEntry`) instead of forcing a
                  delete and a retype. The category list is re-pointed at the
                  other side, so the chosen category always belongs to the kind
                  being saved. */}
              <button
                type="button"
                className={kind === "income" ? "btn is-on" : "btn"}
                aria-pressed={kind === "income"}
                onClick={() => {
                  setKind("income");
                  setCategoryId("");
                }}
              >
                {t("budget.income")}
              </button>
              <button
                type="button"
                className={kind === "expense" ? "btn is-on" : "btn"}
                aria-pressed={kind === "expense"}
                onClick={() => {
                  setKind("expense");
                  setCategoryId("");
                }}
              >
                {t("budget.expense")}
              </button>
            </fieldset>
          </div>

          <label>
            {t("budget.amount")}
            <span className="input-affix">
              <input
                ref={amountInputRef}
                inputMode="decimal"
                placeholder="0.00"
                value={amountRaw}
                onChange={(e) => setAmountRaw(e.target.value)}
                aria-invalid={
                  amountRaw.trim() !== "" && !isPartialAmount(amountRaw)
                    ? "true"
                    : undefined
                }
              />
              <span className="input-affix-prefix">MMK</span>
            </span>
          </label>
          {amountRaw.trim() !== "" && !isPartialAmount(amountRaw) ? (
            <p className="limit-warn" role="status">
              {t("budget.invalidAmount")}
            </p>
          ) : null}
          <div className="form-grid">
            <label>
              {t("budget.category")}
              <select
                aria-label={t("budget.category")}
                value={categoryId === "" ? "" : String(categoryId)}
                onChange={(e) =>
                  setCategoryId(
                    e.target.value === "" ? "" : Number(e.target.value),
                  )
                }
              >
                <option value="">{t("budget.choose")}</option>
                {categories.map((c) => (
                  <option key={c.id} value={String(c.id)}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {t("budget.wallet")}
              <select
                aria-label={t("budget.wallet")}
                value={walletId === "" ? "" : String(walletId)}
                onChange={(e) =>
                  setWalletId(
                    e.target.value === "" ? "" : Number(e.target.value),
                  )
                }
              >
                <option value="">{t("budget.choose")}</option>
                {wallets.map((w) => (
                  <option key={w.id} value={String(w.id)}>
                    {w.name}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <label>
            {t("budget.note")}
            <input
              value={note}
              placeholder={t("budget.notePlaceholder")}
              onChange={(e) => setNote(e.target.value)}
            />
            <QuickAddChips parts={quick.parts} onRemove={quick.dismiss} />
          </label>
          {kind === "expense" ? (
            <div className="split-editor">
              <label className="check-label">
                <input
                  type="checkbox"
                  checked={splitOn}
                  onChange={(e) => {
                    const on = e.target.checked;
                    setSplitOn(on);
                    // The first part starts at what the form already says, so
                    // the common case is one edit: the second category.
                    setParts(
                      on && parts.length === 0
                        ? [newPart(categoryId, amountRaw), newPart("", "")]
                        : on
                          ? parts
                          : [],
                    );
                  }}
                />{" "}
                {t("budget.splitToggle")}
                <HelpTip text={t("budget.splitHint")} />
              </label>
              {splitOn ? (
                <>
                  {parts.map((part, index) => (
                    <div key={part.key} className="split-part">
                      <select
                        aria-label={t("budget.splitCategoryAria")}
                        value={
                          part.categoryId === "" ? "" : String(part.categoryId)
                        }
                        onChange={(e) =>
                          setParts(
                            parts.map((p, i) =>
                              i === index
                                ? {
                                    ...p,
                                    categoryId:
                                      e.target.value === ""
                                        ? ""
                                        : Number(e.target.value),
                                  }
                                : p,
                            ),
                          )
                        }
                      >
                        <option value="">{t("budget.choose")}</option>
                        {expenseCats.map((c) => (
                          <option key={c.id} value={String(c.id)}>
                            {c.name}
                          </option>
                        ))}
                      </select>
                      <input
                        aria-label={t("budget.splitPartAria")}
                        inputMode="decimal"
                        placeholder="0.00"
                        value={part.amount}
                        onChange={(e) =>
                          setParts(
                            parts.map((p, i) =>
                              i === index
                                ? { ...p, amount: e.target.value }
                                : p,
                            ),
                          )
                        }
                      />
                      <button
                        type="button"
                        className="btn btn-ghost"
                        onClick={() =>
                          setParts(parts.filter((_, i) => i !== index))
                        }
                      >
                        {t("budget.splitRemove")}
                      </button>
                    </div>
                  ))}
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={() => setParts([...parts, newPart("", "")])}
                  >
                    {t("budget.splitAdd")}
                  </button>
                  {splitMessage() !== null ? (
                    <p className="limit-warn" role="status">
                      {splitMessage()}
                    </p>
                  ) : null}
                </>
              ) : null}
            </div>
          ) : null}
          {limitInfo &&
          limitInfo.status !== "ok" &&
          limitInfo.limitCents !== null ? (
            <p
              className={
                limitInfo.status === "exceeded"
                  ? "alert alert-error"
                  : "alert alert-note"
              }
              role="status"
            >
              {t(
                limitInfo.status === "exceeded"
                  ? "budget.limitExceeded"
                  : "budget.limitApproaching",
                {
                  spent: formatMMK(limitInfo.spentCents),
                  limit: formatMMK(limitInfo.limitCents),
                },
              )}
            </p>
          ) : null}
          <div className="row-actions">
            <button
              type="submit"
              className="btn btn-primary"
              disabled={
                saving ||
                amountCents === null ||
                amountCents <= 0 ||
                categoryId === "" ||
                walletId === ""
              }
            >
              {t(editing ? "budget.updateEntry" : "budget.saveEntry")}
            </button>
            {editing ? (
              <button type="button" className="btn" onClick={resetForm}>
                {t("common.cancel")}
              </button>
            ) : null}
          </div>
        </form>
      </div>
    </section>
  );
}

/** Monthly summary: totals + per-category breakdown, month navigation. */
function MonthView() {
  const t = useT();
  const [yearMonth, setYearMonth] = useState(() => yearMonthOf(todayLocal()));
  const [display, setDisplay] = useState<ReturnType<
    typeof monthSummaryDisplay
  > | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [retryTick, retry] = useState(0);

  useEffect(() => {
    void retryTick; // the counter is the reason this effect re-reads
    let cancelled = false;
    setLoading(true);
    // Cleared with the loading flag: the heading re-renders on the click, so
    // the previous month's figures must not sit under the new month's label.
    setDisplay(null);
    (async () => {
      try {
        const [summary, ec, ic] = await Promise.all([
          budgetRepo.monthlySummary(yearMonth),
          budgetRepo.listExpenseCategories(),
          budgetRepo.listIncomeCategories(),
        ]);
        if (cancelled) return;
        setDisplay(monthSummaryDisplay(summary, ic, ec));
        setError(null);
      } catch (e) {
        if (!cancelled) setError(errText(e));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [yearMonth, retryTick]);

  const label = monthLabel(yearMonth, t);

  return (
    <section className="budget-month" aria-label={t("budget.month.title")}>
      <div className="day-nav">
        <button
          type="button"
          className="btn btn-icon"
          aria-label={t("month.previous")}
          title={t("month.previous")}
          onClick={() => setYearMonth(shiftYearMonth(yearMonth, -1))}
        >
          <IconChevronLeft className="icon" />
        </button>
        <h2 className="side-heading month-label">{label}</h2>
        <button
          type="button"
          className="btn btn-icon"
          aria-label={t("month.next")}
          title={t("month.next")}
          onClick={() => setYearMonth(shiftYearMonth(yearMonth, 1))}
        >
          <IconChevronRight className="icon" />
        </button>
        <button
          type="button"
          className="btn"
          onClick={() => setYearMonth(yearMonthOf(todayLocal()))}
        >
          {t("month.this")}
        </button>
      </div>

      {loading ? <Skeleton count={3} /> : null}
      <LoadErrorBanner
        failed={error !== null}
        onRetry={() => retry((value) => value + 1)}
      />

      {display ? (
        <>
          <div className="summary-figures">
            <div>
              <span className="muted">{t("budget.income")}</span>
              <span className="figure amount-income">
                +{formatMMK(display.incomeCents)}
              </span>
            </div>
            <div>
              <span className="muted">{t("budget.expense")}</span>
              <span className="figure amount-expense">
                −{formatMMK(display.expenseCents)}
              </span>
            </div>
            <div>
              <span className="muted">{t("budget.netCashflow")}</span>
              <span
                className={`figure${
                  display.netCents > 0
                    ? " amount-income budget-summary-highlight"
                    : display.netCents < 0
                      ? " amount-expense"
                      : ""
                }`}
              >
                {formatMMK(display.netCents)}
              </span>
            </div>
          </div>
          <div className="summary-breakdowns">
            <section aria-label={t("budget.expenseByCategory")}>
              <div className="dash-card-head">
                <h3 className="side-heading">
                  {t("budget.expensesByCategory")}
                </h3>
                <span className="badge badge-danger">
                  {display.expenseRows.length}
                </span>
              </div>
              {display.expenseRows.length === 0 ? (
                <p className="muted">{t("budget.noExpenses")}</p>
              ) : (
                <ul className="budget-list">
                  {display.expenseRows.map((r) => {
                    const pct =
                      display.expenseCents > 0
                        ? Math.min(
                            100,
                            Math.round(
                              (r.totalCents / display.expenseCents) * 100,
                            ),
                          )
                        : 0;
                    return (
                      <li
                        key={r.categoryId}
                        className="category-breakdown-item"
                      >
                        <div className="category-breakdown-top">
                          <span>
                            <b>{r.name}</b>{" "}
                            <span className="muted">({pct}%)</span>
                          </span>
                          <span className="figure amount-expense">
                            {formatMMK(r.totalCents)}
                          </span>
                        </div>
                        <div className="progress-track" aria-hidden="true">
                          <div
                            className="progress-fill is-danger"
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
            <section aria-label={t("budget.incomeByCategory")}>
              <div className="dash-card-head">
                <h3 className="side-heading">{t("budget.incomeByCategory")}</h3>
                <span className="badge badge-success">
                  {display.incomeRows.length}
                </span>
              </div>
              {display.incomeRows.length === 0 ? (
                <p className="muted">{t("budget.noIncome")}</p>
              ) : (
                <ul className="budget-list">
                  {display.incomeRows.map((r) => {
                    const pct =
                      display.incomeCents > 0
                        ? Math.min(
                            100,
                            Math.round(
                              (r.totalCents / display.incomeCents) * 100,
                            ),
                          )
                        : 0;
                    return (
                      <li
                        key={r.categoryId}
                        className="category-breakdown-item"
                      >
                        <div className="category-breakdown-top">
                          <span>
                            <b>{r.name}</b>{" "}
                            <span className="muted">({pct}%)</span>
                          </span>
                          <span className="figure amount-income">
                            {formatMMK(r.totalCents)}
                          </span>
                        </div>
                        <div className="progress-track" aria-hidden="true">
                          <div
                            className="progress-fill is-success"
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          </div>
        </>
      ) : null}
    </section>
  );
}

/** Yearly summary: year totals + per-month income/expense/net rows. */
function YearView() {
  const t = useT();
  const [year, setYear] = useState(() => todayLocal().slice(0, 4));
  const [display, setDisplay] = useState<ReturnType<typeof yearDisplay> | null>(
    null,
  );
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [retryTick, retry] = useState(0);

  useEffect(() => {
    void retryTick; // the counter is the reason this effect re-reads
    let cancelled = false;
    setLoading(true);
    (async () => {
      try {
        // One grouped call for all twelve buckets, not twelve round trips
        //.
        const monthly = await budgetRepo.yearSummary(year);
        if (cancelled) return;
        setDisplay(yearDisplay(year, monthly));
        setError(null);
      } catch (e) {
        if (!cancelled) setError(errText(e));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [year, retryTick]);

  const currentYear = todayLocal().slice(0, 4);
  const shiftYear = (delta: number) => {
    const y = Number(year);
    if (!Number.isNaN(y)) setYear(String(y + delta));
  };

  return (
    <section className="budget-year" aria-label={t("budget.year.title")}>
      <div className="day-nav">
        <button
          type="button"
          className="btn btn-icon"
          aria-label={t("budget.previousYear")}
          title={t("budget.previousYear")}
          onClick={() => shiftYear(-1)}
        >
          <IconChevronLeft className="icon" />
        </button>
        <h2 className="side-heading month-label">{year}</h2>
        <button
          type="button"
          className="btn btn-icon"
          aria-label={t("budget.nextYear")}
          title={t("budget.nextYear")}
          onClick={() => shiftYear(1)}
        >
          <IconChevronRight className="icon" />
        </button>
        <button
          type="button"
          className="btn"
          onClick={() => setYear(currentYear)}
        >
          {t("budget.thisYear")}
        </button>
      </div>

      {loading ? <Skeleton count={3} /> : null}
      <LoadErrorBanner
        failed={error !== null}
        onRetry={() => retry((value) => value + 1)}
      />

      {display ? (
        <>
          <div className="summary-figures">
            <div>
              <span className="muted">{t("budget.annualIncome")}</span>
              <span className="figure amount-income">
                +{formatMMK(display.totalIncomeCents)}
              </span>
            </div>
            <div>
              <span className="muted">{t("budget.annualExpense")}</span>
              <span className="figure amount-expense">
                −{formatMMK(display.totalExpenseCents)}
              </span>
            </div>
            <div>
              <span className="muted">{t("budget.annualNet")}</span>
              <span
                className={
                  display.netCents > 0
                    ? "figure amount-income"
                    : display.netCents < 0
                      ? "figure amount-expense"
                      : "figure"
                }
              >
                {formatMMK(display.netCents)}
              </span>
            </div>
          </div>
          <table className="year-table year-table-row-hover">
            <caption className="visually-hidden">
              {t("budget.monthsOf", { year })}
            </caption>
            <thead>
              <tr>
                <th scope="col">{t("budget.monthColumn")}</th>
                <th scope="col">{t("budget.income")}</th>
                <th scope="col">{t("budget.expense")}</th>
                <th scope="col">{t("budget.net")}</th>
              </tr>
            </thead>
            <tbody>
              {display.months.map((m) => {
                const empty = m.incomeCents === 0 && m.expenseCents === 0;
                return (
                  <tr
                    key={m.yearMonth}
                    className={empty ? "is-empty" : undefined}
                  >
                    <th scope="row">{monthLabel(m.yearMonth, t)}</th>
                    <td className="figure">{formatMMK(m.incomeCents)}</td>
                    <td className="figure">{formatMMK(m.expenseCents)}</td>
                    <td
                      className={
                        m.netCents > 0
                          ? "figure amount-income"
                          : m.netCents < 0
                            ? "figure amount-expense"
                            : "figure"
                      }
                    >
                      {formatMMK(m.netCents)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </>
      ) : null}
    </section>
  );
}

/** Expense limits: per-category monthly cap with 80%/exceeded warnings. */
function LimitsView() {
  const t = useT();
  const [yearMonth, setYearMonth] = useState(() => yearMonthOf(todayLocal()));
  const [rows, setRows] = useState<ReturnType<typeof limitDisplayRows>>([]);
  const [drafts, setDrafts] = useState<Map<number, string>>(new Map());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);

  const refresh = useCallback(
    async (ym: string, signal?: { cancelled: boolean }) => {
      setLoadFailed(false);
      try {
        setLoading(true);
        // One grouped statement for every category, not 2N+1
        //.
        const statuses = await budgetRepo.limitStatuses(ym);
        if (signal?.cancelled) return;
        const cats = await budgetRepo.listExpenseCategories();
        if (signal?.cancelled) return;
        setRows(limitDisplayRows(cats, statuses));
        setError(null);
        setLoadFailed(false);
      } catch {
        if (!signal?.cancelled) setLoadFailed(true);
      } finally {
        if (!signal?.cancelled) setLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    const signal = { cancelled: false };
    void refresh(yearMonth, signal);
    return () => {
      signal.cancelled = true;
    };
  }, [yearMonth, refresh]);

  const saveLimit = async (categoryId: number) => {
    const cents = parseMMK(drafts.get(categoryId) ?? "");
    if (cents === null || cents <= 0) return;
    try {
      await budgetRepo.setLimit(categoryId, cents);
      await refresh(yearMonth);
    } catch (e) {
      setError(errText(e));
    }
  };

  const removeLimit = async (categoryId: number) => {
    try {
      await budgetRepo.deleteLimit(categoryId);
      await refresh(yearMonth);
    } catch (e) {
      setError(errText(e));
    }
  };

  return (
    <section className="budget-limits" aria-label={t("budget.limits.title")}>
      <div className="day-nav">
        <button
          type="button"
          className="btn btn-icon"
          aria-label={t("month.previous")}
          title={t("month.previous")}
          onClick={() => setYearMonth(shiftYearMonth(yearMonth, -1))}
        >
          <IconChevronLeft className="icon" />
        </button>
        <h2 className="side-heading month-label">{monthLabel(yearMonth, t)}</h2>
        <button
          type="button"
          className="btn btn-icon"
          aria-label={t("month.next")}
          title={t("month.next")}
          onClick={() => setYearMonth(shiftYearMonth(yearMonth, 1))}
        >
          <IconChevronRight className="icon" />
        </button>
      </div>

      {loading ? <Skeleton count={3} /> : null}
      <LoadErrorBanner
        failed={loadFailed}
        onRetry={() => void refresh(yearMonth)}
      />
      {error !== null ? (
        <p className="alert alert-error" role="alert">
          {error}
        </p>
      ) : null}

      {rows.length === 0 ? (
        loadFailed || loading ? null : (
          <p className="muted">{t("budget.limits.empty")}</p>
        )
      ) : (
        <ul className="budget-list">
          {rows.map((r) => {
            const barWidth =
              r.percent !== null ? Math.min(100, Math.max(0, r.percent)) : 0;
            const fillClass =
              r.status === "exceeded"
                ? "progress-fill is-danger"
                : r.status === "warn"
                  ? "progress-fill is-warn"
                  : "progress-fill is-success";
            return (
              <li key={r.categoryId} className="limit-row">
                <div className="row-main">
                  <span className="limit-name">
                    {r.name}
                    {r.status !== "ok" ? (
                      <span
                        className={
                          r.status === "exceeded"
                            ? "badge badge-danger"
                            : "badge badge-warn"
                        }
                        role="status"
                      >
                        {t(
                          r.status === "exceeded"
                            ? "budget.limits.exceeded"
                            : "budget.limits.warn",
                        )}
                      </span>
                    ) : r.limitCents !== null ? (
                      <span className="badge badge-success">
                        {t("budget.limits.onTrack")}
                      </span>
                    ) : null}
                  </span>
                  <span className="muted figure">
                    {r.limitCents === null
                      ? t("budget.limits.spentOnly", {
                          amount: formatMMK(r.spentCents),
                        })
                      : r.percent === null
                        ? t("budget.limits.spent", {
                            amount: formatMMK(r.spentCents),
                            limit: formatMMK(r.limitCents),
                          })
                        : t("budget.limits.spentPercent", {
                            amount: formatMMK(r.spentCents),
                            limit: formatMMK(r.limitCents),
                            percent: r.percent,
                          })}
                  </span>
                  {r.limitCents !== null ? (
                    <div className="progress-track" aria-hidden="true">
                      <div
                        className={fillClass}
                        style={{ width: `${barWidth}%` }}
                      />
                    </div>
                  ) : null}
                </div>
                <span className="inline-form">
                  <input
                    aria-label={t("budget.limits.capAria", { name: r.name })}
                    inputMode="decimal"
                    placeholder={t("budget.limits.capPlaceholder")}
                    value={drafts.get(r.categoryId) ?? ""}
                    onChange={(e) => {
                      const next = new Map(drafts);
                      next.set(r.categoryId, e.target.value);
                      setDrafts(next);
                    }}
                  />
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={parseMMK(drafts.get(r.categoryId) ?? "") === null}
                    onClick={() => void saveLimit(r.categoryId)}
                  >
                    {t("budget.limits.set")}
                  </button>
                  {r.limitCents !== null ? (
                    <ConfirmButton
                      className="btn btn-ghost"
                      what={t("budget.limits.removeWhat", { name: r.name })}
                      onConfirm={() => removeLimit(r.categoryId)}
                    >
                      {t("budget.limits.remove")}
                    </ConfirmButton>
                  ) : null}
                </span>
              </li>
            );
          })}
        </ul>
      )}
      <TargetsCard yearMonth={yearMonth} />
    </section>
  );
}

/** Recurring payments: rules list, mark-paid with capped catch-up. */
function RecurringView() {
  const t = useT();
  const locale = useLocale();
  const [rules, setRules] = useState<RecurringPaymentRow[]>([]);
  const [expenseCats, setExpenseCats] = useState<ExpenseCategoryRow[]>([]);
  const [wallets, setWallets] = useState<WalletRow[]>([]);
  const [showInactive, setShowInactive] = useState(false);
  const [fallbackCategoryId, setFallbackCategoryId] = useState<number | "">("");
  const [fallbackWalletId, setFallbackWalletId] = useState<number | "">("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busyId, setBusyId] = useState<number | null>(null);
  /**
   * `createRule` submit guard (review P2-4): the ref is authoritative and the
   * state is what the button reads — the pinned money-form shape. The repo
   * call is a plain INSERT, so a double submit creates a duplicate rule that
   * later double-books the same expense through `markPaid`.
   */
  const savingRef = useRef(false);
  const [saving, setSaving] = useState(false);
  /** The rule the form is editing, or null when it creates (review P2-9). */
  const [editing, setEditing] = useState<RecurringPaymentRow | null>(null);

  const [title, setTitle] = useState("");
  const [amountRaw, setAmountRaw] = useState("");
  const [frequency, setFrequency] = useState<RecurringFrequency>("monthly");
  const [nextDue, setNextDue] = useState(() => todayLocal());
  const [ruleCategory, setRuleCategory] = useState<number | "">("");
  const [ruleWallet, setRuleWallet] = useState<number | "">("");

  const refresh = useCallback(
    async (includeInactive: boolean, signal?: { cancelled: boolean }) => {
      setLoadFailed(false);
      try {
        setLoading(true);
        const [rs, ec, ws] = await Promise.all([
          budgetRepo.listRecurring(includeInactive),
          budgetRepo.listExpenseCategories(),
          budgetRepo.listWallets(),
        ]);
        if (signal?.cancelled) return;
        setRules(rs);
        setExpenseCats(ec);
        setWallets(ws);
        // Deliberately NOT defaulted to the first category / first wallet
        // (review P3-30). It used to be, which made "I have not chosen a fallback"
        // and "I chose Food" indistinguishable — so a rule carrying no category
        // of its own was booked to `Food` from the first row of the table, with
        // no click from anyone. A fallback that is filled in by default is not a
        // fallback; it is a guess that lands in the ledger.
        setError(null);
        setLoadFailed(false);
      } catch {
        if (!signal?.cancelled) setLoadFailed(true);
      } finally {
        if (!signal?.cancelled) setLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    const signal = { cancelled: false };
    void refresh(showInactive, signal);
    return () => {
      signal.cancelled = true;
    };
  }, [showInactive, refresh]);

  /**
   * Resolve where a rule's expense should be booked, and say so plainly when it
   * cannot be worked out (review P3-30).
   *
   * The rule's OWN category and wallet win; the fallback pickers are only for
   * the rules that carry neither. The old guard required both fallbacks to be
   * selected unconditionally, so a fully-specified rule could not be marked
   * paid until the user touched two dropdowns that had no bearing on it — and
   * because those dropdowns auto-defaulted, the "pick one" step usually
   * resolved to the first row in the table without anyone deciding anything.
   *
   * Returns the ids, or null after setting the error itself.
   */
  const resolveBookingFor = (
    rule: RecurringPaymentRow,
  ): { categoryId: number; walletId: number } | null => {
    const categoryId = rule.category_id ?? fallbackCategoryId;
    const walletId = rule.wallet_id ?? fallbackWalletId;
    if (typeof categoryId !== "number" || typeof walletId !== "number") {
      const missing = [
        ...(typeof categoryId !== "number" ? ["category"] : []),
        ...(typeof walletId !== "number" ? ["wallet"] : []),
      ];
      const missingKey: MessageKey =
        missing.length === 2
          ? "budget.recurring.bookingMissingBoth"
          : missing[0] === "category"
            ? "budget.recurring.bookingMissingCategory"
            : "budget.recurring.bookingMissingWallet";
      setError(t(missingKey, { title: rule.title }));
      return null;
    }
    return { categoryId, walletId };
  };

  const markPaid = async (rule: RecurringPaymentRow) => {
    if (busyId !== null) return;
    const booking = resolveBookingFor(rule);
    if (booking === null) return;
    setBusyId(rule.id);
    try {
      await budgetRepo.markRecurringPaid(rule.id, todayLocal(), booking);
      await refresh(showInactive);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusyId(null);
    }
  };

  const setActive = async (rule: RecurringPaymentRow, active: boolean) => {
    try {
      await budgetRepo.setRecurringActive(rule.id, active);
      await refresh(showInactive);
    } catch (e) {
      setError(errText(e));
    }
  };

  const createRule = async () => {
    if (savingRef.current) return;
    const amountCents = parseMMK(amountRaw);
    const name = cleanName(title);
    if (amountCents === null || amountCents <= 0 || !name || !nextDue) return;
    savingRef.current = true;
    setSaving(true);
    try {
      if (editing !== null) {
        await budgetRepo.updateRecurring(editing.id, {
          title: name,
          amountCents,
          categoryId: ruleCategory === "" ? null : ruleCategory,
          walletId: ruleWallet === "" ? null : ruleWallet,
          frequency,
          nextDueDate: nextDue,
        });
      } else {
        await budgetRepo.createRecurring({
          title: name,
          amountCents,
          categoryId: ruleCategory === "" ? null : ruleCategory,
          walletId: ruleWallet === "" ? null : ruleWallet,
          frequency,
          nextDueDate: nextDue,
        });
      }
      setTitle("");
      setAmountRaw("");
      setRuleCategory("");
      setRuleWallet("");
      setEditing(null);
      await refresh(showInactive);
    } catch (e) {
      setError(errText(e));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  /** Load a rule into the form for correction (review P2-9). */
  const startEditRule = (rule: RecurringPaymentRow) => {
    setEditing(rule);
    setTitle(rule.title);
    setAmountRaw(fromCents(rule.amount_cents).toFixed(2));
    setRuleCategory(rule.category_id ?? "");
    setRuleWallet(rule.wallet_id ?? "");
    setFrequency(rule.frequency);
    setNextDue(rule.next_due_date);
    setError(null);
  };

  const cancelEditRule = () => {
    setEditing(null);
    setTitle("");
    setAmountRaw("");
    setRuleCategory("");
    setRuleWallet("");
  };

  const removeRule = async (id: number) => {
    try {
      await budgetRepo.deleteRecurring(id);
      if (editing?.id === id) cancelEditRule();
      await refresh(showInactive);
    } catch (e) {
      setError(errText(e));
    }
  };

  return (
    <section
      className="budget-recurring"
      aria-label={t("budget.recurring.title")}
    >
      {loading ? <Skeleton count={3} /> : null}
      <LoadErrorBanner
        failed={loadFailed}
        onRetry={() => void refresh(showInactive)}
      />
      {error !== null ? (
        <p className="alert alert-error" role="alert">
          {error}
        </p>
      ) : null}

      <div className="inline-form">
        <label className="check-label">
          <input
            type="checkbox"
            checked={showInactive}
            onChange={(e) => setShowInactive(e.target.checked)}
          />{" "}
          {t("budget.recurring.showPaused")}
        </label>
        <span className="toolbar-spacer" />
        {/* Both fallback pickers are now unselected by default and only apply to
            rules that carry no category/wallet of their own (review P3-30), so
            the labels say so — a picker that looks like a setting but is
            consulted only for some rules is how the silent Food/Cash booking
            went unnoticed. */}
        <label className="muted">
          {t("budget.recurring.fallbackCategory")}{" "}
          <select
            className="select"
            aria-label={t("budget.recurring.fallbackCategoryAria")}
            value={fallbackCategoryId === "" ? "" : String(fallbackCategoryId)}
            onChange={(e) =>
              setFallbackCategoryId(
                e.target.value === "" ? "" : Number(e.target.value),
              )
            }
          >
            <option value="">{t("budget.choose")}</option>
            {expenseCats.map((c) => (
              <option key={c.id} value={String(c.id)}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
        <label className="muted">
          {t("budget.recurring.fallbackWallet")}{" "}
          <select
            className="select"
            aria-label={t("budget.recurring.fallbackWalletAria")}
            value={fallbackWalletId === "" ? "" : String(fallbackWalletId)}
            onChange={(e) =>
              setFallbackWalletId(
                e.target.value === "" ? "" : Number(e.target.value),
              )
            }
          >
            <option value="">{t("budget.choose")}</option>
            {wallets.map((w) => (
              <option key={w.id} value={String(w.id)}>
                {w.name}
              </option>
            ))}
          </select>
        </label>
      </div>

      {loadFailed || loading ? null : rules.length === 0 ? (
        <EmptyState>{t("budget.recurring.empty")}</EmptyState>
      ) : (
        <ul className="budget-list">
          {rules.map((r) => {
            const d = recurringDisplay(r, todayLocal());
            return (
              <li key={r.id} className="limit-row">
                <div className="row-main">
                  <span className="row-title">
                    <b>{r.title}</b>
                    <span className="chip">{r.frequency}</span>
                    {r.active ? null : (
                      <span className="badge">
                        {t("budget.recurring.paused")}
                      </span>
                    )}
                    {d.overdue ? (
                      <span className="badge badge-danger" role="status">
                        {t("budget.recurring.overdue")}
                      </span>
                    ) : null}
                  </span>
                  <span className="muted figure">
                    {t("budget.recurring.nextDue", {
                      amount: formatMMK(r.amount_cents),
                      date: formatDate(locale, r.next_due_date),
                    })}
                  </span>
                </div>
                <span className="row-actions">
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={busyId === r.id || d.occurrences.length === 0}
                    onClick={() => void markPaid(r)}
                  >
                    {d.occurrences.length > 1
                      ? t("budget.recurring.markPaidMany", {
                          count: d.occurrences.length,
                        })
                      : t("budget.recurring.markPaid")}
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={() => void setActive(r, !r.active)}
                  >
                    {t(
                      r.active
                        ? "budget.recurring.pause"
                        : "budget.recurring.resume",
                    )}
                  </button>
                  {/* Pause was the only escape hatch before P2-9, so a rule
                      created by mistake stayed in the list forever. */}
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={() => startEditRule(r)}
                  >
                    {t("budget.edit")}
                  </button>
                  <ConfirmButton
                    className="btn btn-ghost"
                    what={t("budget.recurring.deleteWhat", { title: r.title })}
                    onConfirm={() => removeRule(r.id)}
                  >
                    {t("common.delete")}
                  </ConfirmButton>
                </span>
              </li>
            );
          })}
        </ul>
      )}

      <form
        className="entry-form"
        onSubmit={(e) => {
          e.preventDefault();
          void createRule();
        }}
      >
        <h2 className="side-heading">
          {editing === null
            ? t("budget.recurring.newTitle")
            : t("budget.recurring.editTitle", { title: editing.title })}
        </h2>
        <div className="form-grid">
          <label>
            {t("budget.recurring.titleField")}
            <input
              value={title}
              placeholder={t("budget.recurring.titlePlaceholder")}
              onChange={(e) => setTitle(e.target.value)}
            />
          </label>
          <label>
            {t("budget.amount")}
            <span className="input-affix">
              <input
                inputMode="decimal"
                placeholder="0.00"
                value={amountRaw}
                onChange={(e) => setAmountRaw(e.target.value)}
                aria-invalid={
                  amountRaw.trim() !== "" && !isPartialAmount(amountRaw)
                    ? "true"
                    : undefined
                }
              />
              <span className="input-affix-prefix">MMK</span>
            </span>
          </label>
          <label>
            {t("budget.recurring.frequency")}
            <select
              aria-label={t("budget.recurring.frequency")}
              value={frequency}
              onChange={(e) =>
                setFrequency(e.target.value as RecurringFrequency)
              }
            >
              <option value="weekly">{t("budget.recurring.freqWeekly")}</option>
              <option value="monthly">
                {t("budget.recurring.freqMonthly")}
              </option>
              <option value="quarterly">
                {t("budget.recurring.freqQuarterly")}
              </option>
              <option value="yearly">{t("budget.recurring.freqYearly")}</option>
            </select>
          </label>
          <label>
            {t("budget.recurring.nextDueDate")}
            <span className="input-icon-wrap">
              <input
                type="date"
                aria-label={t("budget.recurring.nextDueDate")}
                value={nextDue}
                onChange={(e) => setNextDue(e.target.value)}
              />
              <IconCalendar className="icon input-icon is-end" />
            </span>
          </label>
          <label>
            {t("budget.recurring.categoryOptional")}
            <select
              aria-label={t("budget.recurring.ruleCategoryAria")}
              value={ruleCategory === "" ? "" : String(ruleCategory)}
              onChange={(e) =>
                setRuleCategory(
                  e.target.value === "" ? "" : Number(e.target.value),
                )
              }
            >
              <option value="">{t("common.none")}</option>
              {expenseCats.map((c) => (
                <option key={c.id} value={String(c.id)}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            {t("budget.recurring.walletOptional")}
            <select
              aria-label={t("budget.recurring.ruleWalletAria")}
              value={ruleWallet === "" ? "" : String(ruleWallet)}
              onChange={(e) =>
                setRuleWallet(
                  e.target.value === "" ? "" : Number(e.target.value),
                )
              }
            >
              <option value="">{t("common.none")}</option>
              {wallets.map((w) => (
                <option key={w.id} value={String(w.id)}>
                  {w.name}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className="row-actions">
          <button
            type="submit"
            className="btn btn-primary"
            disabled={
              saving ||
              cleanName(title) === null ||
              parseMMK(amountRaw) === null ||
              (parseMMK(amountRaw) ?? 0) <= 0 ||
              !nextDue
            }
          >
            {t(
              editing === null
                ? "budget.recurring.addRule"
                : "common.saveChanges",
            )}
          </button>
          {editing !== null ? (
            <button
              type="button"
              className="btn btn-ghost"
              onClick={cancelEditRule}
            >
              {t("common.cancelEdit")}
            </button>
          ) : null}
        </div>
      </form>
    </section>
  );
}
