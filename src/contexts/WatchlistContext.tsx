/**
 * Watchlist Context：集中化的狀態管理。
 *
 * 資料層由 React Query 管理（repos 快取、請求去重；讀取的重試在 apiCall，見 lib/react-query），
 * Context + useReducer 只負責 UI 狀態（dialog、filters、loadingState）；toast 交給 app 層的 ToastProvider。
 */

import {
  createContext,
  useContext,
  useReducer,
  useMemo,
  useRef,
  useCallback,
  useEffect,
  useLayoutEffect,
} from "react";
import type { ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  addRepo,
  unstarRepo,
  fetchRepo,
  fetchAllRepos,
  recalculateAllSimilarities,
  type RepoWithSignals,
} from "../api/client";
import { ApiError } from "../api/types";
import { ERROR_CODES } from "../constants/errorCodes";
import { useReposQuery } from "../hooks/useReposQuery";
import { useBackgroundStarSync } from "../hooks/useBackgroundStarSync";
import { useAppStatus } from "./AppStatusContext";
import { probeSidecarNow } from "../api/sidecarConnection";
import { listen } from "@tauri-apps/api/event";
import {
  invalidateTrackedRepos,
  keepRefetchingAfterTimeout,
  loadStatus,
  queryKeys,
  type LoadStatus,
} from "../lib/react-query";
import {
  describeWriteFailure,
  failureTone,
  isGoneLocally,
  isRequestTimeout,
} from "../utils/writeFailure";
import { useToast, type ToastMessage } from "../components/Toast";
import { parseRepoString } from "../utils/importHelpers";
import { normalizeRepoName } from "../utils/format";
import { useI18n, interpolate } from "../i18n";
import { DATA_RESET_EVENT, TAURI_EVENTS } from "../constants/events";
import {
  watchlistReducer,
  initialState,
  isNoticeSettled,
  type NoticeSettlesWhen,
  type WatchlistReducerState,
  type WatchlistActions,
  type WatchlistNotice,
} from "./watchlistReducer";

export type { LoadingState, WatchlistAction, WatchlistActions } from "./watchlistReducer";

/** Provider 給出去的狀態：reducer 管的 UI 狀態，加上從 React Query 併進來的追蹤清單與它的讀取狀態 */
export interface WatchlistState extends WatchlistReducerState {
  /** 追蹤清單（React Query 的快取）；還沒讀到時是空陣列 */
  repos: RepoWithSignals[];
  /**
   * 追蹤清單讀到了沒：頁面依它顯示「讀不到＋重試」，以及能不能說「清單是空的」。
   * 這裡的 inProgress 只代表讀不到之後的重讀；平常的背景重讀不算
   */
  reposLoad: LoadStatus;
  /**
   * 加入請求逾時之後，讀到的清單上有那個 repo 了。added：按下「新增」時它還不在清單上；alreadyTracked：那時就在了
   * （伺服器有回應時也會說已在追蹤）。只有一次 render 不是 null：逾時的說明在畫面更新之前就清掉，
   * 對話框要在那一次決定要不要當成做完了
   */
  dialogAddedMeanwhile: "added" | "alreadyTracked" | null;
}

/**
 * 還沒讀到追蹤清單時給的空清單：模組層級、參照固定。每次給新的 [] 的話，state 一換（例如開關對話框），
 * 依 state.repos 的 useMemo（篩選、排序、可用的排序鍵）都要重算
 */
const EMPTY_REPOS: RepoWithSignals[] = [];

// Context 定義

const WatchlistStateContext = createContext<WatchlistState | undefined>(undefined);

const WatchlistActionsContext = createContext<WatchlistActions | undefined>(undefined);

// 逾時時記著之後怎麼確認做完了（見 isNoticeSettled）；給 null 的是按下去時就確認不了的
function settleOnTimeout(
  err: unknown,
  notice: WatchlistNotice,
  settlesWhen: NoticeSettlesWhen | null
): WatchlistNotice {
  return isRequestTimeout(err) && settlesWhen !== null ? { ...notice, settlesWhen } : notice;
}

// Provider 元件

interface WatchlistProviderProps {
  children: ReactNode;
}

export function WatchlistProvider({ children }: WatchlistProviderProps) {
  const { t } = useI18n();
  const qc = useQueryClient();
  const [reducerState, dispatch] = useReducer(watchlistReducer, initialState);

  // ── data-reset 事件：Settings 全域重置後清除 in-memory 篩選與失敗說明 ──
  useEffect(() => {
    const handler = () => dispatch({ type: "RESET_FILTERS" });
    window.addEventListener(DATA_RESET_EVENT, handler);
    return () => window.removeEventListener(DATA_RESET_EVENT, handler);
  }, []);

  // ── 連線狀態（由 AppStatusContext 統一管理）──
  const { isSidecarUp: isConnected } = useAppStatus();

  // ── React Query：repos 資料（連線成功後才啟用）──
  const reposQuery = useReposQuery({ enabled: isConnected });

  // ── 背景工作（星標同步、抓取、HN 與新版本、訊號偵測、快照清理）有新結果時重取追蹤名單與儀表板：它們不會通知前端 ──
  useBackgroundStarSync(isConnected);

  // ── 合併 React Query 資料與 reducer UI 狀態 ──
  // 追蹤清單讀到了沒。讀不到由頁面原地的「讀不到＋重試」說，不放進 error：那是操作失敗用的橫幅。
  // 拆成三個布林值進 useMemo 的依賴——loadStatus 每次回新的物件，
  // 整個放進去的話 state 每次 render 都換，所有讀 state 的元件跟著重畫
  const {
    ready: reposReady,
    failed: reposFailed,
    inProgress: reposInProgress,
  } = loadStatus(reposQuery);
  // 「讀取進行中」只在讀不到之後才有人看（重試鈕）。沒失敗時不讓它進 state：
  // 否則每次背景重讀（同步、invalidate）一開始一結束，state 各換一次，所有讀 state 的元件白白重畫
  const reposRetrying = reposFailed && reposInProgress;
  const refetchRepos = reposQuery.refetch;
  const settledDialogError = isNoticeSettled(reducerState.ui.dialog.error, reposQuery.data)
    ? reducerState.ui.dialog.error
    : null;
  const dialogSettles = settledDialogError?.settlesWhen;
  const dialogAddedMeanwhile =
    dialogSettles?.kind !== "added" ? null : dialogSettles.wasListed ? "alreadyTracked" : "added";
  const state: WatchlistState = useMemo(() => {
    // 只有「連上了、清單第一次讀取還在跑」才算初始化中（整頁換成載入畫面）。不算的：
    // - 讀取失敗後的重試：還沒有資料時 isLoading 又是 true，整頁換掉的話頁面上的「讀不到＋重試」跟著消失
    // - 沒連上：開 app 時等連線的載入畫面由 App 顯示；之後資料引擎沒有回應時，讀到過的清單照樣顯示（全域橫幅會說），
    //   還沒讀到的顯示 ConnectionError
    // - 有動作在跑：它的進度顯示在頁面上，整頁換掉就看不到
    const isInitializing =
      isConnected &&
      reposQuery.isLoading &&
      !reposFailed &&
      !reducerState.isRefreshingAll &&
      reducerState.loadingState.type === "idle";

    return {
      ...reducerState,
      repos: reposQuery.data ?? EMPTY_REPOS,
      isConnected,
      loadingState: isInitializing ? { type: "initializing" as const } : reducerState.loadingState,
      reposLoad: {
        ready: reposReady,
        failed: reposFailed,
        inProgress: reposRetrying,
        retry: () => void refetchRepos(),
      },
      dialogAddedMeanwhile,
    };
  }, [
    reducerState,
    reposQuery.data,
    reposQuery.isLoading,
    isConnected,
    reposReady,
    reposFailed,
    reposRetrying,
    refetchRepos,
    dialogAddedMeanwhile,
  ]);

  // 逾時的說明確認做完了就清掉：在畫上去之前清；清掉之後清單再變回去（例如從封存清單重新追蹤）也不會又冒出來
  const settledError = isNoticeSettled(reducerState.error, reposQuery.data)
    ? reducerState.error
    : null;
  useLayoutEffect(() => {
    if (settledError) dispatch({ type: "SETTLE_ERROR", payload: { error: settledError } });
  }, [settledError]);
  useLayoutEffect(() => {
    if (settledDialogError) {
      dispatch({ type: "SETTLE_DIALOG_ERROR", payload: { error: settledDialogError } });
    }
  }, [settledDialogError]);

  // 用 ref 持有最新 state，讓 actions 不依賴 state 變化
  const stateRef = useRef(state);
  stateRef.current = state;

  // toast 交給 app 層的 ToastProvider 顯示：存在這裡的話只有 Watchlist 頁看得到，
  // 從 Dashboard 等頁觸發的失敗要等使用者切到 Watchlist 才冒出來。toast 的方法引用是穩定的
  const toast = useToast();
  const showToastFn = useCallback(
    (type: ToastMessage["type"], message: string) => {
      toast.addToast(type, message);
    },
    [toast]
  );

  // 顯示 state.error 的橫幅位置掛著幾個（見 registerErrorBanner）
  const errorBannersShown = useRef(0);

  // invalidate repos cache 的便利函式：分類樹、訊號、警報規則也會一起重讀（見 invalidateTrackedRepos）
  const invalidateRepos = useCallback(() => {
    invalidateTrackedRepos(qc);
  }, [qc]);

  // 探索頁的「依追蹤清單推薦」從相似度算：重算相似度做完之後重讀。理由同 invalidateTrackedRepos，先中止再失效
  const rereadRecommendations = useCallback(() => {
    void qc.cancelQueries({ queryKey: queryKeys.recommendations.all });
    void qc.invalidateQueries({ queryKey: queryKeys.recommendations.all });
  }, [qc]);

  // 寫入失敗的說明：照 describeWriteFailure（後端的原字不上畫面）；逾時不確定有沒有做完，用 warning
  const failureNotice = useCallback(
    (err: unknown, copy: Parameters<typeof describeWriteFailure>[2]): WatchlistNotice => ({
      message: describeWriteFailure(err, t, copy),
      tone: failureTone(err),
    }),
    [t]
  );

  // 改動追蹤清單的寫入失敗之後一律重讀：可能已經寫了一部分、別處改過，或逾時後伺服器做完了。
  // 逾時時畫面告訴使用者清單會自己更新，所以接下來一陣子定期重讀
  const rereadAfterFailure = useCallback(
    (err: unknown) => {
      invalidateRepos();
      if (isRequestTimeout(err)) keepRefetchingAfterTimeout(invalidateRepos);
    },
    [invalidateRepos]
  );

  // 「全部重新整理」送出了、還沒有結果
  const refreshAllRunning = useRef(false);

  // Actions - 使用 ref 讀取 state，確保 actions 引用穩定
  const actions = useMemo<WatchlistActions>(
    () => ({
      // Repo 操作 — 呼叫 API 後 invalidate React Query cache
      addRepo: async (input: string) => {
        const parsed = parseRepoString(input);
        if (!parsed) {
          return {
            success: false,
            error: t.dialog.addRepo.invalidFormat,
          };
        }

        const fullName = `${parsed.owner}/${parsed.name}`;
        // 按下「新增」時它是不是已經在清單上。是的話，逾時之後在清單上看到它要說已經在追蹤（跟伺服器有回應時一樣），
        // 不說加入了。要在送出之前算：等回應的期間清單可能重讀到它，那要當成這一次加進去的
        const wasListed = stateRef.current.repos.some(
          (repo) => normalizeRepoName(repo.full_name) === normalizeRepoName(fullName)
        );
        dispatch({ type: "ADD_REPO_START", payload: { fullName } });

        try {
          await addRepo({ owner: parsed.owner, name: parsed.name });
          dispatch({ type: "ADD_REPO_SUCCESS" });
          invalidateRepos();
          return { success: true };
        } catch (err) {
          rereadAfterFailure(err);
          // 已經在追蹤清單＝使用者要的結果已經成立：關掉對話框，由呼叫端說明，不說成沒有加入
          if (err instanceof ApiError && err.code === ERROR_CODES.ALREADY_TRACKED) {
            dispatch({ type: "ADD_REPO_SUCCESS" });
            return { success: true, alreadyTracked: true };
          }
          const error = settleOnTimeout(err, failureNotice(err, t.discovery.addFailed), {
            kind: "added",
            fullName,
            wasListed,
          });
          dispatch({ type: "ADD_REPO_FAILURE", payload: { error } });
          return { success: false, error: error.message };
        }
      },

      fetchRepo: async (repoId: number) => {
        // 按下去時的上次抓取時間：逾時之後跟重讀到的比
        const pressed = stateRef.current.repos.find((r) => r.id === repoId);
        dispatch({ type: "FETCH_REPO_START", payload: { repoId } });

        try {
          await fetchRepo(repoId);
          dispatch({ type: "FETCH_REPO_SUCCESS" });
          invalidateRepos();
        } catch (err) {
          rereadAfterFailure(err);
          // 本機已經沒有這一列（例如取消追蹤逾時之後、清單重讀之前按了它的重新整理）：沒有東西可以重新整理，
          // 重讀會讓那張卡片消失；不要叫使用者再試一次
          if (isGoneLocally(err)) {
            dispatch({ type: "FETCH_REPO_SUCCESS" });
            showToastFn("info", t.watchlist.fetchFailed.alreadyGone);
            return;
          }
          const error = settleOnTimeout(
            err,
            failureNotice(err, t.watchlist.fetchFailed),
            pressed
              ? { kind: "fetched", before: [{ repoId, lastFetched: pressed.last_fetched }] }
              : null
          );
          dispatch({
            type: "FETCH_REPO_FAILURE",
            payload: { repoId, error },
          });
        }
      },

      refreshAll: async () => {
        // 還在跑就不再送。頁面上的按鈕這時不能按，但系統匣的選單照樣會叫到這裡：再送會拿到 409，下面就收掉「重新整理中」，
        // 而第一次其實還沒做完。看 ref 不看 state：連著來的兩次之間畫面可能還沒更新
        if (refreshAllRunning.current) return;
        refreshAllRunning.current = true;

        // 按下去時每一個的上次抓取時間：逾時之後跟重讀到的比
        const before = stateRef.current.repos.map((r) => ({
          repoId: r.id,
          lastFetched: r.last_fetched,
        }));
        dispatch({ type: "REFRESH_ALL_START" });

        try {
          const result = await fetchAllRepos();
          dispatch({ type: "REFRESH_ALL_SUCCESS" });
          invalidateRepos();
          // 部分（甚至全部）失敗不能無聲：94/94 失敗時後端仍回 200，
          // 沒有這個 toast 的話畫面轉圈結束＝使用者以為資料是新的
          if (result.failed_count) {
            showToastFn(
              "error",
              interpolate(t.toast.refreshPartial, {
                ok: result.success_count ?? 0,
                failed: result.failed_count,
              })
            );
          }
        } catch (err) {
          // 409 = 後端已經在抓（背景的那一輪，或上一次按的逾時了、後端還在做）。使用者要的結果
          // 正在發生，這不是失敗——報錯會讓他再按一次，而那次同樣會撞到鎖。
          // 從儀表板按的，進行中的狀態由 diagnostics 的 fetch_in_progress 接手顯示；追蹤清單頁的按鈕直接恢復。
          if (err instanceof ApiError && err.status === 409) {
            dispatch({ type: "REFRESH_ALL_SUCCESS" });
            invalidateRepos();
            return;
          }
          // 抓到一半失敗時，前面的 repo 已經寫了快照
          rereadAfterFailure(err);
          const error = settleOnTimeout(err, failureNotice(err, t.watchlist.refreshAllFailed), {
            kind: "fetched",
            before,
          });
          dispatch({ type: "REFRESH_ALL_FAILURE", payload: { error } });
          // state.error 只有追蹤清單頁的 ErrorBanner 會顯示：從儀表板或系統匣觸發、或按了之後切到別頁時，
          // 當下的頁面要靠 toast 才看得到。追蹤清單頁開著（橫幅的位置掛著）就不再跳，免得同一句講兩次；
          // 橫幅在頁面上方，捲到下面時要捲回去才看得到
          if (errorBannersShown.current === 0) showToastFn(error.tone, error.message);
        } finally {
          refreshAllRunning.current = false;
        }
      },

      recalculateAll: async () => {
        dispatch({ type: "RECALCULATE_START" });

        try {
          await recalculateAllSimilarities();
          dispatch({ type: "RECALCULATE_SUCCESS" });
          rereadRecommendations();
          // 追蹤清單頁上看不出相似度變了：不說的話只看得到按鈕從「計算中」變回來
          showToastFn("success", t.watchlist.recalculateComplete);
        } catch (err) {
          // 相似度只在本機算、不改追蹤清單：不重讀追蹤清單。其他失敗時什麼都沒改（後端最後才一次 commit、出錯就 rollback），推薦也不用重讀；
          // 逾時時伺服器可能晚一點才算完，推薦接下來一陣子定期重讀
          if (isRequestTimeout(err)) {
            rereadRecommendations();
            keepRefetchingAfterTimeout(rereadRecommendations);
          }
          const error = failureNotice(err, t.watchlist.recalculateFailed);
          dispatch({ type: "RECALCULATE_FAILURE", payload: { error } });
        }
      },

      // UI 操作
      openDialog: () => dispatch({ type: "OPEN_DIALOG" }),
      closeDialog: () => dispatch({ type: "CLOSE_DIALOG" }),

      openRemoveConfirm: (repoId: number, repoName: string) =>
        dispatch({
          type: "OPEN_REMOVE_CONFIRM",
          payload: { repoId, repoName },
        }),

      closeRemoveConfirm: () => dispatch({ type: "CLOSE_REMOVE_CONFIRM" }),

      confirmRemove: async () => {
        const { repoId } = stateRef.current.ui.removeConfirm;
        if (repoId === null) return;
        // 按下去時就不在清單上的話，逾時之後讀到不在也說明不了什麼
        const wasListed = stateRef.current.repos.some((r) => r.id === repoId);

        dispatch({ type: "REMOVE_REPO_START", payload: { repoId } });

        try {
          await unstarRepo(repoId);
          dispatch({ type: "REMOVE_REPO_SUCCESS" });
          invalidateRepos();
          showToastFn("success", t.toast.repoRemoved);
        } catch (err) {
          rereadAfterFailure(err);
          // 它已經不在追蹤清單，結果就是使用者要的
          if (isGoneLocally(err)) {
            dispatch({ type: "REMOVE_REPO_SUCCESS" });
            showToastFn("info", t.discovery.unstarFailed.alreadyRemoved);
            return;
          }
          const error = settleOnTimeout(
            err,
            failureNotice(err, t.discovery.unstarFailed),
            wasListed ? { kind: "removed", repoId } : null
          );
          dispatch({ type: "REMOVE_REPO_FAILURE", payload: { error } });
        }
      },

      cancelRemove: () => dispatch({ type: "CLOSE_REMOVE_CONFIRM" }),

      // 篩選操作
      // 分類篩選用每個 repo 自己的 category_ids（追蹤清單回傳時就帶著），選下去就生效，不發請求
      setCategory: (categoryId: number | null) =>
        dispatch({ type: "SET_CATEGORY", payload: { categoryId } }),

      setSearchQuery: (query: string) => dispatch({ type: "SET_SEARCH_QUERY", payload: { query } }),

      // Toast 操作
      showToast: showToastFn,

      success: (message: string) => showToastFn("success", message),
      error: (message: string) => showToastFn("error", message),
      info: (message: string) => showToastFn("info", message),
      warning: (message: string) => showToastFn("warning", message),

      // 錯誤處理
      clearError: () => dispatch({ type: "CLEAR_ERROR" }),
      registerErrorBanner: () => {
        errorBannersShown.current++;
        return () => {
          errorBannersShown.current--;
        };
      },

      // 輕量同步 — 僅 invalidate React Query cache，不重抓 GitHub
      invalidateRepos,

      // 連線重試 — 立刻探測一次 sidecar。沒連上時 repos 查詢是停用的，連上之後才會自己讀
      retry: async () => {
        dispatch({ type: "CLEAR_ERROR" });
        probeSidecarNow();
        invalidateRepos();
      },
    }),
    [t, showToastFn, invalidateRepos, rereadRecommendations, failureNotice, rereadAfterFailure]
  );

  // 監聽 Tauri tray「Refresh All」事件
  useEffect(() => {
    // cleanup 是同步的，而 unlisten 要等 promise 之後才有值：effect 在
    // promise 有結果之前重跑（StrictMode 的 mount→unmount→mount 必中）時，cleanup
    // 讀到 undefined、之後的指派寫進死掉的 closure → listener 永不解除，
    // 系統匣按一次 Refresh All 會疊送多次。cancelled 旗標讓遲到的註冊自我解除。
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    listen<void>(TAURI_EVENTS.REFRESH_ALL, () => {
      void actions.refreshAll();
    })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      })
      .catch(() => {
        // 非 Tauri 環境（開發模式 / 測試），忽略
      });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [actions]);

  return (
    <WatchlistStateContext.Provider value={state}>
      <WatchlistActionsContext.Provider value={actions}>
        {children}
      </WatchlistActionsContext.Provider>
    </WatchlistStateContext.Provider>
  );
}

// 自訂 Hooks

export function useWatchlistState(): WatchlistState {
  const context = useContext(WatchlistStateContext);
  if (context === undefined) {
    throw new Error("useWatchlistState must be used within WatchlistProvider");
  }
  return context;
}

export function useWatchlistActions(): WatchlistActions {
  const context = useContext(WatchlistActionsContext);
  if (context === undefined) {
    throw new Error("useWatchlistActions must be used within WatchlistProvider");
  }
  return context;
}
