/**
 * Star 歷史回填狀態查詢與離線處理。
 * 使用 React Query 管理快取（重試交給 apiCall）。
 *
 * 連不上引擎時不拋錯，讀取的結果（讀到什麼、是不是連不上、什麼時候讀到的）整份放在查詢快取裡，離線與上次更新時間
 * 都由它推導，不放在這份 hook 的 ref 或 state：收起再打開圖表是新的一份 hook，收起前送出的讀取可能在打開之後、
 * 或收起期間才結算，那次的結果要跟著資料走才看得到。
 */

import { useCallback } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { BackfillStatus } from "../api/client";
import { getBackfillStatus, ApiError } from "../api/client";
import { useI18n } from "../i18n";
import { isEngineUnreachable } from "../utils/writeFailure";
import { logger } from "../utils/logger";
import { loadStatus as toLoadStatus, queryKeys } from "../lib/react-query";
import { BACKFILL_OFFLINE_RECHECK_MS } from "../constants/polling";

/** 一次讀取寫進快取的內容。讀不到（伺服器錯誤、逾時）不會寫進來，是查詢的 error */
interface BackfillReading {
  /** 最後讀到的狀態。null：這個 repo 沒有回填狀態（404），或還沒讀到過就連不上 */
  status: BackfillStatus | null;
  /** 這次連不上引擎：status 與 readAt 是之前讀到的 */
  offline: boolean;
  /** status 是什麼時候讀到的；還沒讀到過是 null */
  readAt: Date | null;
}

/**
 * 最後一次讀取是不是連不上引擎。伺服器錯誤與逾時（query.status 是 "error"）不算離線，說明由 statusLoad 給：
 * 那時快取裡還是更早那次的內容，offline 可能還是 true，所以要先看 query.status
 */
function endedOffline(query: { status: string; data?: BackfillReading }): boolean {
  return query.status !== "error" && query.data?.offline === true;
}

export function useBackfillStatus(repoId: number, exceedsStarLimit: boolean) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const queryKey = queryKeys.backfill.status(repoId);

  // 離線時快取裡的不是剛讀到的，重新連上與再打開時都要重讀；不指定的話在 staleTime 內它算新鮮、不重讀
  const rereadIfOffline = (q: { state: { status: string; data?: BackfillReading } }) =>
    endedOffline(q.state) ? "always" : true;

  const query = useQuery<BackfillReading, Error>({
    queryKey,
    queryFn: async () => {
      try {
        return { status: await getBackfillStatus(repoId), offline: false, readAt: new Date() };
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) {
          return { status: null, offline: false, readAt: new Date() };
        }
        // 只有連不上引擎才當成離線（保留上次的狀態、停用回填）；伺服器錯誤與逾時是讀不到，不是離線
        if (isEngineUnreachable(err)) {
          logger.warn("[BackfillStatus] 回填狀態載入時網路錯誤:", err);
          const earlier = queryClient.getQueryData<BackfillReading>(queryKey);
          return {
            status: earlier?.status ?? null,
            offline: true,
            readAt: earlier?.readAt ?? null,
          };
        }
        logger.error("[BackfillStatus] 回填狀態載入失敗:", err);
        throw err;
      }
    },
    enabled: !exceedsStarLimit,
    refetchOnReconnect: rereadIfOffline,
    refetchOnMount: rereadIfOffline,
    // 回填狀態的端點連不上、但健康檢查一直答得出來時 onlineManager 不會離線、等不到重新連上：離線時自己再看
    refetchInterval: (q) => (endedOffline(q.state) ? BACKFILL_OFFLINE_RECHECK_MS : false),
  });

  const loadStatus = useCallback(async () => {
    await queryClient.refetchQueries({ queryKey: queryKeys.backfill.status(repoId) });
  }, [queryClient, repoId]);

  const status = query.data?.status ?? null;
  const statusLoad = toLoadStatus(query);
  // 打開時的那次重讀還在路上就先不說離線：引擎多半已經恢復，說了馬上又收掉（說明是 role="alert"，會被念出來）。
  // 斷線時重讀是暫停、不是正在讀，照樣說離線；連線恢復後那次重讀才開始，這時先收起說明，又連不上就再說一次
  const isCheckingAfterOpening = query.isFetching && !query.isFetchedAfterMount;
  const isOffline = endedOffline(query) && !isCheckingAfterOpening;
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
    lastUpdated: query.data?.readAt ?? null,
    loadStatus,
    statusLoad,
  };
}
