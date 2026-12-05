import { describe, it, expect } from "vitest";
import {
  watchlistReducer,
  initialState,
  type WatchlistReducerState,
  type WatchlistAction,
} from "../watchlistReducer";
import type { RepoWithSignals } from "../../api/client";

// 輔助：建立最小 repo 物件
function makeRepo(overrides: Partial<RepoWithSignals> = {}): RepoWithSignals {
  return {
    id: 1,
    owner: "facebook",
    name: "react",
    full_name: "facebook/react",
    url: "https://github.com/facebook/react",
    description: "A JavaScript library",
    stars: 200000,
    forks: 40000,
    watchers: 6000,
    open_issues: 1000,
    created_at: "2013-05-24",
    added_at: "2024-01-01",
    updated_at: "2024-06-01",
    stars_delta_1d: 100,
    stars_delta_7d: 500,
    stars_delta_30d: 2000,
    velocity: 10.5,
    ...overrides,
  } as RepoWithSignals;
}

// 輔助：dispatch 多個 actions 取得最終狀態
function reduce(
  state: WatchlistReducerState,
  ...actions: WatchlistAction[]
): WatchlistReducerState {
  return actions.reduce((s, a) => watchlistReducer(s, a), state);
}

describe("watchlistReducer", () => {
  describe("SETTLE_ERROR", () => {
    // 逾時的說明確認做完了才清：只清同一則，之間換成別的說明的話，那是另一件事
    const unclear = { message: "unclear", tone: "warning" as const };
    const failed = { message: "failed", tone: "error" as const };

    it("clears the notice it was given", () => {
      const state = { ...initialState, error: unclear };
      expect(
        watchlistReducer(state, { type: "SETTLE_ERROR", payload: { error: unclear } }).error
      ).toBeNull();
    });

    it("leaves a different notice alone", () => {
      const state = { ...initialState, error: failed };
      expect(watchlistReducer(state, { type: "SETTLE_ERROR", payload: { error: unclear } })).toBe(
        state
      );
    });
  });

  describe("SETTLE_DIALOG_ERROR", () => {
    // 加入對話框的說明：同 SETTLE_ERROR 只清同一則，對話框照開著（輸入框裡打的字留著）
    const unclear = { message: "unclear", tone: "warning" as const };
    const failed = { message: "failed", tone: "error" as const };
    const withDialogError = (error: typeof unclear | typeof failed) => ({
      ...initialState,
      ui: { ...initialState.ui, dialog: { isOpen: true, error } },
    });

    it("clears the notice it was given and keeps the dialog open", () => {
      const next = watchlistReducer(withDialogError(unclear), {
        type: "SETTLE_DIALOG_ERROR",
        payload: { error: unclear },
      });
      expect(next.ui.dialog).toEqual({ isOpen: true, error: null });
    });

    it("leaves a different notice alone", () => {
      const state = withDialogError(failed);
      expect(
        watchlistReducer(state, { type: "SETTLE_DIALOG_ERROR", payload: { error: unclear } })
      ).toBe(state);
    });
  });

  // ==================== Repo 操作 ====================

  describe("add repo", () => {
    it("ADD_REPO_START sets loading state and opens dialog", () => {
      const next = watchlistReducer(initialState, {
        type: "ADD_REPO_START",
        payload: { fullName: "facebook/react" },
      });
      expect(next.loadingState).toEqual({ type: "adding", fullName: "facebook/react" });
      expect(next.ui.dialog.isOpen).toBe(true);
      expect(next.ui.dialog.error).toBeNull();
    });

    it("ADD_REPO_SUCCESS resets loading and closes dialog", () => {
      const state = {
        ...initialState,
        repos: [makeRepo()],
        ui: { ...initialState.ui, dialog: { isOpen: true, error: null } },
      };

      const next = watchlistReducer(state, { type: "ADD_REPO_SUCCESS" });

      expect(next.loadingState).toEqual({ type: "idle" });
      expect(next.ui.dialog.isOpen).toBe(false);
      // repos 不再由 reducer 管理（由 React Query cache invalidation 更新）
      expect(next.repos).toEqual(state.repos);
    });

    it("ADD_REPO_FAILURE sets dialog error without closing", () => {
      const state = {
        ...initialState,
        ui: { ...initialState.ui, dialog: { isOpen: true, error: null } },
      };
      const next = watchlistReducer(state, {
        type: "ADD_REPO_FAILURE",
        payload: { error: { message: "Repo not found", tone: "error" } },
      });
      expect(next.ui.dialog.isOpen).toBe(true);
      expect(next.ui.dialog.error).toEqual({ message: "Repo not found", tone: "error" });
      expect(next.loadingState).toEqual({ type: "idle" });
    });
  });

  describe("remove repo", () => {
    it("REMOVE_REPO_SUCCESS resets loading and closes confirm dialog", () => {
      const state = {
        ...initialState,
        repos: [makeRepo({ id: 1 }), makeRepo({ id: 2, full_name: "vercel/next.js" })],
        ui: {
          ...initialState.ui,
          removeConfirm: { isOpen: true, repoId: 1, repoName: "facebook/react" },
        },
      };

      const next = watchlistReducer(state, { type: "REMOVE_REPO_SUCCESS" });

      // repos 不再由 reducer 過濾（由 React Query cache invalidation 更新）
      expect(next.repos).toEqual(state.repos);
      expect(next.ui.removeConfirm.isOpen).toBe(false);
      expect(next.ui.removeConfirm.repoId).toBeNull();
    });

    it("REMOVE_REPO_FAILURE sets top-level error", () => {
      const next = watchlistReducer(initialState, {
        type: "REMOVE_REPO_FAILURE",
        payload: { error: { message: "Delete failed", tone: "error" } },
      });
      expect(next.error).toEqual({ message: "Delete failed", tone: "error" });
    });

    it("REMOVE_REPO_FAILURE closes the dialog so the error is visible", () => {
      // 錯誤是渲染在頁面上的 ErrorBanner，而 .dialog-overlay 是 position:fixed inset:0
      // ——對話框不關的話，訊息會被整片蓋住，畫面看起來像什麼都沒發生。
      // 取消追蹤現在會打 GitHub，失敗是真的會發生的事。
      const open = {
        ...initialState,
        ui: {
          ...initialState.ui,
          removeConfirm: { isOpen: true, repoId: 7, repoName: "a/one" },
        },
      };

      const next = watchlistReducer(open, {
        type: "REMOVE_REPO_FAILURE",
        payload: { error: { message: "GitHub API error", tone: "error" } },
      });

      expect(next.ui.removeConfirm.isOpen).toBe(false);
      expect(next.error).toEqual({ message: "GitHub API error", tone: "error" });
    });
  });

  describe("fetch repo", () => {
    it("FETCH_REPO_SUCCESS resets loading to idle", () => {
      const state = {
        ...initialState,
        repos: [makeRepo({ id: 1, stars: 100 })],
        loadingState: { type: "fetching" as const, repoId: 1 },
      };

      const next = watchlistReducer(state, { type: "FETCH_REPO_SUCCESS" });

      expect(next.loadingState).toEqual({ type: "idle" });
      // repos 不再由 reducer 更新（由 React Query cache invalidation 更新）
    });

    it("FETCH_REPO_FAILURE sets error", () => {
      const next = watchlistReducer(initialState, {
        type: "FETCH_REPO_FAILURE",
        payload: { repoId: 1, error: { message: "Fetch error", tone: "error" } },
      });
      expect(next.error).toEqual({ message: "Fetch error", tone: "error" });
    });
  });

  // ==================== 批次操作 ====================

  describe("batch operations", () => {
    it("REFRESH_ALL_START sets refreshing with repo IDs", () => {
      const next = watchlistReducer(initialState, {
        type: "REFRESH_ALL_START",
        payload: { repoIds: [1, 2, 3] },
      });
      expect(next.loadingState).toEqual({ type: "refreshing", repoIds: [1, 2, 3] });
      expect(next.error).toBeNull();
    });

    it("REFRESH_ALL_SUCCESS resets loading to idle", () => {
      const state = {
        ...initialState,
        repos: [makeRepo({ id: 1 })],
        loadingState: { type: "refreshing" as const, repoIds: [1] },
      };

      const next = watchlistReducer(state, { type: "REFRESH_ALL_SUCCESS" });

      expect(next.loadingState).toEqual({ type: "idle" });
      // repos 不再由 reducer 替換（由 React Query cache invalidation 更新）
    });

    it("RECALCULATE_START/SUCCESS cycle", () => {
      const s1 = watchlistReducer(initialState, { type: "RECALCULATE_START" });
      expect(s1.loadingState).toEqual({ type: "recalculating" });

      const s2 = watchlistReducer(s1, { type: "RECALCULATE_SUCCESS" });
      expect(s2.loadingState).toEqual({ type: "idle" });
    });

    it("RECALCULATE_FAILURE sets error", () => {
      const next = watchlistReducer(initialState, {
        type: "RECALCULATE_FAILURE",
        payload: { error: { message: "Calc failed", tone: "error" } },
      });
      expect(next.error).toEqual({ message: "Calc failed", tone: "error" });
    });
  });

  // ==================== UI 操作 ====================

  describe("UI operations", () => {
    it("OPEN_DIALOG / CLOSE_DIALOG toggles dialog state", () => {
      const opened = watchlistReducer(initialState, { type: "OPEN_DIALOG" });
      expect(opened.ui.dialog.isOpen).toBe(true);

      const closed = watchlistReducer(opened, { type: "CLOSE_DIALOG" });
      expect(closed.ui.dialog.isOpen).toBe(false);
      expect(closed.ui.dialog.error).toBeNull();
    });

    it("OPEN_REMOVE_CONFIRM / CLOSE_REMOVE_CONFIRM toggles confirm state", () => {
      const opened = watchlistReducer(initialState, {
        type: "OPEN_REMOVE_CONFIRM",
        payload: { repoId: 42, repoName: "test/repo" },
      });
      expect(opened.ui.removeConfirm).toEqual({
        isOpen: true,
        repoId: 42,
        repoName: "test/repo",
      });

      const closed = watchlistReducer(opened, { type: "CLOSE_REMOVE_CONFIRM" });
      expect(closed.ui.removeConfirm.isOpen).toBe(false);
      expect(closed.ui.removeConfirm.repoId).toBeNull();
    });
  });

  // ==================== 篩選操作 ====================

  describe("filter operations", () => {
    it("SET_CATEGORY updates selectedCategoryId", () => {
      const next = watchlistReducer(initialState, {
        type: "SET_CATEGORY",
        payload: { categoryId: 5 },
      });
      expect(next.filters.selectedCategoryId).toBe(5);
    });

    it("SET_CATEGORY with null clears the selection", () => {
      const state = {
        ...initialState,
        filters: { ...initialState.filters, selectedCategoryId: 5 },
      };
      const next = watchlistReducer(state, {
        type: "SET_CATEGORY",
        payload: { categoryId: null },
      });
      expect(next.filters.selectedCategoryId).toBeNull();
    });

    it("SET_SEARCH_QUERY updates searchQuery", () => {
      const next = watchlistReducer(initialState, {
        type: "SET_SEARCH_QUERY",
        payload: { query: "react" },
      });
      expect(next.filters.searchQuery).toBe("react");
    });
  });

  // ==================== 錯誤處理 ====================

  describe("error handling", () => {
    it("CLEAR_ERROR clears top-level error", () => {
      const state = {
        ...initialState,
        error: { message: "Something went wrong", tone: "error" as const },
      };
      const next = watchlistReducer(state, { type: "CLEAR_ERROR" });
      expect(next.error).toBeNull();
    });
  });

  // ==================== 邊界情境 ====================

  describe("edge cases", () => {
    it("unknown action returns same state", () => {
      const next = watchlistReducer(initialState, {
        type: "UNKNOWN",
      } as unknown as WatchlistAction);
      expect(next).toBe(initialState);
    });

    it("multiple actions compose correctly", () => {
      const result = reduce(
        initialState,
        { type: "SET_SEARCH_QUERY", payload: { query: "react" } },
        { type: "SET_CATEGORY", payload: { categoryId: 3 } }
      );
      expect(result.filters.searchQuery).toBe("react");
      expect(result.filters.selectedCategoryId).toBe(3);
    });

    it("RESET_FILTERS clears filters and error to initial state", () => {
      const stateWithFilters: WatchlistReducerState = {
        ...initialState,
        filters: {
          selectedCategoryId: 5,
          searchQuery: "react",
        },
        error: { message: "some error", tone: "error" as const },
      };
      const result = watchlistReducer(stateWithFilters, { type: "RESET_FILTERS" });
      expect(result.filters).toEqual(initialState.filters);
      expect(result.error).toBeNull();
    });
  });
});
