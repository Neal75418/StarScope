/**
 * 通知中心：整合輪詢與操作邏輯。
 */

import { useState, useCallback, useMemo, useEffect, useRef } from "react";
import { useNotificationPolling } from "./useNotificationPolling";
import { useNotificationActions } from "./useNotificationActions";
import { useOSNotification } from "./useOSNotification";
import { useToast } from "../components/Toast";
import { DATA_RESET_EVENT } from "../constants/events";
import type { LocalMarks } from "../utils/notificationHelpers";

/** 鈴鐺裡的一則：一筆已觸發的警報 */
export interface Notification {
  /** 警報 id 加觸發時間（見 alertsToNotifications） */
  id: string;
  alertId: number;
  title: string;
  message: string;
  /** 觸發時間的原字串：畫面顯示與排序用，標已讀、清除時也送回後端比對（警報 id 會重用） */
  timestamp: string;
  read: boolean;
}

export function useNotifications() {
  const [notifications, setNotifications] = useState<Notification[]>([]);
  const [isOpen, setIsOpen] = useState(false);
  const toast = useToast();
  // 這次開 app 標成已讀、清除過的通知（見 notificationHelpers）：輪詢合併與操作共用
  const localMarksRef = useRef<LocalMarks>({ reads: new Set(), dismissals: new Set() });

  useEffect(() => {
    const handler = () => setNotifications([]);
    window.addEventListener(DATA_RESET_EVENT, handler);
    return () => window.removeEventListener(DATA_RESET_EVENT, handler);
  }, []);

  const osNotification = useOSNotification();

  const { isLoading, loadFailed, loadInProgress, refresh } = useNotificationPolling(
    setNotifications,
    localMarksRef,
    osNotification
  );

  const { markAsRead, markAllAsRead, clearNotification } = useNotificationActions(
    notifications,
    setNotifications,
    localMarksRef,
    { toast, refresh }
  );

  const unreadCount = useMemo(() => notifications.filter((n) => !n.read).length, [notifications]);

  return {
    notifications,
    unreadCount,
    isLoading,
    loadFailed,
    loadInProgress,
    isOpen,
    toggleOpen: useCallback(() => setIsOpen((prev) => !prev), []),
    close: useCallback(() => setIsOpen(false), []),
    markAsRead,
    markAllAsRead,
    clearNotification,
    refresh,
  };
}
