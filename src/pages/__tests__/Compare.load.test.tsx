/**
 * 比較頁的圖表接真的 useComparison：讀取狀態怎麼上畫面（第一次讀不到、重試中、有圖之後重讀失敗）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { Compare } from "../Compare";
import type {
  ComparisonChartResponse,
  ComparisonRepoData,
  RepoWithSignals,
} from "../../api/client";
import { getComparisonChart } from "../../api/client";
import { queryKeys } from "../../lib/react-query";
import { STORAGE_KEYS } from "../../constants/storage";
import { interpolate } from "../../i18n";
import { translations } from "../../i18n/translations";

vi.mock("../../api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../api/client")>()),
  getComparisonChart: vi.fn(),
}));

const repo = (id: number, full_name: string) =>
  ({
    id,
    owner: full_name.split("/")[0],
    name: full_name.split("/")[1],
    full_name,
    url: `https://github.com/${full_name}`,
    description: null,
    github_id: null,
    language: null,
    added_at: "2024-01-01T00:00:00Z",
    updated_at: "2024-01-02T00:00:00Z",
    stars: 100,
    forks: 1,
    stars_delta_1d: null,
    stars_delta_7d: null,
    stars_delta_30d: null,
    velocity: null,
    acceleration: null,
    trend: null,
    forks_delta_7d: null,
    forks_delta_30d: null,
    issues_delta_7d: null,
    issues_delta_30d: null,
    last_fetched: null,
    category_ids: [],
  }) as RepoWithSignals;

const repos = [repo(1, "facebook/react"), repo(2, "vuejs/vue"), repo(3, "angular/angular")];
vi.mock("../../hooks/useReposQuery", () => ({
  useReposQuery: () => ({
    data: repos,
    isLoading: false,
    error: null,
    isError: false,
    isPending: false,
    errorUpdateCount: 0,
    fetchStatus: "idle",
    refetch: vi.fn(),
  }),
}));
vi.mock("../../hooks/useTrendEarlySignals", () => ({
  useTrendEarlySignals: () => ({
    signalsByRepoId: {},
    load: { ready: true, failed: false, inProgress: false, retry: () => undefined },
    reposWithBreakouts: new Set(),
  }),
}));
vi.mock("../../contexts/NavigationContext", () => ({
  useNavigation: () => ({
    navigateTo: vi.fn(),
    navigationState: null,
    consumeNavigationState: () => null,
  }),
}));
let mockLevel: "online" | "offline" | "sidecar-down" = "online";
vi.mock("../../contexts/AppStatusContext", () => ({
  useAppStatus: () => ({
    level: mockLevel,
    showBanner: false,
    bannerMessage: null,
  }),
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
vi.mock("recharts", () => ({
  LineChart: ({ children }: { children: ReactNode }) => (
    <div data-testid="line-chart">{children}</div>
  ),
  AreaChart: ({ children }: { children: ReactNode }) => (
    <div data-testid="area-chart">{children}</div>
  ),
  Line: () => <div data-testid="chart-line" />,
  Area: () => <div data-testid="chart-area" />,
  XAxis: () => null,
  YAxis: () => null,
  CartesianGrid: () => null,
  Tooltip: () => null,
  Legend: () => null,
  Brush: () => null,
  ResponsiveContainer: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

const t = translations.en;

function comparisonRepo(repo_id: number, repo_name: string): ComparisonRepoData {
  return {
    repo_id,
    repo_name,
    color: "#2563eb",
    data_points: [
      { date: "2024-01-01", stars: 100, forks: 1, open_issues: 0 },
      { date: "2024-01-02", stars: 110, forks: 1, open_issues: 0 },
    ],
    current_stars: 110,
    velocity: null,
    acceleration: null,
    trend: null,
    stars_delta_7d: null,
    stars_delta_30d: null,
    issues_delta_7d: null,
    issues_delta_30d: null,
  };
}

const chart: ComparisonChartResponse = {
  repos: [comparisonRepo(1, "facebook/react"), comparisonRepo(2, "vuejs/vue")],
  time_range: "30d",
  skipped_archived: [],
  has_earlier_data: false,
};

const loadFailed = interpolate(t.failure.withCause, {
  outcome: t.compare.chartLoadFailed,
  cause: t.failure.retry,
});

function renderCompare() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <Compare />
    </QueryClientProvider>
  );
  return client;
}

describe("Compare chart loading", () => {
  beforeEach(() => {
    vi.mocked(getComparisonChart).mockReset();
    mockLevel = "online";
    localStorage.setItem(STORAGE_KEYS.COMPARE_REPOS, JSON.stringify([1, 2]));
  });
  afterEach(() => {
    onlineManager.setOnline(true);
  });

  describe("the PNG download", () => {
    // 圖還沒在畫面上時（骨架、讀不到、沒有資料）沒有東西可存：按鈕標成不能按，按了也不能冒出「下載失敗」。
    // 按下去有沒有去轉圖，這裡分不出來（沒有圖時轉不出東西，也不說失敗），由 ChartDownloadButton.test.tsx 驗
    const download = () => screen.getByTestId("compare-download-btn");

    it("can't be pressed while the chart is loading, and can once the chart is on screen", async () => {
      let answer: (value: ComparisonChartResponse) => void = () => {};
      vi.mocked(getComparisonChart).mockReturnValueOnce(
        new Promise((resolve) => {
          answer = resolve;
        })
      );
      renderCompare();
      expect(await screen.findByTestId("skeleton")).toBeInTheDocument();
      expect(download()).toHaveAttribute("aria-disabled", "true");
      fireEvent.click(download());

      await act(async () => {
        answer(chart);
      });
      expect(await screen.findByTestId("line-chart")).toBeInTheDocument();
      expect(screen.queryByText(t.compare.downloadFailed)).toBeNull();
      expect(download()).not.toHaveAttribute("aria-disabled", "true");
    });

    it("can't be pressed when the chart could not be loaded", async () => {
      vi.mocked(getComparisonChart).mockRejectedValueOnce(new Error("boom"));
      renderCompare();
      await screen.findByText(loadFailed);
      expect(download()).toHaveAttribute("aria-disabled", "true");
      fireEvent.click(download());
      expect(screen.queryByText(t.compare.downloadFailed)).toBeNull();
    });

    it("can't be pressed when there is nothing to draw", async () => {
      vi.mocked(getComparisonChart).mockResolvedValueOnce({ ...chart, repos: [] });
      renderCompare();
      expect(await screen.findByText(t.compare.noData)).toBeInTheDocument();
      expect(download()).toHaveAttribute("aria-disabled", "true");
      fireEvent.click(download());
      expect(screen.queryByText(t.compare.downloadFailed)).toBeNull();
    });
  });

  it("reads the chart again for every range, for absolute values and for another repository", async () => {
    vi.mocked(getComparisonChart).mockResolvedValue(chart);
    renderCompare();
    const reads: unknown[] = [[[1, 2], "30d", true]];
    await waitFor(() => expect(vi.mocked(getComparisonChart).mock.calls).toEqual(reads));

    for (const [press, read] of [
      [() => screen.getByRole("button", { name: "7 days" }), [[1, 2], "7d", true]],
      [() => screen.getByRole("button", { name: "90 days" }), [[1, 2], "90d", true]],
      [() => screen.getByRole("button", { name: "All time" }), [[1, 2], "all", true]],
      [() => screen.getByLabelText(t.compare.normalize), [[1, 2], "all", false]],
      [() => screen.getByRole("button", { name: "angular/angular" }), [[1, 2, 3], "all", false]],
    ] as const) {
      fireEvent.click(press());
      reads.push(read);
      await waitFor(() => expect(vi.mocked(getComparisonChart).mock.calls).toEqual(reads));
    }
  });

  it("keeps the message and the retry button while retrying after the first load failed, without the server's words", async () => {
    // 不顯示後端的原字；按重試後說明與按鈕都留著，不換成骨架
    let answerRetry: (value: ComparisonChartResponse) => void = () => {};
    vi.mocked(getComparisonChart)
      .mockRejectedValueOnce(new Error("Internal server error"))
      .mockReturnValueOnce(
        new Promise((resolve) => {
          answerRetry = resolve;
        })
      );
    renderCompare();
    const message = await screen.findByText(loadFailed);
    expect(screen.queryByText("Internal server error")).toBeNull();
    // 只有這一句：沒有圖時不能說「顯示的是之前讀到的」，也不留骨架
    expect(screen.queryByText(t.compare.chartRefreshFailed)).toBeNull();
    expect(screen.queryByTestId("skeleton")).toBeNull();
    const box = message.closest("div") as HTMLElement;

    fireEvent.click(within(box).getByRole("button", { name: "Retry" }));

    const retrying = await within(box).findByRole("button", { name: "Retrying…" });
    expect(retrying).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByText(loadFailed)).toBe(message);
    expect(screen.queryByTestId("skeleton")).toBeNull();
    await act(async () => {
      answerRetry(chart);
    });
    expect(await screen.findByTestId("line-chart")).toBeInTheDocument();
  });

  it("keeps the chart and says it was not updated when a reload fails, until a retry comes back", async () => {
    // 有圖時重讀失敗：圖留著並說畫的是之前讀到的，不疊一個「讀不到」的錯誤框
    let answerRetry: (value: ComparisonChartResponse) => void = () => {};
    vi.mocked(getComparisonChart)
      .mockResolvedValueOnce(chart)
      .mockRejectedValueOnce(new Error("Internal server error"))
      .mockReturnValueOnce(
        new Promise((resolve) => {
          answerRetry = resolve;
        })
      );
    const client = renderCompare();
    expect(await screen.findByTestId("line-chart")).toBeInTheDocument();
    expect(screen.queryByTestId("skeleton")).toBeNull();

    await act(async () => {
      await client.refetchQueries({ queryKey: queryKeys.comparison.all });
    });

    const notice = await screen.findByText(t.compare.chartRefreshFailed);
    expect(screen.getByTestId("line-chart")).toBeInTheDocument();
    expect(screen.queryByText("Internal server error")).toBeNull();
    // 有圖時只說沒有更新成功，不說讀不到
    expect(screen.queryByText(loadFailed)).toBeNull();
    const box = notice.closest("div") as HTMLElement;
    fireEvent.click(within(box).getByRole("button", { name: "Retry" }));
    expect(await within(box).findByRole("button", { name: "Retrying…" })).toHaveAttribute(
      "aria-disabled",
      "true"
    );
    await act(async () => {
      answerRetry(chart);
    });
    await waitFor(() => expect(screen.queryByText(t.compare.chartRefreshFailed)).toBeNull());
  });

  it("says nothing extra once the chart is read, also while a reload is still out", async () => {
    vi.mocked(getComparisonChart)
      .mockResolvedValueOnce(chart)
      .mockReturnValueOnce(new Promise(() => {}));
    const client = renderCompare();
    expect(await screen.findByTestId("line-chart")).toBeInTheDocument();

    await act(async () => {
      void client.refetchQueries({ queryKey: queryKeys.comparison.all });
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(getComparisonChart).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(t.compare.chartRefreshFailed)).toBeNull();
    expect(screen.getByTestId("line-chart")).toBeInTheDocument();
  });

  it("shows nothing for the chart and sends nothing while fewer than 2 are selected", async () => {
    // 查詢沒開時永遠不會讀完：不能掛著骨架
    localStorage.setItem(STORAGE_KEYS.COMPARE_REPOS, JSON.stringify([1]));
    renderCompare();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(screen.queryByTestId("skeleton")).toBeNull();
    expect(screen.queryByText(loadFailed)).toBeNull();
    expect(getComparisonChart).not.toHaveBeenCalled();
  });

  it("shows a retry pressed while offline as in progress, and draws the chart when back online", async () => {
    vi.mocked(getComparisonChart)
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce(chart);
    renderCompare();
    const message = await screen.findByText(loadFailed);
    const box = message.closest("div") as HTMLElement;
    act(() => onlineManager.setOnline(false));

    fireEvent.click(within(box).getByRole("button", { name: "Retry" }));

    expect(await within(box).findByRole("button", { name: "Retrying…" })).toHaveAttribute(
      "aria-disabled",
      "true"
    );
    expect(getComparisonChart).toHaveBeenCalledTimes(1);
    act(() => onlineManager.setOnline(true));
    expect(await screen.findByTestId("line-chart")).toBeInTheDocument();
  });

  it("says the data engine is not responding when that is why the chart could not be loaded", async () => {
    mockLevel = "sidecar-down";
    vi.mocked(getComparisonChart).mockRejectedValueOnce(new Error("boom"));
    renderCompare();

    expect(
      await screen.findByText(
        interpolate(t.failure.withCause, {
          outcome: t.compare.chartLoadFailed,
          cause: t.status.sidecarDown,
        })
      )
    ).toBeInTheDocument();
  });
});
