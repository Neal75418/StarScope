/**
 * 輪詢設定常數。
 */

import { MS_PER_MINUTE } from "../utils/format";

/** 通知輪詢間隔（毫秒）。每分鐘檢查一次已觸發的警報。 */
export const NOTIFICATION_POLL_INTERVAL_MS = MS_PER_MINUTE;

/** 每次輪詢最多發送的 OS 通知數量，避免轟炸使用者。 */
export const MAX_OS_NOTIFICATIONS_PER_POLL = 3;

/**
 * 多久看一次背景工作有沒有新結果（毫秒）。星標同步、抓取、HN 與新版本、訊號偵測、快照清理在背景跑完都不會通知前端，只能輪詢；
 * 看的是哪幾個時間見 useBackgroundStarSync。「自上次以來」讀同一份結果，另外看警報觸發的時間（見 useDigest）
 */
export const STAR_SYNC_POLL_INTERVAL_MS = MS_PER_MINUTE;

/**
 * 回填區塊顯示離線時，多久再看一次回填狀態。回填狀態的端點連不上、但健康檢查一直答得出來時，
 * onlineManager 不會離線、也就等不到「重新連上」；真的離線時 React Query 會暫停這個輪詢，一個請求都不發
 */
export const BACKFILL_OFFLINE_RECHECK_MS = 10_000;
