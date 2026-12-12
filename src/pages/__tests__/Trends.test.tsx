import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Trends } from "../Trends";
import { ToastProvider } from "../../components/Toast";
import type { ReactNode } from "react";
import type { TrendingRepo } from "../../api/client";

const mockSetSortBy = vi.fn();
const mockSetLanguageFilter = vi.fn();
const mockSetMinStarsFilter = vi.fn();
const mockRetry = vi.fn();
const mockSetViewMode = vi.fn();
let mockViewMode = "list";
let mockWatchlistRepos: Array<{ full_name: string }> = [];
// 追蹤清單讀到了沒（reposLoad.ready）：Trends 用它區分「還在讀或讀不到」與「真的沒追蹤任何東西」
let mockWatchlistReady = true;
let mockWatchlistFailed = false;

let mockTrendsReturn: {
  trends: TrendingRepo[];
  emptySorts: string[];
  load: { ready: boolean; failed: boolean; inProgress: boolean; retry: () => void };
  sortBy: string;
  setSortBy: (s: string) => void;
  languageFilter: string;
  setLanguageFilter: (s: string) => void;
  minStarsFilter: number | null;
  setMinStarsFilter: (n: number | null) => void;
  availableLanguages: string[];
  dataUpdatedAt: number;
};

// spy 捕捉 useTrends 收到的參數：auto-refresh 的價值全在 {refetchInterval} 有沒有真的傳進去
const useTrendsSpy = vi.hoisted(() => vi.fn());
vi.mock("../../hooks/useTrends", () => ({
  useTrends: (opts: unknown) => {
    useTrendsSpy(opts);
    return mockTrendsReturn;
  },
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

vi.mock("../../api/client", () => ({
  getExportTrendsJsonUrl: (sortBy: string) => `/api/export/trends.json?sort_by=${sortBy}`,
  getExportTrendsCsvUrl: (sortBy: string) => `/api/export/trends.csv?sort_by=${sortBy}`,
}));

vi.mock("../../contexts/WatchlistContext", () => ({
  useWatchlistState: () => ({
    repos: mockWatchlistRepos,
    reposLoad: {
      ready: mockWatchlistReady,
      failed: mockWatchlistFailed,
      inProgress: false,
      retry: vi.fn(),
    },
  }),
}));

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn(),
}));

vi.mock("../../components/motion", () => ({
  AnimatedPage: ({ children, className }: { children: ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
}));

vi.mock("../../components/Skeleton", () => ({
  Skeleton: () => <span data-testid="skeleton" />,
}));

vi.mock("../../components/TrendArrow", () => ({
  TrendArrow: ({ trend }: { trend: number | null }) => (
    <span data-testid="trend-arrow">{trend ?? "—"}</span>
  ),
}));

vi.mock("../../components/StarsChart", () => ({
  StarsChart: ({ repoId }: { repoId: number }) => (
    <div data-testid="stars-chart">Chart for {repoId}</div>
  ),
}));

vi.mock("../../hooks/useViewMode", () => ({
  useViewMode: () => ({ viewMode: mockViewMode, setViewMode: mockSetViewMode }),
}));

vi.mock("../../hooks/useClickOutside", () => ({
  useClickOutside: vi.fn(),
}));

const mockNavigateTo = vi.fn();
vi.mock("../../contexts/NavigationContext", () => ({
  useNavigation: () => ({
    navigateTo: mockNavigateTo,
    navigationState: null,
    consumeNavigationState: () => null,
  }),
}));

const signalsLoaded = { ready: true, failed: false, inProgress: false, retry: vi.fn() };
const mockUseTrendEarlySignals = vi.fn().mockReturnValue({
  signalsByRepoId: {},
  load: signalsLoaded,
  reposWithBreakouts: new Set(),
});

vi.mock("../../hooks/useTrendEarlySignals", () => ({
  useTrendEarlySignals: (...args: unknown[]) => mockUseTrendEarlySignals(...args),
}));

function makeTrending(overrides: Partial<TrendingRepo> = {}): TrendingRepo {
  return {
    id: 1,
    owner: "facebook",
    name: "react",
    full_name: "facebook/react",
    url: "https://github.com/facebook/react",
    description: "A JS library",
    language: "JavaScript",
    stars: 200000,
    stars_delta_7d: 500,
    stars_delta_30d: 2000,
    velocity: 71.4,
    acceleration: 5.2,
    trend: 1,
    forks_delta_7d: null,
    forks_delta_30d: null,
    issues_delta_7d: null,
    issues_delta_30d: null,
    rank: 1,
    ...overrides,
  };
}

let testQueryClient: QueryClient;

function renderTrends() {
  testQueryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={testQueryClient}>
      <ToastProvider>
        <Trends />
      </ToastProvider>
    </QueryClientProvider>
  );
}

describe("Trends", () => {
  beforeEach(() => {
    mockLevel = "online";
    vi.clearAllMocks();
    mockViewMode = "list";
    mockWatchlistRepos = [];
    mockWatchlistReady = true;
    mockWatchlistFailed = false;
    mockUseTrendEarlySignals.mockReturnValue({
      signalsByRepoId: {},
      load: signalsLoaded,
      reposWithBreakouts: new Set(),
    });
    mockTrendsReturn = {
      trends: [],
      emptySorts: [],
      load: { ready: true, failed: false, inProgress: false, retry: mockRetry },
      sortBy: "velocity",
      setSortBy: mockSetSortBy,
      languageFilter: "",
      setLanguageFilter: mockSetLanguageFilter,
      minStarsFilter: null,
      setMinStarsFilter: mockSetMinStarsFilter,
      availableLanguages: ["JavaScript", "Python"],
      dataUpdatedAt: Date.now(),
    };
  });

  const FAILED = { ready: false, failed: true, inProgress: false, retry: mockRetry };

  it("shows table skeletons below the real toolbar while loading", () => {
    mockTrendsReturn.load = { ready: false, failed: false, inProgress: true, retry: mockRetry };
    renderTrends();
    expect(screen.getByText("Trends")).toBeInTheDocument();
    expect(screen.getByTestId("trends-table-skeleton")).toBeInTheDocument();
    expect(screen.queryByTestId("trends-grid-skeleton")).not.toBeInTheDocument();
    expect(screen.getAllByTestId("skeleton").length).toBeGreaterThanOrEqual(4);
    expect(screen.getByTestId("sort-tabs")).toBeInTheDocument();
    expect(screen.queryByTestId("empty-state")).not.toBeInTheDocument();
  });

  it("shows card skeletons, not a table, while loading in the grid view", () => {
    // 工具列上按下的是「格狀」：下面也要是卡片的樣子
    mockViewMode = "grid";
    mockTrendsReturn.load = { ready: false, failed: false, inProgress: true, retry: mockRetry };
    renderTrends();
    expect(screen.getByTestId("trends-grid-skeleton")).toBeInTheDocument();
    expect(screen.queryByTestId("trends-table-skeleton")).not.toBeInTheDocument();
  });

  it("shows error state with retry, without the server's own words", async () => {
    const user = userEvent.setup();
    mockTrendsReturn.load = FAILED;
    renderTrends();
    expect(screen.getByText("Couldn't load the trends. Try again.")).toBeInTheDocument();
    expect(screen.queryByText("Server error")).not.toBeInTheDocument();
    expect(screen.queryByTestId("empty-state")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(mockRetry).toHaveBeenCalled();
  });

  it("does not say it is showing cached data when trends could not be loaded while offline", () => {
    // 離線＝外網斷了、本機的資料引擎還在：讀不到的原因不是斷網，畫面上也沒有任何快取資料
    mockLevel = "offline";
    mockTrendsReturn.load = FAILED;
    renderTrends();
    expect(screen.getByText("Couldn't load the trends. Try again.")).toBeInTheDocument();
    expect(screen.queryByText(/Showing cached data/)).not.toBeInTheDocument();
  });

  it("says the data engine is not responding when trends could not be loaded because of it", () => {
    mockLevel = "sidecar-down";
    mockTrendsReturn.load = FAILED;
    renderTrends();
    expect(
      screen.getByText(
        "Couldn't load the trends. The data engine is not responding. Retrying automatically…"
      )
    ).toBeInTheDocument();
  });

  it("keeps the table and says it was not updated when a reload failed", () => {
    mockTrendsReturn.trends = [makeTrending()];
    mockTrendsReturn.load = { ready: true, failed: true, inProgress: false, retry: mockRetry };
    renderTrends();
    expect(screen.getByText("facebook/react")).toBeInTheDocument();
    expect(
      screen.getByText("Couldn't update the trends. Showing what was loaded earlier.")
    ).toBeInTheDocument();
  });

  it("renders trends table with data", () => {
    mockTrendsReturn.trends = [
      makeTrending(),
      makeTrending({ id: 2, rank: 2, full_name: "vuejs/vue" }),
    ];
    renderTrends();
    expect(screen.getByTestId("trends-table")).toBeInTheDocument();
    expect(screen.getByText("facebook/react")).toBeInTheDocument();
    expect(screen.getByText("vuejs/vue")).toBeInTheDocument();
  });

  it("renders sort tabs", () => {
    mockTrendsReturn.trends = [makeTrending()];
    renderTrends();
    expect(screen.getByTestId("sort-tabs")).toBeInTheDocument();
    expect(screen.getByTestId("sort-velocity")).toBeInTheDocument();
    expect(screen.getByTestId("sort-stars_delta_7d")).toBeInTheDocument();
  });

  it("empty state routes to Discover when nothing is tracked (trends rank the watchlist)", async () => {
    const user = userEvent.setup();
    mockWatchlistRepos = [];
    renderTrends();
    expect(screen.getByTestId("empty-state")).toBeInTheDocument();
    expect(screen.getByText(/trends rank the repositories in your watchlist/)).toBeInTheDocument();
    await user.click(screen.getByTestId("trends-go-discover"));
    expect(mockNavigateTo).toHaveBeenCalledWith("discovery");
  });

  it("does not claim 'nothing tracked' before the watchlist has been read", () => {
    // 追蹤清單還在讀或讀不到時 repos 也是 []：不看 reposLoad.ready 的話會先說「你還沒追蹤任何儲存庫」
    mockWatchlistRepos = [];
    mockWatchlistReady = false;
    renderTrends();
    expect(screen.queryByTestId("trends-go-discover")).not.toBeInTheDocument();
  });

  it("does not claim 'nothing tracked' when the watchlist could not be read again", () => {
    // 例如剛從探索頁加入第一個、追蹤清單重讀失敗：手上還是空的那份，但不能說沒追蹤
    mockWatchlistRepos = [];
    mockWatchlistFailed = true;
    renderTrends();
    expect(screen.queryByTestId("trends-go-discover")).not.toBeInTheDocument();
    expect(screen.getByText(/No results under the current filters/)).toBeInTheDocument();
  });

  it("empty state explains filters when repos are tracked but excluded", () => {
    mockWatchlistRepos = [{ full_name: "facebook/react" }];
    renderTrends();
    expect(screen.getByText(/No results under the current filters/)).toBeInTheDocument();
    expect(screen.queryByTestId("trends-go-discover")).not.toBeInTheDocument();
  });

  it("disables export when there are no results", () => {
    renderTrends();
    expect(screen.getByTestId("trends-export-btn")).toBeDisabled();
  });

  // 整個 signals 表都沒有這個指標時，按下去只會是空榜單，而空狀態那句話
  // 叫人「放寬語言或最低星數」——對這個情境是錯的建議
  it("停用整份資料都沒有的排序鍵，並說明原因", () => {
    mockTrendsReturn.emptySorts = ["stars_delta_30d", "acceleration"];
    renderTrends();

    const dead = screen.getByTestId("sort-stars_delta_30d");
    expect(dead).toBeDisabled();
    expect(dead).toHaveAttribute("title");
    expect(screen.getByTestId("sort-acceleration")).toBeDisabled();
  });

  it("有資料的排序鍵維持可用", () => {
    mockTrendsReturn.emptySorts = ["stars_delta_30d"];
    renderTrends();

    expect(screen.getByTestId("sort-velocity")).toBeEnabled();
    expect(screen.getByTestId("sort-stars_delta_7d")).toBeEnabled();
  });

  it("後端沒回報空鍵時不停用任何東西——那是「還沒載入」不是「這個鍵沒用」", () => {
    mockTrendsReturn.emptySorts = [];
    renderTrends();

    for (const key of ["velocity", "stars_delta_7d", "stars_delta_30d", "acceleration"]) {
      expect(screen.getByTestId(`sort-${key}`)).toBeEnabled();
    }
  });

  it("calls setSortBy when sort tab is clicked", async () => {
    const user = userEvent.setup();
    mockTrendsReturn.trends = [makeTrending()];
    renderTrends();
    await user.click(screen.getByTestId("sort-stars_delta_7d"));
    expect(mockSetSortBy).toHaveBeenCalledWith("stars_delta_7d");
  });

  it("renders language filter select with available languages", () => {
    mockTrendsReturn.trends = [makeTrending()];
    renderTrends();
    const langSelect = screen.getByLabelText("Filter by language");
    expect(langSelect).toBeInTheDocument();
    // JavaScript 同時是 repo 的語言 badge 與下拉選項
    expect(screen.getAllByText("JavaScript").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("Python")).toBeInTheDocument();
  });

  it("calls setLanguageFilter when language is selected", async () => {
    const user = userEvent.setup();
    mockTrendsReturn.trends = [makeTrending()];
    renderTrends();
    await user.selectOptions(screen.getByLabelText("Filter by language"), "JavaScript");
    expect(mockSetLanguageFilter).toHaveBeenCalledWith("JavaScript");
  });

  it("renders min stars filter select", () => {
    mockTrendsReturn.trends = [makeTrending()];
    renderTrends();
    const starsSelect = screen.getByLabelText("Minimum stars");
    expect(starsSelect).toBeInTheDocument();
  });

  it("calls setMinStarsFilter when stars option is selected", async () => {
    const user = userEvent.setup();
    mockTrendsReturn.trends = [makeTrending()];
    renderTrends();
    await user.selectOptions(screen.getByLabelText("Minimum stars"), "1000");
    expect(mockSetMinStarsFilter).toHaveBeenCalledWith(1000);
  });

  it("calls setMinStarsFilter with null when empty option is selected", async () => {
    const user = userEvent.setup();
    mockTrendsReturn.trends = [makeTrending()];
    mockTrendsReturn.minStarsFilter = 1000;
    renderTrends();
    await user.selectOptions(screen.getByLabelText("Minimum stars"), "");
    expect(mockSetMinStarsFilter).toHaveBeenCalledWith(null);
  });

  it("renders repo row with language badge", () => {
    mockTrendsReturn.trends = [makeTrending({ language: "TypeScript" })];
    renderTrends();
    expect(screen.getByText("TypeScript")).toBeInTheDocument();
  });

  it("does not render language badge when language is null", () => {
    mockTrendsReturn.trends = [makeTrending({ language: null })];
    renderTrends();
    const langBadges = document.querySelectorAll(".repo-language");
    expect(langBadges.length).toBe(0);
  });

  it("shows dash for null velocity", () => {
    mockTrendsReturn.trends = [makeTrending({ velocity: null })];
    renderTrends();
    const dashes = screen.getAllByText("—");
    expect(dashes.length).toBeGreaterThanOrEqual(1);
  });

  it("shows formatted velocity for non-null value", () => {
    mockTrendsReturn.trends = [makeTrending({ velocity: 71.4 })];
    renderTrends();
    expect(screen.getByText("71.4/day")).toBeInTheDocument();
  });

  it("renders all four sort tabs with correct labels", () => {
    mockTrendsReturn.trends = [makeTrending()];
    renderTrends();
    // "Stars/Day" 同時出現在排序分頁與欄位標題，所以用 getAllByText
    expect(screen.getAllByText("Stars/Day").length).toBeGreaterThanOrEqual(1);
    // "7d Delta" 與 "30d Delta" 也同時出現在排序分頁與欄位標題
    expect(screen.getAllByText("7d Delta").length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText("30d Delta").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("Acceleration")).toBeInTheDocument();
  });

  it("marks active sort button with aria-pressed", () => {
    mockTrendsReturn.trends = [makeTrending()];
    mockTrendsReturn.sortBy = "stars_delta_30d";
    renderTrends();
    expect(screen.getByTestId("sort-stars_delta_30d")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("sort-velocity")).toHaveAttribute("aria-pressed", "false");
  });

  it("expands a row when clicked and shows chart", async () => {
    const user = userEvent.setup();
    mockTrendsReturn.trends = [makeTrending()];
    renderTrends();
    await user.click(screen.getByTestId("trend-row-1"));
    expect(screen.getByTestId("trend-expanded-1")).toBeInTheDocument();
    expect(screen.getByTestId("stars-chart")).toBeInTheDocument();
  });

  it("the row's button points at the details it opened", async () => {
    const user = userEvent.setup();
    mockTrendsReturn.trends = [makeTrending()];
    renderTrends();
    const button = within(screen.getByTestId("trend-row-1")).getByRole("button");
    await user.click(button);

    expect(button).toHaveAttribute("aria-controls", screen.getByTestId("trend-expanded-1").id);
    expect(screen.getByTestId("trend-expanded-1").id).not.toBe("");
  });

  it("the expanded row spans exactly as many columns as the table has", async () => {
    // 表格的欄數由最多欄的那一列決定：展開列的那一格多寫的話，整張表會多出一欄
    const user = userEvent.setup();
    mockTrendsReturn.trends = [makeTrending()];
    renderTrends();
    await user.click(screen.getByTestId("trend-row-1"));

    const columns = screen.getByTestId("trends-table").querySelectorAll("thead th").length;
    expect(columns).toBeGreaterThan(0);
    expect(screen.getByTestId("trend-row-1").querySelectorAll(":scope > td")).toHaveLength(columns);
    const cell = screen.getByTestId("trend-expanded-1").querySelector("td");
    expect(cell?.colSpan).toBe(columns);
  });

  it("collapses expanded row when clicked again", async () => {
    const user = userEvent.setup();
    mockTrendsReturn.trends = [makeTrending()];
    renderTrends();
    await user.click(screen.getByTestId("trend-row-1"));
    expect(screen.getByTestId("trend-expanded-1")).toBeInTheDocument();
    await user.click(screen.getByTestId("trend-row-1"));
    expect(screen.queryByTestId("trend-expanded-1")).not.toBeInTheDocument();
  });

  it("only expands one row at a time", async () => {
    const user = userEvent.setup();
    mockTrendsReturn.trends = [
      makeTrending({ id: 1, rank: 1 }),
      makeTrending({ id: 2, rank: 2, full_name: "vuejs/vue" }),
    ];
    renderTrends();
    await user.click(screen.getByTestId("trend-row-1"));
    expect(screen.getByTestId("trend-expanded-1")).toBeInTheDocument();
    await user.click(screen.getByTestId("trend-row-2"));
    expect(screen.queryByTestId("trend-expanded-1")).not.toBeInTheDocument();
    expect(screen.getByTestId("trend-expanded-2")).toBeInTheDocument();
  });

  it("closes expanded row via close button", async () => {
    const user = userEvent.setup();
    mockTrendsReturn.trends = [makeTrending()];
    renderTrends();
    await user.click(screen.getByTestId("trend-row-1"));
    expect(screen.getByTestId("trend-expanded-1")).toBeInTheDocument();
    await user.click(screen.getByLabelText("Collapse"));
    expect(screen.queryByTestId("trend-expanded-1")).not.toBeInTheDocument();
  });

  it("renders view mode toggle", () => {
    mockTrendsReturn.trends = [makeTrending()];
    renderTrends();
    expect(screen.getByTestId("view-mode-toggle")).toBeInTheDocument();
    expect(screen.getByLabelText("List")).toBeInTheDocument();
    expect(screen.getByLabelText("Grid")).toBeInTheDocument();
  });

  it("shows grid view when viewMode is grid", () => {
    mockViewMode = "grid";
    mockTrendsReturn.trends = [makeTrending()];
    renderTrends();
    expect(screen.getByTestId("trends-grid")).toBeInTheDocument();
    expect(screen.queryByTestId("trends-table")).not.toBeInTheDocument();
  });

  it("shows list view when viewMode is list", () => {
    mockViewMode = "list";
    mockTrendsReturn.trends = [makeTrending()];
    renderTrends();
    expect(screen.getByTestId("trends-table")).toBeInTheDocument();
    expect(screen.queryByTestId("trends-grid")).not.toBeInTheDocument();
  });

  it("renders trend cards in grid view with rank badge", () => {
    mockViewMode = "grid";
    mockTrendsReturn.trends = [makeTrending()];
    renderTrends();
    expect(screen.getByTestId("trend-card-1")).toBeInTheDocument();
    expect(screen.getByText("#1")).toBeInTheDocument();
  });

  it("calls setViewMode when grid button is clicked", async () => {
    const user = userEvent.setup();
    mockTrendsReturn.trends = [makeTrending()];
    renderTrends();
    await user.click(screen.getByLabelText("Grid"));
    expect(mockSetViewMode).toHaveBeenCalledWith("grid");
  });

  it("renders export dropdown button", () => {
    mockTrendsReturn.trends = [makeTrending()];
    renderTrends();
    expect(screen.getByTestId("trends-export-btn")).toBeInTheDocument();
  });

  // 突破篩選
  it("shows breakouts filter button when signals exist", () => {
    mockTrendsReturn.trends = [makeTrending()];
    mockUseTrendEarlySignals.mockReturnValue({
      signalsByRepoId: { 1: [{ id: 1, signal_type: "breakout", acknowledged: false }] },
      load: signalsLoaded,
      reposWithBreakouts: new Set([1]),
    });
    renderTrends();
    expect(screen.getByTestId("trends-breakouts-filter")).toBeInTheDocument();
    expect(screen.getByText(/Breakouts Only/)).toBeInTheDocument();
  });

  it("hides breakouts filter button when no signals", () => {
    mockTrendsReturn.trends = [makeTrending()];
    renderTrends();
    expect(screen.queryByTestId("trends-breakouts-filter")).not.toBeInTheDocument();
  });

  it("filters trends by breakout repos when filter is active", async () => {
    const user = userEvent.setup();
    mockTrendsReturn.trends = [
      makeTrending({ id: 1, rank: 1, full_name: "facebook/react" }),
      makeTrending({ id: 2, rank: 2, full_name: "vuejs/vue" }),
    ];
    mockUseTrendEarlySignals.mockReturnValue({
      signalsByRepoId: { 1: [{ id: 1, signal_type: "breakout", acknowledged: false }] },
      load: signalsLoaded,
      reposWithBreakouts: new Set([1]),
    });
    renderTrends();
    expect(screen.getByText("facebook/react")).toBeInTheDocument();
    expect(screen.getByText("vuejs/vue")).toBeInTheDocument();
    await user.click(screen.getByTestId("trends-breakouts-filter"));
    // 只剩有突破的 repo
    expect(screen.getByText("facebook/react")).toBeInTheDocument();
    expect(screen.queryByText("vuejs/vue")).not.toBeInTheDocument();
  });

  it.each([
    [
      "could not be read",
      { ready: false, failed: true },
      "Couldn't load breakout signals, so it isn't known which repositories are breaking out.",
    ],
    [
      "were not updated",
      { ready: true, failed: true },
      "Couldn't update breakout signals. Showing what was loaded earlier.",
    ],
  ] as const)(
    "says the breakout signals %s instead of silently dropping the badges and the filter",
    async (_what, state, message) => {
      // 讀不到時徽章與「僅顯示突破」直接不出現，跟「沒有突破」分不出來
      const user = userEvent.setup();
      const retry = vi.fn();
      mockTrendsReturn.trends = [makeTrending()];
      mockUseTrendEarlySignals.mockReturnValue({
        signalsByRepoId: {},
        load: { ...state, inProgress: false, retry },
        reposWithBreakouts: new Set(),
      });
      renderTrends();

      const notice = screen.getByTestId("trends-breakouts-load-error");
      expect(notice).toHaveTextContent(message);
      await user.click(within(notice).getByRole("button", { name: "Retry" }));
      expect(retry).toHaveBeenCalledTimes(1);
    }
  );

  it("does not say anything about breakout signals when they were read", () => {
    mockTrendsReturn.trends = [makeTrending()];
    renderTrends();
    expect(screen.queryByTestId("trends-breakouts-load-error")).not.toBeInTheDocument();
  });

  it.each([
    [
      "are still loading",
      { ready: false, failed: false, inProgress: true },
      // 還不知道哪些在突破：畫骨架、不寫數量，不說「沒有結果」
      () => {
        expect(screen.getByTestId("trends-table-skeleton")).toBeInTheDocument();
        expect(screen.queryByTestId("empty-state")).not.toBeInTheDocument();
      },
      "Breakouts Only",
    ],
    [
      "cannot be read",
      { ready: false, failed: true, inProgress: false },
      // 整句比對：這句是「沒有突破」那句的後半，用子字串比對的話說成沒有突破也會過
      () =>
        expect(screen.getByTestId("trends-breakouts-empty").textContent).toBe(
          "Turn off Breakouts Only to see the whole ranking."
        ),
      "Breakouts Only",
    ],
    [
      "were read and none is breaking out",
      { ready: true, failed: false, inProgress: false },
      // 沒設語言或最低星數：出口是關掉篩選，不建議放寬
      () => {
        expect(screen.getByTestId("trends-breakouts-empty")).toHaveTextContent(
          "None of the repositories in this ranking are breaking out. Turn off Breakouts Only to see the whole ranking."
        );
        expect(screen.queryByText(/loosen/i)).not.toBeInTheDocument();
      },
      "Breakouts Only (0)",
    ],
  ] as const)(
    "keeps Breakouts Only on screen and says what it shows when the signals for a new list %s",
    async (_state, load, checkTable, label) => {
      // 開著篩選、換了語言或最低星數之後換成另一批：篩選鈕若跟著消失，表格停在空的、也關不掉
      const user = userEvent.setup();
      // 有追蹤（排行榜上的就是追蹤清單裡的）：不然空狀態先說「還沒追蹤任何儲存庫」
      mockWatchlistRepos = [{ full_name: "facebook/react" }, { full_name: "vuejs/vue" }];
      mockTrendsReturn.trends = [
        makeTrending({ id: 1, rank: 1, full_name: "facebook/react" }),
        makeTrending({ id: 2, rank: 2, full_name: "vuejs/vue" }),
      ];
      mockUseTrendEarlySignals.mockReturnValue({
        signalsByRepoId: { 1: [{ id: 1, signal_type: "breakout", acknowledged: false }] },
        load: signalsLoaded,
        reposWithBreakouts: new Set([1]),
      });
      const { rerender } = renderTrends();
      await user.click(screen.getByTestId("trends-breakouts-filter"));
      expect(screen.queryByText("vuejs/vue")).not.toBeInTheDocument();

      mockUseTrendEarlySignals.mockReturnValue({
        signalsByRepoId: {},
        load: { ...load, retry: vi.fn() },
        reposWithBreakouts: new Set(),
      });
      rerender(
        <QueryClientProvider client={testQueryClient}>
          <ToastProvider>
            <Trends />
          </ToastProvider>
        </QueryClientProvider>
      );

      checkTable();
      expect(screen.getByTestId("trends-breakouts-filter").textContent).toBe(label);
      await user.click(screen.getByTestId("trends-breakouts-filter"));
      expect(screen.getByText("vuejs/vue")).toBeInTheDocument();
    }
  );

  it("shows card skeletons in the grid view while Breakouts Only waits for the signals of a new list", async () => {
    const user = userEvent.setup();
    mockViewMode = "grid";
    mockWatchlistRepos = [{ full_name: "facebook/react" }];
    mockTrendsReturn.trends = [makeTrending({ id: 1, rank: 1, full_name: "facebook/react" })];
    mockUseTrendEarlySignals.mockReturnValue({
      signalsByRepoId: { 1: [{ id: 1, signal_type: "breakout", acknowledged: false }] },
      load: signalsLoaded,
      reposWithBreakouts: new Set([1]),
    });
    const { rerender } = renderTrends();
    await user.click(screen.getByTestId("trends-breakouts-filter"));

    mockUseTrendEarlySignals.mockReturnValue({
      signalsByRepoId: {},
      load: { ready: false, failed: false, inProgress: true, retry: vi.fn() },
      reposWithBreakouts: new Set(),
    });
    rerender(
      <QueryClientProvider client={testQueryClient}>
        <ToastProvider>
          <Trends />
        </ToastProvider>
      </QueryClientProvider>
    );

    expect(screen.getByTestId("trends-grid-skeleton")).toBeInTheDocument();
    expect(screen.queryByTestId("trends-table-skeleton")).not.toBeInTheDocument();
  });

  it.each([
    ["a language", "Go", null],
    ["a minimum star count", "", 1000],
  ] as const)(
    "also suggests loosening the filters when Breakouts Only finds nothing in a ranking narrowed by %s",
    async (_what, language, minStars) => {
      // 被語言或最低星數篩掉的那些可能有突破：只說「這份排行上」沒有，並提放寬
      const user = userEvent.setup();
      mockWatchlistRepos = [{ full_name: "facebook/react" }];
      mockTrendsReturn.trends = [makeTrending({ id: 1, full_name: "facebook/react" })];
      mockTrendsReturn.languageFilter = language;
      mockTrendsReturn.minStarsFilter = minStars;
      mockUseTrendEarlySignals.mockReturnValue({
        signalsByRepoId: { 1: [{ id: 1, signal_type: "breakout", acknowledged: false }] },
        load: signalsLoaded,
        reposWithBreakouts: new Set([1]),
      });
      const { rerender } = renderTrends();
      await user.click(screen.getByTestId("trends-breakouts-filter"));

      mockUseTrendEarlySignals.mockReturnValue({
        signalsByRepoId: {},
        load: signalsLoaded,
        reposWithBreakouts: new Set(),
      });
      rerender(
        <QueryClientProvider client={testQueryClient}>
          <ToastProvider>
            <Trends />
          </ToastProvider>
        </QueryClientProvider>
      );

      expect(screen.getByTestId("trends-breakouts-empty")).toHaveTextContent(
        "None of the repositories in this ranking are breaking out. Turn off Breakouts Only to see the whole ranking, or loosen language or minimum stars."
      );
    }
  );

  it("does not suggest loosening the minimum stars when it is set to 0, which filters nothing", async () => {
    const user = userEvent.setup();
    mockWatchlistRepos = [{ full_name: "facebook/react" }];
    mockTrendsReturn.trends = [makeTrending({ id: 1, full_name: "facebook/react" })];
    mockTrendsReturn.minStarsFilter = 0;
    mockUseTrendEarlySignals.mockReturnValue({
      signalsByRepoId: { 1: [{ id: 1, signal_type: "breakout", acknowledged: false }] },
      load: signalsLoaded,
      reposWithBreakouts: new Set([1]),
    });
    const { rerender } = renderTrends();
    await user.click(screen.getByTestId("trends-breakouts-filter"));

    mockUseTrendEarlySignals.mockReturnValue({
      signalsByRepoId: {},
      load: signalsLoaded,
      reposWithBreakouts: new Set(),
    });
    rerender(
      <QueryClientProvider client={testQueryClient}>
        <ToastProvider>
          <Trends />
        </ToastProvider>
      </QueryClientProvider>
    );

    expect(screen.getByTestId("trends-breakouts-empty").textContent).toBe(
      "None of the repositories in this ranking are breaking out. Turn off Breakouts Only to see the whole ranking."
    );
  });

  it("shows Retrying… on the breakout notice while the signals are read again", () => {
    mockTrendsReturn.trends = [makeTrending()];
    mockUseTrendEarlySignals.mockReturnValue({
      signalsByRepoId: {},
      load: { ready: false, failed: true, inProgress: true, retry: vi.fn() },
      reposWithBreakouts: new Set(),
    });
    renderTrends();
    expect(
      within(screen.getByTestId("trends-breakouts-load-error")).getByRole("button", {
        name: "Retrying…",
      })
    ).toBeInTheDocument();
  });

  it("does not say anything about breakout signals while they are first being read, and shows the table", () => {
    mockTrendsReturn.trends = [makeTrending({ full_name: "facebook/react" })];
    mockUseTrendEarlySignals.mockReturnValue({
      signalsByRepoId: {},
      load: { ready: false, failed: false, inProgress: true, retry: vi.fn() },
      reposWithBreakouts: new Set(),
    });
    renderTrends();
    expect(screen.queryByTestId("trends-breakouts-load-error")).not.toBeInTheDocument();
    // 沒開「僅顯示突破」：訊號還在讀不影響排行，表格照常畫
    expect(screen.getByText("facebook/react")).toBeInTheDocument();
    expect(screen.queryByTestId("trends-table-skeleton")).not.toBeInTheDocument();
  });

  it("suggests loosening the filters when Breakouts Only is on and no repository matches the language at all", async () => {
    // 開著篩選、換到沒有任何儲存庫的語言：排行是空的，訊號查詢不會發（不會讀到、也不會失敗）。
    // 這時不是「還不知道哪些在突破」，畫骨架會一直轉；原因是語言篩選，照常建議放寬
    const user = userEvent.setup();
    mockWatchlistRepos = [{ full_name: "facebook/react" }];
    mockTrendsReturn.trends = [makeTrending({ id: 1, full_name: "facebook/react" })];
    mockUseTrendEarlySignals.mockReturnValue({
      signalsByRepoId: { 1: [{ id: 1, signal_type: "breakout", acknowledged: false }] },
      load: signalsLoaded,
      reposWithBreakouts: new Set([1]),
    });
    const { rerender } = renderTrends();
    await user.click(screen.getByTestId("trends-breakouts-filter"));

    mockTrendsReturn.trends = [];
    mockUseTrendEarlySignals.mockReturnValue({
      signalsByRepoId: {},
      load: { ready: false, failed: false, inProgress: false, retry: vi.fn() },
      reposWithBreakouts: new Set(),
    });
    rerender(
      <QueryClientProvider client={testQueryClient}>
        <ToastProvider>
          <Trends />
        </ToastProvider>
      </QueryClientProvider>
    );

    expect(screen.queryByTestId("trends-table-skeleton")).not.toBeInTheDocument();
    expect(screen.queryByTestId("trends-breakouts-empty")).not.toBeInTheDocument();
    expect(screen.getByTestId("empty-state")).toHaveTextContent(
      /loosening language or minimum stars/
    );
  });

  // 自動重新整理
  it("renders auto-refresh controls", () => {
    mockTrendsReturn.trends = [makeTrending()];
    renderTrends();
    expect(screen.getByTestId("trends-refresh-controls")).toBeInTheDocument();
    expect(screen.getByTestId("trends-refresh-select")).toBeInTheDocument();
  });

  it("shows Off as default auto-refresh value", () => {
    mockTrendsReturn.trends = [makeTrending()];
    renderTrends();
    const select = screen.getByTestId("trends-refresh-select") as HTMLSelectElement;
    expect(select.value).toBe("false");
  });

  it("changes auto-refresh interval when selected", async () => {
    const user = userEvent.setup();
    mockTrendsReturn.trends = [makeTrending()];
    renderTrends();
    try {
      await user.selectOptions(screen.getByTestId("trends-refresh-select"), "300000");
      // 只驗 select.value 等於在測 React 受控元件——真行為是把 interval 接進
      // useTrends 並持久化到 localStorage，兩者都驗
      expect(useTrendsSpy).toHaveBeenLastCalledWith({ refetchInterval: 300000 });
      expect(localStorage.getItem("starscope_trends_auto_refresh")).toBe("300000");
    } finally {
      localStorage.removeItem("starscope_trends_auto_refresh");
    }
  });

  it("restores the persisted auto-refresh interval on mount", () => {
    localStorage.setItem("starscope_trends_auto_refresh", "900000");
    try {
      mockTrendsReturn.trends = [makeTrending()];
      renderTrends();
      expect(useTrendsSpy).toHaveBeenLastCalledWith({ refetchInterval: 900000 });
    } finally {
      localStorage.removeItem("starscope_trends_auto_refresh");
    }
  });

  it("shows last updated text with time value when auto-refresh is active", async () => {
    const user = userEvent.setup();
    mockTrendsReturn.trends = [makeTrending()];
    mockTrendsReturn.dataUpdatedAt = Date.now();
    renderTrends();
    await user.selectOptions(screen.getByTestId("trends-refresh-select"), "300000");
    const lastUpdated = screen.getByTestId("trends-last-updated");
    expect(lastUpdated).toBeInTheDocument();
    // "Updated" 後面要接時間描述，不能只有 "Updated"
    expect(lastUpdated.textContent).toMatch(/Updated .+/);
  });
});
