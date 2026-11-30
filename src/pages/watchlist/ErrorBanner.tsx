/**
 * 追蹤清單頁的寫入失敗說明（取消追蹤、抓取、全部重新整理、重算相似度）
 */

import { useI18n } from "../../i18n";
import type { WatchlistNotice } from "../../contexts/watchlistReducer";

interface ErrorBannerProps {
  /** 逾時（不確定有沒有做完）是 warning：不用紅色的 alert */
  notice: WatchlistNotice;
  onClear: () => void;
}

export function ErrorBanner({ notice, onClear }: ErrorBannerProps) {
  const { t } = useI18n();
  const warning = notice.tone === "warning";
  return (
    <div
      className={warning ? "error-banner warning" : "error-banner"}
      role={warning ? "status" : "alert"}
    >
      {notice.message}
      <button onClick={onClear} aria-label={t.common.close}>
        &times;
      </button>
    </div>
  );
}
