/**
 * 追蹤清單上的卡片自己讀的徽章與訊號數，有沒有讀不到的。
 *
 * 平常由父層的批次供資料；批次失敗時卡片改走自己讀（見 useRepoCardData）。那時讀不到的卡片看起來就是
 * 「沒有徽章、沒有訊號」，跟真的沒有分不出來。批次失敗通常整批一起壞，每張卡各說一次會洗版，
 * 所以合起來在清單上方說一次、給一個重試。
 *
 * 只看畫面上的卡片正在用的：卸載的卡片不在畫面上；批次接手時卡片的查詢停用，畫面上等的是批次的資料。
 * HN 討論面板讀不到時面板自己會說，不算進來。
 *
 * 呼叫端傳進批次的兩個狀態（useWindowedBatchRepoData 的 batchOwnsData 與 loading），讓說明不會一下消失一下出現
 * （消失的那一刻焦點會掉、清單跟著上下跳）：
 * - 批次一送出就接手（batchOwnsData 變回 true、卡片的查詢停用），但它回來之前卡片上還是沒有徽章：
 *   接手的那批在途時留著上一次的說明、顯示重試中。批次成功就收起。只看「任何一批在途」不行：
 *   被取代的舊批次不中止，它還在途、最新那批已經失敗時，卡片早就自己讀完了
 * - 批次放棄（batchOwnsData 變回 false）的那一次 render，卡片的查詢還沒在 effect 裡改回啟用：
 *   這時看有沒有觀察者，不看有沒有啟用
 */

import { useCallback, useState, useSyncExternalStore } from "react";
import { notifyManager, useQueryClient } from "@tanstack/react-query";
import type { Query } from "@tanstack/react-query";
import { lastLoadFailed, loadInProgress, queryKeys } from "../lib/react-query";

export interface RepoCardLoadProblems {
  /** 有卡片的徽章或訊號數讀不到（最近一次有結果的讀取失敗了，見 lastLoadFailed） */
  failed: boolean;
  /** 讀不到的那幾張都讀到過：畫面上的是之前讀到的。有一張從沒讀到過就是 false */
  showingEarlier: boolean;
  /** 讀不到的那幾張都在重讀（或等連線恢復） */
  inProgress: boolean;
  /** 只重讀讀不到的那幾張 */
  retry: () => void;
}

const CARD_DATA = new Set(["badges", "signals"]);

function isFailedCardRead(query: Query, batchGaveUp: boolean): boolean {
  const [scope, kind] = query.queryKey;
  if (scope !== queryKeys.repoCard.all[0] || !CARD_DATA.has(String(kind))) return false;
  const onScreen = query.isActive() || (batchGaveUp && query.getObserversCount() > 0);
  if (!onScreen) return false;
  return lastLoadFailed({
    isError: query.state.status === "error",
    isPending: query.state.status === "pending",
    errorUpdateCount: query.state.errorUpdateCount,
  });
}

export interface CardBatchState {
  /** 批次還是這些卡片的資料來源（useWindowedBatchRepoData 的 batchOwnsData） */
  batchOwnsData: boolean;
  /** 有批次在途（useWindowedBatchRepoData 的 loading；被取代的舊批次也算） */
  batchLoading: boolean;
}

export function useRepoCardLoadProblems(
  { batchOwnsData, batchLoading }: CardBatchState = { batchOwnsData: false, batchLoading: false }
): RepoCardLoadProblems {
  const batchGaveUp = !batchOwnsData;
  const batchInFlight = batchOwnsData && batchLoading;
  const queryClient = useQueryClient();
  const cache = queryClient.getQueryCache();

  // 快照用字串：useSyncExternalStore 比的是同一個值，每次算出新物件會一直重新渲染。
  // 通知照 react-query 自己的 useIsFetching 包 batchCalls（延到同一批快取事件之後才通知）
  const snapshot = useSyncExternalStore(
    useCallback((onChange) => cache.subscribe(notifyManager.batchCalls(onChange)), [cache]),
    () => {
      const failed = cache.getAll().filter((q) => isFailedCardRead(q, batchGaveUp));
      if (failed.length === 0) return "";
      const showingEarlier = failed.every((q) => q.state.data !== undefined);
      // 有觀察者但還沒啟用的（批次剛放棄，卡片的查詢還沒在 effect 裡改回啟用）一改回啟用就會重讀：算重試中，
      // 不然按鈕在這一次 render 會從「重試中」閃回「重試」
      const inProgress = failed.every(
        (q) => loadInProgress({ fetchStatus: q.state.fetchStatus }) || !q.isActive()
      );
      return `failed|${showingEarlier ? "earlier" : "missing"}|${inProgress ? "busy" : "idle"}`;
    }
  );

  const retry = useCallback(() => {
    void queryClient.refetchQueries({ predicate: (q) => isFailedCardRead(q, batchGaveUp) });
  }, [queryClient, batchGaveUp]);

  // 批次在途時留著上一次的說明（見檔頭）；不在途時記下這次的，下次批次送出時用
  const [lastShown, setLastShown] = useState(snapshot);
  if (!batchInFlight && lastShown !== snapshot) setLastShown(snapshot);
  const shown =
    batchInFlight && snapshot === "" && lastShown !== ""
      ? lastShown.replace(/\|(busy|idle)$/, "|busy")
      : snapshot;

  const [state, earlier, busy] = shown.split("|");
  return {
    failed: state === "failed",
    showingEarlier: earlier === "earlier",
    inProgress: busy === "busy",
    retry,
  };
}
