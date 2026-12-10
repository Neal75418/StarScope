import { describe, it, expect, vi, beforeEach } from "vitest";
import { createElement } from "react";
import type { ReactNode } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createTestQueryClient } from "../../lib/react-query";
import { useTrendEarlySignals } from "../useTrendEarlySignals";

const mockSignalsResponse: Record<
  string,
  {
    signals: Array<{
      id: number;
      repo_id: number;
      repo_name: string;
      signal_type: string;
      severity: string;
      description: string;
      velocity_value: number | null;
      star_count: number | null;
      percentile_rank: number | null;
      detected_at: string;
      expires_at: string | null;
      acknowledged: boolean;
      acknowledged_at: string | null;
    }>;
    total: number;
  }
> = {
  "1": {
    signals: [
      {
        id: 100,
        repo_id: 1,
        repo_name: "foo/bar",
        signal_type: "breakout",
        severity: "high",
        description: "Breakout detected",
        velocity_value: 50,
        star_count: 1000,
        percentile_rank: 99,
        detected_at: "2024-01-01T00:00:00Z",
        expires_at: null,
        acknowledged: false,
        acknowledged_at: null,
      },
    ],
    total: 1,
  },
  "2": {
    signals: [
      {
        id: 101,
        repo_id: 2,
        repo_name: "baz/qux",
        signal_type: "rising_star",
        severity: "medium",
        description: "Rising star",
        velocity_value: 30,
        star_count: 500,
        percentile_rank: 95,
        detected_at: "2024-01-01T00:00:00Z",
        expires_at: null,
        acknowledged: true,
        acknowledged_at: "2024-01-02T00:00:00Z",
      },
    ],
    total: 1,
  },
  "3": { signals: [], total: 0 },
};

vi.mock("../../api/client", () => ({
  getRepoSignalsBatch: vi.fn(() => Promise.resolve(mockSignalsResponse)),
}));

function createWrapper() {
  const client = createTestQueryClient();
  return ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children);
}

describe("useTrendEarlySignals", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns empty data for empty repo IDs", () => {
    const { result } = renderHook(() => useTrendEarlySignals([]), {
      wrapper: createWrapper(),
    });
    expect(result.current.signalsByRepoId).toEqual({});
    expect(result.current.reposWithBreakouts.size).toBe(0);
    expect(result.current.load).toMatchObject({ ready: false, failed: false });
  });

  it("reports that the signals could not be read instead of returning no breakouts", async () => {
    // 讀不到時 reposWithBreakouts 是空的，跟「沒有突破」一樣：呼叫端要靠 load 分得出來
    const { getRepoSignalsBatch } = await import("../../api/client");
    vi.mocked(getRepoSignalsBatch).mockRejectedValueOnce(new Error("boom"));
    const { result } = renderHook(() => useTrendEarlySignals([1, 2, 3]), {
      wrapper: createWrapper(),
    });

    await waitFor(() => expect(result.current.load.failed).toBe(true));
    expect(result.current.load.ready).toBe(false);
    expect(result.current.reposWithBreakouts.size).toBe(0);
  });

  it("keeps reporting the failure while a retry of that first read is under way", async () => {
    // 還沒有資料時一重試，React Query 就把 isError 清掉：failed 要照樣是 true、inProgress 是 true
    const { getRepoSignalsBatch } = await import("../../api/client");
    vi.mocked(getRepoSignalsBatch)
      .mockRejectedValueOnce(new Error("boom"))
      .mockReturnValueOnce(new Promise(() => {}));
    const { result } = renderHook(() => useTrendEarlySignals([1, 2, 3]), {
      wrapper: createWrapper(),
    });
    await waitFor(() => expect(result.current.load.failed).toBe(true));
    expect(result.current.load.inProgress).toBe(false);

    act(() => result.current.load.retry());

    await waitFor(() => expect(result.current.load.inProgress).toBe(true));
    expect(result.current.load.failed).toBe(true);
    expect(getRepoSignalsBatch).toHaveBeenCalledTimes(2);
  });

  it("fetches signals and groups by repo ID", async () => {
    const { result } = renderHook(() => useTrendEarlySignals([1, 2, 3]), {
      wrapper: createWrapper(),
    });

    await waitFor(() => expect(result.current.load.ready).toBe(true));

    // repo 1、2 有訊號，repo 3 沒有
    expect(Object.keys(result.current.signalsByRepoId)).toHaveLength(2);
    expect(result.current.signalsByRepoId[1]).toHaveLength(1);
    expect(result.current.signalsByRepoId[2]).toHaveLength(1);
    expect(result.current.signalsByRepoId[3]).toBeUndefined();
  });

  it("identifies repos with unacknowledged signals as breakouts", async () => {
    const { result } = renderHook(() => useTrendEarlySignals([1, 2, 3]), {
      wrapper: createWrapper(),
    });

    await waitFor(() => expect(result.current.load.ready).toBe(true));

    // repo 1 有未 acknowledged 的訊號 → 算突破
    expect(result.current.reposWithBreakouts.has(1)).toBe(true);
    // repo 2 只有 acknowledged 過的訊號 → 不算突破
    expect(result.current.reposWithBreakouts.has(2)).toBe(false);
    // repo 3 沒有訊號
    expect(result.current.reposWithBreakouts.has(3)).toBe(false);
  });

  it("stabilizes query key with sorted repo IDs", async () => {
    const { getRepoSignalsBatch } = await import("../../api/client");
    const wrapper = createWrapper();

    const { rerender } = renderHook(({ ids }) => useTrendEarlySignals(ids), {
      initialProps: { ids: [3, 1, 2] },
      wrapper,
    });

    await waitFor(() => expect(getRepoSignalsBatch).toHaveBeenCalledWith([1, 2, 3]));

    // 同一組 ID 換個順序 rerender，不會重新讀取
    vi.mocked(getRepoSignalsBatch).mockClear();
    rerender({ ids: [2, 3, 1] });

    // query key 排序過所以相同，不會多呼叫
    expect(getRepoSignalsBatch).not.toHaveBeenCalled();
  });

  it("does not fetch when repo IDs array is empty", async () => {
    const { getRepoSignalsBatch } = await import("../../api/client");

    renderHook(() => useTrendEarlySignals([]), {
      wrapper: createWrapper(),
    });

    expect(getRepoSignalsBatch).not.toHaveBeenCalled();
  });
});
