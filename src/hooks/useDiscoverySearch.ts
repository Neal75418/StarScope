/**
 * 探索頁面的搜尋邏輯，使用 React Query useInfiniteQuery 實現快取與分頁。
 */

import { useState, useCallback, useMemo, useRef } from "react";
import { hashKey, useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import type { SearchFilters, DiscoveryRepo } from "../api/client";
import { buildCombinedQuery, hasActiveFilters, fetchSearchResults } from "../utils/searchHelpers";
import type { SearchResult } from "../utils/searchHelpers";
import type { TrendingPeriod } from "../components/discovery";
import { useI18n } from "../i18n";
import type { TranslationKeys } from "../i18n";
import { loadStatus, queryKeys } from "../lib/react-query";
import type { LoadStatus } from "../lib/react-query";
import { describeWriteFailure, retryWontHelp } from "../utils/writeFailure";

interface SearchParams {
  query: string;
  filters: SearchFilters;
}

/** 搜尋的讀取狀態：畫面依它決定讀不到、沒有更新成功、載入更多失敗時怎麼說 */
export interface SearchStatus {
  /** 搜尋本身（第一頁；之後的重讀會重讀所有頁）。重試＝重讀 */
  load: LoadStatus;
  /** 有結果之後重讀失敗（不含載入更多）：保留結果，另外說沒有更新成功 */
  refreshFailed: boolean;
  /** 載入下一頁失敗：保留已載入的結果，說明並給重試（自動捲動不要再一直重送） */
  nextPageFailed: boolean;
  /** 載入更多的重試進行中，或在等連線恢復（斷線時讀取是暫停的） */
  nextPageInProgress: boolean;
  retryNextPage: () => void;
  /** 目前這種失敗的說明（第一頁讀不到、載入更多失敗、沒有更新成功）；沒有失敗時是 null */
  failureMessage: string | null;
  /**
   * 這種失敗給不給重試鈕：第一頁讀不到、載入更多失敗時，原因是 GitHub 不收這組條件就不給（說明叫使用者改條件，
   * 同樣的條件再試多半又被拒；要再試的話，照樣可以用同樣的條件再搜一次）。沒有更新成功的說明不說原因，照樣給
   */
  canRetry: boolean;
}

/**
 * 結果＋原因（限流、GitHub 那端、連不上資料引擎）或「請再試一次」。讀取也用寫入那支：說法的規則一樣，
 * 後端的原字不上畫面；逾時另外一句（讀取沒有「伺服器可能做完了」的問題，直接請他再試）
 */
function describeSearchFailure(
  error: unknown,
  t: TranslationKeys,
  kind: "search" | "loadMore"
): string {
  const copy =
    kind === "search"
      ? { notDone: t.discovery.error.searchFailed, timedOut: t.discovery.error.searchTimedOut }
      : { notDone: t.discovery.error.loadMoreFailed, timedOut: t.discovery.error.loadMoreTimedOut };
  return describeWriteFailure(error, t, copy);
}

type FailureKind = "search" | "refresh" | "loadMore";

/** 最後一次讀完（fetchStatus idle）時的失敗：屬於哪一組搜尋條件、哪一種、原因 */
interface SettledFailure {
  key: string;
  kind: FailureKind;
  error: unknown;
}

function searchKey(params: SearchParams | null, language: string) {
  return [
    ...queryKeys.discovery.search({
      query: params?.query ?? "",
      filters: (params?.filters ?? {}) as Record<string, unknown>,
    }),
    language,
  ];
}

function sameFailure(a: SettledFailure | null, b: SettledFailure | null): boolean {
  if (a === null || b === null) return a === b;
  return a.key === b.key && a.kind === b.kind && a.error === b.error;
}

export function useDiscoverySearch() {
  const { t, language } = useI18n();
  const queryClient = useQueryClient();

  // 驅動 query key 的搜尋參數；null = 尚未搜尋
  const [searchParams, setSearchParams] = useState<SearchParams | null>(null);
  // executeSearch 用 ref 讀目前的條件：放進依賴的話它每次都換身分（useDiscovery 整串 callback 跟著換），
  // 經過 debounce 的呼叫也會拿到舊的 closure
  const searchParamsRef = useRef(searchParams);
  searchParamsRef.current = searchParams;
  const languageRef = useRef(language);
  languageRef.current = language;

  const queryKey = useMemo(() => searchKey(searchParams, language), [searchParams, language]);
  const keyHash = hashKey(queryKey);

  const query = useInfiniteQuery<SearchResult, Error>({
    queryKey,
    queryFn: async ({ pageParam, signal }): Promise<SearchResult> => {
      if (!searchParams) throw new Error("Search params not available");
      return fetchSearchResults(
        searchParams.query,
        searchParams.filters,
        pageParam as number,
        signal
      );
    },
    getNextPageParam: (lastPage, allPages) => (lastPage.hasMore ? allPages.length + 1 : undefined),
    initialPageParam: 1,
    enabled: !!searchParams?.query.trim(),
    staleTime: 2 * 60 * 1000, // 2 分鐘內視為新鮮
  });
  const {
    data,
    error,
    isError,
    isFetching,
    isFetchingNextPage,
    hasNextPage,
    fetchNextPage,
    isFetchNextPageError,
    fetchStatus,
    refetch,
  } = query;

  // 將 infinite pages 展平為單一陣列
  const repos = useMemo<DiscoveryRepo[]>(
    () => (searchParams ? (data?.pages.flatMap((p) => p.repos) ?? []) : []),
    [data?.pages, searchParams]
  );

  // 從第一頁取得 totalCount（避免後續頁面錯誤覆蓋正確值）
  const firstPage = searchParams ? data?.pages[0] : undefined;
  const totalCount = firstPage?.totalCount ?? 0;

  // 記住畫面上這組條件最後一次讀完時是哪一種失敗（記住上一次 render 的資訊：在 render 中比對、setState，不放 effect）。
  // 讀取進行中（含斷線暫停）時沿用上一次的：否則重試中 error 被清掉、原因變成「請再試一次」；載入更多失敗之後整批重讀時，
  // isFetchNextPageError 一開始就變 false，還沒讀完就先說成重讀失敗。但只沿用這組條件的：換了條件、新的那組還在讀時
  // 就清掉，之後換回失敗過的那組時，那次讀取是使用者發起的新搜尋（見 load.failed）
  const settled: SettledFailure | null | undefined =
    fetchStatus !== "idle"
      ? undefined
      : !isError
        ? null
        : {
            key: keyHash,
            kind: isFetchNextPageError ? "loadMore" : data ? "refresh" : "search",
            error,
          };
  const [failure, setFailure] = useState<SettledFailure | null>(null);
  const nextFailure = settled !== undefined ? settled : failure?.key === keyHash ? failure : null;
  if (!sameFailure(nextFailure, failure)) {
    setFailure(nextFailure);
  }

  const { ready, inProgress } = loadStatus(query);
  // 同樣條件再搜時重試失敗的那一段（見 executeSearch）：載入更多失敗就只再要下一頁——整批重讀每一頁都要一個請求，
  // 多半又撞上同一個限流，原因也會換成「沒有更新成功」
  const retryFailedRef = useRef<() => void>(() => {});
  retryFailedRef.current =
    failure?.kind === "loadMore" ? () => void fetchNextPage() : () => void refetch();
  const status = useMemo<SearchStatus>(() => {
    const failureMessage =
      failure === null
        ? null
        : failure.kind === "loadMore"
          ? describeSearchFailure(failure.error, t, "loadMore")
          : failure.kind === "refresh"
            ? t.discovery.error.refreshFailed
            : describeSearchFailure(failure.error, t, "search");
    return {
      // 讀不到＝這組條件在這裡記到的最後一次讀完是失敗的，不看 lastLoadFailed：換回之前失敗過的條件、離開探索頁再回來搜時，
      // 快取裡那組查詢失敗過、正在重讀，但這是使用者發起的一次新搜尋，要說「搜尋中」。說成讀不到的話，React Query 已經
      // 把 error 清掉，原因只剩「請再試一次」，旁邊又是重試中
      load: { ready, failed: failure !== null, inProgress, retry: () => void refetch() },
      refreshFailed: failure?.kind === "refresh",
      nextPageFailed: failure?.kind === "loadMore",
      nextPageInProgress: failure?.kind === "loadMore" && inProgress,
      retryNextPage: () => void fetchNextPage(),
      failureMessage,
      canRetry: failure === null || failure.kind === "refresh" || !retryWontHelp(failure.error),
    };
  }, [failure, ready, inProgress, t, refetch, fetchNextPage]);

  /**
   * 觸發新搜尋（page 參數保留向後相容；page > 1 由 loadMore 處理）。
   */
  const executeSearch = useCallback(
    (
      keyword: string,
      period: TrendingPeriod | undefined,
      filters: SearchFilters,
      _page: number = 1
    ) => {
      const combined = buildCombinedQuery(keyword, period, filters.language);

      // filter-only 搜尋：query 為空但有 active filters 時，用 stars:>=0 作為最小查詢
      const effectiveQuery = combined.trim() || (hasActiveFilters(filters) ? "stars:>=0" : "");

      if (!effectiveQuery) {
        setSearchParams(null);
        return;
      }

      const next = { query: effectiveQuery, filters };
      const nextKey = searchKey(next, languageRef.current);
      // 同樣條件再搜一次：key 沒變，React Query 不會自己再讀。上次讀完是失敗的才重試失敗的那一段；還在讀
      // （重試中、斷線暫停）時不重送，否則前一個被中止，sidecar 照樣跑完，GitHub 配額花兩次。比的是 query key
      // 的 hash（跟 React Query 認同一個查詢的方式一樣，篩選的 key 順序不同也算同一組）
      const current = searchParamsRef.current;
      if (
        current !== null &&
        hashKey(searchKey(current, languageRef.current)) === hashKey(nextKey)
      ) {
        const state = queryClient.getQueryState(nextKey);
        if (state?.status === "error" && state.fetchStatus === "idle") retryFailedRef.current();
        return;
      }
      setSearchParams(next);
    },
    [queryClient]
  );
  /** 載入下一頁結果。 */
  const loadMore = useCallback(() => {
    if (hasNextPage && !isFetchingNextPage) {
      void fetchNextPage();
    }
  }, [hasNextPage, isFetchingNextPage, fetchNextPage]);

  /** 重設搜尋狀態與快取。 */
  const resetSearch = useCallback(() => {
    setSearchParams(null);
    queryClient.removeQueries({ queryKey: [...queryKeys.discovery.all, "search"] });
  }, [queryClient]);

  return {
    repos,
    totalCount,
    hasMore: hasNextPage ?? false,
    loading: isFetching,
    status,
    executeSearch,
    resetSearch,
    loadMore,
  };
}
