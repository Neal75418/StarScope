/**
 * 追蹤中的專案有幾個還沒被版本抓取、HN 抓取、訊號偵測涵蓋。讀同步狀態（useBackgroundStarSync 每分鐘輪詢，
 * 加入專案後也會重讀），不另外打 API。
 */

import { useQuery } from "@tanstack/react-query";
import { getSyncStatus } from "../api/client";
import type { UncheckedRepos } from "../api/types";
import { queryKeys } from "../lib/react-query";

/** 同步狀態還沒讀到、讀不到或舊版 sidecar 沒回時是 null：畫面不說「沒有」，也不說「還沒檢查」 */
export function useUncheckedRepos(): UncheckedRepos | null {
  const { data } = useQuery({
    queryKey: queryKeys.repos.syncStatus(),
    queryFn: ({ signal }) => getSyncStatus(signal),
  });
  return data?.unchecked_repos ?? null;
}
