import type { ReactNode } from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { Watchlist } from "../Watchlist";
import type { RepoWithSignals } from "../../api/client";
import type { UncheckedRepos } from "../../api/types";
import type { WatchlistState, WatchlistActions } from "../../contexts/WatchlistContext";
import { logger } from "../../utils/logger";

interface MockSelectors {
  displayedRepos: RepoWithSignals[];
  loadingRepoId: number | null;
  isRefreshing: boolean;
  isRecalculating: boolean;
  isInitializing: boolean;
}

function makeRepo(overrides: Partial<RepoWithSignals> = {}): RepoWithSignals {
  return {
    id: 1,
    owner: "facebook",
    name: "react",
    full_name: "facebook/react",
    url: "https://github.com/facebook/react",
    description: "A JavaScript library",
    github_id: null,
    language: "JavaScript",
    added_at: "2024-01-01T00:00:00Z",
    updated_at: "2024-06-01T00:00:00Z",
    stars: 200000,
    forks: 40000,
    stars_delta_1d: 70,
    stars_delta_7d: 500,
    stars_delta_30d: 2000,
    velocity: 71.4,
    acceleration: 5.2,
    trend: 1,
    forks_delta_7d: null,
    forks_delta_30d: null,
    issues_delta_7d: null,
    issues_delta_30d: null,
    last_fetched: "2024-06-01T00:00:00Z",
    category_ids: [],
    ...overrides,
  };
}

const mockHandleRetry = vi.fn();
const mockOpenDialog = vi.fn();
const mockCloseDialog = vi.fn();
const mockAddRepo = vi.fn();
const mockHandleRefreshAll = vi.fn();
const mockHandleRecalculateAll = vi.fn();
const mockClearError = vi.fn();
const mockSetSearchQuery = vi.fn();
const mockSetCategory = vi.fn();
const mockOpenRemoveConfirm = vi.fn();
const mockConfirmRemove = vi.fn();
const mockCancelRemove = vi.fn();
const mockFetchRepo = vi.fn();
const mockSuccess = vi.fn();
const mockError = vi.fn();
const mockInfo = vi.fn();

let mockState: WatchlistState;
let mockActions: WatchlistActions;
const mockRegisterErrorBanner = vi.fn();
const mockUnregisterErrorBanner = vi.fn();
let mockSelectors: MockSelectors;

const mockNavigateTo = vi.fn();
vi.mock("../../contexts/NavigationContext", () => ({
  useNavigation: () => ({
    navigateTo: mockNavigateTo,
    navigationState: null,
    consumeNavigationState: () => null,
  }),
}));

let mockLevel: "online" | "offline" = "online";
vi.mock("../../contexts/AppStatusContext", () => ({
  useAppStatus: () => ({
    level: mockLevel,
    showBanner: false,
    bannerMessage: null,
    isSidecarUp: true,
  }),
}));

vi.mock("../../contexts/WatchlistContext", () => ({
  useWatchlistState: () => mockState,
  useWatchlistActions: () => mockActions,
}));

// noinspection JSUnusedGlobalSymbols — Watchlist 元件會用到這些 mock 的 export
// 只換掉 hook，其他匯出（findEmptySortKeys）用真的：哪些排序鍵要停用是它算的
vi.mock("../../hooks/selectors/useWatchlistSelectors", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../hooks/selectors/useWatchlistSelectors")>()),
  useSortedFilteredRepos: () => mockSelectors.displayedRepos,
  useLoadingRepo: () => mockSelectors.loadingRepoId,
  useIsRefreshing: () => mockSelectors.isRefreshing,
  useIsRecalculating: () => mockSelectors.isRecalculating,
  useIsInitializing: () => mockSelectors.isInitializing,
}));

const mockSetSort = vi.fn();
vi.mock("../../hooks/useWatchlistSort", () => ({
  useWatchlistSort: () => ({
    sortKey: "added_at",
    sortDirection: "desc",
    setSort: mockSetSort,
  }),
}));

/** 選取模式：預設沒有開；批次列的測試在 beforeEach 之後改這裡 */
const selectionState = { isActive: false, selectedIds: new Set<number>(), selectedCount: 0 };
const mockExitSelection = vi.fn();
const mockSelectAll = vi.fn();
const mockDeselect = vi.fn();
const mockFinish = vi.fn();
/**
 * deselect／finish 在每次重畫時從這裡拿：真的 hook 每一段選取給的是不同的一組，
 * 測試換掉這裡就是「重新進入之後拿到的是新的那一組」。beforeEach 換回上面那兩個
 */
const selectionFns = { deselect: mockDeselect, finish: mockFinish };
const mockBatchRefresh = vi.fn();

vi.mock("../../hooks/useSelectionMode", () => ({
  useSelectionMode: () => ({
    ...selectionState,
    enter: vi.fn(),
    exit: mockExitSelection,
    toggleSelection: vi.fn(),
    selectAll: mockSelectAll,
    deselect: selectionFns.deselect,
    finish: selectionFns.finish,
    reconcile: vi.fn(),
  }),
}));

vi.mock("../../hooks/useWatchlistBatchActions", () => ({
  useWatchlistBatchActions: () => ({
    batchAddToCategory: vi.fn(),
    batchRefresh: mockBatchRefresh,
    batchRemove: vi.fn(),
    isProcessing: false,
  }),
}));

vi.mock("../../hooks/useCategoryTree", () => ({
  useCategoryTree: () => ({
    tree: [],
    load: { ready: true, failed: false, inProgress: false, retry: vi.fn() },
    fetchCategories: vi.fn(),
    handleCreateCategory: vi.fn(),
    handleUpdateCategory: vi.fn(),
    handleDeleteCategory: vi.fn(),
  }),
}));

vi.mock("../../hooks/useViewMode", () => ({
  useViewMode: () => ({
    viewMode: "list",
    setViewMode: vi.fn(),
  }),
}));

/** 訊號摘要查詢的形狀：loadStatus 看得到的欄位都要有 */
function signalSummaryQuery(
  overrides: Partial<{
    data: { repos_with_signals: number } | undefined;
    isError: boolean;
    isPending: boolean;
    errorUpdateCount: number;
    fetchStatus: "fetching" | "paused" | "idle";
    refetch: () => unknown;
  }> = {}
) {
  return {
    data: undefined as { repos_with_signals: number } | undefined,
    isError: false,
    // 讀不到（status error）時不算 pending；還沒有資料、也還沒失敗才是
    isPending: overrides.data === undefined && !overrides.isError,
    errorUpdateCount: 0,
    fetchStatus: "idle" as "fetching" | "paused" | "idle",
    refetch: vi.fn(),
    ...overrides,
  };
}
const signalSummary = vi.hoisted(() => ({
  value: {} as ReturnType<typeof signalSummaryQuery>,
}));
vi.mock("../../hooks/useSignalSummary", () => ({
  useSignalSummary: () => signalSummary.value,
}));
const unchecked = vi.hoisted(() => ({ value: null as UncheckedRepos | null }));
vi.mock("../../hooks/useUncheckedRepos", () => ({
  useUncheckedRepos: () => unchecked.value,
}));

const cardProblems = vi.hoisted(() => ({
  value: { failed: false, showingEarlier: false, inProgress: false, retry: () => undefined } as {
    failed: boolean;
    showingEarlier: boolean;
    inProgress: boolean;
    retry: () => void;
  },
}));
const cardProblemsArgs = vi.hoisted(() => ({ batch: undefined as unknown }));
vi.mock("../../hooks/useRepoCardLoadProblems", () => ({
  useRepoCardLoadProblems: (batch: unknown) => {
    cardProblemsArgs.batch = batch;
    return cardProblems.value;
  },
}));

const batchLoader = vi.hoisted(() => ({
  loading: false,
  batchOwnsData: true,
  reposVersion: 1,
  useReposQuery: vi.fn(),
  useWindowedBatchRepoData: vi.fn(),
}));

vi.mock("../../hooks/useReposQuery", () => ({
  useReposQuery: (options?: { enabled?: boolean }) => {
    batchLoader.useReposQuery(options);
    return { dataUpdatedAt: batchLoader.reposVersion };
  },
}));

vi.mock("../../hooks/useWindowedBatchRepoData", () => ({
  useWindowedBatchRepoData: (ids: number[], options?: unknown) => {
    batchLoader.useWindowedBatchRepoData(ids, options);
    return {
      dataMap: {},
      loading: batchLoader.loading,
      setVisibleRange: vi.fn(),
      batchOwnsData: batchLoader.batchOwnsData,
    };
  },
}));

const categoryOpsArgs = vi.hoisted(() => ({
  reload: undefined as unknown,
  onReport: undefined as unknown,
  removed: true,
}));
/** 跟真的一樣：函式的參照固定，但每次 render 都包在新的物件裡 */
const mockRemoveFromCategory = vi.hoisted(() => vi.fn(async () => categoryOpsArgs.removed));
/** 每次畫卡片時收到的分類 context */
const seenCategoryContexts = vi.hoisted(() => [] as unknown[]);
// noinspection JSUnusedGlobalSymbols
vi.mock("../../hooks/useCategoryOperations", () => ({
  useCategoryOperations: (reload: unknown, onReport: unknown) => {
    categoryOpsArgs.reload = reload;
    categoryOpsArgs.onReport = onReport;
    return { removeFromCategory: mockRemoveFromCategory };
  },
}));

vi.mock("../../components/motion", () => ({
  AnimatedPage: ({ children, className }: { children: ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
}));

vi.mock("../../components/CategorySidebar", () => ({
  CategorySidebar: () => <div data-testid="category-sidebar" />,
}));

// noinspection JSUnusedGlobalSymbols
vi.mock("../../components/RepoCard", () => ({
  RepoCard: ({
    repo,
    categoryContext,
  }: {
    repo: RepoWithSignals;
    categoryContext?: {
      selectedId?: number | null;
      onRemoveFromCategory?: (categoryId: number, repoId: number) => void;
    };
  }) => {
    seenCategoryContexts.push(categoryContext);
    return (
      <div data-testid={`repo-card-${repo.id}`}>
        {repo.full_name}
        {categoryContext?.selectedId != null && categoryContext.onRemoveFromCategory && (
          <button
            type="button"
            onClick={() =>
              categoryContext.onRemoveFromCategory?.(categoryContext.selectedId as number, repo.id)
            }
          >
            remove {repo.id} from category
          </button>
        )}
      </div>
    );
  },
}));

vi.mock("../../components/AddRepoDialog", () => ({
  AddRepoDialog: ({
    onAdd,
    addedMeanwhile,
    onAddedMeanwhile,
  }: {
    onAdd: (input: string) => void;
    addedMeanwhile?: boolean;
    onAddedMeanwhile?: () => void;
  }) => (
    <>
      <button data-testid="dialog-add" onClick={() => onAdd("o/n")} />
      <button
        data-testid="dialog-added-meanwhile"
        data-added-meanwhile={String(addedMeanwhile)}
        onClick={() => onAddedMeanwhile?.()}
      />
    </>
  ),
}));

vi.mock("../../components/ConfirmDialog", () => ({
  ConfirmDialog: () => null,
}));

// noinspection JSUnusedGlobalSymbols
vi.mock("../../components/EmptyState", () => ({
  EmptyState: ({
    title,
    description,
    actionLabel,
    onAction,
  }: {
    title: string;
    description?: string;
    icon?: ReactNode;
    actionLabel?: string;
    onAction?: () => void;
  }) => (
    <div data-testid="empty-inner">
      <span>{title}</span>
      {description && <span>{description}</span>}
      {actionLabel && (
        <button data-testid="empty-action" onClick={onAction}>
          {actionLabel}
        </button>
      )}
    </div>
  ),
}));

describe("Watchlist", () => {
  beforeEach(() => {
    categoryOpsArgs.removed = true;
    seenCategoryContexts.length = 0;
    mockLevel = "online";
    signalSummary.value = signalSummaryQuery({ data: { repos_with_signals: 0 } });
    unchecked.value = { releases: 0, hn: 0, signals: 0, any: 0, tracked: 1 };
    Object.assign(selectionState, { isActive: false, selectedIds: new Set(), selectedCount: 0 });
    Object.assign(selectionFns, { deselect: mockDeselect, finish: mockFinish });
    vi.clearAllMocks();

    mockState = {
      repos: [],
      loadingState: { type: "idle" },
      isRefreshingAll: false,
      error: null,
      isConnected: true,
      reposLoad: { ready: true, failed: false, inProgress: false, retry: vi.fn() },
      dialogAddedMeanwhile: null,
      ui: {
        dialog: {
          isOpen: false,
          error: null,
        },
        removeConfirm: {
          isOpen: false,
          repoId: null,
          repoName: "",
        },
      },
      filters: {
        selectedCategoryId: null,
        searchQuery: "",
      },
    };

    mockActions = {
      addRepo: mockAddRepo.mockResolvedValue({ success: true }),
      fetchRepo: mockFetchRepo,
      refreshAll: mockHandleRefreshAll,
      recalculateAll: mockHandleRecalculateAll,
      openDialog: mockOpenDialog,
      closeDialog: mockCloseDialog,
      openRemoveConfirm: mockOpenRemoveConfirm,
      confirmRemove: mockConfirmRemove,
      cancelRemove: mockCancelRemove,
      setCategory: mockSetCategory,
      setSearchQuery: mockSetSearchQuery,
      showToast: vi.fn(),
      invalidateRepos: vi.fn(),
      success: mockSuccess,
      error: mockError,
      info: mockInfo,
      clearError: mockClearError,
      retry: mockHandleRetry,
      registerErrorBanner: mockRegisterErrorBanner.mockReturnValue(mockUnregisterErrorBanner),
    } as unknown as WatchlistActions;

    mockSelectors = {
      displayedRepos: [],
      loadingRepoId: null,
      isRefreshing: false,
      isRecalculating: false,
      isInitializing: false,
    };
  });

  it.each([
    [true, true],
    [false, false],
  ])(
    "says it was removed from the category only when it was (removed: %s)",
    async (removed, saysRemoved) => {
      // 失敗（含已經不在這個分類）時 useCategoryOperations 已經說過了：再跳「已從分類中移除」就是兩個提示互相矛盾
      categoryOpsArgs.removed = removed;
      mockState.repos = [makeRepo({ id: 1 })];
      mockSelectors.displayedRepos = mockState.repos;
      mockState.filters.selectedCategoryId = 5;
      render(<Watchlist />);

      await userEvent.setup().click(screen.getByRole("button", { name: "remove 1 from category" }));

      if (saysRemoved) {
        await waitFor(() => expect(mockSuccess).toHaveBeenCalledWith("Removed from category"));
      } else {
        await act(async () => {
          await new Promise((r) => setTimeout(r, 20));
        });
        expect(mockSuccess).not.toHaveBeenCalled();
      }
    }
  );

  it("gives the cards the same category context when the page renders again", () => {
    // 每次都換一份的話 RepoCard 的 memo 全部失效：選了分類時，頁面每重畫一次，畫面上的卡片就全部重畫
    mockState.repos = [makeRepo({ id: 1 })];
    mockSelectors.displayedRepos = mockState.repos;
    mockState.filters.selectedCategoryId = 5;
    const { rerender } = render(<Watchlist />);
    const drawnOnce = seenCategoryContexts.length;
    expect(seenCategoryContexts[0]).toMatchObject({ selectedId: 5 });

    rerender(<Watchlist />);

    // 假的批次資料每次都是新物件，卡片一定會重畫、收到這一次的 context
    expect(seenCategoryContexts.length).toBeGreaterThan(drawnOnce);
    expect(new Set(seenCategoryContexts).size).toBe(1);
  });

  it("tells removing from a category to report through toasts that take a style, and to re-read the list", () => {
    // 移出分類失敗時逾時要用警告、已經不在用 info：傳只收訊息的 error 的話，樣式字串會被當成訊息顯示
    render(<Watchlist />);

    expect(categoryOpsArgs.onReport).toBeDefined();
    expect(categoryOpsArgs.onReport).toBe(mockActions.showToast);
    expect(categoryOpsArgs.reload).toBeDefined();
    expect(categoryOpsArgs.reload).toBe(mockActions.invalidateRepos);
  });

  it("摘要的「有訊號」數整份清單，不是只數畫面上已載入的那幾張卡", () => {
    // 批次資料只載入可見範圍 ±10 張卡（這裡 mock 成一張都沒載入）；
    // 從批次資料數的話，訊號落在畫面外的 repo 就被算成 0
    mockState.repos = [makeRepo()];
    signalSummary.value = signalSummaryQuery({ data: { repos_with_signals: 2 } });

    render(<Watchlist />);

    expect(screen.getByTestId("summary-signal-count")).toHaveTextContent("2");
  });

  it.each([
    [
      "none of the tracked repos has been checked",
      { releases: 1, hn: 1, signals: 1, any: 1, tracked: 1 },
    ],
    [
      "the repos in the list were added after the coverage was read",
      { releases: 0, hn: 0, signals: 0, any: 0, tracked: 0 },
    ],
  ])("says signals were not checked yet, instead of 0, when %s", (_, coverage) => {
    // 新安裝後第一次偵測之前、追蹤清單全部移除後再加回來：0 跟「檢查過、沒有」分不出來
    mockState.repos = [makeRepo()];
    unchecked.value = coverage;

    render(<Watchlist />);

    expect(screen.getByTestId("summary-signal-count")).toHaveTextContent("Not checked yet");
    expect(screen.getByTestId("summary-signal-count")).not.toHaveTextContent("0");
  });

  it.each([
    [
      "some tracked repos were checked",
      { releases: 0, hn: 0, signals: 1, any: 1, tracked: 2 },
      0,
      "0",
    ],
    ["there are signals already", { releases: 1, hn: 1, signals: 1, any: 1, tracked: 1 }, 2, "2"],
    ["it is not known yet whether any was checked", null, 0, "0"],
  ])("keeps the signal count a number when %s", (_, coverage, withSignals, shown) => {
    mockState.repos = [makeRepo()];
    unchecked.value = coverage;
    signalSummary.value = signalSummaryQuery({ data: { repos_with_signals: withSignals } });

    render(<Watchlist />);

    expect(screen.getByTestId("summary-signal-count")).toHaveTextContent(shown);
    expect(screen.getByTestId("summary-signal-count")).not.toHaveTextContent("Not checked yet");
  });

  it("訊號摘要還沒載到或載入失敗時顯示「—」，不是 0", () => {
    mockState.repos = [makeRepo()];
    signalSummary.value = signalSummaryQuery({ isError: true, errorUpdateCount: 1 });

    render(<Watchlist />);

    expect(screen.getByTestId("summary-signal-count")).toHaveTextContent("—");
  });

  it("says how many repos have signals could not be read, with a retry, instead of only a dash", async () => {
    // 「—」在載入中也是這樣，讀不到時要另外說，不然看不出是還在讀還是讀不到
    const user = userEvent.setup();
    const refetch = vi.fn();
    mockState.repos = [makeRepo()];
    signalSummary.value = signalSummaryQuery({ isError: true, errorUpdateCount: 1, refetch });

    render(<Watchlist />);

    const notice = screen.getByTestId("summary-signal-load-error");
    expect(notice).toHaveTextContent("Couldn't load how many repos have signals.");
    await user.click(within(notice).getByRole("button", { name: "Retry" }));
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it("keeps the count of repos with signals and says it was not updated when reading it again fails", () => {
    mockState.repos = [makeRepo()];
    signalSummary.value = signalSummaryQuery({
      data: { repos_with_signals: 2 },
      isError: true,
      errorUpdateCount: 1,
    });

    render(<Watchlist />);

    expect(screen.getByTestId("summary-signal-count")).toHaveTextContent("2");
    expect(screen.getByTestId("summary-signal-load-error")).toHaveTextContent(
      "Couldn't update how many repos have signals. Showing what was loaded earlier."
    );
  });

  it("keeps saying the count of repos with signals could not be read while that first read is retried", () => {
    // 還沒有資料時一重試，React Query 就把 isError 清掉：只看 isError 的話說明與重試鈕會在重試期間消失
    mockState.repos = [makeRepo()];
    signalSummary.value = signalSummaryQuery({
      isPending: true,
      errorUpdateCount: 1,
      fetchStatus: "fetching",
    });

    render(<Watchlist />);

    const notice = screen.getByTestId("summary-signal-load-error");
    expect(notice).toHaveTextContent("Couldn't load how many repos have signals.");
    expect(within(notice).getByRole("button", { name: "Retrying…" })).toBeInTheDocument();
  });

  it("names the summary toggle without its arrow: aria-expanded says whether it is open", async () => {
    const user = userEvent.setup();
    mockState.repos = [makeRepo()];

    render(<Watchlist />);

    const toggle = screen.getByTestId("summary-toggle");
    const stats = screen.getByTestId("summary-top-velocity");
    expect(toggle).not.toHaveAccessibleName(/[▸▾]/);
    // 箭頭不念，報讀只能從 aria-expanded 知道開著沒有：值要跟面板一起變
    expect(stats).toBeVisible();
    expect(toggle).toHaveAttribute("aria-expanded", "true");

    await user.click(toggle);
    expect(stats).not.toBeVisible();
    expect(toggle).toHaveAttribute("aria-expanded", "false");

    // 收合會記在 localStorage：點回去，不把收合狀態留給同檔之後的測試
    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
  });

  it("does not show the summary, nor read how many repos have signals, while nothing is tracked", () => {
    // 摘要面板自己讀訊號摘要：清單是空的時候不掛上，也就不多打一次請求
    mockState.repos = [];

    render(<Watchlist />);

    expect(screen.queryByTestId("summary-panel")).not.toBeInTheDocument();
  });

  it.each([
    [
      "could not be read",
      false,
      "Some cards' badges and signal counts couldn't be loaded, so those cards may be missing their HN badge or ⚡ signal count.",
    ],
    [
      "were not updated",
      true,
      "Some cards' badges and signal counts couldn't be updated. Showing what was loaded earlier.",
    ],
  ] as const)(
    "says once above the list that some cards' badges and signal counts %s, with one retry",
    async (_what, showingEarlier, message) => {
      // 卡片自己讀的徽章與訊號數讀不到時，卡片上看起來就是「沒有」；每張卡各說一次會洗版，合起來說一次
      const user = userEvent.setup();
      const retry = vi.fn();
      mockState.repos = [makeRepo()];
      cardProblems.value = { failed: true, showingEarlier, inProgress: false, retry };
      try {
        render(<Watchlist />);
        const notice = screen.getByTestId("watchlist-card-data-load-error");
        expect(notice).toHaveTextContent(message);
        await user.click(within(notice).getByRole("button", { name: "Retry" }));
        expect(retry).toHaveBeenCalledTimes(1);
      } finally {
        cardProblems.value = {
          failed: false,
          showingEarlier: false,
          inProgress: false,
          retry: () => undefined,
        };
      }
    }
  );

  it("shows Retrying… on the card notice while the failed cards are read again", () => {
    mockState.repos = [makeRepo()];
    cardProblems.value = { failed: true, showingEarlier: false, inProgress: true, retry: vi.fn() };
    try {
      render(<Watchlist />);
      expect(
        within(screen.getByTestId("watchlist-card-data-load-error")).getByRole("button", {
          name: "Retrying…",
        })
      ).toBeInTheDocument();
    } finally {
      cardProblems.value = {
        failed: false,
        showingEarlier: false,
        inProgress: false,
        retry: () => undefined,
      };
    }
  });

  it.each([
    [true, true],
    [true, false],
    [false, true],
  ])(
    "tells the card notice whether the batch owns the cards (%s) and whether one is on its way (%s)",
    (batchOwnsData, loading) => {
      // 接手的那批在途時要留著上一次的說明、批次放棄時改看卡片自己的（見 useRepoCardLoadProblems）
      mockState.repos = [makeRepo()];
      batchLoader.batchOwnsData = batchOwnsData;
      batchLoader.loading = loading;
      try {
        render(<Watchlist />);
        expect(cardProblemsArgs.batch).toEqual({ batchOwnsData, batchLoading: loading });
      } finally {
        batchLoader.batchOwnsData = true;
        batchLoader.loading = false;
      }
    }
  );

  it("does not say anything about the cards when every card read went through", () => {
    mockState.repos = [makeRepo()];
    render(<Watchlist />);
    expect(screen.queryByTestId("watchlist-card-data-load-error")).not.toBeInTheDocument();
  });

  it("does not say anything about the count of repos with signals while it is still loading", () => {
    mockState.repos = [makeRepo()];
    signalSummary.value = signalSummaryQuery({ fetchStatus: "fetching" });

    render(<Watchlist />);

    expect(screen.getByTestId("summary-signal-count")).toHaveTextContent("—");
    expect(screen.queryByTestId("summary-signal-load-error")).not.toBeInTheDocument();
  });

  it("shows loading state", () => {
    mockSelectors.isInitializing = true;
    render(<Watchlist />);
    expect(screen.getByText("Loading...")).toBeInTheDocument();
  });

  it("shows connection error with retry button when there is no watchlist yet", async () => {
    const user = userEvent.setup();
    mockState.isConnected = false;
    mockState.reposLoad = { ready: false, failed: false, inProgress: false, retry: vi.fn() };
    render(<Watchlist />);
    expect(screen.getByText("Connecting...")).toBeInTheDocument();
    expect(
      screen.getByText("The app will automatically retry the connection.")
    ).toBeInTheDocument();
    await user.click(screen.getByText("Retry Now"));
    expect(mockHandleRetry).toHaveBeenCalled();
  });

  it.each([
    // 重連後清單第一次讀取：先換成載入中，那裡沒有標題
    ["through the loading screen", true],
    // 沒讀到過、但失敗過的清單，重連後再讀不算初始化（見 WatchlistContext 的 isInitializing）：直接換成清單頁
    ["straight", false],
  ])(
    "moves focus from Retry Now to the watchlist title once it is connected again (%s)",
    async (_name, throughLoading) => {
      const warn = vi.spyOn(logger, "warn");
      mockState.isConnected = false;
      mockState.reposLoad = { ready: false, failed: false, inProgress: false, retry: vi.fn() };
      const { rerender } = render(<Watchlist />);
      const retry = screen.getByText("Retry Now");
      retry.focus();
      expect(retry).toHaveFocus();

      mockState = { ...mockState, isConnected: true };
      if (throughLoading) {
        mockSelectors = { ...mockSelectors, isInitializing: true };
        rerender(<Watchlist />);
        await act(async () => {});
        expect(screen.getByText("Loading...")).toBeInTheDocument();
        expect(document.body).toHaveFocus();
        mockSelectors = { ...mockSelectors, isInitializing: false };
      }
      mockState = {
        ...mockState,
        reposLoad: { ready: true, failed: false, inProgress: false, retry: vi.fn() },
      };
      rerender(<Watchlist />);
      await act(async () => {});

      expect(screen.getByTestId("page-title")).toHaveFocus();
      expect(warn).not.toHaveBeenCalled();
      warn.mockRestore();
    }
  );

  it("keeps showing the watchlist when the engine stops responding after it was read", () => {
    // 中途斷線：清單照樣在，全域橫幅會說資料引擎沒有回應；換成連不上的畫面的話，已經讀到的清單跟著不見
    mockState.isConnected = false;
    mockState.repos = [makeRepo()];
    mockSelectors.displayedRepos = mockState.repos;

    render(<Watchlist />);

    expect(screen.getByText("facebook/react")).toBeInTheDocument();
    expect(screen.queryByText("Retry Now")).not.toBeInTheDocument();
  });

  it("says it is connecting to the engine, not that it shows cached data, while offline", () => {
    // 這個畫面只在資料引擎沒連上時出現，那時連線狀態不會是 offline（sidecar 的狀態排在斷網前面）：
    // 這條防的是有人再讓它依連線狀態換說法，不是重現一個走得到的情境
    mockLevel = "offline";
    mockState.isConnected = false;
    mockState.reposLoad = { ready: false, failed: false, inProgress: false, retry: vi.fn() };
    render(<Watchlist />);
    expect(screen.getByText("Connecting to StarScope engine. Please wait...")).toBeInTheDocument();
    expect(screen.queryByText(/Showing cached data/)).not.toBeInTheDocument();
  });

  it("shows empty state when no repos, routing to Discover as the primary path", async () => {
    const user = userEvent.setup();
    render(<Watchlist />);
    expect(screen.getByText("No repositories in your watchlist yet.")).toBeInTheDocument();
    // 主按鈕帶到探索頁；手動新增的入口在工具列，說明文字負責指路
    expect(screen.getByText(/Head over to Discover/)).toBeInTheDocument();
    await user.click(screen.getByTestId("empty-action"));
    expect(mockNavigateTo).toHaveBeenCalledWith("discovery");
  });

  it("renders repo cards when repos exist", () => {
    const repos = [makeRepo({ id: 1 }), makeRepo({ id: 2, full_name: "vuejs/vue" })];
    mockState.repos = repos;
    mockSelectors.displayedRepos = repos;
    render(<Watchlist />);
    expect(screen.getByText("facebook/react")).toBeInTheDocument();
    expect(screen.getByText("vuejs/vue")).toBeInTheDocument();
  });

  it("renders toolbar with add and refresh buttons", () => {
    render(<Watchlist />);
    expect(screen.getByLabelText("Add Repository")).toBeInTheDocument();
    expect(screen.getByLabelText("Refresh All")).toBeInTheDocument();
  });

  it("asks for the sort key that was pressed", async () => {
    mockState.repos = [makeRepo()];
    const user = userEvent.setup();
    render(<Watchlist />);
    await user.click(screen.getByRole("button", { name: "Stars" }));
    await user.click(screen.getByRole("button", { name: "Name" }));
    expect(mockSetSort.mock.calls).toEqual([["stars"], ["full_name"]]);
  });

  it("turns off only the sort keys that have no value for any tracked repo, and says why", () => {
    // 看的是整份清單，不是篩選後剩下的：換篩選不會改變哪些鍵能按
    const shown = makeRepo({ id: 1, velocity: null, stars_delta_7d: null, acceleration: null });
    const filteredOut = makeRepo({ id: 2, full_name: "vuejs/vue", acceleration: null });
    mockState.repos = [shown, filteredOut];
    mockSelectors.displayedRepos = [shown];
    render(<Watchlist />);

    const keys = within(screen.getByRole("toolbar", { name: "Sort:" })).getAllByRole("button");
    const marked = keys.filter((key) => key.matches(":disabled") || key.title !== "");
    expect(marked.map((key) => [key.textContent, key.matches(":disabled"), key.title])).toEqual([
      [
        "Accel",
        true,
        "No repository has a value to sort by here yet, usually because there isn't enough history",
      ],
    ]);
  });

  it("shows error banner and clears it on click", async () => {
    const user = userEvent.setup();
    mockState.error = { message: "Something went wrong", tone: "error" };
    render(<Watchlist />);
    expect(screen.getByRole("alert")).toHaveTextContent("Something went wrong");
    expect(screen.getByRole("alert")).not.toHaveClass("warning");
    await user.click(screen.getByLabelText("Close"));
    expect(mockClearError).toHaveBeenCalled();
  });

  it("tells the watchlist where its notices show while the page is on screen", () => {
    // 全部重新整理失敗時就不另外跳 toast（同一句講兩次）；離開這一頁要取消，不然別頁就看不到
    const { unmount } = render(<Watchlist />);
    expect(mockRegisterErrorBanner).toHaveBeenCalledTimes(1);
    expect(mockUnregisterErrorBanner).not.toHaveBeenCalled();
    unmount();
    expect(mockUnregisterErrorBanner).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["still loading", { isInitializing: true }, {}],
    [
      "cannot reach the engine",
      {},
      {
        isConnected: false,
        reposLoad: { ready: false, failed: false, inProgress: false, retry: vi.fn() },
      },
    ],
  ])("does not claim its notices show while it is %s", (_name, selectors, state) => {
    // 這兩種畫面沒有橫幅：登記了的話，全部重新整理失敗就哪裡都沒說
    mockSelectors = { ...mockSelectors, ...selectors };
    mockState = { ...mockState, ...state };
    render(<Watchlist />);
    expect(mockRegisterErrorBanner).not.toHaveBeenCalled();
  });

  it("takes what a partly finished batch did out of the current selection", async () => {
    // 接到 useSelectionMode.deselect（從當下的選取拿掉）：接成 selectAll 的話選取會被整組換掉，
    // 處理中又選的被吃掉、離開了選取模式的卡片還留著外框
    const user = userEvent.setup();
    const repos = [makeRepo({ id: 1 }), makeRepo({ id: 2, name: "vue", full_name: "vuejs/vue" })];
    mockState.repos = repos;
    mockSelectors.displayedRepos = repos;
    Object.assign(selectionState, {
      isActive: true,
      selectedIds: new Set([1, 2]),
      selectedCount: 2,
    });
    mockBatchRefresh.mockResolvedValue({
      success: 1,
      failed: 1,
      total: 2,
      doneIds: [1],
      rateLimited: false,
      failures: { timedOut: 0, goneFromGitHub: 0, quota: 0, other: 1 },
      otherErrors: [new Error("boom")],
    });
    render(<Watchlist />);

    await user.click(screen.getByTestId("batch-refresh"));

    await waitFor(() => expect(mockDeselect).toHaveBeenCalledWith([1]));
    expect(mockSelectAll).not.toHaveBeenCalled();
    expect(mockExitSelection).not.toHaveBeenCalled();
  });

  it("takes what a finished batch did out of the selection instead of leaving selection mode", async () => {
    // 接到 useSelectionMode.finish（拿掉做完的、空了才離開）：接成 exit 的話處理中又選的一起清掉，
    // 處理中離開又重新進入的選取模式也被關掉
    const user = userEvent.setup();
    const repos = [makeRepo({ id: 1 }), makeRepo({ id: 2, name: "vue", full_name: "vuejs/vue" })];
    mockState.repos = repos;
    mockSelectors.displayedRepos = repos;
    Object.assign(selectionState, {
      isActive: true,
      selectedIds: new Set([1, 2]),
      selectedCount: 2,
    });
    mockBatchRefresh.mockResolvedValue({
      success: 2,
      failed: 0,
      total: 2,
      doneIds: [1, 2],
      rateLimited: false,
      failures: { timedOut: 0, goneFromGitHub: 0, quota: 0, other: 0 },
      otherErrors: [],
    });
    render(<Watchlist />);

    await user.click(screen.getByTestId("batch-refresh"));

    await waitFor(() => expect(mockFinish).toHaveBeenCalledWith([1, 2]));
    expect(mockExitSelection).not.toHaveBeenCalled();
    expect(mockSuccess).toHaveBeenCalledWith("Batch operation completed");
  });

  it.each([
    { label: "all done: finish", success: 2, doneIds: [1, 2], pressed: "finish" as const },
    { label: "partly done: deselect", success: 1, doneIds: [1], pressed: "deselect" as const },
  ])(
    "uses what it had when pressed after selection mode was left and entered again ($label)",
    async ({ success, doneIds, pressed }) => {
      // 處理中離開選取模式：批次列跟著拿掉，再進入時掛上新的一個。按下時那一個做完時要用按下時那一段的
      // deselect／finish（它們只動那一段，見 useSelectionMode）；改成讀最新的選取的話，會動到重新進入之後選的
      const user = userEvent.setup();
      const repos = [makeRepo({ id: 1 }), makeRepo({ id: 2, name: "vue", full_name: "vuejs/vue" })];
      mockState.repos = repos;
      mockSelectors.displayedRepos = repos;
      Object.assign(selectionState, {
        isActive: true,
        selectedIds: new Set([1, 2]),
        selectedCount: 2,
      });
      let settle: (value: unknown) => void = () => {};
      mockBatchRefresh.mockReturnValue(new Promise((resolve) => (settle = resolve)));
      const { rerender } = render(<Watchlist />);
      await user.click(screen.getByTestId("batch-refresh"));

      Object.assign(selectionState, { isActive: false, selectedIds: new Set(), selectedCount: 0 });
      rerender(<Watchlist />);
      expect(screen.queryByTestId("batch-refresh")).not.toBeInTheDocument();
      const later = { deselect: vi.fn(), finish: vi.fn() };
      Object.assign(selectionFns, later);
      Object.assign(selectionState, {
        isActive: true,
        selectedIds: new Set([1]),
        selectedCount: 1,
      });
      rerender(<Watchlist />);

      await act(async () =>
        settle({
          success,
          failed: 2 - success,
          total: 2,
          doneIds,
          rateLimited: false,
          failures: { timedOut: 0, goneFromGitHub: 0, quota: 0, other: 2 - success },
          otherErrors: success === 2 ? [] : [new Error("boom")],
        })
      );

      const atPress = pressed === "finish" ? mockFinish : mockDeselect;
      expect(atPress).toHaveBeenCalledWith(doneIds);
      expect(later.finish).not.toHaveBeenCalled();
      expect(later.deselect).not.toHaveBeenCalled();
    }
  );

  it("shows a timeout in the banner as a warning, not as a red alert", () => {
    mockState.error = { message: "No response yet", tone: "warning" };
    render(<Watchlist />);
    expect(screen.getByRole("status")).toHaveTextContent("No response yet");
    // 警告色靠這個 class（測試沒有載入 CSS，顏色本身由 App.css 的 .error-banner.warning 給）
    expect(screen.getByRole("status")).toHaveClass("error-banner", "warning");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows 'no results' empty state when search has no matches", () => {
    mockState.repos = [makeRepo()];
    mockSelectors.displayedRepos = [];
    mockState.filters.searchQuery = "nonexistent";
    render(<Watchlist />);
    expect(screen.getByText("No repositories match your search.")).toBeInTheDocument();
  });

  it("shows 'no category' empty state when category filter has no matches", () => {
    mockState.repos = [makeRepo()];
    mockSelectors.displayedRepos = [];
    mockState.filters.selectedCategoryId = 5;
    mockState.filters.searchQuery = "";
    render(<Watchlist />);
    expect(screen.getByText("No repositories in this category.")).toBeInTheDocument();
  });

  it("shows filter indicator when category is selected", () => {
    const repos = [makeRepo()];
    mockState.repos = repos;
    mockSelectors.displayedRepos = repos;
    mockState.filters.selectedCategoryId = 3;
    render(<Watchlist />);
    expect(screen.getByText(/Showing \d+ of \d+ repos/)).toBeInTheDocument();
  });

  it("shows filter indicator when search query is active", () => {
    const repos = [makeRepo()];
    mockState.repos = repos;
    mockSelectors.displayedRepos = repos;
    mockState.filters.searchQuery = "react";
    render(<Watchlist />);
    expect(screen.getByText(/Showing \d+ of \d+ repos/)).toBeInTheDocument();
  });

  it("calls openAddDialog when Add Repo button is clicked", async () => {
    const user = userEvent.setup();
    render(<Watchlist />);
    await user.click(screen.getByTestId("add-repo-btn"));
    expect(mockOpenDialog).toHaveBeenCalled();
  });

  it("calls handleRefreshAll when Refresh All button is clicked", async () => {
    const repos = [makeRepo()];
    mockState.repos = repos;
    mockSelectors.displayedRepos = repos;

    const user = userEvent.setup();
    render(<Watchlist />);
    await user.click(screen.getByTestId("refresh-all-btn"));
    expect(mockHandleRefreshAll).toHaveBeenCalled();
  });

  it("shows 'Refreshing...' when isRefreshing is true", () => {
    mockSelectors.isRefreshing = true;
    render(<Watchlist />);
    expect(screen.getByText("Refreshing...")).toBeInTheDocument();
  });

  it("shows 'Calculating...' when isRecalculating is true", () => {
    mockSelectors.isRecalculating = true;
    render(<Watchlist />);
    expect(screen.getByText("Calculating...")).toBeInTheDocument();
  });

  it("renders virtual list for repos", () => {
    const repos = [
      makeRepo({ id: 1 }),
      makeRepo({ id: 2, full_name: "vuejs/vue" }),
      makeRepo({ id: 3, full_name: "angular/angular" }),
    ];
    mockState.repos = repos;
    mockSelectors.displayedRepos = repos;
    render(<Watchlist />);
    expect(screen.getByTestId("repo-card-1")).toBeInTheDocument();
    expect(screen.getByTestId("repo-card-2")).toBeInTheDocument();
    expect(screen.getByTestId("repo-card-3")).toBeInTheDocument();
  });

  it("shows page title with correct text", () => {
    render(<Watchlist />);
    expect(screen.getByTestId("page-title")).toHaveTextContent("Watchlist");
  });

  it("says the watchlist failed to load instead of claiming it is empty", () => {
    // 讀不到時說「追蹤清單中還沒有儲存庫」再給一顆去探索的按鈕，使用者會以為追蹤的專案不見了
    mockState.reposLoad = { ready: false, failed: true, inProgress: false, retry: vi.fn() };
    render(<Watchlist />);

    expect(screen.getByTestId("watchlist-load-error")).toHaveTextContent(
      "Couldn't load your watchlist."
    );
    expect(screen.queryByText("No repositories in your watchlist yet.")).not.toBeInTheDocument();
  });

  it("loads the watchlist again when retry is pressed on the load error", async () => {
    const user = userEvent.setup();
    const retry = vi.fn();
    mockState.reposLoad = { ready: false, failed: true, inProgress: false, retry };
    render(<Watchlist />);

    await user.click(
      within(screen.getByTestId("watchlist-load-error")).getByRole("button", { name: "Retry" })
    );

    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("keeps the repos on screen and says so when a reload fails", () => {
    const repos = [makeRepo({ id: 1 })];
    mockState.repos = repos;
    mockSelectors.displayedRepos = repos;
    mockState.reposLoad = { ready: true, failed: true, inProgress: false, retry: vi.fn() };
    render(<Watchlist />);

    expect(screen.getByTestId("watchlist-load-error")).toHaveTextContent(
      "Couldn't update your watchlist. Showing what was loaded earlier."
    );
    expect(screen.getByTestId("repo-card-1")).toBeInTheDocument();
  });

  it("does not claim the watchlist is empty before it has been read", () => {
    // 查詢暫停時頁面照常畫出來，但追蹤清單還沒讀到
    mockState.reposLoad = { ready: false, failed: false, inProgress: false, retry: vi.fn() };
    render(<Watchlist />);

    expect(screen.queryByText("No repositories in your watchlist yet.")).not.toBeInTheDocument();
    expect(screen.queryByTestId("watchlist-load-error")).not.toBeInTheDocument();
  });

  it("does not claim the watchlist is empty when reloading an empty watchlist fails", () => {
    // 上一次讀到的是空清單，不代表現在還是空的
    mockState.reposLoad = { ready: true, failed: true, inProgress: false, retry: vi.fn() };
    render(<Watchlist />);

    // 畫面上沒有之前讀到的東西（空的說明也收起來了）：照樣說讀不到，不說「顯示的是之前讀到的內容」
    expect(screen.getByTestId("watchlist-load-error")).toHaveTextContent(
      "Couldn't load your watchlist."
    );
    expect(screen.queryByText("No repositories in your watchlist yet.")).not.toBeInTheDocument();
  });

  it("says a repo is already on the watchlist instead of claiming it was added", async () => {
    mockAddRepo.mockResolvedValue({ success: true, alreadyTracked: true });
    render(<Watchlist />);

    await userEvent.click(screen.getByTestId("dialog-add"));

    expect(mockInfo).toHaveBeenCalledWith("Already on your watchlist.");
    expect(mockSuccess).not.toHaveBeenCalled();
  });

  it.each([
    ["added" as const, "true"],
    ["alreadyTracked" as const, "true"],
    [null, "false"],
  ])(
    "tells the dialog whether the watchlist read again shows the repo after no response (%s)",
    (said, passed) => {
      mockState.dialogAddedMeanwhile = said;
      render(<Watchlist />);

      expect(screen.getByTestId("dialog-added-meanwhile")).toHaveAttribute(
        "data-added-meanwhile",
        passed
      );
    }
  );

  it("treats a repo the dialog finds added after no response like one just added: closes and says it was added", async () => {
    const { rerender } = render(<Watchlist />);
    mockState = { ...mockState, dialogAddedMeanwhile: "added" };
    rerender(<Watchlist />);

    await userEvent.click(screen.getByTestId("dialog-added-meanwhile"));

    expect(mockCloseDialog).toHaveBeenCalledTimes(1);
    expect(mockSuccess).toHaveBeenCalledWith("Repository added to watchlist");
    expect(mockInfo).not.toHaveBeenCalled();
  });

  it("says it was already on the watchlist when it was there when pressed, as the server would have", async () => {
    // 先在 dialogAddedMeanwhile 還是 null 時畫過一次：對話框要呼叫它有值之後那次 render 的 callback。
    // 舊的 callback 拿到的是 null、會說成已加入，所以要用 alreadyTracked 才分得出來
    const { rerender } = render(<Watchlist />);
    mockState = { ...mockState, dialogAddedMeanwhile: "alreadyTracked" };
    rerender(<Watchlist />);

    await userEvent.click(screen.getByTestId("dialog-added-meanwhile"));

    expect(mockCloseDialog).toHaveBeenCalledTimes(1);
    expect(mockInfo).toHaveBeenCalledWith("Already on your watchlist.");
    expect(mockSuccess).not.toHaveBeenCalled();
  });

  it("passes the tracked list's dataUpdatedAt to the batch loader as its data version", () => {
    // 卡片的訊號與徽章由批次載入另外抓：追蹤清單重讀過，就要讓它知道資料換了版本
    batchLoader.reposVersion = 111;
    const { rerender } = render(<Watchlist />);
    expect(batchLoader.useWindowedBatchRepoData).toHaveBeenLastCalledWith(
      expect.any(Array),
      expect.objectContaining({ dataVersion: 111 })
    );

    batchLoader.reposVersion = 222;
    rerender(<Watchlist />);
    expect(batchLoader.useWindowedBatchRepoData).toHaveBeenLastCalledWith(
      expect.any(Array),
      expect.objectContaining({ dataVersion: 222 })
    );
    // 只讀版本：追蹤清單由 WatchlistContext 讀，這裡不另外發請求
    expect(batchLoader.useReposQuery).toHaveBeenCalledWith({ enabled: false });
  });
});
