import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { Compare } from "../Compare";
import type { ReactNode } from "react";
import type {
  ComparisonChartResponse,
  ComparisonRepoData,
  ChartDataPoint,
  RepoWithSignals,
} from "../../api/types";

// ==================== mock 設定 ====================

const mockRefetch = vi.fn();
type MockLoad = { ready: boolean; failed: boolean; inProgress: boolean; retry: () => void };
let mockComparisonReturn: {
  data: ComparisonChartResponse | undefined;
  /** 沒給的話由 data 推：有資料＝讀到了、沒有＝還沒讀（或查詢沒開） */
  load?: MockLoad;
};

// 記下 useComparison 收到的參數：回傳的圖表資料是假的，送出去的選取與正規化對不對從畫面上看不出來
const useComparisonSpy = vi.hoisted(() => vi.fn());
vi.mock("../../hooks/useComparison", () => ({
  useComparison: (...args: unknown[]) => {
    useComparisonSpy(...args);
    const { data, load } = mockComparisonReturn;
    return {
      data,
      load: load ?? {
        ready: data !== undefined,
        failed: false,
        inProgress: false,
        retry: mockRefetch,
      },
    };
  },
}));

let mockRepos: RepoWithSignals[];
// 追蹤清單這支查詢的狀態：預設是讀到了 mockRepos；個別測試可以換成讀不到或還在讀
let mockReposQueryState: Record<string, unknown> | null;
const mockRefetchRepos = vi.fn();

vi.mock("../../hooks/useReposQuery", () => ({
  useReposQuery: () => ({
    data: mockRepos,
    isLoading: false,
    error: null,
    isError: false,
    isPending: false,
    errorUpdateCount: 0,
    fetchStatus: "idle",
    refetch: mockRefetchRepos,
    ...mockReposQueryState,
  }),
}));

const mockSignalsLoad = vi.hoisted(() => ({
  value: { ready: true, failed: false, inProgress: false, retry: () => undefined } as {
    ready: boolean;
    failed: boolean;
    inProgress: boolean;
    retry: () => void;
  },
}));
vi.mock("../../hooks/useTrendEarlySignals", () => ({
  useTrendEarlySignals: () => ({
    signalsByRepoId: {},
    load: mockSignalsLoad.value,
    reposWithBreakouts: new Set<number>(),
  }),
}));

let mockNavigationState: Record<string, unknown> | null = null;
const mockConsumeNavigationState = vi.fn(() => {
  const state = mockNavigationState;
  mockNavigationState = null;
  return state;
});
vi.mock("../../contexts/NavigationContext", () => ({
  useNavigation: () => ({
    navigateTo: vi.fn(),
    navigationState: mockNavigationState,
    consumeNavigationState: mockConsumeNavigationState,
  }),
}));

vi.mock("../../i18n", async () => {
  // 訊號與沒有線的說明直接取真的 en 文案：手抄一份的話，改了真的文案這裡不會跟著紅
  const real = (
    await vi.importActual<typeof import("../../i18n/translations")>("../../i18n/translations")
  ).translations.en.compare;
  return {
    interpolate: (str: string, vars: Record<string, string | number>) =>
      str.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? "")),
    useI18n: () => ({
      t: {
        common: { goDiscover: "Go to Discover", retry: "Retry", retrying: "Retrying…" },
        failure: { withCause: "{outcome} {cause}", retry: "Try again." },
        watchlist: {
          loadError: "Couldn't load your watchlist.",
          refreshFailed: "Couldn't update your watchlist. Showing what was loaded earlier.",
        },
        compare: {
          signalsLoadFailed: real.signalsLoadFailed,
          signalsRefreshFailed: real.signalsRefreshFailed,
          needMoreRepos:
            "Comparing needs at least 2 tracked repositories (you have {count}). Head to Discover to start tracking.",
          noMatch: "No repositories match your search.",
          skippedArchived:
            "{count} of the selected repositories are archived and were left out of this comparison.",
          title: "Compare",
          subtitle: "Compare star trends across repositories",
          selectRepos: "Select repositories to compare",
          searchPlaceholder: "Search watchlist...",
          minRepos: "Select at least 2 repos",
          maxRepos: "Maximum 5 repos",
          normalize: "Normalize (%)",
          coverageNote: "Only {days} days of snapshots so far — longer ranges show the same chart",
          zeroBaseNote: real.zeroBaseNote,
          noLineNote: real.noLineNote,
          logScale: "Log Scale",
          growthRate: "Growth Rate",
          share: "Share",
          shareCopied: "Copied!",
          metrics: "Metrics",
          noData: "No data available for selected time range",
          chartLoadFailed: "Couldn't load the comparison chart.",
          chartRefreshFailed: "Couldn't update the comparison. Showing what was loaded earlier.",
          download: "Download PNG",
          downloadFailed: "Download failed",
          timeRangeLabels: {
            "7d": "7 days",
            "30d": "30 days",
            "90d": "90 days",
            all: "All time",
          },
          metric: {
            stars: "Stars",
            forks: "Forks",
            issues: "Issues",
          },
          chartType: {
            line: "Line",
            area: "Area",
          },
          export: {
            button: "Export",
            json: "Download JSON",
            csv: "Download CSV",
          },
          columns: {
            repo: "Repository",
            stars: "Stars",
            delta7d: "7d Delta",
            delta30d: "30d Delta",
            velocity: "Velocity",
            acceleration: "Accel",
            trend: "Trend",
          },
          perDay: "/day",
          diff: {
            title: "Summary",
            leader: "Leader",
            fastest: "Fastest Growing",
            mostGained: "Most Gained (7d)",
            gap: "Gap",
            versus: "vs",
            closing: "Closing",
            widening: "Widening",
          },
          trendLabels: { up: "Up", stable: "Stable", down: "Down" },
          correlation: {
            title: "Correlation Matrix",
          },
          presets: {
            title: "Presets",
            saveCurrent: "Save Current",
            namePlaceholder: "Preset name...",
            empty: "No saved presets",
            delete: "Delete",
          },
        },
        trends: {
          breakouts: {
            filter: "Signals Only",
            more: "+{count} more",
            types: {},
          },
        },
      },
    }),
  };
});

// 圖表讀不到時的原因看 level；這裡的測試都在連得上的狀態
vi.mock("../../contexts/AppStatusContext", () => ({
  useAppStatus: () => ({ level: "online", showBanner: false, bannerMessage: null }),
}));
vi.mock("../../components/motion", () => ({
  AnimatedPage: ({ children, className }: { children: ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
  FadeIn: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

vi.mock("../../components/Skeleton", () => ({
  Skeleton: () => <span data-testid="skeleton" />,
}));

type MockLineProps = { dataKey: string; name: string; connectNulls?: boolean };
// 圖拿到的資料、橫軸與每條線讀哪一欄都留在屬性上：對起來才知道畫的是什麼（見 drawn）
vi.mock("recharts", () => ({
  LineChart: ({ data, children }: { data: unknown; children: ReactNode }) => (
    <div data-testid="line-chart" data-rows={JSON.stringify(data)}>
      {children}
    </div>
  ),
  AreaChart: ({ data, children }: { data: unknown; children: ReactNode }) => (
    <div data-testid="area-chart" data-rows={JSON.stringify(data)}>
      {children}
    </div>
  ),
  Line: ({ dataKey, name, connectNulls }: MockLineProps) => (
    <div
      data-testid="chart-line"
      data-key={dataKey}
      data-name={name}
      data-joins-gaps={connectNulls}
    />
  ),
  Area: ({ dataKey, name, connectNulls }: MockLineProps) => (
    <div
      data-testid="chart-area"
      data-key={dataKey}
      data-name={name}
      data-joins-gaps={connectNulls}
    />
  ),
  XAxis: ({ dataKey }: { dataKey: string }) => (
    <div data-testid="chart-x-axis" data-key={dataKey} />
  ),
  YAxis: () => null,
  CartesianGrid: () => null,
  Tooltip: () => null,
  Legend: () => null,
  Brush: () => <div data-testid="chart-brush" />,
  ResponsiveContainer: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

// ==================== 輔助函式 ====================

function makeRepo(overrides: Partial<RepoWithSignals> = {}): RepoWithSignals {
  return {
    id: 1,
    owner: "facebook",
    name: "react",
    full_name: "facebook/react",
    url: "https://github.com/facebook/react",
    description: "A JS library",
    github_id: null,
    language: "JavaScript",
    added_at: "2024-01-01T00:00:00Z",
    updated_at: "2024-01-02T00:00:00Z",
    stars: 200000,
    forks: 50000,
    stars_delta_1d: 20,
    stars_delta_7d: 100,
    stars_delta_30d: 400,
    velocity: 14.3,
    acceleration: 0.5,
    trend: 1,
    forks_delta_7d: null,
    forks_delta_30d: null,
    issues_delta_7d: null,
    issues_delta_30d: null,
    last_fetched: null,
    category_ids: [],
    ...overrides,
  };
}

function makeDataPoint(overrides: Partial<ChartDataPoint> = {}): ChartDataPoint {
  return { date: "2024-01-01", stars: 100, forks: 10, open_issues: 0, ...overrides };
}

function makeComparisonRepo(overrides: Partial<ComparisonRepoData> = {}): ComparisonRepoData {
  return {
    repo_id: 1,
    repo_name: "facebook/react",
    color: "#2563eb",
    data_points: [makeDataPoint(), makeDataPoint({ date: "2024-01-02", stars: 110, forks: 12 })],
    current_stars: 200000,
    velocity: 14.3,
    acceleration: 0.5,
    trend: 1,
    stars_delta_7d: 100,
    stars_delta_30d: 400,
    issues_delta_7d: null,
    issues_delta_30d: null,
    ...overrides,
  };
}

/** 選了哪些，三個地方各看一次：畫面上標成已選的、拿去讀圖表的、存起來下次打開用的 */
function selection() {
  return {
    shown: screen.queryAllByText("×").map((mark) => mark.closest("button")?.title),
    sent: useComparisonSpy.mock.lastCall?.[0] as unknown,
    saved: JSON.parse(localStorage.getItem("starscope-compare-repos") ?? "null") as unknown,
  };
}

/** 圖上畫的東西：橫軸由左到右、每條線的名稱與那幾天的值（沒有值是 null）、沒有值的那天線是不是連過去 */
function drawn(kind: "line" | "area") {
  const chart = screen.getByTestId(`${kind}-chart`);
  const rows = JSON.parse(chart.dataset.rows ?? "[]") as Record<string, unknown>[];
  const along = ({ dataset }: HTMLElement) => rows.map((row) => row[dataset.key ?? ""] ?? null);
  const lines = within(chart).getAllByTestId(`chart-${kind}`);
  return {
    axis: along(within(chart).getByTestId("chart-x-axis")),
    lines: lines.map((line) => [line.dataset.name, along(line)]),
    joinsGaps: lines.every((line) => line.dataset.joinsGaps === "true"),
  };
}

// ==================== 測試 ====================

// 每條都從這裡開始：追蹤清單讀到了三個、一個都還沒選、圖還沒讀
beforeEach(() => {
  vi.clearAllMocks();
  mockRepos = [
    makeRepo({ id: 1, full_name: "facebook/react" }),
    makeRepo({ id: 2, full_name: "vuejs/vue" }),
    makeRepo({ id: 3, full_name: "angular/angular" }),
  ];
  mockReposQueryState = null;
  mockNavigationState = null;
  mockComparisonReturn = { data: undefined };
  localStorage.removeItem("starscope-compare-repos");
});

describe("Compare", () => {
  it("renders page title and subtitle", () => {
    render(<Compare />);
    expect(screen.getByTestId("page-title")).toHaveTextContent("Compare");
    expect(screen.getByText("Compare star trends across repositories")).toBeInTheDocument();
  });

  it("renders RepoSelector with repos", () => {
    render(<Compare />);
    expect(screen.getByText("Select repositories to compare")).toBeInTheDocument();
    expect(screen.getByText("facebook/react")).toBeInTheDocument();
    expect(screen.getByText("vuejs/vue")).toBeInTheDocument();
  });

  it("shows min-repos hint when < 2 selected", () => {
    render(<Compare />);
    expect(screen.getByText("Select at least 2 repos")).toBeInTheDocument();
  });

  it("does not show chart controls when < 2 repos selected", () => {
    render(<Compare />);
    expect(screen.queryByText("30 days")).not.toBeInTheDocument();
    expect(screen.queryByText("Normalize (%)")).not.toBeInTheDocument();
  });

  it("shows loading skeleton while chart is loading", () => {
    localStorage.setItem("starscope-compare-repos", JSON.stringify([1, 2]));
    mockComparisonReturn = {
      data: undefined,
      load: { ready: false, failed: false, inProgress: true, retry: mockRefetch },
    };
    render(<Compare />);
    expect(screen.getByTestId("skeleton")).toBeInTheDocument();
  });

  it("renders chart when data is available", () => {
    localStorage.setItem("starscope-compare-repos", JSON.stringify([1, 2]));
    mockComparisonReturn = {
      data: {
        repos: [
          makeComparisonRepo({ repo_id: 1, repo_name: "facebook/react" }),
          makeComparisonRepo({ repo_id: 2, repo_name: "vuejs/vue", color: "#dc2626" }),
        ],
        time_range: "30d",
        skipped_archived: [],
        has_earlier_data: false,
      },
    };
    render(<Compare />);
    expect(screen.getByTestId("line-chart")).toBeInTheDocument();
  });

  it("says when an archived member was left out", async () => {
    // 後端刻意回報而不是整批 404；前端丟掉的話，使用者只看到圖表少一條線
    localStorage.setItem("starscope-compare-repos", JSON.stringify([1, 2, 3]));
    mockComparisonReturn = {
      data: {
        repos: [makeComparisonRepo({ repo_id: 1, repo_name: "facebook/react" })],
        time_range: "30d",
        skipped_archived: [3],
        has_earlier_data: false,
      },
    };
    render(<Compare />);
    expect(screen.getByTestId("compare-skipped-archived")).toBeInTheDocument();
  });

  it("renders MetricsTable below chart", () => {
    localStorage.setItem("starscope-compare-repos", JSON.stringify([1, 2]));
    mockComparisonReturn = {
      data: {
        repos: [
          makeComparisonRepo({ repo_id: 1, repo_name: "facebook/react" }),
          makeComparisonRepo({ repo_id: 2, repo_name: "vuejs/vue", color: "#dc2626" }),
        ],
        time_range: "30d",
        skipped_archived: [],
        has_earlier_data: false,
      },
    };
    render(<Compare />);
    expect(screen.getByText("Metrics")).toBeInTheDocument();
  });

  it("says the chart could not be loaded, with a retry button, on API error", async () => {
    localStorage.setItem("starscope-compare-repos", JSON.stringify([1, 2]));
    mockComparisonReturn = {
      data: undefined,
      load: { ready: false, failed: true, inProgress: false, retry: mockRefetch },
    };
    render(<Compare />);

    const error = screen.getByTestId("compare-chart-load-error");
    expect(error).toHaveTextContent("Couldn't load the comparison chart. Try again.");
    expect(screen.queryByTestId("skeleton")).toBeNull();

    await userEvent.click(within(error).getByRole("button", { name: "Retry" }));
    expect(mockRefetch).toHaveBeenCalledTimes(1);
  });

  it("keeps the chart and says it was not updated when a reload failed", () => {
    localStorage.setItem("starscope-compare-repos", JSON.stringify([1, 2]));
    mockComparisonReturn = {
      data: {
        repos: [
          makeComparisonRepo({ repo_id: 1, repo_name: "facebook/react" }),
          makeComparisonRepo({ repo_id: 2, repo_name: "vuejs/vue" }),
        ],
        time_range: "30d",
        skipped_archived: [],
        has_earlier_data: false,
      },
      load: { ready: true, failed: true, inProgress: false, retry: mockRefetch },
    };
    render(<Compare />);

    expect(screen.getByTestId("line-chart")).toBeInTheDocument();
    expect(screen.getByTestId("compare-chart-refresh-failed")).toHaveTextContent(
      "Couldn't update the comparison. Showing what was loaded earlier."
    );
  });

  it("shows time range buttons when >= 2 repos selected", () => {
    localStorage.setItem("starscope-compare-repos", JSON.stringify([1, 2]));
    mockComparisonReturn = { data: undefined };
    render(<Compare />);
    expect(screen.getByText("7 days")).toBeInTheDocument();
    expect(screen.getByText("30 days")).toBeInTheDocument();
    expect(screen.getByText("90 days")).toBeInTheDocument();
    expect(screen.getByText("All time")).toBeInTheDocument();
  });

  it("shows normalize checkbox when >= 2 repos selected", () => {
    localStorage.setItem("starscope-compare-repos", JSON.stringify([1, 2]));
    mockComparisonReturn = { data: undefined };
    render(<Compare />);
    expect(screen.getByText("Normalize (%)")).toBeInTheDocument();
  });

  it("adds a repo to the selection on a press, and takes only that one out on the next", async () => {
    render(<Compare />);
    await userEvent.click(screen.getByText("facebook/react"));
    await userEvent.click(screen.getByText("vuejs/vue"));
    expect(selection()).toEqual({
      shown: ["facebook/react", "vuejs/vue"],
      sent: [1, 2],
      saved: [1, 2],
    });

    await userEvent.click(screen.getByText("facebook/react"));
    expect(selection()).toEqual({ shown: ["vuejs/vue"], sent: [2], saved: [2] });
  });

  it("shows noData message when chart data is empty", () => {
    localStorage.setItem("starscope-compare-repos", JSON.stringify([1, 2]));
    mockComparisonReturn = {
      data: { repos: [], time_range: "30d", skipped_archived: [], has_earlier_data: false },
    };
    render(<Compare />);
    expect(screen.getByText("No data available for selected time range")).toBeInTheDocument();
  });

  it("shows metric toggle (Stars/Forks) when >= 2 repos selected", () => {
    localStorage.setItem("starscope-compare-repos", JSON.stringify([1, 2]));
    mockComparisonReturn = { data: undefined };
    render(<Compare />);
    expect(screen.getByTestId("compare-metric-toggle")).toBeInTheDocument();
    expect(screen.getByText("Stars")).toBeInTheDocument();
    expect(screen.getByText("Forks")).toBeInTheDocument();
  });

  it("shows chart type toggle (Line/Area) when >= 2 repos selected", () => {
    localStorage.setItem("starscope-compare-repos", JSON.stringify([1, 2]));
    mockComparisonReturn = { data: undefined };
    render(<Compare />);
    expect(screen.getByTestId("compare-chart-type-toggle")).toBeInTheDocument();
    expect(screen.getByText("Line")).toBeInTheDocument();
    expect(screen.getByText("Area")).toBeInTheDocument();
  });

  it("switches to area chart when Area button clicked", async () => {
    localStorage.setItem("starscope-compare-repos", JSON.stringify([1, 2]));
    mockComparisonReturn = {
      data: {
        repos: [
          makeComparisonRepo({ repo_id: 1, repo_name: "facebook/react" }),
          makeComparisonRepo({ repo_id: 2, repo_name: "vuejs/vue", color: "#dc2626" }),
        ],
        time_range: "30d",
        skipped_archived: [],
        has_earlier_data: false,
      },
    };
    render(<Compare />);
    expect(screen.getByTestId("line-chart")).toBeInTheDocument();

    await userEvent.click(screen.getByText("Area"));
    expect(screen.getByTestId("area-chart")).toBeInTheDocument();
    expect(screen.queryByTestId("line-chart")).not.toBeInTheDocument();
  });

  it("shows download button when >= 2 repos selected", () => {
    localStorage.setItem("starscope-compare-repos", JSON.stringify([1, 2]));
    mockComparisonReturn = { data: undefined };
    render(<Compare />);
    expect(screen.getByTestId("compare-download-btn")).toBeInTheDocument();
  });

  function renderWithComparison(selected: number[], signals: typeof mockSignalsLoad.value) {
    localStorage.setItem("starscope-compare-repos", JSON.stringify(selected));
    mockComparisonReturn = {
      data: {
        repos: [
          makeComparisonRepo({ repo_id: 1, repo_name: "facebook/react" }),
          makeComparisonRepo({ repo_id: 2, repo_name: "vuejs/vue", color: "#dc2626" }),
        ].filter((r) => selected.includes(r.repo_id)),
        time_range: "30d",
        skipped_archived: [],
        has_earlier_data: false,
      },
    };
    mockSignalsLoad.value = signals;
    return render(<Compare />);
  }
  const signalsLoaded = { ready: true, failed: false, inProgress: false, retry: () => undefined };

  it.each([
    [
      "could not be read",
      { ready: false, failed: true },
      "Couldn't load signals, so the signal labels next to repository names may be missing.",
    ],
    [
      "were not updated",
      { ready: true, failed: true },
      "Couldn't update signals. Showing what was loaded earlier.",
    ],
  ] as const)(
    "says the signals %s above the metrics, and retries them, instead of silently dropping the badges",
    async (_what, state, message) => {
      const user = userEvent.setup();
      const retry = vi.fn();
      try {
        renderWithComparison([1, 2], { ...state, inProgress: false, retry });
        const notice = screen.getByTestId("compare-signals-load-error");
        expect(notice).toHaveTextContent(message);
        await user.click(within(notice).getByRole("button", { name: "Retry" }));
        expect(retry).toHaveBeenCalledTimes(1);
        // 圖表已經讀到了，不跟著重讀
        expect(mockRefetch).not.toHaveBeenCalled();
      } finally {
        mockSignalsLoad.value = signalsLoaded;
      }
    }
  );

  it("shows Retrying… on the signals notice while the signals are read again", () => {
    try {
      renderWithComparison([1, 2], {
        ready: false,
        failed: true,
        inProgress: true,
        retry: vi.fn(),
      });
      expect(
        within(screen.getByTestId("compare-signals-load-error")).getByRole("button", {
          name: "Retrying…",
        })
      ).toBeInTheDocument();
    } finally {
      mockSignalsLoad.value = signalsLoaded;
    }
  });

  it.each([
    [
      "while the signals are first being read",
      [1, 2],
      { ready: false, failed: false, inProgress: true },
    ],
    // 只選一個時沒有指標表、也沒有徽章可缺
    ["when only one repository is picked", [1], { ready: false, failed: true, inProgress: false }],
  ] as const)("does not say anything about signals %s", (_when, selected, state) => {
    try {
      renderWithComparison([...selected], { ...state, retry: vi.fn() });
      expect(screen.queryByTestId("compare-signals-load-error")).not.toBeInTheDocument();
    } finally {
      mockSignalsLoad.value = signalsLoaded;
    }
  });

  it("renders DiffSummaryPanel when data is available", () => {
    localStorage.setItem("starscope-compare-repos", JSON.stringify([1, 2]));
    mockComparisonReturn = {
      data: {
        repos: [
          makeComparisonRepo({ repo_id: 1, repo_name: "facebook/react" }),
          makeComparisonRepo({ repo_id: 2, repo_name: "vuejs/vue", color: "#dc2626" }),
        ],
        time_range: "30d",
        skipped_archived: [],
        has_earlier_data: false,
      },
    };
    render(<Compare />);
    expect(screen.getByTestId("diff-summary-panel")).toBeInTheDocument();
    expect(screen.getByText("Summary")).toBeInTheDocument();
  });

  it("consumes preselectedIds from NavigationContext on mount", () => {
    mockNavigationState = { preselectedIds: [2, 3] };
    render(<Compare />);
    expect(mockConsumeNavigationState).toHaveBeenCalled();
    expect(selection()).toEqual({
      shown: ["vuejs/vue", "angular/angular"],
      sent: [2, 3],
      saved: [2, 3],
    });
  });

  it("caps localStorage repo ids to MAX_COMPARE_REPOS", () => {
    // 先放 7 個 id，留下前 5 個
    localStorage.setItem("starscope-compare-repos", JSON.stringify([1, 2, 3, 4, 5, 6, 7]));
    mockRepos = Array.from({ length: 7 }, (_, i) =>
      makeRepo({ id: i + 1, full_name: `org/repo-${i + 1}` })
    );
    render(<Compare />);
    expect(selection()).toMatchObject({
      shown: ["org/repo-1", "org/repo-2", "org/repo-3", "org/repo-4", "org/repo-5"],
      sent: [1, 2, 3, 4, 5],
    });
  });

  it("caps preselectedIds from NavigationContext to MAX_COMPARE_REPOS", () => {
    // localStorage 已有 3 個，導覽再帶 4 個進來（其中一個本來就選了）：原本選的留著，補到 5 個
    localStorage.setItem("starscope-compare-repos", JSON.stringify([1, 2, 3]));
    mockNavigationState = { preselectedIds: [3, 5, 6, 7] };
    mockRepos = Array.from({ length: 7 }, (_, i) =>
      makeRepo({ id: i + 1, full_name: `org/repo-${i + 1}` })
    );
    render(<Compare />);
    expect(selection()).toEqual({
      shown: ["org/repo-1", "org/repo-2", "org/repo-3", "org/repo-5", "org/repo-6"],
      sent: [1, 2, 3, 5, 6],
      saved: [1, 2, 3, 5, 6],
    });
  });

  it("handles corrupted localStorage gracefully", () => {
    localStorage.setItem("starscope-compare-repos", "not-valid-json!!!");
    render(<Compare />);
    expect(screen.getByText("Select at least 2 repos")).toBeInTheDocument();
  });

  it.each([
    ["a JSON string", JSON.stringify("1,2")],
    ["an object", JSON.stringify({ 0: 1, length: 1 })],
    ["null", "null"],
  ])("starts with nothing selected when the saved selection is %s, not a list", (_kind, saved) => {
    localStorage.setItem("starscope-compare-repos", saved);
    render(<Compare />);
    expect(screen.getByText("Select at least 2 repos")).toBeInTheDocument();
    expect(useComparisonSpy.mock.calls[0][0]).toEqual([]);
  });

  it("keeps only the numbers of a saved selection that has other things in it", () => {
    // 追蹤清單還沒讀到，就會先拿存下的選取去讀圖表：從 localStorage 取出時就要拿掉不是數字的，
    // 而且先拿掉再截到 5 個，不能讓它們占掉名額
    localStorage.setItem(
      "starscope-compare-repos",
      JSON.stringify(["1", null, { id: 2 }, "4", [5], 1, 2])
    );
    render(<Compare />);
    expect(useComparisonSpy.mock.calls[0][0]).toEqual([1, 2]);
  });

  it("prunes all selectedIds when watchlist becomes empty", () => {
    localStorage.setItem("starscope-compare-repos", JSON.stringify([1, 2]));
    mockRepos = [];
    render(<Compare />);

    expect(selection()).toEqual({ shown: [], sent: [], saved: [] });
  });

  it("prunes orphan selectedIds when repos change", () => {
    // 先放的 id 裡，999 不在 mockRepos
    localStorage.setItem("starscope-compare-repos", JSON.stringify([1, 2, 999]));
    render(<Compare />);

    expect(selection()).toEqual({
      shown: ["facebook/react", "vuejs/vue"],
      sent: [1, 2],
      saved: [1, 2],
    });
  });

  it("draws the picked metric of each repo by date, as lines and as areas", async () => {
    localStorage.setItem("starscope-compare-repos", JSON.stringify([1, 2]));
    // 排在後面的 repo 資料開始得比較早（照出現的順序排的話日期會亂），中間有一天沒有 forks
    const dates = ["2024-01-01", "2024-01-02", "2024-01-03"];
    mockComparisonReturn = {
      data: {
        repos: [
          makeComparisonRepo({
            repo_id: 1,
            repo_name: "facebook/react",
            data_points: [
              { date: dates[1], stars: 100, forks: 10, open_issues: 50 },
              { date: dates[2], stars: 110, forks: 12, open_issues: 55 },
            ],
          }),
          makeComparisonRepo({
            repo_id: 2,
            repo_name: "vuejs/vue",
            color: "#dc2626",
            data_points: [
              { date: dates[0], stars: 200, forks: 20, open_issues: 30 },
              { date: dates[1], stars: 210, forks: null, open_issues: 35 },
              { date: dates[2], stars: 230, forks: 24, open_issues: 31 },
            ],
          }),
        ],
        time_range: "30d",
        skipped_archived: [],
        has_earlier_data: false,
      },
    };
    render(<Compare />);
    const metrics = within(screen.getByTestId("compare-metric-toggle"));

    // 星數是預設值：放最後才看得出按了有沒有換回來
    for (const [metric, react, vue] of [
      ["Issues", [null, 50, 55], [30, 35, 31]],
      ["Forks", [null, 10, 12], [20, null, 24]],
      ["Stars", [null, 100, 110], [200, 210, 230]],
    ] as const) {
      await userEvent.click(metrics.getByRole("button", { name: metric }));
      expect(metrics.getByRole("button", { pressed: true })).toHaveTextContent(metric);

      const lines = [
        ["facebook/react", react],
        ["vuejs/vue", vue],
      ];
      const expected = { axis: dates, lines, joinsGaps: true };
      await userEvent.click(screen.getByRole("button", { name: "Area" }));
      expect(drawn("area")).toEqual(expected);
      await userEvent.click(screen.getByRole("button", { name: "Line" }));
      expect(drawn("line")).toEqual(expected);
    }
  });
});

describe("Compare — 正規化與涵蓋天數", () => {
  // 這頁的副標寫的是「比較…趨勢」，而趨勢是形狀。不正規化時兩個規模差 6 倍的
  // repo 只會畫出兩條平行水平線——實測資料線垂直跨度 0px 與 0.2px（繪圖區 289px）。
  it("正規化預設開啟——否則第一眼看到的是兩條平線", () => {
    render(<Compare />);

    const lastCall = useComparisonSpy.mock.calls[useComparisonSpy.mock.calls.length - 1];
    expect(lastCall?.[2]).toBe(true);
  });

  it("勾選框預設是勾的，跟實際送出的參數一致；取消勾選就改送沒有正規化的", async () => {
    mockComparisonReturn = {
      data: {
        repos: [makeComparisonRepo(), makeComparisonRepo({ repo_id: 2 })],
        skipped_archived: [],
        has_earlier_data: false,
        time_range: "30d" as const,
      },
    };
    localStorage.setItem("starscope-compare-repos", JSON.stringify([1, 2]));
    render(<Compare />);

    const normalize = screen.getByLabelText(/Normalize/);
    const sent = () => useComparisonSpy.mock.lastCall?.[2] as unknown;
    expect(normalize).toBeChecked();
    expect(sent()).toBe(true);

    await userEvent.click(normalize);
    expect(normalize).not.toBeChecked();
    expect(sent()).toBe(false);
  });

  it("資料涵蓋天數少於選定範圍時說出來，而不是停用按鈕", () => {
    // 資料點只有 2024-01-01 與 01-02 兩天，而預設範圍是 30 天
    mockComparisonReturn = {
      data: {
        repos: [makeComparisonRepo(), makeComparisonRepo({ repo_id: 2 })],
        skipped_archived: [],
        has_earlier_data: false,
        time_range: "30d" as const,
      },
    };
    localStorage.setItem("starscope-compare-repos", JSON.stringify([1, 2]));
    render(<Compare />);

    expect(screen.getByText(/Only 2 days of snapshots/)).toBeInTheDocument();
    for (const name of ["7 days", "30 days", "90 days", "All time"]) {
      const range = screen.getByRole("button", { name });
      expect(range).toBeEnabled();
      expect(range).not.toHaveAttribute("aria-disabled", "true");
    }
  });
});

describe("Compare — 涵蓋天數提示只在需要時出現", () => {
  const withSpan = (days: number) => {
    const points = Array.from({ length: days }, (_, i) =>
      makeDataPoint({ date: `2024-01-${String(i + 1).padStart(2, "0")}`, stars: 100 + i })
    );
    mockComparisonReturn = {
      data: {
        repos: [
          makeComparisonRepo({ data_points: points }),
          makeComparisonRepo({ repo_id: 2, data_points: points }),
        ],
        skipped_archived: [],
        has_earlier_data: false,
        time_range: "30d" as const,
      },
    };
    localStorage.setItem("starscope-compare-repos", JSON.stringify([1, 2]));
  };

  it("資料涵蓋滿選定範圍時不提示", async () => {
    const user = userEvent.setup();
    withSpan(10);
    render(<Compare />);
    // 切到 7 天：10 天的資料涵蓋得住，不該提示
    await user.click(screen.getByText("7 days"));

    expect(screen.queryByText(/days of snapshots/)).not.toBeInTheDocument();
  });

  it("選「全部」時永遠不提示——「全部」不可能涵蓋不足", async () => {
    const user = userEvent.setup();
    withSpan(2);
    render(<Compare />);
    await user.click(screen.getByText("All time"));

    expect(screen.queryByText(/days of snapshots/)).not.toBeInTheDocument();
  });
});

describe("Compare — 算不出百分比時說明原因", () => {
  // 正規化算 (現值-基期)/基期，基期為 0 就算不出來，後端回 null，
  // Recharts 整條線都不畫——圖例還列著它，看起來像圖表壞了。
  // 真實資料裡就有兩個追蹤中的 repo 的 open_issues 是 0。
  const withNullMetric = () => {
    mockComparisonReturn = {
      data: {
        repos: [
          makeComparisonRepo({
            repo_id: 1,
            repo_name: "deepseek-ai/deepseek-harness",
            data_points: [
              makeDataPoint({ open_issues: null }),
              makeDataPoint({ date: "2024-01-02", open_issues: null }),
            ],
          }),
          makeComparisonRepo({
            repo_id: 2,
            repo_name: "rapid7/metasploit-framework",
            data_points: [
              makeDataPoint({ open_issues: 0 }),
              makeDataPoint({ date: "2024-01-02", open_issues: 20 }),
            ],
          }),
        ],
        skipped_archived: [],
        has_earlier_data: false,
        time_range: "30d" as const,
      },
    };
    localStorage.setItem("starscope-compare-repos", JSON.stringify([1, 2]));
  };

  it("點名那個沒有線的 repo，而不是讓它無聲消失", async () => {
    const user = userEvent.setup();
    withNullMetric();
    render(<Compare />);
    await user.click(screen.getByText("Issues"));

    // 期初是 0，或這段期間只有回填的列（沒有 fork 與 issue 數）：前端看到的都是整條空值，兩種都說
    expect(
      screen.getByText(/deepseek-ai\/deepseek-harness started at 0 or had no data in this range/)
    ).toBeInTheDocument();
  });

  it("關掉正規化就不提示——那句話只在算百分比時成立", async () => {
    const user = userEvent.setup();
    withNullMetric();
    render(<Compare />);
    await user.click(screen.getByText("Issues"));
    expect(screen.getByText(/started at 0/)).toBeInTheDocument();

    await user.click(screen.getByLabelText(/Normalize/));

    expect(screen.queryByText(/started at 0/)).not.toBeInTheDocument();
  });

  it("換到有值的指標時就不提示", async () => {
    withNullMetric();
    render(<Compare />);
    // 預設是星數，那個 repo 的星數算得出來

    expect(screen.queryByText(/started at 0/)).not.toBeInTheDocument();
  });
});

describe("Compare when the watchlist cannot be read", () => {
  beforeEach(() => {
    mockRepos = [];
  });

  it("says the watchlist failed to load instead of saying 0 repositories are tracked", () => {
    // 讀不到時說「對比需要至少 2 個追蹤中的儲存庫（目前 0 個）」再給一顆去探索的按鈕，等於叫使用者從頭來過
    mockReposQueryState = { data: undefined, isError: true, errorUpdateCount: 1 };
    render(<Compare />);

    expect(screen.getByTestId("compare-repos-load-error")).toHaveTextContent(
      "Couldn't load your watchlist."
    );
    expect(screen.queryByTestId("compare-need-repos")).not.toBeInTheDocument();
    // 也不留著載入中的骨架：讀取已經有結果了（失敗），不是還在讀
    expect(screen.queryByTestId("skeleton")).not.toBeInTheDocument();
  });

  it("loads the watchlist again when retry is pressed", async () => {
    const user = userEvent.setup();
    mockReposQueryState = { data: undefined, isError: true, errorUpdateCount: 1 };
    render(<Compare />);

    await user.click(screen.getByRole("button", { name: "Retry" }));

    expect(mockRefetchRepos).toHaveBeenCalledTimes(1);
  });

  it("does not say 0 repositories are tracked while the watchlist is still loading", () => {
    mockReposQueryState = { data: undefined, isPending: true, fetchStatus: "fetching" };
    render(<Compare />);

    expect(screen.queryByTestId("compare-need-repos")).not.toBeInTheDocument();
    expect(screen.queryByTestId("compare-repos-load-error")).not.toBeInTheDocument();
    expect(screen.getByTestId("skeleton")).toBeInTheDocument();
  });

  it("still says so when the watchlist was read and really has fewer than 2 repositories", () => {
    render(<Compare />);

    expect(screen.getByTestId("compare-need-repos")).toBeInTheDocument();
  });

  it("keeps the repositories to pick from and says the watchlist was not updated when reading it again fails", () => {
    mockRepos = [
      makeRepo({ id: 1, full_name: "facebook/react" }),
      makeRepo({ id: 2, full_name: "vuejs/vue" }),
    ];
    mockReposQueryState = { isError: true, errorUpdateCount: 1 };
    render(<Compare />);

    expect(screen.getByTestId("compare-repos-load-error")).toHaveTextContent(
      "Couldn't update your watchlist. Showing what was loaded earlier."
    );
    expect(screen.getByText("facebook/react")).toBeInTheDocument();
  });
});

describe("Compare — 下載失敗只留在當時那張圖旁邊", () => {
  const comparison = (runnerStars: number): ComparisonChartResponse => ({
    repos: [
      makeComparisonRepo({ repo_id: 1, repo_name: "facebook/react" }),
      makeComparisonRepo({
        repo_id: 2,
        repo_name: "vuejs/vue",
        color: "#dc2626",
        current_stars: runnerStars,
      }),
    ],
    time_range: "30d",
    skipped_archived: [],
    has_earlier_data: false,
  });
  const downloadFailure = () => {
    const wrapper = screen.getByTestId("compare-download-btn").parentElement;
    if (!wrapper) throw new Error("the download button has no wrapper");
    return within(wrapper).queryByRole("alert");
  };

  beforeEach(() => {
    localStorage.setItem("starscope-compare-repos", JSON.stringify([1, 2]));
    mockComparisonReturn = { data: comparison(180000) };
  });

  // 這裡的 recharts 是假的、圖區裡沒有 svg：按下載一定失敗
  async function failDownload() {
    const view = render(<Compare />);
    await userEvent.click(screen.getByTestId("compare-download-btn"));
    expect(downloadFailure()).toHaveTextContent("Download failed");
    return view;
  }

  it.each([
    ["switching to the area chart", () => undefined, "Area"],
    ["switching the metric", () => undefined, "Forks"],
    [
      "going back to a range read before (its data comes straight from the cache)",
      () => {
        mockComparisonReturn = { data: comparison(170000) };
      },
      "7 days",
    ],
  ])("drops the failure after %s", async (_, beforeClick, button) => {
    await failDownload();

    beforeClick();
    await userEvent.click(screen.getByRole("button", { name: button }));

    expect(downloadFailure()).toBeNull();
  });

  it("keeps the failure when the page draws the same chart again", async () => {
    // 追蹤清單重讀（例如背景同步）時整頁重畫，圖沒有變
    const { rerender } = await failDownload();

    mockRepos = [...mockRepos];
    rerender(<Compare />);

    expect(downloadFailure()).toHaveTextContent("Download failed");
  });
});
