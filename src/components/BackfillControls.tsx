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
  // 回填中、離線時、重讀中都用 aria-disabled、不用 disabled：停用正拿著焦點的按鈕，焦點會掉到 body。
  // 離線也算：按下回填之後連不上資料引擎時，失敗後重讀回填狀態才發現離線，那時焦點還在回填鈕上
  const backfillUnavailable = backfilling || isOffline;
  return (
    <>
      <button
        className="btn btn-secondary btn-sm backfill-btn"
        onClick={backfillUnavailable ? undefined : () => void handleBackfill()}
        aria-disabled={backfillUnavailable}
        title={
          isOffline
            ? t.starHistory.offlineNoBackfill
            : t.starHistory.maxStars.replace("{count}", String(maxStars))
        }
      >
        {backfilling ? t.starHistory.backfilling : t.starHistory.backfill}
      </button>

      {/* 離線時的重試按鈕 */}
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
