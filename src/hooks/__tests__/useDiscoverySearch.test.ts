import type { ReactNode } from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { createElement } from "react";
import { useDiscoverySearch } from "../useDiscoverySearch";
import { DiscoveryRepo } from "../../api/client";
import * as searchHelpers from "../../utils/searchHelpers";
import {
  createTestQueryClient,
  queryClient as appQueryClient,
  queryKeys,
} from "../../lib/react-query";
import { ApiError } from "../../api/types";
import { API_ERROR_MESSAGES } from "../../constants/api";
import { interpolate } from "../../i18n";
import { translations } from "../../i18n/translations";

const t = translations.en;

/** 介面語言：搜尋的 query key 帶著它，換語言會整批重讀 */
let mockLanguage: "en" | "zh-TW" = "en";
vi.mock("../../i18n", async () => {
  const { createI18nMock } = await import("../../test/mockI18n");
  const i18n = createI18nMock();
  return { ...i18n, useI18n: () => ({ ...i18n.useI18n(), language: mockLanguage }) };
});

vi.mock("../../utils/searchHelpers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../utils/searchHelpers")>();
  return {
    ...actual,
    fetchSearchResults: vi.fn(),
  };
});

function makeDiscoveryRepo(overrides: Partial<DiscoveryRepo> = {}): DiscoveryRepo {
  return {
    id: 1,
    full_name: "facebook/react",
    owner: "facebook",
    name: "react",
    description: null,
    language: "JavaScript",
    stars: 200000,
    forks: 40000,
    url: "https://github.com/facebook/react",
    topics: [],
    created_at: "2024-01-01T00:00:00Z",
    updated_at: "2024-01-01T00:00:00Z",
    owner_avatar_url: null,
    open_issues_count: 0,
    license_spdx: null,
    license_name: null,
    archived: false,
    ...overrides,
  };
}

const mockFetchResults = vi.mocked(searchHelpers.fetchSearchResults);

function createWrapper() {
  const queryClient = createTestQueryClient();
  return function Wrapper({ children }: { children: ReactNode }) {
    return createElement(QueryClientProvider, { client: queryClient }, children);
  };
}

describe("useDiscoverySearch", () => {
  beforeEach(() => {
    // resetAllMocks：clearAllMocks 不清 mockResolvedValueOnce 的佇列，前一條沒用完的會漏到下一條
    vi.resetAllMocks();
    mockLanguage = "en";
  });

  it("has correct initial state", () => {
    const { result } = renderHook(() => useDiscoverySearch(), { wrapper: createWrapper() });

    expect(result.current.repos).toEqual([]);
    expect(result.current.totalCount).toBe(0);
    expect(result.current.hasMore).toBe(false);
    expect(result.current.loading).toBe(false);
    expect(result.current.status.failureMessage).toBeNull();
  });

  it("executes search and returns results", async () => {
    mockFetchResults.mockResolvedValue({
      repos: [makeDiscoveryRepo()],
      totalCount: 1,
      hasMore: false,
    });

    const { result } = renderHook(() => useDiscoverySearch(), { wrapper: createWrapper() });

    act(() => {
      result.current.executeSearch("react", undefined, {}, 1);
    });

    await waitFor(() => {
      expect(result.current.repos).toHaveLength(1);
    });

    expect(result.current.totalCount).toBe(1);
    expect(result.current.loading).toBe(false);
  });

  it("loads more results via loadMore, keeping the total the first page gave", async () => {
    const repo1 = makeDiscoveryRepo({ id: 1, full_name: "a/b" });
    const repo2 = makeDiscoveryRepo({ id: 2, full_name: "c/d" });

    mockFetchResults.mockResolvedValueOnce({
      repos: [repo1],
      totalCount: 2,
      hasMore: true,
    });

    const { result } = renderHook(() => useDiscoverySearch(), { wrapper: createWrapper() });

    act(() => {
      result.current.executeSearch("test", undefined, {}, 1);
    });

    await waitFor(() => {
      expect(result.current.repos).toHaveLength(1);
    });

    expect(result.current.hasMore).toBe(true);

    // GitHub 每一頁各算一次總數，可能不一樣
    mockFetchResults.mockResolvedValueOnce({
      repos: [repo2],
      totalCount: 5,
      hasMore: false,
    });

    act(() => {
      result.current.loadMore();
    });

    await waitFor(() => {
      expect(result.current.repos).toHaveLength(2);
    });
    expect(result.current.totalCount).toBe(2);
  });

  it("resets state for empty query", async () => {
    mockFetchResults.mockResolvedValue({
      repos: [makeDiscoveryRepo()],
      totalCount: 1,
      hasMore: false,
    });

    const { result } = renderHook(() => useDiscoverySearch(), { wrapper: createWrapper() });

    act(() => {
      result.current.executeSearch("react", undefined, {}, 1);
    });

    await waitFor(() => {
      expect(result.current.repos).toHaveLength(1);
    });

    act(() => {
      result.current.executeSearch("", undefined, {}, 1);
    });

    await waitFor(() => {
      expect(result.current.repos).toEqual([]);
    });

    expect(result.current.totalCount).toBe(0);
  });

  it("resetSearch clears all state", async () => {
    mockFetchResults.mockResolvedValue({
      repos: [makeDiscoveryRepo()],
      totalCount: 1,
      hasMore: false,
    });

    const { result } = renderHook(() => useDiscoverySearch(), { wrapper: createWrapper() });

    act(() => {
      result.current.executeSearch("react", undefined, {}, 1);
    });

    await waitFor(() => {
      expect(result.current.repos).toHaveLength(1);
    });

    act(() => {
      result.current.resetSearch();
    });

    await waitFor(() => {
      expect(result.current.repos).toEqual([]);
    });

    expect(result.current.totalCount).toBe(0);
    expect(result.current.loading).toBe(false);
  });

  it("filter-only search (no keyword, no period) triggers API request", async () => {
    mockFetchResults.mockResolvedValueOnce({
      repos: [makeDiscoveryRepo({ full_name: "filtered/repo" })],
      totalCount: 1,
      hasMore: false,
    });

    const { result } = renderHook(() => useDiscoverySearch(), { wrapper: createWrapper() });

    act(() => {
      result.current.executeSearch("", undefined, { minStars: 1000 });
    });

    await waitFor(() => {
      expect(result.current.repos).toHaveLength(1);
      expect(result.current.repos[0].full_name).toBe("filtered/repo");
    });

    // query 應使用 stars:>=0 作為 fallback
    expect(mockFetchResults).toHaveBeenCalledWith(
      "stars:>=0",
      expect.objectContaining({ minStars: 1000 }),
      1,
      expect.anything()
    );
  });

  it("period-only search works (no keyword, no filters)", async () => {
    mockFetchResults.mockResolvedValueOnce({
      repos: [makeDiscoveryRepo({ full_name: "trending/repo" })],
      totalCount: 100,
      hasMore: true,
    });

    const { result } = renderHook(() => useDiscoverySearch(), { wrapper: createWrapper() });

    act(() => {
      result.current.executeSearch("", "weekly", {});
    });

    await waitFor(() => {
      expect(result.current.repos).toHaveLength(1);
    });

    // 只選期間時，查詢字串帶 created:>（期間的最低星數 stars:>= 由 searchHelpers.test.ts 守）
    expect(mockFetchResults).toHaveBeenCalledWith(
      expect.stringContaining("created:>"),
      expect.anything(),
      1,
      expect.anything()
    );
  });

  it("changing search params cancels previous and starts fresh", async () => {
    mockFetchResults
      .mockResolvedValueOnce({
        repos: [makeDiscoveryRepo({ full_name: "first/result" })],
        totalCount: 1,
        hasMore: false,
      })
      .mockResolvedValueOnce({
        repos: [makeDiscoveryRepo({ full_name: "second/result" })],
        totalCount: 1,
        hasMore: false,
      });

    const { result } = renderHook(() => useDiscoverySearch(), { wrapper: createWrapper() });

    // 第一次搜尋
    act(() => {
      result.current.executeSearch("react", undefined, {});
    });

    await waitFor(() => {
      expect(result.current.repos).toHaveLength(1);
    });

    // 改變搜尋條件 — 新的 queryKey 重新從 page 1 開始
    act(() => {
      result.current.executeSearch("vue", undefined, {});
    });

    await waitFor(() => {
      expect(result.current.repos[0]?.full_name).toBe("second/result");
    });

    // 舊結果不應殘留
    expect(result.current.repos).toHaveLength(1);
  });

  it("topic-only filter (no keyword, no period) triggers search", async () => {
    mockFetchResults.mockResolvedValueOnce({
      repos: [makeDiscoveryRepo({ full_name: "topic/only" })],
      totalCount: 5,
      hasMore: false,
    });

    const { result } = renderHook(() => useDiscoverySearch(), { wrapper: createWrapper() });

    act(() => {
      result.current.executeSearch("", undefined, { topic: "machine-learning" });
    });

    await waitFor(() => {
      expect(result.current.repos).toHaveLength(1);
    });

    expect(mockFetchResults).toHaveBeenCalledWith(
      "stars:>=0",
      expect.objectContaining({ topic: "machine-learning" }),
      1,
      expect.anything()
    );
  });

  it("hideArchived-only filter triggers search", async () => {
    mockFetchResults.mockResolvedValueOnce({
      repos: [makeDiscoveryRepo()],
      totalCount: 1,
      hasMore: false,
    });

    const { result } = renderHook(() => useDiscoverySearch(), { wrapper: createWrapper() });

    act(() => {
      result.current.executeSearch("", undefined, { hideArchived: true });
    });

    await waitFor(() => {
      expect(result.current.repos).toHaveLength(1);
    });
  });

  it("sends the keyword, the period and the filters together", async () => {
    mockFetchResults.mockResolvedValueOnce({
      repos: [makeDiscoveryRepo({ full_name: "vuejs/core" })],
      totalCount: 1,
      hasMore: false,
    });

    const { result } = renderHook(() => useDiscoverySearch(), { wrapper: createWrapper() });

    act(() => {
      result.current.executeSearch("vue", "weekly", { language: "TypeScript" });
    });

    await waitFor(() => {
      expect(result.current.repos).toHaveLength(1);
      expect(result.current.repos[0].full_name).toBe("vuejs/core");
    });

    expect(mockFetchResults).toHaveBeenCalledWith(
      expect.stringMatching(/^vue created:>\S+ .*language:TypeScript$/),
      { language: "TypeScript" },
      1,
      expect.anything()
    );
  });

  // 探索頁讀到這組條件的結果才修剪選取（Discovery 看 load.ready）：換了條件、新的還沒讀到時不能算讀到
  it("switching the interface language reads the results again and counts as not loaded until they arrive", async () => {
    mockFetchResults.mockResolvedValue({
      repos: [makeDiscoveryRepo()],
      totalCount: 1,
      hasMore: false,
    });
    const { result, rerender } = renderHook(() => useDiscoverySearch(), {
      wrapper: createWrapper(),
    });
    act(() => {
      result.current.executeSearch("react", undefined, {});
    });
    await waitFor(() => expect(result.current.repos).toHaveLength(1));

    let finishRead: () => void = () => {};
    mockFetchResults.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishRead = () =>
            resolve({ repos: [makeDiscoveryRepo()], totalCount: 1, hasMore: false });
        })
    );
    mockLanguage = "zh-TW";
    rerender();

    expect(result.current.repos).toEqual([]);
    expect(result.current.status.load.ready).toBe(false);

    await act(async () => {
      finishRead();
    });
    await waitFor(() => expect(result.current.repos).toHaveLength(1));
    expect(result.current.status.load.ready).toBe(true);
  });

  it("shows the earlier results right away when switching back to earlier conditions, without reading again", async () => {
    // 正式的快取設定：gcTime 30 分鐘，換了條件之後前一組還在快取裡；搜尋自己的 staleTime 2 分鐘內算新鮮，
    // 換回來直接用、不重讀。測試 client 的 gcTime 0 會讓前一組一換條件就被清掉，換回來變成重讀一次
    mockFetchResults.mockImplementation(async (query) => ({
      repos: [
        makeDiscoveryRepo({ full_name: query.includes("vue") ? "vuejs/vue" : "facebook/react" }),
      ],
      totalCount: 1,
      hasMore: false,
    }));
    const client = new QueryClient({ defaultOptions: appQueryClient.getDefaultOptions() });
    const shown: { loading: boolean; first: string | undefined }[] = [];
    const { result } = renderHook(
      () => {
        const search = useDiscoverySearch();
        shown.push({ loading: search.loading, first: search.repos[0]?.full_name });
        return search;
      },
      {
        wrapper: ({ children }: { children: ReactNode }) =>
          createElement(QueryClientProvider, { client }, children),
      }
    );

    act(() => {
      result.current.executeSearch("react", undefined, {}, 1);
    });
    await waitFor(() => expect(result.current.repos[0]?.full_name).toBe("facebook/react"));
    act(() => {
      result.current.executeSearch("vue", undefined, {}, 1);
    });
    await waitFor(() => expect(result.current.repos[0]?.full_name).toBe("vuejs/vue"));
    expect(mockFetchResults).toHaveBeenCalledTimes(2);

    const switchedBack = shown.length;
    act(() => {
      result.current.executeSearch("react", undefined, {}, 1);
    });
    // 等 React Query 有機會送出重讀並通知畫面
    await act(() => new Promise((r) => setTimeout(r, 20)));

    expect(mockFetchResults).toHaveBeenCalledTimes(2);
    // 換回來之後的每一次 render 都是之前那組結果，沒有經過載入中、也沒有一閃而過的空清單
    const after = shown.slice(switchedBack);
    expect(after.length).toBeGreaterThan(0);
    expect(after).toEqual(after.map(() => ({ loading: false, first: "facebook/react" })));
    expect(result.current.status.load.ready).toBe(true);
  });
});

describe("useDiscoverySearch when the search fails", () => {
  beforeEach(() => {
    // resetAllMocks：clearAllMocks 不清 mockResolvedValueOnce 的佇列，前一條沒用完的會漏到下一條
    vi.resetAllMocks();
    mockLanguage = "en";
  });

  const page = (names: string[], hasMore: boolean) => ({
    repos: names.map((full_name, i) => makeDiscoveryRepo({ id: i + 1, full_name })),
    totalCount: 10,
    hasMore,
  });

  it("reports a failed first page with the cause instead of keeping it as an empty page", async () => {
    // 失敗不能當成一頁成功的結果存進快取：那樣 2 分鐘內同樣條件再搜也只看到同一個錯誤、沒有重試
    mockFetchResults.mockRejectedValueOnce(new ApiError(429, "GitHub API rate limit exceeded"));
    const { result } = renderHook(() => useDiscoverySearch(), { wrapper: createWrapper() });

    act(() => {
      result.current.executeSearch("react", undefined, {});
    });

    await waitFor(() => expect(result.current.status.load.failed).toBe(true));
    expect(result.current.status.load.ready).toBe(false);
    expect(result.current.status.failureMessage).toBe(
      interpolate(t.failure.withCause, {
        outcome: t.discovery.error.searchFailed,
        cause: t.failure.githubRateLimit,
      })
    );
  });

  it("offers a retry for a failed first page unless GitHub does not accept the search", async () => {
    // 說明叫使用者改條件：再按一次重試送出的是同一組多半又被拒的條件
    mockFetchResults
      .mockRejectedValueOnce(new ApiError(429, "GitHub API rate limit exceeded"))
      .mockRejectedValueOnce(
        new ApiError(400, "GitHub rejected the search query", "SEARCH_QUERY_REJECTED")
      );
    const { result } = renderHook(() => useDiscoverySearch(), { wrapper: createWrapper() });
    act(() => {
      result.current.executeSearch("react", undefined, {});
    });
    await waitFor(() => expect(result.current.status.load.failed).toBe(true));
    expect(result.current.status.canRetry).toBe(true);

    act(() => {
      result.current.executeSearch("react user:nobody", undefined, {});
    });

    await waitFor(() =>
      expect(result.current.status.failureMessage).toContain(t.failure.searchQueryRejected)
    );
    expect(result.current.status.canRetry).toBe(false);
  });

  it("offers no retry when loading more is not accepted by GitHub", async () => {
    mockFetchResults
      .mockResolvedValueOnce(page(["page1/repo1"], true))
      .mockRejectedValueOnce(
        new ApiError(400, "GitHub rejected the search query", "SEARCH_QUERY_REJECTED")
      );
    const { result } = renderHook(() => useDiscoverySearch(), { wrapper: createWrapper() });
    act(() => {
      result.current.executeSearch("react", undefined, {});
    });
    await waitFor(() => expect(result.current.repos).toHaveLength(1));

    act(() => {
      result.current.loadMore();
    });

    await waitFor(() => expect(result.current.status.nextPageFailed).toBe(true));
    expect(result.current.status.canRetry).toBe(false);
  });

  it("still offers a retry when a re-read fails, since that message gives no cause", async () => {
    mockFetchResults
      .mockResolvedValueOnce(page(["page1/repo1"], false))
      .mockRejectedValueOnce(
        new ApiError(400, "GitHub rejected the search query", "SEARCH_QUERY_REJECTED")
      );
    const client = createTestQueryClient();
    const { result } = renderHook(() => useDiscoverySearch(), {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client }, children),
    });
    act(() => {
      result.current.executeSearch("react", undefined, {});
    });
    await waitFor(() => expect(result.current.repos).toHaveLength(1));

    await act(async () => {
      await client.refetchQueries({ queryKey: ["discovery"] });
    });

    await waitFor(() => expect(result.current.status.refreshFailed).toBe(true));
    expect(result.current.status.canRetry).toBe(true);
  });

  it("reads again when the same words are searched again after a failure", async () => {
    mockFetchResults
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce(page(["page1/repo1"], false));
    const { result } = renderHook(() => useDiscoverySearch(), { wrapper: createWrapper() });
    act(() => {
      result.current.executeSearch("react", undefined, {});
    });
    await waitFor(() => expect(result.current.status.load.failed).toBe(true));

    act(() => {
      result.current.executeSearch("react", undefined, {});
    });

    await waitFor(() => expect(result.current.repos).toHaveLength(1));
    expect(mockFetchResults).toHaveBeenCalledTimes(2);
  });

  it("keeps the loaded results and says loading more failed, then loads more on retry", async () => {
    // 第 2 頁失敗時「載入更多」不能消失：那樣看起來像已經列完
    mockFetchResults
      .mockResolvedValueOnce(page(["page1/repo1", "page1/repo2"], true))
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce(page(["page2/repo1"], false));
    const { result } = renderHook(() => useDiscoverySearch(), { wrapper: createWrapper() });
    act(() => {
      result.current.executeSearch("react", undefined, {});
    });
    await waitFor(() => expect(result.current.repos).toHaveLength(2));

    act(() => {
      result.current.loadMore();
    });

    await waitFor(() => expect(result.current.status.nextPageFailed).toBe(true));
    expect(result.current.repos).toHaveLength(2);
    expect(result.current.repos[0].full_name).toBe("page1/repo1");
    // totalCount 保留第 1 頁的值
    expect(result.current.totalCount).toBe(10);
    expect(result.current.status.load.ready).toBe(true);
    expect(result.current.status.refreshFailed).toBe(false);
    expect(result.current.status.failureMessage).toBe(
      interpolate(t.failure.withCause, {
        outcome: t.discovery.error.loadMoreFailed,
        cause: t.failure.retry,
      })
    );

    act(() => {
      result.current.status.retryNextPage();
    });

    await waitFor(() => expect(result.current.repos).toHaveLength(3));
    expect(result.current.status.nextPageFailed).toBe(false);
  });

  it("keeps the results and says they were not updated when a re-read fails", async () => {
    // 結果過期（超過 2 分鐘）之後，重新連線、或從別的條件換回來都會整批重讀：第 1 頁重讀失敗時結果留著，不換成錯誤文字
    mockFetchResults
      .mockResolvedValueOnce(page(["page1/repo1"], false))
      .mockRejectedValueOnce(new Error("boom"));
    const client = createTestQueryClient();
    const { result } = renderHook(() => useDiscoverySearch(), {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client }, children),
    });
    act(() => {
      result.current.executeSearch("react", undefined, {});
    });
    await waitFor(() => expect(result.current.repos).toHaveLength(1));

    await act(async () => {
      await client.refetchQueries({ queryKey: ["discovery"] });
    });

    await waitFor(() => expect(result.current.status.refreshFailed).toBe(true));
    expect(result.current.repos).toHaveLength(1);
    expect(result.current.status.nextPageFailed).toBe(false);
    expect(result.current.status.failureMessage).toBe(t.discovery.error.refreshFailed);
  });

  afterEach(() => {
    onlineManager.setOnline(true);
  });

  function withClient(client: QueryClient) {
    return ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);
  }

  it("does not retry a failed search on top of the retries the API client already made", async () => {
    // 疊在 apiCall 自己的重試上的話，請求數與等到失敗的時間都變兩倍：照 app 的查詢預設值不再重試
    mockFetchResults.mockRejectedValue(new Error("boom"));
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: appQueryClient.getDefaultOptions().queries?.retry, retryDelay: 0 },
      },
    });
    const { result } = renderHook(() => useDiscoverySearch(), { wrapper: withClient(client) });

    act(() => {
      result.current.executeSearch("react", undefined, {});
    });

    await waitFor(() => expect(result.current.status.load.failed).toBe(true));
    expect(mockFetchResults).toHaveBeenCalledTimes(1);
  });

  it("keeps the cause while retrying a failed first page", async () => {
    // 沒有資料的查詢一開始讀取，React Query 就把 error 清掉：只看它的話重試中說成「請再試一次」
    let answer: (v: ReturnType<typeof page>) => void = () => {};
    mockFetchResults
      .mockRejectedValueOnce(new ApiError(429, "GitHub API rate limit exceeded"))
      .mockReturnValueOnce(
        new Promise((r) => {
          answer = r;
        })
      );
    const { result } = renderHook(() => useDiscoverySearch(), { wrapper: createWrapper() });
    act(() => {
      result.current.executeSearch("react", undefined, {});
    });
    await waitFor(() => expect(result.current.status.load.failed).toBe(true));
    const withCause = result.current.status.failureMessage;

    act(() => {
      result.current.status.load.retry();
    });

    await waitFor(() => expect(result.current.status.load.inProgress).toBe(true));
    expect(result.current.status.failureMessage).toBe(withCause);
    expect(withCause).toContain(t.failure.githubRateLimit);
    await act(async () => {
      answer(page(["page1/repo1"], false));
    });
    await waitFor(() => expect(result.current.status.failureMessage).toBeNull());
  });

  it("does not call it a failed update while a re-read after a failed load-more is still out", async () => {
    let answerReread: (v: ReturnType<typeof page>) => void = () => {};
    mockFetchResults
      .mockResolvedValueOnce(page(["page1/repo1"], true))
      .mockRejectedValueOnce(new Error("boom"))
      .mockReturnValueOnce(
        new Promise((r) => {
          answerReread = r;
        })
      );
    const client = createTestQueryClient();
    const { result } = renderHook(() => useDiscoverySearch(), { wrapper: withClient(client) });
    act(() => {
      result.current.executeSearch("react", undefined, {});
    });
    await waitFor(() => expect(result.current.repos).toHaveLength(1));
    act(() => {
      result.current.loadMore();
    });
    await waitFor(() => expect(result.current.status.nextPageFailed).toBe(true));

    act(() => {
      void client.refetchQueries({ queryKey: ["discovery"] });
    });

    await waitFor(() => expect(result.current.status.load.inProgress).toBe(true));
    // 還沒讀完：仍是載入更多失敗（isFetchNextPageError 在重讀一開始就變 false）
    expect(result.current.status.refreshFailed).toBe(false);
    expect(result.current.status.nextPageFailed).toBe(true);
    await act(async () => {
      answerReread(page(["page1/repo1"], false));
    });
    await waitFor(() => expect(result.current.status.nextPageFailed).toBe(false));
    expect(result.current.status.refreshFailed).toBe(false);
  });

  it("shows retrying more as in progress while it waits for the connection", async () => {
    mockFetchResults
      .mockResolvedValueOnce(page(["page1/repo1"], true))
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce(page(["page2/repo1"], false));
    const { result } = renderHook(() => useDiscoverySearch(), { wrapper: createWrapper() });
    act(() => {
      result.current.executeSearch("react", undefined, {});
    });
    await waitFor(() => expect(result.current.repos).toHaveLength(1));
    act(() => {
      result.current.loadMore();
    });
    await waitFor(() => expect(result.current.status.nextPageFailed).toBe(true));
    act(() => onlineManager.setOnline(false));

    act(() => {
      result.current.status.retryNextPage();
    });

    await waitFor(() => expect(result.current.status.nextPageInProgress).toBe(true));
    // 在這條裡恢復連線、等暫停的那次讀完：留到 afterEach 才恢復的話，它在收尾時才送出，沒有人等它的結果
    act(() => onlineManager.setOnline(true));
    await waitFor(() => expect(result.current.repos).toHaveLength(2));
  });

  it.each([
    ["other words", "vue", {}],
    // minStars 不併進查詢字串（language 會）：只差在篩選的那一半
    ["other filters", "react", { minStars: 100 }],
  ])(
    "searches %s after a failure instead of re-reading the failed one",
    async (_what, keyword, filters) => {
      mockFetchResults
        .mockRejectedValueOnce(new Error("boom"))
        .mockResolvedValueOnce(page(["other/repo"], false));
      const { result } = renderHook(() => useDiscoverySearch(), { wrapper: createWrapper() });
      act(() => {
        result.current.executeSearch("react", undefined, {});
      });
      await waitFor(() => expect(result.current.status.load.failed).toBe(true));

      act(() => {
        result.current.executeSearch(keyword, undefined, filters);
      });

      await waitFor(() => expect(result.current.repos).toHaveLength(1));
      // 讀的是新的那組條件，不是重讀失敗的那組
      expect(mockFetchResults).toHaveBeenCalledTimes(2);
      expect(mockFetchResults.mock.calls[1][0]).toContain(keyword);
      expect(mockFetchResults.mock.calls[1][1]).toEqual(filters);
    }
  );

  // 正式的 gcTime 30 分鐘：換過條件之後，之前那組還留在快取裡（測試 client 的 0 會讓它一換條件就被清掉）
  function longGcClient() {
    const client = createTestQueryClient();
    client.setDefaultOptions({
      queries: { ...client.getDefaultOptions().queries, gcTime: Infinity },
    });
    return client;
  }

  const quota = () => new ApiError(429, "GitHub API rate limit exceeded", "GITHUB_RATE_LIMIT");

  it.each([
    ["other words", "vue", {}],
    ["other filters", "react", { minStars: 100 }],
  ])(
    "goes back to a search that failed earlier after searching %s, and says it is searching while it reads",
    async (_what, keyword, filters) => {
      let answerAgain: (v: ReturnType<typeof page>) => void = () => {};
      mockFetchResults
        .mockRejectedValueOnce(quota())
        .mockResolvedValueOnce(page(["other/repo"], false))
        .mockReturnValueOnce(
          new Promise((r) => {
            answerAgain = r;
          })
        );
      const { result } = renderHook(() => useDiscoverySearch(), {
        wrapper: withClient(longGcClient()),
      });
      act(() => {
        result.current.executeSearch("react", undefined, {});
      });
      await waitFor(() => expect(result.current.status.load.failed).toBe(true));
      act(() => {
        result.current.executeSearch(keyword, undefined, filters);
      });
      await waitFor(() => expect(result.current.repos[0]?.full_name).toBe("other/repo"));

      act(() => {
        result.current.executeSearch("react", undefined, {});
      });

      // 重讀的是失敗的那組，不是畫面上那組（只比查詢字串、或不比條件的話，重讀的是另一組、畫面停在它的結果）
      await waitFor(() => expect(mockFetchResults).toHaveBeenCalledTimes(3));
      expect(mockFetchResults.mock.calls[2][0]).toBe("react");
      expect(mockFetchResults.mock.calls[2][1]).toEqual({});
      // 換回來是一次新的搜尋：說搜尋中。說成讀不到的話 error 已經被清掉，原因只剩「請再試一次」，旁邊又是重試中
      expect(result.current.status.load.inProgress).toBe(true);
      expect(result.current.status.load.ready).toBe(false);
      expect(result.current.status.load.failed).toBe(false);
      expect(result.current.status.failureMessage).toBeNull();
      await act(async () => {
        answerAgain(page(["facebook/react"], false));
      });
      await waitFor(() => expect(result.current.repos[0]?.full_name).toBe("facebook/react"));
    }
  );

  it("says it is searching when it goes back to a search that failed while the one in between is still out", async () => {
    let answerOther: (v: ReturnType<typeof page>) => void = () => {};
    let answerAgain: (v: ReturnType<typeof page>) => void = () => {};
    mockFetchResults
      .mockRejectedValueOnce(quota())
      .mockReturnValueOnce(
        new Promise((r) => {
          answerOther = r;
        })
      )
      .mockReturnValueOnce(
        new Promise((r) => {
          answerAgain = r;
        })
      );
    const { result } = renderHook(() => useDiscoverySearch(), {
      wrapper: withClient(longGcClient()),
    });
    act(() => {
      result.current.executeSearch("react", undefined, {});
    });
    await waitFor(() => expect(result.current.status.load.failed).toBe(true));
    act(() => {
      result.current.executeSearch("vue", undefined, {});
    });
    await waitFor(() => expect(mockFetchResults).toHaveBeenCalledTimes(2));

    act(() => {
      result.current.executeSearch("react", undefined, {});
    });

    // 中間那組沒讀完也一樣：失敗只記畫面上這組條件的，換回來時不沿用之前記到的
    await waitFor(() => expect(mockFetchResults).toHaveBeenCalledTimes(3));
    expect(mockFetchResults.mock.calls[2][0]).toBe("react");
    expect(result.current.status.load.inProgress).toBe(true);
    expect(result.current.status.load.failed).toBe(false);
    expect(result.current.status.failureMessage).toBeNull();
    await act(async () => {
      answerOther(page(["vue/vue"], false));
      answerAgain(page(["facebook/react"], false));
    });
    await waitFor(() => expect(result.current.repos[0]?.full_name).toBe("facebook/react"));
  });

  it("says it is searching when the words that failed are searched again after leaving the page", async () => {
    let answerAgain: (v: ReturnType<typeof page>) => void = () => {};
    mockFetchResults.mockRejectedValueOnce(quota()).mockReturnValueOnce(
      new Promise((r) => {
        answerAgain = r;
      })
    );
    const client = longGcClient();
    const first = renderHook(() => useDiscoverySearch(), { wrapper: withClient(client) });
    act(() => {
      first.result.current.executeSearch("react", undefined, {});
    });
    await waitFor(() => expect(first.result.current.status.load.failed).toBe(true));
    first.unmount();
    const { result } = renderHook(() => useDiscoverySearch(), { wrapper: withClient(client) });

    act(() => {
      result.current.executeSearch("react", undefined, {});
    });

    await waitFor(() => expect(result.current.status.load.inProgress).toBe(true));
    expect(result.current.status.load.failed).toBe(false);
    expect(result.current.status.failureMessage).toBeNull();
    await act(async () => {
      answerAgain(page(["facebook/react"], false));
    });
    await waitFor(() => expect(result.current.repos).toHaveLength(1));
  });

  it("does not show one search's failure on another search while that one re-reads", async () => {
    let answerB: (v: ReturnType<typeof page>) => void = () => {};
    mockFetchResults
      .mockResolvedValueOnce(page(["b/one"], false))
      .mockResolvedValueOnce(page(["a/one"], false))
      .mockRejectedValueOnce(new Error("boom"))
      .mockReturnValueOnce(
        new Promise((r) => {
          answerB = r;
        })
      );
    const client = longGcClient();
    const { result } = renderHook(() => useDiscoverySearch(), { wrapper: withClient(client) });
    act(() => {
      result.current.executeSearch("vue", undefined, {});
    });
    await waitFor(() => expect(result.current.repos[0]?.full_name).toBe("b/one"));
    act(() => {
      result.current.executeSearch("react", undefined, {});
    });
    await waitFor(() => expect(result.current.repos[0]?.full_name).toBe("a/one"));
    await act(async () => {
      await client.refetchQueries({ queryKey: ["discovery"], type: "active" });
    });
    await waitFor(() => expect(result.current.status.refreshFailed).toBe(true));
    // 換回去的那組已經過期：帶著舊結果重讀
    await act(async () => {
      await client.invalidateQueries({
        queryKey: queryKeys.discovery.search({ query: "vue", filters: {} }),
        refetchType: "none",
      });
    });

    act(() => {
      result.current.executeSearch("vue", undefined, {});
    });

    await waitFor(() => expect(result.current.repos[0]?.full_name).toBe("b/one"));
    await waitFor(() => expect(result.current.status.load.inProgress).toBe(true));
    expect(result.current.status.refreshFailed).toBe(false);
    expect(result.current.status.nextPageFailed).toBe(false);
    expect(result.current.status.failureMessage).toBeNull();
    await act(async () => {
      answerB(page(["b/one"], false));
    });
  });

  it.each([false, true])(
    "says the cause of the latest failure when a retry fails for another reason (StrictMode %s)",
    async (strict) => {
      let failRetry: (e: unknown) => void = () => {};
      mockFetchResults.mockRejectedValueOnce(quota()).mockReturnValueOnce(
        new Promise((_, reject) => {
          failRetry = reject;
        })
      );
      const { result } = renderHook(() => useDiscoverySearch(), {
        wrapper: createWrapper(),
        reactStrictMode: strict,
      });
      act(() => {
        result.current.executeSearch("react", undefined, {});
      });
      await waitFor(() => expect(result.current.status.load.failed).toBe(true));
      expect(result.current.status.failureMessage).toContain(t.failure.githubRateLimit);
      act(() => {
        result.current.status.load.retry();
      });
      await waitFor(() => expect(result.current.status.load.inProgress).toBe(true));

      await act(async () => {
        failRetry(new ApiError(502, "GitHub API request failed"));
      });

      await waitFor(() =>
        expect(result.current.status.failureMessage).toContain(t.failure.githubUnavailable)
      );
      expect(result.current.status.load.inProgress).toBe(false);
      expect(result.current.status.load.failed).toBe(true);
    }
  );

  it("keeps the cause while a retry of the first page waits for the connection", async () => {
    mockFetchResults
      .mockRejectedValueOnce(
        new ApiError(0, `${API_ERROR_MESSAGES.NETWORK_ERROR}: Failed to fetch`)
      )
      .mockResolvedValueOnce(page(["page1/repo1"], false));
    const { result } = renderHook(() => useDiscoverySearch(), { wrapper: createWrapper() });
    act(() => {
      result.current.executeSearch("react", undefined, {});
    });
    await waitFor(() => expect(result.current.status.load.failed).toBe(true));
    const cause = result.current.status.failureMessage;
    expect(cause).toContain(t.failure.engineUnreachable);
    act(() => onlineManager.setOnline(false));

    act(() => {
      result.current.status.load.retry();
    });

    await waitFor(() => expect(result.current.status.load.inProgress).toBe(true));
    expect(result.current.status.load.failed).toBe(true);
    expect(result.current.status.failureMessage).toBe(cause);
    // 在這條裡恢復連線、等暫停的那次讀完
    // （理由見 "shows retrying more as in progress while it waits for the connection"）
    act(() => onlineManager.setOnline(true));
    await waitFor(() => expect(result.current.repos).toHaveLength(1));
    expect(result.current.status.failureMessage).toBeNull();
  });

  it("asks only for the next page when the same words are searched again after loading more failed", async () => {
    // 整批重讀每一頁都要一個請求，多半又撞上同一個限流，原因也會換成「沒有更新成功」
    let answerNext: (v: ReturnType<typeof page>) => void = () => {};
    mockFetchResults
      .mockResolvedValueOnce(page(["page1/repo1"], true))
      .mockRejectedValueOnce(quota())
      .mockReturnValueOnce(
        new Promise((r) => {
          answerNext = r;
        })
      );
    const { result } = renderHook(() => useDiscoverySearch(), { wrapper: createWrapper() });
    act(() => {
      result.current.executeSearch("react", undefined, {});
    });
    await waitFor(() => expect(result.current.repos).toHaveLength(1));
    act(() => {
      result.current.loadMore();
    });
    await waitFor(() => expect(result.current.status.nextPageFailed).toBe(true));
    const cause = result.current.status.failureMessage;
    expect(cause).toContain(t.failure.githubRateLimit);

    act(() => {
      result.current.executeSearch("react", undefined, {});
    });

    await waitFor(() => expect(result.current.status.nextPageInProgress).toBe(true));
    expect(mockFetchResults).toHaveBeenCalledTimes(3);
    expect(mockFetchResults.mock.calls[2][2]).toBe(2);
    expect(result.current.status.refreshFailed).toBe(false);
    expect(result.current.status.failureMessage).toBe(cause);
    await act(async () => {
      answerNext(page(["page2/repo1"], false));
    });
    await waitFor(() => expect(result.current.repos).toHaveLength(2));
    expect(result.current.status.nextPageFailed).toBe(false);
  });

  it("does not send the same search again while its retry is still out", async () => {
    // 重送會中止前一個，但 sidecar 照樣跑完：GitHub 配額花兩次
    let answerRetry: (v: ReturnType<typeof page>) => void = () => {};
    mockFetchResults
      .mockResolvedValueOnce(page(["page1/repo1"], false))
      .mockRejectedValueOnce(new Error("boom"))
      .mockReturnValueOnce(
        new Promise((r) => {
          answerRetry = r;
        })
      );
    const client = createTestQueryClient();
    const { result } = renderHook(() => useDiscoverySearch(), { wrapper: withClient(client) });
    act(() => {
      result.current.executeSearch("react", undefined, {});
    });
    await waitFor(() => expect(result.current.repos).toHaveLength(1));
    await act(async () => {
      await client.refetchQueries({ queryKey: ["discovery"] });
    });
    await waitFor(() => expect(result.current.status.refreshFailed).toBe(true));
    act(() => {
      result.current.executeSearch("react", undefined, {});
    });
    await waitFor(() => expect(result.current.status.load.inProgress).toBe(true));

    act(() => {
      result.current.executeSearch("react", undefined, {});
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(mockFetchResults).toHaveBeenCalledTimes(3);
    await act(async () => {
      answerRetry(page(["page1/repo1"], false));
    });
    await waitFor(() => expect(result.current.status.refreshFailed).toBe(false));
  });

  it("does not send the same search again after it succeeded", async () => {
    mockFetchResults.mockResolvedValueOnce(page(["page1/repo1"], false));
    const { result } = renderHook(() => useDiscoverySearch(), { wrapper: createWrapper() });
    act(() => {
      result.current.executeSearch("react", undefined, {});
    });
    await waitFor(() => expect(result.current.repos).toHaveLength(1));

    act(() => {
      result.current.executeSearch("react", undefined, {});
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(mockFetchResults).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["the first page", false, "searchTimedOut"],
    ["loading more", true, "loadMoreTimedOut"],
  ] as const)("says %s got no response when it timed out", async (_what, more, copy) => {
    const timedOut = new ApiError(0, API_ERROR_MESSAGES.TIMED_OUT);
    if (more) {
      mockFetchResults
        .mockResolvedValueOnce(page(["page1/repo1"], true))
        .mockRejectedValueOnce(timedOut);
    } else {
      mockFetchResults.mockRejectedValueOnce(timedOut);
    }
    const { result } = renderHook(() => useDiscoverySearch(), { wrapper: createWrapper() });
    act(() => {
      result.current.executeSearch("react", undefined, {});
    });
    if (more) {
      await waitFor(() => expect(result.current.repos).toHaveLength(1));
      act(() => {
        result.current.loadMore();
      });
    }

    await waitFor(() => expect(result.current.status.failureMessage).toBe(t.discovery.error[copy]));
  });
});
