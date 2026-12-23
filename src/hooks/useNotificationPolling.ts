/**
 * 通知輪詢邏輯，定時取得已觸發警報。
 * 用 React Query 輪詢，頁面隱藏或離線時暫停（見 useSmartInterval）。
 */

import { useCallback, useEffect, useRef } from "react";
import type { Dispatch, SetStateAction } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { listTriggeredAlerts } from "../api/client";
import { ALERT_FETCH_LIMIT } from "../constants/api";
import {
  alertsToNotifications,
  sortNotifications,
  mergeNotifications,
} from "../utils/notificationHelpers";
import type { Notification } from "./useNotifications";
import type { LocalMarks } from "../utils/notificationHelpers";
import { NOTIFICATION_POLL_INTERVAL_MS, MAX_OS_NOTIFICATIONS_PER_POLL } from "../constants/polling";
import { logger } from "../utils/logger";
import {
  invalidateTriggeredAlerts,
  lastLoadFailed,
  loadInProgress,
  queryKeys,
} from "../lib/react-query";
import { useI18n } from "../i18n";
import { useSmartInterval } from "./useSmartInterval";

/** 一次讀回的通知與送出這次讀取的時間（本機時鐘；sidecar 在同一台機器，觸發時間用的是同一個時鐘） */
interface PolledNotifications {
  notifications: Notification[];
  requestedAt: number;
}

interface OSNotificationSender {
  sendOSNotification: (options: { title: string; body: string }) => Promise<void>;
  isGranted: boolean;
}

export function useNotificationPolling(
  setNotifications: Dispatch<SetStateAction<Notification[]>>,
  localMarksRef: { current: LocalMarks },
  osNotificationSender?: OSNotificationSender
) {
  const { t } = useI18n();
  const queryClient = useQueryClient();

  // 判斷哪些是新通知的基準；null＝還沒讀回過，第一次讀回只當基準。
  // 新通知＝未讀、這次開 app 沒讀回過（ids）、觸發時間不比 newest 舊。
  // 只看 ids 的話，清除後滑進 50 則窗口的、重新追蹤的 repo 帶回的舊警報會被當成新的。改看清單空不空的話，清空之後的
  // 新警報會被當成第一次載入。
  // newest 從第一次讀取「送出」的時間起算：更早觸發、那次沒讀到的（例如 repo 封存中不列）之後才出現也不算新的，
  // 送出之後才觸發的仍算。
  // 可能漏發系統通知的（鈴鐺照列）：時鐘往回調；兩個程序同時寫入，觸發時間早的晚寫完；第一次讀取送出時已經取了觸發時間、
  // 還沒寫進資料庫（通常是毫秒，等別的寫入時最多 30 秒）。之後的讀取不拿送出的時間墊高 newest：每一輪都會多出最後這種空檔
  const seenRef = useRef<{ ids: Set<string>; newest: number } | null>(null);
  // 穩定的 ref 追蹤最新的 setter 和 sender
  const setNotificationsRef = useRef(setNotifications);
  setNotificationsRef.current = setNotifications;
  const osNotificationSenderRef = useRef(osNotificationSender);
  osNotificationSenderRef.current = osNotificationSender;
  const tRef = useRef(t);
  tRef.current = t;

  const smartInterval = useSmartInterval(NOTIFICATION_POLL_INTERVAL_MS);

  const query = useQuery<PolledNotifications, Error>({
    queryKey: queryKeys.notifications.polling(),
    queryFn: async () => {
      // 跟著資料一起回：放 ref 的話，下一次讀取可能在 effect 處理這次的結果之前就開始、把它蓋掉
      const requestedAt = Date.now();
      const alerts = await listTriggeredAlerts(false, ALERT_FETCH_LIMIT, undefined, {
        excludeDismissed: true,
      });
      return {
        notifications: sortNotifications(
          alertsToNotifications(alerts, tRef.current.dashboard.signals.types)
        ),
        requestedAt,
      };
    },
    refetchInterval: smartInterval,
    // 重新連上 sidecar 時一律重讀：照全域的設定，5 分鐘內讀過的不會重讀。輪詢不看這個值
    staleTime: 0,
    // 視窗聚焦時不重讀，靠輪詢更新
    refetchOnWindowFocus: false,
    // 每次讀回都要是新物件，下面的 effect 才會重套「後端狀態＋本機標記」：讀回的跟上一輪一樣就不重套的話，
    // 畫面會停在本機改過的樣子（例如清除失敗加回的那則一直排在最後）。
    // requestedAt 每次不同已經做得到；關掉 structuralSharing 是不依賴它
    structuralSharing: false,
  });

  // 當 query 資料更新時，處理合併與 OS 通知（useEffect 避免 render 階段副作用）
  useEffect(() => {
    if (!query.data) return;
    const { notifications: newNotifications, requestedAt } = query.data;

    // 挑出要發系統通知的（條件見 seenRef）
    const sender = osNotificationSenderRef.current;
    const seen = seenRef.current;
    const triggeredAt = newNotifications.map((n) => Date.parse(n.timestamp));
    const unreadNewNotifications =
      seen === null
        ? []
        : newNotifications.filter(
            (n, i) => !n.read && !seen.ids.has(n.id) && triggeredAt[i] >= seen.newest
          );
    // 讀到這次開 app 沒讀回過的警報：儀表板那份不輪詢，由這裡帶它重讀（例如背景排程與收集器觸發的）。
    // 鈴鐺第一次讀回只當基準：第一次讀取失敗、下一輪才讀到的話，中間觸發的不會帶動儀表板
    if (seen !== null && newNotifications.some((n) => !seen.ids.has(n.id))) {
      const dashboardAlerts = { queryKey: queryKeys.alerts.triggered() };
      const dashboardQuery = queryClient.getQueryCache().find({ ...dashboardAlerts, exact: true });
      // 還在路上的讀取可能是新警報之前送的，要換成新的。儀表板掛著、而且已經有資料時 invalidate 自己會換，不先取消：
      // 取消的話，等著它重讀的人（invalidateTriggeredAlerts）會提早等完。其餘先取消：還沒有資料時 invalidate 會併進那個請求；
      // 沒掛著時 invalidate 不重讀，那次讀取回來會清掉「要重讀」的標記，5 分鐘內再掛上都是舊的
      if (dashboardQuery?.state.data === undefined || !dashboardQuery.isActive()) {
        void queryClient.cancelQueries(dashboardAlerts);
      }
      void queryClient.invalidateQueries(dashboardAlerts);
    }
    const seenIds = seen?.ids ?? new Set<string>();
    for (const n of newNotifications) seenIds.add(n.id);
    seenRef.current = {
      ids: seenIds,
      newest: Math.max(seen?.newest ?? requestedAt, ...triggeredAt.filter(Number.isFinite)),
    };
    if (sender?.isGranted) {
      const notificationsToSend = unreadNewNotifications.slice(0, MAX_OS_NOTIFICATIONS_PER_POLL);

      for (const notification of notificationsToSend) {
        void sender
          .sendOSNotification({
            title: tRef.current.notifications.osTitle,
            body: notification.message,
          })
          .catch((err: unknown) => {
            logger.warn("[Notification Polling] OS 通知發送失敗:", err);
          });
      }

      if (unreadNewNotifications.length > MAX_OS_NOTIFICATIONS_PER_POLL) {
        logger.info(
          `[Notification Polling] 有 ${unreadNewNotifications.length - MAX_OS_NOTIFICATIONS_PER_POLL} 個額外的未讀通知未發送 OS 通知`
        );
      }
    }

    // 合併通知並更新 parent state：以讀回的為準，再套上這次開 app 的標記
    setNotificationsRef.current(mergeNotifications(newNotifications, localMarksRef.current));
  }, [query.data, localMarksRef, queryClient]);

  // Dashboard 也一起：通知中心在確認、清除之後用它重讀，Dashboard 的警報數是同一份資料
  const refresh = useCallback(() => invalidateTriggeredAlerts(queryClient), [queryClient]);

  return {
    // isPending 而不是 isLoading：sidecar 還沒連上時查詢是暫停的，isLoading 為 false，
    // 鈴鐺會誤說「沒有通知」（這個查詢沒有 enabled 條件，isPending 只在還沒拿到結果時為 true）
    isLoading: query.isPending,
    /** 最近一次有結果的讀取失敗了；重試、輪詢進行中也維持 true（還沒有資料時 React Query 的 error 在那時會被清成 null） */
    loadFailed: lastLoadFailed(query),
    loadInProgress: loadInProgress(query),
    refresh,
  };
}
