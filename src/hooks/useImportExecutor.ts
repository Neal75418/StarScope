/**
 * 匯入流程執行器，協調解析與批次匯入。
 */

import { useCallback, useEffect, useLayoutEffect, useMemo } from "react";
import type { Dispatch, SetStateAction } from "react";

import type { ParsedRepo } from "../utils/importHelpers";
import { executeImportFlow } from "../utils/importExecutorHelpers";
import { useImportState } from "./useImportState";
import { useWatchlistActions, useWatchlistState } from "../contexts/WatchlistContext";
import { useI18n } from "../i18n";
import { keepRefetchingAfterTimeout } from "../lib/react-query";
import { normalizeRepoName } from "../utils/format";

interface UseImportExecutorOptions {
  parsedRepos: ParsedRepo[];
  setParsedRepos: Dispatch<SetStateAction<ParsedRepo[]>>;
}

export function useImportExecutor({ parsedRepos, setParsedRepos }: UseImportExecutorOptions) {
  const { isImporting, result, setResult, reset, cancel, complete } = useImportState();
  const { invalidateRepos } = useWatchlistActions();
  const { repos } = useWatchlistState();
  const { t } = useI18n();

  // 匯入跑完之後，等不到回應的那幾列（「?」）追蹤清單上已經有了＝伺服器後來加完了：改成已匯入、說明清掉，統計跟著改。
  // 在畫上去之前改；改了之後清單再變（例如取消追蹤）也不會變回「?」。名稱大小寫不分（GitHub 不分）；
  // 用改名前的舊名匯入的話清單上是新名，比不到、照舊。匯入中不動：計數在迴圈裡，中途改列會跟最後的統計對不上
  const listedNames = useMemo(
    () => new Set(repos.map((repo) => normalizeRepoName(repo.full_name))),
    [repos]
  );
  const addedSince = useMemo(
    () =>
      isImporting
        ? []
        : parsedRepos
            .filter(
              (r) => r.status === "uncertain" && listedNames.has(normalizeRepoName(r.fullName))
            )
            .map((r) => r.fullName),
    [isImporting, parsedRepos, listedNames]
  );
  useLayoutEffect(() => {
    if (addedSince.length === 0) return;
    const added = new Set(addedSince);
    setParsedRepos((prev) =>
      prev.map((r) => (added.has(r.fullName) ? { ...r, status: "success", error: undefined } : r))
    );
    // 取消的匯入沒有統計（null）：只改列
    setResult(
      (prev) =>
        prev && {
          ...prev,
          success: prev.success + added.size,
          uncertain: prev.uncertain - added.size,
        }
    );
  }, [addedSince, setParsedRepos, setResult]);

  // 依 fullName 更新特定 repo 狀態
  const updateRepo = useCallback(
    (fullName: string, updates: Partial<ParsedRepo>) => {
      setParsedRepos((prev) =>
        prev.map((r) => (r.fullName === fullName ? { ...r, ...updates } : r))
      );
    },
    [setParsedRepos]
  );

  const startImport = useCallback(async () => {
    if (parsedRepos.length === 0 || isImporting) return;

    const controller = reset();

    // 執行完整匯入流程
    const outcome = await executeImportFlow(parsedRepos, controller, updateRepo, t);

    // repos query 掛在 app 層永不卸載且 refetchOnWindowFocus 關閉，
    // 不主動 invalidate 的話，匯入的 repo 要等 staleTime 過期才會出現在清單。
    // 取消也要做：取消前已成功的那些一樣進了後端。失敗、不確定之後也重讀：清單可能其實已經變了
    if (outcome.success > 0 || outcome.failed > 0 || outcome.uncertain > 0) {
      invalidateRepos();
    }
    // 等不到回應的那幾筆伺服器可能晚一點才加完（列上說清單會自己更新）：接下來一陣子定期重讀
    if (outcome.uncertain > 0) keepRefetchingAfterTimeout(invalidateRepos);

    if (!controller.signal.aborted) {
      complete({
        total: parsedRepos.length,
        ...outcome,
      });
    }
  }, [parsedRepos, isImporting, reset, complete, updateRepo, invalidateRepos, t]);

  useEffect(() => {
    return () => cancel();
  }, [cancel]);

  return {
    isImporting,
    result,
    setResult,
    startImport,
    cancelImport: cancel,
  };
}
