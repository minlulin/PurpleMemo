// The phone's Inbox screen: open captures with convert, archive and delete,
// the expense conversion form, and the earlier (converted/archived) views.
// Conversion lives in `lib/inbox.ts`; this screen only calls it.

import { useCallback, useState } from "react";
import { budgetRepo, inboxRepo } from "../../data/app.ts";
import { todayLocal } from "../../lib/dates.ts";
import { errText } from "../../lib/errors.ts";
import { formatDateTime } from "../../lib/format.ts";
import type { MessageKey } from "../../lib/i18n.ts";
import { targetKey } from "../../lib/inbox.ts";
import { formatMMK, parseMMK } from "../../lib/money.ts";
import type { InboxRow, InboxTarget } from "../../lib/types.ts";
import { ConfirmButton } from "../ConfirmButton.tsx";
import { Dialog } from "../Dialog.tsx";
import { EmptyState } from "../EmptyState.tsx";
import { useToast } from "../Toast.tsx";
import { useLocale, useT } from "../useTranslation.ts";
import { LoadingMessage, LoadMessage, useLoad } from "./common.tsx";

import { MobileScreen } from "./ui.tsx";

const TARGET_LABELS: Record<InboxTarget, MessageKey> = {
  note: "inbox.target.note",
  task: "inbox.target.task",
  journal: "inbox.target.journal",
  expense: "inbox.target.expense",
};

const TARGET_BUTTONS: { target: InboxTarget; label: MessageKey }[] = [
  { target: "note", label: "inbox.makeNote" },
  { target: "task", label: "inbox.makeTask" },
  { target: "journal", label: "inbox.addToJournal" },
  { target: "expense", label: "inbox.makeExpense" },
];

function isTargetLive(live: Map<string, boolean>, row: InboxRow): boolean {
  if (
    row.converted_type === null ||
    row.converted_id === null ||
    row.converted_id <= 0
  ) {
    return false;
  }
  return live.get(targetKey(row.converted_type, row.converted_id)) ?? false;
}

export function InboxScreen({
  onOpenConverted,
}: {
  onOpenConverted: (
    type: "note" | "task" | "journal" | "expense",
    id: number,
  ) => void;
}) {
  const t = useT();
  const locale = useLocale();
  const toast = useToast();
  const [showEarlier, setShowEarlier] = useState(false);
  const load = useCallback(async () => {
    const [open, converted, archived, wallets, categories] = await Promise.all([
      inboxRepo.listOpen(),
      inboxRepo.listByStatus("converted"),
      showEarlier ? inboxRepo.listByStatus("archived") : Promise.resolve([]),
      budgetRepo.listWallets(),
      budgetRepo.listExpenseCategories(),
    ]);
    const live = await inboxRepo.liveTargets(converted);
    return { open, converted, archived, live, wallets, categories };
  }, [showEarlier]);
  const { data, failed, loading, reload } = useLoad(load);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [expenseRow, setExpenseRow] = useState<InboxRow | null>(null);
  const [amount, setAmount] = useState("");
  const [categoryId, setCategoryId] = useState<number | null>(null);
  const [walletId, setWalletId] = useState<number | null>(null);
  const [entryDate, setEntryDate] = useState(() => todayLocal());
  const [note, setNote] = useState("");
  const [expenseError, setExpenseError] = useState<string | null>(null);
  const [expenseSaving, setExpenseSaving] = useState(false);

  const open = data?.open ?? [];
  const converted = data?.converted ?? [];
  const archived = data?.archived ?? [];
  const live = data?.live ?? new Map<string, boolean>();
  const wallets = data?.wallets ?? [];
  const categories = data?.categories ?? [];

  const convert = async (row: InboxRow, target: InboxTarget) => {
    if (busy || target === "expense") return;
    setBusy(true);
    setError(null);
    try {
      const result = await inboxRepo.convert(row.id, target);
      toast.success(
        t("inbox.convertedToast", {
          target: t(TARGET_LABELS[result.type]),
        }),
      );
      reload();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const archive = async (row: InboxRow) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await inboxRepo.archive(row.id);
      reload();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (row: InboxRow) => {
    setError(null);
    try {
      await inboxRepo.deleteItem(row.id);
      if (expenseRow?.id === row.id) setExpenseRow(null);
      reload();
    } catch (e) {
      setError(errText(e));
    }
  };

  const startExpense = (row: InboxRow) => {
    setExpenseRow(row);
    setAmount("");
    setCategoryId(categories[0]?.id ?? null);
    setWalletId(wallets[0]?.id ?? null);
    setEntryDate(todayLocal());
    setNote(row.body);
    setExpenseError(null);
  };

  const saveExpense = async () => {
    if (expenseSaving || expenseRow === null) return;
    const cents = parseMMK(amount);
    if (
      cents === null ||
      cents <= 0 ||
      categoryId === null ||
      walletId === null
    ) {
      setExpenseError(t("inbox.convertExpenseForm"));
      return;
    }
    setExpenseSaving(true);
    setExpenseError(null);
    try {
      await inboxRepo.convertExpense(expenseRow.id, {
        amountCents: cents,
        categoryId,
        walletId,
        entryDate: entryDate === "" ? todayLocal() : entryDate,
        note: note.trim(),
      });
      toast.success(
        t("inbox.convertedToast", {
          target: t(TARGET_LABELS.expense),
        }),
      );
      setExpenseRow(null);
      reload();
    } catch (e) {
      setExpenseError(errText(e));
    } finally {
      setExpenseSaving(false);
    }
  };

  return (
    <MobileScreen>
      <LoadingMessage loading={loading && data === null} />
      <LoadMessage failed={failed} onRetry={reload} />
      {error !== null ? (
        <p className="mobile-error" role="alert">
          {error}
        </p>
      ) : null}
      {data !== null && open.length === 0 ? (
        <EmptyState>{t("mobile.inbox.empty")}</EmptyState>
      ) : null}
      <ul className="mobile-list" aria-label={t("mobile.inbox.listAria")}>
        {open.map((row) => (
          <li key={row.id} className="mobile-card">
            <p className="mobile-row-text">{row.body}</p>
            <span className="mobile-card-meta">
              {t("inbox.capturedAt", {
                date: formatDateTime(locale, row.created_at),
              })}
            </span>
            <div className="mobile-actions">
              {TARGET_BUTTONS.map(({ target, label }) => (
                <button
                  key={target}
                  type="button"
                  className={target === "expense" ? "btn" : "btn btn-primary"}
                  disabled={busy}
                  onClick={() => {
                    if (target === "expense") startExpense(row);
                    else void convert(row, target);
                  }}
                >
                  {t(label)}
                </button>
              ))}
              <button
                type="button"
                className="btn btn-ghost"
                disabled={busy}
                onClick={() => void archive(row)}
              >
                {t("inbox.archive")}
              </button>
              <ConfirmButton
                className="btn btn-ghost"
                what={t("mobile.inbox.deleteWhat")}
                disabled={busy}
                onConfirm={() => remove(row)}
              >
                {t("common.delete")}
              </ConfirmButton>
            </div>
          </li>
        ))}
      </ul>
      <div className="mobile-quick">
        <div className="mobile-section-head">
          <h2 className="mobile-section-title">{t("inbox.earlier")}</h2>
        </div>
        <button
          type="button"
          className="btn btn-ghost"
          aria-expanded={showEarlier}
          onClick={() => setShowEarlier((shown) => !shown)}
        >
          {showEarlier ? t("inbox.hide") : t("inbox.show")}
        </button>
        {showEarlier && data !== null ? (
          converted.length === 0 && archived.length === 0 ? (
            <p className="muted">{t("inbox.nothingEarlier")}</p>
          ) : (
            <ul className="mobile-list">
              {converted.map((row) => (
                <li key={`converted-${row.id}`} className="mobile-card">
                  <p className="mobile-row-text">{row.body}</p>
                  {row.converted_type !== null &&
                  row.converted_id !== null &&
                  row.converted_id > 0 ? (
                    isTargetLive(live, row) ? (
                      <button
                        type="button"
                        className="mobile-link-btn"
                        onClick={() =>
                          onOpenConverted(
                            row.converted_type as
                              | "note"
                              | "task"
                              | "journal"
                              | "expense",
                            row.converted_id as number,
                          )
                        }
                      >
                        {t("inbox.convertedTo", {
                          target: t(TARGET_LABELS[row.converted_type]),
                        })}
                      </button>
                    ) : (
                      <span className="mobile-card-meta">
                        {t("inbox.convertedGone", {
                          target: t(TARGET_LABELS[row.converted_type]),
                        })}
                      </span>
                    )
                  ) : (
                    <span className="mobile-card-meta">
                      {t("inbox.convertedOnly")}
                    </span>
                  )}
                  <ConfirmButton
                    className="btn btn-ghost"
                    what={t("mobile.inbox.deleteWhat")}
                    onConfirm={() => remove(row)}
                  >
                    {t("common.delete")}
                  </ConfirmButton>
                </li>
              ))}
              {archived.map((row) => (
                <li key={`archived-${row.id}`} className="mobile-card">
                  <p className="mobile-row-text">{row.body}</p>
                  <span className="mobile-card-meta">
                    {t("inbox.archivedAt", {
                      date: formatDateTime(locale, row.created_at),
                    })}
                  </span>
                  <div className="row-actions">
                    <button
                      type="button"
                      className="btn btn-ghost"
                      disabled={busy}
                      onClick={() => {
                        setBusy(true);
                        setError(null);
                        void inboxRepo
                          .unarchive(row.id)
                          .then(reload)
                          .catch((e) => setError(errText(e)))
                          .finally(() => setBusy(false));
                      }}
                    >
                      {t("notes.unarchive")}
                    </button>
                    <ConfirmButton
                      className="btn btn-ghost"
                      what={t("mobile.inbox.deleteWhat")}
                      onConfirm={() => remove(row)}
                    >
                      {t("common.delete")}
                    </ConfirmButton>
                  </div>
                </li>
              ))}
            </ul>
          )
        ) : null}
      </div>
      {expenseRow !== null ? (
        <Dialog
          sheet
          labelledBy="mobile-inbox-expense-title"
          onClose={() => setExpenseRow(null)}
          locked={expenseSaving}
        >
          <h2 className="editor-title" id="mobile-inbox-expense-title">
            {t("inbox.expenseTitle")}
          </h2>
          {wallets.length === 0 || categories.length === 0 ? (
            <p className="mobile-note">{t("mobile.inbox.noChoices")}</p>
          ) : null}
          <form
            className="mobile-form"
            onSubmit={(event) => {
              event.preventDefault();
              void saveExpense();
            }}
          >
            <label className="mobile-field">
              <span>{t("mobile.entry.amountLabel")}</span>
              <input
                className="input"
                type="text"
                inputMode="decimal"
                value={amount}
                disabled={expenseSaving}
                placeholder={t("mobile.entry.amountPlaceholder")}
                onChange={(event) => setAmount(event.currentTarget.value)}
              />
            </label>
            <label className="mobile-field">
              <span>{t("mobile.entry.categoryLabel")}</span>
              <select
                className="input"
                value={categoryId === null ? "" : String(categoryId)}
                disabled={expenseSaving}
                onChange={(event) =>
                  setCategoryId(
                    event.currentTarget.value === ""
                      ? null
                      : Number(event.currentTarget.value),
                  )
                }
              >
                <option value="">{t("mobile.inbox.chooseCategory")}</option>
                {categories.map((category) => (
                  <option key={category.id} value={category.id}>
                    {category.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="mobile-field">
              <span>{t("mobile.entry.walletLabel")}</span>
              <select
                className="input"
                value={walletId === null ? "" : String(walletId)}
                disabled={expenseSaving}
                onChange={(event) =>
                  setWalletId(
                    event.currentTarget.value === ""
                      ? null
                      : Number(event.currentTarget.value),
                  )
                }
              >
                <option value="">{t("mobile.inbox.chooseWallet")}</option>
                {wallets.map((wallet) => (
                  <option key={wallet.id} value={wallet.id}>
                    {wallet.name}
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
                disabled={expenseSaving}
                onChange={(event) => setEntryDate(event.currentTarget.value)}
              />
            </label>
            <label className="mobile-field">
              <span>{t("mobile.entry.noteLabel")}</span>
              <input
                className="input"
                type="text"
                value={note}
                disabled={expenseSaving}
                onChange={(event) => setNote(event.currentTarget.value)}
              />
            </label>
            {amount.trim() !== "" && parseMMK(amount) !== null ? (
              <p className="mobile-card-meta">
                {formatMMK(parseMMK(amount) ?? 0, locale)}
              </p>
            ) : null}
            {expenseError !== null ? (
              <p className="mobile-error" role="alert">
                {expenseError}
              </p>
            ) : null}
            <div className="row-actions">
              <button
                type="button"
                className="btn btn-ghost"
                disabled={expenseSaving}
                onClick={() => setExpenseRow(null)}
              >
                {t("common.cancel")}
              </button>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={expenseSaving}
              >
                {expenseSaving ? t("inbox.converting") : t("inbox.saveExpense")}
              </button>
            </div>
          </form>
        </Dialog>
      ) : null}
    </MobileScreen>
  );
}
