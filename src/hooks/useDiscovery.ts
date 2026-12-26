/**
 * 探索頁面：GitHub Repository 搜尋與篩選。
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { hashKey } from "@tanstack/react-query";
import type { SearchFilters } from "../api/client";
import type { TrendingPeriod } from "../components/discovery";
import { useDiscoverySearch } from "./useDiscoverySearch";

export type SortOption = "stars" | "forks" | "updated";

interface SearchConditions {
  keyword: string;
  period: TrendingPeriod | undefined;
  filters: SearchFilters;
}

export interface DiscoveryState extends SearchConditions {
  hasSearched: boolean;
}

const NO_CONDITIONS: SearchConditions = { keyword: "", period: undefined, filters: {} };
const INITIAL_STATE: DiscoveryState = { ...NO_CONDITIONS, hasSearched: false };

/** 比使用者選的條件，不比送出的查詢字串：期間在字串裡是日期，換了一天，同一組條件的字串就不一樣 */
const isSameSearch = (a: SearchConditions, b: SearchConditions) =>
  hashKey([a.keyword, a.period, a.filters]) === hashKey([b.keyword, b.period, b.filters]);

/** 條件換了之後等多久才送出（毫秒）：連續改好幾個條件時只搜一次 */
const SEARCH_DEBOUNCE_MS = 300;

export function useDiscovery() {
  const {
    repos,
    totalCount,
    hasMore,
    loading,
    status,
    executeSearch,
    resetSearch,
    loadMore: fetchMore,
  } = useDiscoverySearch();
  const [state, setState] = useState<DiscoveryState>(INITIAL_STATE);
  /** 最後一次送出的條件 */
  const [sent, setSent] = useState<SearchConditions>(NO_CONDITIONS);

  // 透過 ref 追蹤最新 state，避免 useCallback 的 stale closure 問題
  const stateRef = useRef(state);
  stateRef.current = state;

  const searchTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    return () => clearTimeout(searchTimerRef.current);
  }, []);

  // 搜尋一組新條件：畫面上的條件馬上換，請求延遲送出
  const search = useCallback(
    (kw: string, p: TrendingPeriod | undefined, f: SearchFilters) => {
      setState({ keyword: kw, period: p, filters: f, hasSearched: true });
      clearTimeout(searchTimerRef.current);
      searchTimerRef.current = setTimeout(() => {
        setSent({ keyword: kw, period: p, filters: f });
        void executeSearch(kw, p, f, 1);
      }, SEARCH_DEBOUNCE_MS);
    },
    [executeSearch]
  );

  // 各個 setter 共用：沒給的欄位沿用目前的值（從 stateRef 讀，避免 stale closure）
  const updateSearchParams = useCallback(
    (updates: {
      keyword?: string;
      period?: TrendingPeriod | undefined;
      filters?: SearchFilters;
    }) => {
      const cur = stateRef.current;
      const newKeyword = updates.keyword ?? cur.keyword;
      const newPeriod = "period" in updates ? updates.period : cur.period;
      const newFilters = updates.filters ?? cur.filters;
      search(newKeyword, newPeriod, newFilters);
    },
    [search]
  );

  // 設定值同時觸發搜尋
  const setKeyword = useCallback(
    (kw: string) => updateSearchParams({ keyword: kw }),
    [updateSearchParams]
  );

  const setPeriod = useCallback(
    (p: TrendingPeriod | undefined) => updateSearchParams({ period: p }),
    [updateSearchParams]
  );

  const setFilters = useCallback(
    (f: SearchFilters) => updateSearchParams({ filters: f }),
    [updateSearchParams]
  );

  const reset = useCallback(() => {
    clearTimeout(searchTimerRef.current);
    setState(INITIAL_STATE);
    setSent(NO_CONDITIONS);
    resetSearch();
  }, [resetSearch]);

  // 移除特定篩選條件的便利方法
  const removeKeyword = useCallback(() => setKeyword(""), [setKeyword]);
  const removePeriod = useCallback(() => setPeriod(undefined), [setPeriod]);
  const removeLanguage = useCallback(() => {
    setFilters({ ...stateRef.current.filters, language: undefined });
  }, [setFilters]);

  const removeTopic = useCallback(() => {
    setFilters({ ...stateRef.current.filters, topic: undefined });
  }, [setFilters]);

  const removeMinStars = useCallback(() => {
    setFilters({ ...stateRef.current.filters, minStars: undefined });
  }, [setFilters]);

  const removeMaxStars = useCallback(() => {
    setFilters({ ...stateRef.current.filters, maxStars: undefined });
  }, [setFilters]);

  const removeLicense = useCallback(() => {
    setFilters({ ...stateRef.current.filters, license: undefined });
  }, [setFilters]);

  const removeHideArchived = useCallback(() => {
    setFilters({ ...stateRef.current.filters, hideArchived: undefined });
  }, [setFilters]);

  // 用一整組條件直接搜尋，不等 debounce
  const restoreState = useCallback(
    (restored: { keyword: string; period: TrendingPeriod | undefined; filters: SearchFilters }) => {
      setState({ ...restored, hasSearched: true });
      setSent(restored);
      clearTimeout(searchTimerRef.current);
      void executeSearch(restored.keyword, restored.period, restored.filters, 1);
    },
    [executeSearch]
  );

  return {
    repos,
    totalCount,
    hasMore,
    loading,
    status,
    /** 條件換了、搜尋還沒送出（延遲送出）：repos 與 status 都還是上一組條件的 */
    searchPending: !isSameSearch(state, sent),
    keyword: state.keyword,
    period: state.period,
    filters: state.filters,
    hasSearched: state.hasSearched,
    setKeyword,
    setPeriod,
    setFilters,
    removeKeyword,
    removePeriod,
    removeLanguage,
    removeTopic,
    removeMinStars,
    removeMaxStars,
    removeLicense,
    removeHideArchived,
    reset,
    loadMore: fetchMore,
    restoreState,
  };
}
