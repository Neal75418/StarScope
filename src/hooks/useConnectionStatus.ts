/**
 * GitHub 連線狀態查詢。設定頁的診斷區塊共用同一把 key、每分鐘重讀（見 DiagnosticsSection）：
 * 畫面依讀取狀態顯示（loadStatus），不要把一次失敗轉成卡片的狀態——重讀失敗時已讀到的連線狀態要留著。
 */

import { useCallback } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { GitHubConnectionStatus } from "../api/client";
import { getGitHubConnectionStatus } from "../api/client";
import { loadStatus, queryKeys } from "../lib/react-query";
import type { LoadStatus } from "../lib/react-query";

interface UseConnectionStatusResult {
  /** 讀到的連線狀態；中斷連結成功後是 null（同未連線） */
  status: GitHubConnectionStatus | null;
  /** 讀取狀態（見 loadStatus）。中斷連結成功後設成 null 也算讀到了 */
  load: LoadStatus;
  setStatus: (status: GitHubConnectionStatus | null) => void;
  /** 重讀。結束（成功或失敗）才 resolve，不會 reject */
  refresh: () => Promise<void>;
}

export function useConnectionStatus(): UseConnectionStatusResult {
  const queryClient = useQueryClient();

  const query = useQuery<GitHubConnectionStatus | null, Error>({
    queryKey: queryKeys.connection.status(),
    queryFn: ({ signal }) => getGitHubConnectionStatus(signal),
    retry: false,
  });

  const setStatus = useCallback(
    (newStatus: GitHubConnectionStatus | null) => {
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
    setStatus,
    refresh,
  };
}
