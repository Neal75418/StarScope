/**
 * Watchlist Reducer：型別定義、初始狀態、純函數 reducer。
 */

import type { RepoWithSignals } from "../api/client";
import type { ToastMessage } from "../components/Toast";
import type { FailureNotice } from "../utils/writeFailure";
import { normalizeRepoName } from "../utils/format";

// 型別定義

/**
 * 逾時的說明另外記著怎麼確認伺服器後來做完了（重讀追蹤清單時比對，見 isNoticeSettled）：
 * 加入＝清單上有這個名稱（大小寫不分；wasListed 是按下去時就在清單上，伺服器有回應的話會說已在追蹤）；
 * 取消追蹤＝那個 repo 不在清單上了；重新整理（單一或全部）＝按下去時在清單上、現在還在的每一個上次抓取時間都變了（至少要還有一個在）
 */
export type NoticeSettlesWhen =
  | { kind: "added"; fullName: string; wasListed: boolean }
  | { kind: "removed"; repoId: number }
  | { kind: "fetched"; before: { repoId: number; lastFetched: string | null }[] };

/** 寫入失敗的說明。逾時（不確定有沒有做完）用 warning，其他失敗是 error */
export type WatchlistNotice = FailureNotice & { settlesWhen?: NoticeSettlesWhen };

/**
 * State Machine Pattern - 使用 Discriminated Unions 消除不可能狀態
 * 一次只記一個：後開始的蓋掉前一個的，任一個結束就回 idle。全部重新整理不在這裡（見 isRefreshingAll）
 */
export type LoadingState =
  | { type: "idle" }
  | { type: "initializing" }
  | { type: "fetching"; repoId: number }
  | { type: "adding"; fullName: string }
  | { type: "removing"; repoId: number }
  | { type: "recalculating" };

/**
 * Watchlist 的 UI 狀態（2 層嵌套）。追蹤清單本身在 React Query，由 Provider 併進 WatchlistState，reducer 不碰
 */
export interface WatchlistReducerState {
  loadingState: LoadingState;
  /**
   * 全部重新整理進行中。自己一格、不放進 loadingState：它要跑一陣子，這段期間照樣可以重新整理一張卡、加入、移除、
   * 重新計算，共用一格的話那些動作一開始或一做完，「全部重新整理」就變回可以按，再按後端回 409
   */
  isRefreshingAll: boolean;
  error: WatchlistNotice | null;
  isConnected: boolean;

  // UI 狀態
  ui: {
    dialog: {
      isOpen: boolean;
      error: WatchlistNotice | null;
    };
    removeConfirm: {
      isOpen: boolean;
      repoId: number | null;
      repoName: string;
    };
  };

  // 篩選狀態
  filters: {
    selectedCategoryId: number | null;
    searchQuery: string;
  };
}

/**
 * Reducer Actions - 使用語意化的 action types
 */
export type WatchlistAction =
  // Repo 操作（repos 資料由 React Query 管理，reducer 只追蹤 loadingState/UI）
  | { type: "ADD_REPO_START"; payload: { fullName: string } }
  | { type: "ADD_REPO_SUCCESS" }
  | { type: "ADD_REPO_FAILURE"; payload: { error: WatchlistNotice } }
  | { type: "REMOVE_REPO_START"; payload: { repoId: number } }
  | { type: "REMOVE_REPO_SUCCESS" }
  | { type: "REMOVE_REPO_FAILURE"; payload: { error: WatchlistNotice } }
  | { type: "FETCH_REPO_START"; payload: { repoId: number } }
  | { type: "FETCH_REPO_SUCCESS" }
  | { type: "FETCH_REPO_FAILURE"; payload: { repoId: number; error: WatchlistNotice } }

  // 批次操作
  | { type: "REFRESH_ALL_START" }
  | { type: "REFRESH_ALL_SUCCESS" }
  | { type: "REFRESH_ALL_FAILURE"; payload: { error: WatchlistNotice } }
  | { type: "RECALCULATE_START" }
  | { type: "RECALCULATE_SUCCESS" }
  | { type: "RECALCULATE_FAILURE"; payload: { error: WatchlistNotice } }

  // UI 操作
  | { type: "OPEN_DIALOG" }
  | { type: "CLOSE_DIALOG" }
  | {
      type: "OPEN_REMOVE_CONFIRM";
      payload: { repoId: number; repoName: string };
    }
  | { type: "CLOSE_REMOVE_CONFIRM" }

  // 篩選操作
  | { type: "SET_CATEGORY"; payload: { categoryId: number | null } }
  | { type: "SET_SEARCH_QUERY"; payload: { query: string } }

  // 錯誤處理
  | { type: "CLEAR_ERROR" }
  /** 逾時的說明確認做完了：只清這一則 */
  | { type: "SETTLE_ERROR"; payload: { error: WatchlistNotice } }
  /** 同 SETTLE_ERROR，清的是加入對話框裡的說明；這裡不關對話框（要不要關由對話框看輸入框決定，見 WatchlistState.dialogAddedMeanwhile） */
  | { type: "SETTLE_DIALOG_ERROR"; payload: { error: WatchlistNotice } }

  // 全域重置（data reset 後清除 in-memory 篩選狀態）
  | { type: "RESET_FILTERS" };

/**
 * Actions 介面 - 業務邏輯層
 */
export interface WatchlistActions {
  // Repo 操作
  /** alreadyTracked：後端說已經在追蹤清單（對話框已關，由呼叫端說明，不算失敗） */
  addRepo: (
    input: string
  ) => Promise<{ success: boolean; error?: string; alreadyTracked?: boolean }>;
  fetchRepo: (repoId: number) => Promise<void>;

  // 批次操作
  refreshAll: () => Promise<void>;
  recalculateAll: () => Promise<void>;

  // 輕量同步（僅 invalidate React Query cache + 刷新分類快照，不重抓 GitHub）
  invalidateRepos: () => void;

  // UI 操作
  openDialog: () => void;
  closeDialog: () => void;
  openRemoveConfirm: (repoId: number, repoName: string) => void;
  closeRemoveConfirm: () => void;
  confirmRemove: () => Promise<void>;
  cancelRemove: () => void;

  // 篩選操作
  setCategory: (categoryId: number | null) => void;
  setSearchQuery: (query: string) => void;

  // Toast 操作
  showToast: (type: ToastMessage["type"], message: string) => void;
  success: (message: string) => void;
  error: (message: string) => void;
  info: (message: string) => void;
  warning: (message: string) => void;

  // 錯誤處理
  clearError: () => void;
  /**
   * 追蹤清單頁顯示 state.error 的位置：掛上時登記、回傳取消登記。整次重新整理失敗時，追蹤清單頁開著就只在
   * 橫幅說（橫幅在頁面上方，捲到下面時要捲回去才看得到），沒開著的話（在別頁觸發、或之後切走了）跳 toast
   */
  registerErrorBanner: () => () => void;

  // 連線重試
  retry: () => Promise<void>;
}

// 初始狀態 & Reducer

export const initialState: WatchlistReducerState = {
  loadingState: { type: "idle" },
  isRefreshingAll: false,
  error: null,
  isConnected: false,
  ui: {
    dialog: {
      isOpen: false,
      error: null,
    },
    removeConfirm: {
      isOpen: false,
      repoId: null,
      repoName: "",
    },
  },
  filters: {
    selectedCategoryId: null,
    searchQuery: "",
  },
};

/**
 * Watchlist Reducer - 純函數，集中管理所有狀態變更
 */
export function watchlistReducer(
  state: WatchlistReducerState,
  action: WatchlistAction
): WatchlistReducerState {
  switch (action.type) {
    // 新增 Repo
    // 每個寫入開始時清掉上一次的失敗：之後結果是「已經在」「已經不在」這類不算失敗的，紅色橫幅不能還掛著
    case "ADD_REPO_START":
      return {
        ...state,
        loadingState: { type: "adding", fullName: action.payload.fullName },
        error: null,
        ui: {
          ...state.ui,
          dialog: {
            isOpen: true,
            error: null,
          },
        },
      };

    case "ADD_REPO_SUCCESS":
      return {
        ...state,
        loadingState: { type: "idle" },
        ui: {
          ...state.ui,
          dialog: {
            isOpen: false,
            error: null,
          },
        },
      };

    case "ADD_REPO_FAILURE":
      return {
        ...state,
        loadingState: { type: "idle" },
        ui: {
          ...state.ui,
          dialog: {
            ...state.ui.dialog,
            error: action.payload.error,
          },
        },
      };

    // 移除 Repo
    case "REMOVE_REPO_START":
      return {
        ...state,
        loadingState: { type: "removing", repoId: action.payload.repoId },
        error: null,
      };

    case "REMOVE_REPO_SUCCESS":
      return {
        ...state,
        loadingState: { type: "idle" },
        ui: {
          ...state.ui,
          removeConfirm: {
            isOpen: false,
            repoId: null,
            repoName: "",
          },
        },
      };

    case "REMOVE_REPO_FAILURE":
      return {
        ...state,
        loadingState: { type: "idle" },
        error: action.payload.error,
        // 對話框必須關閉：錯誤是頁面上的 ErrorBanner，而 .dialog-overlay 是
        // position:fixed inset:0，不關的話訊息被整片蓋住，看起來像什麼都沒發生。
        // 取消追蹤現在會打 GitHub，失敗是真的會發生的事。
        ui: {
          ...state.ui,
          removeConfirm: { isOpen: false, repoId: null, repoName: "" },
        },
      };

    // 刷新單一 Repo
    case "FETCH_REPO_START":
      return {
        ...state,
        loadingState: { type: "fetching", repoId: action.payload.repoId },
        error: null,
      };

    case "FETCH_REPO_SUCCESS":
      return {
        ...state,
        loadingState: { type: "idle" },
      };

    case "FETCH_REPO_FAILURE":
      return {
        ...state,
        loadingState: { type: "idle" },
        error: action.payload.error,
      };

    // 刷新全部
    case "REFRESH_ALL_START":
      return {
        ...state,
        isRefreshingAll: true,
        error: null,
      };

    case "REFRESH_ALL_SUCCESS":
      return {
        ...state,
        isRefreshingAll: false,
      };

    case "REFRESH_ALL_FAILURE":
      return {
        ...state,
        isRefreshingAll: false,
        error: action.payload.error,
      };

    // 重新計算相似度
    case "RECALCULATE_START":
      return {
        ...state,
        loadingState: { type: "recalculating" },
        error: null,
      };

    case "RECALCULATE_SUCCESS":
      return {
        ...state,
        loadingState: { type: "idle" },
      };

    case "RECALCULATE_FAILURE":
      return {
        ...state,
        loadingState: { type: "idle" },
        error: action.payload.error,
      };

    // UI 操作
    case "OPEN_DIALOG":
      return {
        ...state,
        ui: {
          ...state.ui,
          dialog: {
            isOpen: true,
            error: null,
          },
        },
      };

    case "CLOSE_DIALOG":
      return {
        ...state,
        ui: {
          ...state.ui,
          dialog: {
            isOpen: false,
            error: null,
          },
        },
      };

    case "OPEN_REMOVE_CONFIRM":
      return {
        ...state,
        ui: {
          ...state.ui,
          removeConfirm: {
            isOpen: true,
            repoId: action.payload.repoId,
            repoName: action.payload.repoName,
          },
        },
      };

    case "CLOSE_REMOVE_CONFIRM":
      return {
        ...state,
        ui: {
          ...state.ui,
          removeConfirm: {
            isOpen: false,
            repoId: null,
            repoName: "",
          },
        },
      };

    // 篩選操作
    case "SET_CATEGORY":
      return {
        ...state,
        filters: {
          ...state.filters,
          selectedCategoryId: action.payload.categoryId,
        },
      };

    case "SET_SEARCH_QUERY":
      return {
        ...state,
        filters: {
          ...state.filters,
          searchQuery: action.payload.query,
        },
      };

    // 錯誤處理
    case "CLEAR_ERROR":
      return {
        ...state,
        error: null,
      };

    // 之間換成別的說明的話，那是另一件事，不清
    case "SETTLE_ERROR":
      return state.error === action.payload.error ? { ...state, error: null } : state;

    // 只清說明、不關對話框：輸入框還是送出的那個時由頁面關掉（AddRepoDialog 的 onAddedMeanwhile）；改過輸入的，打的字留著
    case "SETTLE_DIALOG_ERROR":
      return state.ui.dialog.error === action.payload.error
        ? { ...state, ui: { ...state.ui, dialog: { ...state.ui.dialog, error: null } } }
        : state;

    // 全域重置 — data reset 後清除 in-memory 篩選與 UI 狀態
    case "RESET_FILTERS":
      return {
        ...state,
        filters: initialState.filters,
        error: null,
      };

    default:
      return state;
  }
}

/**
 * 讀到的追蹤清單看得出逾時的那次寫入要的結果已經成立了。還沒讀到清單、說明沒記怎麼確認的，都不算。
 * 重新整理看的是上次抓取時間：排程、收集器的背景抓取做完也算（畫面上的已經是抓過的），回填星數歷史不會換這個時間。
 * 按下去時讀到的值可能已經過期（上一次逾時的在重讀之前做完了），那時讀到上一次的結果也會收起來，畫面上的同樣
 * 已經是新的。一直抓不到的（例如 GitHub 上已經刪掉、還沒被同步封存）時間不會變，全部重新整理的說明就一直留著
 */
export function isNoticeSettled(
  notice: WatchlistNotice | null,
  repos: RepoWithSignals[] | undefined
): boolean {
  const settles = notice?.settlesWhen;
  if (settles === undefined || repos === undefined) return false;
  if (settles.kind === "added") {
    // 用改名前的舊名加入的話，清單上是 GitHub 上現在的名稱，比不到：確認不了，說明照舊
    const name = normalizeRepoName(settles.fullName);
    return repos.some((repo) => normalizeRepoName(repo.full_name) === name);
  }
  if (settles.kind === "removed") return !repos.some((repo) => repo.id === settles.repoId);
  // 按下去時在清單上、現在還在的每一個都抓過了。之間離開清單的不用等；一個都不在了就沒得比，分不出有沒有抓到
  const listed = new Map(repos.map((repo) => [repo.id, repo]));
  const stillListed = settles.before.filter(({ repoId }) => listed.has(repoId));
  return (
    stillListed.length > 0 &&
    stillListed.every(({ repoId, lastFetched }) => listed.get(repoId)?.last_fetched !== lastFetched)
  );
}
