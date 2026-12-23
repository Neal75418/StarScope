/**
 * API 相關常數 — 分頁大小、限制值與輪詢設定。
 */

/** GitHub 搜尋結果的預設分頁大小（與 GitHub API 預設值一致）。 */
export const GITHUB_SEARCH_PAGE_SIZE = 30;

/** 趨勢 API 請求的預設上限。 */
export const TRENDS_DEFAULT_LIMIT = 50;

/** OAuth Device Flow 的最小輪詢間隔（秒）。 */
export const DEVICE_FLOW_MIN_POLL_INTERVAL_SEC = 10;

/** GitHub 回傳 slow_down 時額外增加的秒數。 */
export const DEVICE_FLOW_SLOWDOWN_EXTRA_SEC = 5;

/** 首次 Device Flow 輪詢前的初始延遲（毫秒）。 */
export const DEVICE_FLOW_INITIAL_DELAY_MS = 3000;

/** 剪貼簿操作後顯示「已複製」回饋的持續時間（毫秒）。 */
export const CLIPBOARD_FEEDBACK_MS = 2000;

/** 預設請求逾時時間（毫秒）。30 秒適用於大部分端點。 */
export const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * 全量抓取的逾時。逐一抓取時 94 個 repo 實測 43.3 秒，遠超過預設的 30 秒。
 * 前端逾時放棄並不會讓伺服器停下（uvicorn 不會因 client 斷線取消 handler）：太短的話抓取照樣跑完，
 * 前端卻拿不到成功／失敗數（部分失敗的提示就靠它），使用者還以為失敗了。
 * 若哪天逼近這個值，正解是後端改成「收下工作立刻回 202」，不是再把數字調大。
 */
export const FETCH_ALL_TIMEOUT_MS = 300_000;

/**
 * 後端每筆加星／取消加星之間至少隔這麼久（GitHub 的建議；sidecar/services/github.py 的
 * STAR_WRITE_MIN_INTERVAL_SECONDS，test_star_write_interval_single_source 守兩邊一致）。
 * 逐筆加星的長請求，逾時每筆多給這麼多：只有這一條在寫時，每筆最多因此多等這麼久，沒有間隔時做得完的就照樣做得完。
 * 同時有別的寫入流程（匯入、批次取消追蹤）時大家排同一條隊、每筆等得更久，前端會先逾時，伺服器照樣做完。
 */
export const STAR_WRITE_INTERVAL_MS = 1_000;

/**
 * 批次加入的逾時（每筆另加 STAR_WRITE_INTERVAL_MS，見 batchAddRepos）。最多 100 筆，有 token 時每筆先讀 GitHub
 * 再加星；被 GitHub 限流時後端不等、後面的不送出。批次加入是逐筆做的；全量抓取逐一做時每筆也是一兩次 GitHub 請求，
 * 94 筆實測 43.3 秒，所以筆數多時 30 秒做不完。理由同 FETCH_ALL_TIMEOUT_MS：提早放棄只會讓前端顯示失敗，伺服器照樣把它做完。
 * 也是逾時之後繼續重讀追蹤清單的時間長度（keepRefetchingAfterTimeout）。
 */
export const BATCH_ADD_TIMEOUT_MS = 300_000;

/** 批次加入一次最多幾個：sidecar 的 BatchRepoCreate 收到更多時整批回 422（兩邊的數字由 BatchAddBar 的測試對齊） */
export const BATCH_ADD_MAX_REPOS = 100;

/**
 * 首次同步把「app 裡有、GitHub 上沒有 star」的推上 GitHub 時每個請求的逾時（每筆另加 STAR_WRITE_INTERVAL_MS，見 resolveLocalOnly）。
 * 一個請求最多 RESOLVE_LOCAL_ONLY_CHUNK 筆，每筆先用 github_id 問 GitHub 現在的名稱、再加星（兩次 GitHub 請求），筆數多時 30 秒做不完。
 * 滿額一批是 300 + 150 秒，比後端同步鎖的期限（10 分鐘）短。理由同 FETCH_ALL_TIMEOUT_MS：提早放棄只會讓前端顯示失敗，伺服器照樣把它做完。
 */
export const RESOLVE_LOCAL_ONLY_TIMEOUT_MS = 300_000;

/**
 * 處理首次同步待決清單時每個請求最多送幾筆，不能超過後端的 RESOLVE_MAX_NAMES_PER_REQUEST（超過整個請求回 422；
 * test_resolve_chunk_within_the_backend_cap 守）。後端處理一批時拿著星標同步的鎖，一批做太久鎖會過期、同步插進來把剛加星的封存，
 * 上限的算法在後端。一批做完才送下一批：同時送的話後面幾批拿不到鎖、回 409。
 * 批與批之間同步插進來也不會封存：清單還沒處理完，首次同步不算完成
 */
export const RESOLVE_LOCAL_ONLY_CHUNK = 150;

/**
 * 回填 star 歷史的逾時。上限 5000 星時後端要循序打最多 52 次 GitHub 請求（get_repo 加 50 頁 stargazers，剛好 5000 星時再多抓一頁空的確認結尾）再寫入快照，
 * 每次至少約 0.4 秒，星數接近上限時 30 秒可能不夠；sidecar 每次請求自己的逾時是 30 秒，120 秒給每次約 2.3 秒的餘裕。
 * 理由同 FETCH_ALL_TIMEOUT_MS：提早放棄只會讓前端說不確定，伺服器照樣把它做完。
 */
export const BACKFILL_TIMEOUT_MS = 120_000;

/**
 * 寫入逾時後，每隔多久重抓一次追蹤清單；持續 BATCH_ADD_TIMEOUT_MS（批次加入的逾時另加每筆的寫入間隔，見 batchAddRepos）。
 * 用法與理由見 keepRefetchingAfterTimeout。
 */
export const BATCH_ADD_FOLLOWUP_INTERVAL_MS = 30_000;

/** GET 與唯讀查詢的最大重試次數（不含首次請求）；寫入預設不重試，見 client.ts 的 ApiCallConfig。 */
export const MAX_RETRIES = 2;

/** 重試間的基本延遲（毫秒），配合指數退避使用。 */
export const RETRY_DELAY_MS = 500;

/** 警報列表查詢的預設上限。 */
export const ALERT_FETCH_LIMIT = 50;

/** Discovery 搜尋的期間天數。 */
export const DISCOVERY_PERIOD_DAYS = { daily: 1, weekly: 7, monthly: 30, yearly: 365 } as const;

/** Discovery 搜尋各期間的最低星數門檻。 */
export const DISCOVERY_PERIOD_MIN_STARS = {
  daily: 10,
  weekly: 50,
  monthly: 100,
  yearly: 500,
} as const;

/** API 錯誤訊息常量，統一管理硬編碼字串。 */
export const API_ERROR_MESSAGES = {
  CANCELLED: "Request cancelled",
  TIMED_OUT: "Request timed out",
  /** 連不上 sidecar（多半是請求沒送到，見 isEngineUnreachable）時 detail 的開頭，後面接瀏覽器給的原因 */
  NETWORK_ERROR: "Network error",
  UNKNOWN_ERROR: "Unknown error",
  REQUEST_FAILED: "API request failed",
  RETRIES_EXHAUSTED: "Request failed after retries",
} as const;
