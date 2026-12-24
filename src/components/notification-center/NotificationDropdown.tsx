/**
 * 通知中心下拉面板：通知清單與全部已讀操作。
 */
import { BellIcon, CheckIcon } from "../Icons";
import { useI18n } from "../../i18n";
import type { Notification } from "../../hooks/useNotifications";
import { NotificationItem } from "./NotificationItem";
import { LoadError } from "../LoadError";
import type { Page } from "../../types/navigation";
import { focusRescueRef } from "../../lib/focusRescue";

// 按下「全部標為已讀」之後這顆按鈕會拿掉：焦點移到下拉的標題，不移到第一則通知可以按的那一塊（按 Enter 會導頁）
const markAllRescueRef = focusRescueRef({ to: ["region"] });

interface NotificationDropdownProps {
  notifications: Notification[];
  unreadCount: number;
  isLoading: boolean;
  /** 最近一次有結果的讀取失敗了（清單可能是空的，也可能是上一次成功讀到的） */
  loadFailed: boolean;
  /** 重試或輪詢進行中 */
  isRetrying: boolean;
  onRetry: () => void;
  onMarkAllAsRead: () => void;
  onNavigate: (page: Page) => void;
  onClear: (id: string) => void;
  onMarkAsRead: (id: string) => void;
  t: ReturnType<typeof useI18n>["t"];
}

export function NotificationDropdown({
  notifications,
  unreadCount,
  isLoading,
  loadFailed,
  isRetrying,
  onRetry,
  onMarkAllAsRead,
  onNavigate,
  onClear,
  onMarkAsRead,
  t,
}: NotificationDropdownProps) {
  const isEmpty = notifications.length === 0;
  // 已經在說「讀不到」時不再疊一句載入中：重試的進度由重試鈕自己顯示
  const showLoading = isLoading && isEmpty && !loadFailed;
  // 讀不到的時候不能顯示「沒有通知」：那等於告訴使用者沒有警報被觸發
  const showEmpty = !isLoading && isEmpty && !loadFailed;
  const showFooter = !isEmpty;

  return (
    // 清除最後一則通知、或重試讀到空的清單時，焦點留在下拉裡、移到標題：鈴鐺上按 Enter 會收起下拉
    <div
      className="notification-dropdown"
      role="region"
      aria-label={t.notifications.title}
      data-focus-region
    >
      <div className="notification-header">
        <span className="notification-header-title" tabIndex={-1} data-focus-landing>
          {t.notifications.title}
        </span>
        {unreadCount > 0 && (
          <button
            ref={markAllRescueRef}
            className="notification-mark-all"
            onClick={onMarkAllAsRead}
            aria-label={t.notifications.markAllRead}
          >
            <CheckIcon size={14} />
            {t.notifications.markAllRead}
          </button>
        )}
      </div>

      <div className="notification-list">
        {showLoading && <div className="notification-empty">{t.common.loading}</div>}

        {loadFailed && (
          <LoadError
            className="notification-load-error"
            // 之前讀到的通知留在清單裡：說沒有更新成功，畫面上沒有通知時才說讀不到
            message={isEmpty ? t.notifications.fetchFailed : t.notifications.refreshFailed}
            isRetrying={isRetrying}
            onRetry={onRetry}
          />
        )}

        {showEmpty && (
          <div className="notification-empty">
            <span className="notification-empty-icon" aria-hidden="true">
              <BellIcon size={32} />
            </span>
            <span className="notification-empty-text">{t.notifications.empty}</span>
          </div>
        )}

        {notifications.map((notification) => (
          <NotificationItem
            key={notification.id}
            notification={notification}
            onMarkAsRead={onMarkAsRead}
            onClear={onClear}
            onNavigate={onNavigate}
          />
        ))}
      </div>

      {showFooter && (
        <div className="notification-footer">
          <button className="notification-view-all" onClick={() => onNavigate("dashboard")}>
            {t.notifications.viewAll}
          </button>
        </div>
      )}
    </div>
  );
}
