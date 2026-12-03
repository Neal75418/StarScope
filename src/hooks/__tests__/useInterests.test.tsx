/**
 * useInterests hook 測試：讀取與 CRUD mutations。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { useInterests } from "../useInterests";
import * as apiClient from "../../api/client";
import { createTestQueryClient, queryKeys } from "../../lib/react-query";
import { ApiError } from "../../api/types";
import { API_ERROR_MESSAGES } from "../../constants/api";

const keepRefetchingMock = vi.hoisted(() => vi.fn());
vi.mock("../../lib/react-query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/react-query")>()),
  keepRefetchingAfterTimeout: keepRefetchingMock,
}));

vi.mock("../../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api/client")>();
  return {
    ...actual,
    getInterests: vi.fn(),
    createInterest: vi.fn(),
    deleteInterest: vi.fn(),
    getExclusions: vi.fn(),
    addExclusion: vi.fn(),
    removeExclusion: vi.fn(),
  };
});

function createWrapper() {
  const client = createTestQueryClient();
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(apiClient.getInterests).mockResolvedValue({
    interests: [{ id: 1, term: "tauri", kind: "topic", weight: 3 }],
  });
  vi.mocked(apiClient.getExclusions).mockResolvedValue({
    exclusions: [{ id: 1, term: "awesome" }],
  });
});

describe("useInterests", () => {
  it("loads interests and exclusions", async () => {
    const { result } = renderHook(() => useInterests(), { wrapper: createWrapper() });

    await waitFor(() => expect(result.current.interests).toHaveLength(1));
    expect(result.current.exclusions[0].term).toBe("awesome");
  });

  it("create calls the API with the given input", async () => {
    vi.mocked(apiClient.createInterest).mockResolvedValue({
      id: 2,
      term: "rust",
      kind: "language",
      weight: 2,
    });

    const { result } = renderHook(() => useInterests(), { wrapper: createWrapper() });

    await waitFor(() => expect(result.current.interests).toHaveLength(1));
    await act(async () => {
      await result.current.create({ term: "rust", kind: "language", weight: 2 });
    });

    await waitFor(() => expect(apiClient.createInterest).toHaveBeenCalled());
  });

  it("remove calls API", async () => {
    vi.mocked(apiClient.deleteInterest).mockResolvedValue(undefined);

    const { result } = renderHook(() => useInterests(), { wrapper: createWrapper() });

    await waitFor(() => expect(result.current.interests).toHaveLength(1));
    await act(async () => {
      await result.current.remove(1);
    });

    await waitFor(() => expect(apiClient.deleteInterest).toHaveBeenCalledWith(1));
  });

  it("addExclude and removeExclude call API", async () => {
    vi.mocked(apiClient.addExclusion).mockResolvedValue({ id: 2, term: "boilerplate" });
    vi.mocked(apiClient.removeExclusion).mockResolvedValue(undefined);

    const { result } = renderHook(() => useInterests(), { wrapper: createWrapper() });

    await waitFor(() => expect(result.current.exclusions).toHaveLength(1));
    await act(async () => {
      await result.current.addExclude("boilerplate");
    });
    await waitFor(() => expect(apiClient.addExclusion).toHaveBeenCalledWith("boilerplate"));

    await act(async () => {
      await result.current.removeExclude(1);
    });
    await waitFor(() => expect(apiClient.removeExclusion).toHaveBeenCalledWith(1));
  });
});

// 探索頁看 GET /feed 的 has_interests 決定要不要產生今日推薦、空的時怎麼說：快取 5 分鐘內新鮮，
// 不讓它重讀的話，剛加了第一個興趣、回到探索頁還是說去新增興趣、也不產生
describe("useInterests keeps today's feed in step", () => {
  function setup() {
    const client = createTestQueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    const feedInvalidated = () =>
      invalidate.mock.calls.some(
        ([filters]) => JSON.stringify(filters?.queryKey) === JSON.stringify(queryKeys.feed.today())
      );
    return { client, wrapper, feedInvalidated, invalidate };
  }

  it.each([
    ["adding an interest", "create"],
    ["removing an interest", "remove"],
  ] as const)("%s makes today's feed read again", async (_label, action) => {
    vi.mocked(apiClient.createInterest).mockResolvedValue({
      id: 2,
      term: "rust",
      kind: "language",
      weight: 2,
    });
    vi.mocked(apiClient.deleteInterest).mockResolvedValue(undefined);
    const { wrapper, feedInvalidated } = setup();
    const { result } = renderHook(() => useInterests(), { wrapper });
    await waitFor(() => expect(result.current.interests).toHaveLength(1));

    await act(async () => {
      if (action === "create")
        await result.current.create({ term: "rust", kind: "language", weight: 2 });
      else await result.current.remove(1);
    });

    expect(feedInvalidated()).toBe(true);
  });

  it("marks the cached feed as having interests once one is added", async () => {
    // 剛加了第一個興趣回探索頁：重讀回來之前，快取裡的 has_interests 還是 false 的話會先閃一下「去新增興趣」
    vi.mocked(apiClient.createInterest).mockResolvedValue({
      id: 2,
      term: "rust",
      kind: "language",
      weight: 2,
    });
    const { client, wrapper } = setup();
    // 在設定頁時探索頁沒掛著，今日推薦的快取照 app 的 gcTime 留著（測試 client 預設 0，會馬上被清掉）
    client.setQueryDefaults(queryKeys.feed.today(), { gcTime: Infinity });
    client.setQueryData(queryKeys.feed.today(), {
      feed_date: "2026-08-01",
      has_interests: false,
      items: [],
    });
    const { result } = renderHook(() => useInterests(), { wrapper });
    await waitFor(() => expect(result.current.interests).toHaveLength(1));

    await act(async () => {
      await result.current.create({ term: "rust", kind: "language", weight: 2 });
    });

    expect(client.getQueryData(queryKeys.feed.today())).toEqual({
      feed_date: "2026-08-01",
      has_interests: true,
      items: [],
    });
    // 先記再失效：反過來的話 setQueryData 會把它當成剛讀到的，5 分鐘內回探索頁不會重讀
    expect(client.getQueryState(queryKeys.feed.today())?.isInvalidated).toBe(true);
  });

  it.each([
    ["the last interest", [{ id: 1, term: "tauri", kind: "topic", weight: 3 }], false],
    [
      "one of two interests",
      [
        { id: 1, term: "tauri", kind: "topic", weight: 3 },
        { id: 2, term: "rust", kind: "language", weight: 2 },
      ],
      true,
    ],
  ] as const)(
    "after removing %s, the cached feed says whether any are left",
    async (_label, interests, stillHasInterests) => {
      // 刪掉最後一個興趣回探索頁：快取還寫著有興趣的話，重讀回來之前會先送一次產生（只會回 0，還計入限流）
      vi.mocked(apiClient.getInterests).mockResolvedValue({ interests: [...interests] });
      vi.mocked(apiClient.deleteInterest).mockResolvedValue(undefined);
      const { client, wrapper } = setup();
      client.setQueryDefaults(queryKeys.feed.today(), { gcTime: Infinity });
      client.setQueryData(queryKeys.feed.today(), {
        feed_date: "2026-08-01",
        has_interests: true,
        items: [],
      });
      const { result } = renderHook(() => useInterests(), { wrapper });
      await waitFor(() => expect(result.current.interests).toHaveLength(interests.length));

      await act(async () => {
        await result.current.remove(1);
      });

      expect(client.getQueryData(queryKeys.feed.today())).toEqual({
        feed_date: "2026-08-01",
        has_interests: stillHasInterests,
        items: [],
      });
      expect(client.getQueryState(queryKeys.feed.today())?.isInvalidated).toBe(true);
    }
  );

  it("makes today's feed read again when adding an interest fails, since it may have been added", async () => {
    vi.mocked(apiClient.createInterest).mockRejectedValue(new ApiError(500, "boom"));
    const { wrapper, feedInvalidated } = setup();
    const { result } = renderHook(() => useInterests(), { wrapper });
    await waitFor(() => expect(result.current.interests).toHaveLength(1));

    await act(async () => {
      await result.current.create({ term: "rust", kind: "language", weight: 2 }).catch(() => {});
    });

    expect(feedInvalidated()).toBe(true);
  });

  it("keeps reading today's feed too when adding an interest got no response", async () => {
    // 伺服器可能晚一點才加好：之後幾分鐘的定期重讀也要讓探索頁知道有興趣了
    vi.mocked(apiClient.createInterest).mockRejectedValue(
      new ApiError(0, API_ERROR_MESSAGES.TIMED_OUT)
    );
    const { wrapper, feedInvalidated, invalidate } = setup();
    const { result } = renderHook(() => useInterests(), { wrapper });
    await waitFor(() => expect(result.current.interests).toHaveLength(1));

    await act(async () => {
      await result.current.create({ term: "rust", kind: "language", weight: 2 }).catch(() => {});
    });
    expect(keepRefetchingMock).toHaveBeenCalledTimes(1);
    invalidate.mockClear();
    (keepRefetchingMock.mock.calls[0][0] as () => void)();

    expect(feedInvalidated()).toBe(true);
  });

  it("leaves today's feed alone when an exclusion changes", async () => {
    // 排除字詞不影響有沒有興趣，也不會改今天已經產生的推薦
    vi.mocked(apiClient.addExclusion).mockResolvedValue({ id: 2, term: "x" });
    const { wrapper, feedInvalidated } = setup();
    const { result } = renderHook(() => useInterests(), { wrapper });
    await waitFor(() => expect(result.current.interests).toHaveLength(1));

    await act(async () => {
      await result.current.addExclude("x");
    });

    expect(feedInvalidated()).toBe(false);
  });
});
