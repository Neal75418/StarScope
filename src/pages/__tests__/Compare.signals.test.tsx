/**
 * 比較頁接真的 useTrendEarlySignals：什麼時候去讀突破訊號。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { Compare } from "../Compare";
import type {
  ComparisonChartResponse,
  ComparisonRepoData,
  RepoWithSignals,
} from "../../api/client";
import { getComparisonChart, getRepoSignalsBatch } from "../../api/client";
import { STORAGE_KEYS } from "../../constants/storage";
import { translations } from "../../i18n/translations";

vi.mock("../../api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../api/client")>()),
  getComparisonChart: vi.fn(),
  getRepoSignalsBatch: vi.fn(),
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

const repos = [repo(1, "facebook/react"), repo(2, "vuejs/vue")];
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
vi.mock("../../contexts/NavigationContext", () => ({
  useNavigation: () => ({
    navigateTo: vi.fn(),
    navigationState: null,
    consumeNavigationState: () => null,
  }),
}));
vi.mock("../../contexts/AppStatusContext", () => ({
  useAppStatus: () => ({
    isOnline: true,
    level: "online",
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
};

function renderCompare() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <Compare />
    </QueryClientProvider>
  );
}

describe("Compare breakout signals", () => {
  beforeEach(() => {
    vi.mocked(getComparisonChart).mockReset().mockResolvedValue(chart);
    vi.mocked(getRepoSignalsBatch).mockReset().mockResolvedValue({});
    localStorage.setItem(STORAGE_KEYS.COMPARE_REPOS, JSON.stringify([1]));
  });

  it("does not read the signals while only one repo is selected, and reads them once a second one is", async () => {
    // 只選一個時沒有指標表、也不顯示突破徽章：讀了也用不到，讀不到時還會說讀不到
    renderCompare();
    expect(await screen.findByText(t.compare.minRepos)).toBeInTheDocument();
    // 查詢在訂閱時送出：等排好的工作都跑過一輪再看
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(getRepoSignalsBatch).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "vuejs/vue" }));

    await waitFor(() => expect(getRepoSignalsBatch).toHaveBeenCalledWith([1, 2]));
    expect(getRepoSignalsBatch).toHaveBeenCalledTimes(1);
  });

  it("stops reading the signals when the selection drops back to one", async () => {
    localStorage.setItem(STORAGE_KEYS.COMPARE_REPOS, JSON.stringify([1, 2]));
    renderCompare();
    await waitFor(() => expect(getRepoSignalsBatch).toHaveBeenCalledWith([1, 2]));

    fireEvent.click(screen.getByRole("button", { name: "vuejs/vue" }));
    expect(await screen.findByText(t.compare.minRepos)).toBeInTheDocument();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(getRepoSignalsBatch).toHaveBeenCalledTimes(1);
  });
});
