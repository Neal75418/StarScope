/**
 * Backfill 狀態徽章，顯示是否已有回填資料。
 */

import type { TranslationKeys, Language } from "../i18n";

interface BackfillStatusBadgeProps {
  /** 放進 data-focus-name：離線的重試鈕拿掉時，焦點要移到同一個 repo 的這個徽章（見 BackfillControls）；同一頁可能有好幾個回填區塊 */
  repoId: number;
  status: {
    has_backfilled_data: boolean;
    backfilled_days?: number;
    can_backfill: boolean;
  };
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
      {status.has_backfilled_data ? (
        <span className="backfill-status has-data">
          {t.starHistory.alreadyBackfilled.replace("{days}", String(status.backfilled_days ?? 0))}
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
