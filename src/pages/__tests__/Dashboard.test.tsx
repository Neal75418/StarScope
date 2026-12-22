import type { ReactNode } from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { UncheckedRepos } from "../../api/types";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import { Dashboard } from "../Dashboard";
import type { DashboardStats, RecentActivity } from "../../hooks/useDashboard";
import type { EarlySignal, SignalSummary } from "../../api/client";
import type { MoversResult } from "../../utils/movers";
import {
  saveWidgetVisibility,
  type WidgetVisibility,
} from "../../components/dashboard/WidgetCustomizer";
import { createTestQueryClient } from "../../lib/react-query";
import type { LoadStatus } from "../../lib/react-query";

const mockRefresh = vi.fn();
const mockNavigateTo = vi.fn();
const mockRefreshAll = vi.fn(() => Promise.resolve());
let mockIsRefreshingAll = false;

const { mockAppendNew, mockUseDigestOptions } = vi.hoisted(() => ({
  mockAppendNew: vi.fn(async () => {}),
  mockUseDigestOptions: vi.fn(),
}));

// 摘要的 API 行為由 useDigest 自己的測試負責；這裡只驗證 Dashboard 有把它接上面板與重整
// 摘要自己的讀取狀態：跟頁面的 load 分開，才看得出面板接的是哪一份
const { mockDigestLoad } = vi.hoisted(() => ({
  mockDigestLoad: { ready: true, failed: false, inProgress: false, retry: () => {} } as {
    ready: boolean;
    failed: boolean;
    inProgress: boolean;
    retry: () => void;
  },
}));

const ALL_CHECKED: UncheckedRepos = { releases: 0, hn: 0, signals: 0, any: 0, tracked: 10 };
const { mockUnchecked, mockWeeklySummaryProps } = vi.hoisted(() => ({
  mockUnchecked: { value: null as UncheckedRepos | null },
  mockWeeklySummaryProps: vi.fn(),
}));
vi.mock("../../hooks/useUncheckedRepos", () => ({
  useUncheckedRepos: () => mockUnchecked.value,
}));

vi.mock("../../hooks/useDigest", () => ({
  useDigest: (options: unknown) => {
    mockUseDigestOptions(options);
    return {
      digest: {
        items: [],
        other_total: 0,
        cursor: { context_signal_id: 0, early_signal_id: 0, triggered_alert_id: 0 },
        last_seen_at: null,
      },
      load: mockDigestLoad,
      appendNew: mockAppendNew,
      appendFailed: false,
    };
  },
}));

vi.mock("../../contexts/NavigationContext", () => ({
  useNavigation: () => ({
    navigateTo: mockNavigateTo,
    navigationState: null,
    consumeNavigationState: () => null,
  }),
}));

// 與 NavigationContext 同樣的處理：正式 app 有 WatchlistProvider 包著頁面
// （App.tsx:100），這裡只需要 Dashboard 真正用到的兩個出口
vi.mock("../../contexts/WatchlistContext", () => ({
  useWatchlistActions: () => ({ refreshAll: mockRefreshAll }),
  useWatchlistState: () => ({ isRefreshingAll: mockIsRefreshingAll }),
}));
const mockAcknowledgeSignal = vi.fn();

function makeSignal(overrides: Partial<EarlySignal> = {}): EarlySignal {
  return {
    id: 1,
    repo_id: 1,
    repo_name: "facebook/react",
    signal_type: "rising_star",
    severity: "high",
    description: "Stars rising fast",
    velocity_value: 100,
    star_count: 200000,
    percentile_rank: 99,
    baseline_value: null,
    context_title: null,
    detected_at: new Date().toISOString(),
    expires_at: null,
    acknowledged: false,
    acknowledged_at: null,
    ...overrides,
  };
}

function makeSummary(overrides: Partial<SignalSummary> = {}): SignalSummary {
  return {
    total_active: 3,
    by_type: { rising_star: 2, sudden_spike: 1 },
    by_severity: { high: 1, medium: 1, low: 1 },
    repos_with_signals: 2,
    snapshot_days_covered: 40,
    detection_ran: true,
    repos_checked: 6,
    ...overrides,
  };
}

function makeActivity(overrides: Partial<RecentActivity> = {}): RecentActivity {
  return {
    id: "a-1",
    type: "repo_added",
    title: "Added react",
    description: "New repo tracked",
    timestamp: new Date().toISOString(),
    ...overrides,
  };
}

let mockDashboard: {
  stats: DashboardStats;
  recentActivity: RecentActivity[];
  velocityDistribution: { key: string; count: number }[];
  languageDistribution: { language: string; count: number }[];
  earlySignals: EarlySignal[];
  signalSummary: SignalSummary | null;
  movers: MoversResult;
  hasAlertRules: boolean;
  acknowledgeSignal: (id: number) => void;
  lastFetchAt: string | null;
  isFetchInProgress: boolean;
  lastReadFetchInProgress: boolean;
  fetchStatusLoad: LoadStatus;
  load: LoadStatus;
  reposLoad: LoadStatus;
  refresh: () => void;
};

const mockRetryFailed = vi.fn();
/** 五個查詢都讀到過、沒有失敗 */
const loaded: LoadStatus = {
  ready: true,
  failed: false,
  inProgress: false,
  retry: mockRetryFailed,
};
/** 還沒全部讀到過就失敗了（第一次讀取讀不到） */
const neverLoaded: LoadStatus = {
  ready: false,
  failed: true,
  inProgress: false,
  retry: mockRetryFailed,
};
/** 還沒讀到、也還沒失敗（第一次讀取中，或 sidecar 斷線時暫停） */
const loading: LoadStatus = {
  ready: false,
  failed: false,
  inProgress: true,
  retry: mockRetryFailed,
};
/** 讀到過，之後重讀失敗 */
const reloadFailed: LoadStatus = {
  ready: true,
  failed: true,
  inProgress: false,
  retry: mockRetryFailed,
};

vi.mock("../../hooks/useDashboard", () => ({
  useDashboard: () => mockDashboard,
}));

let mockLevel: "online" | "offline" | "sidecar-down" = "online";
vi.mock("../../contexts/AppStatusContext", () => ({
  useAppStatus: () => ({
    isOnline: true,
    level: mockLevel,
    showBanner: false,
    bannerMessage: null,
    isSidecarUp: true,
  }),
}));

// noinspection JSUnusedGlobalSymbols
vi.mock("../../components/motion", () => ({
  AnimatedPage: ({ children, className }: { children: ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
  FadeIn: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

vi.mock("../../components/Skeleton", () => ({
  Skeleton: () => <span data-testid="skeleton" />,
}));

// 段三維持 stub：WeeklySummary 內部的 useWeeklySummary 會打真的 react-query，
// 組裝測試不需要真的版本清單內容，只需要一個穩定的位置標記代表「段三在哪裡」。
// weekly-releases 這個 testid 借用真實 ReleasesList 的名字，是段三在排序測試裡
// 的定位點；清單本身的渲染邏輯已經由 WeeklyReleases.test.tsx 等既有測試涵蓋。
vi.mock("../../components/dashboard/WeeklySummary", () => ({
  WeeklySummary: (props: { unchecked: UncheckedRepos | null }) => {
    mockWeeklySummaryProps(props);
    return (
      <div data-testid="weekly-summary">
        <div data-testid="weekly-releases" />
      </div>
    );
  },
}));

vi.mock("../../components/dashboard/VelocityChartRecharts", () => ({
  VelocityChartRecharts: ({ data }: { data: { key: string; count: number }[] }) => (
    <div data-testid="velocity-chart">
      {data.map((d) => (
        <span key={d.key} data-testid={`velocity-${d.key}`}>
          {d.key}:{d.count}
        </span>
      ))}
    </div>
  ),
}));

vi.mock("../../components/dashboard/DailyStarsChart", () => ({
  DailyStarsChart: () => <div data-testid="daily-stars-chart" />,
}));

vi.mock("../../components/dashboard/LanguageDistribution", () => ({
  LanguageDistribution: () => <div data-testid="language-distribution" />,
}));

vi.mock("../../components/dashboard/CategorySummary", () => ({
  CategorySummary: () => <div data-testid="category-summary" />,
}));

// DigestPanel 與 MoversPanel 刻意不 mock，跟既有的 SignalSpotlight 待遇一致——
// 組裝測試要驗證的正是這兩個元件真的被放進頁面、真的吃到對的 props，
// mock 掉反而測不出「有沒有接上」這件事。

// 段一與段二現在會渲染真的內容，movers 不能再缺席：
// 缺席時 MoversPanel 會對 undefined 取 .window，直接讓整個測試檔炸掉
const EMPTY_MOVERS: MoversResult = {
  window: null,
  risers: [],
  fallers: [],
  threshold: null,
  totalDelta: null,
};

// 大部分 widget 預設是關的（見 WidgetCustomizer 的 DEFAULT_VISIBILITY）。下面這些測試驗的是各 widget 自己的
// 渲染邏輯，要它們都畫出來：用 localStorage 把全部打開（使用者在 WidgetCustomizer 也能這樣設），
// 不必逐條測試加開關。
// 真正的「預設狀態長怎樣」由下面的「三段排列」describe 另外驗證。
const ALL_WIDGETS_VISIBLE: WidgetVisibility = {
  statsGrid: true,
  signalSpotlight: true,
  weeklySummary: true,
  portfolioHistory: true,
  velocityChart: true,
  languageDistribution: true,
  categorySummary: true,
  recentActivity: true,
};

function createWrapper() {
  const client = createTestQueryClient();
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  };
}

describe("Dashboard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    saveWidgetVisibility(ALL_WIDGETS_VISIBLE);
    mockLevel = "online";
    mockUnchecked.value = ALL_CHECKED;
    mockDashboard = {
      stats: { totalRepos: 10, totalStars: 50000, weeklyStars: 1200, activeAlerts: 2 },
      recentActivity: [],
      velocityDistribution: [
        { key: "low", count: 3 },
        { key: "medium", count: 5 },
      ],
      languageDistribution: [],
      earlySignals: [],
      signalSummary: null,
      movers: EMPTY_MOVERS,
      hasAlertRules: true,
      acknowledgeSignal: mockAcknowledgeSignal,
      // 固定在遙遠的過去：formatCompactRelativeTime 對它的輸出（locale 日期字串）
      // 不會跟任何一條既有測試斷言的相對時間文字（"Just now"／"2h"／"3d"……）撞在一起
      lastFetchAt: "2024-01-20T12:00:00Z",
      isFetchInProgress: false,
      lastReadFetchInProgress: false,
      fetchStatusLoad: loaded,
      load: loaded,
      reposLoad: loaded,
      refresh: mockRefresh,
    };
  });

  it("collapses to an onboarding card with a Discover CTA when nothing is tracked", async () => {
    const user = userEvent.setup();
    mockIsRefreshingAll = false;
    mockDashboard.stats = { totalRepos: 0, totalStars: 0, weeklyStars: 0, activeAlerts: 0 };
    render(<Dashboard />);
    expect(screen.getByTestId("dashboard-onboard")).toBeInTheDocument();
    // 監測層的模組一個都不該渲染——testid 全部取自本檔上方的 mock，
    // 打錯或元件改名時這幾條會變成必然通過的空包彈
    expect(screen.queryByTestId("weekly-summary")).not.toBeInTheDocument();
    expect(screen.queryByTestId("daily-stars-chart")).not.toBeInTheDocument();
    expect(screen.queryByTestId("velocity-chart")).not.toBeInTheDocument();
    expect(screen.queryByTestId("language-distribution")).not.toBeInTheDocument();
    expect(screen.queryByTestId("category-summary")).not.toBeInTheDocument();
    await user.click(screen.getByTestId("dashboard-onboard-cta"));
    expect(mockNavigateTo).toHaveBeenCalledWith("discovery");
  });

  it("applies the danger accent only when alerts are active (red must mean something)", () => {
    mockDashboard.stats.activeAlerts = 0;
    render(<Dashboard />);
    const card = screen.getByText("Active Alerts").closest(".stat-card");
    expect(card).not.toHaveClass("stat-card--danger");
  });

  it("applies the danger accent when alerts exist", () => {
    mockDashboard.stats.activeAlerts = 3;
    render(<Dashboard />);
    const card = screen.getByText("Active Alerts").closest(".stat-card");
    expect(card).toHaveClass("stat-card--danger");
  });

  it("沒有任何警報規則時顯示「未設定規則」而非 0，點卡片導去設定頁", async () => {
    // 沒設規則時 0 是沒有資訊量的假安心（永遠是 0）
    const user = userEvent.setup();
    mockDashboard.hasAlertRules = false;
    mockDashboard.stats.activeAlerts = 0;
    render(<Dashboard />);

    const card = screen.getByText("Active Alerts").closest(".stat-card");
    expect(card).toHaveTextContent("No rules set");
    expect(card).not.toHaveTextContent("0");

    await user.click(screen.getByText("No rules set"));
    expect(mockNavigateTo).toHaveBeenCalledWith("settings");
  });

  it("shows loading skeletons when loading", () => {
    mockDashboard.load = loading;
    render(<Dashboard />);
    expect(screen.getByText("Dashboard")).toBeInTheDocument();
    expect(screen.getAllByTestId("skeleton").length).toBeGreaterThanOrEqual(4);
  });

  it("shows error state with retry button when nothing could be loaded", async () => {
    const user = userEvent.setup();
    mockDashboard.load = neverLoaded;
    render(<Dashboard />);
    expect(screen.getByText("Couldn't load the dashboard.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toHaveAttribute("aria-disabled", "false");
    await user.click(screen.getByText("Retry"));
    expect(mockRefresh).toHaveBeenCalled();
  });

  it("moves focus from Retry to the dashboard title once reading again goes through", async () => {
    mockDashboard.load = neverLoaded;
    const { rerender } = render(<Dashboard />);
    const retry = screen.getByRole("button", { name: "Retry" });
    retry.focus();

    // 重讀中按鈕留著（焦點也是），讀到之後整個錯誤畫面換成儀表板
    mockDashboard.load = { ...neverLoaded, inProgress: true };
    rerender(<Dashboard />);
    expect(screen.getByRole("button", { name: "Retrying…" })).toHaveFocus();
    mockDashboard.load = loaded;
    rerender(<Dashboard />);
    await act(async () => {});

    expect(screen.getByTestId("page-title")).toHaveFocus();
  });

  it("does not say it is showing cached data when nothing could be loaded while offline", () => {
    // 離線＝外網斷了、本機的資料引擎還在：讀不到的原因不是斷網，畫面上也沒有任何快取資料
    mockLevel = "offline";
    mockDashboard.load = neverLoaded;
    render(<Dashboard />);

    expect(screen.getByText("Couldn't load the dashboard.")).toBeInTheDocument();
    expect(screen.queryByText(/Showing cached data/)).not.toBeInTheDocument();
  });

  it("keeps the error page while a load that never went through is retried, even with the data engine unreachable", async () => {
    const user = userEvent.setup();
    // 還沒有資料時一重試，React Query 就把 error 清掉；斷線時查詢暫停，isLoading 也是 false。只看這兩個的話會往下掉到引導卡
    mockLevel = "sidecar-down";
    mockDashboard.load = { ...neverLoaded, inProgress: true };
    mockDashboard.stats = { ...mockDashboard.stats, totalRepos: 0 };
    render(<Dashboard />);

    expect(
      screen.getByText("The data engine is not responding. Retrying automatically…")
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retrying…" })).toHaveAttribute(
      "aria-disabled",
      "true"
    );
    expect(screen.queryByTestId("dashboard-onboard")).not.toBeInTheDocument();
    // 重讀還在進行（或暫停）：再按也不另外重讀
    await user.click(screen.getByRole("button", { name: "Retrying…" }));
    expect(mockRefresh).not.toHaveBeenCalled();
  });

  it("shows loading skeletons, not an empty page, while the first load is paused", () => {
    // sidecar 斷線時查詢暫停：isLoading 是 false，還沒讀到的資料不能畫成「沒有」
    mockDashboard.load = loading;
    mockDashboard.stats = { ...mockDashboard.stats, totalRepos: 0 };
    render(<Dashboard />);

    expect(screen.getAllByTestId("skeleton").length).toBeGreaterThanOrEqual(4);
    expect(screen.queryByTestId("dashboard-onboard")).not.toBeInTheDocument();
    expect(screen.queryByTestId("digest-panel")).not.toBeInTheDocument();
  });

  it("keeps what was loaded on screen when reading it again fails, and says it did not update", async () => {
    // 重讀失敗時舊資料還在：整頁換成錯誤畫面的話，畫面上看得到的東西全部不見
    const user = userEvent.setup();
    mockDashboard.load = reloadFailed;
    render(<Dashboard />);

    expect(screen.getByTestId("digest-panel")).toBeInTheDocument();
    expect(document.querySelector(".stats-grid")).not.toBeNull();
    expect(screen.getByTestId("dashboard-refresh-error")).toHaveTextContent(
      "Couldn't update the dashboard. Showing what was loaded earlier."
    );
    // 面板在畫面上：可以標成看過
    expect(mockUseDigestOptions.mock.lastCall?.[0].canMarkSeen).toBe(true);
    await user.click(
      within(screen.getByTestId("dashboard-refresh-error")).getByRole("button", { name: "Retry" })
    );
    // 只重讀失敗的那幾個（combineLoadStatus 的 retry）
    expect(mockRetryFailed).toHaveBeenCalledTimes(1);
  });

  it("says it did not update above the digest panel", () => {
    mockDashboard.load = reloadFailed;
    render(<Dashboard />);

    const banner = screen.getByTestId("dashboard-refresh-error");
    expect(
      banner.compareDocumentPosition(screen.getByTestId("digest-panel")) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });

  it("says it did not update on the onboarding card too, when the empty watchlist could not be read again", () => {
    // 上次讀到的清單是空的、這次重讀失敗：只顯示引導卡的話，看起來像真的沒追蹤任何專案
    mockDashboard.load = reloadFailed;
    mockDashboard.reposLoad = reloadFailed;
    mockDashboard.stats = { ...mockDashboard.stats, totalRepos: 0 };
    render(<Dashboard />);

    expect(screen.getByTestId("dashboard-onboard")).toBeInTheDocument();
    expect(screen.getByTestId("dashboard-refresh-error")).toHaveTextContent(
      "Couldn't update the dashboard. Showing what was loaded earlier."
    );
  });

  it("does not say it did not update on the onboarding card when only something else failed", () => {
    // 引導卡只靠追蹤清單：清單剛讀成功、是空的，警報或規則重讀失敗時，說沒有更新成功是錯的
    mockDashboard.load = reloadFailed;
    mockDashboard.reposLoad = loaded;
    mockDashboard.stats = { ...mockDashboard.stats, totalRepos: 0 };
    render(<Dashboard />);

    expect(screen.getByTestId("dashboard-onboard")).toBeInTheDocument();
    expect(screen.queryByTestId("dashboard-refresh-error")).not.toBeInTheDocument();
  });

  it("says it is retrying while the failed reads are read again", () => {
    mockDashboard.load = { ...reloadFailed, inProgress: true };
    render(<Dashboard />);

    expect(
      within(screen.getByTestId("dashboard-refresh-error")).getByRole("button", {
        name: "Retrying…",
      })
    ).toBeInTheDocument();
  });

  it("does not say it did not update when every read went through", () => {
    render(<Dashboard />);
    expect(screen.queryByTestId("dashboard-refresh-error")).not.toBeInTheDocument();
  });

  it("clicking the digest panel's refresh actually fetches from GitHub, then invalidates — invalidating alone re-reads the same local rows and changes nothing on screen", async () => {
    // DigestPanel 是真的元件（不 mock），跟下面 acknowledge 那條測試對 SignalSpotlight
    // 的待遇一致：onAcknowledge 有端對端點擊測試釘住，onRefresh 也要有。沒有的話，
    // 錯接一個什麼都不做的函式會 tsc 通過、沒有任何測試發現——按鈕還在、還能點，
    // 只是點了沒反應，畫面上也不會有任何提示。
    const user = userEvent.setup();
    render(<Dashboard />);
    const button = screen.getByRole("button", { name: /refresh/i });
    expect(button).toHaveAttribute("aria-disabled", "false");
    await user.click(button);
    expect(mockRefreshAll).toHaveBeenCalledTimes(1);
    expect(mockRefresh).toHaveBeenCalledTimes(1);
    expect(mockAppendNew).toHaveBeenCalledTimes(1);
  });

  it("only lets the digest mark things seen when its panel is actually rendered", () => {
    // 載入骨架、錯誤畫面、引導卡都不渲染面板：這時送 seen 等於把沒看到的標成看過
    const lastCanMarkSeen = () => mockUseDigestOptions.mock.lastCall?.[0].canMarkSeen;

    const shown = render(<Dashboard />);
    expect(screen.getByTestId("digest-panel")).toBeInTheDocument();
    expect(lastCanMarkSeen()).toBe(true);
    shown.unmount();

    // 每一輪都從同一個基準開始（設定不能累積到下一輪），並確認畫面真的落在那個分支
    const base = { ...mockDashboard };
    const isSkeleton = () => screen.getAllByTestId("skeleton").length >= 4;
    const isErrorPage = () => screen.queryByText("Couldn't load the dashboard.") !== null;
    const isOnboarding = () => screen.queryByTestId("dashboard-onboard") !== null;
    for (const [override, landedOn] of [
      [{ load: loading }, isSkeleton],
      [{ load: neverLoaded }, isErrorPage],
      [{ load: { ...neverLoaded, inProgress: true } }, isErrorPage],
      [{ stats: { ...base.stats, totalRepos: 0 }, load: loaded, reposLoad: loaded }, isOnboarding],
    ] as const) {
      mockDashboard = { ...base, ...override };
      const { unmount } = render(<Dashboard />);
      expect(landedOn()).toBe(true);
      expect(screen.queryByTestId("digest-panel")).not.toBeInTheDocument();
      expect(lastCanMarkSeen()).toBe(false);
      unmount();
    }
  });

  it("the digest panel shows its own read failure, even when the rest of the page loaded", async () => {
    // 面板要接 useDigest 的 load，不是頁面的 load：接錯的話摘要讀不到時面板永遠算讀到了，只剩一行空白
    const retry = vi.fn();
    Object.assign(mockDigestLoad, { ready: false, failed: true, inProgress: false, retry });
    try {
      render(<Dashboard />);
      expect(screen.getByTestId("digest-load-error")).toBeInTheDocument();
      fireEvent.click(within(screen.getByTestId("digest-load-error")).getByRole("button"));
      expect(retry).toHaveBeenCalledTimes(1);
    } finally {
      Object.assign(mockDigestLoad, {
        ready: true,
        failed: false,
        inProgress: false,
        retry: () => {},
      });
    }
  });

  it("refreshing appends newer digest items instead of invalidating the batch on screen", async () => {
    // 摘要若跟著 invalidate 重抓，只會拿到新項目，使用者正在看的那批會被整個換掉
    const user = userEvent.setup();
    render(<Dashboard />);
    await user.click(screen.getByRole("button", { name: /refresh/i }));
    expect(mockAppendNew).toHaveBeenCalledTimes(1);
  });

  it("shows the backend's last GitHub fetch time, not React Query's dataUpdatedAt", () => {
    // 顯示前端最後一次收到 HTTP 回應的時間的話，重讀一次本機 DB 它就變「剛剛」，
    // 跟資料有多新無關。實測後端 last_fetch_success 是 10:59 時，畫面在 11:05 仍顯示「剛剛」。
    mockDashboard.lastFetchAt = new Date(Date.now() - 42 * 60 * 1000).toISOString();
    render(<Dashboard />);
    expect(screen.getByTestId("digest-panel")).toHaveTextContent("42m");
  });

  it("says so when the backend has never fetched, instead of implying the data is fresh", () => {
    mockDashboard.lastFetchAt = null;
    render(<Dashboard />);
    expect(screen.getByTestId("digest-panel")).toHaveTextContent(/not fetched yet/i);
  });

  it("says the fetch status is unknown when diagnostics failed, instead of claiming the backend never fetched", () => {
    // 「不知道」跟「沒有」是兩件事：diagnostics 回 500 時資料可能五分鐘前才更新過
    mockDashboard.lastFetchAt = null;
    mockDashboard.fetchStatusLoad = { ...loaded, ready: false, failed: true };
    render(<Dashboard />);
    expect(screen.getByTestId("digest-panel")).toHaveTextContent(/fetch status unavailable/i);
    expect(screen.getByTestId("digest-panel")).not.toHaveTextContent(/not fetched yet/i);
  });

  it("says it is still checking while the fetch status is being read, instead of claiming it never fetched", () => {
    // 還沒讀到（讀取中、斷線暫停、第一次失敗前的自動重試）時 lastFetchAt 是 null，那不代表後端從沒抓過
    mockDashboard.lastFetchAt = null;
    mockDashboard.fetchStatusLoad = { ...loaded, ready: false, failed: false, inProgress: true };
    render(<Dashboard />);
    expect(screen.getByTestId("digest-panel")).toHaveTextContent(/checking fetch status/i);
    expect(screen.getByTestId("digest-panel")).not.toHaveTextContent(/not fetched yet/i);
  });

  it("keeps the known fetch time when a later read of the fetch status fails", () => {
    // 已經讀到過：重讀失敗只代表這一次沒更新，上一次讀到的時間還是對的（換成「不知道」是丟掉已知的值）
    mockDashboard.lastFetchAt = new Date(Date.now() - 42 * 60 * 1000).toISOString();
    mockDashboard.fetchStatusLoad = { ...loaded, ready: true, failed: true };
    render(<Dashboard />);
    expect(screen.getByTestId("digest-panel")).toHaveTextContent("42m");
    expect(screen.getByTestId("digest-panel")).not.toHaveTextContent(/fetch status unavailable/i);
  });

  it("stays in the fetching state when the backend says a fetch is running, even though the local promise already settled", async () => {
    // 使用者實際踩到的情境：手動觸發撞到排程中的抓取，後端回 409、本機 promise
    // 14ms 就結束，但真正的抓取還有 12 秒。只看本機旗標的話畫面會謊稱已完成。
    const user = userEvent.setup();
    mockIsRefreshingAll = false;
    mockDashboard.isFetchInProgress = true;
    render(<Dashboard />);

    const button = screen.getByRole("button", { name: /refresh/i });
    // 不用原生 disabled：按下重新整理之後焦點在這顆上，停用的話焦點會掉到 body
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).not.toBeDisabled();
    expect(screen.getByTestId("digest-panel")).toHaveTextContent(/fetching from github/i);
    await user.click(button);
    expect(mockRefreshAll).not.toHaveBeenCalled();
  });

  it("lets refresh be pressed again once the fetch status can't be read, without telling the digest the fetch finished", async () => {
    // 上一次讀到的是正在抓取、之後讀不到：按鈕要能按；摘要照上一次讀到的，讀不到時不當成抓完（會多讀一次新的摘要）
    const user = userEvent.setup();
    mockDashboard.isFetchInProgress = false;
    mockDashboard.lastReadFetchInProgress = true;
    mockDashboard.fetchStatusLoad = { ...loaded, failed: true };
    render(<Dashboard />);

    const button = screen.getByRole("button", { name: /refresh/i });
    expect(button).toHaveAttribute("aria-disabled", "false");
    expect(screen.getByTestId("digest-panel")).not.toHaveTextContent(/fetching from github/i);
    expect(mockUseDigestOptions).toHaveBeenLastCalledWith(
      expect.objectContaining({ isFetchInProgress: true })
    );
    await user.click(button);
    expect(mockRefreshAll).toHaveBeenCalledTimes(1);
  });

  it("marks the refresh button unavailable while a fetch is in flight", async () => {
    const user = userEvent.setup();
    mockIsRefreshingAll = true;
    render(<Dashboard />);
    const button = screen.getByRole("button", { name: /refresh/i });
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).not.toBeDisabled();
    await user.click(button);
    expect(mockRefreshAll).not.toHaveBeenCalled();
  });

  it("renders stats grid", () => {
    render(<Dashboard />);
    expect(screen.getByText("Tracked Repos")).toBeInTheDocument();
    expect(screen.getByText("10")).toBeInTheDocument();
    expect(screen.getByText("Total Stars")).toBeInTheDocument();
    expect(screen.getByText("50.0K")).toBeInTheDocument();
  });

  it("renders velocity distribution chart", () => {
    render(<Dashboard />);
    expect(screen.getByTestId("velocity-chart")).toBeInTheDocument();
    expect(screen.getByTestId("velocity-low")).toBeInTheDocument();
    expect(screen.getByTestId("velocity-medium")).toBeInTheDocument();
  });

  it("renders recent activity section", () => {
    mockDashboard.recentActivity = [makeActivity()];
    render(<Dashboard />);
    expect(screen.getByText("Recent Activity")).toBeInTheDocument();
    expect(screen.getByText("Added react")).toBeInTheDocument();
  });

  it("formats weekly stars with plus sign for positive delta", () => {
    mockDashboard.stats.weeklyStars = 1200;
    render(<Dashboard />);
    expect(screen.getByText("+1.2K")).toBeInTheDocument();
  });

  it("formats zero weekly stars without a sign (zero has no direction)", () => {
    mockDashboard.stats.weeklyStars = 0;
    render(<Dashboard />);
    expect(screen.getByText("0")).toBeInTheDocument();
    expect(screen.queryByText("+0")).not.toBeInTheDocument();
  });

  it("formats large numbers with M suffix", () => {
    mockDashboard.stats.totalStars = 1500000;
    render(<Dashboard />);
    expect(screen.getByText("1.5M")).toBeInTheDocument();
  });

  it("formats small numbers without suffix", () => {
    mockDashboard.stats.totalStars = 500;
    render(<Dashboard />);
    expect(screen.getByText("500")).toBeInTheDocument();
  });

  it("shows empty activity state when no recent activity", () => {
    mockDashboard.recentActivity = [];
    render(<Dashboard />);
    expect(screen.getByText("No recent activity")).toBeInTheDocument();
  });

  it("renders activity with alert_triggered type", () => {
    mockDashboard.recentActivity = [
      makeActivity({ id: "a-2", type: "alert_triggered", title: "Alert fired" }),
    ];
    render(<Dashboard />);
    expect(screen.getByText("Alert fired")).toBeInTheDocument();
    expect(screen.getByText("!")).toBeInTheDocument();
  });

  it("renders activity with description", () => {
    mockDashboard.recentActivity = [
      makeActivity({ title: "Added repo", description: "Some description" }),
    ];
    render(<Dashboard />);
    expect(screen.getByText("Some description")).toBeInTheDocument();
  });

  it("renders signal spotlight when summary has active signals", async () => {
    const user = userEvent.setup();
    mockDashboard.signalSummary = makeSummary();
    const signal = makeSignal();
    mockDashboard.earlySignals = [signal];
    render(<Dashboard />);
    expect(screen.getByText("Signal Spotlight")).toBeInTheDocument();
    expect(screen.getAllByText("3").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("Rising Star")).toBeInTheDocument();
    // 結構化參數齊全（velocity 100、stars 200000）→ 依語系渲染模板，
    // 不直接顯示 DB 的英文 description
    expect(screen.getByText("Rising star: 200.0K stars, +100/day")).toBeInTheDocument();
    expect(screen.getByText("facebook/react")).toBeInTheDocument();
    expect(screen.getByText("high")).toBeInTheDocument();
    await user.click(screen.getByTitle("Acknowledge"));
    expect(mockAcknowledgeSignal).toHaveBeenCalledWith(1, signal.detected_at);
  });

  it("does not render signal spotlight when summary is null", () => {
    mockDashboard.signalSummary = null;
    render(<Dashboard />);
    expect(screen.queryByText("Signal Spotlight")).not.toBeInTheDocument();
  });

  it("still renders signal spotlight when there are no signals — silence is indistinguishable from broken", () => {
    // 沒有訊號時整個區塊不渲染的話，「偵測沒在跑」與「跑過、沒東西」看起來一樣，都是什麼都不顯示。
    // 所以要講「上次檢查了 N 個專案、目前沒有訊號」（偵測跑過時；這裡的摘要是跑過的）。
    mockDashboard.signalSummary = makeSummary({ total_active: 0, by_type: {} });
    render(<Dashboard />);
    expect(screen.getByTestId("signal-spotlight-empty")).toBeInTheDocument();
    // 涵蓋範圍要講出來——「沒事」的可信度取決於檢查了多少東西。數字是上次偵測檢查了幾個（6），不是追蹤數（10）
    expect(screen.getByTestId("signal-spotlight-empty")).toHaveTextContent(
      "Last check covered 6 repos"
    );
  });

  it.each([
    // 偵測與版本抓取做完了，但兩個之後才加入的專案還沒查過 HN
    [{ releases: 0, hn: 2, signals: 0, any: 2, tracked: 10 }, "2 to go"],
    // 三個還沒抓過新版本，其中一個也還沒檢查過訊號：數的是任一種沒涵蓋的
    [{ releases: 3, hn: 0, signals: 1, any: 3, tracked: 10 }, "3 to go"],
  ])(
    "the digest says how many tracked repos haven't been checked when the sync status says some weren't (%o)",
    (unchecked, shown) => {
      mockUnchecked.value = unchecked;
      render(<Dashboard />);
      const panel = screen.getByTestId("digest-panel");
      expect(panel).toHaveTextContent(shown);
      expect(panel).not.toHaveTextContent(/nothing worth/i);
    }
  );

  it("the digest says nothing happened only once every tracked repo was checked", () => {
    render(<Dashboard />);
    expect(screen.getByTestId("digest-panel")).toHaveTextContent(/nothing worth/i);
  });

  it("gives the weekly summary the same counts of repos not checked yet", () => {
    const unchecked = { releases: 3, hn: 1, signals: 0, any: 3, tracked: 10 };
    mockUnchecked.value = unchecked;
    render(<Dashboard />);
    expect(mockWeeklySummaryProps).toHaveBeenLastCalledWith({ unchecked });
  });

  it("formats time as 'Just now' for recent activities", () => {
    mockDashboard.recentActivity = [makeActivity({ title: "Recent action" })];
    render(<Dashboard />);
    expect(screen.getByText("Just now")).toBeInTheDocument();
  });

  it("formats time as hours for activities within a day", () => {
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    mockDashboard.recentActivity = [
      makeActivity({ title: "Two hours ago", timestamp: twoHoursAgo }),
    ];
    render(<Dashboard />);
    expect(screen.getByText("2h")).toBeInTheDocument();
  });

  it("formats time as days for activities within a week", () => {
    const threeDaysAgo = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
    mockDashboard.recentActivity = [
      makeActivity({ title: "Three days ago", timestamp: threeDaysAgo }),
    ];
    render(<Dashboard />);
    expect(screen.getByText("3d")).toBeInTheDocument();
  });

  it("超過一週的活動仍顯示相對時間，不落回絕對日期", () => {
    // 超過 7 天就轉 toLocaleDateString() 的話，同一清單會混著「14h」與
    // 「2026/8/15」兩種格式；formatRelativeTime 全程用相對時間
    const twoWeeksAgo = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString();
    mockDashboard.recentActivity = [makeActivity({ title: "Old action", timestamp: twoWeeksAgo })];
    render(<Dashboard />);
    expect(screen.getByText("Old action")).toBeInTheDocument();
    expect(screen.getByText("14d")).toBeInTheDocument();
    expect(screen.queryByText(new Date(twoWeeksAgo).toLocaleDateString())).not.toBeInTheDocument();
  });

  it("renders signal with unknown type using fallback", () => {
    mockDashboard.signalSummary = makeSummary({
      total_active: 1,
      by_type: { unknown_type: 1 },
    });
    mockDashboard.earlySignals = [
      makeSignal({
        signal_type: "rising_star",
        repo_name: "test/repo",
        severity: "low",
        description: "Unknown signal",
        // 結構化參數不齊 → fallback 顯示 description（舊資料列的路徑）
        velocity_value: null,
      }),
    ];
    render(<Dashboard />);
    expect(screen.getByText("Unknown signal")).toBeInTheDocument();
    expect(screen.getByText("low")).toBeInTheDocument();
  });

  it("renders signal time formats in spotlight", () => {
    const fiveHoursAgo = new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString();
    mockDashboard.signalSummary = makeSummary({
      total_active: 1,
      by_type: { rising_star: 1 },
    });
    mockDashboard.earlySignals = [
      makeSignal({
        repo_name: "test/repo",
        severity: "medium",
        description: "Signal",
        detected_at: fiveHoursAgo,
      }),
    ];
    render(<Dashboard />);
    expect(screen.getByText("5h")).toBeInTheDocument();
  });

  it("renders negative weekly stars without plus sign", () => {
    mockDashboard.stats.weeklyStars = -500;
    render(<Dashboard />);
    expect(screen.getByText("-500")).toBeInTheDocument();
  });

  describe("三段排列", () => {
    // 排序測的是「使用者第一次打開」這個預設狀態，不是被使用者調整過的畫面，
    // 所以要蓋掉外層 beforeEach 塞的「全部打開」。
    beforeEach(() => {
      localStorage.clear();
    });

    it("段一在段二之前，段二在段三之前", () => {
      // 順序就是設計本身：依「漏看的代價」由高到低。
      // 只查 order[0] 與 order[order.length-1] 的話，只要頭尾對，中間即使
      // 整段消失（例如 MoversPanel 整個被刪掉）也測不出來；這裡比對
      // 完整序列，這幾段被拿掉或重排都會讓陣列對不上。
      // 多插一段別的區塊這裡看不到：比對前先濾到只剩下面這四個 testid。
      render(<Dashboard />, { wrapper: createWrapper() });

      const titleEl = screen.getByTestId("page-title");
      const page = titleEl.closest(".dashboard-page");
      if (!page) throw new Error("找不到 .dashboard-page");

      const order = [...page.querySelectorAll("[data-testid]")]
        .map((el) => el.getAttribute("data-testid"))
        .filter(
          (id): id is string =>
            id !== null &&
            ["digest-panel", "movers-title", "movers-empty", "weekly-releases"].includes(id)
        );

      expect(order).toEqual(["digest-panel", "movers-empty", "weekly-releases"]);
    });

    it("SignalSpotlight 排在排行之前——持久層在上、即時層在下", () => {
      // 只斷言 movers-empty 存在的話，不管兩者誰先誰後都會通過。
      // 這裡先讓 SignalSpotlight 真的有訊號可顯示，
      // 再比較它與 MoversPanel 在 DOM 中的相對位置。
      mockDashboard.signalSummary = makeSummary();
      mockDashboard.earlySignals = [makeSignal()];
      render(<Dashboard />, { wrapper: createWrapper() });

      const titleEl = screen.getByTestId("page-title");
      const page = titleEl.closest(".dashboard-page");
      if (!page) throw new Error("找不到 .dashboard-page");

      const order = [
        ...page.querySelectorAll(
          '.signal-spotlight, [data-testid="movers-title"], [data-testid="movers-empty"]'
        ),
      ].map((el) =>
        el.classList.contains("signal-spotlight")
          ? "signal-spotlight"
          : el.getAttribute("data-testid")
      );

      expect(order).toEqual(["signal-spotlight", "movers-empty"]);
    });
  });
});
