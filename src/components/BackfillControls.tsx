/**
 * Backfill 操作按鈕元件。
 */

import type { TranslationKeys } from "../i18n";

interface BackfillControlsProps {
  handleBackfill: () => void;
  loadStatus: () => void;
  backfilling: boolean;
  isOffline: boolean;
  loading: boolean;
  maxStars: number;
  t: TranslationKeys;
}

export function BackfillControls({
  handleBackfill,
  loadStatus,
  backfilling,
  isOffline,
  loading,
  maxStars,
  t,
}: BackfillControlsProps) {
  return (
    <>
      <button
        className="btn btn-secondary btn-sm backfill-btn"
        onClick={() => void handleBackfill()}
        disabled={backfilling || isOffline}
        title={
          isOffline
            ? t.starHistory.offlineNoBackfill
            : t.starHistory.maxStars.replace("{count}", String(maxStars))
        }
      >
        {backfilling ? t.starHistory.backfilling : t.starHistory.backfill}
      </button>

      {/* 離線時的重試按鈕。重讀中用 aria-disabled、不用 disabled：停用正拿著焦點的按鈕，焦點會掉到 body */}
      {isOffline && (
        <button
          className="btn btn-ghost btn-sm backfill-retry-btn"
          onClick={loading ? undefined : () => void loadStatus()}
          aria-disabled={loading}
          title={t.common.retry}
          aria-label={t.common.retry}
        >
          {loading ? "..." : "↻"}
        </button>
      )}
    </>
  );
}
