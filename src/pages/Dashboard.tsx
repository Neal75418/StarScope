/**
 * Dashboard 頁面，總覽追蹤中的 repo 與關鍵指標。
 */

import { memo, useCallback, useState } from "react";
import { useI18n } from "../i18n";
import { useDashboard, DashboardStats, RecentActivity } from "../hooks/useDashboard";
import { AnimatedPage, FadeIn } from "../components/motion";
import { PageTitle } from "../components/PageTitle";
import { Skeleton } from "../components/Skeleton";
import { LoadError } from "../components/LoadError";
import type { LoadStatus } from "../lib/react-query";
import { useAppStatus } from "../contexts/AppStatusContext";
import { useNavigation } from "../contexts/NavigationContext";
import { useWatchlistActions, useWatchlistState } from "../contexts/WatchlistContext";
import { formatNumber, formatDelta, formatRelativeTime } from "../utils/format";
import { DigestPanel } from "../components/dashboard/DigestPanel";
import { useDigest } from "../hooks/useDigest";
import { useUncheckedRepos } from "../hooks/useUncheckedRepos";
import { MoversPanel } from "../components/dashboard/MoversPanel";
import { WeeklySummary } from "../components/dashboard/WeeklySummary";
import { SignalSpotlight } from "../components/dashboard/SignalSpotlight";
import { VelocityChartRecharts } from "../components/dashboard/VelocityChartRecharts";
import { LanguageDistribution } from "../components/dashboard/LanguageDistribution";
import { DailyStarsChart } from "../components/dashboard/DailyStarsChart";
import { CategorySummary } from "../components/dashboard/CategorySummary";
import {
  WidgetCustomizer,
  WidgetVisibility,
  loadWidgetVisibility,
} from "../components/dashboard/WidgetCustomizer";
import type { DashboardTimeRange } from "../api/types";
import { focusRescueRef } from "../lib/focusRescue";

// 重讀成功時錯誤畫面整個換成儀表板：焦點若在「重試」上，移到儀表板的標題
const toPageTitle = focusRescueRef({ to: ["page"] });

// 單一統計卡片
function StatCard({
  label,
  value,
  trend,
  variant,
  muted,
  onClick,
}: {
  label: string;
  value: string | number;
  trend?: "up" | "down" | "neutral";
  variant?: "accent" | "warning" | "success" | "danger";
  /** 值以說明文字呈現（非數字），縮小字級避免撐爆卡片 */
  muted?: boolean;
  onClick?: () => void;
}) {
  const className = `stat-card${variant ? ` stat-card--${variant}` : ""}`;
  const body = (
    <>
      <div className="stat-label">{label}</div>
      <div
        className={`stat-value ${trend ? `trend-${trend}` : ""}${muted ? " stat-value--muted" : ""}`}
      >
        {value}
      </div>
    </>
  );
  if (onClick) {
    return (
      <button type="button" className={`${className} stat-card--clickable`} onClick={onClick}>
        {body}
      </button>
    );
  }
  return <div className={className}>{body}</div>;
}

// 整組統計卡片
const StatsGrid = memo(function StatsGrid({
  stats,
  hasAlertRules,
  onSetupRules,
}: {
  stats: DashboardStats;
  hasAlertRules: boolean;
  onSetupRules: () => void;
}) {
  const { t } = useI18n();

  return (
    <div className="stats-grid">
      <StatCard label={t.dashboard.stats.totalRepos} value={stats.totalRepos} variant="accent" />
      <StatCard
        label={t.dashboard.stats.totalStars}
        value={formatNumber(stats.totalStars)}
        variant="warning"
      />
      {/* null = 還沒有 7 天快照可比。顯示 0 會被讀成「這週沒漲」，那是另一件事。
          success 也只在真的有成長時亮，理由與下面的 danger 相同 */}
      <StatCard
        label={t.dashboard.stats.weeklyStars}
        value={stats.weeklyStars === null ? "—" : formatDelta(stats.weeklyStars)}
        trend={
          stats.weeklyStars === null
            ? undefined
            : stats.weeklyStars > 0
              ? "up"
              : stats.weeklyStars < 0
                ? "down"
                : "neutral"
        }
        variant={stats.weeklyStars !== null && stats.weeklyStars > 0 ? "success" : undefined}
      />
      {/* danger 只在真的有警報時亮：紅色永遠掛著，警報觸發時就沒有任何變化感。
          沒有任何規則時，0 是沒有資訊量的假安心（沒設規則永遠是 0）——
          改顯示「未設定規則」並讓卡片可點去設定 */}
      {hasAlertRules ? (
        <StatCard
          label={t.dashboard.stats.activeAlerts}
          value={stats.activeAlerts}
          variant={stats.activeAlerts > 0 ? "danger" : undefined}
        />
      ) : (
        <StatCard
          label={t.dashboard.stats.activeAlerts}
          value={t.dashboard.stats.noRulesYet}
          muted
          onClick={onSetupRules}
        />
      )}
    </div>
  );
});

// 近期活動列表
const RecentActivityList = memo(function RecentActivityList({
  activities,
}: {
  activities: RecentActivity[];
}) {
  const { t } = useI18n();

  const getActivityIcon = (type: RecentActivity["type"]): string => {
    switch (type) {
      case "repo_added":
        return "+";
      case "alert_triggered":
        return "!";
      default:
        return "*";
    }
  };

  if (activities.length === 0) {
    return (
      <div className="dashboard-section">
        <h3>{t.dashboard.recentActivity}</h3>
        <div className="activity-empty">{t.dashboard.activity.empty}</div>
      </div>
    );
  }

  return (
    <div className="dashboard-section">
      <h3>{t.dashboard.recentActivity}</h3>
      <div className="activity-list">
        {activities.map((activity) => (
          <div key={activity.id} className={`activity-item activity-${activity.type}`}>
            <div className="activity-icon">{getActivityIcon(activity.type)}</div>
            <div className="activity-content">
              <div className="activity-title">{activity.title}</div>
              {activity.description && (
                <div className="activity-description">{activity.description}</div>
              )}
            </div>
            <div className="activity-time">
              {/* 一律用相對時間（14h、12d、3mo），不落回絕對日期：同一份清單混著「14h」與「2026/8/15」，
                  要換算才比得出先後 */}
              {formatRelativeTime(activity.timestamp, {
                justNowText: t.dashboard.activity.justNow,
              })}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
});

// Dashboard 主元件
export function Dashboard() {
  const { t } = useI18n();
  const {
    stats,
    recentActivity,
    velocityDistribution,
    languageDistribution,
    earlySignals,
    signalSummary,
    movers,
    hasAlertRules,
    acknowledgeSignal,
    lastFetchAt,
    isFetchInProgress,
    lastReadFetchInProgress,
    fetchStatusLoad,
    load,
    reposLoad,
    refresh,
  } = useDashboard();
  // 說「沒有新版本／HN／訊號」之前要知道現在追蹤的每個都檢查過（摘要與週摘要都用）
  const uncheckedRepos = useUncheckedRepos();
  // 整頁的閘門看 load，不看 isLoading 與 error：還沒有資料時一重試 React Query 就把 error 清掉，
  // sidecar 斷線時查詢暫停、isLoading 也是 false，只看這兩個的話會往下掉成空頁面或引導卡。
  // 還沒全部讀到過：失敗過就整頁說讀不到（重試中、暫停時也一樣），沒失敗過就是還在讀（骨架）。
  // 讀到過、之後重讀失敗的話，上一次讀到的照常顯示，上方另外說沒有更新成功
  const showErrorPage = !load.ready && load.failed;
  const showSkeleton = !load.ready && !load.failed;

  // 「全部重新整理」走 WatchlistContext 的 action：失敗的說明與 isRefreshingAll 都在那裡管，跟追蹤清單頁、系統匣共用
  const { refreshAll } = useWatchlistActions();
  const { isRefreshingAll } = useWatchlistState();
  // 兩個旗標都要看：本機的涵蓋按下去到 POST 結束（成功、失敗或逾時）；伺服器的是上一次讀 diagnostics 時
  // 後端在不在跑全量抓取，排程觸發的也算。
  // 只看本機的話，按下去撞到進行中的抓取時（後端立刻回 409）按鈕馬上恢復，看起來像已經更新完了
  const isRefreshing = isRefreshingAll || isFetchInProgress;
  // 面板只在下面三個提早 return 都沒發生時才渲染；沒顯示就不能標成看過
  const digest = useDigest({
    isFetchInProgress: lastReadFetchInProgress,
    canMarkSeen: load.ready && stats.totalRepos > 0,
  });
  const { appendNew } = digest;

  // ↻ 要做的是「讓新鮮度標籤能動」的那件事——真的去 GitHub 抓。
  // 只 invalidate 快取的話是重讀同一份本機資料，畫面不會有任何變化。
  const handleRefresh = useCallback(async () => {
    await refreshAll();
    refresh();
    // 摘要不走 invalidate：重抓只會回新項目，會把正在看的這批蓋掉
    await appendNew();
  }, [refreshAll, refresh, appendNew]);

  // 「每日新增星數」圖選的天數
  const [portfolioDays, setPortfolioDays] = useState<DashboardTimeRange>(30);

  // 小工具顯示/隱藏
  const [widgetVisibility, setWidgetVisibility] = useState<WidgetVisibility>(loadWidgetVisibility);

  const { level } = useAppStatus();
  const { navigateTo } = useNavigation();
  // inline 箭頭函式每次 render 都是新的，會讓 memo(StatsGrid) 失效
  const handleSetupRules = useCallback(() => navigateTo("settings"), [navigateTo]);

  // 讀到過、之後重讀失敗時要說沒有更新成功。主畫面五份資料都看（傳 load）；引導卡只看追蹤清單那一份（傳 reposLoad）：
  // 清單重讀失敗卻不說的話，看起來像真的沒追蹤任何專案；清單剛讀成功、失敗的是別份時也說的話，反而是錯的
  const refreshErrorFor = (status: LoadStatus) =>
    status.failed && (
      <LoadError
        testId="dashboard-refresh-error"
        message={t.dashboard.refreshFailed}
        isRetrying={status.inProgress}
        onRetry={status.retry}
      />
    );

  if (showSkeleton) {
    return (
      <AnimatedPage className="page dashboard-page">
        <header className="page-header">
          <PageTitle>{t.dashboard.title}</PageTitle>
          <p className="subtitle">{t.dashboard.subtitle}</p>
        </header>

        {/* 整組統計卡片的骨架 */}
        <div className="stats-grid">
          {Array.from({ length: 4 }).map((_, i) => (
            <div key={i} className="stat-card">
              <Skeleton width={100} height={16} style={{ marginBottom: 8 }} />
              <Skeleton width={60} height={32} />
            </div>
          ))}
        </div>

        <div className="dashboard-grid">
          {/* Velocity 圖表的骨架 */}
          <div className="dashboard-section">
            <Skeleton width={150} height={24} style={{ marginBottom: 16 }} />
            <Skeleton width="100%" height={180} variant="rounded" />
          </div>

          {/* 活動列表的骨架 */}
          <div className="dashboard-section">
            <Skeleton width={150} height={24} style={{ marginBottom: 16 }} />
            <div className="activity-list">
              {Array.from({ length: 5 }).map((_, i) => (
                <div
                  key={i}
                  className="activity-item"
                  style={{ display: "flex", gap: 12, alignItems: "center" }}
                >
                  <Skeleton variant="circular" width={24} height={24} />
                  <div style={{ flex: 1 }}>
                    <Skeleton width="60%" height={16} style={{ marginBottom: 4 }} />
                    <Skeleton width="40%" height={12} />
                  </div>
                  <Skeleton width={40} height={12} />
                </div>
              ))}
            </div>
          </div>
        </div>
      </AnimatedPage>
    );
  }

  if (showErrorPage) {
    // 後端的原字（例如「HTTP 500; Network error」）不上畫面。離線（外網斷了）不是讀不到的原因：資料引擎在本機，
    // 斷網時照樣給得出資料，「離線、顯示快取資料」在這裡也沒有快取資料可顯示
    const message = level === "sidecar-down" ? t.status.sidecarDown : t.dashboard.loadFailed;
    return (
      <AnimatedPage className="page">
        <div className="error-container" ref={toPageTitle}>
          <h2>{t.common.error}</h2>
          <p>{message}</p>
          {/* 重讀中（斷線時是暫停）不再接受點擊：aria-disabled 而不是 disabled，焦點留在按鈕上 */}
          <button
            type="button"
            onClick={load.inProgress ? undefined : refresh}
            aria-disabled={load.inProgress}
            className="btn btn-primary"
          >
            {load.inProgress ? t.common.retrying : t.common.retry}
          </button>
        </div>
      </AnimatedPage>
    );
  }

  // 追蹤清單是空的：下面的區塊講的都是追蹤中的 repo，這時沒什麼可看，只放一張說明，帶使用者到探索頁
  if (stats.totalRepos === 0) {
    return (
      <AnimatedPage className="page dashboard-page">
        <header className="page-header">
          <PageTitle>{t.dashboard.title}</PageTitle>
          <p className="subtitle">{t.dashboard.subtitle}</p>
        </header>
        {refreshErrorFor(reposLoad)}
        <div className="dashboard-onboard" data-testid="dashboard-onboard">
          <h2>{t.dashboard.onboard.title}</h2>
          <p>{t.dashboard.onboard.description}</p>
          <button
            className="btn btn-primary"
            data-testid="dashboard-onboard-cta"
            onClick={() => navigateTo("discovery")}
          >
            {t.common.goDiscover}
          </button>
        </div>
      </AnimatedPage>
    );
  }

  // 用後端上次整輪抓取成功的時間（lastFetchAt，定義見 useDashboard），不用前端上次收到回應的時間：
  // 後者重讀一次本機資料庫就變成「剛剛」，跟資料新舊無關。
  // 格式用 formatRelativeTime，不用 SignalSpotlight 的 formatCompactRelativeTime：後者不到一小時都回「剛剛」，
  // 而排程預設每小時抓一次，會看不出是剛抓完還是 59 分鐘前抓的。
  // 還沒讀到 diagnostics 時 lastFetchAt 也是 null：讀取中說正在確認，讀不到說無法確認；讀到了、但這次啟動後
  // 還沒有一輪成功的，才說「尚未抓取」。讀到過之後重讀失敗時，照樣顯示上次讀到的時間
  const freshnessLabel = !fetchStatusLoad.ready
    ? fetchStatusLoad.failed
      ? t.dashboard.attention.freshnessUnknown
      : t.dashboard.attention.freshnessChecking
    : lastFetchAt
      ? formatRelativeTime(lastFetchAt, { justNowText: t.dashboard.activity.justNow })
      : t.dashboard.attention.neverFetched;

  return (
    <AnimatedPage className="page dashboard-page">
      <header className="page-header dashboard-page-header">
        <div>
          <PageTitle>{t.dashboard.title}</PageTitle>
          <p className="subtitle">{t.dashboard.subtitle}</p>
        </div>
        <WidgetCustomizer visibility={widgetVisibility} onChange={setWidgetVisibility} />
      </header>

      {refreshErrorFor(load)}

      {/* 段一：自上次以來。更新時間與手動重整都在這裡，沒有別的入口，
          所以不放進 FadeIn 的延遲佇列——這是使用者最先要看到的東西 */}
      <DigestPanel
        digest={digest.digest}
        load={digest.load}
        appendFailed={digest.appendFailed}
        totalRepos={stats.totalRepos}
        hasAlertRules={hasAlertRules}
        uncheckedRepos={uncheckedRepos ? uncheckedRepos.any : null}
        updatedLabel={freshnessLabel}
        isRefreshing={isRefreshing}
        onRefresh={handleRefresh}
      />

      {/* 預設關閉：四個數字裡只有星星總數儀表板上別處沒有（其餘在哪裡見 WidgetCustomizer 的 DEFAULT_VISIBILITY） */}
      {widgetVisibility.statsGrid && (
        <FadeIn delay={0.1}>
          <StatsGrid stats={stats} hasAlertRules={hasAlertRules} onSetupRules={handleSetupRules} />
        </FadeIn>
      )}

      {/* 段二：持久在上、即時在下。SignalSpotlight 會記得幾天前的暴衝，
          排行只知道此刻——「不要錯過」需要前者 */}
      <FadeIn delay={0.12}>
        {widgetVisibility.signalSpotlight && (
          <SignalSpotlight
            signals={earlySignals}
            summary={signalSummary}
            onAcknowledge={acknowledgeSignal}
          />
        )}
      </FadeIn>
      <FadeIn delay={0.15}>
        <MoversPanel result={movers} />
      </FadeIn>

      {/* 段三：近 7 天摘要。天數固定，不跟著「每日新增星數」選的變 */}
      {widgetVisibility.weeklySummary && (
        <FadeIn delay={0.18}>
          <WeeklySummary unchecked={uncheckedRepos} />
        </FadeIn>
      )}

      {/* 每日新增星數（有自己的時間範圍選擇器） */}
      {widgetVisibility.portfolioHistory && (
        <FadeIn delay={0.2}>
          <DailyStarsChart days={portfolioDays} onChangeDays={setPortfolioDays} />
        </FadeIn>
      )}

      {(widgetVisibility.velocityChart || widgetVisibility.languageDistribution) && (
        <FadeIn delay={0.22}>
          <div className="dashboard-grid">
            {widgetVisibility.velocityChart && stats.totalRepos > 0 && (
              <VelocityChartRecharts data={velocityDistribution} />
            )}
            {widgetVisibility.languageDistribution && (
              <LanguageDistribution data={languageDistribution} />
            )}
          </div>
        </FadeIn>
      )}

      {(widgetVisibility.categorySummary || widgetVisibility.recentActivity) && (
        <FadeIn delay={0.25}>
          <div className="dashboard-grid">
            {widgetVisibility.categorySummary && <CategorySummary />}
            {widgetVisibility.recentActivity && <RecentActivityList activities={recentActivity} />}
          </div>
        </FadeIn>
      )}
    </AnimatedPage>
  );
}
