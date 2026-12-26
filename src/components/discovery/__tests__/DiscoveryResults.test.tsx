/**
 * DiscoveryResults：搜尋結果裡哪些已經在追蹤清單，以及還沒搜尋、搜尋中、搜尋失敗時怎麼說。
 */
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { DiscoveryResults } from "../DiscoveryResults";
import type { DiscoveryRepo } from "../../../api/client";
import type { SearchStatus } from "../../../hooks/useDiscoverySearch";
import type { WatchlistSignal } from "../DiscoveryResults";
import { translations } from "../../../i18n/translations";
import { QueryClientProvider } from "@tanstack/react-query";
import { createTestQueryClient } from "../../../lib/react-query";
import { useDiscovery } from "../../../hooks/useDiscovery";
import { fetchSearchResults } from "../../../utils/searchHelpers";

vi.mock("../../../utils/searchHelpers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../utils/searchHelpers")>()),
  fetchSearchResults: vi.fn(),
}));

// 自動捲動的 sentinel：jsdom 沒有 IntersectionObserver 會改走按鈕，這裡直接看它被要求開著還是關著；
// 要看 sentinel 本身的測試把 supported 打開
const intersection = vi.hoisted(() => ({
  enabled: undefined as boolean | undefined,
  supported: false,
}));
vi.mock("../../../hooks/useIntersectionObserver", () => ({
  useIntersectionObserver: ({ enabled }: { enabled: boolean }) => {
    intersection.enabled = enabled;
    return { sentinelRef: { current: null }, isSupported: intersection.supported };
  },
}));

afterEach(() => {
  intersection.supported = false;
});

const READ: SearchStatus = {
  load: { ready: true, failed: false, inProgress: false, retry: vi.fn() },
  refreshFailed: false,
  nextPageFailed: false,
  nextPageInProgress: false,
  retryNextPage: vi.fn(),
  failureMessage: null,
  canRetry: true,
};

const REPO: DiscoveryRepo = {
  id: 77,
  full_name: "a/new",
  owner: "a",
  name: "new",
  description: null,
  language: null,
  stars: 1,
  forks: 0,
  url: "https://github.com/a/new",
  topics: [],
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
  owner_avatar_url: null,
  open_issues_count: 0,
  license_spdx: null,
  license_name: null,
  archived: false,
};

function renderResults(props: {
  watchlistFullNames: Set<string>;
  watchlistGithubIds?: Set<number>;
  watchlistSignalMap?: Map<string, WatchlistSignal>;
  watchlistSignalsByGithubId?: Map<number, WatchlistSignal>;
  repos?: DiscoveryRepo[];
  hasMore?: boolean;
  status?: SearchStatus;
  loading?: boolean;
  onAddToWatchlist?: (repo: DiscoveryRepo) => void;
  onLoadMore?: () => void;
  addingRepoIds?: Set<number>;
  hasSearched?: boolean;
}) {
  const {
    repos = [REPO],
    hasMore = false,
    status = READ,
    loading = false,
    onAddToWatchlist = vi.fn(),
    onLoadMore = vi.fn(),
    addingRepoIds = new Set<number>(),
    ...rest
  } = props;
  render(
    <DiscoveryResults
      repos={repos}
      totalCount={repos.length}
      hasMore={hasMore}
      loading={loading}
      status={status}
      searchPending={false}
      onAddToWatchlist={onAddToWatchlist}
      onLoadMore={onLoadMore}
      addingRepoIds={addingRepoIds}
      hasSearched
      {...rest}
    />
  );
}

/** 接真的 useDiscovery：按下搜尋到真的送出之間有一段延遲。每顆按鈕搜一個關鍵字 */
function SearchPage() {
  const discovery = useDiscovery();
  return (
    <>
      {["react", "typo", "down", ""].map((keyword) => (
        <button key={keyword} onClick={() => discovery.setKeyword(keyword)}>
          search {keyword || "nothing"}
        </button>
      ))}
      <DiscoveryResults
        repos={discovery.repos}
        totalCount={discovery.totalCount}
        hasMore={discovery.hasMore}
        loading={discovery.loading}
        status={discovery.status}
        searchPending={discovery.searchPending}
        hasSearched={discovery.hasSearched}
        watchlistFullNames={new Set()}
        onAddToWatchlist={vi.fn()}
        onLoadMore={vi.fn()}
        addingRepoIds={new Set()}
      />
    </>
  );
}

describe("DiscoveryResults", () => {
  describe("between pressing search and sending it", () => {
    const { searching, empty, error } = translations.en.discovery;
    const search = (keyword: string) =>
      fireEvent.click(screen.getByRole("button", { name: `search ${keyword}` }));
    /** 等到送出，並讓讀到的結果畫上去（React Query 晚一格才通知畫面） */
    const sent = async () => {
      await act(() => vi.advanceTimersByTimeAsync(300));
      await act(() => vi.advanceTimersByTimeAsync(10));
    };

    beforeEach(() => {
      vi.useFakeTimers();
      // react 有一筆、typo 沒有、down 讀不到
      vi.mocked(fetchSearchResults)
        .mockReset()
        .mockImplementation(async (query) => {
          if (query.includes("down")) throw new Error("Network error: Load failed");
          const repos = query.includes("react") ? [REPO] : [];
          return { repos, totalCount: repos.length, hasMore: false };
        });
      render(
        <QueryClientProvider client={createTestQueryClient()}>
          <SearchPage />
        </QueryClientProvider>
      );
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("says it is searching, not that nothing was found, on the first search and after clearing it", async () => {
      vi.mocked(fetchSearchResults).mockReturnValue(new Promise(() => {}));
      expect(screen.getByText(empty.startSearch)).toBeInTheDocument();

      search("react");
      expect(fetchSearchResults).not.toHaveBeenCalled();
      expect(screen.getByText(searching)).toBeInTheDocument();
      await sent();
      expect(fetchSearchResults).toHaveBeenCalledTimes(1);
      expect(screen.getByText(searching)).toBeInTheDocument();

      search("nothing");
      await sent();
      search("react");
      expect(screen.getByText(searching)).toBeInTheDocument();
    });

    it.each([
      ["found nothing", "typo", empty.noResults],
      ["failed", "down", error.searchFailed],
    ])("does not go on saying that the previous search %s", async (_what, previous, message) => {
      search(previous);
      await sent();
      expect(screen.getByText(message, { exact: false })).toBeInTheDocument();

      search("react");
      expect(screen.queryByText(message, { exact: false })).toBeNull();
      expect(screen.getByText(searching)).toBeInTheDocument();
      await sent();
      expect(screen.getByText(REPO.full_name)).toBeInTheDocument();
    });

    it.each([
      ["found nothing", "typo", empty.noResults],
      ["failed", "down", error.searchFailed],
    ])(
      "keeps saying that a search %s when the same one is made again",
      async (_what, same, message) => {
        search(same);
        await sent();

        search(same);

        expect(screen.getByText(message, { exact: false })).toBeInTheDocument();
        expect(screen.queryByText(searching)).toBeNull();
      }
    );

    it("keeps the previous results", async () => {
      search("react");
      await sent();

      search("typo");
      expect(screen.getByText(REPO.full_name)).toBeInTheDocument();
      await sent();
      expect(screen.getByText(empty.noResults)).toBeInTheDocument();
    });
  });

  it("knows a result is tracked by its GitHub id when the local row still has the old name", () => {
    // 本機那一列還叫 a/old（還沒抓到改名），搜尋結果是 GitHub 上現在的名稱 a/new
    const onAddToWatchlist = vi.fn();
    renderResults({
      watchlistFullNames: new Set(["a/old"]),
      watchlistGithubIds: new Set([77]),
      onAddToWatchlist,
    });

    const button = screen.getByRole("button", { name: "In Watchlist" });
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).not.toBeDisabled();
    fireEvent.click(button);
    expect(onAddToWatchlist).not.toHaveBeenCalled();
  });

  it("offers to add a result that is not tracked", () => {
    const onAddToWatchlist = vi.fn();
    renderResults({
      watchlistFullNames: new Set(["a/old"]),
      watchlistGithubIds: new Set([5]),
      onAddToWatchlist,
    });

    const button = screen.getByRole("button", { name: "+ Watchlist" });
    expect(button).toHaveAttribute("aria-disabled", "false");
    fireEvent.click(button);
    expect(onAddToWatchlist).toHaveBeenCalledWith(REPO);
  });

  it("marks a result being added unavailable, and a press does not add it again", () => {
    const onAddToWatchlist = vi.fn();
    renderResults({
      watchlistFullNames: new Set(),
      onAddToWatchlist,
      addingRepoIds: new Set([77]),
    });

    const button = screen.getByRole("button", { name: "+ Watchlist" });
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).not.toBeDisabled();
    fireEvent.click(button);
    expect(onAddToWatchlist).not.toHaveBeenCalled();
  });

  it("marks Load More unavailable while reading, and a press does not load again", () => {
    const onLoadMore = vi.fn();
    renderResults({ watchlistFullNames: new Set(), hasMore: true, loading: true, onLoadMore });

    const button = screen.getByRole("button", { name: "Searching..." });
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).not.toBeDisabled();
    fireEvent.click(button);
    expect(onLoadMore).not.toHaveBeenCalled();
  });

  it("loads more when Load More is pressed and nothing is being read", () => {
    const onLoadMore = vi.fn();
    renderResults({ watchlistFullNames: new Set(), hasMore: true, onLoadMore });

    const button = screen.getByRole("button", { name: "Load More" });
    expect(button).toHaveAttribute("aria-disabled", "false");
    fireEvent.click(button);
    expect(onLoadMore).toHaveBeenCalledTimes(1);
  });

  it("offers no Load More once there is nothing more to load", () => {
    renderResults({ watchlistFullNames: new Set(), hasMore: false });

    expect(screen.getByTestId("discovery-result-77")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Load More" })).toBeNull();
  });

  it("names the trend arrow of a tracked result by its direction", () => {
    renderResults({
      watchlistFullNames: new Set(["a/new"]),
      watchlistSignalMap: new Map([["a/new", { velocity: 5, trend: -1 }]]),
    });

    const arrow = screen.getByRole("img", { name: "Down" });
    expect(arrow).toHaveTextContent("↓");
    expect(arrow.parentElement).toHaveTextContent("+5/d ↓");
  });

  it("shows the velocity of a result whose local row still has the old name", () => {
    // 本機那一列還叫 a/old（還沒抓到改名），搜尋結果是 GitHub 上現在的名稱 a/new
    renderResults({
      watchlistFullNames: new Set(["a/old"]),
      watchlistGithubIds: new Set([77]),
      watchlistSignalMap: new Map([["a/old", { velocity: 5, trend: 1 }]]),
      watchlistSignalsByGithubId: new Map([[77, { velocity: 5, trend: 1 }]]),
    });

    expect(screen.getByText(/\+5\/d/)).toBeInTheDocument();
  });

  it("takes the velocity of the row with the same GitHub id over one that only shares the name", () => {
    // a/new 這個名稱在本機是另一個儲存庫（88）；搜尋結果 77 的那一列還沒抓到改名
    renderResults({
      watchlistFullNames: new Set(["a/old", "a/new"]),
      watchlistGithubIds: new Set([77, 88]),
      watchlistSignalMap: new Map([
        ["a/old", { velocity: 5, trend: 1 }],
        ["a/new", { velocity: 9, trend: 1 }],
      ]),
      watchlistSignalsByGithubId: new Map([
        [77, { velocity: 5, trend: 1 }],
        [88, { velocity: 9, trend: 1 }],
      ]),
    });

    expect(screen.getByText(/\+5\/d/)).toBeInTheDocument();
    expect(screen.queryByText(/\+9\/d/)).toBeNull();
  });

  it("falls back to the name when the local row has no GitHub id", () => {
    renderResults({
      watchlistFullNames: new Set(["a/new"]),
      watchlistSignalMap: new Map([["a/new", { velocity: 3, trend: 1 }]]),
      watchlistSignalsByGithubId: new Map([[88, { velocity: 9, trend: 1 }]]),
    });

    expect(screen.getByText(/\+3\/d/)).toBeInTheDocument();
  });

  it("shows the failure message it is given, with a retry, when the first page could not be read", () => {
    const retry = vi.fn();
    renderResults({
      watchlistFullNames: new Set(),
      repos: [],
      status: {
        ...READ,
        load: { ready: false, failed: true, inProgress: false, retry },
        failureMessage: "The search didn't go through. Try again.",
      },
    });

    const error = screen.getByTestId("discovery-search-failed");
    expect(error).toHaveTextContent("The search didn't go through. Try again.");
    fireEvent.click(within(error).getByRole("button", { name: "Retry" }));
    expect(retry).toHaveBeenCalled();
  });

  it.each([
    ["the first page could not be read", "discovery-search-failed", {}],
    ["loading more failed", "discovery-load-more-failed", { nextPageFailed: true }],
  ] as const)(
    "offers no retry when %s because GitHub does not accept the search",
    (_case, testId, failure) => {
      // 說明叫使用者改條件：再按一次送出的是同一組多半又被拒的條件
      renderResults({
        watchlistFullNames: new Set(),
        repos: "nextPageFailed" in failure ? [REPO] : [],
        status: {
          ...READ,
          load: {
            ready: "nextPageFailed" in failure,
            failed: true,
            inProgress: false,
            retry: vi.fn(),
          },
          ...failure,
          failureMessage: "GitHub doesn't accept this search. Change the search and try again.",
          canRetry: false,
        },
      });

      const error = screen.getByTestId(testId);
      expect(error).toHaveTextContent("GitHub doesn't accept this search.");
      expect(within(error).queryByRole("button")).toBeNull();
    }
  );

  it("keeps the message and shows retrying the first page as in progress", () => {
    renderResults({
      watchlistFullNames: new Set(),
      repos: [],
      status: {
        ...READ,
        load: { ready: false, failed: true, inProgress: true, retry: vi.fn() },
        failureMessage: "The search didn't go through. Try again.",
      },
    });

    const error = screen.getByTestId("discovery-search-failed");
    expect(error).toHaveTextContent("The search didn't go through. Try again.");
    expect(within(error).getByRole("button", { name: "Retrying…" })).toHaveAttribute(
      "aria-disabled",
      "true"
    );
    expect(screen.queryByText("Searching...")).toBeNull();
  });

  it("keeps the results and says they were not updated when a re-read failed, with a retry", () => {
    const retry = vi.fn();
    renderResults({
      watchlistFullNames: new Set(),
      status: {
        ...READ,
        load: { ...READ.load, failed: true, inProgress: false, retry },
        refreshFailed: true,
        failureMessage: "Couldn't update the search results. Showing what was loaded earlier.",
      },
    });

    expect(screen.getByText("a/new")).toBeInTheDocument();
    const notice = screen.getByTestId("discovery-search-refresh-failed");
    fireEvent.click(within(notice).getByRole("button", { name: "Retry" }));
    expect(retry).toHaveBeenCalled();
  });

  it("shows retrying an update as in progress", () => {
    renderResults({
      watchlistFullNames: new Set(),
      status: {
        ...READ,
        load: { ...READ.load, failed: true, inProgress: true },
        refreshFailed: true,
        failureMessage: "Couldn't update the search results. Showing what was loaded earlier.",
      },
    });

    expect(
      within(screen.getByTestId("discovery-search-refresh-failed")).getByRole("button", {
        name: "Retrying…",
      })
    ).toHaveAttribute("aria-disabled", "true");
  });

  it("says the results were not updated also when the last read had no results", () => {
    renderResults({
      watchlistFullNames: new Set(),
      repos: [],
      status: {
        ...READ,
        load: { ...READ.load, failed: true },
        refreshFailed: true,
        failureMessage: "Couldn't update the search results. Showing what was loaded earlier.",
      },
    });

    expect(screen.getByTestId("discovery-search-refresh-failed")).toBeInTheDocument();
  });

  it("asks for a search, not that nothing was found, before anything was searched", () => {
    renderResults({
      watchlistFullNames: new Set(),
      repos: [],
      hasSearched: false,
      status: { ...READ, load: { ...READ.load, ready: false } },
    });

    expect(screen.getByText(translations.en.discovery.empty.startSearch)).toBeInTheDocument();
    expect(screen.queryByText(translations.en.discovery.empty.noResults)).toBeNull();
    // 結果數那一行也不顯示：還沒搜尋就說 0 個，會讀成沒有結果
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("says it is searching, not that nothing was found, while the first page waits for the connection", () => {
    // 斷線時讀取是暫停的（isFetching 為 false）：只看 loading 的話會掉到「沒有結果」
    renderResults({
      watchlistFullNames: new Set(),
      repos: [],
      status: { ...READ, load: { ready: false, failed: false, inProgress: true, retry: vi.fn() } },
    });

    expect(screen.getByText("Searching...")).toBeInTheDocument();
    expect(screen.queryByText(/No repositories found/)).toBeNull();
  });

  it("keeps the results and offers a retry when loading more failed, instead of dropping load more", () => {
    // 載入更多失敗時，「載入更多」換成說明與重試，不能整塊不見（看起來像已經列完）。sentinel 停下來由下一條驗
    const retryNextPage = vi.fn();
    renderResults({
      watchlistFullNames: new Set(),
      hasMore: true,
      status: {
        ...READ,
        load: { ...READ.load, failed: true },
        nextPageFailed: true,
        retryNextPage,
        failureMessage: "Couldn't load more results. Try again.",
      },
    });

    expect(screen.getByText("a/new")).toBeInTheDocument();
    const error = screen.getByTestId("discovery-load-more-failed");
    expect(error).toHaveTextContent("Couldn't load more results. Try again.");
    expect(screen.queryByTestId("discovery-search-refresh-failed")).toBeNull();
    expect(screen.queryByRole("button", { name: "Load More" })).toBeNull();
    fireEvent.click(within(error).getByRole("button", { name: "Retry" }));
    expect(retryNextPage).toHaveBeenCalled();
  });

  it("stops loading more by scrolling once loading more failed", () => {
    // sentinel 還開著的話，捲到底就一直重送、一直失敗
    renderResults({ watchlistFullNames: new Set(), hasMore: true });
    expect(intersection.enabled).toBe(true);

    renderResults({
      watchlistFullNames: new Set(),
      hasMore: true,
      status: { ...READ, load: { ...READ.load, failed: true }, nextPageFailed: true },
    });
    expect(intersection.enabled).toBe(false);
  });

  it("shows retrying more as in progress", () => {
    renderResults({
      watchlistFullNames: new Set(),
      hasMore: true,
      status: {
        ...READ,
        load: { ...READ.load, failed: true },
        nextPageFailed: true,
        nextPageInProgress: true,
        failureMessage: "Couldn't load more results. Try again.",
      },
    });

    expect(
      within(screen.getByTestId("discovery-load-more-failed")).getByRole("button", {
        name: "Retrying…",
      })
    ).toHaveAttribute("aria-disabled", "true");
  });

  it.each([
    ["there is another page after it", true],
    ["it was the last page", false],
  ])(
    "moves keyboard focus to the first new result when loading more works after a retry and %s",
    async (_, hasMoreAfter) => {
      // 按載入更多時人在清單底部：新的第一筆接在舊的最後一筆下面，焦點移到那裡不必捲動，報讀軟體也不會跳過整頁新內容。
      // 還有下一頁時重試鈕換成自動捲動的 sentinel（不能聚焦）；結果後面的東西（選取模式下的批次加入列）不是落點
      intersection.supported = true;
      const added = [78, 79].map((id): DiscoveryRepo => ({
        ...REPO,
        id,
        full_name: `a/next-${id}`,
        name: `next-${id}`,
      }));
      const ui = (failed: boolean) => (
        <main data-focus-region>
          <DiscoveryResults
            repos={failed ? [REPO] : [REPO, ...added]}
            totalCount={3}
            hasMore={failed || hasMoreAfter}
            loading={false}
            status={
              failed
                ? {
                    ...READ,
                    load: { ...READ.load, failed: true },
                    nextPageFailed: true,
                    failureMessage: "Couldn't load more results. Try again.",
                  }
                : READ
            }
            searchPending={false}
            watchlistFullNames={new Set()}
            onAddToWatchlist={vi.fn()}
            onLoadMore={vi.fn()}
            addingRepoIds={new Set()}
            hasSearched
          />
          <button type="button">Add selected</button>
        </main>
      );
      const user = userEvent.setup();
      const view = render(ui(true));
      within(screen.getByTestId("discovery-load-more-failed"))
        .getByRole("button", { name: "Retry" })
        .focus();

      view.rerender(ui(false));
      await act(async () => {});

      const firstNew = within(screen.getByTestId("discovery-result-78"));
      expect(firstNew.getByRole("link", { name: /a\/next-78/ })).toHaveFocus();
      await user.tab();
      expect(firstNew.getByRole("button", { name: "+ Watchlist" })).toHaveFocus();
    }
  );
});
