import { useCallback, useEffect, useRef, useState } from "react";
import { ConfirmButton } from "../components/ConfirmButton.tsx";
import { EmptyState } from "../components/EmptyState.tsx";
import { HelpTip } from "../components/HelpTip.tsx";
import { IconSpinner, IconTrash } from "../components/icons.tsx";
import { LoadErrorBanner } from "../components/LoadErrorBanner.tsx";
import { LoadMore } from "../components/LoadMore.tsx";
import { Skeleton } from "../components/Skeleton.tsx";
import { useToast } from "../components/Toast.tsx";
import { useLocale, useT } from "../components/useTranslation.ts";
import { trashRepo } from "../data/app.ts";
import { addDays } from "../lib/dates.ts";
import { errText } from "../lib/errors.ts";
import { formatDate, formatDateTime, formatNumber } from "../lib/format.ts";
import type { MessageKey } from "../lib/i18n.ts";
import { LIST_PAGE_SIZE, moreRows } from "../lib/paging.ts";
import {
  TRASH_MAX_ITEMS,
  TRASH_RETENTION_DAYS,
  type TrashListItem,
} from "../lib/trash.ts";

const TYPE_LABELS: Record<TrashListItem["entity_type"], MessageKey> = {
  note: "trash.type.note",
  task: "trash.type.task",
  contact: "trash.type.contact",
  memory: "trash.type.memory",
  journal_entry: "trash.type.journalEntry",
  shopping_list: "trash.type.shoppingList",
  shopping_item: "trash.type.shoppingItem",
  wallet: "trash.type.wallet",
  income_category: "trash.type.incomeCategory",
  expense_category: "trash.type.expenseCategory",
  income_entry: "trash.type.incomeEntry",
  expense_entry: "trash.type.expenseEntry",
  transfer: "trash.type.transfer",
  schedule: "trash.type.schedule",
  schedule_draft: "trash.type.scheduleDraft",
  entry_rule: "trash.type.entryRule",
  entry_split: "trash.type.entrySplit",
  category_target: "trash.type.categoryTarget",
  shop: "trash.type.shop",
  job: "trash.type.job",
  job_payment: "trash.type.jobPayment",
  loan: "trash.type.loan",
  loan_repayment: "trash.type.loanRepayment",
};

export default function TrashPage() {
  const toast = useToast();
  const t = useT();
  const locale = useLocale();
  const [items, setItems] = useState<TrashListItem[]>([]);
  // Total rows in Trash, loaded with the page: bulk restore/empty act on
  // every row, so their confirmations state this, never the page length.
  // Null until a load lands — bulk actions wait for a known total.
  const [total, setTotal] = useState<number | null>(null);
  // Bounded browse read (audit M8): the page grows the cap, it never hides a
  // row behind it.
  const [limit, setLimit] = useState(LIST_PAGE_SIZE);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const busyRef = useRef(false);

  const reload = useCallback(async () => {
    setLoadFailed(false);
    try {
      const [page, count] = await Promise.all([
        trashRepo.list(limit),
        trashRepo.count(),
      ]);
      setItems(page);
      setTotal(count);
      setError(null);
      setLoadFailed(false);
    } catch {
      setLoadFailed(true);
      setTotal(null);
    } finally {
      setLoading(false);
    }
  }, [limit]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const run = async (
    id: number,
    action: () => Promise<void>,
    message: string,
  ) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusyId(id);
    setError(null);
    try {
      await action();
      await reload();
      toast.success(message);
    } catch (cause) {
      const message = errText(cause);
      setError(message);
      toast.error(message);
    } finally {
      busyRef.current = false;
      setBusyId(null);
    }
  };

  const permanentlyDelete = (id: number) =>
    run(
      id,
      () => trashRepo.removePermanently(id),
      t("trash.permanentlyDeleted"),
    );

  const runBulk = async (action: () => Promise<void>, message: string) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBulkBusy(true);
    setError(null);
    try {
      await action();
      await reload();
      toast.success(message);
    } catch (cause) {
      const text = errText(cause);
      setError(text);
      toast.error(text);
    } finally {
      busyRef.current = false;
      setBulkBusy(false);
    }
  };

  const expiresOn = (deletedAt: string) =>
    formatDate(locale, addDays(deletedAt.slice(0, 10), TRASH_RETENTION_DAYS));

  return (
    <div className="budget-page">
      <header className="page-header">
        <div className="page-header-main">
          <div className="page-title-row">
            <span className="page-icon-badge">
              <IconTrash className="icon" />
            </span>
            <div>
              <h2 className="editor-title">{t("trash.title")}</h2>
            </div>
            <HelpTip
              text={t("trash.subtitle", {
                days: TRASH_RETENTION_DAYS,
                max: formatNumber(locale, TRASH_MAX_ITEMS),
              })}
            />
          </div>
        </div>
      </header>

      <p className="muted">{t("trash.notice")}</p>
      {!loading && total !== null && total > 0 ? (
        <div className="editor-row">
          <ConfirmButton
            className="btn"
            what={t("trash.restoreAll")}
            confirmLabel={t("trash.restoreAllWhat", { count: total })}
            disabled={busyId !== null || bulkBusy}
            onConfirm={() =>
              runBulk(() => trashRepo.restoreAll(), t("trash.restoredAll"))
            }
          >
            {t("trash.restoreAll")}
          </ConfirmButton>
          <ConfirmButton
            className="btn btn-danger"
            what={t("trash.emptyTrash")}
            confirmLabel={t("trash.emptyTrashWhat", { count: total })}
            disabled={busyId !== null || bulkBusy}
            onConfirm={() =>
              runBulk(() => trashRepo.emptyAll(), t("trash.emptied"))
            }
          >
            {t("trash.emptyTrash")}
          </ConfirmButton>
        </div>
      ) : null}
      <LoadErrorBanner failed={loadFailed} onRetry={() => void reload()} />
      {error !== null ? (
        <p className="alert alert-error" role="alert">
          {error}
        </p>
      ) : null}
      {loading ? (
        <div className="dashboard-grid">
          <Skeleton variant="card" />
          <Skeleton variant="card" />
        </div>
      ) : loadFailed && items.length === 0 ? null : items.length === 0 ? (
        <section className="settings-section">
          <EmptyState>{t("trash.empty")}</EmptyState>
        </section>
      ) : (
        <ul className="budget-list">
          {items.map((item) => (
            <li key={item.id} className="budget-row">
              <div className="row-main">
                <p className="row-title">
                  {item.titleKey !== null ? t(item.titleKey) : item.title}
                </p>
                {/* §13.2: a conflict copy says so, and shows the value that
                    won beside it, so the user compares before restoring. */}
                {item.conflict && (
                  <p className="row-sub">
                    {item.conflict.label} ·{" "}
                    {t("trash.conflictWon", {
                      value:
                        item.conflict.wonKey !== null
                          ? t(item.conflict.wonKey)
                          : item.conflict.won,
                    })}
                  </p>
                )}
                <p className="row-sub">
                  {t("trash.deletedAtExpires", {
                    type: t(TYPE_LABELS[item.entity_type]),
                    date: formatDateTime(locale, item.deleted_at),
                    expires: expiresOn(item.deleted_at),
                  })}
                </p>
              </div>
              <span className="row-actions">
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={busyId !== null || bulkBusy}
                  onClick={() =>
                    void run(
                      item.id,
                      () => trashRepo.restore(item.id),
                      t("trash.restored"),
                    )
                  }
                >
                  {busyId === item.id && <IconSpinner className="icon" />}
                  {t("trash.restore")}
                </button>
                <ConfirmButton
                  className="btn btn-ghost"
                  what={t("trash.deleteWhat")}
                  disabled={busyId !== null || bulkBusy}
                  onConfirm={() => permanentlyDelete(item.id)}
                >
                  {t("trash.deletePermanently")}
                </ConfirmButton>
              </span>
            </li>
          ))}
        </ul>
      )}
      {!loading && items.length > 0 ? (
        <LoadMore
          shown={items.length}
          limit={limit}
          onMore={() => setLimit(moreRows(limit))}
        />
      ) : null}
    </div>
  );
}
