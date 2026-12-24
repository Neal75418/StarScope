/**
 * 一份資料讀不到，要多久、送幾個請求才說讀不到：apiCall 對讀取自己會重試，連得上時正式的 QueryClient 不再疊一層。
 * 疊上去的話每份資料最多 6 個請求，後端立刻回 500 也要至少 3 秒才說（apiCall 的退避走兩輪）。
 * sidecar 在讀取途中斷了的話等連上再讀一次（見下方）
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { QueryClient, QueryObserver, onlineManager } from "@tanstack/react-query";
import type { QueryObserverResult } from "@tanstack/react-query";
import { queryClient } from "../react-query";
import { getTrends } from "../../api/client";
import { MAX_RETRIES, RETRY_DELAY_MS } from "../../constants/api";

describe("a read that keeps failing", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    onlineManager.setOnline(true);
  });

  it("is shown as failed after the API client's own retries, without React Query asking again", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () => ({
      ok: false,
      status: 500,
      json: async () => ({ detail: "boom" }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new QueryClient({ defaultOptions: queryClient.getDefaultOptions() });
    const observer = new QueryObserver(client, {
      queryKey: ["probe"],
      queryFn: () => getTrends({ sortBy: "velocity", limit: 10 }),
    });
    const start = Date.now();
    let failedAt: number | null = null;
    const unsubscribe = observer.subscribe((result) => {
      if (result.isError && failedAt === null) failedAt = Date.now();
    });

    try {
      await vi.advanceTimersByTimeAsync(60_000);
    } finally {
      unsubscribe();
      client.clear();
    }

    expect(fetchMock).toHaveBeenCalledTimes(1 + MAX_RETRIES);
    // 等的只有 apiCall 自己的退避（RETRY_DELAY_MS 起、每次加倍）
    expect(failedAt).toBe(start + RETRY_DELAY_MS * (2 ** MAX_RETRIES - 1));
  });

  describe("when the data engine goes away during the read", () => {
    // 讀取途中 sidecar 斷了：apiCall 每次連不上都會觸發探測，落空兩次就把 onlineManager 設成離線，通常比 apiCall 放棄早
    // （sidecarConnection；這裡由 fetch 的 mock 直接設成離線）。這時不說讀不到，
    // 等重新連上再讀一次——refetchOnReconnect 關掉的查詢（例如 useDigest）不會自己重讀，說了讀不到就一直停在那裡
    const unreachable = () => Promise.reject(new TypeError("Load failed"));
    const answered = () =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({ success: true, data: { trends: [] }, message: "" }),
      });

    function observe(fetchMock: ReturnType<typeof vi.fn>) {
      vi.stubGlobal("fetch", fetchMock);
      const client = new QueryClient({ defaultOptions: queryClient.getDefaultOptions() });
      // 連上時接著讀靠 client 訂閱 onlineManager（QueryClientProvider 掛上時做的事）
      client.mount();
      const observer = new QueryObserver(client, {
        queryKey: ["probe"],
        queryFn: () => getTrends({ sortBy: "velocity", limit: 10 }),
        refetchOnReconnect: false,
      });
      const seen: QueryObserverResult[] = [];
      const unsubscribe = observer.subscribe((result) => seen.push(result));
      return {
        latest: () => observer.getCurrentResult(),
        sawError: () => seen.some((result) => result.isError),
        dispose: () => {
          unsubscribe();
          client.clear();
          client.unmount();
        },
      };
    }

    it("waits for the connection instead of saying it failed, then reads again", async () => {
      vi.useFakeTimers();
      const fetchMock = vi.fn<() => Promise<unknown>>(() => {
        onlineManager.setOnline(false);
        return unreachable();
      });
      const probe = observe(fetchMock);
      try {
        await vi.advanceTimersByTimeAsync(10_000);
        expect(fetchMock).toHaveBeenCalledTimes(1 + MAX_RETRIES);
        expect(probe.latest().fetchStatus).toBe("paused");
        expect(probe.sawError()).toBe(false);

        fetchMock.mockImplementation(answered);
        onlineManager.setOnline(true);
        await vi.advanceTimersByTimeAsync(1_000);

        expect(probe.latest().isSuccess).toBe(true);
        expect(probe.sawError()).toBe(false);
      } finally {
        probe.dispose();
      }
    });

    it("says it failed when the engine goes away again during the read after reconnecting", async () => {
      // 只等一次：連上後那次又讀不到就照實說，不一直重來
      vi.useFakeTimers();
      const fetchMock = vi.fn<() => Promise<unknown>>(() => {
        onlineManager.setOnline(false);
        return unreachable();
      });
      const probe = observe(fetchMock);
      try {
        await vi.advanceTimersByTimeAsync(10_000);
        onlineManager.setOnline(true);
        await vi.advanceTimersByTimeAsync(10_000);

        expect(probe.latest().isError).toBe(true);
        expect(fetchMock).toHaveBeenCalledTimes(2 * (1 + MAX_RETRIES));
      } finally {
        probe.dispose();
      }
    });
  });
});
