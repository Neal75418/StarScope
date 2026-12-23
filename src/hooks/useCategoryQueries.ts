/**
 * 分類樹的查詢。
 *
 * key 在 queryKeys.repos 底下：分類的數量不算封存的 repo，追蹤名單一變就要跟著重讀，重取 repo 清單的
 * 入口（invalidateTrackedRepos）會一起帶到。側欄、批次加入分類的選單與 Dashboard 的分類摘要共用同一份。
 * 分類的成員不另查：每個 repo 在追蹤清單裡就帶著自己的 category_ids。
 */

import { useQuery } from "@tanstack/react-query";
import { getCategoryTree } from "../api/client";
import { queryKeys } from "../lib/react-query";

export function useCategoryTreeQuery() {
  return useQuery({
    queryKey: queryKeys.repos.categoryTree(),
    queryFn: ({ signal }) => getCategoryTree(signal),
    // 背景的星標同步要等 useBackgroundStarSync 每分鐘那一次才發現：打開 Watchlist 或 Dashboard 時一律重讀，
    // 這段空檔裡的變化也看得到
    refetchOnMount: "always",
  });
}
