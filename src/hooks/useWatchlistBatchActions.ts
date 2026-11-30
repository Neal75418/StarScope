/**
 * Watchlist 批次操作：加入分類、批次刷新、批次移除。
 * 逐一操作 + 收集結果，避免 Promise.all fast-fail。
 * 刷新與移除會打 GitHub：GitHub 說限流之後，後面的不再送出（繼續送可能讓整合被封鎖），算沒有做成
 */

import { useState, useCallback } from "react";
import { addRepoToCategory, unstarRepo, fetchRepo } from "../api/client";
import type { WatchlistActions } from "../contexts/watchlistReducer";
import { isGitHubQuotaExhausted, isGoneLocally } from "../utils/writeFailure";

interface BatchResult {
  success: number;
  failed: number;
  total: number;
}

interface GitHubBatchResult extends BatchResult {
  /** GitHub 說限流之後就停止送出，後面沒有送出的也算在 failed */
  rateLimited: boolean;
}

export function useWatchlistBatchActions(selectedIds: Set<number>, actions: WatchlistActions) {
  const [isProcessing, setIsProcessing] = useState(false);

  const batchAddToCategory = useCallback(
    async (categoryId: number): Promise<BatchResult & { failedIds: number[] }> => {
      const ids = Array.from(selectedIds);
      if (ids.length === 0) return { success: 0, failed: 0, total: 0, failedIds: [] };

      setIsProcessing(true);
      let success = 0;
      let failed = 0;
      const failedIds: number[] = [];

      try {
        for (const repoId of ids) {
          try {
            await addRepoToCategory(categoryId, repoId);
            success++;
          } catch {
            failed++;
            failedIds.push(repoId);
          }
        }
        actions.invalidateRepos();
      } finally {
        setIsProcessing(false);
      }
      return { success, failed, total: ids.length, failedIds };
    },
    [selectedIds, actions]
  );

  const batchRefresh = useCallback(async (): Promise<GitHubBatchResult> => {
    const ids = Array.from(selectedIds);
    if (ids.length === 0) return { success: 0, failed: 0, total: 0, rateLimited: false };

    setIsProcessing(true);
    let success = 0;
    let failed = 0;
    let rateLimited = false;

    try {
      for (const repoId of ids) {
        if (rateLimited) {
          failed++;
          continue;
        }
        try {
          await fetchRepo(repoId);
          success++;
        } catch (err) {
          failed++;
          if (isGitHubQuotaExhausted(err)) rateLimited = true;
        }
      }
      actions.invalidateRepos();
    } finally {
      setIsProcessing(false);
    }
    return { success, failed, total: ids.length, rateLimited };
  }, [selectedIds, actions]);

  const batchRemove = useCallback(async (): Promise<
    GitHubBatchResult & { failedIds: number[] }
  > => {
    const ids = Array.from(selectedIds);
    if (ids.length === 0)
      return { success: 0, failed: 0, total: 0, failedIds: [], rateLimited: false };

    setIsProcessing(true);
    let success = 0;
    let failed = 0;
    const failedIds: number[] = [];
    let rateLimited = false;

    try {
      for (const repoId of ids) {
        if (rateLimited) {
          failed++;
          failedIds.push(repoId);
          continue;
        }
        try {
          await unstarRepo(repoId);
          success++;
        } catch (err) {
          // 本機已經沒有這一列＝已經不在追蹤清單，結果就是使用者要的（同確認對話框的取消追蹤）
          if (isGoneLocally(err)) {
            success++;
            continue;
          }
          failed++;
          failedIds.push(repoId);
          if (isGitHubQuotaExhausted(err)) rateLimited = true;
        }
      }
      actions.invalidateRepos();
    } finally {
      setIsProcessing(false);
    }
    return { success, failed, total: ids.length, failedIds, rateLimited };
  }, [selectedIds, actions]);

  return {
    batchAddToCategory,
    batchRefresh,
    batchRemove,
    isProcessing,
  };
}
