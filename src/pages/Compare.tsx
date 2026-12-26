/**
 * 對比頁面：把 2 到 5 個追蹤中的 repo 的星數、fork 數或 issue 數趨勢畫在同一張圖上比較。
 */

import { useState, useMemo, useCallback, useRef, useEffect } from "react";
import {
  LineChart,
  Line,
  AreaChart,
  Area,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
  Brush,
  ResponsiveContainer,
} from "recharts";
import { useI18n, interpolate } from "../i18n";
import { useComparison } from "../hooks/useComparison";
import { useReposQuery } from "../hooks/useReposQuery";
import { useTrendEarlySignals } from "../hooks/useTrendEarlySignals";
import type { ComparisonTimeRange, ChartDataPoint } from "../api/types";
import { AnimatedPage, FadeIn } from "../components/motion";
import { PageTitle } from "../components/PageTitle";
import { Skeleton } from "../components/Skeleton";
import { LoadError } from "../components/LoadError";
import { loadStatus } from "../lib/react-query";
import { TIME_RANGES } from "../constants/chart";
import { STORAGE_KEYS } from "../constants/storage";
import { RepoSelector, MAX_COMPARE_REPOS } from "./compare/RepoSelector";
import { MetricsTable } from "./compare/MetricsTable";
import { CompareTooltip } from "./compare/CompareTooltip";
import { ChartDownloadButton } from "./compare/ChartDownloadButton";
import { DiffSummaryPanel } from "./compare/DiffSummaryPanel";
import { useNavigation } from "../contexts/NavigationContext";
import { useAppStatus } from "../contexts/AppStatusContext";

export type CompareMetric = "stars" | "forks" | "issues";
export type CompareChartType = "line" | "area";

// 選不到兩個時傳給 useTrendEarlySignals 的空清單（空的時不發請求）；放在模組層，每次 render 都是同一個參照
const NO_REPO_IDS: number[] = [];

/** 某一天在選的那項指標上的值；null 是沒有值或算不出百分比（見 ChartDataPoint） */
function metricValue(dp: ChartDataPoint, metric: CompareMetric): number | null {
  return metric === "issues" ? dp.open_issues : dp[metric];
}

function loadSavedRepoIds(): number[] {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEYS.COMPARE_REPOS) ?? "[]") as unknown[];
    // 是合法 JSON 也可能不是數字清單。不是陣列的沒有 filter，這裡丟例外、當成沒存過（放過字串的話整頁會壞掉）；
    // 陣列裡不是數字的拿掉，不然會跟著送去讀圖表
    return saved.filter((id): id is number => typeof id === "number").slice(0, MAX_COMPARE_REPOS);
  } catch {
    return [];
  }
}

// 主元件
export function Compare() {
  const { t } = useI18n();
  const [selectedIds, setSelectedIds] = useState<number[]>(loadSavedRepoIds);
  const [timeRange, setTimeRange] = useState<ComparisonTimeRange>("30d");
  // 預設開啟：畫絕對值時縱軸從 0 開始，漲 1% 的線最多只高 3px 左右（繪圖區不到 300px），看起來是平的，看不出趨勢。
  // 星數的絕對值看下面的指標表；fork 數與 issue 數的要關掉這個選項才看得到
  const [normalize, setNormalize] = useState(true);
  const [metric, setMetric] = useState<CompareMetric>("stars");
  const [chartType, setChartType] = useState<CompareChartType>("line");
  const chartRef = useRef<HTMLDivElement>(null);

  const reposQuery = useReposQuery();

  // reconcile：當 watchlist repos 變動時，裁切掉已不存在的 orphan IDs
  const availableRepoIds = useMemo(
    () => new Set((reposQuery.data ?? []).map((r) => r.id)),
    [reposQuery.data]
  );
  useEffect(() => {
    // query 尚未回傳（data === undefined）時跳過，避免誤清
    // data === []（watchlist 真的空了）時則正確 prune 全部
    if (reposQuery.data === undefined) return;
    setSelectedIds((prev) => {
      const pruned = prev.filter((id) => availableRepoIds.has(id));
      if (pruned.length === prev.length) return prev;
      try {
        localStorage.setItem(STORAGE_KEYS.COMPARE_REPOS, JSON.stringify(pruned));
      } catch {
        // QuotaExceededError — 靜默忽略
      }
      return pruned;
    });
  }, [availableRepoIds, reposQuery.data]);

  const { data, load: chartLoad } = useComparison(selectedIds, timeRange, normalize);
  const { level } = useAppStatus();

  // ?? 0：這只是一行提示，不值得為它讓整頁掛掉——開發時前端可能比 sidecar 新，
  // 那時回應裡沒有這個欄位
  const skippedArchivedCount = data?.skipped_archived?.length ?? 0;

  const canCompare = selectedIds.length >= 2;
  // 訊號只畫在指標表裡，選不到兩個時沒有指標表：不讀，讀不到時也不必說
  const { signalsByRepoId, load: signalsLoad } = useTrendEarlySignals(
    canCompare ? selectedIds : NO_REPO_IDS
  );
  const { navigateTo, navigationState, consumeNavigationState } = useNavigation();

  // mount 時消費 NavigationContext 的 preselectedIds
  const consumedRef = useRef(false);
  useEffect(() => {
    if (consumedRef.current) return;
    if (!navigationState?.preselectedIds) return;
    consumedRef.current = true;

    const ids = navigationState.preselectedIds as number[];
    if (ids.length > 0) {
      setSelectedIds((prev) => {
        const merged = Array.from(new Set([...prev, ...ids])).slice(0, MAX_COMPARE_REPOS);
        try {
          localStorage.setItem(STORAGE_KEYS.COMPARE_REPOS, JSON.stringify(merged));
        } catch {
          // QuotaExceededError — 靜默忽略
        }
        return merged;
      });
    }
    consumeNavigationState();
  }, [navigationState, consumeNavigationState]);

  // RepoSelector 是 memo：inline arrow 每次 render 都是新引用，
  // 會讓 memo 永遠 miss，切換 metric/時間範圍時整份 repo chip 清單跟著重繪。
  const handleGoDiscover = useCallback(() => navigateTo("discovery"), [navigateTo]);

  const toggleRepo = useCallback((id: number) => {
    setSelectedIds((prev) => {
      const next = prev.includes(id)
        ? prev.filter((x) => x !== id)
        : prev.length >= MAX_COMPARE_REPOS
          ? prev
          : [...prev, id];
      try {
        localStorage.setItem(STORAGE_KEYS.COMPARE_REPOS, JSON.stringify(next));
      } catch {
        // QuotaExceededError — 靜默忽略
      }
      return next;
    });
  }, []);

  // 建構統一圖表資料：[{date, metric_repoId, ...}]
  type ChartRow = { date: string; [key: string]: string | number | null };
  const chartData = useMemo<ChartRow[]>(() => {
    if (!data?.repos.length) return [];
    const dateMap = new Map<string, Record<string, number | null>>();
    for (const repo of data.repos) {
      for (const dp of repo.data_points) {
        const key = dp.date;
        const existing = dateMap.get(key) ?? {};
        // null 照原樣傳給 Recharts，不會畫成 0：兩種圖都設了 connectNulls，中間的 null 會連過去，開頭與結尾的
        // 那幾天沒有線（回填的日子沒有 forks 與 issues，多半在開頭），整條都是 null 就整條不畫
        existing[`${metric}_${repo.repo_id}`] = metricValue(dp, metric);
        dateMap.set(key, existing);
      }
    }
    return Array.from(dateMap.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, values]) => ({ date, ...values }));
  }, [data, metric]);

  // 按下「30 天」時後端回的是「今天往前 30 天內的資料」——那些按鈕沒有壞，
  // 只是新裝的資料庫還沒累積那麼久，四個按鈕會給出同一張圖。停用它們是錯的
  // （「全部」永遠有意義），正確的做法是把實際涵蓋的天數講出來
  const coverage = useMemo(() => {
    const dates = chartData.map((row) => row.date as string).sort();
    if (dates.length < 2) return null;
    const span =
      Math.round(
        (Date.parse(`${dates[dates.length - 1]}T00:00:00Z`) - Date.parse(`${dates[0]}T00:00:00Z`)) /
          86_400_000
      ) + 1;
    // 「全部」的意思就是「你有的通通給我」，涵蓋範圍不可能少於要求，所以不提示。
    // 這行拿掉的話 requested 會是 undefined、`span < undefined` 恆為 false，
    // 行為其實一樣——留著是把意圖寫明，順便讓下面的 map 查表在型別上是完整的
    if (timeRange === "all") return null;
    // 範圍之前還有資料時不能說「選更長的範圍也是同一張圖」。範圍內不滿、之前卻還有，多半是停過一陣子沒抓，
    // 或有回填的歷史（只有有人加星的日子才有資料）
    if (data?.has_earlier_data) return null;
    const requested = { "7d": 7, "30d": 30, "90d": 90 }[timeRange];
    return span < requested ? span : null;
  }, [chartData, data, timeRange]);

  // 圖例永遠列著每個 repo，所以圖上找不到的看起來像圖表壞了：只有一天有值的（多半是今天剛加入）連不成線，
  // 改畫一個點；一天都沒有的畫不出來，說出是哪一個、為什麼
  const { oneDayIds, noDataNames, noPercentNames } = useMemo(() => {
    const oneDayIds = new Set<number>();
    const noDataNames: string[] = [];
    const noPercentNames: string[] = [];
    for (const repo of data?.repos ?? []) {
      const days = repo.data_points.filter((dp) => metricValue(dp, metric) !== null).length;
      if (days === 1) oneDayIds.add(repo.repo_id);
      if (days > 0) continue;
      // 正規化算的是 (現值-基期)/基期，基期為 0 時後端也回 null，跟沒有值分不出來：兩種原因都說
      const mayBeZeroBase = normalize && repo.data_points.length > 0;
      (mayBeZeroBase ? noPercentNames : noDataNames).push(repo.repo_name);
    }
    return { oneDayIds, noDataNames, noPercentNames };
  }, [data, metric, normalize]);

  const repos = reposQuery.data ?? [];
  const reposLoad = loadStatus(reposQuery);
  const showBrush = chartData.length > 14;
  // 畫在畫面上的這張圖（下載 PNG 用）：資料（範圍、正規化、選的 repo）、指標、圖表類型換了就是另一個物件；沒有圖時是 null
  const drawnChart = useMemo(
    () => (chartData.length > 0 ? { chartData, chartType } : null),
    [chartData, chartType]
  );

  return (
    <AnimatedPage className="page compare-page">
      <header className="page-header">
        <PageTitle>{t.compare.title}</PageTitle>
        <p className="subtitle">{t.compare.subtitle}</p>
      </header>

      {reposLoad.failed && (
        <LoadError
          testId="compare-repos-load-error"
          // 讀到過的話選擇器照之前讀到的清單畫著：說沒有更新成功，沒讀到過才說讀不到
          message={reposLoad.ready ? t.watchlist.refreshFailed : t.watchlist.loadError}
          isRetrying={reposLoad.inProgress}
          onRetry={reposLoad.retry}
        />
      )}

      {/* 讀到追蹤清單才畫選擇器：清單少於 2 個時它會說「目前 N 個」並請使用者去探索，
          還沒讀到或讀不到時那個 0 是假的 */}
      {reposLoad.ready ? (
        <FadeIn delay={0.1}>
          <RepoSelector
            repos={repos}
            selectedIds={selectedIds}
            onToggle={toggleRepo}
            onGoDiscover={handleGoDiscover}
            t={t}
          />
        </FadeIn>
      ) : (
        !reposLoad.failed && <Skeleton width="100%" height={120} />
      )}

      {canCompare && (
        <FadeIn delay={0.15}>
          <div className="compare-controls">
            <div className="compare-time-ranges" role="group" aria-label={t.compare.timeRange}>
              {TIME_RANGES.map((tr) => (
                <button
                  key={tr}
                  className={`compare-range-btn ${timeRange === tr ? "active" : ""}`}
                  onClick={() => setTimeRange(tr)}
                  aria-pressed={timeRange === tr}
                >
                  {t.compare.timeRangeLabels[tr]}
                </button>
              ))}
            </div>

            <div
              className="compare-metric-toggle"
              data-testid="compare-metric-toggle"
              role="group"
              aria-label={t.compare.metric.title}
            >
              <button
                className={`btn btn-sm ${metric === "stars" ? "active" : ""}`}
                onClick={() => setMetric("stars")}
                aria-pressed={metric === "stars"}
              >
                {t.compare.metric.stars}
              </button>
              <button
                className={`btn btn-sm ${metric === "forks" ? "active" : ""}`}
                onClick={() => setMetric("forks")}
                aria-pressed={metric === "forks"}
              >
                {t.compare.metric.forks}
              </button>
              <button
                className={`btn btn-sm ${metric === "issues" ? "active" : ""}`}
                onClick={() => setMetric("issues")}
                aria-pressed={metric === "issues"}
              >
                {t.compare.metric.issues}
              </button>
            </div>

            <div
              className="compare-chart-type-toggle"
              data-testid="compare-chart-type-toggle"
              role="group"
              aria-label={t.compare.chartType.title}
            >
              <button
                className={`btn btn-sm ${chartType === "line" ? "active" : ""}`}
                onClick={() => setChartType("line")}
                aria-pressed={chartType === "line"}
              >
                {t.compare.chartType.line}
              </button>
              <button
                className={`btn btn-sm ${chartType === "area" ? "active" : ""}`}
                onClick={() => setChartType("area")}
                aria-pressed={chartType === "area"}
              >
                {t.compare.chartType.area}
              </button>
            </div>

            <label className="compare-normalize">
              <input
                type="checkbox"
                checked={normalize}
                onChange={(e) => setNormalize(e.target.checked)}
              />
              {t.compare.normalize}
            </label>

            <ChartDownloadButton chartRef={chartRef} chart={drawnChart} />
          </div>
        </FadeIn>
      )}

      {canCompare && !chartLoad.ready && !chartLoad.failed && (
        <div className="dashboard-section">
          <Skeleton width="100%" height={300} />
        </div>
      )}

      {/* 第一次就讀不到：說讀不到並給重試，重試中說明與按鈕留著；後端的原字不上畫面 */}
      {canCompare && !chartLoad.ready && chartLoad.failed && (
        <LoadError
          testId="compare-chart-load-error"
          message={interpolate(t.failure.withCause, {
            outcome: t.compare.chartLoadFailed,
            // 同趨勢頁：連不上資料引擎時重試在等它恢復（顯示重試中），叫人再試一次跟畫面對不上
            cause: level === "sidecar-down" ? t.status.sidecarDown : t.failure.retry,
          })}
          onRetry={chartLoad.retry}
          isRetrying={chartLoad.inProgress}
        />
      )}

      {/* 有圖之後重讀失敗（換範圍後回來、背景偵測、回填）：保留原圖與下面的指標，另外說它們是之前讀到的 */}
      {canCompare && chartLoad.ready && chartLoad.failed && (
        <LoadError
          testId="compare-chart-refresh-failed"
          message={t.compare.chartRefreshFailed}
          onRetry={chartLoad.retry}
          isRetrying={chartLoad.inProgress}
        />
      )}

      {canCompare && data && (
        <FadeIn delay={0.2}>
          <div className="dashboard-section compare-chart-section" ref={chartRef}>
            {coverage !== null && (
              <p className="compare-coverage-note">
                {interpolate(t.compare.coverageNote, { days: String(coverage) })}
              </p>
            )}
            {/* 一個都沒有資料時不逐一點名：下面那句「無資料」已經說了 */}
            {chartData.length > 0 && noDataNames.length > 0 && (
              <p className="compare-coverage-note">
                {interpolate(t.compare.noLineNote, { repos: noDataNames.join("、") })}
              </p>
            )}
            {noPercentNames.length > 0 && (
              <p className="compare-coverage-note">
                {interpolate(t.compare.zeroBaseNote, { repos: noPercentNames.join("、") })}
              </p>
            )}
            {chartData.length === 0 ? (
              <p className="compare-empty">{t.compare.noData}</p>
            ) : (
              <ResponsiveContainer width="100%" height={350}>
                {chartType === "line" ? (
                  <LineChart data={chartData}>
                    <CartesianGrid strokeDasharray="3 3" opacity={0.3} />
                    <XAxis dataKey="date" tick={{ fontSize: 11, fill: "var(--fg-muted)" }} />
                    <YAxis
                      tick={{ fontSize: 11, fill: "var(--fg-muted)" }}
                      tickFormatter={(v: number) => (normalize ? `${v}%` : String(v))}
                    />
                    <Tooltip content={<CompareTooltip normalize={normalize} />} />
                    <Legend />
                    {data.repos.map((repo) => (
                      <Line
                        key={repo.repo_id}
                        type="monotone"
                        dataKey={`${metric}_${repo.repo_id}`}
                        name={repo.repo_name}
                        stroke={repo.color}
                        strokeWidth={2}
                        dot={oneDayIds.has(repo.repo_id) && { fill: repo.color }}
                        connectNulls
                      />
                    ))}
                    {showBrush && (
                      <Brush
                        dataKey="date"
                        height={30}
                        stroke="var(--accent-fg)"
                        fill="var(--bg-subtle)"
                      />
                    )}
                  </LineChart>
                ) : (
                  <AreaChart data={chartData}>
                    <CartesianGrid strokeDasharray="3 3" opacity={0.3} />
                    <XAxis dataKey="date" tick={{ fontSize: 11, fill: "var(--fg-muted)" }} />
                    <YAxis
                      tick={{ fontSize: 11, fill: "var(--fg-muted)" }}
                      tickFormatter={(v: number) => (normalize ? `${v}%` : String(v))}
                    />
                    <Tooltip content={<CompareTooltip normalize={normalize} />} />
                    <Legend />
                    {data.repos.map((repo) => (
                      <Area
                        key={repo.repo_id}
                        type="monotone"
                        dataKey={`${metric}_${repo.repo_id}`}
                        name={repo.repo_name}
                        stroke={repo.color}
                        fill={repo.color}
                        fillOpacity={0.15}
                        strokeWidth={2}
                        dot={oneDayIds.has(repo.repo_id) && { fill: repo.color }}
                        connectNulls
                      />
                    ))}
                    {showBrush && (
                      <Brush
                        dataKey="date"
                        height={30}
                        stroke="var(--accent-fg)"
                        fill="var(--bg-subtle)"
                      />
                    )}
                  </AreaChart>
                )}
              </ResponsiveContainer>
            )}
          </div>
        </FadeIn>
      )}

      {/* 後端刻意回報被略過的封存成員，而不是整批 404。前端若丟掉這個欄位，
          使用者只會看到圖表少一條線而沒有任何說明 */}
      {skippedArchivedCount > 0 && (
        <p className="compare-skipped-note" data-testid="compare-skipped-archived">
          {interpolate(t.compare.skippedArchived, { count: skippedArchivedCount })}
        </p>
      )}

      {canCompare && data && data.repos.length > 0 && (
        <FadeIn delay={0.25}>
          <DiffSummaryPanel repos={data.repos} />
          {/* 訊號讀不到時徽章直接不出現，跟「沒有訊號」分不出來：另外說 */}
          {signalsLoad.failed && (
            <LoadError
              testId="compare-signals-load-error"
              message={
                signalsLoad.ready ? t.compare.signalsRefreshFailed : t.compare.signalsLoadFailed
              }
              onRetry={signalsLoad.retry}
              isRetrying={signalsLoad.inProgress}
            />
          )}
          <MetricsTable repos={data.repos} t={t} signalsByRepoId={signalsByRepoId} />
        </FadeIn>
      )}
    </AnimatedPage>
  );
}
