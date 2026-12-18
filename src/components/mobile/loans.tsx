// The phone's Loans screen: repayment, edit/delete and the create form.

import { useCallback, useEffect, useRef, useState } from "react";
import { loansRepo } from "../../data/app.ts";
import { todayLocal } from "../../lib/dates.ts";
import { errText } from "../../lib/errors.ts";
import { formatDate } from "../../lib/format.ts";
import { loanFormReady, loanStateKey } from "../../lib/mobileCreate.ts";
import { formatMMK, parseMMK } from "../../lib/money.ts";
import type { LoanDirection, LoanRow } from "../../lib/types.ts";
import { ConfirmButton } from "../ConfirmButton.tsx";
import { Dialog } from "../Dialog.tsx";
import { EmptyState } from "../EmptyState.tsx";
import { HelpTip } from "../HelpTip.tsx";
import { useLocale, useT } from "../useTranslation.ts";
import {
  LoadingMessage,
  LoadMessage,
  SaveMessage,
  useLoad,
} from "./common.tsx";

/**
 * The Loans screen: lent and borrowed loans with counterparty, amount,
 * direction and note. Open loans can take a repayment through the shared
 * serialized write, which never pays more than what is left.
 */
export function LoansScreen({
  onCompose,
  focusId = null,
}: {
  onCompose: () => void;
  /** A loan opened from search: open its edit surface once it has loaded. */
  focusId?: number | null;
}) {
  const t = useT();
  const locale = useLocale();
  const load = useCallback(
    () => loansRepo.listLoansWithState(todayLocal()),
    [],
  );
  const { data, failed, loading, reload } = useLoad(load);
  const loans = data ?? [];
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [payingId, setPayingId] = useState<number | null>(null);
  const [repayAmount, setRepayAmount] = useState("");
  const [payBusy, setPayBusy] = useState(false);
  const [editing, setEditing] = useState<LoanRow | null>(null);
  const focusedRef = useRef<number | null>(null);

  useEffect(() => {
    if (focusId === null || data === null || focusedRef.current === focusId) {
      return;
    }
    focusedRef.current = focusId;
    const loan = data.find((row) => row.id === focusId);
    if (loan !== undefined) setEditing(loan);
  }, [focusId, data]);

  const startRepay = (loan: LoanRow & { remaining_cents: number }) => {
    setPayingId(loan.id);
    setRepayAmount((loan.remaining_cents / 100).toFixed(2));
    setError(null);
  };

  const repay = async (id: number) => {
    if (payBusy) return;
    const cents = parseMMK(repayAmount);
    if (cents === null || cents <= 0) return;
    setPayBusy(true);
    setError(null);
    setNotice(null);
    try {
      const appliedCents = await loansRepo.recordRepayment(id, cents);
      if (appliedCents < cents) {
        setNotice(
          t("mobile.loan.appliedCapped", {
            amount: formatMMK(appliedCents, locale),
          }),
        );
      }
      setPayingId(null);
      setRepayAmount("");
      reload();
    } catch (e) {
      setError(errText(e));
    } finally {
      setPayBusy(false);
    }
  };

  const remove = async (id: number) => {
    setError(null);
    try {
      await loansRepo.deleteLoan(id);
      if (payingId === id) setPayingId(null);
      if (editing?.id === id) setEditing(null);
      reload();
    } catch (e) {
      setError(errText(e));
    }
  };

  return (
    <section className="mobile-page">
      <div className="mobile-section-head">
        <p className="mobile-section-kicker">{t("nav.loans")}</p>
        <HelpTip text={t("mobile.loan.noRepayment")} />
      </div>
      <div className="mobile-actions">
        <button type="button" className="btn btn-primary" onClick={onCompose}>
          {t("mobile.loan.new")}
        </button>
      </div>
      <LoadingMessage loading={loading && data === null} />
      <LoadMessage failed={failed} onRetry={reload} />
      {notice !== null ? (
        <p className="mobile-note" role="status">
          {notice}
        </p>
      ) : null}
      {error !== null ? (
        <p className="mobile-error" role="alert">
          {error}
        </p>
      ) : null}
      {data !== null && loans.length === 0 ? (
        <EmptyState>{t("mobile.loan.empty")}</EmptyState>
      ) : null}
      <ul className="mobile-list" aria-label={t("mobile.loan.listAria")}>
        {loans.map((loan) => (
          <li key={loan.id} className="mobile-card">
            <span className="mobile-wallet-line">
              <span className="mobile-card-title">{loan.counterparty}</span>
              <span className="mobile-card-title">
                {formatMMK(loan.amount_cents, locale)}
              </span>
            </span>
            <span className="mobile-card-meta">
              {loan.direction === "lent"
                ? t("mobile.loan.lent")
                : t("mobile.loan.borrowed")}
              {" · "}
              {t(loanStateKey(loan.state))}
              {loan.due_date !== null
                ? ` · ${t("mobile.loan.due", {
                    date: formatDate(locale, loan.due_date),
                  })}`
                : ""}
              {loan.note.trim() !== "" ? ` — ${loan.note}` : ""}
            </span>
            <span className="mobile-card-meta">
              {t("loans.repaid", {
                repaid: formatMMK(loan.repaid_cents, locale),
                total: formatMMK(loan.amount_cents, locale),
              })}
              {loan.state !== "closed"
                ? ` · ${t("mobile.loan.remaining", {
                    amount: formatMMK(loan.remaining_cents, locale),
                  })}`
                : ""}
            </span>
            {payingId === loan.id ? (
              <span className="mobile-habit-amount">
                <input
                  className="input"
                  type="text"
                  inputMode="decimal"
                  value={repayAmount}
                  disabled={payBusy}
                  aria-label={t("loans.repayAmountAria", {
                    name: loan.counterparty,
                  })}
                  onChange={(event) =>
                    setRepayAmount(event.currentTarget.value)
                  }
                />
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={
                    payBusy ||
                    parseMMK(repayAmount) === null ||
                    (parseMMK(repayAmount) ?? 0) <= 0
                  }
                  onClick={() => void repay(loan.id)}
                >
                  {payBusy ? t("loans.saving") : t("common.save")}
                </button>
                <button
                  type="button"
                  className="btn btn-ghost"
                  disabled={payBusy}
                  onClick={() => setPayingId(null)}
                >
                  {t("common.cancel")}
                </button>
              </span>
            ) : null}
            <span className="row-actions">
              {loan.state !== "closed" && payingId !== loan.id ? (
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => startRepay(loan)}
                >
                  {t("loans.recordRepayment")}
                </button>
              ) : null}
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => setEditing(loan)}
              >
                {t("common.edit")}
              </button>
              <ConfirmButton
                className="btn btn-ghost"
                what={t(
                  loan.repaid_cents > 0
                    ? "loans.deleteRepaidWhat"
                    : "loans.deleteWhat",
                  { name: loan.counterparty },
                )}
                onConfirm={() => remove(loan.id)}
              >
                {t("common.delete")}
              </ConfirmButton>
            </span>
          </li>
        ))}
      </ul>
      <button
        type="button"
        className="mobile-link-btn"
        onClick={reload}
        hidden={!failed}
      >
        {t("common.tryAgain")}
      </button>
      {editing !== null ? (
        <LoanEditDialog
          loan={editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            reload();
          }}
        />
      ) : null}
    </section>
  );
}

/** Edit a loan over the shared partial update (refuses below what is repaid). */
function LoanEditDialog({
  loan,
  onClose,
  onSaved,
}: {
  loan: LoanRow;
  onClose: () => void;
  onSaved: () => void;
}) {
  const t = useT();
  const [direction, setDirection] = useState<LoanDirection>(loan.direction);
  const [counterparty, setCounterparty] = useState(loan.counterparty);
  const [amount, setAmount] = useState((loan.amount_cents / 100).toFixed(2));
  const [dueDate, setDueDate] = useState(loan.due_date ?? "");
  const [note, setNote] = useState(loan.note);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const amountCents = parseMMK(amount);
  const ready = loanFormReady({ counterparty, amountCents });

  const save = async () => {
    if (!ready || saving || amountCents === null) return;
    setSaving(true);
    setError(null);
    try {
      await loansRepo.updateLoan(loan.id, {
        counterparty: counterparty.trim(),
        direction,
        amountCents,
        dueDate: dueDate === "" ? null : dueDate,
        note: note.trim(),
      });
      onSaved();
    } catch (e) {
      setError(errText(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      labelledBy="mobile-loan-edit-title"
      onClose={onClose}
      locked={saving}
    >
      <h2 className="editor-title" id="mobile-loan-edit-title">
        {t("loans.edit", { name: loan.counterparty })}
      </h2>
      <form
        className="mobile-form"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <label className="mobile-field">
          <span>{t("mobile.loan.directionLabel")}</span>
          <select
            className="input"
            value={direction}
            disabled={saving}
            onChange={(event) => {
              setDirection(
                event.currentTarget.value === "borrowed" ? "borrowed" : "lent",
              );
            }}
          >
            <option value="lent">{t("mobile.loan.lent")}</option>
            <option value="borrowed">{t("mobile.loan.borrowed")}</option>
          </select>
        </label>
        <label className="mobile-field">
          <span>{t("mobile.loan.counterpartyLabel")}</span>
          <input
            className="input"
            type="text"
            value={counterparty}
            disabled={saving}
            onChange={(event) => setCounterparty(event.currentTarget.value)}
          />
        </label>
        <label className="mobile-field">
          <span>{t("mobile.loan.amountLabel")}</span>
          <input
            className="input"
            type="text"
            inputMode="decimal"
            value={amount}
            disabled={saving}
            onChange={(event) => setAmount(event.currentTarget.value)}
          />
        </label>
        <label className="mobile-field">
          <span>{t("mobile.loan.dueLabel")}</span>
          <input
            className="input"
            type="date"
            value={dueDate}
            disabled={saving}
            onChange={(event) => setDueDate(event.currentTarget.value)}
          />
        </label>
        <label className="mobile-field">
          <span>{t("loans.noteField")}</span>
          <input
            className="input"
            type="text"
            value={note}
            placeholder={t("loans.notePlaceholder")}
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
            {saving ? t("notes.saving") : t("common.saveChanges")}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/** The loan create form. A saved loan starts unpaid; note is optional. */
export function LoanCompose({ onDone }: { onDone: () => void }) {
  const t = useT();
  const [direction, setDirection] = useState<LoanDirection>("lent");
  const [counterparty, setCounterparty] = useState("");
  const [amount, setAmount] = useState("");
  const [dueDate, setDueDate] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);

  const amountCents = parseMMK(amount);
  const ready = loanFormReady({ counterparty, amountCents });
  const amountProblem =
    amount.trim() !== "" && (amountCents === null || amountCents <= 0);

  const save = async () => {
    if (!ready || busy) return;
    setBusy(true);
    setSaveFailed(false);
    try {
      await loansRepo.createLoan({
        counterparty: counterparty.trim(),
        direction,
        amountCents: amountCents ?? 0,
        dueDate: dueDate === "" ? null : dueDate,
        note: note.trim(),
      });
      onDone();
    } catch {
      setSaveFailed(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="mobile-page">
      <form
        className="mobile-form"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <label className="mobile-field">
          <span>{t("mobile.loan.directionLabel")}</span>
          <select
            className="input"
            value={direction}
            onChange={(event) => {
              setDirection(
                event.currentTarget.value === "borrowed" ? "borrowed" : "lent",
              );
            }}
          >
            <option value="lent">{t("mobile.loan.lent")}</option>
            <option value="borrowed">{t("mobile.loan.borrowed")}</option>
          </select>
        </label>
        <label className="mobile-field">
          <span>{t("mobile.loan.counterpartyLabel")}</span>
          <input
            className="input"
            type="text"
            value={counterparty}
            placeholder={t("mobile.loan.counterpartyPlaceholder")}
            onChange={(event) => setCounterparty(event.currentTarget.value)}
          />
        </label>
        <label className="mobile-field">
          <span>{t("mobile.loan.amountLabel")}</span>
          <input
            className="input"
            type="text"
            inputMode="decimal"
            value={amount}
            placeholder={t("mobile.loan.amountPlaceholder")}
            aria-invalid={amountProblem}
            onChange={(event) => setAmount(event.currentTarget.value)}
          />
        </label>
        {amountProblem ? (
          <p className="mobile-error" role="alert">
            {t("mobile.entry.invalidAmount")}
          </p>
        ) : null}
        <label className="mobile-field">
          <span>{t("mobile.loan.dueLabel")}</span>
          <input
            className="input"
            type="date"
            value={dueDate}
            onChange={(event) => setDueDate(event.currentTarget.value)}
          />
        </label>
        <label className="mobile-field">
          <span>{t("loans.noteField")}</span>
          <input
            className="input"
            type="text"
            value={note}
            placeholder={t("loans.notePlaceholder")}
            onChange={(event) => setNote(event.currentTarget.value)}
          />
        </label>
        <SaveMessage failed={saveFailed} />
        <div className="mobile-actions">
          <button
            type="submit"
            className="btn btn-primary"
            disabled={busy || !ready}
          >
            {busy ? t("notes.saving") : t("mobile.loan.save")}
          </button>
        </div>
      </form>
    </section>
  );
}
