/**
 * Star 歷史回填狀態查詢與離線處理。
 * 使用 React Query 管理快取（重試交給 apiCall）。
 *
 * queryFn 保持純函式，透過 ref 標記 fetch 結果類型，
 * 再由 useEffect 同步至 React state（避免 closure 捕獲過期 setState）。
 */

import { useState, useCallback, useRef, useEffect } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { BackfillStatus } from "../api/client";
import { getBackfillStatus, ApiError } from "../api/client";
import { useI18n } from "../i18n";
import { isEngineUnreachable } from "../utils/writeFailure";
import { logger } from "../utils/logger";
import { loadStatus as toLoadStatus, queryKeys } from "../lib/react-query";
import { BACKFILL_OFFLINE_RECHECK_MS } from "../constants/polling";

/** error：讀不到（伺服器錯誤、逾時等）——不是離線，要清掉前一次離線留下的狀態 */
type FetchOutcome = "success" | "network-fallback" | "error" | null;

export function useBackfillStatus(repoId: number, exceedsStarLimit: boolean) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [isOffline, setIsOffline] = useState(false);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);

  // 標記最近一次 fetch 結果類型（由 queryFn 設定，由 useEffect 讀取）
  const fetchOutcomeRef = useRef<FetchOutcome>(null);

  const query = useQuery<BackfillStatus | null, Error>({
    queryKey: queryKeys.backfill.status(repoId),
    queryFn: async () => {
      try {
        const result = await getBackfillStatus(repoId);
        fetchOutcomeRef.current = "success";
        return result;
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) {
          fetchOutcomeRef.current = "success";
          return null;
        }
        // 只有連不上引擎才當成離線（保留上次的狀態、停用回填）；伺服器錯誤與逾時是讀不到，不是離線
        if (isEngineUnreachable(err)) {
          logger.warn("[BackfillStatus] 回填狀態載入時網路錯誤:", err);
          fetchOutcomeRef.current = "network-fallback";
          // 不拋錯，回傳快取裡上次讀到的：收起再打開是新的一份 hook，之前讀到的只在查詢快取裡。沒讀到過是 null
          return (
            queryClient.getQueryData<BackfillStatus | null>(queryKeys.backfill.status(repoId)) ??
            null
          );
        }
        logger.error("[BackfillStatus] 回填狀態載入失敗:", err);
        fetchOutcomeRef.current = "error";
        throw err;
      }
    },
    enabled: !exceedsStarLimit,
    // 回填狀態的端點連不上、但健康檢查一直答得出來時 onlineManager 不會離線、等不到重新連上：顯示離線時自己再看
    refetchInterval: isOffline ? BACKFILL_OFFLINE_RECHECK_MS : false,
  });

  // 當 fetch 完成時，根據 outcome 同步離線 / 錯誤 / 時間戳狀態
  useEffect(() => {
    if (query.isFetching || fetchOutcomeRef.current == null) return;
    const outcome = fetchOutcomeRef.current;
    fetchOutcomeRef.current = null;

    if (outcome === "network-fallback") {
      setIsOffline(true);
      // 回傳的是上次的資料、不是讀到的：標成過期。不標的話在 staleTime 內它算新鮮：重新連上（預設只重讀過期的查詢）
      // 不重讀，回填區塊一直停在「離線」；收起期間重新連上、再打開時也不重讀，一直停在離線那次回傳的狀態
      void queryClient.invalidateQueries({
        queryKey: queryKeys.backfill.status(repoId),
        refetchType: "none",
      });
    } else if (outcome === "error") {
      // 讀不到由 statusLoad 交給 LoadError 說（附重試）；前一次離線留下的說明與停用都要清掉
      setIsOffline(false);
    } else {
      setIsOffline(false);
      setLastUpdated(new Date());
    }
  }, [query.isFetching, queryClient, repoId]);

  const loadStatus = useCallback(async () => {
    await queryClient.refetchQueries({ queryKey: queryKeys.backfill.status(repoId) });
  }, [queryClient, repoId]);

  const status = query.data ?? null;
  const statusLoad = toLoadStatus(query);
  // error 只有離線說明：讀不到狀態由呼叫端依 statusLoad 顯示 LoadError（附重試），回填動作的說明在 useBackfillAction。
  // 離線時畫面上的是上次讀到的狀態；沒讀到過（或讀到的是 404 的 null）就沒有可顯示的，不能說顯示快取資料
  let error: string | null = null;
  if (isOffline) error = status !== null ? t.starHistory.offline : t.starHistory.offlineNoStatus;

  return {
    status,
    // 還沒讀到、也沒讀失敗：等回應或等連線恢復（暫停時 isLoading 是 false，不能看它）。讀失敗後重讀不算：
    // 讀不到的說明與重試鈕要留在原處顯示重試中
    loading: !exceedsStarLimit && !statusLoad.ready && !statusLoad.failed,
    error,
    isOffline,
    lastUpdated,
    loadStatus,
    statusLoad,
  };
}
