import { describe, it, expect, vi, beforeEach } from "vitest";
import { createElement } from "react";
import type { ReactNode } from "react";
import { renderHook, act, waitFor } from "@testing-library/react";
import { QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { useBackfillAction } from "../useBackfillAction";
import * as apiClient from "../../api/client";
import { API_ERROR_MESSAGES } from "../../constants/api";
import { interpolate } from "../../i18n";
import { translations } from "../../i18n/translations";
import { createTestQueryClient, queryKeys } from "../../lib/react-query";

const t = translations.en;
const keepRefetchingMock = vi.hoisted(() => vi.fn());
vi.mock("../../lib/react-query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/react-query")>()),
  keepRefetchingAfterTimeout: keepRefetchingMock,
}));

let client = createTestQueryClient();
const wrapper = ({ children }: { children: ReactNode }) =>
  createElement(QueryClientProvider, { client }, children);

vi.mock("../../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api/client")>();
  return {
    ...actual,
    backfillStarHistory: vi.fn(),
  };
});

describe("useBackfillAction", () => {
  const mockOnSuccess = vi.fn().mockResolvedValue(undefined);

  const defaultProps = {
    repoId: 1,
    isOffline: false,
    onSuccess: mockOnSuccess,
    backfilledRows: 10,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    client = createTestQueryClient();
    // 預先放進去的圖表快取沒有觀察者，gcTime 0 會馬上被回收、讀不到「要重讀」的標記
    client.setDefaultOptions({
      queries: { ...client.getDefaultOptions().queries, gcTime: Infinity },
    });
  });

  it("returns initial state", () => {
    const { result } = renderHook(() => useBackfillAction(defaultProps), { wrapper });

    expect(result.current.backfilling).toBe(false);
    expect(result.current.successMessage).toBe(null);
    expect(typeof result.current.handleBackfill).toBe("function");
  });

  it("sets error when offline", async () => {
    const { result } = renderHook(() => useBackfillAction({ ...defaultProps, isOffline: true }), {
      wrapper,
    });

    await act(async () => {
      await result.current.handleBackfill();
    });

    expect(result.current.errorMessage).toBe("Cannot backfill while offline");
    expect(apiClient.backfillStarHistory).not.toHaveBeenCalled();
  });

  it("handles successful backfill", async () => {
    vi.mocked(apiClient.backfillStarHistory).mockResolvedValue({
      repo_id: 1,
      repo_name: "test/repo",
      success: true,
      total_stargazers: 100,
      snapshots_created: 5,
      earliest_date: "2024-01-01",
      latest_date: "2024-01-31",
      message: "Success",
      code: null,
    });

    const { result } = renderHook(() => useBackfillAction(defaultProps), { wrapper });

    await act(async () => {
      await result.current.handleBackfill();
    });

    await waitFor(() => {
      expect(result.current.backfilling).toBe(false);
    });

    expect(result.current.successMessage).toBe("Backfill complete! Created 5 data points.");
    expect(mockOnSuccess).toHaveBeenCalled();
  });

  it("marks every time range of this repo's chart to be re-read after a successful backfill", async () => {
    // 只重讀目前這個範圍的話，切到之前看過的其他範圍（例如「全部」），5 分鐘內還是回填前的資料
    vi.mocked(apiClient.backfillStarHistory).mockResolvedValue({
      repo_id: 1,
      repo_name: "test/repo",
      success: true,
      total_stargazers: 100,
      snapshots_created: 5,
      earliest_date: "2024-01-01",
      latest_date: "2024-01-31",
      message: "Success",
      code: null,
    });
    client.setQueryData(queryKeys.starsChart.data(1, "30d"), []);
    client.setQueryData(queryKeys.starsChart.data(1, "all"), []);
    client.setQueryData(queryKeys.starsChart.data(2, "all"), []);

    const { result } = renderHook(() => useBackfillAction(defaultProps), { wrapper });
    await act(async () => {
      await result.current.handleBackfill();
    });

    expect(client.getQueryState(queryKeys.starsChart.data(1, "30d"))?.isInvalidated).toBe(true);
    expect(client.getQueryState(queryKeys.starsChart.data(1, "all"))?.isInvalidated).toBe(true);
    expect(client.getQueryState(queryKeys.starsChart.data(2, "all"))?.isInvalidated).toBe(false);
  });

  it.each([
    [
      "succeeds",
      () =>
        vi
          .mocked(apiClient.backfillStarHistory)
          .mockResolvedValue({ ...refused(null), success: true, snapshots_created: 5 }),
    ],
    [
      "fails, which may already have written some",
      () =>
        vi
          .mocked(apiClient.backfillStarHistory)
          .mockRejectedValue(new apiClient.ApiError(500, "Server error")),
    ],
  ])("marks the comparison chart to be re-read when backfill %s", async (_how, arrange) => {
    // 比較頁的圖表也是從快照算的（含回填的歷史）：不標過期的話，5 分鐘內看過比較頁的人回去看到的還是回填前的線
    arrange();
    client.setQueryData(queryKeys.comparison.chart([1, 2], "all", false), []);

    const { result } = renderHook(() => useBackfillAction(defaultProps), { wrapper });
    await act(async () => {
      await result.current.handleBackfill();
    });

    expect(
      client.getQueryState(queryKeys.comparison.chart([1, 2], "all", false))?.isInvalidated
    ).toBe(true);
  });

  // 星數讀最新那一列快照：回填調高它時不動寫入時間，背景偵測看不到，只能由回填這裡重讀
  const latestStarsLists = [
    queryKeys.repos.lists(),
    queryKeys.trends.list({ sortBy: "velocity", language: undefined, minStars: null }),
    queryKeys.recommendations.personalized(10),
    // 儀表板的近 7 天摘要（比今天與 7 天前兩端的快照）與每日新增星數（只看觀測列）也可能跟著變：
    // 總星數（repos 清單）變了、這兩樣還是舊的話，同一頁對不起來
    queryKeys.dashboard.weeklySummary(),
    queryKeys.dashboard.portfolioHistory(),
  ];

  it.each([
    [
      "succeeds",
      () =>
        vi
          .mocked(apiClient.backfillStarHistory)
          .mockResolvedValue({ ...refused(null), success: true, snapshots_created: 1 }),
    ],
    [
      "fails, which may already have written some",
      () =>
        vi
          .mocked(apiClient.backfillStarHistory)
          .mockRejectedValue(new apiClient.ApiError(500, "Server error")),
    ],
  ])("marks the star counts on the lists to be re-read when backfill %s", async (_how, arrange) => {
    arrange();
    for (const key of latestStarsLists) client.setQueryData(key, []);

    const { result } = renderHook(() => useBackfillAction(defaultProps), { wrapper });
    await act(async () => {
      await result.current.handleBackfill();
    });

    expect(latestStarsLists.map((key) => client.getQueryState(key)?.isInvalidated)).toEqual([
      true,
      true,
      true,
      true,
      true,
    ]);
  });

  it.each(latestStarsLists.map((key) => [key[0], key] as const))(
    "restarts a %s load that is still on its first request when backfill comes back",
    async (_prefix, key) => {
      // 第一次讀取在回填寫入前送出、回填回來時還在途中：只失效的話會併進它、帶回寫入前的星數；
      // 只調高既有的列時，也沒有背景偵測補
      vi.mocked(apiClient.backfillStarHistory).mockResolvedValue({
        ...refused(null),
        success: true,
        snapshots_created: 1,
      });
      let answerFirst: (v: string) => void = () => {};
      const queryFn = vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise<string>((r) => {
              answerFirst = r;
            })
        )
        .mockResolvedValueOnce("after-write");
      const observer = new QueryObserver(client, { queryKey: key, queryFn });
      const unsubscribe = observer.subscribe(() => {});
      await waitFor(() => expect(queryFn).toHaveBeenCalledTimes(1));

      const { result } = renderHook(() => useBackfillAction(defaultProps), { wrapper });
      await act(async () => {
        await result.current.handleBackfill();
      });
      answerFirst("before-write");

      await waitFor(() => expect(client.getQueryData(key)).toBe("after-write"));
      unsubscribe();
    }
  );

  const refused = (code: string | null) => ({
    repo_id: 1,
    repo_name: "test/repo",
    success: false,
    total_stargazers: 0,
    snapshots_created: 0,
    earliest_date: null,
    latest_date: null,
    message: "Repository has too many stars (>5000). Backfill is not available.",
    code,
  });

  it("says a repository over the star limit can't be backfilled, in the app's words", async () => {
    vi.mocked(apiClient.backfillStarHistory).mockResolvedValue(refused("TOO_MANY_STARS"));

    const { result } = renderHook(() => useBackfillAction(defaultProps), { wrapper });

    await act(async () => {
      await result.current.handleBackfill();
    });

    expect(result.current.errorMessage).toBe(
      interpolate(t.starHistory.backfillTooManyStars, { count: 5000 })
    );
    expect(mockOnSuccess).not.toHaveBeenCalled();
  });

  it("says GitHub has to be connected first when there is no GitHub connection", async () => {
    // GitHub 只給登入後的請求列出 stargazers：沒連結過的人不能說成授權過期
    vi.mocked(apiClient.backfillStarHistory).mockResolvedValue(refused("GITHUB_NOT_CONNECTED"));
    const { result } = renderHook(() => useBackfillAction(defaultProps), { wrapper });

    await act(async () => {
      await result.current.handleBackfill();
    });

    expect(result.current.errorMessage).toBe(t.starHistory.backfillNeedsGithub);
  });

  it("does not show the server's message for a refusal it doesn't know", async () => {
    vi.mocked(apiClient.backfillStarHistory).mockResolvedValue(refused(null));

    const { result } = renderHook(() => useBackfillAction(defaultProps), { wrapper });

    await act(async () => {
      await result.current.handleBackfill();
    });

    expect(result.current.errorMessage).toBe(
      interpolate(t.failure.withCause, {
        outcome: t.starHistory.backfillFailure.notDone,
        cause: t.failure.retry,
      })
    );
  });

  it("reads nothing again when the server refuses: nothing was written", async () => {
    vi.mocked(apiClient.backfillStarHistory).mockResolvedValue(refused("TOO_MANY_STARS"));
    const drawnFromSnapshots = [
      queryKeys.starsChart.data(1, "30d"),
      queryKeys.comparison.chart([1, 2], "all", false),
      queryKeys.backfill.status(1),
      ...latestStarsLists,
    ];
    for (const key of drawnFromSnapshots) client.setQueryData(key, []);

    const { result } = renderHook(() => useBackfillAction(defaultProps), { wrapper });
    await act(async () => {
      await result.current.handleBackfill();
    });

    expect(result.current.errorMessage).not.toBeNull();
    expect(
      drawnFromSnapshots.filter((key) => client.getQueryState(key)?.isInvalidated !== false)
    ).toEqual([]);
    expect(keepRefetchingMock).not.toHaveBeenCalled();
  });

  it("does not call a server error being offline", async () => {
    vi.mocked(apiClient.backfillStarHistory).mockRejectedValue(
      new apiClient.ApiError(500, "Server error")
    );

    client.setQueryData(queryKeys.starsChart.data(1, "30d"), []);
    const { result } = renderHook(() => useBackfillAction(defaultProps), { wrapper });

    await act(async () => {
      await result.current.handleBackfill();
    });

    expect(result.current.errorMessage).toBe(
      interpolate(t.failure.withCause, {
        outcome: t.starHistory.backfillFailure.notDone,
        cause: t.failure.retry,
      })
    );
    expect(result.current.backfilling).toBe(false);
    // 請求丟出例外時伺服器可能已經寫了，要重讀這個 repo 的圖表（拒絕回填的那種沒有寫入，不重讀）；
    // 不是逾時就不用接著定期重讀
    expect(client.getQueryState(queryKeys.starsChart.data(1, "30d"))?.isInvalidated).toBe(true);
    expect(keepRefetchingMock).not.toHaveBeenCalled();
  });

  it("clears the timeout warning when backfill is tried again", async () => {
    vi.mocked(apiClient.backfillStarHistory)
      .mockRejectedValueOnce(new apiClient.ApiError(0, API_ERROR_MESSAGES.TIMED_OUT))
      .mockRejectedValueOnce(new apiClient.ApiError(500, "Server error"));
    const { result } = renderHook(() => useBackfillAction(defaultProps), { wrapper });

    await act(async () => {
      await result.current.handleBackfill();
    });
    expect(result.current.warningMessage).not.toBeNull();

    await act(async () => {
      await result.current.handleBackfill();
    });
    expect(result.current.warningMessage).toBeNull();
  });

  it("clears the previous failure when backfill succeeds on the next try", async () => {
    vi.mocked(apiClient.backfillStarHistory)
      .mockRejectedValueOnce(new apiClient.ApiError(500, "Server error"))
      .mockResolvedValueOnce({ ...refused(null), success: true, snapshots_created: 2 });
    const { result } = renderHook(() => useBackfillAction(defaultProps), { wrapper });

    await act(async () => {
      await result.current.handleBackfill();
    });
    expect(result.current.errorMessage).not.toBeNull();

    await act(async () => {
      await result.current.handleBackfill();
    });
    expect(result.current.errorMessage).toBeNull();
    expect(result.current.successMessage).not.toBeNull();
  });

  it("keeps re-reading the chart for a while after a timeout: the server may still be writing", async () => {
    vi.mocked(apiClient.backfillStarHistory).mockRejectedValue(
      new apiClient.ApiError(0, API_ERROR_MESSAGES.TIMED_OUT)
    );
    client.setQueryData(queryKeys.starsChart.data(1, "30d"), []);
    client.setQueryData(queryKeys.starsChart.data(2, "30d"), []);

    const { result } = renderHook(() => useBackfillAction(defaultProps), { wrapper });

    await act(async () => {
      await result.current.handleBackfill();
    });

    // 不確定不是失敗：用警告、不走錯誤（錯誤是紅字＋role=alert）
    expect(result.current.warningMessage).toBe(t.starHistory.backfillFailure.timedOut);
    expect(result.current.errorMessage).toBeNull();
    expect(keepRefetchingMock).toHaveBeenCalledTimes(1);
    // 失敗當下已經重讀過一次：重設成剛讀回的樣子，才分得出接下來的定期重讀碰的是哪一份
    client.setQueryData(queryKeys.starsChart.data(1, "30d"), []);
    client.setQueryData(queryKeys.starsChart.data(2, "30d"), []);
    client.setQueryData(queryKeys.backfill.status(1), null);
    client.setQueryData(queryKeys.comparison.chart([1, 2], "all", false), []);
    client.setQueryData(queryKeys.repos.lists(), []);
    expect(client.getQueryState(queryKeys.starsChart.data(1, "30d"))?.isInvalidated).toBe(false);
    // 交給 keepRefetchingAfterTimeout 的函式重讀這個 repo 的圖表，不碰別的 repo 的（走 queryClient，元件卸載之後也有效）
    keepRefetchingMock.mock.calls[0][0]();
    // 比較頁的圖表也是：伺服器晚一點才寫完的話，失敗當下那次重讀還是寫入前的
    expect(
      client.getQueryState(queryKeys.comparison.chart([1, 2], "all", false))?.isInvalidated
    ).toBe(true);
    expect(client.getQueryState(queryKeys.repos.lists())?.isInvalidated).toBe(true);
    expect(client.getQueryState(queryKeys.starsChart.data(1, "30d"))?.isInvalidated).toBe(true);
    expect(client.getQueryState(queryKeys.starsChart.data(2, "30d"))?.isInvalidated).toBe(false);
    // 回填狀態（徽章「已有歷史資料 (N 天)」）也一起：回填動作的說明是 hook 自己的 state，狀態讀回來不會清掉它
    expect(client.getQueryState(queryKeys.backfill.status(1))?.isInvalidated).toBe(true);
  });

  describe("after no response, once the status read again shows it was done", () => {
    // 重讀後，回填新建的列數比按下去時多，就是做完了。反過來不成立：回填只調高已有那幾天的星數時不會新建列，說明照舊留著
    async function pressAndTimeOut(backfilledRows: number | null) {
      vi.mocked(apiClient.backfillStarHistory).mockRejectedValue(
        new apiClient.ApiError(0, API_ERROR_MESSAGES.TIMED_OUT)
      );
      const hook = renderHook((props) => useBackfillAction(props), {
        wrapper,
        initialProps: { ...defaultProps, backfilledRows },
      });
      await act(async () => {
        await hook.result.current.handleBackfill();
      });
      expect(hook.result.current.warningMessage).toBe(t.starHistory.backfillFailure.timedOut);
      return hook;
    }

    it("stops saying it is unclear once the status shows more backfilled rows than when pressed", async () => {
      const { result, rerender } = await pressAndTimeOut(10);

      rerender({ ...defaultProps, backfilledRows: 40 });

      expect(result.current.warningMessage).toBeNull();
    });

    it.each([
      ["the same backfilled rows", 10],
      // 舊快照依保留天數被清掉：少了不是做完
      ["fewer backfilled rows", 8],
    ])("keeps saying it is unclear while the status shows %s", async (_label, rows) => {
      const { result, rerender } = await pressAndTimeOut(10);

      rerender({ ...defaultProps, backfilledRows: rows });

      expect(result.current.warningMessage).toBe(t.starHistory.backfillFailure.timedOut);
    });

    it("keeps saying it is unclear when the status had not been read when pressed", async () => {
      const { result, rerender } = await pressAndTimeOut(null);

      rerender({ ...defaultProps, backfilledRows: 40 });

      expect(result.current.warningMessage).toBe(t.starHistory.backfillFailure.timedOut);
    });

    it("does not say it is unclear again when the backfilled rows change later", async () => {
      const { result, rerender } = await pressAndTimeOut(10);
      rerender({ ...defaultProps, backfilledRows: 40 });

      rerender({ ...defaultProps, backfilledRows: 10 });

      expect(result.current.warningMessage).toBeNull();
    });

    it("keeps saying it did not go through when more backfilled rows show up some other way", async () => {
      // 列數變多時只收掉逾時的「不確定」；伺服器回錯誤的那次，失敗說明留著
      vi.mocked(apiClient.backfillStarHistory).mockRejectedValue(
        new apiClient.ApiError(500, "Server error")
      );
      const { result, rerender } = renderHook((props) => useBackfillAction(props), {
        wrapper,
        initialProps: defaultProps,
      });
      await act(async () => {
        await result.current.handleBackfill();
      });
      const said = result.current.errorMessage;
      expect(said).not.toBeNull();

      rerender({ ...defaultProps, backfilledRows: 40 });

      expect(result.current.errorMessage).toBe(said);
    });
  });

  it("does not report backfill failure when onSuccess refresh throws", async () => {
    vi.mocked(apiClient.backfillStarHistory).mockResolvedValue({
      repo_id: 1,
      repo_name: "test/repo",
      success: true,
      total_stargazers: 100,
      snapshots_created: 5,
      earliest_date: "2024-01-01",
      latest_date: "2024-01-31",
      message: "Success",
      code: null,
    });
    mockOnSuccess.mockRejectedValue(new Error("Refresh failed"));
    client.setQueryData(queryKeys.starsChart.data(1, "30d"), []);
    client.setQueryData(queryKeys.comparison.chart([1, 2], "all", false), []);
    client.setQueryData(queryKeys.repos.lists(), []);

    const { result } = renderHook(() => useBackfillAction(defaultProps), { wrapper });

    await act(async () => {
      await result.current.handleBackfill();
    });

    // 回填成功：重讀狀態失敗不算回填失敗
    expect(result.current.errorMessage).toBeNull();
    expect(result.current.successMessage).toBe("Backfill complete! Created 5 data points.");
    // 圖表照樣重讀：回填本身成功了
    expect(client.getQueryState(queryKeys.starsChart.data(1, "30d"))?.isInvalidated).toBe(true);
    expect(
      client.getQueryState(queryKeys.comparison.chart([1, 2], "all", false))?.isInvalidated
    ).toBe(true);
    expect(client.getQueryState(queryKeys.repos.lists())?.isInvalidated).toBe(true);
  });

  it("sets backfilling state during operation", async () => {
    let resolveBackfill: ((value: apiClient.BackfillResult) => void) | null = null;
    vi.mocked(apiClient.backfillStarHistory).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveBackfill = resolve;
        })
    );

    const { result } = renderHook(() => useBackfillAction(defaultProps), { wrapper });

    act(() => {
      void result.current.handleBackfill();
    });

    expect(result.current.backfilling).toBe(true);

    await act(async () => {
      if (resolveBackfill) {
        resolveBackfill({
          repo_id: 1,
          repo_name: "test/repo",
          success: true,
          total_stargazers: 10,
          snapshots_created: 1,
          earliest_date: "2024-01-01",
          latest_date: "2024-01-01",
          message: "",
          code: null,
        });
      }
    });

    expect(result.current.backfilling).toBe(false);
  });
});
