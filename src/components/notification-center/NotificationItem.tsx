/**
 * 單則通知項目：相對時間顯示、點擊導頁、關閉操作。
 */
import { memo } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent } from "react";
import { XIcon } from "../Icons";
import { useI18n } from "../../i18n";
import type { Notification } from "../../hooks/useNotifications";
import { MS_PER_MINUTE, MS_PER_HOUR, MS_PER_DAY, formatDateTimeToMinute } from "../../utils/format";
import type { Page } from "../../types/navigation";
import { isHeldRepeat } from "../../lib/repeatKeyGuard";
import { detachFocusRescue } from "../../lib/focusRescue";

// 清除一則通知之後，焦點若在那一則裡：移到下一則（沒有就上一則）的整列，不移到列裡可以按的那一塊
// （.notification-body，按 Enter 會導頁）；清單空了就移到下拉的標題。
// 焦點還在通知上、整個下拉就收起來的時候（例如在下拉外面按下滑鼠）不移：鄰列與標題都跟著不在了，沒有下面的 when 的話會記一筆找不到落點。
// 從通知導頁時焦點另有去處：換了頁由新頁的標題接手（App 的 handlePageChange）；要去的就是目前這一頁時，交回鈴鐺
// （NotificationCenter 的 handleNavigate）
function notificationItemRef(el: HTMLDivElement | null) {
  if (!el) return undefined;
  return () => {
    // 這時那一則還在文件裡，找得到所在的下拉；要不要移焦點等這一輪 commit 做完才決定，那時再看下拉還在不在
    const dropdown = el.closest("[data-focus-region]");
    detachFocusRescue(el, { when: () => dropdown?.isConnected === true });
  };
}

function shouldMarkAsRead(notification: Notification) {
  return !notification.read;
}

function getTargetPage(notification: Notification): Page | null {
  return notification.link?.page ?? null;
}

function isButtonTarget(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && target.tagName === "BUTTON";
}

function isActivationKey(key: string): boolean {
  return key === "Enter" || key === " ";
}

function renderNotificationIcon(type: Notification["type"]) {
  switch (type) {
    case "alert":
      return <span className="notification-type alert">!</span>;
    case "signal":
      return <span className="notification-type signal">⚡</span>;
    case "system":
      return <span className="notification-type system">ℹ</span>;
    default:
      return null;
  }
}

export function formatTimeAgo(timestamp: string, t: ReturnType<typeof useI18n>["t"]): string {
  const now = new Date();
  const date = new Date(timestamp);
  const diffMs = now.getTime() - date.getTime();
  const diffMins = Math.floor(diffMs / MS_PER_MINUTE);
  const diffHours = Math.floor(diffMs / MS_PER_HOUR);
  const diffDays = Math.floor(diffMs / MS_PER_DAY);

  if (diffMins < 1) {
    return t.notifications.justNow;
  } else if (diffMins < 60) {
    return t.notifications.minutesAgo.replace("{n}", String(diffMins));
  } else if (diffHours < 24) {
    return t.notifications.hoursAgo.replace("{n}", String(diffHours));
  } else {
    return t.notifications.daysAgo.replace("{n}", String(diffDays));
  }
}

export const NotificationItem = memo(function NotificationItem({
  notification,
  onMarkAsRead,
  onClear,
  onNavigate,
}: {
  notification: Notification;
  onMarkAsRead: (id: string) => void;
  onClear: (id: string) => void;
  onNavigate: (page: Page) => void;
}) {
  const { t, language } = useI18n();

  const handleClick = () => {
    if (shouldMarkAsRead(notification)) {
      onMarkAsRead(notification.id);
    }
    const targetPage = getTargetPage(notification);
    if (targetPage) {
      onNavigate(targetPage);
    }
  };

  const handleClear = (e: ReactMouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    onClear(notification.id);
  };

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    // .notification-body 裡目前沒有按鈕（清除鈕在它外面）；之後加了的話，按鍵由按鈕自己處理
    if (isButtonTarget(e.target)) {
      return;
    }

    if (!isActivationKey(e.key)) {
      return;
    }

    e.preventDefault();
    // 按住不放的重複不算：全域的擋重複只擋得到預設動作，擋不到這裡
    if (isHeldRepeat(e.nativeEvent)) return;
    handleClick();
  };

  const timeAgo = formatTimeAgo(notification.timestamp, t);

  return (
    // 落點：div 要有 role 才能有名稱。同一條規則、同一個 repo、值沒變的兩則，標題與內文一字不差（兩則最近隔 55 分鐘），
    // 只有觸發時間分得出來；畫面上的「N 小時前」兩則可能一樣，另外念精確到分鐘的時間
    <div
      className={`notification-item ${notification.read ? "read" : "unread"}`}
      ref={notificationItemRef}
      data-focus-row="notification"
      role="group"
      tabIndex={-1}
      aria-labelledby={`notif-title-${notification.id} notif-msg-${notification.id} notif-at-${notification.id}`}
    >
      <div
        className="notification-body"
        onClick={handleClick}
        role="button"
        tabIndex={0}
        aria-labelledby={`notif-title-${notification.id}`}
        aria-describedby={`notif-msg-${notification.id} notif-time-${notification.id}`}
        onKeyDown={handleKeyDown}
      >
        <div className="notification-icon" aria-hidden="true">
          {renderNotificationIcon(notification.type)}
        </div>
        <div className="notification-content">
          <div className="notification-title" id={`notif-title-${notification.id}`}>
            {notification.title}
          </div>
          <div className="notification-message" id={`notif-msg-${notification.id}`}>
            {notification.message}
          </div>
          <div className="notification-time" id={`notif-time-${notification.id}`}>
            {timeAgo}
          </div>
          {/* 只給外層的列當名稱用；本體的名稱與說明不指到它，聚焦本體時念的內容不變 */}
          <span className="sr-only" id={`notif-at-${notification.id}`}>
            {formatDateTimeToMinute(notification.timestamp, language)}
          </span>
        </div>
      </div>
      <button
        className="notification-clear"
        onClick={handleClear}
        aria-label={t.notifications.clear}
        title={t.notifications.clear}
      >
        <XIcon size={14} />
      </button>
    </div>
  );
});
