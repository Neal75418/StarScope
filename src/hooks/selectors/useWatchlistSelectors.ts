/**
 * Watchlist Selector Hooks：從 WatchlistContext 的 state 取出頁面要用的片段（篩選排序後的清單、各種進行中旗標）。
 * 底層是 useContext：state 任何一處變了，用到這些 hook 的元件都會重新渲染；省下的只有 useMemo 包住的篩選與排序計算。
 */

import { useMemo } from "react";
import { useWatchlistState } from "../../contexts/WatchlistContext";
import type { RepoWithSignals } from "../../api/client";
import { normalizeRepoName } from "../../utils/format";
import type { WatchlistSortKey, SortDirection } from "../useWatchlistSort";
import { relativeDelta } from "../../utils/relativeDelta";

/**
 * 篩選後的 repos（套用分類篩選 + 搜尋篩選）
 * 純 selector，無副作用。分類篩選直接用每個 repo 自己的 category_ids（追蹤清單回傳時就帶著），
 * 不另查分類成員：沒有上限，選下去的那一刻就是完整結果。
 * 僅供檔內 useSortedFilteredRepos 組合使用，故不 export。
 */
function useFilteredRepos(): RepoWithSignals[] {
  const state = useWatchlistState();
  const { searchQuery, selectedCategoryId } = state.filters;

  return useMemo(() => {
    let result = state.repos;

    if (selectedCategoryId !== null) {
      result = result.filter((r) => r.category_ids.includes(selectedCategoryId));
    }

    const trimmedQuery = searchQuery.trim();
    if (trimmedQuery) {
      const lowerQuery = trimmedQuery.toLowerCase();
      result = result.filter(
        (r) =>
          normalizeRepoName(r.full_name).includes(lowerQuery) ||
          (r.description?.toLowerCase().includes(lowerQuery) ?? false) ||
          (r.language?.toLowerCase().includes(lowerQuery) ?? false)
      );
    }

    return result;
  }, [state.repos, selectedCategoryId, searchQuery]);
}

/**
 * 篩選 + 排序後的 repos。
 * 先套用 useFilteredRepos()，再按指定欄位排序。null 值永遠排最後。
 */
export function useSortedFilteredRepos(
  sortKey: WatchlistSortKey,
  sortDirection: SortDirection
): RepoWithSignals[] {
  const filtered = useFilteredRepos();

  return useMemo(() => {
    const multiplier = sortDirection === "asc" ? 1 : -1;

    return [...filtered].sort((a, b) => {
      const av = getSortValue(a, sortKey);
      const bv = getSortValue(b, sortKey);

      // null 永遠排最後
      if (av === null && bv === null) return 0;
      if (av === null) return 1;
      if (bv === null) return -1;

      if (typeof av === "string" && typeof bv === "string") {
        return multiplier * av.localeCompare(bv);
      }

      return multiplier * ((av as number) - (bv as number));
    });
  }, [filtered, sortKey, sortDirection]);
}

const ALL_SORT_KEYS: WatchlistSortKey[] = [
  "stars",
  "velocity",
  "stars_delta_7d",
  "relative_7d",
  "acceleration",
  "full_name",
  "added_at",
];

/**
 * 找出每一筆都沒有值的排序鍵。
 *
 * 按這種鍵等於沒有排序（清單變回後端給的順序：新加入的在前，升序降序都一樣），但按鈕會亮起方向箭頭，
 * 看起來像生效了。acceleration 需要 14 天前的快照，velocity 與兩種 7 天增量需要 7 天前的：
 * 例如剛裝好的資料庫，累積夠歷史之前這些鍵是空的。歷史夠了也可能空著：每一筆都算不出比例時
 * （相對增量：7 天前是零顆星；acceleration：上週星數沒變、本週有變）。
 *
 * 刻意共用 getSortValue：換一份寫法的話，「排序看到的值」和「判斷有沒有值」
 * 會各自漂移，然後某個鍵明明排得動卻被停用。
 */
export function findEmptySortKeys(repos: RepoWithSignals[]): WatchlistSortKey[] {
  if (repos.length === 0) return [];
  return ALL_SORT_KEYS.filter((key) => repos.every((repo) => getSortValue(repo, key) === null));
}

function getSortValue(repo: RepoWithSignals, key: WatchlistSortKey): string | number | null {
  switch (key) {
    case "stars":
      return repo.stars;
    case "velocity":
      return repo.velocity;
    case "stars_delta_7d":
      return repo.stars_delta_7d;
    // 這份清單從 1K 到 400K 星都有，絕對增量排出來永遠是大專案在前面。
    // 期初為零的會回 null，照既有規則排到最後
    case "relative_7d":
      return relativeDelta(repo.stars, repo.stars_delta_7d);
    case "acceleration":
      return repo.acceleration;
    case "full_name":
      return repo.full_name;
    case "added_at":
      return new Date(repo.added_at).getTime();
  }
}

/**
 * 當前正在載入的 repo ID（null 表示沒有正在載入）
 */
export function useLoadingRepo(): number | null {
  const state = useWatchlistState();
  return state.loadingState.type === "fetching" ? state.loadingState.repoId : null;
}

/**
 * 是否正在刷新全部 repos
 */
export function useIsRefreshing(): boolean {
  const state = useWatchlistState();
  return state.isRefreshingAll;
}

/**
 * 是否正在重新計算相似度
 */
export function useIsRecalculating(): boolean {
  const state = useWatchlistState();
  return state.loadingState.type === "recalculating";
}

/**
 * 是否正在初始化
 */
export function useIsInitializing(): boolean {
  const state = useWatchlistState();
  return state.loadingState.type === "initializing";
}
