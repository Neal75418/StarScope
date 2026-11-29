/**
 * 趨勢 Repo 資料的取得與排序。
 * 使用 React Query 管理資料快取與請求去重。
 */

import { useState, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { TRENDS_DEFAULT_LIMIT } from "../constants/api";
import { getTrends } from "../api/client";
import { loadStatus, queryKeys } from "../lib/react-query";

export type { TrendingRepo } from "../api/client";
import type { TrendingRepo } from "../api/client";
export type SortOption =
  | "velocity"
  | "stars_delta_7d"
  | "stars_delta_30d"
  | "acceleration"
  | "forks_delta_7d"
  | "issues_delta_7d";

const EMPTY_TRENDS: TrendingRepo[] = [];
const EMPTY_SORTS: string[] = [];

interface UseTrendsOptions {
  refetchInterval?: number | false;
}

export function useTrends(options?: UseTrendsOptions) {
  const [sortBy, setSortBy] = useState<SortOption>("velocity");
  const [languageFilter, setLanguageFilter] = useState<string>("");
  const [minStarsFilter, setMinStarsFilter] = useState<number | null>(null);

  const query = useQuery({
    queryKey: queryKeys.trends.list({
      sortBy,
      language: languageFilter || undefined,
      minStars: minStarsFilter,
    }),
    queryFn: () =>
      getTrends({
        sortBy,
        limit: TRENDS_DEFAULT_LIMIT,
        language: languageFilter || undefined,
        minStars: minStarsFilter ?? undefined,
      }),
    refetchInterval: options?.refetchInterval ?? false,
  });
  const { data, dataUpdatedAt } = query;

  const trends = data?.repos ?? EMPTY_TRENDS;

  // 由後端算：它看得到整個 signals 表，而這裡只拿得到目前排序下的前 N 筆。是全域的值、跟篩選無關：
  // 換篩選、新結果還沒讀到時沿用上一次讀到的，停用中的排序鍵才不會在讀取中變成可按
  // （記住上一次 render 的資訊：在 render 中比對、setState，不放 effect）
  const readEmptySorts = data?.empty_sorts;
  const [knownEmptySorts, setKnownEmptySorts] = useState<string[]>(EMPTY_SORTS);
  if (readEmptySorts !== undefined && readEmptySorts !== knownEmptySorts) {
    setKnownEmptySorts(readEmptySorts);
  }
  const emptySorts = readEmptySorts ?? knownEmptySorts;

  // 從目前結果動態提取語言選項；目前選的語言一定在：新結果還沒讀到（或讀不到）時，
  // 選單才不會只剩「所有語言」、跟實際篩選對不上
  const availableLanguages = useMemo(() => {
    const langs = new Set<string>();
    for (const repo of trends) {
      if (repo.language) langs.add(repo.language);
    }
    if (languageFilter) langs.add(languageFilter);
    return [...langs].sort();
  }, [trends, languageFilter]);

  return {
    trends,
    emptySorts,
    /**
     * 讀取狀態（見 loadStatus）。換排序、語言、最低星數是新的查詢，還沒讀到時 ready 是 false：
     * 頁面只把表格區換成骨架，工具列留著（剛按的那顆按鈕與焦點才不會不見）
     */
    load: loadStatus(query),
    sortBy,
    setSortBy,
    languageFilter,
    setLanguageFilter,
    minStarsFilter,
    setMinStarsFilter,
    availableLanguages,
    dataUpdatedAt,
  };
}
