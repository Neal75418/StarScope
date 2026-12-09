import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { useWatchlistBatchActions } from "../useWatchlistBatchActions";
import * as client from "../../api/client";
import type { WatchlistActions } from "../../contexts/watchlistReducer";
import { ApiError } from "../../api/types";
import { API_ERROR_MESSAGES, BATCH_ADD_FOLLOWUP_INTERVAL_MS } from "../../constants/api";

vi.mock("../../api/client", () => ({
  addRepoToCategory: vi.fn(),
  unstarRepo: vi.fn(),
  fetchRepo: vi.fn(),
}));

interface BatchResult {
  success: number;
  failed: number;
  total: number;
  doneIds?: number[];
  rateLimited?: boolean;
  failures?: { timedOut: number; goneFromGitHub: number; quota: number; other: number };
  otherErrors?: unknown[];
}

const NO_FAILURES = { timedOut: 0, goneFromGitHub: 0, quota: 0, other: 0 };
const timedOut = () => new ApiError(0, API_ERROR_MESSAGES.TIMED_OUT);
const goneFromGitHub = () => new ApiError(404, "Resource not found: a/gone", "GITHUB_NOT_FOUND");

const githubRateLimit = () =>
  new ApiError(429, "GitHub API rate limit exceeded. Please try again later.", "GITHUB_RATE_LIMIT");

/** 有逾時的會定期重讀一陣子（keepRefetchingAfterTimeout 的 30 秒 setInterval）：假的計時器底下跑、結束時清掉 */
async function withFakeTimers(run: () => Promise<void>) {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    await run();
  } finally {
    vi.clearAllTimers();
    vi.useRealTimers();
  }
}

describe("useWatchlistBatchActions", () => {
  const mockInvalidateRepos = vi.fn();
  const mockClearError = vi.fn();
  const mockActions = {
    invalidateRepos: mockInvalidateRepos,
    clearError: mockClearError,
  } as unknown as WatchlistActions;

  beforeEach(() => {
    vi.clearAllMocks();
    // clearAllMocks 不清 mock*Once 的佇列：上一條沒用完的會流到下一條
    vi.mocked(client.unstarRepo).mockReset();
    vi.mocked(client.fetchRepo).mockReset();
  });

  it("batchAddToCategory adds each repo to category", async () => {
    vi.mocked(client.addRepoToCategory).mockResolvedValue({ status: "ok", message: "" });
    const selectedIds = new Set([1, 2, 3]);

    const { result } = renderHook(() => useWatchlistBatchActions(selectedIds, mockActions));

    let batchResult: BatchResult | undefined;
    await act(async () => {
      batchResult = await result.current.batchAddToCategory(5);
    });

    expect(client.addRepoToCategory).toHaveBeenCalledTimes(3);
    expect(client.addRepoToCategory).toHaveBeenCalledWith(5, 1);
    expect(client.addRepoToCategory).toHaveBeenCalledWith(5, 2);
    expect(client.addRepoToCategory).toHaveBeenCalledWith(5, 3);
    expect(batchResult).toBeDefined();
    expect(batchResult?.success).toBe(3);
    expect(batchResult?.failed).toBe(0);
    expect(batchResult?.doneIds).toEqual([1, 2, 3]);
    expect(mockInvalidateRepos).toHaveBeenCalled();
  });

  it("batchAddToCategory counts failures and returns the ones it added", async () => {
    vi.mocked(client.addRepoToCategory)
      .mockResolvedValueOnce({ status: "ok", message: "" })
      .mockRejectedValueOnce(new Error("fail"))
      .mockResolvedValueOnce({ status: "ok", message: "" });

    const selectedIds = new Set([1, 2, 3]);
    const { result } = renderHook(() => useWatchlistBatchActions(selectedIds, mockActions));

    let batchResult: BatchResult | undefined;
    await act(async () => {
      batchResult = await result.current.batchAddToCategory(5);
    });

    expect(batchResult?.success).toBe(2);
    expect(batchResult?.failed).toBe(1);
    // 做完的從選取拿掉，沒加入的留著
    expect(batchResult?.doneIds).toEqual([1, 3]);
  });

  it("batchRefresh fetches each repo", async () => {
    vi.mocked(client.fetchRepo).mockResolvedValue({} as client.RepoWithSignals);
    const selectedIds = new Set([10, 20]);

    const { result } = renderHook(() => useWatchlistBatchActions(selectedIds, mockActions));

    let batchResult: BatchResult | undefined;
    await act(async () => {
      batchResult = await result.current.batchRefresh();
    });

    expect(client.fetchRepo).toHaveBeenCalledTimes(2);
    expect(batchResult?.success).toBe(2);
    expect(mockInvalidateRepos).toHaveBeenCalled();
  });

  it("batchRemove removes each repo", async () => {
    vi.mocked(client.unstarRepo).mockResolvedValue(undefined);
    const selectedIds = new Set([1, 2]);

    const { result } = renderHook(() => useWatchlistBatchActions(selectedIds, mockActions));

    let batchResult: BatchResult | undefined;
    await act(async () => {
      batchResult = await result.current.batchRemove();
    });

    expect(client.unstarRepo).toHaveBeenCalledTimes(2);
    expect(batchResult?.success).toBe(2);
    expect(mockInvalidateRepos).toHaveBeenCalled();
  });

  it.each([
    ["batchRefresh", () => client.fetchRepo],
    ["batchRemove", () => client.unstarRepo],
  ] as const)("%s does nothing when nothing is selected", async (action, sent) => {
    // 沒有要做的：不清掉上一次的說明、不重讀
    const selectedIds = new Set<number>();
    const { result } = renderHook(() => useWatchlistBatchActions(selectedIds, mockActions));

    let batchResult: BatchResult | undefined;
    await act(async () => {
      batchResult = await result.current[action]();
    });

    expect(batchResult?.total).toBe(0);
    expect(sent()).not.toHaveBeenCalled();
    expect(mockClearError).not.toHaveBeenCalled();
    expect(mockInvalidateRepos).not.toHaveBeenCalled();
  });

  it("batchRemove counts a repo that is already off the watchlist as removed", async () => {
    // 不帶 GITHUB_NOT_FOUND 的 404＝本機已經沒有這一列（同確認對話框的取消追蹤）：結果就是使用者要的
    vi.mocked(client.unstarRepo)
      .mockRejectedValueOnce(new ApiError(404, "Repository not found"))
      .mockRejectedValueOnce(new ApiError(404, "Resource not found: a/gone", "GITHUB_NOT_FOUND"));
    const { result } = renderHook(() => useWatchlistBatchActions(new Set([1, 2]), mockActions));

    let batchResult: BatchResult | undefined;
    await act(async () => {
      batchResult = await result.current.batchRemove();
    });

    // GitHub 那端找不到＝本機那一列還在，照樣算沒有做成
    expect(batchResult).toMatchObject({ success: 1, failed: 1, doneIds: [1] });
  });

  // GitHub 文件：限流時繼續送可能讓整合被封鎖。後面的不送出，算沒有做成、留在選取裡
  it("batchRemove stops sending once GitHub says it is rate limited", async () => {
    vi.mocked(client.unstarRepo)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(githubRateLimit())
      .mockResolvedValue(undefined);
    const selectedIds = new Set([1, 2, 3]);

    const { result } = renderHook(() => useWatchlistBatchActions(selectedIds, mockActions));

    let batchResult: BatchResult | undefined;
    await act(async () => {
      batchResult = await result.current.batchRemove();
    });

    expect(client.unstarRepo).toHaveBeenCalledTimes(2);
    expect(batchResult).toEqual({
      success: 1,
      failed: 2,
      total: 3,
      doneIds: [1],
      rateLimited: true,
      failures: { ...NO_FAILURES, quota: 2 },
      otherErrors: [],
    });
    expect(mockInvalidateRepos).toHaveBeenCalled();
  });

  it("batchRefresh stops sending once GitHub says it is rate limited", async () => {
    vi.mocked(client.fetchRepo)
      .mockRejectedValueOnce(githubRateLimit())
      .mockResolvedValue(undefined as never);
    const selectedIds = new Set([1, 2, 3]);

    const { result } = renderHook(() => useWatchlistBatchActions(selectedIds, mockActions));

    let batchResult: BatchResult | undefined;
    await act(async () => {
      batchResult = await result.current.batchRefresh();
    });

    expect(client.fetchRepo).toHaveBeenCalledTimes(1);
    expect(batchResult).toEqual({
      success: 0,
      failed: 3,
      total: 3,
      // 沒送出的也算沒做成：留在選取裡
      doneIds: [],
      rateLimited: true,
      failures: { ...NO_FAILURES, quota: 3 },
      otherErrors: [],
    });
  });

  // 讀不到的期間每送一個伺服器就再讀一次 Keyring（可能各跳一次授權視窗），結果也一樣：後面的不送出，算同一個原因
  it("batchRemove stops sending once the keyring can't be read", async () => {
    const unreadable = new ApiError(
      503,
      "GitHub token could not be read from the keyring",
      "TOKEN_UNREADABLE"
    );
    vi.mocked(client.unstarRepo)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(unreadable)
      .mockResolvedValue(undefined);
    const selectedIds = new Set([1, 2, 3]);

    const { result } = renderHook(() => useWatchlistBatchActions(selectedIds, mockActions));

    let batchResult: BatchResult | undefined;
    await act(async () => {
      batchResult = await result.current.batchRemove();
    });

    expect(client.unstarRepo).toHaveBeenCalledTimes(2);
    expect(batchResult).toEqual({
      success: 1,
      failed: 2,
      total: 3,
      doneIds: [1],
      rateLimited: false,
      failures: { ...NO_FAILURES, other: 2 },
      otherErrors: [unreadable, unreadable],
    });
  });

  // 後面的帶的是同一個 token，一樣被拒；無效的驗證送多了，GitHub 會暫時連正確的 token 也拒絕：後面的不送出，算同一個原因
  it.each([
    ["batchRemove", "unstarRepo"],
    ["batchRefresh", "fetchRepo"],
  ] as const)("%s stops sending once GitHub rejects the saved sign-in", async (action, call) => {
    const rejected = new ApiError(
      502,
      "GitHub API error: GitHub API authentication failed - check token",
      "GITHUB_AUTH_FAILED"
    );
    vi.mocked(client[call])
      .mockResolvedValueOnce(undefined as never)
      .mockRejectedValueOnce(rejected)
      .mockResolvedValue(undefined as never);
    const selectedIds = new Set([1, 2, 3]);

    const { result } = renderHook(() => useWatchlistBatchActions(selectedIds, mockActions));

    let batchResult: BatchResult | undefined;
    await act(async () => {
      batchResult = await result.current[action]();
    });

    expect(client[call]).toHaveBeenCalledTimes(2);
    expect(batchResult).toEqual({
      success: 1,
      failed: 2,
      total: 3,
      doneIds: [1],
      rateLimited: false,
      failures: { ...NO_FAILURES, other: 2 },
      otherErrors: [rejected, rejected],
    });
  });

  it("keeps going after other failures, including the app's own throttle", async () => {
    // 本機節流（LOCAL_RATE_LIMIT）是點太快、跟 GitHub 無關；其他失敗也只算那一筆
    const throttled = new ApiError(429, "Too many requests", "LOCAL_RATE_LIMIT");
    const githubError = new ApiError(502, "GitHub API error: HTTP 500");
    vi.mocked(client.unstarRepo)
      .mockRejectedValueOnce(throttled)
      .mockRejectedValueOnce(githubError)
      .mockResolvedValue(undefined);
    const selectedIds = new Set([1, 2, 3]);

    const { result } = renderHook(() => useWatchlistBatchActions(selectedIds, mockActions));

    let batchResult: BatchResult | undefined;
    await act(async () => {
      batchResult = await result.current.batchRemove();
    });

    expect(client.unstarRepo).toHaveBeenCalledTimes(3);
    expect(batchResult).toEqual({
      success: 1,
      failed: 2,
      total: 3,
      doneIds: [3],
      rateLimited: false,
      failures: { ...NO_FAILURES, other: 2 },
      otherErrors: [throttled, githubError],
    });
    // 原封不動交回去（說明要照各自的原因講）
    expect(batchResult?.otherErrors?.[0]).toBe(throttled);
    expect(batchResult?.otherErrors?.[1]).toBe(githubError);
  });

  it("batchRemove counts each reason a repo was not removed separately", async () => {
    await withFakeTimers(async () => {
      const githubError = new ApiError(502, "GitHub API error: HTTP 500");
      vi.mocked(client.unstarRepo)
        .mockRejectedValueOnce(timedOut())
        .mockRejectedValueOnce(goneFromGitHub())
        .mockRejectedValueOnce(githubError)
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(githubRateLimit());
      const { result } = renderHook(() =>
        useWatchlistBatchActions(new Set([1, 2, 3, 4, 5, 6]), mockActions)
      );

      let batchResult: BatchResult | undefined;
      await act(async () => {
        batchResult = await result.current.batchRemove();
      });

      expect(client.unstarRepo).toHaveBeenCalledTimes(5);
      expect(batchResult).toEqual({
        success: 1,
        failed: 5,
        total: 6,
        doneIds: [4],
        rateLimited: true,
        // 限流的那一個與之後沒送出的才算配額
        failures: { timedOut: 1, goneFromGitHub: 1, quota: 2, other: 1 },
        // 只交回歸到「其他」的那一個：逾時、找不到、限流各有自己的說法
        otherErrors: [githubError],
      });
      expect(batchResult?.otherErrors?.[0]).toBe(githubError);
    });
  });

  it("batchRefresh counts each reason separately, and one already off the watchlist as done", async () => {
    await withFakeTimers(async () => {
      // 本機已經沒有這一列（不帶 GITHUB_NOT_FOUND 的 404）：不在追蹤清單上了，沒有要更新的（同單一重新整理的「已經不在」）
      vi.mocked(client.fetchRepo)
        .mockRejectedValueOnce(new ApiError(404, "Repository not found"))
        .mockRejectedValueOnce(timedOut())
        .mockRejectedValueOnce(goneFromGitHub());
      const { result } = renderHook(() =>
        useWatchlistBatchActions(new Set([1, 2, 3]), mockActions)
      );

      let batchResult: BatchResult | undefined;
      await act(async () => {
        batchResult = await result.current.batchRefresh();
      });

      expect(batchResult).toEqual({
        success: 1,
        failed: 2,
        total: 3,
        // 本機已經不在的算完成，從選取拿掉
        doneIds: [1],
        rateLimited: false,
        failures: { ...NO_FAILURES, timedOut: 1, goneFromGitHub: 1 },
        otherErrors: [],
      });
    });
  });

  it("batchRefresh hands back the failures it has no count of its own for", async () => {
    // GitHub 拒絕（403）不停：下一個照送。不接受 token（401）的會停，見上面
    const forbidden = new ApiError(502, "GitHub API error: forbidden", "GITHUB_FORBIDDEN");
    vi.mocked(client.fetchRepo)
      .mockRejectedValueOnce(forbidden)
      .mockResolvedValue(undefined as never);
    const { result } = renderHook(() => useWatchlistBatchActions(new Set([1, 2]), mockActions));

    let batchResult: BatchResult | undefined;
    await act(async () => {
      batchResult = await result.current.batchRefresh();
    });

    expect(batchResult).toEqual({
      success: 1,
      failed: 1,
      total: 2,
      doneIds: [2],
      rateLimited: false,
      failures: { ...NO_FAILURES, other: 1 },
      otherErrors: [forbidden],
    });
    expect(batchResult?.otherErrors?.[0]).toBe(forbidden);
  });

  it.each(["batchRefresh", "batchRemove"] as const)(
    "%s keeps rereading the watchlist for a while when one got no response",
    async (action) => {
      // 伺服器可能還在做：只讀一次會停在做完之前的樣子（同單一動作）
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        vi.mocked(client.fetchRepo).mockRejectedValue(timedOut());
        vi.mocked(client.unstarRepo).mockRejectedValue(timedOut());
        const { result } = renderHook(() => useWatchlistBatchActions(new Set([1]), mockActions));

        await act(async () => {
          await result.current[action]();
        });
        expect(mockInvalidateRepos).toHaveBeenCalledTimes(1);

        await act(async () => {
          await vi.advanceTimersByTimeAsync(BATCH_ADD_FOLLOWUP_INTERVAL_MS);
        });
        expect(mockInvalidateRepos).toHaveBeenCalledTimes(2);
        await act(async () => {
          await vi.runOnlyPendingTimersAsync();
          vi.clearAllTimers();
        });
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it.each(["batchRefresh", "batchRemove"] as const)(
    "%s rereads the watchlist only once when every failure was a clear one",
    async (action) => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        vi.mocked(client.fetchRepo).mockRejectedValue(new ApiError(500, "boom"));
        vi.mocked(client.unstarRepo).mockRejectedValue(new ApiError(500, "boom"));
        const { result } = renderHook(() => useWatchlistBatchActions(new Set([1]), mockActions));

        await act(async () => {
          await result.current[action]();
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(BATCH_ADD_FOLLOWUP_INTERVAL_MS * 2);
        });
        expect(mockInvalidateRepos).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it.each(["batchAddToCategory", "batchRefresh", "batchRemove"] as const)(
    "%s clears the earlier notice on the watchlist before it starts",
    async (action) => {
      // 先前失敗留下的紅色橫幅講的是那一次：做了別的動作還掛著，看起來像這一次的結果
      vi.mocked(client.addRepoToCategory).mockResolvedValue({ status: "ok", message: "" });
      vi.mocked(client.fetchRepo).mockResolvedValue(undefined as never);
      vi.mocked(client.unstarRepo).mockResolvedValue(undefined);
      const { result } = renderHook(() => useWatchlistBatchActions(new Set([1]), mockActions));

      await act(async () => {
        await (action === "batchAddToCategory"
          ? result.current.batchAddToCategory(9)
          : result.current[action]());
      });

      expect(mockClearError).toHaveBeenCalledTimes(1);
      const sent = [client.addRepoToCategory, client.fetchRepo, client.unstarRepo].map(
        (fn) => vi.mocked(fn).mock.invocationCallOrder[0] ?? Infinity
      );
      expect(mockClearError.mock.invocationCallOrder[0]).toBeLessThan(Math.min(...sent));
    }
  );
});
