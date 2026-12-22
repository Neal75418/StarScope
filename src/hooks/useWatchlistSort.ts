/**
 * Watchlist 排序 hook：管理排序欄位與方向，localStorage 持久化。
 */

import { useCallback, useState } from "react";
import { STORAGE_KEYS } from "../constants/storage";

const SORT_KEYS = [
  "stars",
  "velocity",
  "stars_delta_7d",
  // 衍生欄位，不是 repo 上的屬性：星數增量除以期初星數
  "relative_7d",
  "acceleration",
  "full_name",
  "added_at",
] as const;

export type WatchlistSortKey = (typeof SORT_KEYS)[number];

export type SortDirection = "asc" | "desc";

interface WatchlistSortState {
  key: WatchlistSortKey;
  direction: SortDirection;
}

const DEFAULT_SORT: WatchlistSortState = {
  key: "added_at",
  direction: "desc",
};

// 從別的欄位切到這些欄位時用升序（名稱 A-Z）；其餘欄位用降序
const ASC_DEFAULT_KEYS: Set<WatchlistSortKey> = new Set(["full_name"]);

function loadSort(): WatchlistSortState {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.WATCHLIST_SORT);
    if (raw) {
      // 欄位與方向都認得才用：照不認得的欄位排，清單的順序不會動，也沒有一顆排序鈕亮著
      const saved = JSON.parse(raw) as { key?: unknown; direction?: unknown };
      const key = SORT_KEYS.find((known) => known === saved.key);
      const { direction } = saved;
      if (key && (direction === "asc" || direction === "desc")) return { key, direction };
    }
  } catch {
    // 忽略
  }
  return DEFAULT_SORT;
}

function saveSort(state: WatchlistSortState): void {
  try {
    localStorage.setItem(STORAGE_KEYS.WATCHLIST_SORT, JSON.stringify(state));
  } catch {
    // 忽略
  }
}

export function useWatchlistSort() {
  const [sort, setSortState] = useState<WatchlistSortState>(loadSort);

  const setSort = useCallback((key: WatchlistSortKey) => {
    setSortState((prev) => {
      let next: WatchlistSortState;
      if (prev.key === key) {
        // 同一欄位：切換方向
        next = { key, direction: prev.direction === "asc" ? "desc" : "asc" };
      } else {
        // 不同欄位：使用該欄位的預設方向
        next = { key, direction: ASC_DEFAULT_KEYS.has(key) ? "asc" : "desc" };
      }
      saveSort(next);
      return next;
    });
  }, []);

  const restoreSort = useCallback((key: WatchlistSortKey, direction: SortDirection) => {
    const next: WatchlistSortState = { key, direction };
    setSortState(next);
    saveSort(next);
  }, []);

  return {
    sortKey: sort.key,
    sortDirection: sort.direction,
    setSort,
    restoreSort,
  };
}
