/**
 * 回填區塊的狀態徽章：已經有幾天的歷史資料，或可以回填。
 */

import type { BackfillStatus } from "../api/types";
import type { TranslationKeys, Language } from "../i18n";

interface BackfillStatusBadgeProps {
  /** 放進 data-focus-name：離線的重試鈕拿掉時，焦點要移到同一個 repo 的這個徽章（見 BackfillControls）；同一頁可能有好幾個回填區塊 */
  repoId: number;
  status: Pick<BackfillStatus, "has_history" | "history_days">;
  lastUpdated: Date | null;
  lastUpdatedText: string;
  t: TranslationKeys;
  language?: Language;
}

export function BackfillStatusBadge({
  repoId,
  status,
  lastUpdated,
  lastUpdatedText,
  t,
  language,
}: BackfillStatusBadgeProps) {
  return (
    <div className="backfill-info" tabIndex={-1} data-focus-name={`backfill-status-${repoId}`}>
      {status.has_history ? (
        <span className="backfill-status has-data">
          {t.starHistory.alreadyBackfilled.replace("{days}", String(status.history_days))}
        </span>
      ) : (
        <span className="backfill-status eligible">{t.starHistory.eligible}</span>
      )}
      {lastUpdated && (
        <span className="backfill-last-updated" title={lastUpdated.toLocaleString(language)}>
          {lastUpdatedText}
        </span>
      )}
    </div>
  );
}
