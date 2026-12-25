/**
 * 搜尋與探索功能的輔助函式。
 */

import type { TrendingPeriod } from "../components/discovery";
import type { SearchFilters, DiscoveryRepo } from "../api/client";
import { searchRepos } from "../api/client";
import { DISCOVERY_PERIOD_DAYS, DISCOVERY_PERIOD_MIN_STARS } from "../constants/api";

export interface SearchResult {
  repos: DiscoveryRepo[];
  totalCount: number;
  hasMore: boolean;
}

/**
 * 讀一頁搜尋結果。失敗時照常丟出（不包成一頁空的結果）：React Query 才知道這次是失敗，
 * 不會當成成功的一頁快取起來，畫面也才能說讀不到並給重試
 */
export async function fetchSearchResults(
  query: string,
  filters: SearchFilters,
  page: number,
  signal?: AbortSignal
): Promise<SearchResult> {
  signal?.throwIfAborted();
  const result = await searchRepos(query, filters, page, signal);
  signal?.throwIfAborted();
  return {
    repos: result.repos,
    totalCount: result.total_count,
    hasMore: result.has_more,
  };
}

/**
 * 這段期間從哪一天開始（YYYY-MM-DD），給 GitHub 搜尋的 created:> 用。用 UTC 日期：GitHub 照 UTC 解讀，
 * 用本機日期的話，台灣早上 8 點前「今日」會查不到東西
 */
export function getStartDateForPeriod(period: TrendingPeriod): string {
  const now = new Date();
  now.setDate(now.getDate() - DISCOVERY_PERIOD_DAYS[period]);
  return now.toISOString().split("T")[0];
}

/** 這段期間的最低星數，給 GitHub 搜尋的 stars:>= 用 */
export function getMinStarsForPeriod(period: TrendingPeriod): number {
  return DISCOVERY_PERIOD_MIN_STARS[period];
}

/** 組出 GitHub 搜尋字串：關鍵字、期間（建立日期與最低星數）、程式語言，沒給的不放 */
export function buildCombinedQuery(
  keyword: string,
  period: TrendingPeriod | undefined,
  language: string | undefined
): string {
  const parts: string[] = [];

  if (keyword.trim()) {
    parts.push(keyword.trim());
  }

  if (period) {
    const dateStr = getStartDateForPeriod(period);
    const minStars = getMinStarsForPeriod(period);
    parts.push(`created:>${dateStr}`);
    parts.push(`stars:>=${minStars}`);
  }

  if (language) {
    parts.push(`language:${language}`);
  }

  return parts.join(" ");
}

/**
 * 判斷 filters 中是否有任何有效的篩選條件。
 * 排除 language（已在 query 中）和 sort/order（僅影響排序，不構成搜尋條件）。
 */
export function hasActiveFilters(filters: SearchFilters): boolean {
  return !!(
    filters.topic ||
    filters.minStars != null ||
    filters.maxStars != null ||
    filters.license ||
    filters.hideArchived
  );
}
