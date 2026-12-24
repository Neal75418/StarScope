/**
 * Dashboard 狀態管理與統計資料運算。
 * 使用 React Query 管理資料快取與請求去重。
 */

import { useCallback, useMemo } from "react";
import { useI18n } from "../i18n";
import { useWatchlistActions } from "../contexts/WatchlistContext";
import { describeWriteFailure, failureTone, isRequestTimeout } from "../utils/writeFailure";
import { getSignalDisplayName } from "../utils/signalTypeHelpers";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  getRepos,
  listTriggeredAlerts,
  listEarlySignals,
  listAlertRules,
  acknowledgeSignal,
  getDiagnostics,
  RepoWithSignals,
  TriggeredAlert,
  AlertRule,
} from "../api/client";
import { ApiError } from "../api/types";
import type { EarlySignal, DiagnosticsResponse } from "../api/types";
import { ALERT_FETCH_LIMIT } from "../constants/api";
import {
  combineLoadStatus,
  keepRefetchingAfterTimeout,
  loadStatus,
  queryKeys,
} from "../lib/react-query";
import { logger } from "../utils/logger";
import { computeMovers, type MoversResult } from "../utils/movers";
import type { LanguageSlice } from "../components/dashboard/LanguageDistribution";
import { useSignalSummary } from "./useSignalSummary";

const EMPTY_REPOS: RepoWithSignals[] = [];
const EMPTY_ALERTS: TriggeredAlert[] = [];
const EMPTY_SIGNALS: EarlySignal[] = [];
const EMPTY_ALERT_RULES: AlertRule[] = [];

export interface DashboardStats {
  totalRepos: number;
  totalStars: number;
  /**
   * null 代表沒有任何 repo 算得出 7 日差值（快照歷史不足），與「淨變化為 0」是兩件事。
   * 後端已經刻意用 null 表達「資料不足」（見 analyzer.calculate_delta），這裡不能抹平。
   */
  weeklyStars: number | null;
  activeAlerts: number;
}

/** velocity 分佈的桶。unknown = 快照歷史不足以計算，不屬於任何數值區間。 */
export type VelocityBucketKey = "negative" | "low" | "medium" | "high" | "veryHigh" | "unknown";

export interface VelocityBucket {
  key: VelocityBucketKey;
  count: number;
}

export interface RecentActivity {
  id: string;
  type: "repo_added" | "alert_triggered";
  title: string;
  description: string;
  timestamp: string;
}

export function useDashboard() {
  const { t } = useI18n();
  const qc = useQueryClient();

  const reposQuery = useQuery<RepoWithSignals[], Error>({
    queryKey: queryKeys.repos.lists(),
    queryFn: async () => {
      const response = await getRepos();
      return response.repos;
    },
  });

  const alertsQuery = useQuery({
    queryKey: queryKeys.alerts.triggered(),
    queryFn: () => listTriggeredAlerts(false, ALERT_FETCH_LIMIT),
  });

  // 早期訊號只給 Signal Spotlight（取前 5 筆）；Recent Activity 不列訊號（理由見 recentActivity 裡的說明）
  const signalsQuery = useQuery<EarlySignal[], Error>({
    queryKey: queryKeys.signals.dashboard(),
    queryFn: async () => {
      const response = await listEarlySignals({ limit: 5 });
      return response.signals;
    },
  });

  const summaryQuery = useSignalSummary();

  // 供段一（DigestPanel）判斷 hasAlertRules（跟設定頁的規則清單同一份）。這裡沒有獨立的「已檢查」旗標可用，
  // 所以規則是否讀到必須併進 load（頁面的閘門看它），
  // 不然頁面會在規則資料還沒到的那一瞬間，把「還沒查」誤顯示成「沒有規則」。
  const alertRulesQuery = useQuery<AlertRule[], Error>({
    queryKey: queryKeys.alerts.rules(),
    queryFn: () => listAlertRules(),
  });

  const repos = reposQuery.data ?? EMPTY_REPOS;
  const alerts = alertsQuery.data ?? EMPTY_ALERTS;
  const earlySignals = signalsQuery.data ?? EMPTY_SIGNALS;
  const signalSummary = summaryQuery.data ?? null;
  const alertRules = alertRulesQuery.data ?? EMPTY_ALERT_RULES;
  // 頁面靠的五份資料合起來看：都讀到過才算 ready；之後重讀失敗時 React Query 留著上一次讀到的，ready 照樣是 true
  const reposLoad = loadStatus(reposQuery);
  const load = combineLoadStatus([
    reposLoad,
    loadStatus(alertsQuery),
    loadStatus(signalsQuery),
    loadStatus(summaryQuery),
    loadStatus(alertRulesQuery),
  ]);

  const { showToast } = useWatchlistActions();
  const handleAcknowledgeSignal = useCallback(
    async (signalId: number, detectedAt: string) => {
      const rereadSignals = () => {
        void qc.invalidateQueries({ queryKey: queryKeys.signals.all });
        // 追蹤清單卡片自己快取的訊號（批次失敗、卡片改走自己抓時用的就是它）裡還有剛確認的這筆：不標過期的話，
        // 5 分鐘內回到追蹤清單還把它算成活躍。儀表板上沒有卡片，失效只標過期、不重抓；確認前送出、之後才回來的
        // 卡片請求會清掉這個標記，所以先中止再失效。中止當下把狀態換回它保留的那份（請求開始時的，或途中批次寫進來的），
        // 順序對調的話失效標記會被它蓋掉
        void qc.cancelQueries({ queryKey: queryKeys.repoCard.allSignals() });
        void qc.invalidateQueries({ queryKey: queryKeys.repoCard.allSignals() });
      };
      try {
        await acknowledgeSignal(signalId, detectedAt);
        rereadSignals();
      } catch (err) {
        logger.warn("[useDashboard] 訊號確認失敗:", err);
        // 失敗也重讀：404＝這個訊號已經不在（repo 已永久刪除、或資料已重設；重新偵測只把舊的標成過期、不刪）；
        // 逾時時伺服器可能晚一點才做完
        rereadSignals();
        if (isRequestTimeout(err)) keepRefetchingAfterTimeout(rereadSignals);
        if (err instanceof ApiError && err.status === 404) {
          showToast("info", t.dashboard.signals.alreadyGone);
          return;
        }
        // 沒有這個 toast，「按了沒反應、再按還是沒反應」跟按鈕壞掉無法區分；後端的原字不上畫面
        showToast(
          failureTone(err),
          describeWriteFailure(err, t, t.dashboard.signals.acknowledgeFailed)
        );
      }
    },
    [qc, showToast, t]
  );

  const stats: DashboardStats = useMemo(() => {
    const totalRepos = repos.length;
    const totalStars = repos.reduce((sum: number, r: RepoWithSignals) => sum + (r.stars ?? 0), 0);
    // 只加總算得出來的。全都算不出來時回 null 而不是 0——把「還沒有 7 天歷史」
    // 顯示成「這週一顆星都沒漲」是在說謊，而且新裝的 app 一定會落在這個狀態。
    const knownDeltas = repos
      .map((r: RepoWithSignals) => r.stars_delta_7d)
      .filter((d): d is number => d != null);
    const weeklyStars = knownDeltas.length > 0 ? knownDeltas.reduce((sum, d) => sum + d, 0) : null;
    const activeAlerts = alerts.filter((a: TriggeredAlert) => !a.acknowledged).length;

    return { totalRepos, totalStars, weeklyStars, activeAlerts };
  }, [repos, alerts]);

  // 近期活動（最新 10 筆）：加入追蹤的 repo 與觸發的警報
  const recentActivity: RecentActivity[] = useMemo(() => {
    const sources: Array<{ ts: string; build: () => RecentActivity }> = [];

    for (const repo of repos) {
      sources.push({
        ts: repo.added_at,
        build: () => ({
          id: `repo-${repo.id}`,
          type: "repo_added",
          title: repo.full_name,
          description: repo.description ?? "",
          timestamp: repo.added_at,
        }),
      });
    }

    for (const alert of alerts) {
      sources.push({
        ts: alert.triggered_at,
        build: () => ({
          id: `alert-${alert.id}`,
          type: "alert_triggered",
          title: alert.rule_name,
          description: `${alert.repo_name}: ${getSignalDisplayName(alert.signal_type, t.dashboard.signals.types)} ${alert.operator} ${alert.threshold}`,
          timestamp: alert.triggered_at,
        }),
      });
    }

    // early signals 刻意不放進來：它們已有專區（Signal Spotlight），
    // 放進來會讓同一頁出現兩份一模一樣的清單

    const withTime = sources.map((s) => ({ ...s, time: new Date(s.ts).getTime() }));
    withTime.sort((a, b) => b.time - a.time);
    return withTime.slice(0, 10).map((s) => s.build());
  }, [repos, alerts, t]);

  // 計算 velocity 分佈供圖表使用
  const velocityDistribution: VelocityBucket[] = useMemo(() => {
    const ranges = [
      { key: "negative" as const, min: -Infinity, max: 0, inclusive: false },
      { key: "low" as const, min: 0, max: 10, inclusive: false },
      { key: "medium" as const, min: 10, max: 50, inclusive: false },
      { key: "high" as const, min: 50, max: 100, inclusive: false },
      { key: "veryHigh" as const, min: 100, max: Infinity, inclusive: true },
    ];

    // velocity 為 null 的不落進 0-10 桶：那會讓「還沒算出來」看起來像「幾乎沒成長」，
    // 而剛裝好的 app 每一個 repo 都是 null，整張圖會全部擠在最低那一格。
    const known = repos.filter((r: RepoWithSignals) => r.velocity != null);
    const buckets: VelocityBucket[] = ranges.map((range) => ({
      key: range.key,
      count: known.filter((r: RepoWithSignals) => {
        const v = r.velocity as number;
        return v >= range.min && (range.inclusive ? v <= range.max : v < range.max);
      }).length,
    }));

    const unknown = repos.length - known.length;
    return unknown > 0 ? [...buckets, { key: "unknown", count: unknown }] : buckets;
  }, [repos]);

  // 語言分佈，最多 10 片：超過 10 種（Other 也算一種）時留前 9 種具名語言，其餘併進 Other。沒有語言（null）的一律算 Other
  const languageDistribution: LanguageSlice[] = useMemo(() => {
    const langMap: Record<string, number> = {};
    for (const repo of repos) {
      const lang = repo.language ?? t.dashboard.languageDistribution.other;
      langMap[lang] = (langMap[lang] ?? 0) + 1;
    }
    const sorted = Object.entries(langMap).sort((a, b) => b[1] - a[1]);

    if (sorted.length <= 10) {
      return sorted.map(([language, count]) => ({ language, count }));
    }

    const otherLabel = t.dashboard.languageDistribution.other;
    const top9Named = sorted.filter(([lang]) => lang !== otherLabel).slice(0, 9);
    const explicitOther = langMap[otherLabel] ?? 0;
    const overflowCount = sorted
      .filter(([lang]) => lang !== otherLabel)
      .slice(9)
      .reduce((sum, [, c]) => sum + c, 0);
    const combinedOther = explicitOther + overflowCount;

    return [
      ...top9Named.map(([language, count]) => ({ language, count })),
      ...(combinedOther > 0 ? [{ language: otherLabel, count: combinedOther }] : []),
    ];
  }, [repos, t]);

  // 段二：「在動」排行，運算全交給 computeMovers（挑窗口、算相對成長、算門檻）
  const movers: MoversResult = useMemo(() => computeMovers(repos), [repos]);

  // 一條警報規則都沒有時，「alert」這個來源永遠不會觸發，DigestPanel 必須把這件事
  // 講出來，而不是讓沒有規則看起來跟「規則都沒觸發」一樣。
  const hasAlertRules = alertRules.length > 0;

  // 新鮮度標籤要的是後端上次抓完的時間（見下面回傳的 lastFetchAt），不是 React Query 的
  // dataUpdatedAt——後者只是前端最後一次收到 HTTP 回應的時刻，重讀一次本機 DB 它就
  // 變「剛剛」，跟資料有多新無關。實測：後端上次真的抓取是 6 分鐘前，
  // 畫面仍顯示「剛剛」。key 與 DiagnosticsSection 共用，兩處不會各抓一次。
  const diagnosticsQuery = useQuery<DiagnosticsResponse>({
    queryKey: queryKeys.connection.diagnostics(),
    queryFn: ({ signal }) => getDiagnostics(signal),
    staleTime: 30_000,
    // 抓取進行中才輪詢：這是唯一能知道「什麼時候真的抓完」的訊號。手動觸發撞到
    // 排程中的抓取時後端會立刻回 409，本機的 promise 當場結束，但抓取還在跑——
    // 實測 POST 14ms 就回應，真正的抓取 12 秒後才完成，中間畫面會謊稱已完成。
    // 看的是上一次讀到的：抓取中讀不到時照樣每 3 秒問一次，恢復之後才知道抓完了沒。
    refetchInterval: (query) => (query.state.data?.fetch_in_progress ? 3_000 : false),
  });
  const fetchStatusLoad = loadStatus(diagnosticsQuery);
  const lastReadFetchInProgress = diagnosticsQuery.data?.fetch_in_progress ?? false;

  const spotlightSignals = useMemo(() => earlySignals.slice(0, 5), [earlySignals]);

  const refresh = useCallback(() => {
    void qc.invalidateQueries({ queryKey: queryKeys.repos.all });
    void qc.invalidateQueries({ queryKey: queryKeys.alerts.all });
    void qc.invalidateQueries({ queryKey: queryKeys.signals.all });
    void qc.invalidateQueries({ queryKey: queryKeys.dashboard.all });
    // 少了這行，抓取完成後標籤還會停在舊的 last_fetch_success
    void qc.invalidateQueries({ queryKey: queryKeys.connection.diagnostics() });
  }, [qc]);

  return {
    stats,
    recentActivity,
    velocityDistribution,
    languageDistribution,
    earlySignals: spotlightSignals,
    signalSummary,
    movers,
    hasAlertRules,
    acknowledgeSignal: handleAcknowledgeSignal,
    /**
     * sidecar 這次啟動以來，最後一次全量抓取跑完、而且沒有任何 repo 失敗的時間（剛抓過而跳過的不算失敗；
     * 收集器是另一個行程，它抓的不算在內）。還沒有這樣的一輪，或還沒讀到 diagnostics 時是 null
     */
    lastFetchAt: diagnosticsQuery.data?.last_fetch_success ?? null,
    /**
     * 上一次讀 diagnostics 時後端在跑全量抓取（含排程觸發的，不只使用者按的那次），給畫面用。讀到沒在抓就不輪詢，
     * 之後才開始的要到下一次讀才知道。讀不到、或連不上資料引擎而暫停讀取時不算：照上一次讀到的說還在抓的話，
     * 重新整理鈕會一直不能按
     */
    isFetchInProgress:
      lastReadFetchInProgress &&
      !fetchStatusLoad.failed &&
      diagnosticsQuery.fetchStatus !== "paused",
    /** 上一次讀到時有沒有在抓取，給摘要判斷抓完了沒（見 useDigest）：讀不到時不變，不會把讀不到當成抓完 */
    lastReadFetchInProgress,
    /**
     * diagnostics 的讀取狀態，給新鮮度標籤用：讀到過就顯示讀到的時間（之後重讀失敗也是）；沒讀到過時分讀取中
     * 與讀不到——lastFetchAt 在還沒讀到時也是 null，跟「還沒抓完過一輪」是兩回事
     */
    fetchStatusLoad,
    /** 五份資料的讀取狀態：還沒全部讀到過就失敗時整頁說讀不到，讀到過之後重讀失敗時畫面照常、另外說沒有更新成功 */
    load,
    /** 追蹤清單那份的讀取狀態：引導卡只靠它（清單是空的時候其他四份不顯示） */
    reposLoad,
    refresh,
  };
}
