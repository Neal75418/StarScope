/**
 * 與 Python sidecar 通訊的 API client。
 */

import { API_ENDPOINT } from "../config";
import {
  GITHUB_SEARCH_PAGE_SIZE,
  DEFAULT_TIMEOUT_MS,
  FETCH_ALL_TIMEOUT_MS,
  BACKFILL_TIMEOUT_MS,
  BATCH_ADD_TIMEOUT_MS,
  RESOLVE_LOCAL_ONLY_TIMEOUT_MS,
  STAR_WRITE_INTERVAL_MS,
  MAX_RETRIES,
  RETRY_DELAY_MS,
  API_ERROR_MESSAGES,
} from "../constants/api";
import type { ContextSignalType } from "../constants/contextSignalTypes";
import { ERROR_CODES } from "../constants/errorCodes";
import { RATE_LIMITED_EVENT } from "../constants/events";
import { ApiError } from "./types";
import { normalizeApiTimestamps } from "./timestamps";
import { getSessionSecret } from "./sessionSecret";
import { reportSidecarUnreachable } from "./sidecarConnection";
import type {
  RepoWithSignals,
  RepoListResponse,
  RepoCreate,
  ContextBadgesResponse,
  ContextSignalsResponse,
  BackfillStatus,
  BackfillResult,
  StarHistoryResponse,
  StarsChartResponse,
  RecalculateAllResponse,
  Category,
  CategoryTreeResponse,
  CategoryCreate,
  CategoryUpdate,
  EarlySignalListResponse,
  SignalSummary,
  TrendsResponse,
  DeviceCodeResponse,
  PollResponse,
  GitHubConnectionStatus,
  DisconnectResponse,
  SignalTypeInfo,
  AlertRule,
  AlertRuleCreate,
  AlertRuleUpdate,
  TriggeredAlert,
  SearchResponse,
  SearchFilters,
  EarlySignalType,
  EarlySignalSeverity,
  WeeklySummaryResponse,
  ComparisonChartResponse,
  ComparisonTimeRange,
  SyncResult,
  SyncStatus,
  PersonalizedResponse,
  BatchImportResult,
  PortfolioHistoryResponse,
  FetchIntervalResponse,
  SnapshotRetentionResponse,
  SignalThresholdsResponse,
  SignalThresholdsUpdate,
  DiagnosticsResponse,
  ResetDataResponse,
  Interest,
  InterestCreate,
  InterestListResponse,
  ExcludeTerm,
  ExclusionListResponse,
  TrendingResponse,
  TrendingProgress,
  FeedResponse,
  FeedStats,
  GenerateFeedResult,
  FeedItem,
  FeedFeedbackAction,
  DigestCursor,
  DigestResponse,
} from "./types";

export * from "./types";

/**
 * 非 2xx 的回應轉成 ApiError，帶出 body 的 detail 與 code（例如 429 要分 LOCAL_RATE_LIMIT 與 GITHUB_RATE_LIMIT）。
 * body 沒有 detail 時用 HTTP 狀態碼；body 不是 JSON 時 detail 是 UNKNOWN_ERROR、沒有 code
 */
async function apiErrorFromResponse(response: Response): Promise<ApiError> {
  const error = await response.json().catch(() => ({ detail: API_ERROR_MESSAGES.UNKNOWN_ERROR }));
  return new ApiError(
    response.status,
    error.detail || `HTTP ${response.status}`,
    error.code ? String(error.code) : null
  );
}

/** 讀回應的內容：非 2xx 丟 ApiError，統一格式 (ApiResponse[T]) 拆出 data */
async function readResponse<T>(response: Response): Promise<T> {
  if (!response.ok) {
    throw await apiErrorFromResponse(response);
  }

  if (response.status === 204) {
    return null as T;
  }

  // 不帶時區的日期時間當 UTC 讀（雙保險；sidecar 本身已帶時區，見 timestamps.ts）
  const json = normalizeApiTimestamps(await response.json());

  // 自動解包統一 API 回應格式 (ApiResponse[T])：{success, data, message}
  if (json && typeof json === "object" && "success" in json && "data" in json) {
    // 後端的失敗一律走 HTTP 錯誤狀態（上面的 !response.ok），沒有端點會回 success 為 false 的 200。
    // 真的收到時當成錯誤丟出去：照常解包的話，呼叫端會把 data 的 null 當成成功的結果
    if (!json.success) {
      throw new ApiError(response.status, json.message || API_ERROR_MESSAGES.REQUEST_FAILED);
    }
    return json.data as T;
  }

  return json;
}

// 單次 API 請求（無重試）
async function doFetch<T>(
  url: string,
  options: RequestInit,
  callerSignal?: AbortSignal | null,
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<T> {
  const timeoutController = new AbortController();
  // 逾時看這個旗標，不從 fetch 丟出的例外推斷：例外是什麼型別、叫什麼名字由執行環境決定，
  // 自己的計時器有沒有觸發才是確定知道的
  let timedOut = false;
  const timeoutId = setTimeout(() => {
    timedOut = true;
    timeoutController.abort();
  }, timeoutMs);

  if (callerSignal && !callerSignal.aborted) {
    callerSignal.addEventListener("abort", () => timeoutController.abort(), { once: true });
  } else if (callerSignal?.aborted) {
    timeoutController.abort();
  }

  try {
    // 確保 session secret 已初始化（首次 await 後快取，後續為同步快取命中）
    const secret = await getSessionSecret();
    const sessionHeader: Record<string, string> = secret ? { "X-Session-Secret": secret } : {};

    const response = await fetch(url, {
      ...options,
      signal: timeoutController.signal,
      headers: {
        "Content-Type": "application/json",
        ...sessionHeader,
        ...options.headers,
      },
    });
    // 計時到讀完內容才停：fetch 拿到 header 就 resolve，內容還在傳時也可能卡住或斷線
    return await readResponse<T>(response);
  } catch (err) {
    // 伺服器有回應：錯誤狀態，或內容不是 JSON。都不是逾時或連不上。後者看名字，不看 instanceof：
    // WebKit 的 response.json() 丟的是名叫 SyntaxError 的 DOMException
    if (err instanceof ApiError || (err as Error | null)?.name === "SyntaxError") throw err;
    // 呼叫端取消優先於逾時：兩個都成立時呼叫端已經不要結果了，說成逾時會被當成「不確定有沒有做完」處理
    if (callerSignal?.aborted) {
      throw new ApiError(0, API_ERROR_MESSAGES.CANCELLED);
    }
    if (timedOut) {
      throw new ApiError(0, API_ERROR_MESSAGES.TIMED_OUT);
    }
    // 連不上 sidecar：立刻重探，連不上就讓查詢暫停等它回來（見 sidecarConnection.ts）
    reportSidecarUnreachable();
    throw new ApiError(
      0,
      `${API_ERROR_MESSAGES.NETWORK_ERROR}: ${err instanceof Error ? err.message : API_ERROR_MESSAGES.UNKNOWN_ERROR}`
    );
  } finally {
    clearTimeout(timeoutId);
  }
}

/** 不重送的 GitHub 錯誤：限流（429）、授權失效與被拒絕（後端回 502 帶這兩個 code）。說明見 apiCall */
const GITHUB_REFUSALS = new Set<string>([
  ERROR_CODES.GITHUB_RATE_LIMIT,
  ERROR_CODES.GITHUB_AUTH_FAILED,
  ERROR_CODES.GITHUB_FORBIDDEN,
]);

/** 逾時與重試的每次呼叫覆寫：跑得久的寫入要 timeoutMs，用 POST 帶參數的唯讀查詢要 retries。 */
interface ApiCallConfig {
  timeoutMs?: number;
  /**
   * 覆寫重試次數。預設 GET 重試 MAX_RETRIES 次、其他方法不重試：寫入逾時時伺服器可能還在做
   * （client 斷線不會取消 handler），重送會讓同一件事並行；回 5xx 時可能已經做了一部分，重送會重做。
   * 只是用 POST 帶參數的唯讀查詢要明確設 MAX_RETRIES。
   */
  retries?: number;
}

/** 送出請求（doFetch），加上重試與限流廣播。哪些錯誤不重試見函式內 */
async function apiCall<T>(
  endpoint: string,
  options: RequestInit = {},
  config: ApiCallConfig = {}
): Promise<T> {
  const url = `${API_ENDPOINT}${endpoint}`;
  const callerSignal = options.signal ?? null;
  const isRead = (options.method ?? "GET").toUpperCase() === "GET";
  const maxRetries = config.retries ?? (isRead ? MAX_RETRIES : 0);
  let lastError: ApiError | undefined;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await doFetch<T>(url, options, callerSignal, config.timeoutMs);
    } catch (err) {
      const apiError = err instanceof ApiError ? err : new ApiError(0, String(err));
      // 4xx 錯誤不重試（客戶端錯誤），但 429 例外（GitHub 的限流見下方）。
      // 本機節流不重試：slowapi 的窗口以分鐘計，2s/4s 退避不可能等到窗口重置，
      // 重試只會再打兩次同一個 limiter，還讓使用者多等 6 秒才看到錯誤。
      const isLocalThrottle =
        apiError.status === 429 && apiError.code === ERROR_CODES.LOCAL_RATE_LIMIT;
      if (
        apiError.status > 0 &&
        apiError.status < 500 &&
        (apiError.status !== 429 || isLocalThrottle)
      ) {
        throw apiError;
      }
      // 使用者取消不重試
      if (callerSignal?.aborted) throw apiError;
      lastError = apiError;
      // GitHub 說了限流、授權失效，或拒絕了這個請求（GITHUB_FORBIDDEN 也可能是沒認出來的次級限流）：
      // 幾秒後重送結果不會變，限流時繼續送還可能被封鎖（GitHub 文件），只會讓使用者多等
      if (apiError.code !== null && GITHUB_REFUSALS.has(apiError.code)) break;
      if (attempt < maxRetries) {
        // 不帶 code 的 429 使用更長的退避延遲
        const baseDelay = apiError.status === 429 ? RETRY_DELAY_MS * 4 : RETRY_DELAY_MS;
        const delay = baseDelay * Math.pow(2, attempt);
        // 可取消的退避延遲：signal abort 時立即結束等待
        await new Promise<void>((resolve) => {
          const onAbort = () => {
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(() => {
            callerSignal?.removeEventListener("abort", onAbort);
            resolve();
          }, delay);
          callerSignal?.addEventListener("abort", onAbort, { once: true });
        });
        if (callerSignal?.aborted) throw new ApiError(0, API_ERROR_MESSAGES.CANCELLED);
      }
    }
  }
  // 因為 429 放棄時廣播 rate-limited 事件，AppStatus 靠它顯示全域橫幅。橫幅說的是 GitHub 限流，
  // 本機節流（slowapi）是點太快，不廣播。後端的 429 都帶 code；萬一沒帶，當成 GitHub 的
  if (lastError?.status === 429 && lastError.code !== ERROR_CODES.LOCAL_RATE_LIMIT) {
    window.dispatchEvent(new CustomEvent(RATE_LIMITED_EVENT));
  }
  throw lastError ?? new ApiError(0, API_ERROR_MESSAGES.RETRIES_EXHAUSTED);
}

// API 函式

/**
 * 取得追蹤清單中所有儲存庫。
 */
export async function getRepos(signal?: AbortSignal): Promise<RepoListResponse> {
  return apiCall<RepoListResponse>("/repos", { signal });
}

/**
 * 新增儲存庫至追蹤清單。
 */
export async function addRepo(input: RepoCreate): Promise<RepoWithSignals> {
  return apiCall<RepoWithSignals>("/repos", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

/**
 * 取消追蹤：在 GitHub 取消 star，本機封存。快照與訊號全部保留。
 * 這不是刪除——永久刪除是 deleteArchivedRepo。
 */
export async function unstarRepo(repoId: number): Promise<void> {
  return apiCall<void>(`/repos/${repoId}/unstar`, { method: "POST" });
}

/** 從封存清單復原：重新 star 並清除封存標記。 */
export async function restarRepo(repoId: number): Promise<void> {
  return apiCall<void>(`/repos/${repoId}/restar`, { method: "POST" });
}

/** 已取消 star 但資料仍保留的 repo。 */
export async function getArchivedRepos(signal?: AbortSignal): Promise<RepoListResponse> {
  return apiCall<RepoListResponse>("/repos/archived", { signal });
}

/**
 * 觸發 star 同步。
 *
 * 逾時拉長：首次同步會逐頁抓取並建立上百列。不重試：它有副作用，而且伺服器端
 * 已有並行鎖，重試只會拿到 already_running。
 */
export async function syncStars(): Promise<SyncResult> {
  return apiCall<SyncResult>("/repos/sync", { method: "POST" }, { timeoutMs: 120_000, retries: 0 });
}

/** 處理首次同步待決清單的結果。沒處理的分兩種，畫面給的說法不同 */
export interface ResolveResult {
  handled: number;
  /** 本機用這個名稱找不到（列出之後被改了名、或刪掉了）：按同步用現在的名稱重新列出 */
  not_found: string[];
  /** GitHub 上已經找不到（刪掉、或設為私人）：加不了 star，只能封存 */
  not_on_github: string[];
}

/**
 * 處理首次同步列出的「app 裡有、GitHub 上沒有 star」的 repo。
 * star：在 GitHub 加星，留在追蹤清單；archive：只在本機封存，資料保留。
 * 清單長的話由呼叫端分批（RESOLVE_LOCAL_ONLY_CHUNK），一批一個請求。
 */
export async function resolveLocalOnly(
  action: "star" | "archive",
  fullNames: string[]
): Promise<ResolveResult> {
  return apiCall<ResolveResult>(
    "/repos/sync/resolve",
    { method: "POST", body: JSON.stringify({ action, full_names: fullNames }) },
    // 後端的加星每筆至少隔 STAR_WRITE_INTERVAL_MS：每筆多給這麼多
    {
      retries: 0,
      timeoutMs: RESOLVE_LOCAL_ONLY_TIMEOUT_MS + fullNames.length * STAR_WRITE_INTERVAL_MS,
    }
  );
}

/** 讀同步狀態（欄位見 SyncStatus）。除了星標同步本身，也帶背景工作最近一次的時間，畫面用它們判斷要不要重讀 */
export async function getSyncStatus(signal?: AbortSignal): Promise<SyncStatus> {
  return apiCall<SyncStatus>("/repos/sync/status", { signal });
}

/** 永久刪除（只接受已封存的 repo）。連同快照、訊號與警示規則一併移除。 */
export async function deleteArchivedRepo(repoId: number): Promise<void> {
  return apiCall<void>(`/repos/${repoId}`, {
    method: "DELETE",
  });
}

/**
 * 取得儲存庫的最新資料。
 */
export async function fetchRepo(repoId: number): Promise<RepoWithSignals> {
  return apiCall<RepoWithSignals>(`/repos/${repoId}/fetch`, {
    method: "POST",
  });
}

/**
 * 取得所有儲存庫的最新資料。
 */
export async function fetchAllRepos(): Promise<RepoListResponse> {
  return apiCall<RepoListResponse>(
    "/repos/fetch-all",
    { method: "POST" },
    // retries: 0 —— 有副作用且不冪等，逾時重試只會再打一次已經在跑的抓取
    { timeoutMs: FETCH_ALL_TIMEOUT_MS, retries: 0 }
  );
}

/**
 * 批次匯入多個 repo。
 */
export async function batchAddRepos(repos: RepoCreate[]): Promise<BatchImportResult> {
  return apiCall<BatchImportResult>(
    "/repos/batch",
    {
      method: "POST",
      body: JSON.stringify({ repos }),
    },
    // 後端的加星每筆至少隔 STAR_WRITE_INTERVAL_MS：每筆多給這麼多
    { timeoutMs: BATCH_ADD_TIMEOUT_MS + repos.length * STAR_WRITE_INTERVAL_MS }
  );
}

// Context Signal API 函式

/**
 * 取得儲存庫的 context badge。
 */
export async function getContextBadges(repoId: number): Promise<ContextBadgesResponse> {
  return apiCall<ContextBadgesResponse>(`/context/${repoId}/badges`);
}

/**
 * 批次取得多個儲存庫的 context badge。
 */
export async function getContextBadgesBatch(
  repoIds: number[],
  signal?: AbortSignal
): Promise<Record<string, ContextBadgesResponse>> {
  const res = await apiCall<{ results: Record<string, ContextBadgesResponse> }>(
    "/context/badges/batch",
    {
      method: "POST",
      body: JSON.stringify({ repo_ids: repoIds }),
      signal,
    },
    { retries: MAX_RETRIES } // 唯讀查詢，用 POST 只是為了帶 id 清單
  );
  return res.results;
}

/**
 * 取得儲存庫的 context signal，新的在前，最多 50 筆（後端的預設）；給 signalType 就只要那一種。
 */
export async function getContextSignals(
  repoId: number,
  signalType?: ContextSignalType
): Promise<ContextSignalsResponse> {
  const params = signalType ? `?signal_type=${encodeURIComponent(signalType)}` : "";
  return apiCall<ContextSignalsResponse>(`/context/${repoId}/signals${params}`);
}

// 圖表 API 函式

/**
 * 取得儲存庫的星數歷史圖表資料。
 */
export async function getStarsChart(
  repoId: number,
  timeRange: "7d" | "30d" | "90d" = "30d",
  signal?: AbortSignal
): Promise<StarsChartResponse> {
  return apiCall<StarsChartResponse>(`/charts/${repoId}/stars?time_range=${timeRange}`, { signal });
}

// 星數歷史回填 API 函式

/**
 * 檢查儲存庫是否符合星數歷史回填資格。
 */
export async function getBackfillStatus(repoId: number): Promise<BackfillStatus> {
  return apiCall<BackfillStatus>(`/star-history/${repoId}/status`);
}

/**
 * 回填儲存庫的星數歷史（僅限 ≤ 5000 星的儲存庫）。
 */
export async function backfillStarHistory(repoId: number): Promise<BackfillResult> {
  return apiCall<BackfillResult>(
    `/star-history/${repoId}/backfill`,
    { method: "POST" },
    { timeoutMs: BACKFILL_TIMEOUT_MS }
  );
}

/**
 * 取得儲存庫的完整星數歷史。
 */
export async function getStarHistory(
  repoId: number,
  signal?: AbortSignal
): Promise<StarHistoryResponse> {
  return apiCall<StarHistoryResponse>(`/star-history/${repoId}`, { signal });
}

// 推薦系統 API 函式

/**
 * 重新計算所有儲存庫的相似度。
 */
export async function recalculateAllSimilarities(): Promise<RecalculateAllResponse> {
  return apiCall<RecalculateAllResponse>(`/recommendations/recalculate`, {
    method: "POST",
  });
}

// 分類 API 函式

/**
 * 以樹狀結構取得分類。
 */
export async function getCategoryTree(signal?: AbortSignal): Promise<CategoryTreeResponse> {
  return apiCall<CategoryTreeResponse>(`/categories/tree`, { signal });
}

/**
 * 取得特定分類。
 */
export async function getCategory(categoryId: number): Promise<Category> {
  return apiCall<Category>(`/categories/${categoryId}`);
}

/**
 * 建立新分類。
 */
export async function createCategory(data: CategoryCreate): Promise<Category> {
  return apiCall<Category>(`/categories`, {
    method: "POST",
    body: JSON.stringify(data),
  });
}

/**
 * 更新分類。
 */
export async function updateCategory(categoryId: number, data: CategoryUpdate): Promise<Category> {
  return apiCall<Category>(`/categories/${categoryId}`, {
    method: "PUT",
    body: JSON.stringify(data),
  });
}

/**
 * 刪除分類。
 */
export async function deleteCategory(
  categoryId: number
): Promise<{ status: string; message: string }> {
  return apiCall(`/categories/${categoryId}`, {
    method: "DELETE",
  });
}

/**
 * 將儲存庫加入分類。
 */
export async function addRepoToCategory(
  categoryId: number,
  repoId: number
): Promise<{ status: string; message: string }> {
  return apiCall(`/categories/${categoryId}/repos/${repoId}`, {
    method: "POST",
  });
}

/**
 * 從分類移除儲存庫。
 */
export async function removeRepoFromCategory(
  categoryId: number,
  repoId: number
): Promise<{ status: string; message: string }> {
  return apiCall(`/categories/${categoryId}/repos/${repoId}`, {
    method: "DELETE",
  });
}

// 早期訊號 API 函式

/**
 * 列出早期訊號，嚴重度高的在前。預設只有未確認、未過期的，最多 50 筆。
 */
export async function listEarlySignals(options?: {
  signal_type?: EarlySignalType;
  severity?: EarlySignalSeverity;
  include_acknowledged?: boolean;
  include_expired?: boolean;
  limit?: number;
  signal?: AbortSignal;
}): Promise<EarlySignalListResponse> {
  const params = new URLSearchParams();
  if (options?.signal_type) params.append("signal_type", options.signal_type);
  if (options?.severity) params.append("severity", options.severity);
  if (options?.include_acknowledged) params.append("include_acknowledged", "true");
  if (options?.include_expired) params.append("include_expired", "true");
  if (options?.limit) params.append("limit", String(options.limit));

  const queryString = params.toString();
  return apiCall<EarlySignalListResponse>(
    `/early-signals/${queryString ? `?${queryString}` : ""}`,
    { signal: options?.signal }
  );
}

/**
 * 取得特定儲存庫的早期訊號。
 */
export async function getRepoSignals(
  repoId: number,
  options?: {
    include_acknowledged?: boolean;
    include_expired?: boolean;
  }
): Promise<EarlySignalListResponse> {
  const params = new URLSearchParams();
  if (options?.include_acknowledged) params.append("include_acknowledged", "true");
  if (options?.include_expired) params.append("include_expired", "true");

  const queryString = params.toString();
  return apiCall<EarlySignalListResponse>(
    `/early-signals/repo/${repoId}${queryString ? `?${queryString}` : ""}`
  );
}

/**
 * 批次取得多個儲存庫的早期訊號。
 */
export async function getRepoSignalsBatch(
  repoIds: number[],
  signal?: AbortSignal
): Promise<Record<string, EarlySignalListResponse>> {
  const res = await apiCall<{ results: Record<string, EarlySignalListResponse> }>(
    "/early-signals/batch",
    {
      method: "POST",
      body: JSON.stringify({ repo_ids: repoIds }),
      signal,
    },
    { retries: MAX_RETRIES } // 唯讀查詢，用 POST 只是為了帶 id 清單
  );
  return res.results;
}

/**
 * 取得訊號摘要統計。
 */
export async function getSignalSummary(signal?: AbortSignal): Promise<SignalSummary> {
  return apiCall<SignalSummary>(`/early-signals/summary`, { signal });
}

/**
 * 確認（acknowledge）一個訊號。detectedAt 是清單上看到的偵測時間（原字串）：id 會重用，後端對不上時回 404，
 * 不會確認到拿到同一個 id 的新訊號。
 */
export async function acknowledgeSignal(
  signalId: number,
  detectedAt: string
): Promise<{ status: string; message: string }> {
  const query = new URLSearchParams({ detected_at: detectedAt });
  return apiCall(`/early-signals/${signalId}/acknowledge?${query}`, {
    method: "POST",
  });
}

// 趨勢 API

/**
 * 取得趨勢儲存庫排行。
 */
export async function getTrends(params: {
  sortBy: string;
  limit: number;
  language?: string;
  minStars?: number | null;
}): Promise<TrendsResponse> {
  const query = new URLSearchParams({
    sort_by: params.sortBy,
    limit: String(params.limit),
  });
  if (params.language) query.set("language", params.language);
  if (params.minStars != null) query.set("min_stars", String(params.minStars));
  return apiCall<TrendsResponse>(`/trends/?${query}`);
}

// 匯出 API

export interface ExportFile {
  /** 檔案的原始 bytes：讀成字串會拿掉 CSV 開頭的 UTF-8 BOM（見 sidecar 的 routers/export.py） */
  content: Uint8Array<ArrayBuffer>;
  /** 後端在 Content-Disposition 給的檔名；讀不到時為 null，由呼叫端用自己的預設檔名 */
  filename: string | null;
}

function parseAttachmentFilename(header: string | null): string | null {
  const match = header?.match(/filename="([^"]+)"/);
  return match ? match[1] : null;
}

/**
 * 取得匯出檔的內容，交給呼叫端存檔。
 *
 * 跟其他 API 一樣帶著 X-Session-Secret：頁面導覽式的 `<a href download>` 不帶 header，
 * 正式版的 sidecar 會回 403。回應是檔案本身（JSON 或 CSV），不是 ApiResponse 信封。
 */
export async function fetchExportFile(url: string): Promise<ExportFile> {
  const secret = await getSessionSecret();
  const timeoutController = new AbortController();
  // 逾時看旗標、計時到讀完 body 才停，理由同 doFetch
  let timedOut = false;
  const timeoutId = setTimeout(() => {
    timedOut = true;
    timeoutController.abort();
  }, DEFAULT_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      headers: secret ? { "X-Session-Secret": secret } : {},
      signal: timeoutController.signal,
    });
    if (!response.ok) {
      // 在 try 裡 throw 是刻意的：下面的 catch 只把逾時／斷線轉成 ApiError，ApiError 本身原樣重拋
      // noinspection ExceptionCaughtLocallyJS
      throw await apiErrorFromResponse(response);
    }
    // 讀 body 也放在 try 裡：逾時或斷線可能發生在這一步
    return {
      content: new Uint8Array(await response.arrayBuffer()),
      filename: parseAttachmentFilename(response.headers.get("Content-Disposition")),
    };
  } catch (err) {
    if (err instanceof ApiError) throw err;
    if (timedOut) {
      throw new ApiError(0, API_ERROR_MESSAGES.TIMED_OUT);
    }
    // 連不上 sidecar：跟 doFetch 一樣立刻重探（見 sidecarConnection.ts）
    reportSidecarUnreachable();
    throw new ApiError(
      0,
      `${API_ERROR_MESSAGES.NETWORK_ERROR}: ${err instanceof Error ? err.message : API_ERROR_MESSAGES.UNKNOWN_ERROR}`
    );
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * 取得追蹤清單 JSON 的匯出下載 URL。
 */
export function getExportWatchlistJsonUrl(): string {
  return `${API_ENDPOINT}/export/watchlist.json`;
}

/**
 * 取得追蹤清單 CSV 的匯出下載 URL。
 */
export function getExportWatchlistCsvUrl(): string {
  return `${API_ENDPOINT}/export/watchlist.csv`;
}

/**
 * 取得趨勢 JSON 的匯出下載 URL。
 */
export function getExportTrendsJsonUrl(
  sortBy: string,
  language?: string,
  minStars?: number | null
): string {
  const params = new URLSearchParams({ sort_by: sortBy });
  if (language) params.set("language", language);
  if (minStars != null) params.set("min_stars", String(minStars));
  return `${API_ENDPOINT}/export/trends.json?${params}`;
}

/**
 * 取得趨勢 CSV 的匯出下載 URL。
 */
export function getExportTrendsCsvUrl(
  sortBy: string,
  language?: string,
  minStars?: number | null
): string {
  const params = new URLSearchParams({ sort_by: sortBy });
  if (language) params.set("language", language);
  if (minStars != null) params.set("min_stars", String(minStars));
  return `${API_ENDPOINT}/export/trends.csv?${params}`;
}

// GitHub 驗證 API 函式

/**
 * 啟動 GitHub Device Flow 驗證。
 * 回傳 device code 與 user code 供使用者在 GitHub 上輸入。
 */
export async function initiateDeviceFlow(): Promise<DeviceCodeResponse> {
  return apiCall<DeviceCodeResponse>(`/github-auth/device-code`, {
    method: "POST",
  });
}

/**
 * 在 Device Flow 期間輪詢授權狀態。
 * 定期呼叫直到 status 為 "success" 或 "error"/"expired"。
 */
export async function pollAuthorization(deviceCode: string): Promise<PollResponse> {
  return apiCall<PollResponse>(`/github-auth/poll`, {
    method: "POST",
    body: JSON.stringify({ device_code: deviceCode }),
  });
}

/**
 * 取得目前 GitHub 連結狀態。GitHub 那端確認不了時是 502（見後端 get_connection_status）。
 * 不在這裡重試：GitHub 逾時時後端每一次都要等到逾時（連線、讀取各 10 秒）才回 502，再試兩次就多等兩輪才說讀不到，
 * 還多送兩次可能已經失效的 token。讀不到時卡片有重試鈕，診斷區塊每分鐘也會重讀
 */
export async function getGitHubConnectionStatus(
  signal?: AbortSignal
): Promise<GitHubConnectionStatus> {
  return apiCall<GitHubConnectionStatus>(`/github-auth/status`, { signal }, { retries: 0 });
}

/**
 * 移除已儲存的憑證以中斷 GitHub 連結。
 */
export async function disconnectGitHub(): Promise<DisconnectResponse> {
  return apiCall<DisconnectResponse>(`/github-auth/disconnect`, {
    method: "POST",
  });
}

// 警報 API 函式

/**
 * 列出警報規則可用的訊號類型。
 */
export async function listSignalTypes(): Promise<SignalTypeInfo[]> {
  return apiCall<SignalTypeInfo[]>(`/alerts/signal-types`);
}

/**
 * 列出所有警報規則。
 */
export async function listAlertRules(): Promise<AlertRule[]> {
  return apiCall<AlertRule[]>(`/alerts/rules`);
}

/**
 * 建立新警報規則。
 */
export async function createAlertRule(data: AlertRuleCreate): Promise<AlertRule> {
  return apiCall<AlertRule>(`/alerts/rules`, {
    method: "POST",
    body: JSON.stringify(data),
  });
}

/**
 * 更新警報規則。
 */
export async function updateAlertRule(ruleId: number, data: AlertRuleUpdate): Promise<AlertRule> {
  return apiCall<AlertRule>(`/alerts/rules/${ruleId}`, {
    method: "PATCH",
    body: JSON.stringify(data),
  });
}

/**
 * 刪除警報規則。
 */
export async function deleteAlertRule(ruleId: number): Promise<{ status: string; id: number }> {
  return apiCall(`/alerts/rules/${ruleId}`, {
    method: "DELETE",
  });
}

/**
 * 列出已觸發的警報。
 */
export async function listTriggeredAlerts(
  unacknowledgedOnly: boolean = false,
  limit: number = 50,
  signal?: AbortSignal,
  options: {
    /** 不列在通知中心清除過的（鈴鐺用；儀表板的近期活動照列） */
    excludeDismissed?: boolean;
  } = {}
): Promise<TriggeredAlert[]> {
  const params = new URLSearchParams();
  if (unacknowledgedOnly) params.append("unacknowledged_only", "true");
  params.append("limit", String(limit));
  if (options.excludeDismissed) params.append("exclude_dismissed", "true");
  return apiCall<TriggeredAlert[]>(`/alerts/triggered?${params}`, { signal });
}

/**
 * 確認一個已觸發的警報。triggeredAt 是清單上看到的觸發時間（原字串）：id 會重用，後端對不上時回
 * TRIGGERED_ALERT_NOT_FOUND，不會確認到拿到同一個 id 的新警報。
 */
export async function acknowledgeTriggeredAlert(
  alertId: number,
  triggeredAt?: string
): Promise<{ status: string; id: number }> {
  const query =
    triggeredAt === undefined ? "" : `?${new URLSearchParams({ triggered_at: triggeredAt })}`;
  return apiCall(`/alerts/triggered/${alertId}/acknowledge${query}`, {
    method: "POST",
  });
}

/**
 * 在通知中心清除一個已觸發的警報：一併確認，之後鈴鐺的清單（excludeDismissed）不再列出。
 * triggeredAt 的意思同 acknowledgeTriggeredAlert。
 */
export async function dismissTriggeredAlert(
  alertId: number,
  triggeredAt?: string
): Promise<{ status: string; id: number }> {
  const query =
    triggeredAt === undefined ? "" : `?${new URLSearchParams({ triggered_at: triggeredAt })}`;
  return apiCall(`/alerts/triggered/${alertId}/dismiss${query}`, {
    method: "POST",
  });
}

/**
 * 手動觸發警報檢查。
 */
export async function checkAlerts(): Promise<{
  status: string;
  triggered_count: number;
  triggered: { id: number; rule_id: number; repo_id: number; signal_value: number }[];
  /** 讀寫失敗、沒檢查完的規則數：> 0 時這次沒有全部完成 */
  failed_rule_count: number;
}> {
  return apiCall(`/alerts/check`, {
    method: "POST",
  });
}

// 探索 API 函式

/**
 * 使用 GitHub Search API 搜尋儲存庫。
 */
export async function searchRepos(
  query: string,
  filters: SearchFilters = {},
  page: number = 1,
  signal?: AbortSignal
): Promise<SearchResponse> {
  const params = new URLSearchParams({
    q: query,
    page: String(page),
    per_page: String(GITHUB_SEARCH_PAGE_SIZE),
  });
  if (filters.language) params.set("language", filters.language);
  if (filters.minStars) params.set("min_stars", String(filters.minStars));
  if (filters.maxStars) params.set("max_stars", String(filters.maxStars));
  if (filters.topic) params.set("topic", filters.topic);
  if (filters.sort) params.set("sort", filters.sort);
  if (filters.order) params.set("order", filters.order);
  if (filters.license) params.set("license", filters.license);
  if (filters.hideArchived) params.set("hide_archived", "true");

  return apiCall<SearchResponse>(`/discovery/search?${params}`, { signal });
}

// 週報摘要 API 函式

/**
 * 取得摘要資料。days 由後端限制在 7–30，超出回 422
 * （呼叫端 DashboardTimeRange 只給 7|14|30，那是 UI 的選擇不是這裡的契約）。
 */
export async function getWeeklySummary(
  days: number = 7,
  signal?: AbortSignal
): Promise<WeeklySummaryResponse> {
  return apiCall<WeeklySummaryResponse>(`/summary/weekly?days=${days}`, { signal });
}

/** 自上次看過之後的事件；不會推進游標 */
export async function getDigest(signal?: AbortSignal): Promise<DigestResponse> {
  return apiCall<DigestResponse>("/digest", { signal });
}

/** 推進游標到這批回應帶的 cursor，不是送出當下的最大 id：讀取之後才寫入的事件，使用者還沒看到 */
export async function markDigestSeen(cursor: DigestCursor): Promise<DigestCursor> {
  return apiCall<DigestCursor>("/digest/seen", {
    method: "POST",
    body: JSON.stringify({ cursor }),
  });
}

/**
 * 取得所有追蹤 repo 的聚合星數歷史（用於 Dashboard Portfolio 圖表）。
 * days 由後端限制在 7–365，超出回 422。
 */
export async function getPortfolioHistory(
  days: number = 30,
  signal?: AbortSignal
): Promise<PortfolioHistoryResponse> {
  return apiCall<PortfolioHistoryResponse>(`/star-history/portfolio?days=${days}`, { signal });
}

// 對比模式 API 函式

/**
 * 取得多 repo 對比圖表資料。
 */
export async function getComparisonChart(
  repoIds: number[],
  timeRange: ComparisonTimeRange = "30d",
  normalize: boolean = false
): Promise<ComparisonChartResponse> {
  return apiCall<ComparisonChartResponse>(
    `/comparison/chart`,
    {
      method: "POST",
      body: JSON.stringify({
        repo_ids: repoIds,
        time_range: timeRange,
        normalize,
      }),
    },
    { retries: MAX_RETRIES } // 唯讀查詢，用 POST 只是為了帶 id 清單
  );
}

// 個人化推薦 API 函式

/**
 * 取得基於 watchlist 的個人化推薦。
 */
export async function getPersonalizedRecommendations(
  limit: number = 10,
  signal?: AbortSignal
): Promise<PersonalizedResponse> {
  return apiCall<PersonalizedResponse>(`/recommendations/personalized?limit=${limit}`, { signal });
}

// 應用程式設定 API 函式

/** 取得定時更新間隔設定。 */
export async function getFetchInterval(signal?: AbortSignal): Promise<FetchIntervalResponse> {
  return apiCall<FetchIntervalResponse>("/settings/fetch-interval", { signal });
}

/** 更新定時更新間隔設定。 */
export async function updateFetchInterval(
  intervalMinutes: number,
  signal?: AbortSignal
): Promise<FetchIntervalResponse> {
  return apiCall<FetchIntervalResponse>("/settings/fetch-interval", {
    method: "PUT",
    body: JSON.stringify({ interval_minutes: intervalMinutes }),
    signal,
  });
}

/** 取得快照保留天數設定。 */
export async function getSnapshotRetention(
  signal?: AbortSignal
): Promise<SnapshotRetentionResponse> {
  return apiCall<SnapshotRetentionResponse>("/settings/snapshot-retention", { signal });
}

/** 更新快照保留天數設定。 */
export async function updateSnapshotRetention(
  retentionDays: number,
  signal?: AbortSignal
): Promise<SnapshotRetentionResponse> {
  return apiCall<SnapshotRetentionResponse>("/settings/snapshot-retention", {
    method: "PUT",
    body: JSON.stringify({ retention_days: retentionDays }),
    signal,
  });
}

/** 取得訊號偵測門檻設定。 */
export async function getSignalThresholds(signal?: AbortSignal): Promise<SignalThresholdsResponse> {
  return apiCall<SignalThresholdsResponse>("/settings/signal-thresholds", { signal });
}

/** 更新訊號偵測門檻設定。 */
export async function updateSignalThresholds(
  updates: SignalThresholdsUpdate,
  signal?: AbortSignal
): Promise<SignalThresholdsResponse> {
  return apiCall<SignalThresholdsResponse>("/settings/signal-thresholds", {
    method: "PUT",
    body: JSON.stringify(updates),
    signal,
  });
}

/** 取得最近的日誌（範圍與遮掉的內容見 sidecar 的 services/log_export.py）。 */
export async function getRecentLogs(signal?: AbortSignal): Promise<{ logs: string }> {
  return apiCall<{ logs: string }>("/settings/logs", { signal });
}

/** 設定頁的「清除快取」。後端什麼都不清、直接回 ok：畫面換成新資料靠呼叫端接著做的 invalidateQueries */
export async function clearCache(signal?: AbortSignal): Promise<{ status: string }> {
  return apiCall<{ status: string }>("/settings/clear-cache", { method: "POST", signal });
}

/** 取得系統診斷資訊。 */
export async function getDiagnostics(signal?: AbortSignal): Promise<DiagnosticsResponse> {
  return apiCall<DiagnosticsResponse>("/settings/diagnostics", { signal });
}

/** 重設所有追蹤資料（需確認）。 */
export async function resetAllData(signal?: AbortSignal): Promise<ResetDataResponse> {
  return apiCall<ResetDataResponse>("/settings/reset-data", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ confirm: "RESET" }),
    signal,
  });
}

// --- For You Feed ---

/** 取得興趣清單。 */
export async function getInterests(signal?: AbortSignal): Promise<InterestListResponse> {
  return apiCall<InterestListResponse>("/interests", { signal });
}

/** 新增興趣。 */
export async function createInterest(input: InterestCreate): Promise<Interest> {
  return apiCall<Interest>("/interests", { method: "POST", body: JSON.stringify(input) });
}

/** 取得上次算好的熱門主題（純讀快取，不會觸發 GitHub 請求）。 */
export async function getTrendingTopics(signal?: AbortSignal): Promise<TrendingResponse> {
  return apiCall<TrendingResponse>("/interests/trending", { signal });
}

/** 重算進行中的進度。輪詢用，逾時設短——拿不到就當作沒有進度，不阻塞畫面。 */
export async function getTrendingProgress(signal?: AbortSignal): Promise<TrendingProgress> {
  return apiCall<TrendingProgress>(
    "/interests/trending/progress",
    { signal },
    { timeoutMs: 5_000 }
  );
}

/**
 * 重新計算熱門主題。
 *
 * 實測首次約 135 秒（最多 36 次搜尋，每次先等 2.2 秒節流，再加 GitHub 的回應時間），全站總量命中快取後約 36 秒，
 * 所以逾時放到 4 分鐘。不重試：後端同時只跑一輪，逾時後重送只會接上還在跑的那一輪、再等一次 4 分鐘。
 */
export async function refreshTrendingTopics(): Promise<TrendingResponse> {
  return apiCall<TrendingResponse>(
    "/interests/trending/refresh",
    { method: "POST" },
    { timeoutMs: 240_000, retries: 0 }
  );
}

/** 刪除興趣。 */
export async function deleteInterest(id: number): Promise<void> {
  return apiCall<void>(`/interests/${id}`, { method: "DELETE" });
}

/** 取得黑名單。 */
export async function getExclusions(signal?: AbortSignal): Promise<ExclusionListResponse> {
  return apiCall<ExclusionListResponse>("/interests/exclusions", { signal });
}

/** 新增黑名單關鍵字。 */
export async function addExclusion(term: string): Promise<ExcludeTerm> {
  return apiCall<ExcludeTerm>("/interests/exclusions", {
    method: "POST",
    body: JSON.stringify({ term }),
  });
}

/** 移除黑名單關鍵字。 */
export async function removeExclusion(id: number): Promise<void> {
  return apiCall<void>(`/interests/exclusions/${id}`, { method: "DELETE" });
}

/** 取得今日 feed。 */
export async function getFeed(signal?: AbortSignal): Promise<FeedResponse> {
  return apiCall<FeedResponse>("/feed", { signal });
}

/** 觸發今日 feed 產生（已存在則後端直接回傳既有數量）。 */
export async function generateFeed(): Promise<GenerateFeedResult> {
  // 這支端點會對每個興趣各打一次 GitHub search，30 秒的預設逾時很容易踩到；
  // 而且它有副作用又不冪等，逾時重試會讓伺服器端同時跑多輪產生（正是
  // feed_generator 靠接住 IntegrityError 處理的那個競態）。故拉長逾時並停用重試。
  return apiCall<GenerateFeedResult>(
    "/feed/generate",
    { method: "POST" },
    { timeoutMs: 120_000, retries: 0 }
  );
}

/** 送出 feed 項目回饋。 */
export async function sendFeedFeedback(
  itemId: number,
  action: FeedFeedbackAction
): Promise<FeedItem> {
  return apiCall<FeedItem>(`/feed/items/${itemId}/feedback`, {
    method: "POST",
    body: JSON.stringify({ action }),
  });
}

/**
 * 記錄使用者點開了這則 feed 的連結。
 *
 * 不重試，呼叫端也不等它、不處理失敗（見 FeedItemCard）：這是統計訊號，漏掉一筆沒關係，不能拖住或弄壞開連結。
 */
export async function markFeedItemOpened(itemId: number): Promise<void> {
  return apiCall<void>(`/feed/items/${itemId}/opened`, { method: "POST" }, { retries: 0 });
}

/** 取得近 N 天的 feed 成效。 */
export async function getFeedStats(days = 30, signal?: AbortSignal): Promise<FeedStats> {
  return apiCall<FeedStats>(`/feed/stats?days=${days}`, { signal });
}
