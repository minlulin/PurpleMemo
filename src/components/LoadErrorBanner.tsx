// The shared desktop load-failure banner: a plain line plus a Try again
// button wired to the page's own reload. Pages show it instead of their
// empty/zero states while a read has failed.

import { useT } from "./useTranslation.ts";

export function LoadErrorBanner({
  failed,
  onRetry,
}: {
  failed: boolean;
  onRetry?: () => void;
}) {
  const t = useT();
  if (!failed) return null;
  return (
    <div className="alert alert-error load-error-banner" role="alert">
      <span>{t("common.loadFailed")}</span>
      {onRetry !== undefined ? (
        <button type="button" className="btn" onClick={onRetry}>
          {t("common.tryAgain")}
        </button>
      ) : null}
    </div>
  );
}
