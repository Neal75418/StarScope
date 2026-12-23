/**
 * GitHub 連線狀態查詢。設定頁的診斷區塊共用同一把 key、每分鐘重讀（見 DiagnosticsSection）：
 * 畫面依讀取狀態顯示（loadStatus），不要把一次失敗轉成卡片的狀態——重讀失敗時已讀到的連線狀態要留著。
 */

import { useCallback, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { GitHubConnectionStatus } from "../api/client";
import { getGitHubConnectionStatus } from "../api/client";
import { loadStatus, queryKeys } from "../lib/react-query";
import type { LoadStatus } from "../lib/react-query";

interface UseConnectionStatusResult {
  /** 讀到的連線狀態。null 有兩種：中斷連結成功後（同未連線），或還沒讀到過；用 load.ready 分辨 */
  status: GitHubConnectionStatus | null;
  /** 讀取狀態（見 loadStatus）。中斷連結成功後設成 null 也算讀到了 */
  load: LoadStatus;
  /** 最近一次讀取失敗的錯誤，重讀中也留著。畫面在還沒讀到過、讀取失敗時用它說是哪一端讀不到 */
  loadError: Error | null;
  /**
   * 寫入連線狀態（連結、中斷連結成功時）。先作廢還在路上的讀取再寫：診斷區塊每分鐘重讀、按 ↻ 送出的讀取
   * 晚到的話，會把寫進去的蓋回去。寫完才 resolve，不會 reject
   */
  setStatus: (status: GitHubConnectionStatus | null) => Promise<void>;
  /** 重讀。結束（成功、失敗，或被 setStatus 作廢）才 resolve，不會 reject */
  refresh: () => Promise<void>;
}

export function useConnectionStatus(): UseConnectionStatusResult {
  const queryClient = useQueryClient();

  const query = useQuery<GitHubConnectionStatus | null, Error>({
    queryKey: queryKeys.connection.status(),
    queryFn: ({ signal }) => getGitHubConnectionStatus(signal),
  });

  // 還沒讀到過就重讀時（按重試、診斷區塊每分鐘重讀），React Query 會先把 error 清成 null：
  // 自己留著上一次的，重試中說明的原因才不會跳回通用的那一句。
  // 初始值從快取拿：離開設定頁再回來時卡片是新掛上的，第一次 render 拿到的結果已經是重讀中（error 是 null），
  // 這時快取裡還留著上一次的錯誤（重讀要到訂閱時才真的開始）
  const [lastError, setLastError] = useState<Error | null>(
    () =>
      queryClient.getQueryState<GitHubConnectionStatus | null, Error>(queryKeys.connection.status())
        ?.error ?? null
  );
  // 讀到之後不必清：有資料時畫面不看它；設定頁重設資料讓查詢回到沒讀過時，失敗次數也歸零，顯示的是檢查中
  if (query.error && query.error !== lastError) setLastError(query.error);

  const setStatus = useCallback(
    async (newStatus: GitHubConnectionStatus | null) => {
      // 要 await：讀取剛回來、還沒寫進快取的那一刻取消不了它，等取消的 promise 結束時它已經寫完，這次的寫入才蓋在後面
      await queryClient.cancelQueries({ queryKey: queryKeys.connection.status() });
      queryClient.setQueryData(queryKeys.connection.status(), newStatus);
    },
    [queryClient]
  );

  const { refetch } = query;
  const refresh = useCallback(async () => {
    await refetch();
  }, [refetch]);

  return {
    status: query.data ?? null,
    load: loadStatus(query),
    loadError: query.error ?? lastError,
    setStatus,
    refresh,
  };
}
