/**
 * WatchlistContext 的五個寫入動作（addRepo / confirmRemove / fetchRepo / refreshAll / recalculateAll）。
 * 探索頁、匯入、批次操作、封存清單直接呼叫 API，不經過它，不在這裡測。
 *
 * 這裡守的是 reducer 測不到的那一層：呼叫哪支 API、失敗怎麼分類、成功後有沒有
 * invalidate。reducer 的狀態轉移已經在 watchlistReducer.test.ts 驗過，不重複。
 */
import type { ReactNode } from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, render, act, waitFor, screen, fireEvent } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createTestQueryClient, queryKeys } from "../../lib/react-query";
import { ApiError } from "../../api/types";
import { WatchlistProvider, useWatchlistActions, useWatchlistState } from "../WatchlistContext";
import type { WatchlistState } from "../WatchlistContext";
import { useIsRefreshing, useLoadingRepo } from "../../hooks/selectors/useWatchlistSelectors";
import { ToastProvider } from "../../components/Toast";
import { AddRepoDialog } from "../../components/AddRepoDialog";
import { translations } from "../../i18n/translations";
import { API_ERROR_MESSAGES, BATCH_ADD_FOLLOWUP_INTERVAL_MS } from "../../constants/api";
import { TAURI_EVENTS } from "../../constants/events";
import type { RepoWithSignals } from "../../api/client";

const mockAddRepo = vi.fn();
const mockUnstarRepo = vi.fn();
const mockFetchAllRepos = vi.fn();
const mockFetchRepo = vi.fn();
const mockRecalculate = vi.fn();
const mockGetSyncStatus = vi.fn((..._args: unknown[]) =>
  Promise.resolve({
    last_sync_at: null,
    running: false,
    last_snapshot_at: null,
    last_context_signal_at: null,
    last_signal_detection_at: null,
    last_triggered_alert_at: null,
    last_snapshot_cleanup_at: null,
  })
);

// 只換掉會打網路的那幾支，其餘保留真身
vi.mock("../../api/client", async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  addRepo: (...a: unknown[]) => mockAddRepo(...a),
  unstarRepo: (...a: unknown[]) => mockUnstarRepo(...a),
  fetchRepo: (...a: unknown[]) => mockFetchRepo(...a),
  fetchAllRepos: (...a: unknown[]) => mockFetchAllRepos(...a),
  recalculateAllSimilarities: (...a: unknown[]) => mockRecalculate(...a),
  // 背景同步的輪詢：不換掉的話會發出沒有 mock 的請求，被 src/test/setup.ts 擋下、測試紅
  getSyncStatus: (...a: unknown[]) => mockGetSyncStatus(...a),
}));

/** 收著「全部重新整理」事件的 handler：系統匣選單按下去時 Rust 端送的就是它 */
const trayListeners = new Set<() => void>();
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (event: string, handler: () => void) => {
    if (event !== TAURI_EVENTS.REFRESH_ALL) return () => undefined;
    trayListeners.add(handler);
    return () => trayListeners.delete(handler);
  },
}));
const pressRefreshInTray = () => trayListeners.forEach((handler) => handler());

// 追蹤清單這支查詢的狀態：預設是讀到了空清單；個別測試可以換成讀不到
let mockReposQueryState: Record<string, unknown> | null = null;
const mockRefetchRepos = vi.fn();

vi.mock("../../hooks/useReposQuery", () => {
  // 同一個陣列：每次回新的 [] 的話 Provider 的 state 每次 render 都會換，量不出別的東西有沒有讓它換
  const noRepos: never[] = [];
  return {
    useReposQuery: () => ({
      data: noRepos,
      isLoading: false,
      error: null,
      isError: false,
      isPending: false,
      errorUpdateCount: 0,
      fetchStatus: "idle",
      refetch: mockRefetchRepos,
      ...mockReposQueryState,
    }),
  };
});

/** 資料引擎的狀態（useAppStatus 每次 render 讀它） */
let mockAppStatus: { isSidecarUp: boolean; level: string } = { isSidecarUp: true, level: "online" };
vi.mock("../AppStatusContext", () => ({
  useAppStatus: () => mockAppStatus,
}));

/**
 * 逾時之後會定期重讀一陣子（keepRefetchingAfterTimeout 的 30 秒 setInterval）：在假的計時器底下跑、結束時清掉。
 * 用真的計時器的話，interval 留在 worker 裡，之後的測試跑久一點就會被它打中
 */
async function withFakeTimers(run: () => Promise<void>) {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    await run();
  } finally {
    vi.clearAllTimers();
    vi.useRealTimers();
  }
}

function wrapper({ children }: { children: ReactNode }) {
  const client = createTestQueryClient();
  return (
    <QueryClientProvider client={client}>
      <ToastProvider>
        <WatchlistProvider>{children}</WatchlistProvider>
      </ToastProvider>
    </QueryClientProvider>
  );
}

function renderCtx() {
  return renderHook(() => ({ actions: useWatchlistActions(), state: useWatchlistState() }), {
    wrapper,
  });
}

describe("WatchlistContext actions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAddRepo.mockResolvedValue(undefined);
    mockUnstarRepo.mockResolvedValue(undefined);
    mockFetchAllRepos.mockResolvedValue(undefined);
    mockFetchRepo.mockResolvedValue(undefined);
    mockRecalculate.mockResolvedValue(undefined);
  });

  describe("refreshAll", () => {
    it("treats 409 as in progress, not as a failure", async () => {
      // 後端撞到排程中的抓取時回 409。使用者要的結果正在發生——報錯只會讓他
      // 再按一次，而那次同樣會撞到鎖。儀表板上進行中的顯示由 diagnostics 的
      // fetch_in_progress 接手。
      mockFetchAllRepos.mockRejectedValue(new ApiError(409, "Fetch already in progress"));
      const { result } = renderCtx();

      await act(async () => {
        await result.current.actions.refreshAll();
      });

      await waitFor(() => expect(result.current.state.error).toBeNull());
      expect(result.current.state.isRefreshingAll).toBe(false);
    });

    it("still reports real failures", async () => {
      // 409 那條捷徑不能寬到把所有錯誤都吞掉
      mockFetchAllRepos.mockRejectedValue(new ApiError(500, "boom"));
      const { result } = renderCtx();

      await act(async () => {
        await result.current.actions.refreshAll();
      });

      await waitFor(() => expect(result.current.state.error).toBeTruthy());
    });

    it("surfaces partial failure as a toast — 94/94 failed still returns 200", async () => {
      // 後端把失敗數放進 data（message 會被 apiCall 丟棄）。沒有這個 toast，
      // 轉圈結束＝使用者以為資料是新的，實際上畫面全是舊快照。
      mockFetchAllRepos.mockResolvedValue({
        repos: [],
        total: 0,
        success_count: 0,
        failed_count: 94,
      });
      const { result } = renderCtx();

      await act(async () => {
        await result.current.actions.refreshAll();
      });

      // 從哪一頁觸發都要當下看得到：toast 由 app 層的 ToastProvider 顯示，不存在 Watchlist 的狀態裡
      expect(await screen.findByText(/94/)).toBeInTheDocument();
    });

    it("surfaces a refresh that fails outright as a toast, whatever page started it", async () => {
      // 整次失敗也寫進 state.error，但那只在追蹤清單頁的 ErrorBanner 顯示：從儀表板或系統匣觸發時當下看不到
      mockFetchAllRepos.mockRejectedValue(new ApiError(500, "Refresh failed"));
      const { result } = renderCtx();

      await act(async () => {
        await result.current.actions.refreshAll();
      });

      const en = translations.en;
      expect(
        await screen.findByText(`${en.watchlist.refreshAllFailed.notDone} ${en.failure.retry}`)
      ).toBeInTheDocument();
      // 後端的原字不上畫面
      expect(screen.queryByText("Refresh failed")).not.toBeInTheDocument();
    });

    it("does not also pop up a toast while the watchlist page shows the same notice", async () => {
      // 追蹤清單頁的橫幅已經說了：再跳一個 toast 是同一句講兩次。離開那一頁之後失敗，照樣要跳
      mockFetchAllRepos.mockRejectedValue(new ApiError(500, "Refresh failed"));
      const { result } = renderCtx();
      const en = translations.en;
      const said = `${en.watchlist.refreshAllFailed.notDone} ${en.failure.retry}`;

      let unregister: () => void = () => undefined;
      act(() => {
        unregister = result.current.actions.registerErrorBanner();
      });
      await act(async () => {
        await result.current.actions.refreshAll();
      });
      expect(result.current.state.error?.message).toBe(said);
      expect(screen.queryByText(said)).toBeNull();

      act(() => unregister());
      await act(async () => {
        await result.current.actions.refreshAll();
      });
      expect(await screen.findByText(said)).toBeInTheDocument();
    });

    it("shows a refresh that got no response as a warning toast, not as a red alert", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        mockFetchAllRepos.mockRejectedValue(new ApiError(0, API_ERROR_MESSAGES.TIMED_OUT));
        const { result } = renderCtx();

        await act(async () => {
          await result.current.actions.refreshAll();
        });

        const toast = (
          await screen.findByText(translations.en.watchlist.refreshAllFailed.timedOut)
        ).closest(".toast") as HTMLElement;
        expect(toast).toHaveClass("toast-warning");
        expect(toast).not.toHaveAttribute("role", "alert");
      } finally {
        vi.useRealTimers();
      }
    });

    describe("alongside the refresh of one repository", () => {
      // 全部重新整理要跑一陣子，這段期間照樣可以按卡片的重新整理。其餘的組合（加入、移除、重新計算、失敗）在 reducer 測試
      function renderBusy() {
        return renderHook(
          () => ({
            actions: useWatchlistActions(),
            refreshingAll: useIsRefreshing(),
            refreshingRepo: useLoadingRepo(),
          }),
          { wrapper }
        );
      }
      const pendingOnce = (mock: typeof mockFetchRepo) => {
        let finish!: () => void;
        mock.mockReturnValueOnce(
          new Promise<object>((resolve) => {
            finish = () => resolve({});
          })
        );
        return () => finish();
      };

      it("keeps saying everything is being refreshed until that is done", async () => {
        const finishAll = pendingOnce(mockFetchAllRepos);
        const finishOne = pendingOnce(mockFetchRepo);
        const { result } = renderBusy();

        act(() => void result.current.actions.refreshAll());
        act(() => void result.current.actions.fetchRepo(1));
        expect(result.current).toMatchObject({ refreshingAll: true, refreshingRepo: 1 });

        await act(async () => finishOne());
        expect(result.current).toMatchObject({ refreshingAll: true, refreshingRepo: null });

        await act(async () => finishAll());
        expect(result.current).toMatchObject({ refreshingAll: false, refreshingRepo: null });
      });

      it("keeps saying that repository is being refreshed when everything else is done first", async () => {
        const finishAll = pendingOnce(mockFetchAllRepos);
        const finishOne = pendingOnce(mockFetchRepo);
        const { result } = renderBusy();

        act(() => void result.current.actions.fetchRepo(1));
        act(() => void result.current.actions.refreshAll());
        expect(result.current).toMatchObject({ refreshingAll: true, refreshingRepo: 1 });

        await act(async () => finishAll());
        expect(result.current).toMatchObject({ refreshingAll: false, refreshingRepo: 1 });

        await act(async () => finishOne());
        expect(result.current).toMatchObject({ refreshingAll: false, refreshingRepo: null });
      });
    });

    describe("asked for again from the system tray", () => {
      // 系統匣的選單看不到畫面，還在跑時照樣可以按。第二次會撞到後端的鎖、拿到 409
      const renderWithTray = async () => {
        const { result } = renderCtx();
        await waitFor(() => expect(trayListeners.size).toBe(1));
        return result;
      };

      it("sends nothing and keeps saying it is refreshing until the first one is done", async () => {
        let finish!: () => void;
        mockFetchAllRepos.mockReturnValueOnce(new Promise<void>((resolve) => (finish = resolve)));
        mockFetchAllRepos.mockRejectedValue(new ApiError(409, "Fetch already in progress"));
        const result = await renderWithTray();

        // 連著兩次：第二次到的時候畫面還沒更新
        await act(async () => {
          pressRefreshInTray();
          pressRefreshInTray();
        });
        await act(async () => pressRefreshInTray());

        expect(mockFetchAllRepos).toHaveBeenCalledTimes(1);
        expect(result.current.state.isRefreshingAll).toBe(true);

        await act(async () => finish());
        expect(result.current.state.isRefreshingAll).toBe(false);
      });

      it.each([
        ["succeeded", () => mockFetchAllRepos.mockResolvedValueOnce(undefined)],
        ["failed", () => mockFetchAllRepos.mockRejectedValueOnce(new ApiError(500, "boom"))],
        [
          "found another one running",
          () => mockFetchAllRepos.mockRejectedValueOnce(new ApiError(409, "in progress")),
        ],
      ])("refreshes again once the last one %s", async (_name, firstOutcome) => {
        firstOutcome();
        await renderWithTray();

        await act(async () => pressRefreshInTray());
        await act(async () => pressRefreshInTray());

        expect(mockFetchAllRepos).toHaveBeenCalledTimes(2);
      });
    });

    it("calls the endpoint exactly once per invocation", async () => {
      // 有副作用又不冪等，重複呼叫會對 94 個 repo 各多打一輪 GitHub
      const { result } = renderCtx();
      await act(async () => {
        await result.current.actions.refreshAll();
      });
      expect(mockFetchAllRepos).toHaveBeenCalledTimes(1);
    });
  });

  describe("addRepo", () => {
    it("rejects an unparseable input without calling the API", async () => {
      const { result } = renderCtx();
      let ret: { success: boolean; error?: string } | undefined;

      await act(async () => {
        ret = await result.current.actions.addRepo("not a repo!!");
      });

      expect(ret?.success).toBe(false);
      expect(ret?.error).toBeTruthy();
      // 格式錯誤是本機就能判斷的事，不該浪費一趟往返
      expect(mockAddRepo).not.toHaveBeenCalled();
    });

    it("passes owner and name through, not the raw string", async () => {
      const { result } = renderCtx();

      await act(async () => {
        await result.current.actions.addRepo("facebook/react");
      });

      expect(mockAddRepo).toHaveBeenCalledWith({ owner: "facebook", name: "react" });
    });

    it.each([".github", "a-repository-name-longer-than-an-account-name-can-be"])(
      "adds a repository whose name an account could not have (%s)",
      async (name) => {
        const { result } = renderCtx();
        let ret: { success: boolean; error?: string } | undefined;

        await act(async () => {
          ret = await result.current.actions.addRepo(`octo/${name}`);
        });

        expect(ret).toEqual({ success: true });
        expect(mockAddRepo).toHaveBeenCalledWith({ owner: "octo", name });
      }
    );

    it("explains a failure in the user's words, not the server's English", async () => {
      // 後端的訊息是英文內部用語（例如「Resource not found: nope/nope」），不直接給使用者看
      mockAddRepo.mockRejectedValue(
        new ApiError(404, "Resource not found: nope/nope", "GITHUB_NOT_FOUND")
      );
      const { result } = renderCtx();
      let ret: { success: boolean; error?: string } | undefined;

      await act(async () => {
        ret = await result.current.actions.addRepo("nope/nope");
      });

      expect(ret?.success).toBe(false);
      expect(ret?.error).toBe(translations.en.discovery.addFailed.goneFromGitHub);
      expect(result.current.state.ui.dialog.error).toEqual({
        message: translations.en.discovery.addFailed.goneFromGitHub,
        tone: "error",
      });
    });

    it("treats a repo that is already tracked as done, not as a failure", async () => {
      // 使用者要的結果已經成立：說「沒有加入」會讓他以為還要再加一次
      mockAddRepo.mockRejectedValue(
        new ApiError(400, "Repository o/n is already in your watchlist", "ALREADY_TRACKED")
      );
      const { result } = renderCtx();
      act(() => result.current.actions.openDialog());
      let ret: { success: boolean; error?: string; alreadyTracked?: boolean } | undefined;

      await act(async () => {
        ret = await result.current.actions.addRepo("o/n");
      });

      expect(ret).toEqual({ success: true, alreadyTracked: true });
      expect(result.current.state.ui.dialog).toEqual({ isOpen: false, error: null });
    });

    it("says it is unclear whether it was added when there was no response", async () => {
      await withFakeTimers(async () => {
        mockAddRepo.mockRejectedValue(new ApiError(0, API_ERROR_MESSAGES.TIMED_OUT));
        const { result } = renderCtx();
        let ret: { success: boolean; error?: string } | undefined;

        await act(async () => {
          ret = await result.current.actions.addRepo("o/n");
        });

        expect(ret?.error).toBe(translations.en.discovery.addFailed.timedOut);
        // 對話框裡的說明用 warning：不確定有沒有加入，不是確定沒有
        expect(result.current.state.ui.dialog.error).toMatchObject({
          message: translations.en.discovery.addFailed.timedOut,
          tone: "warning",
        });
      });
    });
  });

  describe("清單成員變動時讓訊號快取失效", () => {
    // 摘要與清單都不算封存 repo 的訊號：取消追蹤後「有訊號」要立刻減少，
    // 重新加入一個封存過的 repo 時它原本的訊號要重新出現
    function renderWithClient() {
      const client = createTestQueryClient();
      const invalidate = vi.spyOn(client, "invalidateQueries");
      const Wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>
          <ToastProvider>
            <WatchlistProvider>{children}</WatchlistProvider>
          </ToastProvider>
        </QueryClientProvider>
      );
      const hook = renderHook(() => useWatchlistActions(), { wrapper: Wrapper });
      const invalidated = (key: readonly unknown[]) =>
        invalidate.mock.calls.some(
          (call) => JSON.stringify(call[0]?.queryKey) === JSON.stringify(key)
        );
      const signalsInvalidated = () => invalidated(queryKeys.signals.all);
      const signalsInvalidations = () =>
        invalidate.mock.calls.filter(
          (call) => JSON.stringify(call[0]?.queryKey) === JSON.stringify(queryKeys.signals.all)
        ).length;
      const rulesInvalidated = () => invalidated(queryKeys.alerts.rules());
      return {
        actions: () => hook.result.current,
        signalsInvalidated,
        signalsInvalidations,
        rulesInvalidated,
      };
    }

    it("從確認對話框取消追蹤成功後", async () => {
      const { actions, signalsInvalidated } = renderWithClient();

      act(() => actions().openRemoveConfirm(1, "o/n"));
      await act(async () => {
        await actions().confirmRemove();
      });

      expect(mockUnstarRepo).toHaveBeenCalledWith(1);
      expect(signalsInvalidated()).toBe(true);
    });

    it("加入追蹤失敗後也重讀：有些失敗代表清單其實已經變了（別處加過、逾時後伺服器做完了）", async () => {
      mockAddRepo.mockRejectedValue(new ApiError(502, "Upstream service unreachable"));
      const { actions, signalsInvalidated } = renderWithClient();

      await act(async () => {
        await actions().addRepo("o/n");
      });

      expect(signalsInvalidated()).toBe(true);
    });

    it.each([
      ["加入", "add"],
      ["取消追蹤", "remove"],
    ] as const)("%s等不到回應之後，接下來一陣子定期重讀", async (_label, kind) => {
      // 伺服器可能晚一點才做完：說明寫的是「清單接下來幾分鐘會自己更新」，要真的重讀
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const timeout = new ApiError(0, API_ERROR_MESSAGES.TIMED_OUT);
        if (kind === "add") mockAddRepo.mockRejectedValue(timeout);
        else mockUnstarRepo.mockRejectedValue(timeout);
        const { actions, signalsInvalidations } = renderWithClient();
        if (kind === "remove") act(() => actions().openRemoveConfirm(1, "o/n"));

        await act(async () => {
          if (kind === "add") await actions().addRepo("o/n");
          else await actions().confirmRemove();
        });
        const afterFailure = signalsInvalidations();
        await act(async () => {
          await vi.advanceTimersByTimeAsync(BATCH_ADD_FOLLOWUP_INTERVAL_MS);
        });

        expect(signalsInvalidations()).toBeGreaterThan(afterFailure);
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([
      ["抓取", () => mockFetchRepo, (a: ReturnType<typeof useWatchlistActions>) => a.fetchRepo(1)],
      [
        "全部重新整理",
        () => mockFetchAllRepos,
        (a: ReturnType<typeof useWatchlistActions>) => a.refreshAll(),
      ],
    ] as const)("%s失敗後也重讀：可能已經寫了一部分", async (_what, mock, run) => {
      mock().mockRejectedValue(new ApiError(500, "boom"));
      const { actions, signalsInvalidated } = renderWithClient();

      await act(async () => {
        await run(actions());
      });

      expect(signalsInvalidated()).toBe(true);
    });

    it.each([
      ["抓取", () => mockFetchRepo, (a: ReturnType<typeof useWatchlistActions>) => a.fetchRepo(1)],
      [
        "全部重新整理",
        () => mockFetchAllRepos,
        (a: ReturnType<typeof useWatchlistActions>) => a.refreshAll(),
      ],
    ] as const)("%s等不到回應之後，接下來幾分鐘定期重讀", async (_what, mock, run) => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        mock().mockRejectedValue(new ApiError(0, API_ERROR_MESSAGES.TIMED_OUT));
        const { actions, signalsInvalidations } = renderWithClient();
        await act(async () => {
          await run(actions());
        });
        const before = signalsInvalidations();

        await act(async () => {
          await vi.advanceTimersByTimeAsync(BATCH_ADD_FOLLOWUP_INTERVAL_MS);
        });

        expect(signalsInvalidations()).toBeGreaterThan(before);
      } finally {
        vi.useRealTimers();
      }
    });

    it("重新整理時本機已經沒有那一列，也重讀：卡片要馬上消失", async () => {
      mockFetchRepo.mockRejectedValue(new ApiError(404, "Repository not found"));
      const { actions, signalsInvalidated } = renderWithClient();

      await act(async () => {
        await actions().fetchRepo(1);
      });

      expect(signalsInvalidated()).toBe(true);
    });

    it("取消追蹤時本機已經沒有那一列，也重讀：卡片要馬上消失", async () => {
      mockUnstarRepo.mockRejectedValue(new ApiError(404, "Repository not found"));
      const { actions, signalsInvalidated } = renderWithClient();
      act(() => actions().openRemoveConfirm(1, "o/n"));

      await act(async () => {
        await actions().confirmRemove();
      });

      expect(signalsInvalidated()).toBe(true);
    });

    it("加入追蹤成功後", async () => {
      const { actions, signalsInvalidated } = renderWithClient();

      await act(async () => {
        await actions().addRepo("o/n");
      });

      expect(signalsInvalidated()).toBe(true);
    });

    it("invalidateRepos 連警報規則清單一起重取", () => {
      // 加入／取消追蹤、匯入、探索頁、批次操作都走這支。後端把綁在封存 repo 上的規則
      // 當成不存在：規則清單留著舊資料的話，切換、編輯、刪除那條規則都會 404
      const { actions, rulesInvalidated } = renderWithClient();

      act(() => actions().invalidateRepos());

      expect(rulesInvalidated()).toBe(true);
    });
  });

  describe("fetchRepo, refreshAll and recalculateAll failures", () => {
    const en = translations.en;

    it("explains a failed fetch in the user's words", async () => {
      mockFetchRepo.mockRejectedValue(new ApiError(502, "Upstream service unreachable"));
      const { result } = renderCtx();

      await act(async () => {
        await result.current.actions.fetchRepo(1);
      });

      expect(result.current.state.error).toEqual({
        message: `${en.watchlist.fetchFailed.notDone} ${en.failure.githubUnavailable}`,
        tone: "error",
      });
    });

    it("says GitHub cannot find the repo when fetching it", async () => {
      mockFetchRepo.mockRejectedValue(
        new ApiError(404, "Resource not found: a/gone", "GITHUB_NOT_FOUND")
      );
      const { result } = renderCtx();

      await act(async () => {
        await result.current.actions.fetchRepo(1);
      });

      expect(result.current.state.error).toEqual({
        message: en.watchlist.fetchFailed.goneFromGitHub,
        tone: "error",
      });
    });

    it.each([
      ["fetchRepo", () => mockFetchRepo, "fetchFailed"],
      ["refreshAll", () => mockFetchAllRepos, "refreshAllFailed"],
    ] as const)(
      "says it is unclear whether %s finished when there was no response, as a warning",
      async (action, mock, copy) => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
          mock().mockRejectedValue(new ApiError(0, API_ERROR_MESSAGES.TIMED_OUT));
          const { result } = renderCtx();

          await act(async () => {
            if (action === "fetchRepo") await result.current.actions.fetchRepo(1);
            else await result.current.actions.refreshAll();
          });

          // 只比 message 與 tone：refreshAll 的說明另外帶著之後怎麼確認做完了（見本檔「a write that got no response」那一組）
          expect(result.current.state.error).toMatchObject({
            message: en.watchlist[copy].timedOut,
            tone: "warning",
          });
        } finally {
          vi.useRealTimers();
        }
      }
    );

    it("explains a failed recalculation in the user's words", async () => {
      mockRecalculate.mockRejectedValue(new ApiError(500, "Internal server error"));
      const { result } = renderCtx();

      await act(async () => {
        await result.current.actions.recalculateAll();
      });

      expect(result.current.state.error).toEqual({
        message: `${en.watchlist.recalculateFailed.notDone} ${en.failure.retry}`,
        tone: "error",
      });
    });

    it("clears an earlier failure when adding starts", async () => {
      // 先失敗、再加入一個已經在清單裡的：紅色橫幅不能跟「已經在追蹤清單」的提示同時掛著
      mockFetchRepo.mockRejectedValueOnce(new ApiError(500, "boom"));
      mockAddRepo.mockReturnValueOnce(new Promise(() => {}));
      const { result } = renderCtx();
      await act(async () => {
        await result.current.actions.fetchRepo(1);
      });
      expect(result.current.state.error).not.toBeNull();

      act(() => {
        void result.current.actions.addRepo("o/n");
      });

      expect(result.current.state.error).toBeNull();
    });

    it("says the repo is already gone, without a banner, when fetching one that is no longer here", async () => {
      // 不帶 code 的 404＝本機已經沒有這一列：沒有東西可以重新整理，不要叫使用者再試一次
      mockFetchRepo.mockRejectedValue(new ApiError(404, "Repository not found"));
      const { result } = renderCtx();

      await act(async () => {
        await result.current.actions.fetchRepo(1);
      });

      expect(result.current.state.error).toBeNull();
      expect(result.current.state.loadingState.type).toBe("idle");
      const toast = (
        await screen.findByText(translations.en.watchlist.fetchFailed.alreadyGone)
      ).closest(".toast");
      expect(toast).toHaveClass("toast-info");
    });

    it("clears an earlier failure when untracking or recalculating starts", async () => {
      // 先失敗、再碰到已經不在：紅色橫幅不能跟「已經不在」的提示同時掛著
      mockRecalculate.mockRejectedValueOnce(new ApiError(500, "boom"));
      mockUnstarRepo.mockRejectedValue(new ApiError(404, "Repository not found"));
      const { result } = renderCtx();
      await act(async () => {
        await result.current.actions.recalculateAll();
      });
      expect(result.current.state.error).not.toBeNull();
      act(() => result.current.actions.openRemoveConfirm(1, "o/n"));

      await act(async () => {
        await result.current.actions.confirmRemove();
      });

      expect(result.current.state.error).toBeNull();

      mockFetchRepo.mockRejectedValueOnce(new ApiError(500, "boom"));
      await act(async () => {
        await result.current.actions.fetchRepo(1);
      });
      expect(result.current.state.error).not.toBeNull();
      let finishRecalc: () => void = () => {};
      mockRecalculate.mockReturnValueOnce(
        new Promise<void>((r) => {
          finishRecalc = r;
        })
      );
      act(() => {
        void result.current.actions.recalculateAll();
      });
      expect(result.current.state.error).toBeNull();
      await act(async () => {
        finishRecalc();
      });
    });
  });

  describe("recalculateAll keeps the recommendations on Discover in step", () => {
    const en = translations.en;

    function renderWithClient() {
      const client = createTestQueryClient();
      const invalidate = vi.spyOn(client, "invalidateQueries");
      const cancel = vi.spyOn(client, "cancelQueries");
      const Wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>
          <ToastProvider>
            <WatchlistProvider>{children}</WatchlistProvider>
          </ToastProvider>
        </QueryClientProvider>
      );
      const hook = renderHook(() => useWatchlistActions(), { wrapper: Wrapper });
      const onRecommendations = (spy: typeof invalidate | typeof cancel) => () =>
        spy.mock.calls.filter(
          (call) =>
            JSON.stringify(call[0]?.queryKey) === JSON.stringify(queryKeys.recommendations.all)
        ).length;
      return {
        actions: () => hook.result.current,
        rereads: onRecommendations(invalidate),
        cancels: onRecommendations(cancel),
      };
    }

    it("reads the recommendations again and says it is done once recalculated", async () => {
      const { actions, rereads, cancels } = renderWithClient();

      await act(async () => {
        await actions().recalculateAll();
      });

      expect(rereads()).toBe(1);
      // 先中止：還在途中的那一次是重算之前送的
      expect(cancels()).toBe(1);
      const toast = (await screen.findByText(en.watchlist.recalculateComplete)).closest(".toast");
      expect(toast).toHaveClass("toast-success");
    });

    it("keeps reading the recommendations again for a while when there was no response", async () => {
      await withFakeTimers(async () => {
        mockRecalculate.mockRejectedValue(new ApiError(0, API_ERROR_MESSAGES.TIMED_OUT));
        const { actions, rereads } = renderWithClient();

        await act(async () => {
          await actions().recalculateAll();
        });
        expect(rereads()).toBe(1);

        // 伺服器可能晚一點才算完
        await act(async () => {
          await vi.advanceTimersByTimeAsync(BATCH_ADD_FOLLOWUP_INTERVAL_MS);
        });
        expect(rereads()).toBe(2);
        expect(screen.queryByText(en.watchlist.recalculateComplete)).toBeNull();
      });
    });

    it("does not read the recommendations again when the recalculation changed nothing", async () => {
      await withFakeTimers(async () => {
        mockRecalculate.mockRejectedValue(new ApiError(500, "boom"));
        const { actions, rereads } = renderWithClient();

        await act(async () => {
          await actions().recalculateAll();
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(BATCH_ADD_FOLLOWUP_INTERVAL_MS);
        });

        expect(rereads()).toBe(0);
        expect(screen.queryByText(en.watchlist.recalculateComplete)).toBeNull();
      });
    });
  });

  describe("confirmRemove", () => {
    it("says the repo is already gone when it was removed elsewhere", async () => {
      // 不帶 GITHUB_NOT_FOUND 的 404＝本機已經沒有這一列（連按兩次、或背景同步先封存了）：結果就是使用者要的
      mockUnstarRepo.mockRejectedValue(new ApiError(404, "Repository not found"));
      const { result } = renderCtx();
      act(() => result.current.actions.openRemoveConfirm(1, "o/n"));

      await act(async () => {
        await result.current.actions.confirmRemove();
      });

      expect(result.current.state.error).toBeNull();
      expect(result.current.state.ui.removeConfirm.isOpen).toBe(false);
      expect(
        await screen.findByText(translations.en.discovery.unstarFailed.alreadyRemoved)
      ).toBeInTheDocument();
    });

    it("does not take GitHub not finding the repo for it being off the watchlist", async () => {
      // 帶 GITHUB_NOT_FOUND 的 404＝GitHub 那端找不到，本機那一列還在追蹤清單：不能說成已經不在
      mockUnstarRepo.mockRejectedValue(
        new ApiError(404, "Resource not found: a/gone", "GITHUB_NOT_FOUND")
      );
      const { result } = renderCtx();
      act(() => result.current.actions.openRemoveConfirm(1, "o/n"));

      await act(async () => {
        await result.current.actions.confirmRemove();
      });

      expect(result.current.state.error).toEqual({
        message: translations.en.discovery.unstarFailed.goneFromGitHub,
        tone: "error",
      });
      expect(
        screen.queryByText(translations.en.discovery.unstarFailed.alreadyRemoved)
      ).not.toBeInTheDocument();
    });

    it("says it is unclear whether it was untracked when there was no response", async () => {
      await withFakeTimers(async () => {
        mockUnstarRepo.mockRejectedValue(new ApiError(0, API_ERROR_MESSAGES.TIMED_OUT));
        const { result } = renderCtx();
        act(() => result.current.actions.openRemoveConfirm(1, "o/n"));

        await act(async () => {
          await result.current.actions.confirmRemove();
        });

        // 逾時不確定有沒有做完：用 warning，不用紅色的 alert
        expect(result.current.state.error).toEqual({
          message: translations.en.discovery.unstarFailed.timedOut,
          tone: "warning",
        });
      });
    });

    it("explains a failed untrack in the user's words, not the server's English", async () => {
      mockUnstarRepo.mockRejectedValue(new ApiError(502, "Upstream service unreachable"));
      const { result } = renderCtx();
      act(() => result.current.actions.openRemoveConfirm(1, "o/n"));

      await act(async () => {
        await result.current.actions.confirmRemove();
      });

      const en = translations.en;
      expect(result.current.state.error).toEqual({
        message: `${en.discovery.unstarFailed.notDone} ${en.failure.githubUnavailable}`,
        tone: "error",
      });
    });
  });
});

describe("WatchlistContext background star sync", () => {
  it("watches for star syncs that finish in the background", async () => {
    // sidecar 啟動時與 launchd 收集器的同步不會通知前端：Provider 掛著就要開始看最後同步時間
    renderCtx();

    await waitFor(() => expect(mockGetSyncStatus).toHaveBeenCalled());
  });
});

describe("WatchlistContext category filter", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("picks a category without waiting for anything", () => {
    // 分類篩選用每個 repo 自己的 category_ids（追蹤清單回傳時就帶著）：選下去就生效。另查成員的話，
    // 端點若預設只回 100 筆就會截斷，還得處理載入中先列出全部、載入失敗、換分類時的競態
    const { result } = renderCtx();

    act(() => result.current.actions.setCategory(5));

    expect(result.current.state.filters.selectedCategoryId).toBe(5);
  });
});

describe("WatchlistContext 追蹤清單讀不到時", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSyncStatus.mockResolvedValue({
      last_sync_at: null,
      running: false,
      last_snapshot_at: null,
      last_context_signal_at: null,
      last_signal_detection_at: null,
      last_triggered_alert_at: null,
      last_snapshot_cleanup_at: null,
    });
  });

  afterEach(() => {
    mockReposQueryState = null;
    mockAppStatus = { isSidecarUp: true, level: "online" };
  });

  // 追蹤清單頁在這次開 app 連上過資料引擎之後才掛上（見 App），所以這裡的「沒連上」都是連上過、後來才沒有回應
  it.each<[string, Record<string, unknown>]>([
    // 頁面說正在重新連線、給重試；當成初始化中的話一直轉圈
    ["there is no watchlist yet", { data: undefined }],
    // 已經送出的第一次讀取不會因為沒連上而中止，isLoading 照樣是 true（React Query 停用查詢、離線都不中止進行中的請求）
    [
      "the first load is still on its way",
      { data: undefined, isLoading: true, isPending: true, fetchStatus: "fetching" },
    ],
    // 清單照樣顯示，不整頁換成載入畫面
    ["the watchlist was already read", { data: [{ id: 1 }] }],
  ])("is not initializing when the engine stops responding and %s", (_name, queryState) => {
    mockAppStatus = { isSidecarUp: false, level: "sidecar-down" };
    mockReposQueryState = queryState;
    const { result } = renderHook(() => ({ state: useWatchlistState() }), { wrapper });

    expect(result.current.state.loadingState.type).toBe("idle");
    expect(result.current.state.isConnected).toBe(false);
  });

  it("reports the failed load through reposLoad, not through state.error", () => {
    // 讀不到由追蹤清單頁原地的「讀不到＋重試」說，不放進 state.error：那是操作失敗用的橫幅
    mockReposQueryState = {
      data: undefined,
      isError: true,
      errorUpdateCount: 1,
      error: new Error("HTTP 500"),
    };
    const { result } = renderHook(() => ({ state: useWatchlistState() }), { wrapper });

    expect(result.current.state.reposLoad).toMatchObject({
      ready: false,
      failed: true,
      inProgress: false,
    });
    expect(result.current.state.error).toBeNull();
  });

  it("retries by reading the watchlist again", () => {
    mockReposQueryState = { data: undefined, isError: true, errorUpdateCount: 1 };
    const { result } = renderHook(() => ({ state: useWatchlistState() }), { wrapper });

    act(() => result.current.state.reposLoad.retry());

    expect(mockRefetchRepos).toHaveBeenCalledTimes(1);
  });

  it("keeps the same state object when nothing about the load changed", () => {
    // reposLoad 每次 render 都換一個新物件的話，所有讀 state 的元件會跟著 Provider 的每次 render 重畫
    const { result, rerender } = renderHook(() => ({ state: useWatchlistState() }), { wrapper });
    const first = result.current.state;

    rerender();

    expect(result.current.state).toBe(first);
  });

  it("stays on the page while a retry of the failed watchlist load runs", () => {
    // 還沒有資料時重試一開始，查詢的 isLoading 又變回 true：當成「初始化中」的話整頁換成載入畫面，
    // 「讀不到＋重試」跟著消失
    mockReposQueryState = {
      data: undefined,
      isLoading: true,
      isPending: true,
      errorUpdateCount: 1,
      fetchStatus: "fetching",
    };
    const { result } = renderHook(() => ({ state: useWatchlistState() }), { wrapper });

    expect(result.current.state.loadingState.type).toBe("idle");
    expect(result.current.state.reposLoad).toMatchObject({ failed: true, inProgress: true });
  });

  it("counts as initializing while the very first load is running", () => {
    mockReposQueryState = {
      data: undefined,
      isLoading: true,
      isPending: true,
      fetchStatus: "fetching",
    };
    const { result } = renderHook(() => ({ state: useWatchlistState() }), { wrapper });

    expect(result.current.state.loadingState.type).toBe("initializing");
  });

  it("stays on the page when everything is refreshed during the very first load", () => {
    // 從系統匣按「Refresh All」時照樣顯示頁面，不換成整頁的載入畫面
    mockFetchAllRepos.mockReturnValueOnce(new Promise(() => {}));
    mockReposQueryState = {
      data: undefined,
      isLoading: true,
      isPending: true,
      fetchStatus: "fetching",
    };
    const { result } = renderCtx();
    expect(result.current.state.loadingState.type).toBe("initializing");

    act(() => void result.current.actions.refreshAll());

    expect(result.current.state.loadingState.type).toBe("idle");
  });

  it("does not rebuild the state when a background reload starts and nothing has failed", () => {
    // 每次背景重讀（同步、invalidate）都換一個 state 的話，四個頁面與所有 selector 會白白重畫
    const { result, rerender } = renderHook(() => ({ state: useWatchlistState() }), { wrapper });
    const first = result.current.state;

    mockReposQueryState = { fetchStatus: "fetching" };
    rerender();

    expect(result.current.state).toBe(first);
  });

  it("keeps handing out the same empty list while the watchlist has not been read", () => {
    // 讀不到清單時頁面照樣能開加入對話框。每次給新的 [] 的話，這類 UI 狀態一變，
    // 依 state.repos 的 selector（篩選、排序、可用的排序鍵）都要重算
    mockReposQueryState = { data: undefined, isError: true, errorUpdateCount: 1 };
    const { result } = renderCtx();
    const first = result.current.state;

    act(() => result.current.actions.openDialog());

    expect(result.current.state).not.toBe(first);
    expect(result.current.state.repos).toEqual([]);
    expect(result.current.state.repos).toBe(first.repos);
  });
});

describe("WatchlistContext: a write that got no response, once reading the watchlist again shows it was done", () => {
  const en = translations.en;
  const REPO = { id: 1, full_name: "o/n", last_fetched: "2026-08-15T10:00:00Z" } as RepoWithSignals;
  const OTHER = {
    id: 2,
    full_name: "o/m",
    last_fetched: "2026-08-15T10:00:00Z",
  } as RepoWithSignals;
  /** 讀到的追蹤清單（mock 的 useReposQuery 每次 render 讀它） */
  const listed = (...repos: RepoWithSignals[]) => {
    mockReposQueryState = { data: repos };
  };
  const timedOut = () => new ApiError(0, API_ERROR_MESSAGES.TIMED_OUT);

  beforeEach(() => {
    vi.clearAllMocks();
    mockUnstarRepo.mockRejectedValue(timedOut());
    mockFetchRepo.mockRejectedValue(timedOut());
    // 逾時之後會定期重讀（見 withFakeTimers）
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });
  afterEach(() => {
    mockReposQueryState = null;
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  async function untrack(result: ReturnType<typeof renderCtx>["result"], repoId: number) {
    act(() => result.current.actions.openRemoveConfirm(repoId, "o/n"));
    await act(async () => {
      await result.current.actions.confirmRemove();
    });
  }

  describe("untracking", () => {
    it("stops saying it is unclear once the repo is no longer on the watchlist", async () => {
      listed(REPO, OTHER);
      const { result, rerender } = renderCtx();
      await untrack(result, 1);
      expect(result.current.state.error?.message).toBe(en.discovery.unstarFailed.timedOut);

      listed(OTHER);
      rerender();

      expect(result.current.state.error).toBeNull();
    });

    it("keeps saying it is unclear while the repo is still on the watchlist", async () => {
      listed(REPO, OTHER);
      const { result, rerender } = renderCtx();
      await untrack(result, 1);

      listed(REPO);
      rerender();

      expect(result.current.state.error?.message).toBe(en.discovery.unstarFailed.timedOut);
    });

    it("keeps saying it is unclear when the repo was not on the watchlist when pressed", async () => {
      // 按下去時就不在：讀到不在也說明不了什麼
      listed(OTHER);
      const { result, rerender } = renderCtx();
      await untrack(result, 1);

      rerender();

      expect(result.current.state.error?.message).toBe(en.discovery.unstarFailed.timedOut);
    });

    it("does not say it is unclear again when the repo comes back on the watchlist later", async () => {
      // 從封存清單重新追蹤：同一列回來，講的還是早就做完的那一次
      listed(REPO, OTHER);
      const { result, rerender } = renderCtx();
      await untrack(result, 1);
      listed(OTHER);
      rerender();

      listed(REPO, OTHER);
      rerender();

      expect(result.current.state.error).toBeNull();
    });

    it("keeps saying it did not go through when the repo leaves the watchlist some other way", async () => {
      // 只有逾時的「不確定」會自己收掉；伺服器明確說沒做成的，清單之後怎麼變，說明都留著
      mockUnstarRepo.mockRejectedValue(new ApiError(502, "Upstream service unreachable"));
      listed(REPO, OTHER);
      const { result, rerender } = renderCtx();
      await untrack(result, 1);

      listed(OTHER);
      rerender();

      expect(result.current.state.error?.tone).toBe("error");
    });
  });

  describe("refreshing one repo", () => {
    it("stops saying it is unclear once the repo shows a newer fetch", async () => {
      listed(REPO, OTHER);
      const { result, rerender } = renderCtx();
      await act(async () => {
        await result.current.actions.fetchRepo(1);
      });
      expect(result.current.state.error?.message).toBe(en.watchlist.fetchFailed.timedOut);

      listed({ ...REPO, last_fetched: "2026-08-15T11:00:00Z" }, OTHER);
      rerender();

      expect(result.current.state.error).toBeNull();
    });

    it("keeps saying it is unclear when only another repo shows a newer fetch", async () => {
      listed(REPO, OTHER);
      const { result, rerender } = renderCtx();
      await act(async () => {
        await result.current.actions.fetchRepo(1);
      });

      listed(REPO, { ...OTHER, last_fetched: "2026-08-15T11:00:00Z" });
      rerender();

      expect(result.current.state.error?.message).toBe(en.watchlist.fetchFailed.timedOut);
    });

    it("keeps saying it is unclear once the repo has left the watchlist", async () => {
      // 沒有上次抓取時間可以比：分不出有沒有抓到
      listed(REPO, OTHER);
      const { result, rerender } = renderCtx();
      await act(async () => {
        await result.current.actions.fetchRepo(1);
      });

      listed(OTHER);
      rerender();

      expect(result.current.state.error?.message).toBe(en.watchlist.fetchFailed.timedOut);
    });

    it("keeps saying it did not go through when a background fetch updates the repo afterwards", async () => {
      mockFetchRepo.mockRejectedValue(new ApiError(500, "Internal server error"));
      listed(REPO, OTHER);
      const { result, rerender } = renderCtx();
      await act(async () => {
        await result.current.actions.fetchRepo(1);
      });

      listed({ ...REPO, last_fetched: "2026-08-15T11:00:00Z" }, OTHER);
      rerender();

      expect(result.current.state.error?.tone).toBe("error");
    });
  });

  describe("refreshing all", () => {
    beforeEach(() => {
      mockFetchAllRepos.mockRejectedValue(timedOut());
    });
    async function refreshAll(result: ReturnType<typeof renderCtx>["result"]) {
      await act(async () => {
        await result.current.actions.refreshAll();
      });
    }
    const fetchedAgain = (repo: RepoWithSignals) => ({
      ...repo,
      last_fetched: "2026-08-15T11:00:00Z",
    });

    it("stops saying it is unclear once every repo shows a newer fetch", async () => {
      // 背景抓取做完也算：畫面上的已經都是抓過的
      listed(REPO, OTHER);
      const { result, rerender } = renderCtx();
      await refreshAll(result);
      expect(result.current.state.error?.message).toBe(en.watchlist.refreshAllFailed.timedOut);

      listed(fetchedAgain(REPO), fetchedAgain(OTHER));
      rerender();

      expect(result.current.state.error).toBeNull();
    });

    it("keeps saying it is unclear while some repo has not been fetched since", async () => {
      // 抓到一半失敗、或碰到限流停下：沒抓到的那幾個時間不變
      listed(REPO, OTHER);
      const { result, rerender } = renderCtx();
      await refreshAll(result);

      listed(fetchedAgain(REPO), OTHER);
      rerender();

      expect(result.current.state.error?.message).toBe(en.watchlist.refreshAllFailed.timedOut);
    });

    it("does not wait for repos that have left the watchlist meanwhile", async () => {
      listed(REPO, OTHER);
      const { result, rerender } = renderCtx();
      await refreshAll(result);

      listed(fetchedAgain(REPO));
      rerender();

      expect(result.current.state.error).toBeNull();
    });
  });

  describe("adding from the dialog", () => {
    beforeEach(() => {
      mockAddRepo.mockRejectedValue(timedOut());
    });
    async function add(result: ReturnType<typeof renderCtx>["result"], input: string) {
      act(() => result.current.actions.openDialog());
      await act(async () => {
        await result.current.actions.addRepo(input);
      });
    }

    it("stops saying it is unclear once the repo is on the watchlist, keeping the dialog open", async () => {
      // 名稱大小寫跟輸入的不同也算（GitHub 不分大小寫）。這裡只清說明、不關對話框：
      // 輸入框還是送出的那個時，由 AddRepoDialog 的 onAddedMeanwhile 通知頁面關掉
      listed(OTHER);
      const { result, rerender } = renderCtx();
      await add(result, "O/N");
      expect(result.current.state.ui.dialog.error?.message).toBe(en.discovery.addFailed.timedOut);

      listed(REPO, OTHER);
      rerender();

      expect(result.current.state.ui.dialog).toEqual({ isOpen: true, error: null });
    });

    it("keeps saying it is unclear while the repo is not on the watchlist", async () => {
      listed(OTHER);
      const { result, rerender } = renderCtx();
      await add(result, "o/n");

      listed(OTHER);
      rerender();

      expect(result.current.state.ui.dialog.error?.message).toBe(en.discovery.addFailed.timedOut);
    });

    it("does not say it is unclear again when the repo leaves the watchlist later", async () => {
      listed(OTHER);
      const { result, rerender } = renderCtx();
      await add(result, "o/n");
      listed(REPO, OTHER);
      rerender();

      listed(OTHER);
      rerender();

      expect(result.current.state.ui.dialog.error).toBeNull();
    });

    it("keeps saying it did not go through when the repo shows up on the watchlist some other way", async () => {
      // 只有逾時的「不確定」會自己收掉；伺服器明確說沒做成的，清單之後怎麼變，說明都留著
      mockAddRepo.mockRejectedValue(new ApiError(502, "Upstream service unreachable"));
      listed(OTHER);
      const { result, rerender } = renderCtx();
      await add(result, "o/n");

      listed(REPO, OTHER);
      rerender();

      expect(result.current.state.ui.dialog.error?.tone).toBe("error");
    });

    function renderSeeing() {
      const seen: WatchlistState["dialogAddedMeanwhile"][] = [];
      const view = renderHook(
        () => {
          const state = useWatchlistState();
          seen.push(state.dialogAddedMeanwhile);
          return { actions: useWatchlistActions(), state };
        },
        { wrapper }
      );
      return { ...view, seen };
    }

    it("tells the dialog the repo got added in the render that clears the message, and only then", async () => {
      listed(OTHER);
      const { result, rerender, seen } = renderSeeing();
      await add(result, "o/n");
      expect(seen.every((said) => said === null)).toBe(true);

      listed(REPO, OTHER);
      rerender();

      expect(seen).toContain("added");
      expect(seen).not.toContain("alreadyTracked");
      expect(result.current.state.dialogAddedMeanwhile).toBeNull();
      expect(result.current.state.ui.dialog.error).toBeNull();
    });

    it("tells the dialog it was already on the watchlist when it was there before and after", async () => {
      // 伺服器有回應的話會說「已經在追蹤清單」：名稱大小寫跟清單上的不同也算
      listed(REPO, OTHER);
      const { result, seen } = renderSeeing();

      await add(result, "O/N");

      expect(seen).toContain("alreadyTracked");
      expect(seen).not.toContain("added");
      expect(result.current.state.ui.dialog.error).toBeNull();
    });

    describe("with the dialog", () => {
      // 照追蹤清單頁的方式接上真的 AddRepoDialog（頁面測試用的是假對話框）。state.dialogAddedMeanwhile 只在清掉說明之前的
      // 那一次 render 有值，對話框要在那一次就呼叫 onAddedMeanwhile；這裡把當時的值交出來，頁面照它決定說「已加入追蹤清單」還是「已經在追蹤清單」
      function DialogOnPage({
        onAddedMeanwhile,
      }: {
        onAddedMeanwhile: (said: WatchlistState["dialogAddedMeanwhile"]) => void;
      }) {
        const state = useWatchlistState();
        const actions = useWatchlistActions();
        return (
          <>
            <button onClick={actions.openDialog}>open</button>
            <AddRepoDialog
              isOpen={state.ui.dialog.isOpen}
              onClose={actions.closeDialog}
              onAdd={async (input) => {
                await actions.addRepo(input);
              }}
              isLoading={state.loadingState.type === "adding"}
              error={state.ui.dialog.error}
              addedMeanwhile={state.dialogAddedMeanwhile !== null}
              onAddedMeanwhile={() => onAddedMeanwhile(state.dialogAddedMeanwhile)}
            />
          </>
        );
      }
      function sendFromDialog() {
        const onAddedMeanwhile = vi.fn();
        const view = render(<DialogOnPage onAddedMeanwhile={onAddedMeanwhile} />, { wrapper });
        fireEvent.click(screen.getByText("open"));
        fireEvent.change(screen.getByPlaceholderText("owner/repo or GitHub URL"), {
          target: { value: "o/n" },
        });
        fireEvent.click(screen.getByText("Add"));
        return { ...view, onAddedMeanwhile };
      }

      it("gets to treat it as added once the watchlist read again shows it", async () => {
        listed(OTHER);
        const { rerender, onAddedMeanwhile } = sendFromDialog();
        await screen.findByText(en.discovery.addFailed.timedOut);

        listed(REPO, OTHER);
        rerender(<DialogOnPage onAddedMeanwhile={onAddedMeanwhile} />);

        expect(onAddedMeanwhile).toHaveBeenCalledTimes(1);
        expect(onAddedMeanwhile).toHaveBeenCalledWith("added");
      });

      it("gets to treat it as added when the watchlist read again showed it before the add gave up", async () => {
        // 加入逾時之前，清單就已經重讀到它，逾時的說明沒有機會畫出來：也要當成加入了，不能只是轉圈停掉。
        // 按下去時不在清單上，所以說加入了、不說已在追蹤
        listed(OTHER);
        mockAddRepo.mockImplementation(async () => {
          // listed() 要在第一個 await 之前：mock 的清單變了不會觸發 render，要趁逾時之前還有一次 render 時換好。
          // 太晚換的話，wasListed（按下去時在不在清單上）誤改成逾時的時候才算，這條也抓不到
          listed(REPO, OTHER);
          throw timedOut();
        });
        const { onAddedMeanwhile } = sendFromDialog();

        await waitFor(() => expect(onAddedMeanwhile).toHaveBeenCalledTimes(1));
        expect(onAddedMeanwhile).toHaveBeenCalledWith("added");
      });

      it("gets to say it was already on the watchlist when it was there before and after", async () => {
        listed(REPO, OTHER);
        const { onAddedMeanwhile } = sendFromDialog();

        await waitFor(() => expect(onAddedMeanwhile).toHaveBeenCalledTimes(1));
        expect(onAddedMeanwhile).toHaveBeenCalledWith("alreadyTracked");
      });
    });
  });
});
