/**
 * 自訂 DOM 事件名稱。
 * 用於跨元件樹的通訊（例如 Settings → NotificationStorage / WatchlistProvider）。
 */

export const DATA_RESET_EVENT = "starscope:data-reset";
export const RATE_LIMITED_EVENT = "starscope:rate-limited";
// 連結或斷開 GitHub 之後（成功或不確定）：後端清掉了星標同步的紀錄與清單，上一個帳號的同步結果不能留在畫面上
export const GITHUB_CONNECTION_CHANGED_EVENT = "starscope:github-connection-changed";
