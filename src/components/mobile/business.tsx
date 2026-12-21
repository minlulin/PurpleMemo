// The phone's Business screen: open jobs (receivables) with payment, edit
// and delete; the shop directory with edit and delete; and the two create
// forms, one per kind.

import { useCallback, useEffect, useRef, useState } from "react";
import { budgetRepo, businessRepo } from "../../data/app.ts";
import type { ReceivableJob } from "../../lib/business.ts";
import { todayLocal } from "../../lib/dates.ts";
import { errText } from "../../lib/errors.ts";
import { formatDate } from "../../lib/format.ts";
import { jobFormReady, shopFormReady } from "../../lib/mobileCreate.ts";
import { formatMMK, parseMMK } from "../../lib/money.ts";
import type { ShopRow } from "../../lib/types.ts";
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

import { MobileScreen } from "./ui.tsx";
/**
 * The Business screen: what customers still owe (open jobs with their
 * remaining balance), record payment over the shared serialized write, edit
 * jobs and shops, and the lists the desktop deletes from.
 */
export function BusinessScreen({
  onCompose,
  focusId = null,
}: {
  onCompose: (id: "job" | "shop") => void;
  /** An open job opened from search: open its edit surface once it loads. */
  focusId?: number | null;
}) {
  const t = useT();
  const locale = useLocale();
  const load = useCallback(async () => {
    const [jobs, total, shops, wallets, history] = await Promise.all([
      businessRepo.listReceivable(),
      businessRepo.receivableTotal(),
      businessRepo.listShops(),
      budgetRepo.listWallets(),
      businessRepo.listHistory(),
    ]);
    return { jobs, total, shops, wallets, history };
  }, []);
  const { data, failed, loading, reload } = useLoad(load);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [payFor, setPayFor] = useState<number | null>(null);
  const [payAmount, setPayAmount] = useState("");
  const [payWallet, setPayWallet] = useState<number | null>(null);
  const [payBusy, setPayBusy] = useState(false);
  const [editingJob, setEditingJob] = useState<ReceivableJob | null>(null);
  const [editingShop, setEditingShop] = useState<ShopRow | null>(null);

  const jobs = data?.jobs ?? [];
  const shops = data?.shops ?? [];
  const wallets = data?.wallets ?? [];
  const history = data?.history ?? [];
  const shopNames = new Map(shops.map((shop) => [shop.id, shop.name]));
  const focusedRef = useRef<number | null>(null);

  useEffect(() => {
    if (focusId === null || data === null || focusedRef.current === focusId) {
      return;
    }
    focusedRef.current = focusId;
    const job = data.jobs.find((row) => row.id === focusId);
    if (job !== undefined) setEditingJob(job);
  }, [focusId, data]);

  const startPay = (job: ReceivableJob) => {
    setPayFor(job.id);
    setPayAmount((job.remaining_cents / 100).toFixed(2));
    setPayWallet(null);
    setError(null);
  };

  const pay = async (jobId: number) => {
    if (payBusy) return;
    const cents = parseMMK(payAmount);
    if (cents === null || cents <= 0 || payWallet === null) return;
    setPayBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await businessRepo.recordJobPayment({
        jobId,
        amountCents: cents,
        walletId: payWallet,
        date: todayLocal(),
      });
      setNotice(
        result.appliedCents < cents
          ? t("mobile.business.paymentCapped", {
              amount: formatMMK(result.appliedCents, locale),
            })
          : t("mobile.business.paymentSaved"),
      );
      setPayFor(null);
      setPayAmount("");
      setPayWallet(null);
      reload();
    } catch (e) {
      setError(errText(e));
    } finally {
      setPayBusy(false);
    }
  };

  const removeJob = async (id: number) => {
    setError(null);
    try {
      await businessRepo.deleteJob(id);
      if (editingJob?.id === id) setEditingJob(null);
      reload();
    } catch (e) {
      setError(errText(e));
    }
  };

  const removeShop = async (id: number) => {
    setError(null);
    try {
      await businessRepo.deleteShop(id);
      if (editingShop?.id === id) setEditingShop(null);
      reload();
    } catch (e) {
      setError(errText(e));
    }
  };

  return (
    <MobileScreen>
      <div className="mobile-actions">
        <button
          type="button"
          className="btn btn-primary"
          onClick={() => onCompose("job")}
        >
          {t("mobile.job.new")}
        </button>
        <button
          type="button"
          className="btn btn-ghost"
          onClick={() => onCompose("shop")}
        >
          {t("mobile.shop.new")}
        </button>
        <HelpTip text={t("mobile.job.noPayment")} />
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
      {data !== null ? (
        <div className="mobile-card">
          <span className="mobile-card-meta">
            {t("business.receivable.total")}
          </span>
          <span className="mobile-card-title">
            {formatMMK(data.total, locale)}
          </span>
        </div>
      ) : null}
      {data !== null && jobs.length === 0 ? (
        <EmptyState>{t("business.receivable.empty")}</EmptyState>
      ) : null}
      <ul className="mobile-list" aria-label={t("business.receivable.aria")}>
        {jobs.map((job) => (
          <li key={job.id} className="mobile-card">
            <span className="mobile-wallet-line">
              <span className="mobile-card-title">{job.title}</span>
              <span className="mobile-card-title">
                {formatMMK(job.total_cents, locale)}
              </span>
            </span>
            <span className="mobile-card-meta">
              {job.shop_id === null
                ? t("mobile.job.noShop")
                : (shopNames.get(job.shop_id) ?? t("mobile.job.deletedShop"))}
              {" · "}
              {formatDate(locale, job.job_date)}
            </span>
            <span className="mobile-card-meta">
              {t("business.jobs.paidOf", {
                paid: formatMMK(job.paid_cents, locale),
                total: formatMMK(job.total_cents, locale),
              })}
              {" · "}
              {t("business.jobs.left", {
                amount: formatMMK(job.remaining_cents, locale),
              })}
              {job.note.trim() !== "" ? ` — ${job.note}` : ""}
            </span>
            {payFor === job.id ? (
              <span className="mobile-quick">
                <input
                  className="input"
                  type="text"
                  inputMode="decimal"
                  value={payAmount}
                  disabled={payBusy}
                  aria-label={t("business.jobs.payAmountAria", {
                    title: job.title,
                  })}
                  onChange={(event) => setPayAmount(event.currentTarget.value)}
                />
                <select
                  className="input"
                  value={payWallet === null ? "" : String(payWallet)}
                  disabled={payBusy}
                  aria-label={t("business.jobs.payWalletAria")}
                  onChange={(event) =>
                    setPayWallet(
                      event.currentTarget.value === ""
                        ? null
                        : Number(event.currentTarget.value),
                    )
                  }
                >
                  <option value="">{t("business.walletPick")}</option>
                  {wallets.map((wallet) => (
                    <option key={wallet.id} value={wallet.id}>
                      {wallet.name}
                    </option>
                  ))}
                </select>
                {wallets.length === 0 ? (
                  <span className="mobile-card-meta">
                    {t("mobile.budget.noWallets")}
                  </span>
                ) : null}
                <span className="row-actions">
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={
                      payBusy ||
                      payWallet === null ||
                      parseMMK(payAmount) === null ||
                      (parseMMK(payAmount) ?? 0) <= 0
                    }
                    onClick={() => void pay(job.id)}
                  >
                    {payBusy
                      ? t("business.saving")
                      : t("business.jobs.savePayment")}
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    disabled={payBusy}
                    onClick={() => setPayFor(null)}
                  >
                    {t("common.cancel")}
                  </button>
                </span>
              </span>
            ) : null}
            <span className="row-actions">
              {payFor !== job.id ? (
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => startPay(job)}
                >
                  {t("business.jobs.recordPayment")}
                </button>
              ) : null}
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => setEditingJob(job)}
              >
                {t("common.edit")}
              </button>
              <ConfirmButton
                className="btn btn-ghost"
                what={t(
                  job.paid_cents > 0
                    ? "business.jobs.deletePaidWhat"
                    : "business.jobs.deleteWhat",
                  { title: job.title },
                )}
                onConfirm={() => removeJob(job.id)}
              >
                {t("common.delete")}
              </ConfirmButton>
            </span>
          </li>
        ))}
      </ul>
      {history.length > 0 ? (
        <>
          <div className="mobile-section-head">
            <h2 className="mobile-section-title">
              {t("mobile.business.paidHistory")}
            </h2>
          </div>
          <ul
            className="mobile-list"
            aria-label={t("mobile.business.paidHistory")}
          >
            {history.map((job) => (
              <li key={`paid-${job.id}`} className="mobile-card">
                <span className="mobile-row-text">{job.title}</span>
                <span className="mobile-card-meta">
                  {[
                    formatMMK(job.total_cents, locale),
                    formatDate(locale, job.job_date),
                    job.shop_id === null
                      ? t("mobile.job.noShop")
                      : (shopNames.get(job.shop_id) ??
                        t("mobile.job.deletedShop")),
                  ].join(" · ")}
                </span>
                {job.note.trim() !== "" ? (
                  <span className="mobile-card-meta">{job.note}</span>
                ) : null}
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {shops.length > 0 ? (
        <>
          <div className="mobile-section-head">
            <h2 className="mobile-section-title">{t("business.shops.aria")}</h2>
          </div>
          <ul className="mobile-list" aria-label={t("business.shops.aria")}>
            {shops.map((shop) => (
              <li key={shop.id} className="mobile-card">
                <span className="mobile-wallet-line">
                  <span className="mobile-card-title">{shop.name}</span>
                  {shop.phone !== "" ? (
                    <a className="mobile-card-meta" href={`tel:${shop.phone}`}>
                      {shop.phone}
                    </a>
                  ) : null}
                </span>
                {shop.address.trim() !== "" ? (
                  <span className="mobile-card-meta">{shop.address}</span>
                ) : null}
                {shop.notes.trim() !== "" ? (
                  <span className="mobile-card-meta">{shop.notes}</span>
                ) : null}
                <span className="row-actions">
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={() => setEditingShop(shop)}
                  >
                    {t("common.edit")}
                  </button>
                  <ConfirmButton
                    className="btn btn-ghost"
                    what={t("business.shops.deleteWhat", { name: shop.name })}
                    onConfirm={() => removeShop(shop.id)}
                  >
                    {t("common.delete")}
                  </ConfirmButton>
                </span>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      <button
        type="button"
        className="mobile-link-btn"
        onClick={reload}
        hidden={!failed}
      >
        {t("common.tryAgain")}
      </button>
      {editingJob !== null ? (
        <JobEditDialog
          job={editingJob}
          shops={shops}
          onClose={() => setEditingJob(null)}
          onSaved={() => {
            setEditingJob(null);
            reload();
          }}
        />
      ) : null}
      {editingShop !== null ? (
        <ShopEditDialog
          shop={editingShop}
          onClose={() => setEditingShop(null)}
          onSaved={() => {
            setEditingShop(null);
            reload();
          }}
        />
      ) : null}
    </MobileScreen>
  );
}

/** Edit an open job over the shared update (refuses total below paid). */
function JobEditDialog({
  job,
  shops,
  onClose,
  onSaved,
}: {
  job: ReceivableJob;
  shops: ShopRow[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const t = useT();
  const [title, setTitle] = useState(job.title);
  const [shopId, setShopId] = useState(job.shop_id);
  const [total, setTotal] = useState((job.total_cents / 100).toFixed(2));
  const [jobDate, setJobDate] = useState(job.job_date);
  const [warrantyDays, setWarrantyDays] = useState(
    job.warranty_days === null ? "" : String(job.warranty_days),
  );
  const [note, setNote] = useState(job.note);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const totalCents = parseMMK(total);
  const ready =
    jobFormReady({ title, totalCents }) &&
    jobDate !== "" &&
    (warrantyDays.trim() === "" ||
      (Number.isInteger(Number(warrantyDays)) && Number(warrantyDays) > 0));
  const warranty = Number(warrantyDays);

  const save = async () => {
    if (!ready || saving || totalCents === null) return;
    setSaving(true);
    setError(null);
    try {
      await businessRepo.updateJob(job.id, {
        title: title.trim(),
        shopId,
        totalCents,
        jobDate,
        warrantyDays:
          warrantyDays.trim() !== "" &&
          Number.isInteger(warranty) &&
          warranty > 0
            ? warranty
            : null,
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
      sheet
      labelledBy="mobile-job-edit-title"
      onClose={onClose}
      locked={saving}
    >
      <h2 className="editor-title" id="mobile-job-edit-title">
        {t("business.jobs.edit", { title: job.title })}
      </h2>
      <form
        className="mobile-form"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <label className="mobile-field">
          <span>{t("mobile.job.titleLabel")}</span>
          <input
            className="input"
            type="text"
            value={title}
            disabled={saving}
            onChange={(event) => setTitle(event.currentTarget.value)}
          />
        </label>
        <label className="mobile-field">
          <span>{t("mobile.job.totalLabel")}</span>
          <input
            className="input"
            type="text"
            inputMode="decimal"
            value={total}
            disabled={saving}
            onChange={(event) => setTotal(event.currentTarget.value)}
          />
        </label>
        <label className="mobile-field">
          <span>{t("mobile.job.shopLabel")}</span>
          <select
            className="input"
            value={shopId === null ? "" : String(shopId)}
            disabled={saving}
            onChange={(event) =>
              setShopId(
                event.currentTarget.value === ""
                  ? null
                  : Number(event.currentTarget.value),
              )
            }
          >
            <option value="">{t("mobile.job.shopNone")}</option>
            {shops.map((shop) => (
              <option key={shop.id} value={shop.id}>
                {shop.name}
              </option>
            ))}
          </select>
        </label>
        <label className="mobile-field">
          <span>{t("mobile.job.dateLabel")}</span>
          <input
            className="input"
            type="date"
            value={jobDate}
            disabled={saving}
            onChange={(event) => setJobDate(event.currentTarget.value)}
          />
        </label>
        <label className="mobile-field">
          <span>{t("business.jobs.warrantyField")}</span>
          <input
            className="input"
            type="number"
            min={1}
            inputMode="numeric"
            value={warrantyDays}
            placeholder={t("business.jobs.warrantyPlaceholder")}
            disabled={saving}
            onChange={(event) => setWarrantyDays(event.currentTarget.value)}
          />
        </label>
        <label className="mobile-field">
          <span>{t("business.jobs.noteField")}</span>
          <input
            className="input"
            type="text"
            value={note}
            placeholder={t("business.jobs.notePlaceholder")}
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
            {saving ? t("business.saving") : t("common.saveChanges")}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/** Edit a shop over the shared update; jobs keep their link. */
function ShopEditDialog({
  shop,
  onClose,
  onSaved,
}: {
  shop: ShopRow;
  onClose: () => void;
  onSaved: () => void;
}) {
  const t = useT();
  const [name, setName] = useState(shop.name);
  const [phone, setPhone] = useState(shop.phone);
  const [address, setAddress] = useState(shop.address);
  const [notes, setNotes] = useState(shop.notes);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const ready = shopFormReady({ name });

  const save = async () => {
    if (!ready || saving) return;
    setSaving(true);
    setError(null);
    try {
      await businessRepo.updateShop(shop.id, {
        name: name.trim(),
        phone: phone.trim(),
        address: address.trim(),
        notes: notes.trim(),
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
      sheet
      labelledBy="mobile-shop-edit-title"
      onClose={onClose}
      locked={saving}
    >
      <h2 className="editor-title" id="mobile-shop-edit-title">
        {t("mobile.shop.editTitle")}
      </h2>
      <form
        className="mobile-form"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <label className="mobile-field">
          <span>{t("mobile.shop.nameLabel")}</span>
          <input
            className="input"
            type="text"
            value={name}
            disabled={saving}
            onChange={(event) => setName(event.currentTarget.value)}
          />
        </label>
        <label className="mobile-field">
          <span>{t("mobile.shop.phoneLabel")}</span>
          <input
            className="input"
            type="tel"
            value={phone}
            disabled={saving}
            onChange={(event) => setPhone(event.currentTarget.value)}
          />
        </label>
        <label className="mobile-field">
          <span>{t("business.shops.addressField")}</span>
          <input
            className="input"
            type="text"
            value={address}
            placeholder={t("business.shops.streetPlaceholder")}
            disabled={saving}
            onChange={(event) => setAddress(event.currentTarget.value)}
          />
        </label>
        <label className="mobile-field">
          <span>{t("business.shops.notesField")}</span>
          <input
            className="input"
            type="text"
            value={notes}
            placeholder={t("business.shops.notesFieldPlaceholder")}
            disabled={saving}
            onChange={(event) => setNotes(event.currentTarget.value)}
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
            {saving ? t("business.saving") : t("common.saveChanges")}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/**
 * The job create form, opened from the FAB speed-dial or the Business screen.
 * It has no payment field: a saved job is open, unpaid, and worth its total.
 */
export function JobCompose({ onDone }: { onDone: () => void }) {
  const t = useT();
  const load = useCallback(() => businessRepo.listShops(), []);
  const { data, failed, loading, reload } = useLoad(load);
  const [title, setTitle] = useState("");
  const [shopId, setShopId] = useState<number | null>(null);
  const [total, setTotal] = useState("");
  const [jobDate, setJobDate] = useState(() => todayLocal());
  const [busy, setBusy] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);

  const shops = data ?? [];
  const totalCents = parseMMK(total);
  const ready = jobFormReady({ title, totalCents });
  const amountProblem =
    total.trim() !== "" && (totalCents === null || totalCents <= 0);

  const save = async () => {
    if (!ready || busy) return;
    setBusy(true);
    setSaveFailed(false);
    try {
      await businessRepo.createJob({
        title: title.trim(),
        shopId,
        totalCents: totalCents ?? 0,
        jobDate: jobDate === "" ? todayLocal() : jobDate,
      });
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
      <form
        className="mobile-form"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <label className="mobile-field">
          <span>{t("mobile.job.titleLabel")}</span>
          <input
            className="input"
            type="text"
            value={title}
            placeholder={t("mobile.job.titlePlaceholder")}
            onChange={(event) => setTitle(event.currentTarget.value)}
          />
        </label>
        <label className="mobile-field">
          <span>{t("mobile.job.totalLabel")}</span>
          <input
            className="input"
            type="text"
            inputMode="decimal"
            value={total}
            placeholder={t("mobile.job.totalPlaceholder")}
            aria-invalid={amountProblem}
            onChange={(event) => setTotal(event.currentTarget.value)}
          />
        </label>
        {amountProblem ? (
          <p className="mobile-error" role="alert">
            {t("mobile.entry.invalidAmount")}
          </p>
        ) : null}
        <label className="mobile-field">
          <span>{t("mobile.job.shopLabel")}</span>
          <select
            className="input"
            value={shopId === null ? "" : String(shopId)}
            onChange={(event) => {
              const value = event.currentTarget.value;
              setShopId(value === "" ? null : Number(value));
            }}
          >
            <option value="">{t("mobile.job.shopNone")}</option>
            {shops.map((shop) => (
              <option key={shop.id} value={shop.id}>
                {shop.name}
              </option>
            ))}
          </select>
        </label>
        <label className="mobile-field">
          <span>{t("mobile.job.dateLabel")}</span>
          <input
            className="input"
            type="date"
            value={jobDate}
            onChange={(event) => setJobDate(event.currentTarget.value)}
          />
        </label>
        <SaveMessage failed={saveFailed} />
        <div className="mobile-actions">
          <button
            type="submit"
            className="btn btn-primary"
            disabled={busy || !ready}
          >
            {busy ? t("notes.saving") : t("mobile.job.save")}
          </button>
        </div>
      </form>
    </MobileScreen>
  );
}

/**
 * The shop create form (F-3), opened from the Business screen. A name is
 * the whole requirement — a new shop walking in is the quick-capture case,
 * and a job for it could not be recorded until the shop existed.
 */
export function ShopCompose({ onDone }: { onDone: () => void }) {
  const t = useT();
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [busy, setBusy] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);

  const ready = shopFormReady({ name });

  const save = async () => {
    if (!ready || busy) return;
    setBusy(true);
    setSaveFailed(false);
    try {
      await businessRepo.createShop({
        name: name.trim(),
        phone: phone.trim() === "" ? undefined : phone.trim(),
      });
      onDone();
    } catch {
      setSaveFailed(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <MobileScreen>
      <form
        className="mobile-form"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <label className="mobile-field">
          <span>{t("mobile.shop.nameLabel")}</span>
          <input
            className="input"
            type="text"
            value={name}
            placeholder={t("mobile.shop.namePlaceholder")}
            onChange={(event) => setName(event.currentTarget.value)}
          />
        </label>
        <label className="mobile-field">
          <span>{t("mobile.shop.phoneLabel")}</span>
          <input
            className="input"
            type="tel"
            value={phone}
            placeholder={t("mobile.shop.phonePlaceholder")}
            onChange={(event) => setPhone(event.currentTarget.value)}
          />
        </label>
        <SaveMessage failed={saveFailed} />
        <div className="mobile-actions">
          <button
            type="submit"
            className="btn btn-primary"
            disabled={busy || !ready}
          >
            {busy ? t("notes.saving") : t("mobile.shop.save")}
          </button>
        </div>
      </form>
    </MobileScreen>
  );
}
