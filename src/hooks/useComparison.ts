/**
 * 取得對比圖表資料的 Hook。
 */

import { useQuery } from "@tanstack/react-query";
import { getComparisonChart } from "../api/client";
import type { ComparisonChartResponse, ComparisonTimeRange } from "../api/types";
import { loadStatus, queryKeys } from "../lib/react-query";

export function useComparison(
  repoIds: number[],
  timeRange: ComparisonTimeRange = "30d",
  normalize: boolean = false
) {
  const query = useQuery<ComparisonChartResponse, Error>({
    queryKey: queryKeys.comparison.chart(repoIds, timeRange, normalize),
    queryFn: () => getComparisonChart(repoIds, timeRange, normalize),
    enabled: repoIds.length >= 2,
  });
  // 讀取狀態（見 loadStatus）：第一次讀不到時說讀不到並給重試（重試中說明與按鈕留著）；
  // 有圖之後重讀失敗保留原圖、另外說沒有更新成功。後端的原字不往外給
  return { data: query.data, load: loadStatus(query) };
}
