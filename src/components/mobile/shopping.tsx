// The phone's Shopping screen and its item form.

import { useCallback, useEffect, useRef, useState } from "react";
import { shoppingRepo } from "../../data/app.ts";
import type { MessageKey } from "../../lib/i18n.ts";
import type { ShoppingItemRow, ShoppingListRow } from "../../lib/types.ts";
import { ConfirmButton } from "../ConfirmButton.tsx";
import { EmptyState } from "../EmptyState.tsx";
import { useT } from "../useTranslation.ts";
import {
  LoadingMessage,
  LoadMessage,
  SaveMessage,
  useLoad,
} from "./common.tsx";

/** Last viewed list, kept across tab returns and into the compose form. */
let lastShoppingListId: number | null = null;

export function ShoppingScreen({
  onCompose,
  focusId = null,
}: {
  onCompose: () => void;
  /** A shopping list opened from search: select the list that holds the item. */
  focusId?: number | null;
}) {
  const t = useT();
  const load = useCallback(() => shoppingRepo.listLists(), []);
  const { data: lists, failed, loading, reload } = useLoad(load);
  const [selectedId, setSelectedId] = useState<number | null>(
    lastShoppingListId,
  );
  const [newList, setNewList] = useState("");
  const [creating, setCreating] = useState(false);
  const [items, setItems] = useState<ShoppingItemRow[]>([]);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [renameText, setRenameText] = useState("");
  const [actionError, setActionError] = useState<MessageKey | null>(null);
  const [itemsFailed, setItemsFailed] = useState(false);

  const all = lists ?? [];
  const selected = all.find((list) => list.id === selectedId) ?? all[0];
  const focusedRef = useRef<number | null>(null);

  useEffect(() => {
    if (focusId === null || lists === null || focusedRef.current === focusId) {
      return;
    }
    focusedRef.current = focusId;
    if (lists.some((list) => list.id === focusId)) setSelectedId(focusId);
  }, [focusId, lists]);

  // The item list follows the selected list; `reloadIfEmpty` re-reads the
  // lists after the create form adds one.
  useEffect(() => {
    if (selected === undefined) {
      setItems([]);
      return;
    }
    let cancelled = false;
    shoppingRepo
      .listItems(selected.id)
      .then((rows) => {
        if (!cancelled) {
          setItems(rows);
          setItemsFailed(false);
        }
      })
      .catch(() => {
        if (!cancelled) setItemsFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [selected]);

  const refreshItems = useCallback(async (listId: number) => {
    const rows = await shoppingRepo.listItems(listId);
    setItems(rows);
  }, []);

  const runItem = async (item: ShoppingItemRow, work: () => Promise<void>) => {
    if (busyId !== null) return;
    setBusyId(item.id);
    setActionError(null);
    try {
      await work();
      await refreshItems(item.list_id);
    } catch {
      setActionError("mobile.shopping.renameFailed");
    } finally {
      setBusyId(null);
    }
  };

  const toggleItem = (item: ShoppingItemRow) =>
    runItem(item, () => shoppingRepo.toggleItem(item.id, item.done === 0));

  const deleteItem = (item: ShoppingItemRow) =>
    runItem(item, () => shoppingRepo.deleteItem(item.id));

  const renameList = async () => {
    if (selected === undefined || busyId !== null) return;
    const name = renameText.trim();
    if (name === "") return;
    setBusyId(selected.id);
    setActionError(null);
    try {
      await shoppingRepo.renameList(selected.id, name);
      setRenaming(false);
      reload();
    } catch {
      setActionError("mobile.shopping.renameFailed");
    } finally {
      setBusyId(null);
    }
  };

  const deleteList = async () => {
    if (selected === undefined || busyId !== null) return;
    const id = selected.id;
    setBusyId(id);
    setActionError(null);
    try {
      await shoppingRepo.deleteList(id);
      setRenaming(false);
      setItems([]);
      const remaining = await shoppingRepo.listLists();
      setSelectedId(remaining[0]?.id ?? null);
      reload();
    } catch {
      setActionError("mobile.shopping.renameFailed");
    } finally {
      setBusyId(null);
    }
  };

  const createList = async () => {
    const name = newList.trim();
    if (name === "" || creating) return;
    setCreating(true);
    try {
      const id = await shoppingRepo.createList(name);
      setNewList("");
      lastShoppingListId = id;
      setSelectedId(id);
      reload();
    } catch {
      setActionError("mobile.shopping.renameFailed");
    } finally {
      setCreating(false);
    }
  };

  return (
    <section className="mobile-page">
      <p className="mobile-section-kicker">{t("nav.shopping")}</p>
      <div className="mobile-actions">
        <button
          type="button"
          className="btn btn-primary"
          onClick={onCompose}
          disabled={all.length === 0}
        >
          {t("mobile.addItem")}
        </button>
      </div>
      <LoadingMessage loading={loading && lists === null} />
      <LoadMessage failed={failed} onRetry={reload} />
      <LoadMessage failed={itemsFailed} onRetry={reload} />
      {actionError !== null ? (
        <p className="mobile-error" role="alert">
          {t(actionError)}
        </p>
      ) : null}
      {lists !== null && all.length === 0 ? (
        <EmptyState>{t("mobile.shoppingNoLists")}</EmptyState>
      ) : (
        <div
          className="mobile-chips"
          role="tablist"
          aria-label={t("nav.shopping")}
        >
          {all.map((list) => (
            <button
              key={list.id}
              type="button"
              role="tab"
              aria-selected={(selected?.id ?? null) === list.id}
              className={
                (selected?.id ?? null) === list.id
                  ? "mobile-chip is-active"
                  : "mobile-chip"
              }
              onClick={() => {
                lastShoppingListId = list.id;
                setSelectedId(list.id);
              }}
            >
              {list.name}
            </button>
          ))}
        </div>
      )}
      {all.length > 0 && items.length === 0 && !itemsFailed ? (
        <EmptyState>{t("mobile.shoppingEmpty")}</EmptyState>
      ) : null}
      <ul className="mobile-list" aria-label={t("mobile.shoppingItemsAria")}>
        {items.map((item) => (
          <li key={item.id}>
            <label
              className={item.done === 0 ? "mobile-row" : "mobile-row is-done"}
            >
              <input
                type="checkbox"
                checked={item.done === 1}
                disabled={busyId === item.id}
                aria-label={
                  item.done === 1
                    ? t("mobile.markNotBoughtOf", { title: item.text })
                    : t("mobile.markBoughtOf", { title: item.text })
                }
                onChange={() => void toggleItem(item)}
              />
              <span className="mobile-row-text">{item.text}</span>
            </label>
            <div className="row-actions">
              <ConfirmButton
                className="btn btn-ghost"
                what={t("shopping.deleteItemWhat")}
                disabled={busyId !== null}
                onConfirm={() => deleteItem(item)}
              >
                {t("common.delete")}
              </ConfirmButton>
            </div>
          </li>
        ))}
      </ul>
      {selected !== undefined ? (
        <div className="mobile-quick">
          {renaming ? (
            <form
              className="mobile-form"
              onSubmit={(event) => {
                event.preventDefault();
                void renameList();
              }}
            >
              <input
                className="input"
                type="text"
                value={renameText}
                aria-label={t("shopping.listNameAria")}
                onChange={(event) => setRenameText(event.currentTarget.value)}
              />
              <div className="row-actions">
                <button
                  type="button"
                  className="btn btn-ghost"
                  disabled={busyId !== null}
                  onClick={() => setRenaming(false)}
                >
                  {t("common.cancel")}
                </button>
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={busyId !== null || renameText.trim() === ""}
                >
                  {t("common.save")}
                </button>
              </div>
            </form>
          ) : (
            <div className="row-actions">
              <button
                type="button"
                className="btn btn-ghost"
                disabled={busyId !== null}
                onClick={() => {
                  setRenameText(selected.name);
                  setActionError(null);
                  setRenaming(true);
                }}
              >
                {t("shopping.rename")}
              </button>
              <ConfirmButton
                className="btn btn-ghost"
                what={t("shopping.deleteListWhat", { name: selected.name })}
                disabled={busyId !== null}
                onConfirm={deleteList}
              >
                {t("common.delete")}
              </ConfirmButton>
            </div>
          )}
        </div>
      ) : null}
      <form
        className="mobile-actions"
        onSubmit={(event) => {
          event.preventDefault();
          void createList();
        }}
      >
        <input
          className="input"
          type="text"
          value={newList}
          placeholder={t("mobile.shoppingNewList")}
          aria-label={t("mobile.shoppingNewList")}
          onChange={(event) => setNewList(event.currentTarget.value)}
        />
        <button
          type="submit"
          className="btn"
          disabled={creating || newList.trim() === ""}
        >
          {t("mobile.shoppingCreateList")}
        </button>
      </form>
    </section>
  );
}

export function ShoppingItemCompose({ onDone }: { onDone: () => void }) {
  const t = useT();
  const load = useCallback(() => shoppingRepo.listLists(), []);
  const { data: lists, failed, loading, reload } = useLoad(load);
  const [text, setText] = useState("");
  const [listId, setListId] = useState<number | null>(lastShoppingListId);
  const [newListName, setNewListName] = useState("");
  const [busy, setBusy] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);

  const all: ShoppingListRow[] = lists ?? [];
  const targetId = listId ?? all[0]?.id ?? null;

  const save = async () => {
    if (text.trim() === "" || busy) return;
    setBusy(true);
    setSaveFailed(false);
    try {
      let destination = targetId;
      if (destination === null) {
        const name = newListName.trim();
        if (name === "") {
          setBusy(false);
          return;
        }
        destination = await shoppingRepo.createList(name);
      }
      await shoppingRepo.addItem(destination, text.trim());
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
          <span>{t("mobile.shoppingItemLabel")}</span>
          <input
            className="input"
            type="text"
            value={text}
            placeholder={t("mobile.shoppingItemPlaceholder")}
            onChange={(event) => setText(event.currentTarget.value)}
          />
        </label>
        {lists === null ? null : all.length > 0 ? (
          <label className="mobile-field">
            <span>{t("mobile.shoppingListLabel")}</span>
            <select
              className="input"
              value={String(targetId ?? "")}
              onChange={(event) => {
                const id = Number(event.currentTarget.value);
                lastShoppingListId = id;
                setListId(id);
              }}
            >
              {all.map((list) => (
                <option key={list.id} value={list.id}>
                  {list.name}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <label className="mobile-field">
            <span>{t("mobile.shoppingListName")}</span>
            <input
              className="input"
              type="text"
              value={newListName}
              placeholder={t("mobile.shoppingNewList")}
              onChange={(event) => setNewListName(event.currentTarget.value)}
            />
          </label>
        )}
        <LoadingMessage loading={loading && lists === null} />
        <LoadMessage failed={failed} onRetry={reload} />
        <SaveMessage failed={saveFailed} />
        <div className="mobile-actions">
          <button
            type="submit"
            className="btn btn-primary"
            disabled={busy || text.trim() === ""}
          >
            {busy ? t("notes.saving") : t("mobile.addItem")}
          </button>
        </div>
      </form>
    </section>
  );
}
