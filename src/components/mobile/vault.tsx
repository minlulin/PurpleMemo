// The phone's Vault screen: setup, unlock, add/edit/delete secrets, change
// password, reveal and copy with the clipboard's own timeout. Decrypted values
// live only in component state and are dropped on background or screen close.

import { useCallback, useEffect, useState } from "react";
import { mobilePairingRepo, vaultRepo } from "../../data/app.ts";
import {
  copySensitive,
  isAndroidPlatform,
} from "../../lib/android-reminders.ts";
import { errText } from "../../lib/errors.ts";
import { formatDateTime } from "../../lib/format.ts";
import type { VaultItemRow } from "../../lib/types.ts";
import { WrongPasswordError } from "../../lib/vault.ts";
import { ConfirmButton } from "../ConfirmButton.tsx";
import { Dialog } from "../Dialog.tsx";
import { EmptyState } from "../EmptyState.tsx";
import { HelpTip } from "../HelpTip.tsx";
import { useLocale, useT } from "../useTranslation.ts";
import { LoadMessage } from "./common.tsx";

import { MobileScreen } from "./ui.tsx";

type VaultPhase = "loading" | "error" | "unset" | "locked" | "open";

/** Seconds the sensitive clipboard holds the value (the bridge reports it). */
const VAULT_CLIPBOARD_SECONDS = 30;

/** Same minimum the desktop setup and change-password forms enforce. */
const MIN_PASSWORD = 6;

type ItemMeta = Omit<VaultItemRow, "ciphertext" | "salt" | "iv">;

export function VaultScreen() {
  const t = useT();
  const locale = useLocale();
  const [phase, setPhase] = useState<VaultPhase>("loading");
  const [items, setItems] = useState<ItemMeta[]>([]);
  const [password, setPassword] = useState<string | null>(null);
  const [unlockPwd, setUnlockPwd] = useState("");
  const [setupPwd, setSetupPwd] = useState("");
  const [setupConfirm, setSetupConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [revealedId, setRevealedId] = useState<number | null>(null);
  const [revealedValue, setRevealedValue] = useState<string | null>(null);
  // A revealed secret hides itself after a minute, on its own, so it does not
  // stay readable on an unattended screen.
  useEffect(() => {
    if (revealedId === null) return;
    const timer = window.setTimeout(() => {
      setRevealedId(null);
      setRevealedValue(null);
      setCopyNotice(null);
    }, 60000);
    return () => window.clearTimeout(timer);
  }, [revealedId]);
  const [copyNotice, setCopyNotice] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [addOpen, setAddOpen] = useState(false);
  const [editItem, setEditItem] = useState<{
    id: number;
    title: string;
    secret: string;
  } | null>(null);
  const [changeOpen, setChangeOpen] = useState(false);
  const [paired, setPaired] = useState(false);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  const clearSecretState = useCallback(() => {
    setRevealedId(null);
    setRevealedValue(null);
    setCopyNotice(null);
    setUnlockPwd("");
    setSetupPwd("");
    setSetupConfirm("");
    setAddOpen(false);
    setEditItem(null);
    setChangeOpen(false);
  }, []);

  // While paired, the desktop owns the vault password: the screen says so
  // instead of offering a form the repository will refuse.
  useEffect(() => {
    void reloadKey;
    let cancelled = false;
    mobilePairingRepo
      .peers()
      .then((rows) => {
        if (!cancelled) {
          setPaired(rows.some((peer) => peer.revoked_at === null));
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [reloadKey]);

  // Metadata only: the list never carries a ciphertext, let alone a secret.
  useEffect(() => {
    void reloadKey; // the counter is the reason this effect re-runs
    let cancelled = false;
    setPhase("loading");
    (async () => {
      const setUp = await vaultRepo.isSetUp();
      if (cancelled) return;
      if (!setUp) {
        setItems([]);
        setPhase("unset");
        return;
      }
      const rows = await vaultRepo.listItems();
      if (cancelled) return;
      setItems(rows);
      setPhase("locked");
    })().catch(() => {
      if (!cancelled) setPhase("error");
    });
    return () => {
      cancelled = true;
    };
  }, [reloadKey]);

  // A backgrounded app must not keep a decrypted secret (or a decrypting key)
  // in memory. The vault re-locks the moment it leaves the foreground.
  useEffect(() => {
    const onHidden = () => {
      if (!document.hidden) return;
      vaultRepo.lockVault();
      setPassword(null);
      clearSecretState();
      setPhase((current) => (current === "open" ? "locked" : current));
    };
    document.addEventListener("visibilitychange", onHidden);
    return () => {
      document.removeEventListener("visibilitychange", onHidden);
      vaultRepo.lockVault();
    };
  }, [clearSecretState]);

  const refreshItems = useCallback(async () => {
    setItems(await vaultRepo.listItems());
  }, []);

  const setup = async () => {
    if (busy) return;
    if (setupPwd.length < MIN_PASSWORD) {
      setError(t("vault.error.passwordShort", { min: MIN_PASSWORD }));
      return;
    }
    if (setupPwd !== setupConfirm) {
      setError(t("vault.error.noMatch"));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await vaultRepo.setupVault(setupPwd);
      setPassword(setupPwd);
      clearSecretState();
      setPhase("open");
      await refreshItems();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const unlock = async () => {
    if (unlockPwd === "" || busy) return;
    setBusy(true);
    setError(null);
    try {
      await vaultRepo.unlock(unlockPwd);
      setPassword(unlockPwd);
      setUnlockPwd("");
      setItems(await vaultRepo.listItems());
      setPhase("open");
    } catch (e) {
      setError(
        e instanceof WrongPasswordError
          ? t("vault.error.wrongPassword")
          : errText(e),
      );
    } finally {
      setBusy(false);
    }
  };

  const toggleReveal = async (id: number) => {
    if (revealedId === id) {
      setRevealedId(null);
      setRevealedValue(null);
      setCopyNotice(null);
      return;
    }
    if (password === null) return;
    setError(null);
    setCopyNotice(null);
    try {
      const got = await vaultRepo.getItem(id, password);
      if (!got) {
        setError(t("mobile.vault.missing"));
        return;
      }
      setRevealedId(id);
      setRevealedValue(got.plaintext);
    } catch {
      setRevealedId(null);
      setRevealedValue(null);
      setError(t("mobile.vault.decryptFailed"));
    }
  };

  const startEdit = async (id: number) => {
    if (password === null || busy) return;
    setBusy(true);
    setError(null);
    try {
      const got = await vaultRepo.getItem(id, password);
      if (!got) {
        setError(t("mobile.vault.missing"));
        return;
      }
      const meta = items.find((item) => item.id === id);
      setEditItem({
        id,
        title: meta?.title ?? got.title,
        secret: got.plaintext,
      });
    } catch {
      setError(t("vault.error.wrongItem"));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (id: number) => {
    setError(null);
    setSavedNotice(null);
    try {
      await vaultRepo.deleteItem(id);
      if (revealedId === id) {
        setRevealedId(null);
        setRevealedValue(null);
      }
      if (editItem?.id === id) setEditItem(null);
      await refreshItems();
      setSavedNotice(t("mobile.vault.saved"));
    } catch (e) {
      setError(errText(e));
    }
  };

  const addSecret = async (title: string, secret: string): Promise<boolean> => {
    if (password === null || busy) return false;
    setBusy(true);
    setError(null);
    try {
      await vaultRepo.addItem(title.trim(), secret, password);
      await refreshItems();
      setSavedNotice(t("mobile.vault.saved"));
      return true;
    } catch (e) {
      setError(errText(e));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const updateSecret = async (
    id: number,
    title: string,
    secret: string,
  ): Promise<boolean> => {
    if (password === null || busy) return false;
    setBusy(true);
    setError(null);
    try {
      await vaultRepo.updateItem(
        id,
        { title: title.trim(), plaintext: secret },
        password,
      );
      if (revealedId === id) {
        setRevealedId(null);
        setRevealedValue(null);
      }
      await refreshItems();
      setSavedNotice(t("mobile.vault.saved"));
      return true;
    } catch (e) {
      setError(errText(e));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const changePassword = async (
    oldPwd: string,
    nextPwd: string,
    confirmPwd: string,
  ): Promise<boolean> => {
    if (busy) return false;
    if (oldPwd.length === 0) return false;
    if (nextPwd.length < MIN_PASSWORD) {
      setError(t("vault.error.newPasswordShort", { min: MIN_PASSWORD }));
      return false;
    }
    if (nextPwd !== confirmPwd) {
      setError(t("vault.error.newNoMatch"));
      return false;
    }
    setBusy(true);
    setError(null);
    try {
      await vaultRepo.changePassword(oldPwd, nextPwd);
      setPassword(nextPwd);
      setRevealedId(null);
      setRevealedValue(null);
      await refreshItems();
      setSavedNotice(t("mobile.vault.saved"));
      return true;
    } catch (e) {
      setError(
        e instanceof WrongPasswordError
          ? t("vault.error.wrongCurrent")
          : errText(e),
      );
      return false;
    } finally {
      setBusy(false);
    }
  };

  const lockNow = () => {
    vaultRepo.lockVault();
    setPassword(null);
    clearSecretState();
    setRevealedId(null);
    setRevealedValue(null);
    setPhase("locked");
  };

  const copy = async (value: string) => {
    setError(null);
    try {
      if (isAndroidPlatform()) {
        // The one proven sensitive path: IS_SENSITIVE-marked, cleared by the
        // native timer. The notice repeats that the clear is best effort.
        const delay = await copySensitive(value);
        setCopyNotice(
          t("notes.copyBestEffort", {
            seconds: String(Math.round(delay / 1000)),
          }),
        );
      } else {
        await navigator.clipboard.writeText(value);
        setCopyNotice(t("notes.copied"));
      }
    } catch {
      setError(t("common.tryAgain"));
    }
  };

  return (
    <MobileScreen>
      <div className="mobile-help-row">
        <HelpTip
          text={t(
            phase === "unset"
              ? "mobile.vault.setupHint"
              : "mobile.vault.noCreate",
          )}
        />
      </div>
      <LoadMessage failed={phase === "error"} />
      {phase === "error" ? (
        <button
          type="button"
          className="btn btn-primary"
          onClick={() => setReloadKey((key) => key + 1)}
        >
          {t("common.tryAgain")}
        </button>
      ) : null}

      {phase === "unset" ? (
        <>
          <p className="alert alert-warn" role="status">
            {t("mobile.vault.setupWarning")}
          </p>
          <form
            className="mobile-form"
            onSubmit={(event) => {
              event.preventDefault();
              void setup();
            }}
          >
            <p className="mobile-note">{t("vault.noRecovery")}</p>
            <label className="mobile-field">
              <span>
                {t("vault.passwordAtLeast", { min: String(MIN_PASSWORD) })}
              </span>
              <input
                className="input"
                type="password"
                value={setupPwd}
                disabled={busy}
                autoComplete="new-password"
                onChange={(event) => setSetupPwd(event.currentTarget.value)}
              />
            </label>
            <label className="mobile-field">
              <span>{t("vault.confirmPassword")}</span>
              <input
                className="input"
                type="password"
                value={setupConfirm}
                disabled={busy}
                autoComplete="new-password"
                onChange={(event) => setSetupConfirm(event.currentTarget.value)}
              />
            </label>
            {error !== null ? (
              <p className="mobile-error" role="alert">
                {error}
              </p>
            ) : null}
            <div className="mobile-actions">
              <button type="submit" className="btn btn-primary" disabled={busy}>
                {busy ? t("vault.settingUp") : t("vault.setPassword")}
              </button>
            </div>
          </form>
        </>
      ) : null}

      {phase === "locked" ? (
        <>
          <p className="mobile-note">{t("mobile.vault.lockedNote")}</p>
          <form
            className="mobile-form"
            onSubmit={(event) => {
              event.preventDefault();
              void unlock();
            }}
          >
            <label className="mobile-field">
              <span>{t("vault.password")}</span>
              <input
                className="input"
                type="password"
                value={unlockPwd}
                autoComplete="current-password"
                onChange={(event) => setUnlockPwd(event.currentTarget.value)}
              />
            </label>
            {error !== null ? (
              <p className="mobile-error" role="alert">
                {error}
              </p>
            ) : null}
            <div className="mobile-actions">
              <button
                type="submit"
                className="btn btn-primary"
                disabled={busy || unlockPwd === ""}
              >
                {busy ? t("vault.unlocking") : t("vault.unlock")}
              </button>
            </div>
          </form>
        </>
      ) : null}

      {phase === "open" ? (
        <>
          <div className="mobile-actions">
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy}
              onClick={() => {
                setError(null);
                setSavedNotice(null);
                setAddOpen(true);
              }}
            >
              {t("vault.addSecret")}
            </button>
            {!paired ? (
              <button
                type="button"
                className="btn btn-ghost"
                disabled={busy}
                onClick={() => {
                  setError(null);
                  setSavedNotice(null);
                  setChangeOpen(true);
                }}
              >
                {t("vault.changePassword")}
              </button>
            ) : null}
            <button type="button" className="btn btn-ghost" onClick={lockNow}>
              {t("vault.lock")}
            </button>
          </div>
          {paired ? (
            <p className="mobile-note">{t("mobile.vault.changeOnDesktop")}</p>
          ) : null}
          {items.length === 0 ? (
            <EmptyState>{t("vault.empty")}</EmptyState>
          ) : null}
          <ul className="mobile-list" aria-label={t("mobile.vault.listAria")}>
            {items.map((item) => {
              const open = revealedId === item.id;
              return (
                <li key={item.id} className="mobile-card">
                  <button
                    type="button"
                    className="mobile-card-btn"
                    aria-expanded={open}
                    onClick={() => void toggleReveal(item.id)}
                  >
                    <span className="mobile-card-title">{item.title}</span>
                    <span className="mobile-card-meta">
                      {open ? t("vault.hide") : t("vault.reveal")}
                    </span>
                  </button>
                  {open && revealedValue !== null ? (
                    <>
                      <p className="mobile-secret">{revealedValue}</p>
                      <div className="mobile-actions">
                        <button
                          type="button"
                          className="btn"
                          onClick={() => void copy(revealedValue)}
                        >
                          {t("mobile.vault.copy")}
                        </button>
                      </div>
                    </>
                  ) : null}
                  <span className="mobile-card-meta">
                    {t("vault.updated", {
                      date: formatDateTime(locale, item.updated_at),
                    })}
                  </span>
                  <div className="row-actions">
                    <button
                      type="button"
                      className="btn btn-ghost"
                      disabled={busy}
                      onClick={() => void startEdit(item.id)}
                    >
                      {t("vault.edit")}
                    </button>
                    <ConfirmButton
                      className="btn btn-ghost"
                      what={t("mobile.vault.deleteWhat")}
                      disabled={busy}
                      onConfirm={() => remove(item.id)}
                    >
                      {t("common.delete")}
                    </ConfirmButton>
                  </div>
                </li>
              );
            })}
          </ul>
          <p className="muted">
            {t("mobile.vault.copyDisclosure", {
              seconds: String(VAULT_CLIPBOARD_SECONDS),
            })}
          </p>
          {savedNotice !== null ? (
            <p className="mobile-saved" role="status">
              {savedNotice}
            </p>
          ) : null}
          {copyNotice !== null ? (
            <p className="mobile-saved" role="status">
              {copyNotice}
            </p>
          ) : null}
          {error !== null ? (
            <p className="mobile-error" role="alert">
              {error}
            </p>
          ) : null}
        </>
      ) : null}

      {addOpen ? (
        <VaultItemDialog
          heading={t("vault.newHeading")}
          initialTitle=""
          initialSecret=""
          saving={busy}
          error={error}
          onClose={() => {
            setAddOpen(false);
            setError(null);
          }}
          onSave={async (title, secret) => {
            const ok = await addSecret(title, secret);
            if (ok) setAddOpen(false);
            return ok;
          }}
        />
      ) : null}
      {editItem !== null ? (
        <VaultItemDialog
          heading={t("vault.editHeading")}
          initialTitle={editItem.title}
          initialSecret={editItem.secret}
          saving={busy}
          error={error}
          onClose={() => {
            setEditItem(null);
            setError(null);
          }}
          onSave={async (title, secret) => {
            const ok = await updateSecret(editItem.id, title, secret);
            if (ok) setEditItem(null);
            return ok;
          }}
        />
      ) : null}
      {changeOpen && !paired ? (
        <VaultChangeDialog
          saving={busy}
          error={error}
          onClose={() => {
            setChangeOpen(false);
            setError(null);
          }}
          onSave={async (oldPwd, nextPwd, confirmPwd) => {
            const ok = await changePassword(oldPwd, nextPwd, confirmPwd);
            if (ok) setChangeOpen(false);
            return ok;
          }}
        />
      ) : null}
    </MobileScreen>
  );
}

function VaultItemDialog({
  heading,
  initialTitle,
  initialSecret,
  saving,
  error,
  onClose,
  onSave,
}: {
  heading: string;
  initialTitle: string;
  initialSecret: string;
  saving: boolean;
  error: string | null;
  onClose: () => void;
  onSave: (title: string, secret: string) => Promise<boolean>;
}) {
  const t = useT();
  const [title, setTitle] = useState(initialTitle);
  const [secret, setSecret] = useState(initialSecret);
  const ready = title.trim() !== "" && secret !== "";

  return (
    <Dialog
      sheet
      labelledBy="mobile-vault-item-title"
      onClose={onClose}
      locked={saving}
    >
      <h2 className="editor-title" id="mobile-vault-item-title">
        {heading}
      </h2>
      <form
        className="mobile-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (ready) void onSave(title, secret);
        }}
      >
        <label className="mobile-field">
          <span>{t("vault.titleField")}</span>
          <input
            className="input"
            type="text"
            value={title}
            disabled={saving}
            placeholder={t("vault.titlePlaceholder")}
            onChange={(event) => setTitle(event.currentTarget.value)}
          />
        </label>
        <label className="mobile-field">
          <span>{t("vault.secretField")}</span>
          <textarea
            className="input"
            rows={4}
            value={secret}
            disabled={saving}
            placeholder={t("vault.secretPlaceholder")}
            onChange={(event) => setSecret(event.currentTarget.value)}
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
            {saving ? t("notes.saving") : t("vault.save")}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function VaultChangeDialog({
  saving,
  error,
  onClose,
  onSave,
}: {
  saving: boolean;
  error: string | null;
  onClose: () => void;
  onSave: (
    oldPwd: string,
    nextPwd: string,
    confirmPwd: string,
  ) => Promise<boolean>;
}) {
  const t = useT();
  const [oldPwd, setOldPwd] = useState("");
  const [nextPwd, setNextPwd] = useState("");
  const [confirmPwd, setConfirmPwd] = useState("");

  return (
    <Dialog
      sheet
      labelledBy="mobile-vault-change-title"
      onClose={onClose}
      locked={saving}
    >
      <h2 className="editor-title" id="mobile-vault-change-title">
        {t("vault.changeHeading")}
      </h2>
      <form
        className="mobile-form"
        onSubmit={(event) => {
          event.preventDefault();
          void onSave(oldPwd, nextPwd, confirmPwd);
        }}
      >
        <label className="mobile-field">
          <span>{t("vault.currentPassword")}</span>
          <input
            className="input"
            type="password"
            value={oldPwd}
            disabled={saving}
            autoComplete="current-password"
            onChange={(event) => setOldPwd(event.currentTarget.value)}
          />
        </label>
        <label className="mobile-field">
          <span>
            {t("vault.passwordAtLeast", { min: String(MIN_PASSWORD) })}
          </span>
          <input
            className="input"
            type="password"
            value={nextPwd}
            disabled={saving}
            autoComplete="new-password"
            onChange={(event) => setNextPwd(event.currentTarget.value)}
          />
        </label>
        <label className="mobile-field">
          <span>{t("vault.confirmNewPassword")}</span>
          <input
            className="input"
            type="password"
            value={confirmPwd}
            disabled={saving}
            autoComplete="new-password"
            onChange={(event) => setConfirmPwd(event.currentTarget.value)}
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
            disabled={saving || oldPwd === ""}
          >
            {saving ? t("vault.reencrypting") : t("vault.changePassword")}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
