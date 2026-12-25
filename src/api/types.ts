/**
 * API 型別定義。
 * 所有與 Python sidecar 通訊的介面型別集中在此。
 */

import type { ContextSignalType } from "../constants/contextSignalTypes";
import type { ERROR_CODES, ErrorCode } from "../constants/errorCodes";

// 基礎型別

export interface RepoWithSignals {
  id: number;
  owner: string;
  name: string;
  full_name: string;
  url: string;
  description: string | null;
  /** GitHub 的 repo id。名稱會過期（本機那一列可能還是改名前的名字），id 不會：探索頁靠它認出已經追蹤的 repo */
  github_id: number | null;
  language: string | null;
  added_at: string;
  updated_at: string;
  stars: number | null;
  forks: number | null;
  /** 單日 star 變化量。有七日變化的 repo 比有單日變化的少時，「在動」面板改用它（見 utils/movers.ts 的 pickWindow） */
  stars_delta_1d: number | null;
  stars_delta_7d: number | null;
  stars_delta_30d: number | null;
  velocity: number | null;
  acceleration: number | null;
  trend: number | null; // -1, 0, 1 表示趨勢方向
  forks_delta_7d: number | null;
  forks_delta_30d: number | null;
  issues_delta_7d: number | null;
  issues_delta_30d: number | null;
  last_fetched: string | null;
  /** 所屬分類（id 由小到大）：Watchlist 篩選分類時直接用它，不另查分類成員 */
  category_ids: number[];
}

export interface RepoListResponse {
  repos: RepoWithSignals[];
  total: number;
  page?: number | null;
  per_page?: number | null;
  total_pages?: number | null;
  /** fetch-all 專用：失敗數必須在 data 裡（message 會被 apiCall 丟棄） */
  success_count?: number | null;
  failed_count?: number | null;
}

export interface RepoCreate {
  owner?: string;
  name?: string;
  url?: string;
}

/**
 * 批次加入裡一筆沒加入的原因。GitHub 那端的四種跟單筆加入回應的 code 同名；GITHUB_UNAVAILABLE 是其餘的
 * GitHub 錯誤與連不上，INVALID_NAME 是名稱不可能是 GitHub 的名稱（沒問 GitHub），UNEXPECTED 是沒預期到的錯誤。
 * 用名稱從 ERROR_CODES 取：寫了那裡沒有的名稱時 tsc 會擋
 */
export type BatchFailureCode = (typeof ERROR_CODES)[
  | "INVALID_NAME"
  | "NAME_HELD"
  | "GITHUB_NOT_FOUND"
  | "GITHUB_RATE_LIMIT"
  | "GITHUB_AUTH_FAILED"
  | "GITHUB_FORBIDDEN"
  | "GITHUB_UNAVAILABLE"
  | "UNEXPECTED"];

export interface BatchImportResult {
  total: number;
  success: number;
  skipped: number;
  failed: number;
  /** 沒加入的每一筆與原因 */
  failures: { full_name: string; code: BatchFailureCode }[];
  /** GitHub 說限流之後就停止送出：後面沒有送出的也算在 failed 裡 */
  rate_limited: boolean;
}

// Context Signal 型別

export interface ContextBadge {
  type: "hn";
  label: string;
  url: string;
  score: number | null;
  is_recent: boolean;
}

export interface ContextBadgesResponse {
  badges: ContextBadge[];
  repo_id: number;
}

export interface ContextSignal {
  id: number;
  signal_type: ContextSignalType;
  external_id: string;
  title: string;
  url: string;
  score: number | null;
  comment_count: number | null;
  author: string | null;
  published_at: string | null;
  fetched_at: string;
}

export interface ContextSignalsResponse {
  signals: ContextSignal[];
  total: number;
  repo_id: number;
}

// 星數歷史回填型別

export interface BackfillStatus {
  repo_id: number;
  repo_name: string;
  can_backfill: boolean;
  current_stars: number;
  max_stars_allowed: number;
  has_backfilled_data: boolean;
  backfilled_days: number;
  /** 回填新建的列數：抓取不會讓它變多（backfilled_days 是全部的快照列，抓取每個 UTC 日也加一列） */
  backfilled_rows: number;
  message: string;
}

export interface BackfillResult {
  repo_id: number;
  repo_name: string;
  success: boolean;
  total_stargazers: number;
  snapshots_created: number;
  earliest_date: string | null;
  latest_date: string | null;
  /** 後端的英文內部用語，不上畫面：要說原因看 code */
  message: string;
  /** 失敗的原因代碼（"TOO_MANY_STARS"、"GITHUB_NOT_CONNECTED"），成功時是 null。不認得的代碼當成一般的沒有回填 */
  code: string | null;
}

export interface StarHistoryPoint {
  date: string;
  stars: number;
}

export interface StarHistoryResponse {
  repo_id: number;
  repo_name: string;
  history: StarHistoryPoint[];
  is_backfilled: boolean;
  total_points: number;
}

// 圖表型別

/**
 * 比較圖表：數字是 null 時不能當成 0。正規化且基期為 0 的算不出百分比（整條都是 null），回填的日子沒有 forks 與 open_issues。
 * 畫的時候把中間的 null 連過去，開頭與結尾的那幾天沒有線，整條都是 null 就整條不畫。
 * 星數圖表：只有 stars 能用。回填的日子 forks 是 0 不是 null，後端也不回 open_issues；「全部」的這兩欄由 useStarsChart 填 0
 */
export interface ChartDataPoint {
  date: string;
  stars: number | null;
  forks: number | null;
  open_issues: number | null;
}

export interface StarsChartResponse {
  repo_id: number;
  repo_name: string;
  time_range: string;
  data_points: ChartDataPoint[];
  min_stars: number;
  max_stars: number;
}

// API 錯誤類別

export class ApiError extends Error {
  constructor(
    public status: number,
    public detail: string,
    /** 後端的原因代碼（見 constants/errorCodes）。型別上收任何字串：後端新加、前端還不認得的代碼不會被型別擋掉 */
    public code: ErrorCode | (string & {}) | null = null
  ) {
    super(detail);
    this.name = "ApiError";
  }
}

// 推薦系統型別

export interface RecalculateAllResponse {
  total_repos: number;
  processed: number;
  similarities_found: number;
}

// 個人化推薦型別

export interface PersonalizedRecommendation {
  repo_id: number;
  full_name: string;
  description: string | null;
  language: string | null;
  url: string;
  stars: number | null;
  velocity: number | null;
  trend: number | null;
  similarity_score: number;
  shared_topics: string[];
  same_language: boolean;
  source_repo_id: number;
  source_repo_name: string;
}

export interface PersonalizedResponse {
  recommendations: PersonalizedRecommendation[];
  total: number;
  based_on_repos: number;
}

// 分類型別

export interface Category {
  id: number;
  name: string;
  description: string | null;
  icon: string | null;
  color: string | null;
  parent_id: number | null;
  sort_order: number;
  created_at: string;
  repo_count: number;
}

export interface CategoryTreeNode {
  id: number;
  name: string;
  description: string | null;
  icon: string | null;
  color: string | null;
  sort_order: number;
  repo_count: number;
  children: CategoryTreeNode[];
}

export interface CategoryTreeResponse {
  tree: CategoryTreeNode[];
  total: number;
}

export interface CategoryCreate {
  name: string;
  description?: string;
  icon?: string;
  color?: string;
  parent_id?: number;
}

/** 沒送的欄位後端不動；要清掉說明、圖示或顏色得明確送 null */
export interface CategoryUpdate {
  name?: string;
  description?: string | null;
  icon?: string | null;
  color?: string | null;
  parent_id?: number | null;
  sort_order?: number;
}

/** 編輯框能改的欄位。不含 parent_id：帶了不存在的父分類時後端也回 404，就分不出是不是分類本身不在 */
export type CategoryEditFields = Pick<CategoryUpdate, "name" | "description" | "icon" | "color">;

// 早期訊號型別

export type EarlySignalType = "rising_star" | "sudden_spike" | "breakout" | "viral_hn";

export type EarlySignalSeverity = "low" | "medium" | "high";

export interface EarlySignal {
  id: number;
  repo_id: number;
  repo_name: string;
  signal_type: EarlySignalType;
  severity: EarlySignalSeverity;
  description: string;
  velocity_value: number | null;
  star_count: number | null;
  percentile_rank: number | null;
  /** 描述模板的比較基準（sudden_spike 是之前的平均日增、breakout 是前幾週的日均）；其他類型與舊列為 null */
  baseline_value: number | null;
  /** viral_hn 的 HN 標題（內容非文案，不翻譯）；舊列為 null */
  context_title: string | null;
  detected_at: string;
  expires_at: string | null;
  acknowledged: boolean;
  acknowledged_at: string | null;
}

export interface EarlySignalListResponse {
  signals: EarlySignal[];
  total: number;
}

export interface SignalSummary {
  total_active: number;
  by_type: Record<string, number>;
  by_severity: Record<string, number>;
  repos_with_signals: number;
  /**
   * 最早的快照到今天涵蓋幾天。用來區分「檢查過但沒訊號」與「某些檢查的歷史還不夠」：
   * breakout 要有約 30 天前的快照，剛加入、沒回填過 star 歷史的專案，頭一個月算不出來。
   */
  snapshot_days_covered: number;
  /**
   * 早期訊號偵測做完過沒有（至少一個 repo 檢查完）。沒做過時沒有訊號不代表檢查過了：新安裝後加入第一批專案、
   * 還沒有一輪抓取做到偵測，或偵測每次都失敗時就是這樣。偵測什麼時候跑見 sidecar/routers/early_signals.py 的同名欄位
   */
  detection_ran: boolean;
  /**
   * 上次偵測檢查了幾個 repo（有快照、偵測沒失敗的；沒做完過時是 0）。不是現在的追蹤數：
   * 偵測之後才加入的還沒檢查過，之後移除的檢查過
   */
  repos_checked: number;
}

// 趨勢型別

export interface TrendingRepo {
  id: number;
  owner: string;
  name: string;
  full_name: string;
  url: string;
  description: string | null;
  language: string | null;
  stars: number | null;
  stars_delta_7d: number | null;
  stars_delta_30d: number | null;
  velocity: number | null;
  acceleration: number | null;
  trend: number | null;
  forks_delta_7d: number | null;
  forks_delta_30d: number | null;
  issues_delta_7d: number | null;
  issues_delta_30d: number | null;
  rank: number;
}

export interface TrendsResponse {
  repos: TrendingRepo[];
  total: number;
  sort_by: string;
  /**
   * 目前沒有任何 repo 算得出來的排序鍵，選它只會得到空榜單：前端停用這些頁籤，不叫人放寬語言或最低星數。
   * 多半是歷史資料還不夠；加速度在上週星數沒動、本週有動時也算不出來
   */
  empty_sorts: string[];
}

// GitHub 驗證型別

export interface DeviceCodeResponse {
  device_code: string;
  user_code: string;
  verification_uri: string;
  expires_in: number;
  interval: number;
}

export interface PollResponse {
  status: "success" | "pending" | "expired" | "error";
  username?: string;
  error?: string;
  slow_down?: boolean;
  interval?: number; // slow_down 為 true 時使用的新間隔
}

export interface GitHubConnectionStatus {
  connected: boolean;
  username?: string;
  rate_limit_remaining?: number;
  rate_limit_total?: number;
  rate_limit_reset?: number; // 配額重置的 Unix timestamp
  error?: string;
}

export interface DisconnectResponse {
  success: boolean;
  message: string;
}

// 警報型別

export interface SignalTypeInfo {
  type: string;
  name: string;
  description: string;
}

export type AlertOperator = ">" | "<" | ">=" | "<=" | "==";

export interface AlertRule {
  id: number;
  name: string;
  description: string | null;
  repo_id: number | null;
  repo_name: string | null;
  signal_type: string;
  operator: AlertOperator;
  threshold: number;
  enabled: boolean;
  created_at: string;
  updated_at: string;
}

export interface AlertRuleCreate {
  name: string;
  description?: string;
  repo_id?: number;
  signal_type: string;
  operator: AlertOperator;
  threshold: number;
  enabled?: boolean;
}

export interface AlertRuleUpdate {
  name?: string;
  /** 沒傳＝不動；null＝清掉說明 */
  description?: string | null;
  /** 沒傳＝不動；null＝改成套用到所有儲存庫 */
  repo_id?: number | null;
  signal_type?: string;
  operator?: AlertOperator;
  threshold?: number;
  enabled?: boolean;
}

export interface TriggeredAlert {
  id: number;
  rule_id: number;
  rule_name: string;
  repo_id: number;
  repo_name: string;
  signal_type: string;
  signal_value: number;
  threshold: number;
  operator: AlertOperator;
  triggered_at: string;
  acknowledged: boolean;
  acknowledged_at: string | null;
}

// 探索型別

export interface DiscoveryRepo {
  id: number;
  full_name: string;
  owner: string;
  name: string;
  description: string | null;
  language: string | null;
  stars: number;
  forks: number;
  url: string;
  topics: string[];
  created_at: string;
  updated_at: string;
  owner_avatar_url: string | null;
  open_issues_count: number;
  license_spdx: string | null;
  license_name: string | null;
  archived: boolean;
}

export interface SearchResponse {
  repos: DiscoveryRepo[];
  total_count: number;
  page: number;
  per_page: number;
  has_more: boolean;
}

export interface SearchFilters {
  language?: string;
  minStars?: number;
  maxStars?: number;
  topic?: string;
  sort?: "stars" | "forks" | "updated";
  order?: "asc" | "desc";
  license?: string;
  hideArchived?: boolean;
}

// 週報摘要型別

export interface WeeklyRepoSummary {
  repo_id: number;
  full_name: string;
  stars: number;
  stars_delta_7d: number;
  velocity: number;
  trend: number;
}

export interface WeeklyHNMention {
  repo_id: number;
  repo_name: string;
  hn_title: string;
  hn_score: number;
  hn_url: string;
}

export interface WeeklyRelease {
  repo_id: number;
  repo_name: string;
  /** 版本標題，通常是 tag（可能再加上 release 名稱） */
  title: string;
  url: string;
  /** 從 release notes 掃出的標記：breaking / security / deprecation */
  tags: string[];
  published_at: string | null;
}

export interface WeeklySummaryResponse {
  period_start: string;
  period_end: string;
  total_repos: number;
  total_new_stars: number;
  /** 有幾個 repo 算得出星數差值：今天有快照，days 天前（或再往前幾天內）也有。條件見 weekly_summary.py 的
   *  _fetch_snapshot_deltas。0 時 total_new_stars、top_gainers、top_losers 都不具意義。
   *  標成 optional 是因為舊版 sidecar 不會回這個欄位（開發時前後端版本會錯開），
   *  消費端必須把「缺席」和 0 當同一件事處理。 */
  repos_compared?: number;
  top_gainers: WeeklyRepoSummary[];
  top_losers: WeeklyRepoSummary[];
  alerts_triggered: number;
  early_signals_detected: number;
  early_signals_by_type: Record<string, number>;
  hn_mentions: WeeklyHNMention[];
  releases: WeeklyRelease[];
  accelerating: number;
  decelerating: number;
}

// 對比模式型別

export interface ComparisonRepoData {
  repo_id: number;
  repo_name: string;
  color: string;
  data_points: ChartDataPoint[];
  current_stars: number;
  velocity: number | null;
  acceleration: number | null;
  trend: number | null;
  stars_delta_7d: number | null;
  stars_delta_30d: number | null;
  issues_delta_7d: number | null;
  issues_delta_30d: number | null;
}

export interface ComparisonChartResponse {
  repos: ComparisonRepoData[];
  time_range: string;
  /** 被略過的封存 repo id。存好的比較組合中有人取消追蹤時，後端回報而非整批 404 */
  skipped_archived: number[];
}

export type ComparisonTimeRange = "7d" | "30d" | "90d" | "all";

// Portfolio 歷史型別

export interface PortfolioHistoryPoint {
  date: string; // "YYYY-MM-DD"
  total_stars: number;
  repo_count: number;
  /** 與前一個快照日相比的新增星數，只算兩天都有快照的 repo。第一個點為 null */
  stars_gained: number | null;
}

export interface PortfolioHistoryResponse {
  history: PortfolioHistoryPoint[];
  total_points: number;
  days: number;
}

// Dashboard 時間範圍

export type DashboardTimeRange = 7 | 14 | 30;

// 應用程式設定型別

export interface FetchIntervalResponse {
  interval_minutes: number;
}

export interface SnapshotRetentionResponse {
  retention_days: number;
}

export interface SignalThresholdsResponse {
  rising_star_min_velocity: number;
  sudden_spike_multiplier: number;
  breakout_velocity_threshold: number;
  viral_hn_min_score: number;
}

export interface SignalThresholdsUpdate {
  rising_star_min_velocity?: number;
  sudden_spike_multiplier?: number;
  breakout_velocity_threshold?: number;
  viral_hn_min_score?: number;
}

export interface DiagnosticsResponse {
  version: string;
  db_path: string;
  db_size_mb: number;
  total_repos: number;
  total_snapshots: number;
  last_snapshot_at: string | null;
  uptime_seconds: number;
  /**
   * 追蹤中的 repo 至少有一半在這之後從 GitHub 抓過（重開 app 之前抓的、背景收集器抓的都算）；抓過的不到一半時是 null。
   * 不是「最近一筆」：只加入或只更新一個時不會變成剛剛
   */
  last_fetch_success: string | null;
  last_fetch_failure: string | null;
  last_fetch_error: string | null;
  last_alert_check: string | null;
  /**
   * 最近一輪定時警報檢查沒做完時才有值（sidecar 的排程與啟動時那一輪；設定頁的立即檢查不記，背景收集器記在它自己的心跳）。
   * failed_rule_count 是沒檢查完的規則數，整輪中斷時是 null。之後定時的檢查有一輪全部檢查完就變回 null
   */
  last_alert_check_problem: { at: string; failed_rule_count: number | null } | null;
  last_backup: string | null;
  /**
   * 後端此刻是否正在跑全量抓取。UI 的「正在從 GitHub 抓取…」不能只看自己的 promise，也要看這個：
   * 手動觸發撞到排程中的抓取時 POST 會立刻回 409，promise 結束了但抓取還在跑。
   */
  fetch_in_progress: boolean;
}

export interface ResetDataResponse {
  status: string;
  deleted_repos: number;
}

export interface TrendingTopic {
  topic: string;
  /** 取樣到的新專案（最近 60 天建立、30 星以上，最多 600 個）裡有幾個標了它 */
  sample_count: number;
  /** 全 GitHub 有幾個 repo 標了它 */
  global_count: number;
  /** 升溫比值：每十萬個標了它的 repo 中，有幾個在這次的樣本裡。排序用，不是精確指標 */
  heat: number;
  already_added: boolean;
}

export interface TrendingProgress {
  running: boolean;
  /** "sampling"（取樣）或 "counting"（查熱度） */
  phase: string;
  done: number;
  total: number;
}

export interface TrendingResponse {
  topics: TrendingTopic[];
  /** null 代表從未計算過 */
  computed_at: string | null;
}

// --- For You Feed ---

export type InterestKind = "topic" | "language" | "keyword";

export interface Interest {
  id: number;
  term: string;
  kind: InterestKind;
  weight: number;
}

export interface InterestCreate {
  term: string;
  kind: InterestKind;
  weight: number;
}

export interface InterestListResponse {
  interests: Interest[];
}

export interface ExcludeTerm {
  id: number;
  term: string;
}

export interface ExclusionListResponse {
  exclusions: ExcludeTerm[];
}

export interface FeedReason {
  matched: string[];
  stars: number;
  age_days: number | null;
  /** repo 最後一次 push 的時間，用於判斷專案是否仍在維護 */
  pushed_at: string | null;
}

export type FeedFeedbackAction = "starred" | "dismissed";

export interface FeedItem {
  id: number;
  github_id: number;
  full_name: string;
  owner: string;
  name: string;
  description: string | null;
  language: string | null;
  topics: string[];
  stars: number;
  forks: number;
  url: string;
  owner_avatar_url: string | null;
  score: number;
  reason: FeedReason;
  feedback: FeedFeedbackAction | null;
}

export interface FeedResponse {
  feed_date: string;
  items: FeedItem[];
  /** 有沒有設定興趣：沒有時不自動產生，空的時說去新增興趣 */
  has_interests: boolean;
  /** 這一天已經用目前的興趣與排除字詞產生過、每個興趣都搜過（一筆都沒寫也算）：空的時不再產生 */
  generated: boolean;
  /**
   * 這一天用目前的興趣與排除字詞搜過、每個興趣都被 GitHub 拒收：空的時直接說到設定頁改興趣，不再產生。
   * 這時 generated 是 false
   */
  interests_rejected: boolean;
}

export interface GenerateFeedResult {
  feed_date: string;
  generated: number;
}

/** 近 N 天的 feed 成效。shown 是分母，其餘三個是分子。 */
export interface FeedStats {
  days: number;
  shown: number;
  opened: number;
  starred: number;
  dismissed: number;
}

/** 一次 star 同步的結果。skipped_reason 非 null 時，其餘計數皆為 0。 */
export interface SyncResult {
  added: number;
  restored: number;
  renamed: number;
  archived: number;
  /** "no_token" | "token_unreadable" | "already_running" | "fetch_failed" | "empty_response" | "race_lost" */
  skipped_reason: string | null;
  /** 首次同步時「app 裡有、GitHub 上沒有 star」的 repo，交由使用者決定去留 */
  pending_local_only: string[];
  /** GitHub 上新加星、但名稱被本機另一個專案佔著而這一輪沒有加入的：下次同步會再試 */
  name_held: string[];
  /** 同上，但佔著名稱的舊專案已經從 GitHub 刪掉：要使用者把它永久刪除才加得進來 */
  name_held_by_deleted: string[];
}

/**
 * 追蹤中（沒封存）的專案有幾個還沒被各種檢查涵蓋：在最後一次版本抓取、HN 抓取、訊號偵測之後才加入或從封存放回的，
 * 或那種檢查從沒做完過。不看那一輪裡個別專案的失敗
 */
export interface UncheckedRepos {
  releases: number;
  hn: number;
  signals: number;
  /** 三種至少一種還沒涵蓋的 */
  any: number;
  tracked: number;
}

export interface SyncStatus {
  last_sync_at: string | null;
  running: boolean;
  /** 最新快照的寫入時間：背景抓取（排程、launchd 收集器）不會通知前端，變了就重讀追蹤清單與儀表板 */
  last_snapshot_at: string | null;
  /** 最新情境訊號（HN、新版本）的寫入時間：由另外的排程寫，快照時間不會跟著變 */
  last_context_signal_at: string | null;
  /** 早期訊號最近一次偵測完成的時間（原字串，只比對變了沒）：一輪抓取裡每個 repo 都剛抓過時快照時間不變、只有偵測做完，
   *  靠它重讀訊號摘要（沒有訊號時說檢查過了沒）。還沒偵測過（含重設資料之後）是 null */
  last_signal_detection_at: string | null;
  /** 最晚觸發的警報的觸發時間：警報檢查（排程、收集器）不改快照與情境訊號的時間，「自上次以來」靠它補上新的警報 */
  last_triggered_alert_at: string | null;
  /** 最近一次快照清理真的刪掉舊快照的時間（原字串，只比對變了沒）：刪舊的不改最新快照的寫入時間，
   *  從快照算的畫面（範圍比保留天數長的圖表、回填的「已有歷史資料 (N 天)」）靠它重讀。沒清過是 null */
  last_snapshot_cleanup_at: string | null;
  /** 追蹤中的專案有幾個還沒被各種檢查涵蓋：說「沒有新版本／HN／訊號」之前要先知道每個都檢查過。
   *  標成 optional 原因同 repos_compared（前後端版本錯開時舊 sidecar 不會回），缺席要當成「還不知道」 */
  unchecked_repos?: UncheckedRepos;
  /** 最近一次同步（手動或背景）留下的清單，意思同 SyncResult 的同名欄位。存在後端：背景同步列出的也看得到，
   *  離開設定頁再回來也還在。首次同步要等待決清單處理完才算完成（之前 last_sync_at 是 null） */
  pending_local_only: string[];
  name_held: string[];
  name_held_by_deleted: string[];
}

/** 「自上次以來」摘要看到哪：三張來源表各自的最大 id */
export interface DigestCursor {
  context_signal_id: number;
  early_signal_id: number;
  triggered_alert_id: number;
}

export interface DigestRepoRef {
  id: number;
  full_name: string;
  url: string;
}

interface DigestItemBase {
  /** `來源:id`，例如 `release:1290` */
  key: string;
  tier: "highlight" | "other";
  repo: DigestRepoRef;
  /** 事件本身的時間，帶 +00:00 */
  occurred_at: string;
  /** release／HN 的網址；訊號與警報為 null（點擊改開 repo.url） */
  url: string | null;
}

export interface DigestReleaseItem extends DigestItemBase {
  kind: "release";
  title: string;
  tags: string[];
}

export interface DigestHnItem extends DigestItemBase {
  kind: "hn";
  title: string;
  score: number | null;
}

export interface DigestSignalItem extends DigestItemBase {
  kind: "signal";
  signal: EarlySignal;
}

export interface DigestAlertItem extends DigestItemBase {
  kind: "alert";
  rule_name: string;
  signal_type: string;
  operator: string;
  threshold: number;
  value: number;
}

export type DigestItem = DigestReleaseItem | DigestHnItem | DigestSignalItem | DigestAlertItem;

export interface DigestResponse {
  items: DigestItem[];
  /** tier 是 other 的總數，可能比 items 裡的多：後端一次最多放 50 條 other（highlight 全列） */
  other_total: number;
  cursor: DigestCursor;
  last_seen_at: string | null;
}
