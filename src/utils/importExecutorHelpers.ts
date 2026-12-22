/**
 * 匯入執行器輔助函式。
 */

import { addRepo, getRepos } from "../api/client";
import { ApiError } from "../api/types";
import { ERROR_CODES } from "../constants/errorCodes";
import type { TranslationKeys } from "../i18n/translations";
import type { ParsedRepo } from "./importHelpers";
import { normalizeRepoName } from "./format";
import { logger } from "./logger";
import {
  describeWriteFailure,
  isGitHubAuthRejected,
  isGitHubQuotaExhausted,
  isRequestTimeout,
  isTokenUnreadable,
} from "./writeFailure";

/** 匯入逐筆之間的延遲（毫秒），避免 API 過載。 */
const IMPORT_ITEM_DELAY_MS = 500;

/** 匯入的計數。uncertain：等不到回應的筆數（不算失敗），伺服器可能晚一點才加完，呼叫端要接著定期重讀 */
export interface ImportOutcome {
  success: number;
  skipped: number;
  failed: number;
  uncertain: number;
}

/**
 * 執行儲存庫列表的匯入迴圈。
 */
async function runImportLoop(
  reposToProcess: ParsedRepo[],
  abortController: AbortController,
  existingSet: Set<string>,
  updateRepo: (fullName: string, updates: Partial<ParsedRepo>) => void,
  t: TranslationKeys,
  onProgress?: () => Promise<void>,
  reloadExisting?: () => Promise<void>
): Promise<ImportOutcome> {
  let success = 0;
  let skipped = 0;
  let failed = 0;
  let uncertain = 0;
  // 碰到這三種就停，後面的不送出，照實說沒有加入與原因；之後再匯入一次，已經加入的會略過。
  // GitHub 的配額用完：要到 GitHub 的重置時間才恢復，GitHub 也要求那之前別再送（繼續送可能被封鎖）。
  // 讀不到存 token 的 Keyring：每送一筆伺服器就再讀一次（可能各跳一次授權視窗），解鎖或允許之後再匯入。
  // GitHub 不接受存著的 token：後面的一樣被拒，無效的驗證送多了 GitHub 會暫時連正確的 token 也拒絕，重新連結之後再匯入
  let stoppedBy: ApiError | null = null;

  for (const repo of reposToProcess) {
    if (abortController.signal.aborted) break;

    const outcome: RepoOutcome | ApiError = stoppedBy
      ? markNotSent(repo, stoppedBy, existingSet, updateRepo, t)
      : await processSingleRepo(repo, abortController.signal, existingSet, updateRepo, t);

    if (outcome instanceof ApiError) {
      stoppedBy = outcome;
      failed++;
      await reloadExisting?.();
    } else if (outcome === "success") success++;
    else if (outcome === "skipped") skipped++;
    else if (!abortController.signal.aborted) {
      if (outcome === "uncertain") uncertain++;
      else failed++;
    }

    // 停下之後不再送出，不用等
    if (!abortController.signal.aborted && onProgress && !stoppedBy) {
      try {
        await onProgress();
      } catch {
        // abortableDelay 在延遲窗口內被取消會 reject。這裡必須帶著已累積的
        // 計數正常返回，不能讓 reject 穿出去：呼叫端靠回傳值決定要不要
        // invalidate（取消前已成功的 repo 一樣進了後端）
        break;
      }
    }
  }

  return { success, skipped, failed, uncertain };
}

/**
 * 編排完整匯入流程：先取得現有儲存庫，再執行匯入迴圈。
 */
export async function executeImportFlow(
  parsedRepos: ParsedRepo[],
  abortController: AbortController,
  updateRepo: (fullName: string, updates: Partial<ParsedRepo>) => void,
  t: TranslationKeys
): Promise<ImportOutcome> {
  const loaded = await fetchExistingRepoSet(abortController.signal);
  const existingSet = loaded ?? new Set<string>();
  // 預查讀不到時，停下（配額用完、讀不到 Keyring、GitHub 不接受 token）就再讀一次（只讀本機、不打 GitHub）：
  // 之後的列不再送出，已經在追蹤的要靠這份清單才認得出來，否則會被說成沒有加入
  const reloadExisting = loaded
    ? undefined
    : async () => {
        const again = await fetchExistingRepoSet(abortController.signal);
        again?.forEach((name) => existingSet.add(name));
      };

  return runImportLoop(
    parsedRepos,
    abortController,
    existingSet,
    updateRepo,
    t,
    async () => abortableDelay(IMPORT_ITEM_DELAY_MS, abortController.signal),
    reloadExisting
  );
}

/**
 * 預先去重用的既有清單：省請求。讀不到時回 null，照樣逐筆送，已經在追蹤的由後端回 ALREADY_TRACKED、歸成略過
 * （後端認得大小寫不同與改名前的舊名）。
 */
async function fetchExistingRepoSet(signal?: AbortSignal): Promise<Set<string> | null> {
  try {
    const response = await getRepos(signal);
    return new Set(response.repos.map((r) => normalizeRepoName(r.full_name)));
  } catch (err) {
    if (!signal?.aborted) logger.warn("[Import] 取得現有 repos 進行去重檢查失敗:", err);
    return null;
  }
}

/**
 * Abort-aware delay：可被 AbortSignal 中斷的延遲。
 */
function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error("Aborted"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("Aborted"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

type RepoOutcome = "success" | "skipped" | "failed" | "uncertain";

/** 停下之後的列：不送出。已經在追蹤清單的照樣算略過，其餘說沒有加入與停下的原因 */
function markNotSent(
  repo: ParsedRepo,
  stoppedBy: ApiError,
  existingSet: Set<string>,
  updateRepo: (fullName: string, updates: Partial<ParsedRepo>) => void,
  t: TranslationKeys
): RepoOutcome {
  if (existingSet.has(normalizeRepoName(repo.fullName))) {
    updateRepo(repo.fullName, { status: "skipped", error: undefined });
    return "skipped";
  }
  updateRepo(repo.fullName, {
    status: "error",
    error: describeWriteFailure(stoppedBy, t, t.discovery.addFailed),
  });
  return "failed";
}

/**
 * 處理單一儲存庫的匯入。
 * 回傳結果狀態；GitHub 的配額用完、讀不到 Keyring、GitHub 不接受 token 時回傳那個錯誤（這一列已標成失敗），呼叫端就停止送出。
 */
async function processSingleRepo(
  repo: ParsedRepo,
  signal: AbortSignal,
  existingSet: Set<string>,
  updateRepo: (fullName: string, updates: Partial<ParsedRepo>) => void,
  t: TranslationKeys
): Promise<RepoOutcome | ApiError> {
  // 檢查是否已取消
  if (signal.aborted) return "failed";

  // 檢查是否重複
  if (existingSet.has(normalizeRepoName(repo.fullName))) {
    // 重試整份清單時，上一輪的說明（例如等不到回應）不能留在這一列
    updateRepo(repo.fullName, { status: "skipped", error: undefined });
    return "skipped";
  }

  // 標記為匯入中，清掉上一輪的說明：之後的成功／略過不會再碰 error（updateRepo 是合併）
  updateRepo(repo.fullName, { status: "importing", error: undefined });

  try {
    // 不重試：被限流時後端不等、直接回 429。主要配額要等到 GitHub 的重置時間（可能一小時），
    // 次級限制要等 GitHub 說的時間（沒說時至少一分鐘）。幾秒的退避多半等不到
    await addRepo({ owner: repo.owner, name: repo.name });

    updateRepo(repo.fullName, { status: "success" });
    existingSet.add(normalizeRepoName(repo.fullName));
    return "success";
  } catch (err) {
    if (signal.aborted) return "failed";
    // 已經在追蹤清單＝使用者要的結果，不是失敗
    if (err instanceof ApiError && err.code === ERROR_CODES.ALREADY_TRACKED) {
      updateRepo(repo.fullName, { status: "skipped" });
      existingSet.add(normalizeRepoName(repo.fullName));
      return "skipped";
    }
    if (
      err instanceof ApiError &&
      (isGitHubQuotaExhausted(err) || isTokenUnreadable(err) || isGitHubAuthRejected(err))
    ) {
      updateRepo(repo.fullName, {
        status: "error",
        error: describeWriteFailure(err, t, t.discovery.addFailed),
      });
      return err;
    }
    // 等不到回應：伺服器可能晚一點才做完，不能說失敗
    if (isRequestTimeout(err)) {
      updateRepo(repo.fullName, { status: "uncertain", error: t.discovery.addFailed.timedOut });
      return "uncertain";
    }
    // 後端的原始訊息是英文內部用語，不上畫面
    updateRepo(repo.fullName, {
      status: "error",
      error: describeWriteFailure(err, t, t.discovery.addFailed),
    });
    return "failed";
  }
}
