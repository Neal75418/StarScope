import type { ReactNode, RefObject } from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, act, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { Discovery } from "../Discovery";
import { ToastProvider } from "../../components/Toast";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { ApiError } from "../../api/types";
import { BATCH_ADD_FOLLOWUP_INTERVAL_MS, BATCH_ADD_TIMEOUT_MS } from "../../constants/api";

/** 畫面上某一類 toast 的文字；沒有這類 toast 時是空陣列 */
function shownToasts(type: "success" | "warning" | "error" | "info"): string[] {
  return [...document.querySelectorAll(`.toast-${type} .toast-message`)].map(
    (el) => el.textContent ?? ""
  );
}

// 用真的 ToastProvider：mock 掉 useToast 只能驗「有呼叫」，看不出訊息有沒有出現在畫面上
function renderDiscovery() {
  return render(
    <ToastProvider>
      <Discovery />
    </ToastProvider>
  );
}

const mockAddRepo = vi.fn().mockResolvedValue({});
const mockHandleRefreshAll = vi.fn();
const mockInvalidateRepos = vi.fn();
const mockUnstarRepo = vi.fn();

let mockDiscoveryReturn: Record<string, unknown>;
let mockWatchlistRepos: {
  id: number;
  full_name: string;
  github_id?: number | null;
  velocity?: number | null;
  trend?: number | null;
}[];
/** 推薦區顯示的儲存庫；repo_id 是本機 id */
let mockRecs: { repo_id: number; full_name: string }[];
let mockReposLoad: { ready: boolean; failed: boolean; inProgress: boolean; retry: () => void };
/** 最近一次渲染的批次列拿到的 onDone。離開選取模式再進入會換成新的：要模擬「離開前送出的那一批做完」，得在再進入前先存下來 */
let mockBatchDone: ((ids: number[]) => void) | null = null;

// noinspection JSUnusedGlobalSymbols
vi.mock("../../hooks/useDiscovery", () => ({
  useDiscovery: () => mockDiscoveryReturn,
}));

vi.mock("../../contexts/WatchlistContext", () => ({
  useWatchlistState: () => ({
    repos: mockWatchlistRepos,
    reposLoad: mockReposLoad,
    loadingState: { type: "idle" },
    error: null,
    isConnected: true,
    ui: {
      dialog: { isOpen: false, error: null },
      removeConfirm: { isOpen: false, repoId: null, repoName: "" },
    },
    filters: { selectedCategoryId: null, searchQuery: "" },
  }),
  useWatchlistActions: () => ({
    refreshAll: mockHandleRefreshAll,
    invalidateRepos: mockInvalidateRepos,
    success: vi.fn(),
    error: vi.fn(),
    addRepo: mockAddRepo,
    fetchRepo: vi.fn(),
    recalculateAll: vi.fn(),
    openDialog: vi.fn(),
    closeDialog: vi.fn(),
    openRemoveConfirm: vi.fn(),
    closeRemoveConfirm: vi.fn(),
    confirmRemove: vi.fn(),
    cancelRemove: vi.fn(),
    setCategory: vi.fn(),
    setSearchQuery: vi.fn(),
    showToast: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
    clearError: vi.fn(),
    retry: vi.fn(),
  }),
}));

vi.mock("../../api/client", () => ({
  addRepo: (...args: unknown[]) => mockAddRepo(...args),
  unstarRepo: (...args: unknown[]) => mockUnstarRepo(...args),
}));

vi.mock("../../components/motion", () => ({
  AnimatedPage: ({ children, className }: { children: ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
}));

// noinspection JSUnusedGlobalSymbols
vi.mock("../../components/discovery", () => ({
  DiscoverySearchBar: ({
    onSearch,
    inputRef,
  }: {
    onSearch: (q: string) => void;
    inputRef?: RefObject<HTMLInputElement | null>;
  }) => (
    <input
      ref={inputRef}
      data-testid="search-bar"
      placeholder="Search..."
      onChange={(e) => onSearch(e.target.value)}
    />
  ),
  TrendingFilters: ({
    onSelectPeriod,
    activePeriod,
  }: {
    onSelectPeriod: (p: string) => void;
    activePeriod: string | null;
  }) => (
    <div data-testid="trending-filters">
      <button data-testid="period-daily" onClick={() => onSelectPeriod("daily")}>
        Daily
      </button>
      <span data-testid="active-period">{activePeriod ?? "none"}</span>
    </div>
  ),
  ActiveFilters: ({
    keyword,
    period,
    language,
    onRemoveKeyword,
    onRemovePeriod,
    onRemoveLanguage,
    onClearAll,
  }: {
    keyword?: string;
    period?: string;
    language?: string;
    onRemoveKeyword: () => void;
    onRemovePeriod: () => void;
    onRemoveLanguage: () => void;
    onClearAll: () => void;
  }) => (
    <div data-testid="active-filters">
      {keyword && (
        <span data-testid="active-keyword">
          {keyword}
          <button data-testid="remove-keyword" onClick={onRemoveKeyword}>
            x
          </button>
        </span>
      )}
      {period && (
        <span data-testid="active-period-label">
          {period}
          <button data-testid="remove-period" onClick={onRemovePeriod}>
            x
          </button>
        </span>
      )}
      {language && (
        <span data-testid="active-language">
          {language}
          <button data-testid="remove-language" onClick={onRemoveLanguage}>
            x
          </button>
        </span>
      )}
      <button data-testid="clear-all" onClick={onClearAll}>
        Clear All
      </button>
    </div>
  ),
  DiscoveryFilters: () => <div data-testid="discovery-filters" />,
  DiscoveryResults: ({
    repos,
    hasSearched,
    watchlistFullNames,
    watchlistGithubIds,
    watchlistSignalsByGithubId,
    onAddToWatchlist,
    addingRepoIds,
    isSelectionMode,
    selectedIds,
    onToggleSelection,
    onEnterSelectionMode,
    onExitSelectionMode,
  }: {
    repos: { id: number; full_name: string; owner: string; name: string }[];
    hasSearched: boolean;
    watchlistFullNames: Set<string>;
    watchlistGithubIds?: Set<number>;
    watchlistSignalsByGithubId?: Map<number, { velocity: number | null; trend: number | null }>;
    onAddToWatchlist: (repo: {
      id: number;
      full_name: string;
      owner: string;
      name: string;
    }) => void;
    addingRepoIds: Set<number>;
    isSelectionMode: boolean;
    selectedIds: Set<number>;
    onToggleSelection: (id: number) => void;
    onEnterSelectionMode: () => void;
    onExitSelectionMode: () => void;
  }) => (
    <div data-testid="discovery-results">
      <span data-testid="signals-by-github-id">
        {JSON.stringify([...(watchlistSignalsByGithubId ?? [])])}
      </span>
      {hasSearched ? `${repos.length} results` : "Start searching"}
      {isSelectionMode ? (
        <button data-testid="exit-selection" onClick={onExitSelectionMode}>
          Cancel
        </button>
      ) : (
        <button data-testid="enter-selection" onClick={onEnterSelectionMode}>
          Select
        </button>
      )}
      {repos.map((r) => (
        <div key={r.id} data-testid={`result-${r.id}`}>
          {r.full_name}
          {isSelectionMode && (
            <input
              type="checkbox"
              data-testid={`select-${r.id}`}
              checked={selectedIds.has(r.id)}
              onChange={() => onToggleSelection(r.id)}
            />
          )}
          {watchlistFullNames.has(r.full_name.toLowerCase()) || watchlistGithubIds?.has(r.id) ? (
            <span data-testid={`in-watchlist-${r.id}`}>In Watchlist</span>
          ) : (
            <button
              data-testid={`add-btn-${r.id}`}
              onClick={() => onAddToWatchlist(r)}
              disabled={addingRepoIds.has(r.id)}
            >
              Add
            </button>
          )}
        </div>
      ))}
    </div>
  ),
  RecommendedForYou: ({
    onAddToWatchlist,
    addingRepoIds,
  }: {
    onAddToWatchlist: (rec: { repo_id: number; full_name: string }) => void;
    addingRepoIds: Set<number>;
  }) => (
    <>
      {mockRecs.map((rec) => (
        <button
          key={rec.repo_id}
          data-testid={`rec-add-${rec.repo_id}`}
          onClick={() => onAddToWatchlist(rec)}
          disabled={addingRepoIds.has(rec.repo_id)}
        />
      ))}
    </>
  ),
  BatchAddBar: ({
    selectedRepos,
    onDone,
  }: {
    selectedRepos: { id: number }[];
    onDone: (ids: number[]) => void;
  }) => {
    mockBatchDone = onDone;
    return (
      <div data-testid="batch-bar">
        <span data-testid="batch-count">{selectedRepos.length}</span>
        <span data-testid="batch-ids">{selectedRepos.map((r) => r.id).join(",")}</span>
      </div>
    );
  },
  // 讓 mock 能觸發真正的 handler：Discovery 的 feed 處理邏輯（要不要重抓全部）
  // 只有在這裡才測得到
  ForYouFeed: ({
    onAddToWatchlist,
    onUnstar,
    watchlistFullNames,
    watchlistGithubIds,
  }: {
    onAddToWatchlist: (item: {
      owner: string;
      name: string;
      full_name: string;
      github_id?: number;
    }) => void;
    onUnstar: (item: { full_name: string; github_id?: number }) => void;
    watchlistFullNames: Set<string>;
    watchlistGithubIds?: Set<number>;
  }) => (
    <div data-testid="for-you-feed">
      <span data-testid="feed-github-ids">{[...(watchlistGithubIds ?? [])].join(",")}</span>
      <span data-testid="feed-full-names">{[...watchlistFullNames].sort().join(",")}</span>
      <button
        data-testid="stub-feed-add-stale"
        onClick={() =>
          onAddToWatchlist({ owner: "a", name: "old", full_name: "a/old", github_id: 77 })
        }
      />
      <button
        data-testid="stub-feed-unstar-stale"
        onClick={() => onUnstar({ full_name: "a/old", github_id: 77 })}
      />
      <button
        data-testid="stub-feed-add"
        onClick={() => onAddToWatchlist({ owner: "a", name: "one", full_name: "a/one" })}
      />
      <button data-testid="stub-feed-unstar" onClick={() => onUnstar({ full_name: "a/one" })} />
      <button
        data-testid="stub-feed-unstar-renamed"
        onClick={() => onUnstar({ full_name: "a/new", github_id: 77 })}
      />
    </div>
  ),
}));

describe("Discovery", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockWatchlistRepos = [];
    mockRecs = [];
    mockReposLoad = { ready: true, failed: false, inProgress: false, retry: vi.fn() };
    mockBatchDone = null;
    mockDiscoveryReturn = {
      repos: [],
      totalCount: 0,
      hasMore: false,
      loading: false,
      status: {
        load: { ready: true, failed: false, inProgress: false, retry: vi.fn() },
        refreshFailed: false,
        nextPageFailed: false,
        nextPageInProgress: false,
        retryNextPage: vi.fn(),
        failureMessage: null,
      },
      keyword: "",
      period: null,
      filters: { language: undefined },
      hasSearched: false,
      setKeyword: vi.fn(),
      setPeriod: vi.fn(),
      setFilters: vi.fn(),
      removeKeyword: vi.fn(),
      removePeriod: vi.fn(),
      removeLanguage: vi.fn(),
      removeTopic: vi.fn(),
      removeMinStars: vi.fn(),
      removeMaxStars: vi.fn(),
      removeLicense: vi.fn(),
      removeHideArchived: vi.fn(),
      reset: vi.fn(),
      loadMore: vi.fn(),
    };
  });

  it("renders page title and search bar", () => {
    renderDiscovery();
    expect(screen.getByText("Discover")).toBeInTheDocument();
    expect(screen.getByTestId("search-bar")).toBeInTheDocument();
  });

  it("renders all filter sections in search mode", () => {
    mockDiscoveryReturn.keyword = "react";
    renderDiscovery();
    expect(screen.getByTestId("trending-filters")).toBeInTheDocument();
    expect(screen.getByTestId("active-filters")).toBeInTheDocument();
    expect(screen.getByTestId("discovery-filters")).toBeInTheDocument();
  });

  it("hides active filters in feed mode (they do not apply to the feed)", () => {
    renderDiscovery();
    expect(screen.getByTestId("for-you-feed")).toBeInTheDocument();
    expect(screen.queryByTestId("active-filters")).not.toBeInTheDocument();
  });

  it("shows the For You feed by default when there is no search keyword", () => {
    renderDiscovery();
    expect(screen.getByTestId("for-you-feed")).toBeInTheDocument();
    expect(screen.queryByTestId("discovery-results")).not.toBeInTheDocument();
  });

  it("clicking a trending period switches from the For You feed to search results", async () => {
    const user = userEvent.setup();
    // useDiscovery 在此檔案是完整 mock（非 reactive）；先設好 period，模擬真實 hook 在
    // setPeriod("daily") 後、下次渲染會回傳的狀態。
    mockDiscoveryReturn.period = "daily";
    renderDiscovery();
    expect(screen.getByTestId("for-you-feed")).toBeInTheDocument();

    await user.click(screen.getByTestId("period-daily"));

    expect(mockDiscoveryReturn.setPeriod).toHaveBeenCalledWith("daily");
    expect(screen.getByTestId("discovery-results")).toBeInTheDocument();
    expect(screen.queryByTestId("for-you-feed")).not.toBeInTheDocument();
  });

  it("clearing all filters after browsing trending returns to the For You feed", async () => {
    const user = userEvent.setup();
    mockDiscoveryReturn.period = "daily";
    renderDiscovery();

    await user.click(screen.getByTestId("period-daily"));
    expect(screen.getByTestId("discovery-results")).toBeInTheDocument();

    await user.click(screen.getByTestId("clear-all"));

    expect(mockDiscoveryReturn.reset).toHaveBeenCalled();
    expect(screen.getByTestId("for-you-feed")).toBeInTheDocument();
    expect(screen.queryByTestId("discovery-results")).not.toBeInTheDocument();
  });

  it("removing the period chip individually (not Clear all) returns to the For You feed", async () => {
    const user = userEvent.setup();
    mockDiscoveryReturn.period = "daily";
    const { rerender } = renderDiscovery();

    await user.click(screen.getByTestId("period-daily"));
    expect(screen.getByTestId("discovery-results")).toBeInTheDocument();

    await user.click(screen.getByTestId("remove-period"));
    expect(mockDiscoveryReturn.removePeriod).toHaveBeenCalled();

    // 同上：手動同步 removePeriod 後 period 應變成的值（真實 hook 的 setPeriod(undefined)），
    // 並重新渲染，驗證「未按 Clear all、只移除 period chip」也能回到 feed。
    mockDiscoveryReturn.period = null;
    rerender(
      <ToastProvider>
        <Discovery />
      </ToastProvider>
    );

    expect(screen.getByTestId("for-you-feed")).toBeInTheDocument();
    expect(screen.queryByTestId("discovery-results")).not.toBeInTheDocument();
  });

  it("shows initial state before search", () => {
    // 設了關鍵字就換成結果區，頁面把 hasSearched（這裡是 false）傳進去。
    // 「Start searching」是本檔假元件的字，真的 DiscoveryResults 這時說什麼這裡看不到
    mockDiscoveryReturn.keyword = "react";
    renderDiscovery();
    expect(screen.getByText("Start searching")).toBeInTheDocument();
  });

  it("shows results after search", () => {
    mockDiscoveryReturn.keyword = "react";
    mockDiscoveryReturn.hasSearched = true;
    mockDiscoveryReturn.repos = [
      { id: 1, full_name: "facebook/react", owner: "facebook", name: "react" },
      { id: 2, full_name: "vuejs/vue", owner: "vuejs", name: "vue" },
    ];
    renderDiscovery();
    expect(screen.getByText("2 results")).toBeInTheDocument();
  });

  describe("selecting results to add together", () => {
    const result = (id: number) => ({
      id,
      full_name: `o/r${id}`,
      owner: "o",
      name: `r${id}`,
    });

    beforeEach(() => {
      mockDiscoveryReturn.keyword = "react";
      mockDiscoveryReturn.hasSearched = true;
    });

    function select(...ids: number[]) {
      fireEvent.click(screen.getByTestId("enter-selection"));
      for (const id of ids) fireEvent.click(screen.getByTestId(`select-${id}`));
    }

    it("a new search keeps only the selected results it still shows: the count matches what would be sent", () => {
      mockDiscoveryReturn.repos = [result(1), result(2)];
      const { rerender } = renderDiscovery();
      select(1, 2);
      expect(screen.getByTestId("batch-count")).toHaveTextContent("2");

      mockDiscoveryReturn.repos = [result(2), result(3)];
      rerender(
        <ToastProvider>
          <Discovery />
        </ToastProvider>
      );

      expect(screen.getByTestId("batch-count")).toHaveTextContent("1");
      expect(screen.getByTestId("batch-ids")).toHaveTextContent("2");
    });

    /** 換成新條件、還沒讀到的那一段：結果是空的 */
    function showUnreadSearch(load: { inProgress: boolean; failed: boolean }, loading: boolean) {
      const status = mockDiscoveryReturn.status as { load: object };
      mockDiscoveryReturn.repos = [];
      mockDiscoveryReturn.loading = loading;
      mockDiscoveryReturn.status = { ...status, load: { ...status.load, ready: false, ...load } };
    }

    function rerenderPage(rerender: (ui: ReactNode) => void) {
      rerender(
        <ToastProvider>
          <Discovery />
        </ToastProvider>
      );
    }

    // 新條件（含切換介面語言）讀到之前結果是空的：這時修剪的話，新結果裡也有的會一起被清掉，讀不到之後重試成功也回不來
    it.each<[string, { inProgress: boolean; failed: boolean }, boolean]>([
      ["are being read", { inProgress: true, failed: false }, true],
      // 斷線暫停：fetchStatus 是 paused，isFetching（loading）是 false
      ["wait for the connection", { inProgress: true, failed: false }, false],
      ["couldn't be read", { inProgress: false, failed: true }, false],
    ])(
      "a new search keeps the selection while its results %s, then only the ones it shows stay",
      (_label, load, loading) => {
        mockDiscoveryReturn.repos = [result(1), result(2)];
        const settledStatus = mockDiscoveryReturn.status;
        const { rerender } = renderDiscovery();
        select(1, 2);

        showUnreadSearch(load, loading);
        rerenderPage(rerender);
        mockDiscoveryReturn.repos = [result(1), result(3)];
        mockDiscoveryReturn.loading = false;
        mockDiscoveryReturn.status = settledStatus;
        rerenderPage(rerender);

        expect(screen.getByTestId("batch-ids")).toHaveTextContent("1");
        expect(screen.getByTestId("select-1")).toBeChecked();
        expect(screen.getByTestId("select-3")).not.toBeChecked();
      }
    );

    // 回到看過但過期的條件：畫面上先是以前讀到的快取，同時在重讀；用快取修剪的話，新結果裡才有的會先被清掉
    it.each<[string, boolean]>([
      ["being read again", true],
      ["waiting for the connection to read them again", false],
    ])(
      "going back to an earlier search whose cached results are %s keeps the selection until the new ones arrive",
      (_label, loading) => {
        mockDiscoveryReturn.repos = [result(1), result(2)];
        const settledStatus = mockDiscoveryReturn.status as { load: object };
        const { rerender } = renderDiscovery();
        select(1);

        mockDiscoveryReturn.repos = [result(5), result(6)];
        mockDiscoveryReturn.loading = loading;
        mockDiscoveryReturn.status = {
          ...settledStatus,
          load: { ...settledStatus.load, ready: true, inProgress: true },
        };
        rerenderPage(rerender);
        mockDiscoveryReturn.repos = [result(1), result(5)];
        mockDiscoveryReturn.loading = false;
        mockDiscoveryReturn.status = settledStatus;
        rerenderPage(rerender);

        expect(screen.getByTestId("select-1")).toBeChecked();
        expect(screen.getByTestId("batch-ids")).toHaveTextContent("1");
      }
    );

    it("going back to the recommendations clears the selection", () => {
      mockDiscoveryReturn.repos = [result(1), result(2)];
      const settledStatus = mockDiscoveryReturn.status;
      const { rerender } = renderDiscovery();
      select(1, 2);

      mockDiscoveryReturn.keyword = "";
      showUnreadSearch({ inProgress: false, failed: false }, false);
      rerenderPage(rerender);
      expect(screen.getByTestId("for-you-feed")).toBeInTheDocument();
      mockDiscoveryReturn.keyword = "react";
      mockDiscoveryReturn.repos = [result(1), result(2)];
      mockDiscoveryReturn.status = settledStatus;
      rerenderPage(rerender);

      expect(screen.getByTestId("select-1")).not.toBeChecked();
      expect(screen.getByTestId("select-2")).not.toBeChecked();
    });

    it("what was selected in an earlier search doesn't keep selection mode on after the batch", () => {
      // 上一組條件的選取看不到也不會送出：留著的話，送出這一組之後還算有選取，停在選取模式
      mockDiscoveryReturn.repos = [result(1), result(2)];
      const { rerender } = renderDiscovery();
      select(1);
      mockDiscoveryReturn.repos = [result(3), result(4)];
      rerender(
        <ToastProvider>
          <Discovery />
        </ToastProvider>
      );
      fireEvent.click(screen.getByTestId("select-3"));

      act(() => mockBatchDone?.([3]));

      expect(screen.queryByTestId("batch-bar")).not.toBeInTheDocument();
      expect(screen.getByTestId("enter-selection")).toBeInTheDocument();
    });

    it("loading more results keeps the selection", () => {
      mockDiscoveryReturn.repos = [result(1), result(2)];
      const { rerender } = renderDiscovery();
      select(1, 2);

      mockDiscoveryReturn.repos = [result(1), result(2), result(3)];
      rerender(
        <ToastProvider>
          <Discovery />
        </ToastProvider>
      );

      expect(screen.getByTestId("batch-count")).toHaveTextContent("2");
      expect(screen.getByTestId("batch-ids")).toHaveTextContent("1,2");
    });

    it("the batch finishing leaves selection mode", () => {
      mockDiscoveryReturn.repos = [result(1), result(2)];
      renderDiscovery();
      select(1, 2);

      act(() => mockBatchDone?.([1, 2]));

      expect(screen.queryByTestId("batch-bar")).not.toBeInTheDocument();
      expect(screen.getByTestId("enter-selection")).toBeInTheDocument();
    });

    it("left and came back while the batch was being sent: its finishing keeps what was selected since", () => {
      mockDiscoveryReturn.repos = [result(1), result(2), result(3)];
      renderDiscovery();
      select(1, 2);
      const finishFirstBatch = mockBatchDone;
      fireEvent.click(screen.getByTestId("exit-selection"));
      select(3);

      act(() => finishFirstBatch?.([1, 2]));

      expect(screen.getByTestId("exit-selection")).toBeInTheDocument();
      expect(screen.getByTestId("batch-ids")).toHaveTextContent("3");
    });

    it("left and came back while the batch was being sent, picked the same one again: its finishing keeps it", () => {
      // 重新進入之後勾的是使用者這一次選的：拿掉的話選取空了，連選取模式一起離開
      mockDiscoveryReturn.repos = [result(1), result(2)];
      renderDiscovery();
      select(1);
      const finishFirstBatch = mockBatchDone;
      fireEvent.click(screen.getByTestId("exit-selection"));
      select(1);

      act(() => finishFirstBatch?.([1]));

      expect(screen.getByTestId("exit-selection")).toBeInTheDocument();
      expect(screen.getByTestId("batch-ids")).toHaveTextContent("1");
    });
  });

  it("passes getPeriodLabel result to ActiveFilters when period is set", () => {
    mockDiscoveryReturn.keyword = "react";
    mockDiscoveryReturn.period = "daily";
    renderDiscovery();
    expect(screen.getByTestId("active-period-label")).toHaveTextContent("Today");
  });

  it("passes 'This Week' label for weekly period", () => {
    mockDiscoveryReturn.keyword = "react";
    mockDiscoveryReturn.period = "weekly";
    renderDiscovery();
    expect(screen.getByTestId("active-period-label")).toHaveTextContent("This week");
  });

  it("passes 'This Month' label for monthly period", () => {
    mockDiscoveryReturn.keyword = "react";
    mockDiscoveryReturn.period = "monthly";
    renderDiscovery();
    expect(screen.getByTestId("active-period-label")).toHaveTextContent("This month");
  });

  it("does not show period label when period is null", () => {
    mockDiscoveryReturn.keyword = "react";
    renderDiscovery();
    expect(screen.queryByTestId("active-period-label")).not.toBeInTheDocument();
  });

  it("passes keyword to ActiveFilters when keyword is set", () => {
    mockDiscoveryReturn.keyword = "react";
    renderDiscovery();
    expect(screen.getByTestId("active-keyword")).toHaveTextContent("react");
  });

  it("does not show keyword filter when keyword is empty", () => {
    mockDiscoveryReturn.keyword = "";
    renderDiscovery();
    expect(screen.queryByTestId("active-keyword")).not.toBeInTheDocument();
  });

  it("calls discovery.reset when clear all is clicked", async () => {
    const user = userEvent.setup();
    mockDiscoveryReturn.keyword = "react";
    renderDiscovery();
    await user.click(screen.getByTestId("clear-all"));
    expect(mockDiscoveryReturn.reset).toHaveBeenCalled();
  });

  // toast 跟卡片分開顯示、同類型同一句只留一則：句子要寫是哪一個儲存庫，連著兩個失敗才不會只剩一則
  describe("add and unstar messages name the repository", () => {
    const twoResults = () => {
      mockDiscoveryReturn.keyword = "react";
      mockDiscoveryReturn.hasSearched = true;
      mockDiscoveryReturn.repos = [
        { id: 1, full_name: "facebook/react", owner: "facebook", name: "react" },
        { id: 2, full_name: "vercel/next.js", owner: "vercel", name: "next.js" },
      ];
    };

    it("a failed add says which repository was not added", async () => {
      twoResults();
      mockAddRepo.mockRejectedValueOnce(new ApiError(500, "Internal Server Error"));
      renderDiscovery();

      await userEvent.setup().click(screen.getByTestId("add-btn-1"));

      await waitFor(() =>
        expect(shownToasts("error")).toEqual([
          "facebook/react: Not added to your watchlist. Try again.",
        ])
      );
    });

    it("two adds failing for the same reason leave two messages", async () => {
      twoResults();
      // 用 Once：vi.clearAllMocks() 不清實作，持續的 mockRejectedValue 會漏到後面的測試
      mockAddRepo
        .mockRejectedValueOnce(new ApiError(500, "Internal Server Error"))
        .mockRejectedValueOnce(new ApiError(500, "Internal Server Error"));
      renderDiscovery();
      const user = userEvent.setup();

      await user.click(screen.getByTestId("add-btn-1"));
      await user.click(screen.getByTestId("add-btn-2"));

      await waitFor(() =>
        expect(shownToasts("error")).toEqual([
          "facebook/react: Not added to your watchlist. Try again.",
          "vercel/next.js: Not added to your watchlist. Try again.",
        ])
      );
    });

    it("says which repository was already tracked", async () => {
      twoResults();
      mockAddRepo.mockRejectedValueOnce(
        new ApiError(
          400,
          "Repository facebook/react is already in your watchlist",
          "ALREADY_TRACKED"
        )
      );
      renderDiscovery();

      await userEvent.setup().click(screen.getByTestId("add-btn-1"));

      await waitFor(() =>
        expect(shownToasts("info")).toEqual(["facebook/react: Already on your watchlist."])
      );
    });

    it("a failed unstar from the feed says which repository was not removed", async () => {
      mockWatchlistRepos = [{ id: 7, full_name: "a/one" }];
      mockUnstarRepo.mockRejectedValueOnce(new ApiError(502, "Upstream service unreachable"));
      renderDiscovery();

      fireEvent.click(screen.getByTestId("stub-feed-unstar"));

      await waitFor(() =>
        expect(shownToasts("error")).toEqual([
          "a/one: Not removed from your watchlist. GitHub returned an error or couldn't be reached. Try again later.",
        ])
      );
    });

    it("says which repository was already off the watchlist", async () => {
      mockWatchlistRepos = [{ id: 7, full_name: "a/one" }];
      mockUnstarRepo.mockRejectedValueOnce(new ApiError(404, "Repository not found"));
      renderDiscovery();

      fireEvent.click(screen.getByTestId("stub-feed-unstar"));

      await waitFor(() =>
        expect(shownToasts("info")).toEqual(["a/one: Already off your watchlist."])
      );
    });

    it("says which repository could not be unstarred before the watchlist has it", async () => {
      mockWatchlistRepos = [];
      renderDiscovery();

      fireEvent.click(screen.getByTestId("stub-feed-unstar"));

      await waitFor(() =>
        expect(shownToasts("error")).toEqual(["a/one: Not removed from your watchlist. Try again."])
      );
    });

    it("a timed-out add is a warning, not an error: it may still have gone through", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        twoResults();
        mockAddRepo.mockRejectedValueOnce(new ApiError(0, "Request timed out"));
        renderDiscovery();

        await userEvent
          .setup({ advanceTimers: vi.advanceTimersByTime })
          .click(screen.getByTestId("add-btn-1"));

        await waitFor(() => expect(shownToasts("warning")).toHaveLength(1));
        expect(shownToasts("error")).toEqual([]);
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }
    });

    it("a timed-out unstar is a warning, not an error", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        mockWatchlistRepos = [{ id: 7, full_name: "a/one" }];
        mockUnstarRepo.mockRejectedValueOnce(new ApiError(0, "Request timed out"));
        renderDiscovery();

        fireEvent.click(screen.getByTestId("stub-feed-unstar"));

        await waitFor(() => expect(shownToasts("warning")).toHaveLength(1));
        expect(shownToasts("error")).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  // 追蹤清單讀不到時手上是空陣列：結果全部標成沒追蹤。要說清楚，並給重試
  describe("when the watchlist could not be read", () => {
    it("says it can't tell which results are tracked, with a retry, when it was never read", async () => {
      const retry = vi.fn();
      mockReposLoad = { ready: false, failed: true, inProgress: false, retry };
      renderDiscovery();

      const banner = screen.getByTestId("discovery-watchlist-load-error");
      expect(banner).toHaveTextContent(
        "Couldn't load your watchlist, so it isn't clear which results you already track."
      );
      await userEvent.setup().click(within(banner).getByRole("button", { name: "Retry" }));
      expect(retry).toHaveBeenCalledTimes(1);
    });

    it("says it is retrying while the watchlist is read again", () => {
      mockReposLoad = { ready: false, failed: true, inProgress: true, retry: vi.fn() };
      renderDiscovery();

      // 看按鈕的名稱，不看整塊的文字：LoadError 把另一個狀態的字藏在 aria-hidden 的佔位裡，「Retrying」一直都在文字裡
      expect(
        within(screen.getByTestId("discovery-watchlist-load-error")).getByRole("button", {
          name: "Retrying…",
        })
      ).toHaveAttribute("aria-disabled", "true");
    });

    it.each([
      ["it was read and is up to date", { ready: true, failed: false }],
      // 讀到過、只是重讀失敗：標記是上一次讀到的，跟追蹤清單頁顯示的一樣
      ["it was read before and only the reread failed", { ready: true, failed: true }],
      ["it is still being read for the first time", { ready: false, failed: false }],
    ])("says nothing when %s", (_label, load) => {
      mockReposLoad = { ...load, inProgress: false, retry: vi.fn() };
      renderDiscovery();

      expect(screen.queryByTestId("discovery-watchlist-load-error")).not.toBeInTheDocument();
    });
  });

  it("adds repo to watchlist successfully", async () => {
    const user = userEvent.setup();
    mockDiscoveryReturn.keyword = "react";
    mockDiscoveryReturn.hasSearched = true;
    mockDiscoveryReturn.repos = [
      { id: 1, full_name: "facebook/react", owner: "facebook", name: "react" },
    ];
    renderDiscovery();
    await user.click(screen.getByTestId("add-btn-1"));
    expect(mockAddRepo).toHaveBeenCalledWith({ owner: "facebook", name: "react" });
    expect(await screen.findByText("Repository added to watchlist")).toBeInTheDocument();
  });

  it.each([
    { adding: "result", pressed: "add-btn-5", other: "rec-add-5" },
    { adding: "recommendation", pressed: "rec-add-5", other: "add-btn-5" },
  ])(
    "adding a $adding leaves the card in the other section alone even when their ids match",
    async ({ pressed, other }) => {
      // 搜尋結果的 id 是 GitHub id、推薦區的是本機 id：剛好同號的是兩個不同的儲存庫
      const user = userEvent.setup();
      let fail: (error: unknown) => void = () => {};
      mockAddRepo.mockReturnValueOnce(new Promise((_resolve, reject) => (fail = reject)));
      mockRecs = [{ repo_id: 5, full_name: "b/recommended" }];
      mockDiscoveryReturn.keyword = "react";
      mockDiscoveryReturn.hasSearched = true;
      mockDiscoveryReturn.repos = [{ id: 5, full_name: "a/found", owner: "a", name: "found" }];
      renderDiscovery();

      await user.click(screen.getByTestId(pressed));

      expect(screen.getByTestId(pressed)).toBeDisabled();
      expect(screen.getByTestId(other)).toBeEnabled();

      // 沒加入成功：可以再按一次
      await act(async () => fail(new ApiError(502, "GitHub API error")));
      expect(screen.getByTestId(pressed)).toBeEnabled();
    }
  );

  it("shows error toast when add to watchlist fails", async () => {
    const user = userEvent.setup();
    mockAddRepo.mockRejectedValueOnce(new Error("fail"));
    mockDiscoveryReturn.keyword = "react";
    mockDiscoveryReturn.hasSearched = true;
    mockDiscoveryReturn.repos = [
      { id: 1, full_name: "facebook/react", owner: "facebook", name: "react" },
    ];
    renderDiscovery();
    await user.click(screen.getByTestId("add-btn-1"));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Not added to your watchlist. Try again."
    );
  });

  it.each([
    [
      "the repository is gone from GitHub",
      new ApiError(404, "Resource not found: PUT star facebook/react", "GITHUB_NOT_FOUND"),
      "Not added to your watchlist. GitHub can't find this repository — it may have been deleted, renamed or made private.",
    ],
    [
      "GitHub's quota is used up",
      new ApiError(429, "GitHub API rate limit exceeded.", "GITHUB_RATE_LIMIT"),
      "Not added to your watchlist. GitHub's API quota is used up. Try again later.",
    ],
    [
      "the saved GitHub sign-in is no longer accepted",
      new ApiError(502, "GitHub API error: authentication failed", "GITHUB_AUTH_FAILED"),
      "Not added to your watchlist. GitHub rejected the saved sign-in — it may have expired or been revoked. Reconnect GitHub in Settings.",
    ],
  ])("says why adding failed when %s", async (_label, error, message) => {
    const user = userEvent.setup();
    mockAddRepo.mockRejectedValueOnce(error);
    mockDiscoveryReturn.keyword = "react";
    mockDiscoveryReturn.hasSearched = true;
    mockDiscoveryReturn.repos = [
      { id: 1, full_name: "facebook/react", owner: "facebook", name: "react" },
    ];
    renderDiscovery();
    await user.click(screen.getByTestId("add-btn-1"));
    expect(await screen.findByRole("alert")).toHaveTextContent(message);
  });

  it("says the repository is already tracked instead of reporting a failure", async () => {
    // 後端說「已經在追蹤清單」：結果就是使用者要的，不是失敗；卡片也要跟著變成已追蹤
    const user = userEvent.setup();
    mockAddRepo.mockRejectedValueOnce(
      new ApiError(400, "Repository facebook/react is already in your watchlist", "ALREADY_TRACKED")
    );
    mockDiscoveryReturn.keyword = "react";
    mockDiscoveryReturn.hasSearched = true;
    mockDiscoveryReturn.repos = [
      { id: 1, full_name: "facebook/react", owner: "facebook", name: "react" },
    ];
    renderDiscovery();

    await user.click(screen.getByTestId("add-btn-1"));

    await waitFor(() =>
      expect(document.querySelector(".toast-info")).toHaveTextContent("Already on your watchlist.")
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByTestId("in-watchlist-1")).toBeInTheDocument();
    expect(mockInvalidateRepos).toHaveBeenCalled();
  });

  it("rereads the watchlist after a failed add", async () => {
    // 有些失敗其實代表清單已經變了（逾時後伺服器做完、別處加過）：不重讀的話畫面停在舊的
    const user = userEvent.setup();
    mockAddRepo.mockRejectedValueOnce(new ApiError(500, "Internal Server Error"));
    mockDiscoveryReturn.keyword = "react";
    mockDiscoveryReturn.hasSearched = true;
    mockDiscoveryReturn.repos = [
      { id: 1, full_name: "facebook/react", owner: "facebook", name: "react" },
    ];
    renderDiscovery();

    await user.click(screen.getByTestId("add-btn-1"));

    await screen.findByRole("alert");
    expect(mockInvalidateRepos).toHaveBeenCalledTimes(1);
  });

  it("keeps rereading the watchlist for a while after an add times out", async () => {
    // 提示說清單會自己更新：伺服器可能晚一點才做完，只讀一次會停在做完之前的樣子
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      mockAddRepo.mockRejectedValueOnce(new ApiError(0, "Request timed out"));
      mockDiscoveryReturn.keyword = "react";
      mockDiscoveryReturn.hasSearched = true;
      mockDiscoveryReturn.repos = [
        { id: 1, full_name: "facebook/react", owner: "facebook", name: "react" },
      ];
      renderDiscovery();

      await user.click(screen.getByTestId("add-btn-1"));
      // 逾時的情境都在 fake timers 底下跑：後續的定期重讀是真的計時器的話，會留在 worker 裡干擾後面的測試
      await waitFor(() =>
        expect(shownToasts("warning")).toEqual([
          "facebook/react: No response yet, so it's unclear whether it was added. Your watchlist will update on its own over the next few minutes.",
        ])
      );
      const rightAfter = mockInvalidateRepos.mock.calls.length;

      await vi.advanceTimersByTimeAsync(BATCH_ADD_FOLLOWUP_INTERVAL_MS);
      expect(mockInvalidateRepos.mock.calls.length).toBe(rightAfter + 1);

      // 有期限：不會一直讀下去
      await vi.advanceTimersByTimeAsync(BATCH_ADD_TIMEOUT_MS);
      const afterWindow = mockInvalidateRepos.mock.calls.length;
      await vi.advanceTimersByTimeAsync(BATCH_ADD_TIMEOUT_MS);
      expect(mockInvalidateRepos.mock.calls.length).toBe(afterWindow);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not schedule more rereads after an ordinary failure", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      mockAddRepo.mockRejectedValueOnce(new ApiError(502, "Upstream service unreachable"));
      mockDiscoveryReturn.keyword = "react";
      mockDiscoveryReturn.hasSearched = true;
      mockDiscoveryReturn.repos = [
        { id: 1, full_name: "facebook/react", owner: "facebook", name: "react" },
      ];
      renderDiscovery();

      await user.click(screen.getByTestId("add-btn-1"));
      await screen.findByRole("alert");
      const rightAfter = mockInvalidateRepos.mock.calls.length;

      await vi.advanceTimersByTimeAsync(BATCH_ADD_TIMEOUT_MS);
      expect(mockInvalidateRepos.mock.calls.length).toBe(rightAfter);
    } finally {
      vi.useRealTimers();
    }
  });

  it("follows the watchlist again once it has caught up with a repo added here", async () => {
    // 剛加入時清單還沒重讀到它，先用本地記下的名字撐著；清單讀到之後就以清單為準——
    // 否則之後別處把它移出清單（同步、逾時後才做完的取消追蹤），這裡還一直顯示已追蹤
    const user = userEvent.setup();
    mockDiscoveryReturn.keyword = "react";
    mockDiscoveryReturn.hasSearched = true;
    mockDiscoveryReturn.repos = [
      { id: 1, full_name: "facebook/react", owner: "facebook", name: "react" },
    ];
    const view = renderDiscovery();
    await user.click(screen.getByTestId("add-btn-1"));
    expect(await screen.findByTestId("in-watchlist-1")).toBeInTheDocument();

    // 清單重讀了、但還沒包含它（請求是加入之前發的）：本地記下的名字要留著
    mockWatchlistRepos = [{ id: 5, full_name: "other/repo" }];
    view.rerender(
      <ToastProvider>
        <Discovery />
      </ToastProvider>
    );
    expect(screen.getByTestId("in-watchlist-1")).toBeInTheDocument();

    mockWatchlistRepos = [
      { id: 5, full_name: "other/repo" },
      { id: 9, full_name: "facebook/react" },
    ];
    view.rerender(
      <ToastProvider>
        <Discovery />
      </ToastProvider>
    );
    expect(screen.getByTestId("in-watchlist-1")).toBeInTheDocument();

    mockWatchlistRepos = [];
    view.rerender(
      <ToastProvider>
        <Discovery />
      </ToastProvider>
    );

    await waitFor(() => expect(screen.getByTestId("add-btn-1")).toBeInTheDocument());
  });

  it("follows the watchlist even when it caught up before the add response arrived", async () => {
    // 別處的重讀先讀到它、加入的回應才回來：之後的重讀資料相同，React Query 給的是同一個陣列，
    // 只看清單有沒有換的話，這時才記下的名字不會被收掉
    const user = userEvent.setup();
    mockDiscoveryReturn.keyword = "react";
    mockDiscoveryReturn.hasSearched = true;
    mockDiscoveryReturn.repos = [
      { id: 1, full_name: "facebook/react", owner: "facebook", name: "react" },
    ];
    let finishAdd: (value: unknown) => void = () => {};
    mockAddRepo.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishAdd = resolve;
        })
    );
    const view = renderDiscovery();
    await user.click(screen.getByTestId("add-btn-1"));

    mockWatchlistRepos = [{ id: 9, full_name: "facebook/react" }];
    view.rerender(
      <ToastProvider>
        <Discovery />
      </ToastProvider>
    );
    await act(async () => {
      finishAdd({ id: 9 });
    });
    expect(screen.getByTestId("in-watchlist-1")).toBeInTheDocument();

    mockWatchlistRepos = [];
    view.rerender(
      <ToastProvider>
        <Discovery />
      </ToastProvider>
    );

    await waitFor(() => expect(screen.getByTestId("add-btn-1")).toBeInTheDocument());
  });

  it("shows in-watchlist state for repos already in watchlist", () => {
    mockWatchlistRepos = [{ id: 1, full_name: "facebook/react" }];
    mockDiscoveryReturn.keyword = "react";
    mockDiscoveryReturn.hasSearched = true;
    mockDiscoveryReturn.repos = [
      { id: 1, full_name: "facebook/react", owner: "facebook", name: "react" },
    ];
    renderDiscovery();
    expect(screen.getByTestId("in-watchlist-1")).toBeInTheDocument();
  });

  it("knows a search result is tracked by its GitHub id when the local row still has the old name", () => {
    // 本機那一列還叫 facebook/react-old（還沒抓到改名），搜尋結果是 GitHub 上現在的名稱（id 就是 GitHub id）
    mockWatchlistRepos = [{ id: 1, full_name: "facebook/react-old", github_id: 10270250 }];
    mockDiscoveryReturn.keyword = "react";
    mockDiscoveryReturn.hasSearched = true;
    mockDiscoveryReturn.repos = [
      { id: 10270250, full_name: "facebook/react", owner: "facebook", name: "react" },
    ];
    renderDiscovery();
    expect(screen.getByTestId("in-watchlist-10270250")).toBeInTheDocument();
  });

  it("gives the results the velocity of tracked repositories by GitHub id", () => {
    // 本機那一列還是改名前的名稱時，用名稱對不上搜尋結果
    mockWatchlistRepos = [
      { id: 1, full_name: "a/old", github_id: 77, velocity: 5, trend: 1 },
      { id: 2, full_name: "a/legacy", github_id: null, velocity: 3, trend: 0 },
    ];
    mockDiscoveryReturn.keyword = "react";
    mockDiscoveryReturn.hasSearched = true;
    renderDiscovery();

    expect(screen.getByTestId("signals-by-github-id")).toHaveTextContent(
      JSON.stringify([[77, { velocity: 5, trend: 1 }]])
    );
  });

  it("gives the feed the GitHub ids of the watchlist", () => {
    mockWatchlistRepos = [
      { id: 5, full_name: "a/old", github_id: 77 },
      { id: 6, full_name: "a/legacy", github_id: null },
    ];
    renderDiscovery();

    expect(screen.getByTestId("feed-github-ids")).toHaveTextContent(/^77$/);
  });

  it("untracks the row with the same GitHub id even when another row holds the card's name", async () => {
    // 卡片停在推薦產生時的舊名 a/old；那個 repo 本機已經叫 a/new，a/old 現在是另一個追蹤中的 repo。
    // 先用名稱找會對那個 repo 取消 star
    mockWatchlistRepos = [
      { id: 5, full_name: "a/new", github_id: 77 },
      { id: 6, full_name: "a/old", github_id: 88 },
    ];
    mockUnstarRepo.mockResolvedValue(undefined);
    renderDiscovery();

    await userEvent.click(screen.getByTestId("stub-feed-unstar-stale"));

    expect(mockUnstarRepo).toHaveBeenCalledWith(5);
    expect(mockUnstarRepo).not.toHaveBeenCalledWith(6);
  });

  it("lets go of a name added here once the watchlist has the repo under its new name", async () => {
    // 從名稱過期的卡片加入：清單重讀後是新名稱，只比名稱的話本地記下的舊名永遠收不掉，
    // 之後它被移出清單（背景同步等），這裡還一直顯示已追蹤
    const user = userEvent.setup();
    mockDiscoveryReturn.keyword = "old";
    mockDiscoveryReturn.hasSearched = true;
    mockDiscoveryReturn.repos = [{ id: 77, full_name: "a/old", owner: "a", name: "old" }];
    const view = renderDiscovery();
    await user.click(screen.getByTestId("add-btn-77"));
    expect(await screen.findByTestId("in-watchlist-77")).toBeInTheDocument();

    mockWatchlistRepos = [{ id: 5, full_name: "a/new", github_id: 77 }];
    view.rerender(
      <ToastProvider>
        <Discovery />
      </ToastProvider>
    );
    mockWatchlistRepos = [];
    view.rerender(
      <ToastProvider>
        <Discovery />
      </ToastProvider>
    );

    await waitFor(() => expect(screen.getByTestId("add-btn-77")).toBeInTheDocument());
  });

  it("remembers the GitHub id of a repo added from the feed", async () => {
    const user = userEvent.setup();
    const view = renderDiscovery();
    await user.click(screen.getByTestId("stub-feed-add-stale"));
    await waitFor(() => expect(screen.getByTestId("feed-full-names")).toHaveTextContent("a/old"));

    mockWatchlistRepos = [{ id: 5, full_name: "a/new", github_id: 77 }];
    view.rerender(
      <ToastProvider>
        <Discovery />
      </ToastProvider>
    );

    await waitFor(() =>
      expect(screen.getByTestId("feed-full-names")).toHaveTextContent(/^a\/new$/)
    );
  });

  it("remembers the GitHub id when the feed add says the repo is already tracked", async () => {
    // 背景同步剛把它加進本機、清單還沒重讀：從舊名卡片按加入得到「已經在追蹤清單」。
    // 不記 id 的話，清單裡是新名稱，本地記下的舊名收不掉
    mockAddRepo.mockRejectedValueOnce(
      new ApiError(400, "Repository a/new is already in your watchlist", "ALREADY_TRACKED")
    );
    const user = userEvent.setup();
    const view = renderDiscovery();
    await user.click(screen.getByTestId("stub-feed-add-stale"));
    await waitFor(() => expect(screen.getByTestId("feed-full-names")).toHaveTextContent("a/old"));

    mockWatchlistRepos = [{ id: 5, full_name: "a/new", github_id: 77 }];
    view.rerender(
      <ToastProvider>
        <Discovery />
      </ToastProvider>
    );

    await waitFor(() =>
      expect(screen.getByTestId("feed-full-names")).toHaveTextContent(/^a\/new$/)
    );
  });

  it("finds the local row by GitHub id when untracking from the feed", async () => {
    mockWatchlistRepos = [{ id: 5, full_name: "a/old", github_id: 77 }];
    mockUnstarRepo.mockResolvedValue(undefined);
    renderDiscovery();

    await userEvent.click(screen.getByTestId("stub-feed-unstar-renamed"));

    expect(mockUnstarRepo).toHaveBeenCalledWith(5);
  });

  it("passes language filter to ActiveFilters", () => {
    mockDiscoveryReturn.filters = { language: "TypeScript" };
    renderDiscovery();
    expect(screen.getByTestId("active-language")).toHaveTextContent("TypeScript");
  });

  it("calls removeKeyword when keyword remove button is clicked", async () => {
    const user = userEvent.setup();
    mockDiscoveryReturn.keyword = "react";
    renderDiscovery();
    await user.click(screen.getByTestId("remove-keyword"));
    expect(mockDiscoveryReturn.removeKeyword).toHaveBeenCalled();
  });

  it("calls removePeriod when period remove button is clicked", async () => {
    const user = userEvent.setup();
    mockDiscoveryReturn.keyword = "react";
    mockDiscoveryReturn.period = "daily";
    renderDiscovery();
    await user.click(screen.getByTestId("remove-period"));
    expect(mockDiscoveryReturn.removePeriod).toHaveBeenCalled();
  });

  it("calls removeLanguage when language remove button is clicked", async () => {
    const user = userEvent.setup();
    mockDiscoveryReturn.filters = { language: "Python" };
    renderDiscovery();
    await user.click(screen.getByTestId("remove-language"));
    expect(mockDiscoveryReturn.removeLanguage).toHaveBeenCalled();
  });

  describe("keyboard shortcut: /", () => {
    it("focuses search input when / key is pressed", () => {
      renderDiscovery();
      const searchInput = screen.getByTestId("search-bar");
      expect(document.activeElement).not.toBe(searchInput);

      fireEvent.keyDown(document, { key: "/" });
      expect(document.activeElement).toBe(searchInput);
    });

    it("does not steal focus when / is typed inside another input", () => {
      // guard 的意義：在別的輸入框打「/」（例如打路徑）不能被搶去搜尋框。
      // 必須用「另一個」input 測——按在搜尋框自己身上時 focus() 是 no-op，測不到 guard。
      render(
        <ToastProvider>
          <input data-testid="other-input" />
          <Discovery />
        </ToastProvider>
      );
      const otherInput = screen.getByTestId("other-input");
      const searchInput = screen.getByTestId("search-bar");
      otherInput.focus();

      fireEvent.keyDown(otherInput, { key: "/" });

      expect(document.activeElement).toBe(otherInput);
      expect(document.activeElement).not.toBe(searchInput);
    });

    it("does not jump to the search box while a dialog is open", async () => {
      // 點框內的文字時焦點落到遮罩，按鍵不經過對話框擋 keydown 的那層，會一路傳到 document
      const user = userEvent.setup();
      render(
        <ToastProvider>
          <Discovery />
          <ConfirmDialog
            isOpen={true}
            title="Remove repository"
            message="Stop tracking this repository?"
            onConfirm={vi.fn()}
            onCancel={vi.fn()}
          />
        </ToastProvider>
      );
      await user.click(screen.getByText("Stop tracking this repository?"));

      await user.keyboard("/");

      expect(screen.getByTestId("search-bar")).not.toHaveFocus();
    });

    it("does not focus search when modifier key is held", () => {
      renderDiscovery();
      const searchInput = screen.getByTestId("search-bar");
      expect(document.activeElement).not.toBe(searchInput);

      fireEvent.keyDown(document, { key: "/", metaKey: true });
      expect(document.activeElement).not.toBe(searchInput);

      fireEvent.keyDown(document, { key: "/", ctrlKey: true });
      expect(document.activeElement).not.toBe(searchInput);

      fireEvent.keyDown(document, { key: "/", altKey: true });
      expect(document.activeElement).not.toBe(searchInput);
    });
  });

  describe("feed 動作不該重抓整份追蹤清單", () => {
    it("unstarring invalidates the list instead of refetching every repo", async () => {
      // refreshAll 會對每一個追蹤中的 repo 各打一次 GitHub。追蹤 95 個時，
      // 取消一個要等 95 次請求跑完畫面才變——實際遇到過，使用者以為沒反應。
      mockWatchlistRepos = [{ id: 7, full_name: "a/one" }];
      mockUnstarRepo.mockResolvedValue(undefined);
      renderDiscovery();

      fireEvent.click(screen.getByTestId("stub-feed-unstar"));

      await waitFor(() => expect(mockUnstarRepo).toHaveBeenCalledWith(7));
      expect(mockInvalidateRepos).toHaveBeenCalled();
      expect(mockHandleRefreshAll).not.toHaveBeenCalled();
    });

    it("says why adding from the feed failed", async () => {
      mockWatchlistRepos = [];
      mockAddRepo.mockRejectedValueOnce(new ApiError(502, "Upstream service unreachable"));
      renderDiscovery();

      fireEvent.click(screen.getByTestId("stub-feed-add"));

      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Not added to your watchlist. GitHub returned an error or couldn't be reached. Try again later."
      );
    });

    it("treats already-tracked as done when adding from the feed", async () => {
      mockWatchlistRepos = [];
      mockAddRepo.mockRejectedValueOnce(
        new ApiError(400, "Repository a/one is already in your watchlist", "ALREADY_TRACKED")
      );
      renderDiscovery();

      fireEvent.click(screen.getByTestId("stub-feed-add"));

      await waitFor(() =>
        expect(document.querySelector(".toast-info")).toHaveTextContent(
          "Already on your watchlist."
        )
      );
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    it("says why unstarring from the feed failed", async () => {
      mockWatchlistRepos = [{ id: 7, full_name: "a/one" }];
      mockUnstarRepo.mockRejectedValueOnce(new ApiError(502, "Upstream service unreachable"));
      renderDiscovery();

      fireEvent.click(screen.getByTestId("stub-feed-unstar"));

      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Not removed from your watchlist. GitHub returned an error or couldn't be reached. Try again later."
      );
      expect(mockInvalidateRepos).toHaveBeenCalled();
    });

    it("says it is already off the watchlist when the local row is gone", async () => {
      // 不帶 GITHUB_NOT_FOUND 的 404＝本機已經沒有這一列（連按兩次、或背景同步先封存了）：
      // 它已經不在追蹤清單，說「沒有取消追蹤。請再試一次。」剛好相反
      mockWatchlistRepos = [{ id: 7, full_name: "a/one" }];
      mockUnstarRepo.mockRejectedValueOnce(new ApiError(404, "Repository not found"));
      renderDiscovery();

      fireEvent.click(screen.getByTestId("stub-feed-unstar"));

      await waitFor(() =>
        expect(document.querySelector(".toast-info")).toHaveTextContent(
          "Already off your watchlist."
        )
      );
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(mockInvalidateRepos).toHaveBeenCalled();
    });

    it("says GitHub can't find the repository when GitHub is the one returning 404", async () => {
      mockWatchlistRepos = [{ id: 7, full_name: "a/one" }];
      mockUnstarRepo.mockRejectedValueOnce(
        new ApiError(404, "Resource not found: DELETE star a/one", "GITHUB_NOT_FOUND")
      );
      renderDiscovery();

      fireEvent.click(screen.getByTestId("stub-feed-unstar"));

      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Not removed from your watchlist. GitHub can't find this repository — it may have been deleted, renamed or made private."
      );
    });

    it("keeps rereading the watchlist for a while after an unstar times out", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        mockWatchlistRepos = [{ id: 7, full_name: "a/one" }];
        mockUnstarRepo.mockRejectedValueOnce(new ApiError(0, "Request timed out"));
        renderDiscovery();

        fireEvent.click(screen.getByTestId("stub-feed-unstar"));
        await waitFor(() =>
          expect(shownToasts("warning")).toEqual([
            "a/one: No response yet, so it's unclear whether it was removed. Your watchlist will update on its own over the next few minutes.",
          ])
        );
        const rightAfter = mockInvalidateRepos.mock.calls.length;

        await vi.advanceTimersByTimeAsync(BATCH_ADD_FOLLOWUP_INTERVAL_MS);
        expect(mockInvalidateRepos.mock.calls.length).toBe(rightAfter + 1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("asks to try again when the repo to unstar is not in the loaded watchlist yet", async () => {
      // 剛加入、追蹤清單還沒重讀到它的那一小段時間：查不到本機 id，什麼都沒送出
      mockWatchlistRepos = [];
      renderDiscovery();

      fireEvent.click(screen.getByTestId("stub-feed-unstar"));

      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Not removed from your watchlist. Try again."
      );
      expect(mockUnstarRepo).not.toHaveBeenCalled();
    });

    it("adding invalidates the list instead of refetching every repo", async () => {
      mockWatchlistRepos = [];
      mockAddRepo.mockResolvedValue({ id: 8 });
      renderDiscovery();

      fireEvent.click(screen.getByTestId("stub-feed-add"));

      await waitFor(() => expect(mockAddRepo).toHaveBeenCalled());
      expect(mockInvalidateRepos).toHaveBeenCalled();
      expect(mockHandleRefreshAll).not.toHaveBeenCalled();
    });
  });
});
