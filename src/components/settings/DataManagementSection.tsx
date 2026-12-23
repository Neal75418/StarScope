/**
 * 資料管理設定區塊。
 * 提供清除快取與重置所有資料的操作。
 */

import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useI18n } from "../../i18n";
import { clearCache, resetAllData } from "../../api/client";
import { ConfirmDialog } from "../ConfirmDialog";
import { STORAGE_KEYS } from "../../constants/storage";
import { DATA_RESET_EVENT } from "../../constants/events";

/** 資料衍生型 localStorage key — reset 時一併清除 */
const DATA_DERIVED_KEYS: string[] = [
  STORAGE_KEYS.COMPARE_REPOS,
  STORAGE_KEYS.NOTIFICATIONS_READ,
  STORAGE_KEYS.DISMISSED_RECS,
  STORAGE_KEYS.SEARCH_HISTORY,
  STORAGE_KEYS.RECENTLY_VIEWED,
  STORAGE_KEYS.SAVED_FILTERS,
  STORAGE_KEYS.WATCHLIST_SORT,
];

interface DataManagementSectionProps {
  onToast: (message: string, type?: "success" | "error") => void;
}

export function DataManagementSection({ onToast }: DataManagementSectionProps) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [isClearingCache, setIsClearingCache] = useState(false);
  const [isResetting, setIsResetting] = useState(false);
  const [showResetConfirm, setShowResetConfirm] = useState(false);
  const isOperating = isClearingCache || isResetting;

  const handleClearCache = async () => {
    if (isOperating) return;
    setIsClearingCache(true);
    try {
      await clearCache();
      await queryClient.invalidateQueries();
      onToast(t.settings.data.toast.cacheCleared, "success");
    } catch {
      onToast(t.settings.data.toast.cacheClearFailed, "error");
    } finally {
      setIsClearingCache(false);
    }
  };

  const handleResetData = async () => {
    if (isOperating) return;
    setIsResetting(true);
    try {
      await resetAllData();
      // 沒有元件在用的查詢直接移除，不重設：重設會退回建立時的 initialData（repo 卡片的預載值），而 repo id 會重用。
      // 畫面上的重設成沒有資料（設定頁與常駐元件的查詢都沒有 initialData），啟用中的接著重讀。
      // 關對話框與跳提示不等讀完：有的要經 GitHub、比較慢，結果由各區塊自己顯示。
      // 不用 clear()：畫面上的元件仍掛在被移除的查詢上，之後的 invalidate 找不到它們，重新渲染（有輪詢的到下一輪）之前
      // 都顯示舊資料。它也會清掉 mutation 快取：進行中的寫入不再算進 isMutating，被當成沒在跑而 reset
      // （useStarSync、ArchivedRepos 收到重設事件時都靠它判斷）
      queryClient.removeQueries({ predicate: (query) => query.getObserversCount() === 0 });
      void queryClient.resetQueries({ predicate: (query) => query.getObserversCount() > 0 });
      // 清除資料衍生型 localStorage（保留使用者偏好如主題/語言）
      for (const key of DATA_DERIVED_KEYS) {
        localStorage.removeItem(key);
      }
      // 通知其他元件清掉自己留在記憶體裡的狀態，上面兩步清不到（有哪些，看誰監聽 DATA_RESET_EVENT）
      window.dispatchEvent(new Event(DATA_RESET_EVENT));
      setShowResetConfirm(false);
      onToast(t.settings.data.toast.dataReset, "success");
    } catch {
      onToast(t.settings.data.toast.dataResetFailed, "error");
    } finally {
      setIsResetting(false);
    }
    // 失敗時保留 dialog 開啟，讓使用者可以重試
  };

  return (
    <>
      <section className="settings-section" data-testid="data-management-section">
        <h2>{t.settings.data.title}</h2>

        <div className="data-management-actions">
          <div className="data-action-card">
            <div className="data-action-info">
              <div className="data-action-title">{t.settings.data.clearCache}</div>
              <div className="data-action-desc">{t.settings.data.clearCacheDesc}</div>
            </div>
            {/* 處理中用 aria-disabled、不用 disabled（理由見 useInFlight），再按由 handleClearCache 擋。
                重置鈕用 disabled：重置是在確認框裡按的，焦點不在它上面 */}
            <button
              className="btn"
              onClick={() => void handleClearCache()}
              aria-disabled={isOperating}
            >
              {isClearingCache ? `${t.settings.data.clearCache}...` : t.settings.data.clearCache}
            </button>
          </div>

          <div className="danger-zone">
            <div className="danger-zone-label">{t.settings.data.dangerZone}</div>
            <div className="data-action-card data-action-card--danger">
              <div className="data-action-info">
                <div className="data-action-title">{t.settings.data.resetData}</div>
                <div className="data-action-desc">{t.settings.data.resetDataDesc}</div>
                <div className="data-action-warning">{t.settings.data.resetWarning}</div>
              </div>
              <button
                className="btn btn-danger"
                onClick={() => setShowResetConfirm(true)}
                disabled={isOperating}
              >
                {isResetting ? `${t.settings.data.resetData}...` : t.settings.data.resetData}
              </button>
            </div>
          </div>
        </div>
      </section>

      <ConfirmDialog
        isOpen={showResetConfirm}
        title={t.settings.data.resetData}
        message={`${t.settings.data.resetDataDesc} ${t.settings.data.resetWarning}`}
        confirmText={t.settings.data.resetData}
        variant="danger"
        isProcessing={isResetting}
        onConfirm={() => void handleResetData()}
        onCancel={() => setShowResetConfirm(false)}
      />
    </>
  );
}
