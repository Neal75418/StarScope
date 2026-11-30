/**
 * React Query hook 用於取得 repos 列表。
 */

import { useQuery } from "@tanstack/react-query";
import { getRepos } from "../api/client";
import { queryKeys } from "../lib/react-query";
import type { RepoWithSignals } from "../api/types";

interface UseReposQueryOptions {
  /**
   * 是否啟用此查詢（預設：true）
   * 設為 false 時不會發送請求
   */
  enabled?: boolean;
}

/**
 * 使用 React Query 取得 repos 列表
 *
 * 讀取狀態用 `loadStatus(query)`（見 .claude/rules/frontend.md），不要直接看 isLoading／error：還沒有資料時一重試，
 * React Query 就把 error 清掉；sidecar 斷線時查詢暫停，isLoading 也是 false。三種狀態分開說：沒讀到也沒失敗是載入中，
 * 沒讀到就失敗說讀不到，讀到過之後重讀失敗留著舊內容、另外說沒有更新成功；寫法見 `DailyStarsChart.tsx`
 *
 * @param options - 查詢選項
 * @returns React Query 結果物件
 */
export function useReposQuery(options: UseReposQueryOptions = {}) {
  return useQuery<RepoWithSignals[], Error>({
    queryKey: queryKeys.repos.lists(),
    queryFn: async () => {
      const response = await getRepos();
      return response.repos;
    },
    enabled: options.enabled ?? true,
    // 不傳 staleTime：明確給 undefined 會蓋掉全域的 5 分鐘、變成 0（每次掛上就重讀）
  });
}
