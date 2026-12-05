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

  // 有沒有興趣、這一天用目前的興趣與排除字詞產生過沒，都由今日推薦回：改了就要重讀，探索頁才知道要不要再產生
  const actions = {
    create: (r: ReturnType<typeof useInterests>) =>
      r.create({ term: "rust", kind: "language", weight: 2 }),
    remove: (r: ReturnType<typeof useInterests>) => r.remove(1),
    addExclude: (r: ReturnType<typeof useInterests>) => r.addExclude("x"),
    removeExclude: (r: ReturnType<typeof useInterests>) => r.removeExclude(1),
  };

  it.each([
    ["adding an interest", "create"],
    ["removing an interest", "remove"],
    ["adding an exclusion", "addExclude"],
    ["removing an exclusion", "removeExclude"],
  ] as const)("%s makes today's feed read again", async (_label, action) => {
    vi.mocked(apiClient.createInterest).mockResolvedValue({
      id: 2,
      term: "rust",
      kind: "language",
      weight: 2,
    });
    vi.mocked(apiClient.deleteInterest).mockResolvedValue(undefined);
    vi.mocked(apiClient.addExclusion).mockResolvedValue({ id: 2, term: "x" });
    vi.mocked(apiClient.removeExclusion).mockResolvedValue(undefined);
    const { wrapper, feedInvalidated } = setup();
    const { result } = renderHook(() => useInterests(), { wrapper });
    await waitFor(() => expect(result.current.interests).toHaveLength(1));

    await act(async () => {
      await actions[action](result.current);
    });

    expect(feedInvalidated()).toBe(true);
  });

  it.each([
    ["adding an exclusion", "addExclude"],
    ["removing an exclusion", "removeExclude"],
  ] as const)(
    "makes today's feed read again when %s fails, since it may have been done",
    async (_label, action) => {
      vi.mocked(apiClient.addExclusion).mockRejectedValue(new ApiError(500, "boom"));
      vi.mocked(apiClient.removeExclusion).mockRejectedValue(new ApiError(500, "boom"));
      const { wrapper, feedInvalidated } = setup();
      const { result } = renderHook(() => useInterests(), { wrapper });
      await waitFor(() => expect(result.current.interests).toHaveLength(1));

      await act(async () => {
        await actions[action](result.current).catch(() => {});
      });

      expect(feedInvalidated()).toBe(true);
    }
  );

  it.each([
    ["adding an interest", "create"],
    ["removing an interest", "remove"],
  ] as const)(
    "makes today's feed read again when %s fails, since it may have been done",
    async (_label, action) => {
      // 刪最後一個時回 404（上一次逾時其實已經刪了）：有沒有興趣只能等今日推薦重讀回來才知道
      vi.mocked(apiClient.createInterest).mockRejectedValue(new ApiError(500, "boom"));
      vi.mocked(apiClient.deleteInterest).mockRejectedValue(
        new ApiError(404, "Interest not found")
      );
      const { wrapper, feedInvalidated } = setup();
      const { result } = renderHook(() => useInterests(), { wrapper });
      await waitFor(() => expect(result.current.interests).toHaveLength(1));

      await act(async () => {
        await actions[action](result.current).catch(() => {});
      });

      expect(feedInvalidated()).toBe(true);
    }
  );

  it.each([
    ["adding an interest", "create"],
    ["removing an interest", "remove"],
  ] as const)("keeps reading today's feed too when %s got no response", async (_label, action) => {
    // 伺服器可能晚一點才做完：之後幾分鐘的定期重讀也要讓探索頁知道有沒有興趣
    vi.mocked(apiClient.createInterest).mockRejectedValue(
      new ApiError(0, API_ERROR_MESSAGES.TIMED_OUT)
    );
    vi.mocked(apiClient.deleteInterest).mockRejectedValue(
      new ApiError(0, API_ERROR_MESSAGES.TIMED_OUT)
    );
    const { wrapper, feedInvalidated, invalidate } = setup();
    const { result } = renderHook(() => useInterests(), { wrapper });
    await waitFor(() => expect(result.current.interests).toHaveLength(1));

    await act(async () => {
      await actions[action](result.current).catch(() => {});
    });
    expect(keepRefetchingMock).toHaveBeenCalledTimes(1);
    invalidate.mockClear();
    (keepRefetchingMock.mock.calls[0][0] as () => void)();

    expect(feedInvalidated()).toBe(true);
  });
});
