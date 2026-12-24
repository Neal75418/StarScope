/**
 * 趨勢頁接真的 useTrends：讀取狀態怎麼上畫面。工具列一直在，只有表格區照讀取狀態換。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { Trends } from "../Trends";
import { ToastProvider } from "../../components/Toast";
import type { TrendingRepo, TrendsResponse } from "../../api/client";
import { getTrends } from "../../api/client";
import { queryKeys } from "../../lib/react-query";
import { interpolate } from "../../i18n";
import { translations } from "../../i18n/translations";

vi.mock("../../api/client", () => ({
  getTrends: vi.fn(),
  getExportTrendsJsonUrl: () => "/api/export/trends.json",
  getExportTrendsCsvUrl: () => "/api/export/trends.csv",
}));
vi.mock("../../contexts/WatchlistContext", () => ({
  useWatchlistState: () => ({
    repos: [{ full_name: "facebook/react" }],
    loadingState: { type: "idle" },
    reposLoad: { ready: true, failed: false, inProgress: false, retry: vi.fn() },
  }),
}));
vi.mock("../../contexts/AppStatusContext", () => ({
  useAppStatus: () => ({ isOnline: true, level: "online", showBanner: false, bannerMessage: null }),
}));
vi.mock("../../contexts/NavigationContext", () => ({
  useNavigation: () => ({
    navigateTo: vi.fn(),
    navigationState: null,
    consumeNavigationState: () => null,
  }),
}));
vi.mock("../../hooks/useTrendEarlySignals", () => ({
  useTrendEarlySignals: () => ({
    signalsByRepoId: {},
    load: { ready: true, failed: false, inProgress: false, retry: () => undefined },
    reposWithBreakouts: new Set(),
  }),
}));
vi.mock("../../hooks/useViewMode", () => ({
  useViewMode: () => ({ viewMode: "list", setViewMode: vi.fn() }),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("../../components/motion", () => ({
  AnimatedPage: ({ children, className }: { children: ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
}));
vi.mock("../../components/Skeleton", () => ({
  Skeleton: () => <span data-testid="skeleton" />,
}));
vi.mock("../../components/TrendArrow", () => ({
  TrendArrow: () => <span data-testid="trend-arrow" />,
}));
vi.mock("../../components/StarsChart", () => ({
  StarsChart: () => <div data-testid="stars-chart" />,
}));

const t = translations.en;

function trending(overrides: Partial<TrendingRepo> = {}): TrendingRepo {
  return {
    id: 1,
    owner: "facebook",
    name: "react",
    full_name: "facebook/react",
    url: "https://github.com/facebook/react",
    description: null,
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

const response = (repos: TrendingRepo[]): TrendsResponse => ({
  repos,
  total: repos.length,
  sort_by: "velocity",
  empty_sorts: [],
});

function renderTrends() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <Trends />
      </ToastProvider>
    </QueryClientProvider>
  );
  return client;
}

const loadFailed = interpolate(t.failure.withCause, {
  outcome: t.trends.loadFailed,
  cause: t.failure.retry,
});

describe("Trends loading", () => {
  beforeEach(() => {
    vi.mocked(getTrends).mockReset();
  });
  afterEach(() => {
    onlineManager.setOnline(true);
  });

  it("keeps the message and the retry button while retrying after the first load failed", async () => {
    // 換成整頁骨架的話，說明、按鈕與焦點一起消失
    let answerRetry: (value: TrendsResponse) => void = () => {};
    vi.mocked(getTrends)
      .mockRejectedValueOnce(new Error("boom"))
      .mockReturnValueOnce(
        new Promise((resolve) => {
          answerRetry = resolve;
        })
      );
    renderTrends();
    const message = await screen.findByText(loadFailed);
    const box = message.closest("div") as HTMLElement;

    fireEvent.click(within(box).getByRole("button", { name: "Retry" }));

    const retrying = await within(box).findByRole("button", { name: "Retrying…" });
    expect(retrying).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByText(loadFailed)).toBe(message);
    expect(screen.getByTestId("sort-tabs")).toBeInTheDocument();
    await act(async () => {
      answerRetry(response([trending()]));
    });
    expect(await screen.findByText("facebook/react")).toBeInTheDocument();
  });

  it("keeps the toolbar, and the focus on the sort that was pressed, while the new order loads", async () => {
    // 換排序是新的查詢：整頁換成骨架的話，剛按的那顆按鈕被拿掉，焦點掉到 body
    vi.mocked(getTrends)
      .mockResolvedValueOnce(response([trending()]))
      .mockReturnValueOnce(new Promise(() => {}));
    renderTrends();
    expect(await screen.findByText("facebook/react")).toBeInTheDocument();
    const sort = screen.getByTestId("sort-stars_delta_7d");
    sort.focus();

    fireEvent.click(sort);

    await waitFor(() => expect(getTrends).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId("sort-stars_delta_7d")).toBe(sort);
    expect(document.activeElement).toBe(sort);
    expect(screen.getAllByTestId("skeleton").length).toBeGreaterThan(0);
  });

  it("keeps showing the chosen language while the results for it load", async () => {
    // 目前選的語言要一直在選單裡：選項只從讀到的結果算的話，還沒讀到時只剩「所有語言」、跟實際篩選對不上，
    // 讀不到時還改不回來
    vi.mocked(getTrends)
      .mockResolvedValueOnce(
        response([trending(), trending({ id: 2, full_name: "rust-lang/rust", language: "Rust" })])
      )
      .mockReturnValueOnce(new Promise(() => {}));
    renderTrends();
    expect(await screen.findByText("facebook/react")).toBeInTheDocument();
    const select = screen.getByLabelText(t.trends.filters.languageLabel) as HTMLSelectElement;

    fireEvent.change(select, { target: { value: "Rust" } });

    await waitFor(() => expect(getTrends).toHaveBeenCalledTimes(2));
    expect(screen.getAllByTestId("skeleton").length).toBeGreaterThan(0);
    expect(select.value).toBe("Rust");
  });

  it("keeps the sorts that have no data at all disabled while another sort loads", async () => {
    // 後端回的「哪些排序鍵整份資料都沒有」跟篩選無關，讀取中沿用上一次讀到的：
    // 這些鍵要是在讀取中變成可按，按下去只會是空榜單
    vi.mocked(getTrends)
      .mockResolvedValueOnce({ ...response([trending()]), empty_sorts: ["acceleration"] })
      .mockReturnValueOnce(new Promise(() => {}));
    renderTrends();
    expect(await screen.findByText("facebook/react")).toBeInTheDocument();
    expect(screen.getByTestId("sort-acceleration")).toBeDisabled();

    fireEvent.click(screen.getByTestId("sort-stars_delta_7d"));

    await waitFor(() => expect(getTrends).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId("sort-acceleration")).toBeDisabled();
  });

  it("uses the latest answer about which sorts have no data while another sort loads", async () => {
    // 讀到 ["acceleration"] 之後換鍵讀到 []（資料夠了），再換到沒讀過的鍵：讀取中要沿用最近那次，不是第一次
    vi.mocked(getTrends)
      .mockResolvedValueOnce({ ...response([trending()]), empty_sorts: ["acceleration"] })
      .mockResolvedValueOnce({ ...response([trending()]), empty_sorts: [] })
      .mockReturnValueOnce(new Promise(() => {}));
    renderTrends();
    expect(await screen.findByText("facebook/react")).toBeInTheDocument();
    expect(screen.getByTestId("sort-acceleration")).toBeDisabled();
    fireEvent.click(screen.getByTestId("sort-stars_delta_7d"));
    await waitFor(() => expect(screen.getByTestId("sort-acceleration")).toBeEnabled());

    fireEvent.click(screen.getByTestId("sort-stars_delta_30d"));

    await waitFor(() => expect(getTrends).toHaveBeenCalledTimes(3));
    expect(screen.getAllByTestId("skeleton").length).toBeGreaterThan(0);
    expect(screen.getByTestId("sort-acceleration")).toBeEnabled();
  });

  it("says there is not enough history, not to loosen filters, for a sort found to have no data", async () => {
    // 預設的排序鍵（velocity）剛好整份都沒有資料：第一次讀到之前不知道哪些鍵是空的，要靠這次回應說對原因
    vi.mocked(getTrends).mockResolvedValueOnce({ ...response([]), empty_sorts: ["velocity"] });
    renderTrends();

    expect(await screen.findByText(t.trends.filters.notEnoughData)).toBeInTheDocument();
    expect(screen.queryByText(t.trends.emptyFiltered)).toBeNull();
  });

  it("says nothing extra once the trends are read, also while a reload is still out", async () => {
    vi.mocked(getTrends)
      .mockResolvedValueOnce(response([trending()]))
      .mockReturnValueOnce(new Promise(() => {}));
    const client = renderTrends();
    expect(await screen.findByText("facebook/react")).toBeInTheDocument();

    await act(async () => {
      void client.refetchQueries({ queryKey: queryKeys.trends.all });
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(getTrends).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(t.trends.refreshFailed)).toBeNull();
    expect(screen.getByText("facebook/react")).toBeInTheDocument();
  });

  it("keeps the table and says it was not updated when a reload fails, until a retry comes back", async () => {
    // 自動更新、重新連線、追蹤清單一變都會重讀：有資料時讀不到，表格留著、說沒有更新成功，不整張換成錯誤頁
    let answerRetry: (value: TrendsResponse) => void = () => {};
    vi.mocked(getTrends)
      .mockResolvedValueOnce(response([trending()]))
      .mockRejectedValueOnce(new Error("boom"))
      .mockReturnValueOnce(
        new Promise((resolve) => {
          answerRetry = resolve;
        })
      );
    const client = renderTrends();
    expect(await screen.findByText("facebook/react")).toBeInTheDocument();

    await act(async () => {
      await client.refetchQueries({ queryKey: queryKeys.trends.all });
    });

    const notice = await screen.findByText(t.trends.refreshFailed);
    expect(screen.getByText("facebook/react")).toBeInTheDocument();
    expect(screen.getByTestId("sort-tabs")).toBeInTheDocument();
    const box = notice.closest("div") as HTMLElement;
    fireEvent.click(within(box).getByRole("button", { name: "Retry" }));
    const retrying = await within(box).findByRole("button", { name: "Retrying…" });
    expect(retrying).toHaveAttribute("aria-disabled", "true");
    await act(async () => {
      answerRetry(response([trending()]));
    });
    await waitFor(() => expect(screen.queryByText(t.trends.refreshFailed)).toBeNull());
  });

  it("shows a retry pressed while offline as in progress, not as an empty list", async () => {
    // 斷線時重試在等連線恢復（paused）：顯示重試中，不掉到「篩選後沒有結果」
    vi.mocked(getTrends)
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce(response([trending()]));
    renderTrends();
    const message = await screen.findByText(loadFailed);
    const box = message.closest("div") as HTMLElement;
    act(() => onlineManager.setOnline(false));

    fireEvent.click(within(box).getByRole("button", { name: "Retry" }));

    expect(await within(box).findByRole("button", { name: "Retrying…" })).toBeInTheDocument();
    expect(getTrends).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("empty-state")).not.toBeInTheDocument();
    act(() => onlineManager.setOnline(true));
    expect(await screen.findByText("facebook/react")).toBeInTheDocument();
  });
});
