/**
 * 批次取得一組 repo 的早期訊號，並整理出有未確認訊號的 repo（reposWithBreakouts：哪一種訊號都算，不只 breakout）。
 *
 * 這組 repo 從沒讀到過時兩份都是空的，畫面看起來跟沒有訊號一樣：呼叫端要看 load 說出來。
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
    staleTime: 2 * 60 * 1000, // 比全域的 5 分鐘短：離開頁面再回來，超過 2 分鐘就重讀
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
