/**
 * 通知中心下拉選單元件，顯示應用內通知與未讀徽章。
 */

import { useRef, useCallback } from "react";
import { useI18n } from "../i18n";
import { useNotifications } from "../hooks/useNotifications";
import { useClickOutside } from "../hooks/useClickOutside";
import { useEscapeKey } from "../hooks/useEscapeKey";
import type { Page } from "../types/navigation";
import { NotificationTrigger } from "./notification-center/NotificationTrigger";
import { NotificationDropdown } from "./notification-center/NotificationDropdown";

interface NotificationCenterProps {
  onNavigate: (page: Page) => void;
  /** 目前顯示的頁面：通知帶去的就是它時，收起來之後把焦點交回鈴鐺。沒給就當成每次都會換頁 */
  currentPage?: Page;
}

export function NotificationCenter({ onNavigate, currentPage }: NotificationCenterProps) {
  const { t } = useI18n();
  const dropdownRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const {
    notifications,
    unreadCount,
    isLoading,
    loadFailed,
    loadInProgress,
    refresh,
    isOpen,
    toggleOpen,
    close,
    markAsRead,
    markAllAsRead,
    clearNotification,
  } = useNotifications();

  // 在外面按下滑鼠、或 Tab 出去時只收起來：焦點已經往別處去了，不拉回鈴鐺（同 DropdownMenu）
  useClickOutside(dropdownRef, close, isOpen);

  // 按 Esc 時焦點多半在下拉選單裡，選單一收起來焦點就會掉到 body：交回鈴鐺
  const closeAndRefocus = useCallback(() => {
    close();
    triggerRef.current?.focus();
  }, [close]);
  useEscapeKey(closeAndRefocus, isOpen);

  const handleNavigate = useCallback(
    (page: Page) => {
      close();
      onNavigate(page);
      // 頁面沒有換，不會有新的標題來接手焦點：跟按 Esc 一樣交回鈴鐺。焦點不在通知中心裡時不動：
      // WebKit 用滑鼠點按鈕不給焦點，這時把焦點放到鈴鐺上可能冒出外框
      if (page === currentPage && dropdownRef.current?.contains(document.activeElement)) {
        triggerRef.current?.focus();
      }
    },
    [close, onNavigate, currentPage]
  );

  const handleMarkAsRead = useCallback(
    (id: string) => {
      void markAsRead(id);
    },
    [markAsRead]
  );

  const handleMarkAllAsRead = useCallback(() => {
    void markAllAsRead();
  }, [markAllAsRead]);

  return (
    <div className="notification-center" ref={dropdownRef}>
      <NotificationTrigger
        isOpen={isOpen}
        unreadCount={unreadCount}
        onToggle={toggleOpen}
        t={t}
        buttonRef={triggerRef}
      />

      {isOpen && (
        <NotificationDropdown
          notifications={notifications}
          unreadCount={unreadCount}
          isLoading={isLoading}
          loadFailed={loadFailed}
          isRetrying={loadInProgress}
          onRetry={() => void refresh()}
          onMarkAllAsRead={handleMarkAllAsRead}
          onNavigate={handleNavigate}
          onClear={clearNotification}
          onMarkAsRead={handleMarkAsRead}
          t={t}
        />
      )}
    </div>
  );
}
