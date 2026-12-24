/**
 * 趨勢頁上按了會被拿掉的東西（展開列的 ×、「僅顯示突破」、開著的匯出選單）或焦點所在的展開列不見之後，鍵盤焦點移到哪裡。
 * 頁面、useTrends、表格、展開列與星數圖表用真的；趨勢、圖表與回填狀態的 API 換成假的，突破訊號由測試決定。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { Trends } from "../Trends";
import { ToastProvider } from "../../components/Toast";
import * as apiClient from "../../api/client";
import type { TrendingRepo, TrendsResponse } from "../../api/client";
import { queryKeys } from "../../lib/react-query";
import { interpolate, translations } from "../../i18n";

vi.mock("../../api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../api/client")>()),
  getTrends: vi.fn(),
  getStarsChart: vi.fn(),
  getBackfillStatus: vi.fn(),
  backfillStarHistory: vi.fn(),
}));
vi.mock("../../contexts/WatchlistContext", () => ({
  useWatchlistState: () => ({
    repos: [{ full_name: "a/r1" }],
    loadingState: { type: "idle" },
    reposLoad: { ready: true, failed: false, inProgress: false, retry: vi.fn() },
  }),
  useWatchlistActions: () => ({ showToast: vi.fn(), invalidateRepos: vi.fn() }),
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

/** 哪些 repo 在突破：測試中途換掉時頁面跟著重新 render */
const breakouts = vi.hoisted(() => {
  let ids = new Set<number>();
  const listeners = new Set<() => void>();
  return {
    get: () => ids,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set: (next: number[]) => {
      ids = new Set(next);
      listeners.forEach((listener) => listener());
    },
    reset: () => {
      ids = new Set();
    },
  };
});
vi.mock("../../hooks/useTrendEarlySignals", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    useTrendEarlySignals: () => ({
      signalsByRepoId: {},
      load: { ready: true, failed: false, inProgress: false, retry: () => undefined },
      reposWithBreakouts: useSyncExternalStore(breakouts.subscribe, breakouts.get),
    }),
  };
});
vi.mock("../../hooks/useViewMode", () => ({
  useViewMode: () => ({ viewMode: "list", setViewMode: vi.fn() }),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("../../components/motion", () => ({
  AnimatedPage: ({ children, className }: { children: ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
}));

const t = translations.en;

function trending(id: number): TrendingRepo {
  return {
    id,
    owner: "a",
    name: `r${id}`,
    full_name: `a/r${id}`,
    url: `https://github.com/a/r${id}`,
    description: null,
    language: "Rust",
    stars: 1000 * id,
    stars_delta_7d: 5,
    stars_delta_30d: 20,
    velocity: 1,
    acceleration: 0,
    trend: 1,
    forks_delta_7d: null,
    forks_delta_30d: null,
    issues_delta_7d: null,
    issues_delta_30d: null,
    rank: id,
  };
}

const response = (ids: number[]): TrendsResponse => ({
  repos: ids.map(trending),
  total: ids.length,
  sort_by: "velocity",
  empty_sorts: [],
});

let client: QueryClient;

function renderTrends(ids: number[]) {
  vi.mocked(apiClient.getTrends).mockResolvedValue(response(ids));
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <main data-focus-region>
          <Trends />
        </main>
      </ToastProvider>
    </QueryClientProvider>
  );
}

/** 背景重讀（自動更新）回來的是 ids 這幾筆 */
async function rereadTrends(ids: number[]) {
  vi.mocked(apiClient.getTrends).mockResolvedValue(response(ids));
  await act(() => client.invalidateQueries({ queryKey: queryKeys.trends.all }));
}

const expandButton = (id: number) =>
  screen.findByRole("button", {
    name: interpolate(t.trends.expand.details, { repo: `a/r${id}` }),
  });

async function expandRow(user: ReturnType<typeof userEvent.setup>, id: number) {
  (await expandButton(id)).focus();
  await user.keyboard("{Enter}");
  return screen.findByTestId(`trend-expanded-${id}`);
}

const pageTitle = () => screen.getByRole("heading", { name: t.trends.title, level: 1 });

beforeEach(() => {
  vi.mocked(apiClient.getTrends).mockReset();
  vi.mocked(apiClient.getStarsChart).mockReset();
  vi.mocked(apiClient.getBackfillStatus).mockReset();
  vi.mocked(apiClient.getBackfillStatus).mockRejectedValue(
    new apiClient.ApiError(404, "Not found")
  );
  breakouts.reset();
});

describe("Trends focus after the expanded row goes away", () => {
  it("moves to the row's expand button after × collapses it, and a second Enter does not open it again", async () => {
    vi.mocked(apiClient.getStarsChart).mockRejectedValue(new apiClient.ApiError(500, "boom"));
    const user = userEvent.setup();
    renderTrends([1, 2, 3]);
    const panel = await expandRow(user, 2);
    within(panel).getByRole("button", { name: t.trends.expand.collapse }).focus();

    await user.keyboard("{Enter}");

    await waitFor(() => expect(panel).not.toBeInTheDocument());
    const button = await expandButton(2);
    await waitFor(() => expect(button).toHaveFocus());

    // 連按兩下的第二下落在焦點剛移到的按鈕上
    await user.keyboard("{Enter}");
    expect(button).toHaveAttribute("aria-expanded", "false");
  });

  it("leaves it to the chart's retry, which moves to the next row's expand button, when the whole row drops off the list", async () => {
    // 焦點在星數圖表的「重試」上時由圖表裡的救援先試：背景重讀之後整列不在了，這一列的落點本來就不在，
    // 焦點移到離原位置最近的控制項（下一列的展開鈕），不是頁首標題
    vi.mocked(apiClient.getStarsChart).mockRejectedValue(new apiClient.ApiError(500, "boom"));
    const user = userEvent.setup();
    renderTrends([1, 2, 3]);
    const panel = await expandRow(user, 2);
    within(panel).getByRole("button", { name: t.common.retry }).focus();

    await rereadTrends([1, 3]);

    await waitFor(() => expect(panel).not.toBeInTheDocument());
    const nextButton = await expandButton(3);
    await waitFor(() => expect(nextButton).toHaveFocus());
  });

  it("moves to the page title when the whole row drops off the list while focus is on ×", async () => {
    // × 不在圖表裡，只有展開列自己的救援：這一列的落點跟著不在
    vi.mocked(apiClient.getStarsChart).mockRejectedValue(new apiClient.ApiError(500, "boom"));
    const user = userEvent.setup();
    renderTrends([1, 2, 3]);
    const panel = await expandRow(user, 2);
    within(panel).getByRole("button", { name: t.trends.expand.collapse }).focus();

    await rereadTrends([1, 3]);

    await waitFor(() => expect(panel).not.toBeInTheDocument());
    await waitFor(() => expect(pageTitle()).toHaveFocus());
  });
});

describe("Trends focus after the breakouts filter goes away", () => {
  it("moves to the page title when the filter is turned off and nothing is breaking out", async () => {
    // 開著時一直留著，關掉時這份排行已經沒有突破：按鈕跟著拿掉
    breakouts.set([1]);
    const user = userEvent.setup();
    renderTrends([1, 2]);
    const filter = await screen.findByTestId("trends-breakouts-filter");
    filter.focus();
    await user.keyboard("{Enter}");
    expect(filter).toHaveAttribute("aria-pressed", "true");
    act(() => breakouts.set([]));

    await user.keyboard("{Enter}");

    await waitFor(() => expect(filter).not.toBeInTheDocument());
    await waitFor(() => expect(pageTitle()).toHaveFocus());
  });
});

describe("Trends focus after the open export menu is disabled", () => {
  it("moves to the page title when the list empties while a menu item has focus", async () => {
    // 觸發鈕同一次 render 被停用、不能聚焦；它前面的是格狀檢視鈕，按 Enter 會換檢視
    const user = userEvent.setup();
    renderTrends([1, 2]);
    const trigger = await screen.findByTestId("trends-export-btn");
    await waitFor(() => expect(trigger).toBeEnabled());
    trigger.focus();
    await user.keyboard("{Enter}");
    const json = await screen.findByRole("menuitem", { name: t.trends.export.json });
    await waitFor(() => expect(json).toHaveFocus());

    await rereadTrends([]);

    await waitFor(() => expect(json).not.toBeInTheDocument());
    expect(trigger).toBeDisabled();
    await waitFor(() => expect(pageTitle()).toHaveFocus());
  });
});

describe("Trends focus after the open export menu closes on a press outside", () => {
  it("leaves the page title alone", async () => {
    // 在外面按下而收起選單時不該救援焦點。救援了的話，瀏覽器裡頁首標題會先拿到一下焦點，才照按到的地方移走。
    // 這裡只送 mousedown、沒有後面那一步：救援錯了，焦點就停在頁首標題上
    const user = userEvent.setup();
    renderTrends([1, 2]);
    const trigger = await screen.findByTestId("trends-export-btn");
    await waitFor(() => expect(trigger).toBeEnabled());
    trigger.focus();
    await user.keyboard("{Enter}");
    const json = await screen.findByRole("menuitem", { name: t.trends.export.json });
    await waitFor(() => expect(json).toHaveFocus());
    const focusedTitle = vi.fn();
    pageTitle().addEventListener("focus", focusedTitle);

    fireEvent.mouseDown(document.body);
    await waitFor(() => expect(json).not.toBeInTheDocument());
    await act(async () => {});

    expect(trigger).toBeEnabled();
    expect(focusedTitle).not.toHaveBeenCalled();
    expect(pageTitle()).not.toHaveFocus();
  });
});
