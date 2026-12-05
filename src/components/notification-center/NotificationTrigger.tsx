/**
 * 通知中心的鈴鐺觸發按鈕，含未讀數 badge。
 */
import type { RefObject } from "react";
import { BellIcon } from "../Icons";
import { useI18n } from "../../i18n";

function formatBadge(unreadCount: number) {
  if (unreadCount <= 0) {
    return null;
  }
  return unreadCount > 99 ? "99+" : String(unreadCount);
}

export function NotificationTrigger({
  isOpen,
  unreadCount,
  onToggle,
  t,
  buttonRef,
}: {
  isOpen: boolean;
  unreadCount: number;
  onToggle: () => void;
  t: ReturnType<typeof useI18n>["t"];
  /** 按 Esc 收起下拉選單時把焦點交回鈴鐺用 */
  buttonRef?: RefObject<HTMLButtonElement | null>;
}) {
  const badgeDisplay = formatBadge(unreadCount);

  return (
    <button
      ref={buttonRef}
      className="nav-action-btn notification-trigger"
      onClick={onToggle}
      aria-label={
        unreadCount > 0
          ? `${t.notifications.title} (${unreadCount} ${t.notifications.unread})`
          : t.notifications.title
      }
      aria-expanded={isOpen}
    >
      <BellIcon size={16} />
      {badgeDisplay && (
        <span className="notification-badge" aria-hidden="true">
          {badgeDisplay}
        </span>
      )}
    </button>
  );
}
