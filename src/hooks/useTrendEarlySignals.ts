/**
 * 批次取得趨勢 repo 的 Early Signal，並衍生出 breakout repo Set。
 *
 * 讀不到時 reposWithBreakouts 是空的，跟「沒有突破」一樣：呼叫端要看 load 說出來（徽章與篩選鈕不會出現）。
 */

import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { getRepoSignalsBatch } from "../api/client";
import { loadStatus, queryKeys } from "../lib/react-query";
import type { EarlySignal } from "../api/types";

/**
 * @param repoIds - Repo ID 陣列，順序不拘（排序後才當 queryKey）。queryKey 依內容雜湊，
 *   每次 render 傳新的陣列也不會重抓；呼叫端用 `useMemo` 穩定這個陣列，只省下這裡重新排序的那一次。
 */
export function useTrendEarlySignals(repoIds: number[]) {
  const stableKey = useMemo(() => [...repoIds].sort((a, b) => a - b), [repoIds]);

  const query = useQuery({
    queryKey: queryKeys.signals.batch(stableKey),
    queryFn: () => getRepoSignalsBatch(stableKey),
    enabled: stableKey.length > 0,
    staleTime: 2 * 60 * 1000, // 2 min — 訊號不常更新，避免過度 fetch
  });

  const data = query.data;
  const { signalsByRepoId, reposWithBreakouts } = useMemo(() => {
    if (!data) {
      return {
        signalsByRepoId: {} as Record<number, EarlySignal[]>,
        reposWithBreakouts: new Set<number>(),
      };
    }
    const byId: Record<number, EarlySignal[]> = {};
    const withBreakouts = new Set<number>();
    for (const [key, response] of Object.entries(data)) {
      if (response.signals.length === 0) continue;
      const id = Number(key);
      byId[id] = response.signals;
      if (response.signals.some((s) => !s.acknowledged)) {
        withBreakouts.add(id);
      }
    }
    return { signalsByRepoId: byId, reposWithBreakouts: withBreakouts };
  }, [data]);

  return { signalsByRepoId, load: loadStatus(query), reposWithBreakouts };
}
