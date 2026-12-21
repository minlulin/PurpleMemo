// Toasts: transient confirmations that stack in the
// bottom-right corner and dismiss themselves. The host is the live region —
// one polite announcement per toast, mounted once in `App.tsx`.
//
// Toasts are for confirmations ("PIN updated", "Backup exported"). Anything
// the user must act on stays an inline `.alert`, which does not disappear.

import type { ReactNode } from "react";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { IconAlert, IconCheck, IconClose, IconInfo } from "./icons.tsx";
import { useT } from "./useTranslation.ts";

export type ToastTone = "success" | "error" | "info";

/** One action a toast can offer — "Undo" after a save it can reverse. */
export interface ToastAction {
  label: string;
  run: () => void;
}

interface ToastItem {
  id: number;
  tone: ToastTone;
  message: string;
  /** The optional one-tap reversal the message offers. */
  action?: ToastAction;
  /** Animating out — the row stays mounted until the exit finishes. */
  leaving: boolean;
}

interface ToastApi {
  success: (message: string, action?: ToastAction) => void;
  error: (message: string) => void;
  info: (message: string) => void;
  dismiss: (id: number) => void;
}

/** Visible time before a toast starts leaving. */
const TOAST_MS = 10000;
/** Leave animation length; the row is unmounted after it. */
const TOAST_EXIT_MS = 200;
/** Never let transient messages stack into a wall. */
const MAX_TOASTS = 4;

const ToastContext = createContext<ToastApi | null>(null);

export function ToastProvider({ children }: { children: ReactNode }) {
  const t = useT();
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const nextId = useRef(1);
  const timers = useRef<number[]>([]);
  const toastTimers = useRef(new Map<number, number>());

  const remove = useCallback((id: number) => {
    setToasts((list) => list.filter((t) => t.id !== id));
  }, []);

  /**
   * One tracked timer, which unregisters itself as it fires.
   *
   * Both timer sites go through here, so an id only ever sits in `timers`
   * while its timer is still pending: the array used to grow by one entry per
   * toast (per dismiss, in fact) for the life of the provider and was only
   * emptied on unmount (L5). Bounded now by what is actually pending, and the
   * unmount cleanup below still clears exactly that.
   */
  const schedule = useCallback((run: () => void, ms: number) => {
    const timer = window.setTimeout(() => {
      timers.current = timers.current.filter((pending) => pending !== timer);
      run();
    }, ms);
    timers.current.push(timer);
    return timer;
  }, []);

  const dismiss = useCallback(
    (id: number) => {
      setToasts((list) =>
        list.map((t) => (t.id === id ? { ...t, leaving: true } : t)),
      );
      // Timer-driven rather than `animationend`: under reduced motion there is
      // no animation to end, and a toast must never get stuck on screen.
      schedule(() => remove(id), TOAST_EXIT_MS);
    },
    [remove, schedule],
  );

  const pause = useCallback((id: number) => {
    const timer = toastTimers.current.get(id);
    if (timer === undefined) return;
    window.clearTimeout(timer);
    timers.current = timers.current.filter((pending) => pending !== timer);
    toastTimers.current.delete(id);
  }, []);

  const resume = useCallback(
    (id: number) => {
      if (toastTimers.current.has(id)) return;
      const timer = schedule(() => dismiss(id), TOAST_MS);
      toastTimers.current.set(id, timer);
    },
    [dismiss, schedule],
  );

  const push = useCallback(
    (tone: ToastTone, message: string, action?: ToastAction) => {
      const id = nextId.current;
      nextId.current += 1;
      setToasts((list) =>
        [
          ...list,
          { id, tone, message, ...(action ? { action } : {}), leaving: false },
        ].slice(-MAX_TOASTS),
      );
      const timer = schedule(() => dismiss(id), TOAST_MS);
      toastTimers.current.set(id, timer);
    },
    [dismiss, schedule],
  );

  useEffect(
    () => () => {
      for (const timer of timers.current) window.clearTimeout(timer);
      timers.current = [];
    },
    [],
  );

  const api = useMemo<ToastApi>(
    () => ({
      success: (message: string, action?: ToastAction) =>
        push("success", message, action),
      error: (message: string) => push("error", message),
      info: (message: string) => push("info", message),
      dismiss,
    }),
    [push, dismiss],
  );

  return (
    <ToastContext.Provider value={api}>
      {children}
      <div className="toast-stack" role="status" aria-live="polite">
        {toasts.map((item) => (
          // biome-ignore lint/a11y/noStaticElementInteractions: hover and focus pause the countdown
          <div
            key={item.id}
            className={`toast toast-${item.tone}${item.leaving ? " is-leaving" : ""}`}
            onMouseEnter={() => pause(item.id)}
            onMouseLeave={() => resume(item.id)}
            onFocus={() => pause(item.id)}
            onBlur={() => resume(item.id)}
          >
            {item.tone === "success" ? (
              <IconCheck className="icon" />
            ) : item.tone === "error" ? (
              <IconAlert className="icon" />
            ) : (
              <IconInfo className="icon" />
            )}
            <span className="toast-message">{item.message}</span>
            {item.action ? (
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => {
                  item.action?.run();
                  dismiss(item.id);
                }}
              >
                {item.action.label}
              </button>
            ) : null}
            <button
              type="button"
              className="btn btn-ghost btn-icon"
              aria-label={t("common.dismissNotification")}
              title={t("common.dismiss")}
              onClick={() => dismiss(item.id)}
            >
              <IconClose className="icon" />
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

/** Throws outside a provider so a missing provider fails loudly in dev. */
export function useToast(): ToastApi {
  const ctx = useContext(ToastContext);
  if (ctx === null) {
    throw new Error("useToast must be used inside <ToastProvider>");
  }
  return ctx;
}
