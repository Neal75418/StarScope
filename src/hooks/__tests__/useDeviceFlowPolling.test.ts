import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";

vi.mock("../../api/client", () => ({
  pollAuthorization: vi.fn(),
}));

vi.mock("../../utils/logger", () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

let mockOnline = true;
vi.mock("../useOnlineStatus", () => ({
  useOnlineStatus: () => mockOnline,
}));

import { pollAuthorization } from "../../api/client";
import { useDeviceFlowPolling } from "../useDeviceFlowPolling";
import { interpolate } from "../../i18n";
import { translations } from "../../i18n/translations";

const mockPollAuth = vi.mocked(pollAuthorization);
const status = translations.en.githubConnection.status;

describe("useDeviceFlowPolling", () => {
  const onSuccess = vi.fn<(status: { connected: boolean; username?: string }) => void>();
  const onError = vi.fn<() => void>();
  const onExpired = vi.fn<() => void>();
  const setPollStatus = vi.fn<(status: string) => void>();

  const originalHidden = document.hidden;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    mockOnline = true;
    Object.defineProperty(document, "hidden", { value: false, writable: true, configurable: true });
  });

  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(document, "hidden", {
      value: originalHidden,
      writable: true,
      configurable: true,
    });
  });

  function renderPolling() {
    // 跟 app 一樣在 StrictMode 下跑（main.tsx）：掛載時的模擬卸載也會跑一次卸載的清理
    return renderHook(
      () => useDeviceFlowPolling({ onSuccess, onError, onExpired, setPollStatus }),
      { reactStrictMode: true }
    );
  }

  it("returns startPolling, stopPolling, resetInterval", () => {
    const { result } = renderPolling();

    expect(typeof result.current.startPolling).toBe("function");
    expect(typeof result.current.stopPolling).toBe("function");
    expect(typeof result.current.resetInterval).toBe("function");
  });

  it("calls onSuccess when poll returns success", async () => {
    mockPollAuth.mockResolvedValue({ status: "success", username: "testuser" } as never);

    const { result } = renderPolling();

    act(() => {
      result.current.startPolling("test-code", 10, 300);
    });

    // 推進過初始延遲（3000ms）
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });

    expect(onSuccess).toHaveBeenCalledWith({ connected: true, username: "testuser" });
  });

  it("calls onError without the server's words when poll returns error status", async () => {
    mockPollAuth.mockResolvedValue({ status: "error", error: "Access denied" } as never);

    const { result } = renderPolling();

    act(() => {
      result.current.startPolling("test-code", 10, 300);
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });

    // 後端的原字（GitHub 的錯誤代碼、HTTP 狀態）只寫 log，不往畫面送
    expect(onError).toHaveBeenCalledWith();
    expect(onExpired).not.toHaveBeenCalled();
  });

  it("calls onExpired, not onError, when poll says the code expired", async () => {
    mockPollAuth.mockResolvedValue({ status: "expired", error: "Device code expired" } as never);

    const { result } = renderPolling();

    act(() => {
      result.current.startPolling("test-code", 10, 300);
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });

    expect(onExpired).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();

    // 輪詢已經停了：期限的計時器也要清掉，不能再說一次過期
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300_000);
    });
    expect(onExpired).toHaveBeenCalledTimes(1);
    expect(mockPollAuth).toHaveBeenCalledTimes(1);
  });

  it("stops polling once authorization failed, also the expiry timer", async () => {
    mockPollAuth.mockResolvedValue({ status: "error", error: "Access denied" } as never);

    const { result } = renderPolling();

    act(() => {
      result.current.startPolling("test-code", 10, 300);
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(onError).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(300_000);
    });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onExpired).not.toHaveBeenCalled();
    expect(mockPollAuth).toHaveBeenCalledTimes(1);
  });

  it("calls onExpired when timeout elapses", async () => {
    mockPollAuth.mockResolvedValue({ status: "pending" } as never);

    const { result } = renderPolling();

    act(() => {
      result.current.startPolling("test-code", 10, 5); // 5 秒後過期
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });

    expect(onExpired).toHaveBeenCalled();
  });

  it("stopPolling clears interval and expiry timers", async () => {
    mockPollAuth.mockResolvedValue({ status: "pending" } as never);

    const { result } = renderPolling();

    act(() => {
      result.current.startPolling("test-code", 10, 300);
    });

    // 推進過初始延遲，讓第一次輪詢送出
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });

    act(() => {
      result.current.stopPolling();
    });

    const callsAfterStop = mockPollAuth.mock.calls.length;

    // 再推進也不會多輪詢（輪詢的計時器已清掉）
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30000);
    });

    expect(mockPollAuth.mock.calls.length).toBe(callsAfterStop);
    // onExpired 不觸發；過期在 300 秒後，這裡推進不到，過期計時器有沒有清掉由同檔其他測試守
    expect(onExpired).not.toHaveBeenCalled();
  });

  it("cleans up timers on unmount", () => {
    const { result, unmount } = renderPolling();

    act(() => {
      result.current.startPolling("test-code", 10, 300);
    });

    unmount();

    // 不丟錯；卸載後不再輪詢
    mockPollAuth.mockClear();
    act(() => {
      vi.advanceTimersByTime(30000);
    });
    expect(mockPollAuth).not.toHaveBeenCalled();
  });

  it("enforces minimum poll interval", async () => {
    mockPollAuth.mockResolvedValue({ status: "pending" } as never);

    const { result } = renderPolling();

    // 傳入比下限（10 秒）小的間隔
    act(() => {
      result.current.startPolling("test-code", 3, 300);
    });

    // 推進初始延遲（3000ms），送出第一次輪詢
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    const callsAfterFirst = mockPollAuth.mock.calls.length;
    expect(callsAfterFirst).toBeGreaterThan(0);

    // 再推進 3 秒：不會送出（間隔被拉到 10 秒，不是 3 秒）
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(mockPollAuth.mock.calls.length).toBe(callsAfterFirst);

    // 再推進 7 秒（距第一次共 10 秒）：要送出
    await act(async () => {
      await vi.advanceTimersByTimeAsync(7000);
    });
    expect(mockPollAuth.mock.calls.length).toBe(callsAfterFirst + 1);

    result.current.stopPolling();
  });

  it("does not overlap polls when pollAuthorization is slow", async () => {
    // 第一次 pollAuthorization 要等手動 resolve 才回來：過了一個 10 秒的間隔還沒回來
    let resolveFirst: (value: { status: "pending" }) => void = () => undefined;
    mockPollAuth.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve;
        })
    );

    const { result } = renderPolling();

    act(() => {
      result.current.startPolling("test-code", 10, 300);
    });

    // 推進初始延遲（3 秒），送出第一次輪詢
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(mockPollAuth).toHaveBeenCalledTimes(1);

    // 推進超過一個間隔（10 秒）：用 setInterval 的話這裡會送出第二次輪詢
    // recursive setTimeout 要等第一次回來才會開始下一次
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10000);
    });
    expect(mockPollAuth).toHaveBeenCalledTimes(1); // 仍是 1：沒有重疊

    // 第一次回來後，過一個間隔才排下一次
    mockPollAuth.mockResolvedValue({ status: "pending" } as never);
    await act(async () => {
      resolveFirst({ status: "pending" });
    });

    // 再推進一個間隔，第二次輪詢這時才送出
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10000);
    });
    expect(mockPollAuth).toHaveBeenCalledTimes(2);

    result.current.stopPolling();
  });

  it("stops polling when unmounted while a poll is in flight", async () => {
    // 連結中離開設定頁、剛好有一次輪詢在路上：只清計時器的話，它回來之後照樣排下一次，一直輪詢到代碼過期
    let resolvePoll: (value: { status: "pending" }) => void = () => undefined;
    mockPollAuth.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePoll = resolve;
        })
    );
    mockPollAuth.mockResolvedValue({ status: "pending" });
    const { result, unmount } = renderPolling();
    act(() => {
      result.current.startPolling("test-code", 10, 300);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(mockPollAuth).toHaveBeenCalledTimes(1);

    unmount();
    await act(async () => {
      resolvePoll({ status: "pending" });
      await vi.advanceTimersByTimeAsync(400_000);
    });

    expect(mockPollAuth).toHaveBeenCalledTimes(1);
    expect(onExpired).not.toHaveBeenCalled();
  });

  it("discards in-flight poll result after stopPolling (cancel)", async () => {
    let resolvePoll: (value: { status: "success"; username: string }) => void = () => undefined;
    mockPollAuth.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePoll = resolve;
        })
    );

    const { result } = renderPolling();

    act(() => {
      result.current.startPolling("test-code", 10, 300);
    });

    // 推進初始延遲，送出輪詢請求
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(mockPollAuth).toHaveBeenCalledTimes(1);

    // 輪詢還在途中時取消（stopPolling）
    act(() => {
      result.current.stopPolling();
    });

    // 在途的請求這時才回來，結果要丟掉
    await act(async () => {
      resolvePoll({ status: "success", username: "stale-user" });
    });

    // 結果已經過時，不呼叫 onSuccess
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it("skips poll when document is hidden, and polls again once it is visible", async () => {
    mockPollAuth.mockResolvedValue({ status: "pending" });
    const { result } = renderPolling();

    await act(async () => {
      result.current.startPolling("code", 5, 60);
    });

    // 讓 initial delay (3000ms) 觸發一次正常 poll（使用 async 版本以 flush promise chain）
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(mockPollAuth).toHaveBeenCalledTimes(1);

    // 間隔最少 10 秒（傳入的 5 會被拉到 10）：推進三個間隔，隱藏期間每一次輪詢時間點都要跳過
    Object.defineProperty(document, "hidden", { value: true, writable: true, configurable: true });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(mockPollAuth).toHaveBeenCalledTimes(1);

    // 跳過時照樣排了下一次：回到前景後下一個間隔就問
    Object.defineProperty(document, "hidden", { value: false, writable: true, configurable: true });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(mockPollAuth).toHaveBeenCalledTimes(2);

    result.current.stopPolling();
  });

  it("skips poll and sets networkError when offline, and polls again once back online", async () => {
    mockPollAuth.mockResolvedValue({ status: "pending" });
    const { result, rerender } = renderPolling();

    await act(async () => {
      result.current.startPolling("code", 5, 60);
    });

    // 讓 initial delay (3000ms) 觸發一次正常 poll（使用 async 版本以 flush promise chain）
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(mockPollAuth).toHaveBeenCalledTimes(1);

    // 切換為離線並 rerender 讓 ref 更新；推進一個完整間隔（10 秒），到了下一次輪詢的時間點
    mockOnline = false;
    rerender();
    setPollStatus.mockClear();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(mockPollAuth).toHaveBeenCalledTimes(1);
    expect(setPollStatus).toHaveBeenCalledWith(status.networkError);

    // 跳過時照樣排了下一次：連線恢復後下一個間隔就問
    mockOnline = true;
    rerender();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(mockPollAuth).toHaveBeenCalledTimes(2);

    result.current.stopPolling();
  });

  it("starting again replaces the polling that was already running", async () => {
    // 拿到新代碼重新開始時，前一輪的計時器要清掉：不清的話舊的那輪也照樣輪詢，它的期限一到還會說過期
    mockPollAuth.mockResolvedValue({ status: "pending" });
    const { result } = renderPolling();

    act(() => {
      result.current.startPolling("old-code", 10, 60);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    act(() => {
      result.current.startPolling("new-code", 10, 900);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(mockPollAuth.mock.calls).toEqual([["new-code"]]);

    // 舊的那輪 60 秒到期；新的 900 秒
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(onExpired).not.toHaveBeenCalled();
    expect(mockPollAuth.mock.calls.every(([code]) => code === "new-code")).toBe(true);

    result.current.stopPolling();
  });

  it("ignores a poll that fails after polling was stopped", async () => {
    // 取消時剛好有一次輪詢在路上、之後才失敗：不能再說網路錯誤，也不能排下一次
    let failPoll: (reason: Error) => void = () => undefined;
    mockPollAuth.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          failPoll = reject;
        })
    );
    mockPollAuth.mockResolvedValue({ status: "pending" });
    const { result } = renderPolling();

    act(() => {
      result.current.startPolling("test-code", 10, 300);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(mockPollAuth).toHaveBeenCalledTimes(1);

    act(() => {
      result.current.stopPolling();
    });
    setPollStatus.mockClear();
    await act(async () => {
      failPoll(new Error("Network error: Load failed"));
      await vi.advanceTimersByTimeAsync(30_000);
    });

    expect(setPollStatus).not.toHaveBeenCalled();
    expect(mockPollAuth).toHaveBeenCalledTimes(1);
  });

  it("stops polling once connected, so it never says the code expired afterwards", async () => {
    // 代碼的期限（GitHub 給 900 秒）到了時已經連上：不能再說過期
    mockPollAuth.mockResolvedValue({ status: "success", username: "testuser" } as never);
    const { result } = renderPolling();

    act(() => {
      result.current.startPolling("test-code", 10, 900);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(onSuccess).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(900_000);
    });
    expect(onExpired).not.toHaveBeenCalled();
    expect(mockPollAuth).toHaveBeenCalledTimes(1);
  });

  it("waits longer before asking again when GitHub says to slow down", async () => {
    // GitHub 給的新間隔再多等 5 秒：照舊每 10 秒問的話會一直被要求放慢
    mockPollAuth.mockResolvedValueOnce({ status: "pending", slow_down: true, interval: 10 });
    mockPollAuth.mockResolvedValue({ status: "pending" });
    const { result } = renderPolling();

    act(() => {
      result.current.startPolling("test-code", 10, 300);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(mockPollAuth).toHaveBeenCalledTimes(1);
    expect(setPollStatus).toHaveBeenCalledWith(interpolate(status.rateLimited, { seconds: 15 }));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(14_999);
    });
    expect(mockPollAuth).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(mockPollAuth).toHaveBeenCalledTimes(2);

    result.current.stopPolling();
  });
});
