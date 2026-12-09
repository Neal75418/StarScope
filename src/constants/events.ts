/**
 * 事件名稱，分兩種：
 * - DOM 事件：前端自己在 window 上送、自己收，用於跨元件樹的通訊（例如 Settings → NotificationStorage / WatchlistProvider）。
 * - Tauri 事件：Rust（src-tauri/src）送給前端，前端用 `@tauri-apps/api/event` 的 listen 收。
 */

// DOM 事件

export const DATA_RESET_EVENT = "starscope:data-reset";
export const RATE_LIMITED_EVENT = "starscope:rate-limited";
// 連結或斷開 GitHub 之後（成功或不確定）：後端清掉了星標同步的紀錄與清單，上一個帳號的同步結果不能留在畫面上
export const GITHUB_CONNECTION_CHANGED_EVENT = "starscope:github-connection-changed";

// Tauri 事件

/**
 * Rust 送給前端的事件。Rust 端每一個都是同值的 `const …: &str`，emit 一律用那個 const、不寫字面量；
 * 前端 listen 也一律用這裡的名稱。`__tests__/events.test.ts` 讀 src-tauri/src 比對兩邊：只改一邊就紅
 */
export const TAURI_EVENTS = {
  /** 系統匣選單的「Refresh All」：前端照追蹤清單頁的全部重新整理做 */
  REFRESH_ALL: "refresh-all",
  /** sidecar 狀態變了（payload 是 lib.rs 的 SidecarStatus）：前端依它開關 health 探測、說明啟動不了的原因 */
  SIDECAR_STATUS: "sidecar-status",
} as const;
