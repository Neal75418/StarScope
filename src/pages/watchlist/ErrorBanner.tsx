/**
 * 追蹤清單頁的寫入失敗說明（取消追蹤、抓取、全部重新整理、重算相似度）
 */

import { useEffect } from "react";
import { useI18n } from "../../i18n";
import type { WatchlistNotice } from "../../contexts/watchlistReducer";
import { focusRescueRef } from "../../lib/focusRescue";

// 按 × 關掉、或逾時的寫入稍後確認做完而自己清掉時，焦點若在 × 上就移到頁首標題，不移到清單裡的按鈕：
// 那是某一張卡的動作（移除、抓取），接著按 Enter 會做下去
const bannerRescueRef = focusRescueRef({ to: ["page"] });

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
      ref={bannerRescueRef}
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

interface ErrorBannerSlotProps {
  notice: WatchlistNotice | null;
  onClear: () => void;
  /** 見 WatchlistActions.registerErrorBanner */
  register: () => () => void;
}

/**
 * 追蹤清單頁放說明的位置：掛著的時候登記，整次重新整理失敗就只在這裡說、不另外跳 toast。
 * 載入中、連不上的畫面沒有這個位置，那時不登記
 */
export function ErrorBannerSlot({ notice, onClear, register }: ErrorBannerSlotProps) {
  useEffect(register, [register]);
  return notice ? <ErrorBanner notice={notice} onClear={onClear} /> : null;
}
