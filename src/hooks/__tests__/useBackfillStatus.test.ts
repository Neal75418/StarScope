import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, waitFor, act } from "@testing-library/react";
import { createElement } from "react";
import type { ReactNode } from "react";
import { QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { useBackfillStatus } from "../useBackfillStatus";
import * as apiClient from "../../api/client";
import { createTestQueryClient, invalidateTrackedRepos, queryKeys } from "../../lib/react-query";
import { BACKFILL_OFFLINE_RECHECK_MS } from "../../constants/polling";
import { translations } from "../../i18n/translations";

const t = translations.en;

/** 讀得到的回填狀態（檔尾幾組共用） */
const readyStatus: apiClient.BackfillStatus = {
  repo_id: 1,
  repo_name: "test/repo",
  can_backfill: true,
  current_stars: 100,
  max_stars_allowed: 5000,
  has_backfilled_data: false,
  backfilled_days: 0,
  backfilled_rows: 0,
  message: "Ready to backfill",
};
/** 連不上資料引擎 */
const unreachable = () => new apiClient.ApiError(0, "Network error: Load failed");

vi.mock("../../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api/client")>();
  return {
    ...actual,
    getBackfillStatus: vi.fn(),
  };
});

function createWrapper() {
  const client = createTestQueryClient();
  return ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children);
}

/** 隔一個 macrotask 才結算，像真的 HTTP（畫面看得到讀取中）；同一輪就結算的情況見檔尾「settles right away」那組 */
function later<T>(settle: () => T): Promise<T> {
  return new Promise<T>((resolve, reject) =>
    setTimeout(() => {
      try {
        resolve(settle());
      } catch (e) {
        reject(e);
      }
    }, 10)
  );
}

describe("useBackfillStatus", () => {
  const mockStatus: apiClient.BackfillStatus = {
    repo_id: 1,
    repo_name: "test/repo",
    can_backfill: true,
    current_stars: 100,
    max_stars_allowed: 5000,
    has_backfilled_data: false,
    backfilled_days: 0,
    backfilled_rows: 0,
    message: "Ready to backfill",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(apiClient.getBackfillStatus).mockReset();
  });

  it("returns initial loading state", () => {
    vi.mocked(apiClient.getBackfillStatus).mockImplementation(() => new Promise(() => {}));

    const { result } = renderHook(() => useBackfillStatus(1, false), {
      wrapper: createWrapper(),
    });

    expect(result.current.loading).toBe(true);
    expect(result.current.status).toBe(null);
    expect(result.current.error).toBe(null);
    expect(result.current.isOffline).toBe(false);
  });

  it("loads status successfully", async () => {
    vi.mocked(apiClient.getBackfillStatus).mockResolvedValue(mockStatus);

    const { result } = renderHook(() => useBackfillStatus(1, false), {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    expect(result.current.status).toEqual(mockStatus);
    expect(result.current.error).toBe(null);
    expect(result.current.lastUpdated).toBeInstanceOf(Date);
  });

  it("does not load when exceedsStarLimit is true", async () => {
    vi.mocked(apiClient.getBackfillStatus).mockResolvedValue(mockStatus);

    const { result } = renderHook(() => useBackfillStatus(1, true), {
      wrapper: createWrapper(),
    });

    // Query is disabled — should never fire
    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });
    expect(apiClient.getBackfillStatus).not.toHaveBeenCalled();
  });

  it("handles 404 error by setting status to null", async () => {
    vi.mocked(apiClient.getBackfillStatus).mockRejectedValue(
      new apiClient.ApiError(404, "Not found")
    );

    const { result } = renderHook(() => useBackfillStatus(1, false), {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    expect(result.current.status).toBe(null);
    expect(result.current.error).toBe(null);
  });

  it("handles network error with offline state", async () => {
    // apiCall 把 fetch 失敗包成 ApiError(0, "Network error: …")（WebKit 的訊息是 Load failed）
    vi.mocked(apiClient.getBackfillStatus).mockRejectedValue(
      new apiClient.ApiError(0, "Network error: Load failed")
    );

    const { result } = renderHook(() => useBackfillStatus(1, false), {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      expect(result.current.isOffline).toBe(true);
    });

    // 第一次讀就連不上：沒有之前讀到的狀態，不能說「顯示快取資料」
    expect(result.current.status).toBeNull();
    expect(result.current.error).toBe(t.starHistory.offlineNoStatus);
  });

  it("says it shows the earlier status when the engine can't be reached after a successful read", async () => {
    vi.mocked(apiClient.getBackfillStatus)
      .mockImplementationOnce(() => later(() => mockStatus))
      .mockImplementationOnce(() =>
        later(() => {
          throw new apiClient.ApiError(0, "Network error: Load failed");
        })
      );
    const { result } = renderHook(() => useBackfillStatus(1, false), { wrapper: createWrapper() });
    await waitFor(() => expect(result.current.status).toEqual(mockStatus));

    await act(async () => {
      await result.current.loadStatus();
    });

    await waitFor(() => expect(result.current.isOffline).toBe(true));
    expect(result.current.status).toEqual(mockStatus);
    expect(result.current.error).toBe(t.starHistory.offline);
  });

  it("keeps the status read earlier when the chart is reopened and the engine can't be reached", async () => {
    // 收起再打開是新的一份 hook：之前讀到的在查詢快取裡，連不上時要留著它，不能換成空的
    const client = createTestQueryClient();
    client.setDefaultOptions({
      queries: { ...client.getDefaultOptions().queries, gcTime: Infinity },
    });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);
    vi.mocked(apiClient.getBackfillStatus)
      .mockImplementationOnce(() => later(() => mockStatus))
      .mockImplementationOnce(() =>
        later(() => {
          throw new apiClient.ApiError(0, "Network error: Load failed");
        })
      );
    const first = renderHook(() => useBackfillStatus(1, false), { wrapper });
    await waitFor(() => expect(first.result.current.status).toEqual(mockStatus));
    first.unmount();

    const again = renderHook(() => useBackfillStatus(1, false), { wrapper });

    await waitFor(() => expect(again.result.current.isOffline).toBe(true));
    expect(again.result.current.status).toEqual(mockStatus);
    expect(client.getQueryData(queryKeys.backfill.status(1))).toEqual(mockStatus);
    expect(again.result.current.error).toBe(t.starHistory.offline);
  });

  it("reports loading while the first read waits for the connection", () => {
    // sidecar 斷線時查詢暫停（isLoading 是 false）：還沒讀到就要算載入中，不能讓回填區塊當成讀完了
    vi.mocked(apiClient.getBackfillStatus).mockResolvedValue(mockStatus);
    onlineManager.setOnline(false);
    try {
      const { result } = renderHook(() => useBackfillStatus(1, false), {
        wrapper: createWrapper(),
      });

      expect(result.current.statusLoad.inProgress).toBe(true);
      expect(result.current.loading).toBe(true);
      expect(apiClient.getBackfillStatus).not.toHaveBeenCalled();
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it("does not report loading once the first read failed", async () => {
    vi.mocked(apiClient.getBackfillStatus)
      .mockRejectedValueOnce(new apiClient.ApiError(500, "Internal server error"))
      .mockImplementationOnce(() => new Promise(() => {}));
    const { result } = renderHook(() => useBackfillStatus(1, false), { wrapper: createWrapper() });
    await waitFor(() => expect(result.current.statusLoad.failed).toBe(true));

    // 重讀時 React Query 把查詢改回 pending：讀不到的說明與重試鈕要留著，不換成「檢查中」
    act(() => {
      void result.current.loadStatus();
    });

    await waitFor(() => expect(result.current.statusLoad.inProgress).toBe(true));
    expect(result.current.loading).toBe(false);
  });

  it("handles other errors", async () => {
    vi.mocked(apiClient.getBackfillStatus).mockRejectedValue(
      new apiClient.ApiError(400, "Bad request")
    );

    const { result } = renderHook(() => useBackfillStatus(1, false), {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    // 讀的是狀態、不是在回填：交給 LoadError 說讀不到並給重試，不放進 error（error 是回填動作的說明）
    expect(result.current.statusLoad.failed).toBe(true);
    expect(result.current.error).toBeNull();
  });

  it.each([
    ["a server error", new apiClient.ApiError(500, "Internal server error")],
    ["a timeout", new apiClient.ApiError(0, "Request timed out")],
  ])("does not call %s being offline", async (_label, failure) => {
    vi.mocked(apiClient.getBackfillStatus).mockRejectedValue(failure);

    const { result } = renderHook(() => useBackfillStatus(1, false), {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    expect(result.current.isOffline).toBe(false);
    expect(result.current.statusLoad.failed).toBe(true);
  });

  it.each([
    ["a server error", new apiClient.ApiError(500, "Internal server error")],
    ["a timeout", new apiClient.ApiError(0, "Request timed out")],
  ])("leaves the offline state when a later reading gets %s", async (_label, failure) => {
    vi.mocked(apiClient.getBackfillStatus)
      .mockImplementationOnce(() =>
        later(() => {
          throw new apiClient.ApiError(0, "Network error: Load failed");
        })
      )
      .mockImplementationOnce(() =>
        later(() => {
          throw failure;
        })
      );
    const { result } = renderHook(() => useBackfillStatus(1, false), { wrapper: createWrapper() });
    await waitFor(() => expect(result.current.isOffline).toBe(true));

    await act(async () => {
      await result.current.loadStatus();
    });

    await waitFor(() => expect(result.current.isOffline).toBe(false));
    expect(result.current.error).toBeNull();
    expect(result.current.statusLoad.failed).toBe(true);
    // 讀不到不算更新過：「上次更新」不能變成剛剛
    expect(result.current.lastUpdated).toBeNull();
  });

  it("reads again when the data engine comes back, instead of staying offline", async () => {
    // 離線時回傳上次的資料當成讀到了：正式版 staleTime 5 分鐘內它算新鮮，重新連上時 React Query
    // 只重讀過期的查詢，回填區塊就一直停在「離線」、回填鈕停用
    const client = createTestQueryClient();
    client.setDefaultOptions({
      queries: { ...client.getDefaultOptions().queries, staleTime: 5 * 60 * 1000 },
    });
    vi.mocked(apiClient.getBackfillStatus)
      .mockImplementationOnce(() =>
        later(() => {
          throw new apiClient.ApiError(0, "Network error: Load failed");
        })
      )
      .mockImplementationOnce(() => later(() => mockStatus));
    const { result } = renderHook(() => useBackfillStatus(1, false), {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client }, children),
    });
    await waitFor(() => expect(result.current.isOffline).toBe(true));

    try {
      act(() => onlineManager.setOnline(false));
      act(() => onlineManager.setOnline(true));

      await waitFor(() => expect(result.current.isOffline).toBe(false));
      expect(result.current.status).toEqual(mockStatus);
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it("keeps checking while it shows offline, even when the connection never dropped", async () => {
    // 回填狀態的端點連不上、但健康檢查一直答得出來（onlineManager 沒離線過）：等不到「重新連上」，要自己再看
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const client = createTestQueryClient();
      client.setDefaultOptions({
        queries: { ...client.getDefaultOptions().queries, staleTime: 5 * 60 * 1000 },
      });
      vi.mocked(apiClient.getBackfillStatus)
        .mockImplementationOnce(
          () =>
            new Promise((_, reject) =>
              setTimeout(() => reject(new apiClient.ApiError(0, "Network error: Load failed")), 10)
            )
        )
        .mockImplementation(
          () => new Promise((resolve) => setTimeout(() => resolve(mockStatus), 10))
        );
      const { result } = renderHook(() => useBackfillStatus(1, false), {
        wrapper: ({ children }: { children: ReactNode }) =>
          createElement(QueryClientProvider, { client }, children),
      });
      await waitFor(() => expect(result.current.isOffline).toBe(true));

      await act(async () => {
        await vi.advanceTimersByTimeAsync(BACKFILL_OFFLINE_RECHECK_MS + 50);
      });

      await waitFor(() => expect(result.current.isOffline).toBe(false));
      expect(result.current.status).toEqual(mockStatus);

      // 恢復之後就不再輪詢：每張打開的圖都每 10 秒讀一次的話是白打
      const calls = vi.mocked(apiClient.getBackfillStatus).mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(BACKFILL_OFFLINE_RECHECK_MS * 3);
      });
      expect(apiClient.getBackfillStatus).toHaveBeenCalledTimes(calls);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads again when the chart is reopened after it showed offline", async () => {
    // 收起期間重新連上（沒有觀察者，重新連上不讀）、5 分鐘內再打開：還算新鮮的話不讀，離線那次留下的空狀態一直留著
    const client = createTestQueryClient();
    client.setDefaultOptions({
      queries: {
        ...client.getDefaultOptions().queries,
        staleTime: 5 * 60 * 1000,
        gcTime: Infinity,
      },
    });
    vi.mocked(apiClient.getBackfillStatus)
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) =>
            setTimeout(() => reject(new apiClient.ApiError(0, "Network error: Load failed")), 10)
          )
      )
      .mockImplementation(
        () => new Promise((resolve) => setTimeout(() => resolve(mockStatus), 10))
      );
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);
    const first = renderHook(() => useBackfillStatus(1, false), { wrapper });
    await waitFor(() => expect(first.result.current.isOffline).toBe(true));
    first.unmount();

    const again = renderHook(() => useBackfillStatus(1, false), { wrapper });

    await waitFor(() => expect(again.result.current.status).toEqual(mockStatus));
    expect(apiClient.getBackfillStatus).toHaveBeenCalledTimes(2);
  });

  it("loadStatus triggers a re-fetch", async () => {
    vi.mocked(apiClient.getBackfillStatus).mockResolvedValue(mockStatus);

    const { result } = renderHook(() => useBackfillStatus(1, false), {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    const callsBefore = vi.mocked(apiClient.getBackfillStatus).mock.calls.length;

    await act(async () => {
      await result.current.loadStatus();
    });

    await waitFor(() => {
      expect(vi.mocked(apiClient.getBackfillStatus).mock.calls.length).toBeGreaterThan(callsBefore);
    });
  });
});

describe("useBackfillStatus when a read settles right away", () => {
  // 回應在同一輪 microtask 就結算時，React Query 把 isFetching 的 true→false 合併成一次通知，畫面看不到讀取中：
  // 這次讀到什麼照樣要處理（離線、讀不到、讀到了）

  beforeEach(() => {
    vi.mocked(apiClient.getBackfillStatus).mockReset();
  });

  function renderWithClient() {
    const client = createTestQueryClient();
    const view = renderHook(() => useBackfillStatus(1, false), {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client }, children),
    });
    return { client, ...view };
  }

  it("leaves the offline state when the next read gets a server error", async () => {
    vi.mocked(apiClient.getBackfillStatus)
      .mockRejectedValueOnce(unreachable())
      .mockRejectedValueOnce(new apiClient.ApiError(500, "Internal server error"));
    const { result } = renderWithClient();
    await waitFor(() => expect(result.current.isOffline).toBe(true));

    await act(async () => {
      await result.current.loadStatus();
    });

    await waitFor(() => {
      expect(result.current.statusLoad.failed).toBe(true);
      expect(result.current.isOffline).toBe(false);
    });
    expect(result.current.error).toBeNull();
    expect(result.current.lastUpdated).toBeNull();
  });

  it("leaves the offline state and records the update when the next read succeeds", async () => {
    vi.mocked(apiClient.getBackfillStatus)
      .mockRejectedValueOnce(unreachable())
      .mockResolvedValueOnce(readyStatus);
    const { result } = renderWithClient();
    await waitFor(() => expect(result.current.isOffline).toBe(true));
    expect(result.current.lastUpdated).toBeNull();

    await act(async () => {
      await result.current.loadStatus();
    });

    await waitFor(() => {
      expect(result.current.status).toEqual(readyStatus);
      expect(result.current.isOffline).toBe(false);
    });
    expect(result.current.error).toBeNull();
    expect(result.current.lastUpdated).toBeInstanceOf(Date);
  });

  it("goes offline and marks the status stale, without reading again, when the next read can't reach the engine", async () => {
    vi.mocked(apiClient.getBackfillStatus)
      .mockResolvedValueOnce(readyStatus)
      .mockRejectedValueOnce(unreachable())
      .mockResolvedValue(readyStatus);
    const { client, result } = renderWithClient();
    await waitFor(() => expect(result.current.status).toEqual(readyStatus));

    await act(async () => {
      await result.current.loadStatus();
    });

    await waitFor(() => expect(result.current.isOffline).toBe(true));
    expect(result.current.status).toEqual(readyStatus);
    expect(result.current.error).toBe(t.starHistory.offline);
    // 回傳的是上次的資料：標成過期（重新連上時才會重讀），但不是現在就重讀（引擎正連不上）
    expect(client.getQueryState(queryKeys.backfill.status(1))?.isInvalidated).toBe(true);
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(apiClient.getBackfillStatus).toHaveBeenCalledTimes(2);
  });

  it("does not take another status's read as its own", async () => {
    // 兩張圖同時讀、另一張先送出也先結算：那一次結算時這一張的 queryFn 已經回來、還沒寫進快取，
    // 不能先拿去處理——那時先標成過期的話，這一張自己的結算會把標記蓋掉
    vi.mocked(apiClient.getBackfillStatus).mockImplementation((repoId) =>
      repoId === 1 ? Promise.reject(unreachable()) : Promise.resolve({ ...readyStatus, repo_id: 2 })
    );
    const client = createTestQueryClient();
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);
    client.setQueryData(queryKeys.backfill.status(1), readyStatus);
    const { result } = renderHook(
      () => [useBackfillStatus(2, false), useBackfillStatus(1, false)] as const,
      { wrapper }
    );

    await waitFor(() => expect(result.current[1].isOffline).toBe(true));
    expect(result.current[0].isOffline).toBe(false);
    expect(client.getQueryState(queryKeys.backfill.status(1))?.isInvalidated).toBe(true);
  });
});

describe("useBackfillStatus: which reads it takes as its own", () => {
  beforeEach(() => {
    vi.mocked(apiClient.getBackfillStatus).mockReset();
  });

  function wrapperWith(client: ReturnType<typeof createTestQueryClient>) {
    return ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);
  }

  it("does not take a replaced read's late answer as the next read's", async () => {
    // 抓取、全部重新整理寫了快照之後（invalidateTrackedRepos）中止還在路上的這次再重讀。被中止的那次 queryFn 照樣跑完、
    // 記下結果，但不會寫進快取；它比重讀晚回來時，不能在下一次讀取開始時就拿它的結果來處理
    let failReplaced!: () => void;
    let answerLast!: () => void;
    vi.mocked(apiClient.getBackfillStatus)
      .mockResolvedValueOnce(readyStatus)
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            failReplaced = () => reject(unreachable());
          })
      )
      .mockResolvedValueOnce(readyStatus)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            answerLast = () => resolve(readyStatus);
          })
      );
    const client = createTestQueryClient();
    const { result } = renderHook(() => useBackfillStatus(1, false), {
      wrapper: wrapperWith(client),
    });
    await waitFor(() => expect(result.current.lastUpdated).toBeInstanceOf(Date));

    act(() => {
      void result.current.loadStatus();
    });
    await waitFor(() => expect(apiClient.getBackfillStatus).toHaveBeenCalledTimes(2));
    const updatedBefore = result.current.lastUpdated;
    act(() => invalidateTrackedRepos(client));
    await waitFor(() => expect(result.current.lastUpdated).not.toBe(updatedBefore));
    expect(apiClient.getBackfillStatus).toHaveBeenCalledTimes(3);
    await act(async () => failReplaced());

    act(() => {
      void result.current.loadStatus();
    });
    await waitFor(() => expect(apiClient.getBackfillStatus).toHaveBeenCalledTimes(4));
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(result.current.isOffline).toBe(false);
    expect(result.current.error).toBeNull();

    await act(async () => answerLast());
    await waitFor(() => expect(result.current.statusLoad.inProgress).toBe(false));
    expect(result.current.isOffline).toBe(false);
  });

  it("does not say it was just updated when reopened while the read sent before closing can't reach the engine", async () => {
    // 收起再打開是新的一份 hook。收起前送出的讀取還在路上時，打開的這一份不會再讀一次，那次讀取的 queryFn 是收起前那一份的：
    // 它連不上引擎，打開的這一份不能當成自己讀到了、說剛更新過
    let failRead!: () => void;
    vi.mocked(apiClient.getBackfillStatus).mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          failRead = () => reject(unreachable());
        })
    );
    const wrapper = wrapperWith(createTestQueryClient());
    const beforeClosing = renderHook(() => useBackfillStatus(1, false), { wrapper });
    await waitFor(() => expect(apiClient.getBackfillStatus).toHaveBeenCalledTimes(1));
    beforeClosing.unmount();
    const { result } = renderHook(() => useBackfillStatus(1, false), { wrapper });

    await act(async () => failRead());
    await waitFor(() => expect(result.current.statusLoad.ready).toBe(true));
    expect(result.current.lastUpdated).toBeNull();
    expect(apiClient.getBackfillStatus).toHaveBeenCalledTimes(1);
  });

  it("follows the repository it is given", async () => {
    vi.mocked(apiClient.getBackfillStatus).mockImplementation((repoId) =>
      repoId === 2 ? Promise.reject(unreachable()) : Promise.resolve(readyStatus)
    );
    const { result, rerender } = renderHook(
      ({ repoId }: { repoId: number }) => useBackfillStatus(repoId, false),
      { wrapper: wrapperWith(createTestQueryClient()), initialProps: { repoId: 1 } }
    );
    await waitFor(() => expect(result.current.lastUpdated).toBeInstanceOf(Date));
    expect(result.current.isOffline).toBe(false);

    rerender({ repoId: 2 });
    await waitFor(() => expect(result.current.isOffline).toBe(true));
  });
});
