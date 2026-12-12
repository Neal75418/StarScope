import { describe, it, expect } from "vitest";
import {
  watchlistReducer,
  initialState,
  type WatchlistReducerState,
  type WatchlistAction,
} from "../watchlistReducer";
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
        ui: { ...initialState.ui, dialog: { isOpen: true, error: null } },
      };

      const next = watchlistReducer(state, { type: "ADD_REPO_SUCCESS" });

      expect(next.loadingState).toEqual({ type: "idle" });
      expect(next.ui.dialog.isOpen).toBe(false);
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
        ui: {
          ...initialState.ui,
          removeConfirm: { isOpen: true, repoId: 1, repoName: "facebook/react" },
        },
      };

      const next = watchlistReducer(state, { type: "REMOVE_REPO_SUCCESS" });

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
        loadingState: { type: "fetching" as const, repoId: 1 },
      };

      const next = watchlistReducer(state, { type: "FETCH_REPO_SUCCESS" });

      expect(next.loadingState).toEqual({ type: "idle" });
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
    it("REFRESH_ALL_START marks everything as refreshing and clears the last error", () => {
      const state = { ...initialState, error: { message: "old", tone: "error" as const } };
      const next = watchlistReducer(state, { type: "REFRESH_ALL_START" });
      expect(next.isRefreshingAll).toBe(true);
      expect(next.error).toBeNull();
    });

    it("REFRESH_ALL_SUCCESS stops refreshing", () => {
      const next = reduce(
        initialState,
        { type: "REFRESH_ALL_START" },
        { type: "REFRESH_ALL_SUCCESS" }
      );
      expect(next.isRefreshingAll).toBe(false);
    });

    it("REFRESH_ALL_FAILURE stops refreshing and sets error", () => {
      const error = { message: "Refresh failed", tone: "error" as const };
      const next = reduce(
        initialState,
        { type: "REFRESH_ALL_START" },
        { type: "REFRESH_ALL_FAILURE", payload: { error } }
      );
      expect(next.isRefreshingAll).toBe(false);
      expect(next.error).toEqual(error);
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

  // 全部重新整理跟別的動作可以同時在跑：誰開始、誰先結束、成功或失敗，都不能動到對方的「進行中」
  describe("refreshing everything alongside another action", () => {
    const error = { message: "failed", tone: "error" as const };
    const others: {
      name: string;
      start: WatchlistAction;
      busy: WatchlistReducerState["loadingState"];
      ends: WatchlistAction[];
    }[] = [
      {
        name: "refreshing one repository",
        start: { type: "FETCH_REPO_START", payload: { repoId: 1 } },
        busy: { type: "fetching", repoId: 1 },
        ends: [
          { type: "FETCH_REPO_SUCCESS" },
          { type: "FETCH_REPO_FAILURE", payload: { repoId: 1, error } },
        ],
      },
      {
        name: "adding a repository",
        start: { type: "ADD_REPO_START", payload: { fullName: "o/n" } },
        busy: { type: "adding", fullName: "o/n" },
        ends: [{ type: "ADD_REPO_SUCCESS" }, { type: "ADD_REPO_FAILURE", payload: { error } }],
      },
      {
        name: "removing a repository",
        start: { type: "REMOVE_REPO_START", payload: { repoId: 1 } },
        busy: { type: "removing", repoId: 1 },
        ends: [
          { type: "REMOVE_REPO_SUCCESS" },
          { type: "REMOVE_REPO_FAILURE", payload: { error } },
        ],
      },
      {
        name: "recalculating similarities",
        start: { type: "RECALCULATE_START" },
        busy: { type: "recalculating" },
        ends: [
          { type: "RECALCULATE_SUCCESS" },
          { type: "RECALCULATE_FAILURE", payload: { error } },
        ],
      },
    ];
    const pairs = others.flatMap(({ ends, ...other }) => ends.map((end) => ({ ...other, end })));

    it.each(pairs)("keeps refreshing everything through $name ($end.type)", (other) => {
      const both = reduce(initialState, { type: "REFRESH_ALL_START" }, other.start);
      expect(both).toMatchObject({ isRefreshingAll: true, loadingState: other.busy });

      expect(watchlistReducer(both, other.end)).toMatchObject({
        isRefreshingAll: true,
        loadingState: { type: "idle" },
      });
    });

    it.each(
      others.flatMap((other) =>
        [
          { type: "REFRESH_ALL_SUCCESS" as const },
          { type: "REFRESH_ALL_FAILURE" as const, payload: { error } },
        ].map((end) => ({ ...other, end }))
      )
    )("keeps $name in progress while everything is refreshed ($end.type)", (other) => {
      const both = reduce(initialState, other.start, { type: "REFRESH_ALL_START" });
      expect(both).toMatchObject({ isRefreshingAll: true, loadingState: other.busy });

      expect(watchlistReducer(both, other.end)).toMatchObject({
        isRefreshingAll: false,
        loadingState: other.busy,
      });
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
