/**
 * Backfill 操作按鈕元件。
 */

import type { TranslationKeys } from "../i18n";
import { useFocusRescue } from "../hooks/useFocusRescue";

interface BackfillControlsProps {
  /** 放進 data-focus-name，焦點救援（lib/focusRescue）靠它認出是哪個 repo 的回填鈕：同一頁可能有好幾個回填區塊（每張卡打開的星數圖表下面各一個） */
  repoId: number;
  handleBackfill: () => void;
  loadStatus: () => void;
  backfilling: boolean;
  isOffline: boolean;
  loading: boolean;
  maxStars: number;
  t: TranslationKeys;
}

export function BackfillControls({
  repoId,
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
  // 離線時才有的重試鈕，重新連上就拿掉。那時焦點若在它上面，依序移到：
  // ① 這一塊的狀態徽章：有狀態可以顯示（剛讀到，或這次讀到錯誤但留著之前讀到的），報讀軟體會念出現在的狀態
  // ② 這一塊的回填鈕：沒有狀態可以顯示（404，或讀到錯誤而之前也沒讀到過）
  // ③ 頁首標題：讀到的是不能回填，整個回填區塊都不畫，這一塊沒有東西可以接
  const retryRescueRef = useFocusRescue<HTMLButtonElement>({
    to: [`@backfill-status-${repoId}`, `@backfill-${repoId}`, "page"],
  });
  return (
    <>
      <button
        className="btn btn-secondary btn-sm backfill-btn"
        data-focus-name={`backfill-${repoId}`}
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

      {isOffline && (
        <button
          ref={retryRescueRef}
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
