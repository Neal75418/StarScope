/**
 * 趨勢頁面，依不同指標排序顯示追蹤清單中的 repo，支援語言與星數篩選。
 */

import { Fragment, useState, useMemo, useCallback } from "react";
import { useVisibleInterval } from "../hooks/useSmartInterval";
import { Skeleton } from "../components/Skeleton";
import { AnimatedPage } from "../components/motion";
import { PageTitle } from "../components/PageTitle";
import { formatNumber } from "../utils/format";
import { interpolate, useI18n } from "../i18n";
import { useTrends, SortOption } from "../hooks/useTrends";
import { useWatchlistState } from "../contexts/WatchlistContext";
import { useNavigation } from "../contexts/NavigationContext";
import { useViewMode } from "../hooks/useViewMode";
import type { ViewMode } from "../hooks/useViewMode";
import { STORAGE_KEYS } from "../constants/storage";
import { useAppStatus } from "../contexts/AppStatusContext";
import { TrendRow } from "./trends/TrendRow";
import { TrendExpandedRow } from "./trends/TrendExpandedRow";
import { TrendGrid } from "./trends/TrendGrid";
import { TrendsExportDropdown } from "./trends/TrendsExportDropdown";
import { useToast } from "../components/Toast";
import { LoadError } from "../components/LoadError";
import { useTrendEarlySignals } from "../hooks/useTrendEarlySignals";
import { focusRescueRef } from "../lib/focusRescue";

// 關掉「僅顯示突破」時這份排行已經沒有突破，按鈕跟著拿掉：焦點移到頁首標題
const breakoutFilterRescueRef = focusRescueRef({ to: ["page"] });

const SORT_KEYS: SortOption[] = [
  "velocity",
  "stars_delta_7d",
  "stars_delta_30d",
  "acceleration",
  "forks_delta_7d",
  "issues_delta_7d",
];

const MIN_STARS_OPTIONS = [0, 100, 500, 1000, 5000, 10000];

const REFRESH_INTERVALS: (number | false)[] = [
  false,
  5 * 60 * 1000,
  15 * 60 * 1000,
  30 * 60 * 1000,
];

function getStoredRefreshInterval(): number | false {
  try {
    const stored = localStorage.getItem(STORAGE_KEYS.TRENDS_AUTO_REFRESH);
    if (stored) {
      const num = Number(stored);
      if (REFRESH_INTERVALS.some((r) => r === num)) return num;
    }
  } catch {
    /* ignore */
  }
  return false;
}

function formatTimeAgo(
  timestamp: number,
  t: { justNow: string; minutesAgo: string; hoursAgo: string }
): string {
  if (timestamp === 0) return "";
  const diff = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (diff < 60) return t.justNow;
  const min = Math.floor(diff / 60);
  if (min < 60) return t.minutesAgo.replace("{min}", String(min));
  const hr = Math.floor(min / 60);
  return t.hoursAgo.replace("{hr}", String(hr));
}

/** 自管 tick 的子元件，避免 30s 間隔重渲整頁。 */
function LastUpdatedIndicator({
  dataUpdatedAt,
  t,
}: {
  dataUpdatedAt: number;
  t: { lastUpdated: string; justNow: string; minutesAgo: string; hoursAgo: string };
}) {
  const [, setTick] = useState(0);
  const bumpTick = useCallback(() => setTick((n) => n + 1), []);
  useVisibleInterval(bumpTick, dataUpdatedAt === 0 ? false : 30_000);

  if (dataUpdatedAt === 0) return null;

  return (
    <span
      className="trends-refresh-indicator"
      data-testid="trends-last-updated"
      role="status"
      aria-live="polite"
    >
      {t.lastUpdated.replace("{time}", formatTimeAgo(dataUpdatedAt, t))}
    </span>
  );
}

/** 還沒讀到這個排序與篩選的結果時，表格區的骨架（工具列照常顯示） */
function TrendsTableSkeleton({ t }: { t: ReturnType<typeof useI18n>["t"] }) {
  return (
    <div className="trends-table" data-testid="trends-table-skeleton">
      <table>
        <thead>
          <tr>
            <th className="rank-col">{t.trends.columns.rank}</th>
            <th className="repo-col">{t.trends.columns.repo}</th>
            <th className="stars-col">{t.trends.columns.stars}</th>
            <th className="delta-col">{t.trends.columns.delta7d}</th>
            <th className="delta-col">{t.trends.columns.delta30d}</th>
            <th className="velocity-col">{t.trends.columns.velocity}</th>
            <th className="trend-col">{t.repo.trend}</th>
            <th className="delta-col">{t.trends.columns.forksDelta7d}</th>
            <th className="delta-col">{t.trends.columns.issuesDelta7d}</th>
          </tr>
        </thead>
        <tbody>
          {Array.from({ length: 10 }).map((_, i) => (
            <tr key={i}>
              <td className="rank-col">
                <Skeleton width={24} height={24} variant="circular" />
              </td>
              <td className="repo-col">
                <Skeleton width="70%" height={16} />
              </td>
              <td className="stars-col">
                <Skeleton width={40} height={16} />
              </td>
              <td className="delta-col">
                <Skeleton width={40} height={16} />
              </td>
              <td className="delta-col">
                <Skeleton width={40} height={16} />
              </td>
              <td className="velocity-col">
                <Skeleton width={30} height={16} />
              </td>
              <td className="trend-col">
                <Skeleton width={20} height={16} />
              </td>
              <td className="delta-col">
                <Skeleton width={40} height={16} />
              </td>
              <td className="delta-col">
                <Skeleton width={40} height={16} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * 格狀檢視的骨架：用讀到之後同一組卡片 class，排法與卡片寬度跟著一樣。
 * 各塊的高度照名稱短（語言標籤跟名稱同一行）、說明兩行的卡片，讀到時高度差不多、版面不大跳
 */
function TrendsGridSkeleton() {
  return (
    <div className="trend-grid" data-testid="trends-grid-skeleton">
      {Array.from({ length: 6 }).map((_, i) => (
        <div key={i} className="trend-card trend-card-skeleton">
          <div className="trend-card-header">
            <Skeleton width="45%" height={18} />
            <Skeleton width={72} height={24} variant="rounded" />
          </div>
          <div>
            <Skeleton width="90%" height={14} />
            <Skeleton width="70%" height={14} style={{ marginTop: 8 }} />
          </div>
          <div className="trend-card-metrics">
            {Array.from({ length: 4 }).map((_, j) => (
              <div key={j} className="trend-card-metric">
                <Skeleton width={48} height={14} />
                <Skeleton width={40} height={20} style={{ marginTop: 6 }} />
              </div>
            ))}
          </div>
          <div className="trend-card-footer">
            <Skeleton width={80} height={32} variant="rounded" />
          </div>
        </div>
      ))}
    </div>
  );
}

/** 還沒讀到時的骨架：跟著工具列上選的檢視，表格或卡片 */
function TrendsSkeleton({
  viewMode,
  t,
}: {
  viewMode: ViewMode;
  t: ReturnType<typeof useI18n>["t"];
}) {
  return viewMode === "grid" ? <TrendsGridSkeleton /> : <TrendsTableSkeleton t={t} />;
}

export function Trends() {
  const { t } = useI18n();
  const toast = useToast();

  // Auto-refresh 間隔
  const [refreshInterval, setRefreshInterval] = useState<number | false>(getStoredRefreshInterval);

  const {
    trends,
    emptySorts,
    load,
    sortBy,
    setSortBy,
    languageFilter,
    setLanguageFilter,
    minStarsFilter,
    setMinStarsFilter,
    availableLanguages,
    dataUpdatedAt,
  } = useTrends({ refetchInterval: refreshInterval });

  const handleRefreshIntervalChange = useCallback((value: string) => {
    const num = value === "false" ? false : Number(value);
    setRefreshInterval(num);
    try {
      if (num === false) {
        localStorage.removeItem(STORAGE_KEYS.TRENDS_AUTO_REFRESH);
      } else {
        localStorage.setItem(STORAGE_KEYS.TRENDS_AUTO_REFRESH, String(num));
      }
    } catch {
      /* ignore */
    }
  }, []);

  // 檢視模式：列表或格狀
  const { viewMode, setViewMode } = useViewMode(STORAGE_KEYS.TRENDS_VIEW_MODE);

  // Watchlist 狀態 — 從 Context 讀取，避免重複 API 請求
  const watchlistState = useWatchlistState();
  const { navigateTo } = useNavigation();

  // 展開的那一列：同一時間只展開一列（只有列表檢視）
  const [expandedRepoId, setExpandedRepoId] = useState<number | null>(null);

  const { level } = useAppStatus();

  // Breakout / Early Signal 偵測
  const repoIds = useMemo(() => trends.map((r) => r.id), [trends]);
  const { signalsByRepoId, reposWithBreakouts, load: signalsLoad } = useTrendEarlySignals(repoIds);
  const [showBreakoutsOnly, setShowBreakoutsOnly] = useState(false);

  const displayedTrends = useMemo(
    () => (showBreakoutsOnly ? trends.filter((r) => reposWithBreakouts.has(r.id)) : trends),
    [trends, showBreakoutsOnly, reposWithBreakouts]
  );

  const handleToggleExpand = useCallback((repoId: number) => {
    setExpandedRepoId((prev) => (prev === repoId ? null : repoId));
  }, []);

  const handleCloseExpand = useCallback(() => {
    setExpandedRepoId(null);
  }, []);

  const sortLabels: Record<SortOption, string> = {
    velocity: t.trends.sortOptions.velocity,
    stars_delta_7d: t.trends.sortOptions.stars_delta_7d,
    stars_delta_30d: t.trends.sortOptions.stars_delta_30d,
    acceleration: t.trends.sortOptions.acceleration,
    forks_delta_7d: t.trends.sortOptions.forks_delta_7d,
    issues_delta_7d: t.trends.sortOptions.issues_delta_7d,
  };

  return (
    <AnimatedPage className="page">
      <header className="page-header">
        <PageTitle>{t.trends.title}</PageTitle>
        <p className="subtitle">{t.trends.subtitle}</p>
      </header>

      <div className="toolbar">
        <div
          className="sort-tabs"
          data-testid="sort-tabs"
          role="group"
          aria-label={t.trends.filters.sortLabel}
        >
          {SORT_KEYS.map((key) => {
            // 沒有任何 repo 算得出這個指標時停用：選它只會得到空榜單。多半是歷史資料還不夠
            //（加速度要 14 天前的快照、30 天增量要 30 天前的），其他情況見 TrendsResponse 的 empty_sorts。
            // 由後端判斷：前端只拿得到目前排序下的前 N 筆，看不到全貌
            const empty = emptySorts.includes(key);
            return (
              <button
                key={key}
                data-testid={`sort-${key}`}
                className={`sort-tab ${sortBy === key ? "active" : ""}`}
                onClick={() => setSortBy(key)}
                aria-pressed={sortBy === key}
                disabled={empty}
                title={empty ? t.trends.filters.notEnoughData : undefined}
              >
                {sortLabels[key]}
              </button>
            );
          })}
        </div>

        <div className="trends-filters">
          <select
            className="trends-filter-select"
            value={languageFilter}
            onChange={(e) => setLanguageFilter(e.target.value)}
            aria-label={t.trends.filters.languageLabel}
          >
            <option value="">{t.trends.filters.allLanguages}</option>
            {availableLanguages.map((lang) => (
              <option key={lang} value={lang}>
                {lang}
              </option>
            ))}
          </select>

          <select
            className="trends-filter-select"
            value={minStarsFilter ?? ""}
            onChange={(e) => setMinStarsFilter(e.target.value ? Number(e.target.value) : null)}
            aria-label={t.trends.filters.starsLabel}
          >
            <option value="">{t.trends.filters.minStars}</option>
            {MIN_STARS_OPTIONS.map((n) => (
              <option key={n} value={n}>
                &ge; {formatNumber(n)}
              </option>
            ))}
          </select>

          {/* 開著篩選時一直留著：換了清單之後那批訊號讀不到的話，突破清單是空的，鈕跟著消失就關不掉、表格停在空的 */}
          {(reposWithBreakouts.size > 0 || showBreakoutsOnly) && (
            <button
              ref={breakoutFilterRescueRef}
              className={`btn btn-sm${showBreakoutsOnly ? " btn-primary" : ""}`}
              onClick={() => setShowBreakoutsOnly((prev) => !prev)}
              data-testid="trends-breakouts-filter"
              aria-pressed={showBreakoutsOnly}
            >
              {/* 數量只在讀到了才說：還在讀或讀不到時是「還不知道」，寫成 (0) 看起來像沒有突破 */}
              {t.trends.breakouts.filter}
              {signalsLoad.ready && ` (${reposWithBreakouts.size})`}
            </button>
          )}

          <div className="view-mode-toggle" data-testid="view-mode-toggle">
            <button
              className={`view-mode-btn${viewMode === "list" ? " active" : ""}`}
              onClick={() => setViewMode("list")}
              aria-label={t.trends.viewMode.list}
              title={t.trends.viewMode.list}
              aria-pressed={viewMode === "list"}
            >
              ☰
            </button>
            <button
              className={`view-mode-btn${viewMode === "grid" ? " active" : ""}`}
              onClick={() => setViewMode("grid")}
              aria-label={t.trends.viewMode.grid}
              title={t.trends.viewMode.grid}
              aria-pressed={viewMode === "grid"}
            >
              ▦
            </button>
          </div>

          <TrendsExportDropdown
            sortBy={sortBy}
            language={languageFilter}
            minStars={minStarsFilter}
            disabled={displayedTrends.length === 0}
            onSaved={toast.success}
            onFailed={toast.error}
          />

          <div className="trends-refresh-controls" data-testid="trends-refresh-controls">
            {/* 可見標籤：收合的下拉只顯示當前值（例如「關閉」），沒有標籤時它讀起來
                像一顆意義不明的按鈕；aria-label 只有螢幕閱讀器受益 */}
            <label className="trends-refresh-label" htmlFor="trends-refresh-select">
              {t.trends.autoRefresh.interval}
            </label>
            <select
              id="trends-refresh-select"
              className="trends-filter-select"
              value={refreshInterval === false ? "false" : String(refreshInterval)}
              onChange={(e) => handleRefreshIntervalChange(e.target.value)}
              data-testid="trends-refresh-select"
            >
              {REFRESH_INTERVALS.map((opt) => (
                <option key={String(opt)} value={String(opt)}>
                  {opt === false
                    ? t.trends.autoRefresh.off
                    : t.trends.autoRefresh.everyMinutes.replace("{n}", String(opt / 60000))}
                </option>
              ))}
            </select>
            {refreshInterval !== false && (
              <LastUpdatedIndicator dataUpdatedAt={dataUpdatedAt} t={t.trends.autoRefresh} />
            )}
          </div>
        </div>
      </div>

      {!load.ready ? (
        load.failed ? (
          <LoadError
            message={interpolate(t.failure.withCause, {
              outcome: t.trends.loadFailed,
              // 後端的原字不上畫面；離線不是讀不到的原因（資料引擎在本機，斷網時照樣給得出資料）
              cause: level === "sidecar-down" ? t.status.sidecarDown : t.failure.retry,
            })}
            onRetry={load.retry}
            isRetrying={load.inProgress}
          />
        ) : (
          <TrendsSkeleton viewMode={viewMode} t={t} />
        )
      ) : (
        <>
          {/* 有資料之後重讀失敗（自動更新、重新連線、追蹤清單一變）：保留表格，另外說沒有更新成功 */}
          {load.failed && (
            <LoadError
              message={t.trends.refreshFailed}
              onRetry={load.retry}
              isRetrying={load.inProgress}
            />
          )}
          {/* 突破訊號讀不到時徽章與「僅顯示突破」直接不出現，跟「沒有突破」分不出來：另外說 */}
          {signalsLoad.failed && (
            <LoadError
              testId="trends-breakouts-load-error"
              message={
                signalsLoad.ready ? t.trends.breakouts.refreshFailed : t.trends.breakouts.loadFailed
              }
              onRetry={signalsLoad.retry}
              isRetrying={signalsLoad.inProgress}
            />
          )}
          {/* 開著「僅顯示突破」、這批的訊號還在讀：還不知道哪些在突破，畫骨架，不說「沒有結果」 */}
          {showBreakoutsOnly && trends.length > 0 && !signalsLoad.ready && !signalsLoad.failed ? (
            <TrendsSkeleton viewMode={viewMode} t={t} />
          ) : displayedTrends.length === 0 ? (
            <div className="empty-state" data-testid="empty-state">
              {/* 追蹤清單讀到了、最近一次也沒失敗、而且真的是空的才說沒追蹤（同 Watchlist）：
                  還在讀、讀不到或重讀失敗時手上那份可能是舊的空清單 */}
              {watchlistState.reposLoad.ready &&
              !watchlistState.reposLoad.failed &&
              watchlistState.repos.length === 0 ? (
                // 沒追蹤任何東西：這頁排的是追蹤清單，帶使用者到探索頁找 repo（儀表板、追蹤清單的空狀態也一樣）
                <>
                  <p>{t.trends.emptyNoRepos}</p>
                  <button
                    className="btn btn-primary empty-state-cta"
                    data-testid="trends-go-discover"
                    onClick={() => navigateTo("discovery")}
                  >
                    {t.common.goDiscover}
                  </button>
                </>
              ) : showBreakoutsOnly && trends.length > 0 ? (
                // 是「僅顯示突破」篩掉的：出口是關掉這個篩選。只說「這份排行上」沒有：排行只取前 50 筆、
                // 又可能被語言或最低星數篩過，篩掉的那些可能有突破，有篩選時也提放寬。
                // 訊號讀不到時還不知道有沒有突破，只說怎麼看到整份排行（讀不到另外在上面說）
                <p data-testid="trends-breakouts-empty">
                  {!signalsLoad.ready
                    ? t.trends.breakouts.emptyUnknown
                    : // 最低星數選「≥ 0」等於沒篩：後端只要求有一筆 stars >= 0 的快照，排行上的 repo 都有
                      // （排序用的訊號從快照算，清舊快照時每個 repo 至少留最新一筆），放寬也不會多出東西
                      languageFilter !== "" || (minStarsFilter ?? 0) > 0
                      ? t.trends.breakouts.emptyWithFilters
                      : t.trends.breakouts.empty}
                </p>
              ) : emptySorts.includes(sortBy) ? (
                // 沒有任何 repo 算得出這個指標：放寬語言或最低星數也沒有用，要說這個排序現在不能用。
                // 空的排序鍵會停用，還是走得到這裡：例如預設的 velocity 本身就是空的，或第一次讀到之前
                //（還不知道哪些是空的，每顆都可按）就按了
                <p>{t.trends.filters.notEnoughData}</p>
              ) : (
                // 有 repo 算得出這個指標，是語言或最低星數篩到一筆都沒有。符合篩選的可能是剛加入、
                // 還沒有訊號的，所以文案兩種都說
                <p>{t.trends.emptyFiltered}</p>
              )}
            </div>
          ) : viewMode === "grid" ? (
            <TrendGrid trends={displayedTrends} t={t} signalsByRepoId={signalsByRepoId} />
          ) : (
            <div className="trends-table" data-testid="trends-table">
              <table>
                <thead>
                  <tr>
                    <th className="rank-col">{t.trends.columns.rank}</th>
                    <th className="repo-col">{t.trends.columns.repo}</th>
                    <th className="stars-col">{t.trends.columns.stars}</th>
                    <th className="delta-col">{t.trends.columns.delta7d}</th>
                    <th className="delta-col">{t.trends.columns.delta30d}</th>
                    <th className="velocity-col">{t.trends.columns.velocity}</th>
                    <th className="trend-col">{t.repo.trend}</th>
                    <th className="delta-col">{t.trends.columns.forksDelta7d}</th>
                    <th className="delta-col">{t.trends.columns.issuesDelta7d}</th>
                  </tr>
                </thead>
                <tbody>
                  {displayedTrends.map((repo) => (
                    <Fragment key={repo.id}>
                      <TrendRow
                        repo={repo}
                        isExpanded={expandedRepoId === repo.id}
                        onToggleExpand={handleToggleExpand}
                        signals={signalsByRepoId[repo.id]}
                      />
                      {expandedRepoId === repo.id && (
                        <TrendExpandedRow repo={repo} onClose={handleCloseExpand} />
                      )}
                    </Fragment>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </AnimatedPage>
  );
}
