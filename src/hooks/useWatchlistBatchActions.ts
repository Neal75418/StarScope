/**
 * Watchlist 批次操作：加入分類、批次刷新、批次移除。
 * 逐一操作 + 收集結果，避免 Promise.all fast-fail。
 * 刷新與移除會打 GitHub：GitHub 說限流之後，後面的不再送出（繼續送可能讓整合被封鎖），算沒有做成
 */

import { useState, useCallback } from "react";
import { addRepoToCategory, unstarRepo, fetchRepo } from "../api/client";
import { ApiError } from "../api/types";
import { ERROR_CODES } from "../constants/errorCodes";
import type { WatchlistActions } from "../contexts/watchlistReducer";
import { keepRefetchingAfterTimeout } from "../lib/react-query";
import {
  isGitHubAuthRejected,
  isGitHubQuotaExhausted,
  isGoneLocally,
  isRequestTimeout,
  isTokenUnreadable,
} from "../utils/writeFailure";

interface BatchResult {
  success: number;
  failed: number;
  total: number;
}

/** 沒做成的，照原因分開數：說明要分開講（限流之前因為別的原因沒做成的，不能一起說成配額） */
export interface BatchFailures {
  /** 等不到回應：伺服器可能做完了，不能說沒做成 */
  timedOut: number;
  /** GitHub 那端找不到（刪了、改名、設為私人）：再試也一樣 */
  goneFromGitHub: number;
  /** GitHub 說限流的那一個，加上之後沒送出的 */
  quota: number;
  /** 其餘：這一次沒做成。原因不一定一樣，錯誤本身放在 otherErrors */
  other: number;
}

interface GitHubBatchResult extends BatchResult {
  /** 做完的（含本機已經不在的），從選取拿掉；沒做成的（含限流後沒送出的）留著。success 就是它的長度 */
  doneIds: number[];
  /** GitHub 說限流之後就停止送出，後面沒有送出的也算在 failed */
  rateLimited: boolean;
  failures: BatchFailures;
  /** 算在 failures.other 的那幾個錯誤，照順序：說明要看它們是不是同一種原因（授權失效再試也不會好） */
  otherErrors: unknown[];
}

function reasonOf(err: unknown): keyof BatchFailures {
  if (isRequestTimeout(err)) return "timedOut";
  if (err instanceof ApiError && err.status === 404 && err.code === ERROR_CODES.GITHUB_NOT_FOUND) {
    return "goneFromGitHub";
  }
  if (isGitHubQuotaExhausted(err)) return "quota";
  return "other";
}

/**
 * 逐一送出會打 GitHub 的請求（重新整理、取消追蹤）。GitHub 說限流之後不再送：後面的算配額、留在選取裡。
 * 讀不到存 token 的 Keyring 之後也不再送：每送一個伺服器就再讀一次（可能各跳一次授權視窗），結果也一樣；
 * GitHub 不接受存著的 token 之後也是：後面帶的是同一個 token，一樣被拒，無效的驗證送多了 GitHub 會暫時連正確的 token 也拒絕。
 * 這兩種的後面算同一個原因、留在選取裡。
 * 本機已經沒有這一列＝不在追蹤清單上了，算完成：重新整理沒有要更新的（同單一重新整理說的已經不在），
 * 取消追蹤的結果就是使用者要的（同確認對話框的取消追蹤）；重讀之後它就不見了
 */
async function sendEach(
  ids: number[],
  send: (repoId: number) => Promise<unknown>
): Promise<GitHubBatchResult> {
  const failures: BatchFailures = { timedOut: 0, goneFromGitHub: 0, quota: 0, other: 0 };
  const otherErrors: unknown[] = [];
  const doneIds: number[] = [];
  let rateLimited = false;
  // 讀不到 Keyring、GitHub 不接受 token：停下之後，後面的都算這個錯誤
  let stoppedBy: unknown = null;

  for (const repoId of ids) {
    if (rateLimited) {
      failures.quota++;
      continue;
    }
    if (stoppedBy) {
      failures.other++;
      otherErrors.push(stoppedBy);
      continue;
    }
    try {
      await send(repoId);
      doneIds.push(repoId);
    } catch (err) {
      if (isGoneLocally(err)) {
        doneIds.push(repoId);
        continue;
      }
      const reason = reasonOf(err);
      failures[reason]++;
      // 歸到「其他」的連錯誤一起留著：說明要看它們是不是同一種原因
      if (reason === "other") otherErrors.push(err);
      if (reason === "quota") rateLimited = true;
      if (isTokenUnreadable(err) || isGitHubAuthRejected(err)) stoppedBy = err;
    }
  }
  return {
    success: doneIds.length,
    failed: ids.length - doneIds.length,
    total: ids.length,
    doneIds,
    rateLimited,
    failures,
    otherErrors,
  };
}

export function useWatchlistBatchActions(selectedIds: Set<number>, actions: WatchlistActions) {
  const [isProcessing, setIsProcessing] = useState(false);

  // 做完重讀追蹤清單；有等不到回應的話伺服器可能還在做，接下來一陣子定期重讀（同單一動作）
  const rereadAfter = useCallback(
    (failures?: BatchFailures) => {
      actions.invalidateRepos();
      if (failures && failures.timedOut > 0) keepRefetchingAfterTimeout(actions.invalidateRepos);
    },
    [actions]
  );

  const batchAddToCategory = useCallback(
    async (categoryId: number): Promise<BatchResult & { doneIds: number[] }> => {
      const ids = Array.from(selectedIds);
      if (ids.length === 0) return { success: 0, failed: 0, total: 0, doneIds: [] };

      // 先前失敗留下的橫幅講的是那一次，這一批的結果另外說（toast）
      actions.clearError();
      setIsProcessing(true);
      const doneIds: number[] = [];

      try {
        for (const repoId of ids) {
          try {
            await addRepoToCategory(categoryId, repoId);
            doneIds.push(repoId);
          } catch {
            // 沒加入的留在選取裡
          }
        }
        rereadAfter();
      } finally {
        setIsProcessing(false);
      }
      return {
        success: doneIds.length,
        failed: ids.length - doneIds.length,
        total: ids.length,
        doneIds,
      };
    },
    [selectedIds, actions, rereadAfter]
  );

  // 重新整理與取消追蹤：沒有選取的不清說明、不顯示處理中；做完重讀
  const runGitHubBatch = useCallback(
    async (send: (repoId: number) => Promise<unknown>): Promise<GitHubBatchResult> => {
      const ids = Array.from(selectedIds);
      if (ids.length === 0) return sendEach(ids, send);

      actions.clearError();
      setIsProcessing(true);
      try {
        const result = await sendEach(ids, send);
        rereadAfter(result.failures);
        return result;
      } finally {
        setIsProcessing(false);
      }
    },
    [selectedIds, actions, rereadAfter]
  );

  const batchRefresh = useCallback(() => runGitHubBatch(fetchRepo), [runGitHubBatch]);
  const batchRemove = useCallback(() => runGitHubBatch(unstarRepo), [runGitHubBatch]);

  return {
    batchAddToCategory,
    batchRefresh,
    batchRemove,
    isProcessing,
  };
}
