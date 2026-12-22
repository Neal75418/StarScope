/**
 * 熱門主題建議：讀快取 + 手動重算 + 重算期間的進度。
 *
 * 刻意不自動更新：主題趨勢以週為單位變動，每日重算多半在重算同一份答案，
 * 卻要吃掉與 feed 產生、探索搜尋共用的每分鐘 30 次搜尋配額。改由使用者
 * 看著「上次更新時間」自行決定何時按。
 *
 * 重算是一個長達一兩分鐘的單一請求，回應之前拿不到任何中間狀態，
 * 所以進度另外走一條輪詢——沒有它，等待期間對使用者就是黑箱，
 * 分不出「還在跑」與「卡住了」。
 */
import { useCallback, useLayoutEffect } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { getTrendingProgress, getTrendingTopics, refreshTrendingTopics } from "../api/client";
import { keepRefetchingAfterTimeout, loadStatus, queryKeys } from "../lib/react-query";
import { isRequestTimeout } from "../utils/writeFailure";

const PROGRESS_POLL_MS = 1500;

/** 按下重算時讀到的上次查詢時間；還沒讀到上次的結果時是 undefined */
type ComputedAtWhenPressed = string | null | undefined;

export function useTrendingTopics() {
  const queryClient = useQueryClient();

  const query = useQuery({
    queryKey: queryKeys.interests.trending(),
    queryFn: ({ signal }) => getTrendingTopics(signal),
  });

  const refreshMutation = useMutation({
    mutationFn: (_before: ComputedAtWhenPressed) => refreshTrendingTopics(),
    onSuccess: (data) => {
      // 直接寫入結果，省一次往返
      queryClient.setQueryData(queryKeys.interests.trending(), data);
    },
    // 只有算完才存結果，失敗不用重讀；逾時時伺服器可能晚一點才算完並存下，接下來一陣子定期重讀
    // （exact：不連進度那支一起重讀）
    onError: (err) => {
      if (!isRequestTimeout(err)) return;
      const reread = () =>
        void queryClient.invalidateQueries({
          queryKey: queryKeys.interests.trending(),
          exact: true,
        });
      reread();
      keepRefetchingAfterTimeout(reread);
    },
  });

  const isRefreshing = refreshMutation.isPending;

  // 只在重算進行中輪詢。gcTime 0 只在沒有元件用這個查詢時（例如離開頁面）清掉進度；
  // 留在同一頁再按一次重算，新的進度回來之前 data 還是上一輪最後讀到的
  const progressQuery = useQuery({
    queryKey: [...queryKeys.interests.trending(), "progress"],
    queryFn: ({ signal }) => getTrendingProgress(signal),
    enabled: isRefreshing,
    refetchInterval: isRefreshing ? PROGRESS_POLL_MS : false,
    gcTime: 0,
  });

  const computedAt = query.data?.computed_at;
  const refresh = useCallback(
    () => refreshMutation.mutateAsync(computedAt),
    [refreshMutation, computedAt]
  );

  // 逾時後重讀到的查詢時間跟按下去時不一樣＝伺服器後來算完存下了：「不確定有沒有做完」清掉。
  // 在畫上去之前清（不會跟新的結果一起閃一下），清掉之後查詢時間再變回去也不會又冒出來。
  // 按下去時還沒讀到上次的結果的話，分不出讀到的是不是這次算的，照舊說不確定。按下去時讀到的值可能已經過期
  // （上一次逾時的在重讀之前算完了），那時讀到上一次的結果也會收起來：畫面上的同樣已經是新的
  const before = refreshMutation.variables;
  const finishedAfterTimeout =
    isRequestTimeout(refreshMutation.error) &&
    before !== undefined &&
    query.data !== undefined &&
    query.data.computed_at !== before;
  const { reset } = refreshMutation;
  useLayoutEffect(() => {
    if (finishedAfterTimeout) reset();
  }, [finishedAfterTimeout, reset]);

  return {
    topics: query.data?.topics ?? [],
    computedAt: computedAt ?? null,
    /** 上次存下來的結果讀到了沒（重算是另一回事，看 isRefreshing／refreshError） */
    load: loadStatus(query),
    isRefreshing,
    /** 重算進行中的進度；沒在跑時為 null */
    progress: isRefreshing && progressQuery.data?.running ? progressQuery.data : null,
    refreshError: refreshMutation.error,
    refresh,
  };
}
