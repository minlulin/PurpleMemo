// The pieces more than one phone screen uses: the reload-once loader
// (`useLoad`) and the shared failure line it renders.

import { useCallback, useEffect, useState } from "react";
import { useT } from "../useTranslation.ts";

/**
 * Loads a list once per mount and again after a reload.
 *
 * The reload counter is folded into the loader's identity rather than into the
 * effect's dependency list: that way the effect depends on ONE function whose
 * identity changes exactly when a re-read is wanted, and the counter is
 * genuinely used (a bare extra dependency is a lint error here).
 */
export function useLoad<T>(loader: () => Promise<T>) {
  const [data, setData] = useState<T | null>(null);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [version, setVersion] = useState(0);
  const reload = useCallback(() => setVersion((value) => value + 1), []);
  const load = useCallback(() => {
    void version; // the counter is the reason this identity changes
    return loader();
  }, [loader, version]);
  useEffect(() => {
    let cancelled = false;
    setFailed(false);
    setLoading(true);
    load()
      .then((value) => {
        if (!cancelled) {
          setData(value);
          setLoading(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setFailed(true);
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [load]);
  return { data, failed, loading, reload };
}

export function LoadingMessage({ loading }: { loading: boolean }) {
  const t = useT();
  if (!loading) return null;
  return (
    <p className="muted" role="status">
      {t("common.loading")}
    </p>
  );
}

export function LoadMessage({
  failed,
  onRetry,
}: {
  failed: boolean;
  onRetry?: () => void;
}) {
  const t = useT();
  if (!failed) return null;
  return (
    <div className="mobile-error" role="alert">
      <p>{t("mobile.loadFailed")}</p>
      {onRetry !== undefined ? (
        <button type="button" className="btn" onClick={onRetry}>
          {t("common.tryAgain")}
        </button>
      ) : null}
    </div>
  );
}

/** A write failed: say so plainly, near the action, not as a load failure. */
export function SaveMessage({ failed }: { failed: boolean }) {
  const t = useT();
  if (!failed) return null;
  return (
    <p className="mobile-error" role="alert">
      {t("mobile.saveFailed")}
    </p>
  );
}
