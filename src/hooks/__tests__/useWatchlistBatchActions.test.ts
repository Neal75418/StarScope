import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { useWatchlistBatchActions } from "../useWatchlistBatchActions";
import * as client from "../../api/client";
import type { WatchlistActions } from "../../contexts/watchlistReducer";
import { ApiError } from "../../api/types";

vi.mock("../../api/client", () => ({
  addRepoToCategory: vi.fn(),
  unstarRepo: vi.fn(),
  fetchRepo: vi.fn(),
}));

interface BatchResult {
  success: number;
  failed: number;
  total: number;
  failedIds?: number[];
  rateLimited?: boolean;
}

const githubRateLimit = () =>
  new ApiError(429, "GitHub API rate limit exceeded. Please try again later.", "GITHUB_RATE_LIMIT");

describe("useWatchlistBatchActions", () => {
  const mockInvalidateRepos = vi.fn();
  const mockActions = {
    invalidateRepos: mockInvalidateRepos,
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
    expect(batchResult?.failedIds).toEqual([]);
    expect(mockInvalidateRepos).toHaveBeenCalled();
  });

  it("batchAddToCategory counts failures and returns failedIds", async () => {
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
    expect(batchResult?.failedIds).toEqual([2]);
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

  it("returns zero result for empty selection", async () => {
    const selectedIds = new Set<number>();
    const { result } = renderHook(() => useWatchlistBatchActions(selectedIds, mockActions));

    let batchResult: BatchResult | undefined;
    await act(async () => {
      batchResult = await result.current.batchRemove();
    });

    expect(batchResult?.total).toBe(0);
    expect(client.unstarRepo).not.toHaveBeenCalled();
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
    expect(batchResult).toMatchObject({ success: 1, failed: 1, failedIds: [2] });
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
      failedIds: [2, 3],
      rateLimited: true,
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
    expect(batchResult).toEqual({ success: 0, failed: 3, total: 3, rateLimited: true });
  });

  it("keeps going after other failures, including the app's own throttle", async () => {
    // 本機節流（LOCAL_RATE_LIMIT）是點太快、跟 GitHub 無關；其他失敗也只算那一筆
    vi.mocked(client.unstarRepo)
      .mockRejectedValueOnce(new ApiError(429, "Too many requests", "LOCAL_RATE_LIMIT"))
      .mockRejectedValueOnce(new ApiError(502, "GitHub API error: HTTP 500"))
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
      failedIds: [1, 2],
      rateLimited: false,
    });
  });
});
