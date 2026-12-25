/**
 * 寫入類操作（加入、取消追蹤…）失敗時給使用者看的一句話：做成了沒、為什麼、接下來怎麼辦。
 */

import { ApiError } from "../api/types";
import { API_ERROR_MESSAGES } from "../constants/api";
import { ERROR_CODES } from "../constants/errorCodes";
import { interpolate } from "../i18n";
import type { TranslationKeys } from "../i18n/translations";

interface WriteFailureCopy {
  /** 確定沒有做成時的那一句（例如「沒有加入追蹤清單。」） */
  notDone: string;
  /** 等不到回應時的整句：伺服器可能已經做完，不能說沒有做成 */
  timedOut: string;
  /** 對象在 GitHub 上找不到時的整句；沒給就當成一般失敗 */
  goneFromGitHub?: string;
}

/**
 * GitHub 那一端限流（配額用完或短時間太多請求）。本機節流（LOCAL_RATE_LIMIT）不算：那是點太快，等一分鐘就好。
 * 逐筆送出的批次碰到它就要停：GitHub 文件說限流時繼續送可能讓整合被封鎖
 */
export function isGitHubQuotaExhausted(err: unknown): err is ApiError {
  return (
    err instanceof ApiError && err.status === 429 && err.code === ERROR_CODES.GITHUB_RATE_LIMIT
  );
}

/**
 * GitHub 不接受存著的 token（授權過期或被撤銷）。逐筆送出的批次碰到它就要停：後面的帶的是同一個 token，一樣被拒；
 * 無效的驗證送多了，GitHub 會暫時連正確的 token 也拒絕
 */
export function isGitHubAuthRejected(err: unknown): err is ApiError {
  return (
    err instanceof ApiError && err.status === 502 && err.code === ERROR_CODES.GITHUB_AUTH_FAILED
  );
}

/**
 * 讀不到存 token 的 Keyring（被鎖住、沒有允許存取）：不一定是沒連結，要寫 GitHub 的操作沒有做。
 * 讀不到的期間，伺服器每收到一次要寫 GitHub 的請求都會再讀一次（可能跳一次授權視窗）：逐筆送出的批次碰到它就要停
 */
export function isTokenUnreadable(err: unknown): boolean {
  return err instanceof ApiError && err.status === 503 && err.code === ERROR_CODES.TOKEN_UNREADABLE;
}

/** Keyring 裡的 token 刪不掉（被鎖住、沒有允許存取），或確認不了刪掉沒有：後端沒有清同步紀錄與帳號名稱，要當成 token 還在 */
export function isTokenNotDeleted(err: unknown): boolean {
  return (
    err instanceof ApiError && err.status === 503 && err.code === ERROR_CODES.TOKEN_NOT_DELETED
  );
}

/** 前端自己等到逾時（不是伺服器回的錯誤）：請求可能還在伺服器上跑 */
export function isRequestTimeout(error: unknown): boolean {
  return (
    error instanceof ApiError && error.status === 0 && error.detail === API_ERROR_MESSAGES.TIMED_OUT
  );
}

/** 寫入失敗的語氣：逾時只是不確定有沒有做完，用 warning；其餘是這一次沒做成，用 error */
export type FailureTone = "error" | "warning";

/** 寫入失敗的說明與語氣（畫面上的橫幅、對話框裡的說明） */
export interface FailureNotice {
  message: string;
  tone: FailureTone;
}

export function failureTone(error: unknown): FailureTone {
  return isRequestTimeout(error) ? "warning" : "error";
}

/**
 * 本機已經沒有這一列：不帶 GITHUB_NOT_FOUND 的 404（連按兩次、別處刪掉、背景同步先封存了）。
 * 對取消追蹤來說，結果就是使用者要的；帶 GITHUB_NOT_FOUND 的是 GitHub 那端找不到，本機那一列還在
 */
export function isGoneLocally(error: unknown): boolean {
  return (
    error instanceof ApiError && error.status === 404 && error.code !== ERROR_CODES.GITHUB_NOT_FOUND
  );
}

/**
 * 連不上資料引擎（doFetch 把 fetch 失敗包成 status 0 的 Network error）。多半是請求沒送到，但送到之後、
 * 還沒開始回應就斷線也是這個，那時寫入可能已經做了。逾時（引擎慢）與伺服器回的錯誤都不算——引擎連得到，說成離線會叫使用者等網路，而問題不在網路
 */
export function isEngineUnreachable(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    error.status === 0 &&
    error.detail.startsWith(API_ERROR_MESSAGES.NETWORK_ERROR)
  );
}

/**
 * 這次的原因再試一次多半也不會好、說明要使用者改條件：GitHub 不收這組搜尋條件、每日推薦的每個興趣都被 GitHub 拒收。
 * 讀不到的說明旁不給重試鈕（按下去送出的還是同一組條件）。
 * SESSION_REJECTED 不算，說明叫人重新開啟 app 但重試鈕留著：沒拿到 session secret 時請求不帶它，回的是同一個代碼，
 * 下一個請求會再拿一次（見 api/sessionSecret），再試就會好；畫面分不出是這種，還是連到另一個 app 的資料引擎（再試不會好）
 */
export function retryWontHelp(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    error.status === 400 &&
    (error.code === ERROR_CODES.SEARCH_QUERY_REJECTED ||
      error.code === ERROR_CODES.INTERESTS_REJECTED)
  );
}

/**
 * 原因與下一步。只認後端用狀態碼與 code 分得出來的幾種，加上連不上資料引擎；其餘回 null——後端的原始訊息是
 * 英文內部用語，不直接給使用者看。
 */
function knownCause(error: ApiError, t: TranslationKeys): string | null {
  if (error.status === 429) {
    return error.code === ERROR_CODES.LOCAL_RATE_LIMIT
      ? t.failure.tooManyRequests
      : t.failure.githubRateLimit;
  }
  // 502 是 sidecar 對 GitHub 那一端失敗的統一回應；授權失效與被拒絕另有 code，要給不同於「稍後再試」的說法
  if (error.status === 502) {
    if (error.code === ERROR_CODES.GITHUB_AUTH_FAILED) return t.failure.githubAuth;
    if (error.code === ERROR_CODES.GITHUB_FORBIDDEN) return t.failure.githubForbidden;
    return t.failure.githubUnavailable;
  }
  if (isEngineUnreachable(error)) {
    return t.failure.engineUnreachable;
  }
  // 資料引擎認不得這個視窗（session secret 對不上，多半是連到另一個 app 的資料引擎）：要重新開啟 app
  if (error.status === 403 && error.code === ERROR_CODES.SESSION_REJECTED) {
    return t.failure.sessionRejected;
  }
  // GitHub 不收這組搜尋條件（太長、AND／OR／NOT 超過五個、user: 不存在…）：同樣的條件再搜多半也不會好，要改條件
  if (error.status === 400 && error.code === ERROR_CODES.SEARCH_QUERY_REJECTED) {
    return t.failure.searchQueryRejected;
  }
  // 產生每日推薦時每個興趣都被 GitHub 當成不收的搜尋條件：當天再試也一樣（後端記下後不再搜），要到設定頁改興趣
  if (error.status === 400 && error.code === ERROR_CODES.INTERESTS_REJECTED) {
    return t.failure.interestsRejected;
  }
  // 名稱被本機另一列佔著、讓不開：重試不會好，要說先處理那一列
  if (error.status === 409 && error.code === ERROR_CODES.NAME_HELD) {
    return t.failure.nameHeld;
  }
  // 要寫 GitHub 卻沒有 token（例如這次啟動沒帶到環境變數的 token）：重試不會好，要說先連結
  if (error.status === 409 && error.code === ERROR_CODES.GITHUB_NOT_CONNECTED) {
    return t.failure.githubNotConnected;
  }
  // 讀不到存 token 的 Keyring：帳號可能還連著，不能說要先連結；解鎖或允許之後再試
  if (isTokenUnreadable(error)) {
    return t.failure.tokenUnreadable;
  }
  // Keyring 裡的 token 刪不掉或確認不了（中斷連結時）：要當成 token 還在，解鎖或允許之後再試
  if (isTokenNotDeleted(error)) {
    return t.failure.tokenNotDeleted;
  }
  // 連結 GitHub 時這台電腦沒有地方存 token：再按一次不會好，要裝好密碼儲存再重新開啟 app（資料引擎只在啟動時偵測一次）
  if (error.code === ERROR_CODES.TOKEN_STORE_MISSING) {
    return t.failure.tokenStoreMissing;
  }
  // 星標同步（可能是背景收集器那個行程的）或上一次的清單處理拿著鎖：等它跑完再試就好
  if (error.status === 409 && error.code === ERROR_CODES.STAR_SYNC_RUNNING) {
    return t.failure.starSyncRunning;
  }
  return null;
}

/**
 * 原因與下一步，給自己組句子的呼叫端（例如批次操作把同一種原因的幾個合起來說）。
 * 說不出原因的回 null：不是伺服器回的錯誤，或不在 knownCause 認得的幾種裡
 */
export function causeOfFailure(error: unknown, t: TranslationKeys): string | null {
  return error instanceof ApiError ? knownCause(error, t) : null;
}

/**
 * 匯出失敗：取檔失敗（sidecar 回的 ApiError）照 describeWriteFailure；存檔失敗（Tauri 的檔案系統錯誤，
 * 英文、帶完整路徑）說沒有存起來、請換個位置再試
 */
export function describeExportFailure(
  error: unknown,
  t: TranslationKeys,
  copy: { notDone: string; timedOut: string; saveFailed: string }
): string {
  if (error instanceof ApiError) return describeWriteFailure(error, t, copy);
  return copy.saveFailed;
}

/**
 * 寫入失敗時給使用者看的那一句。逾時、或 GitHub 上找不到（copy 有給時）用 copy 的整句；其餘是 notDone 加上原因，
 * 說不出原因時請使用者再試一次
 */
export function describeWriteFailure(
  error: unknown,
  t: TranslationKeys,
  copy: WriteFailureCopy
): string {
  let cause: string | null = null;
  if (error instanceof ApiError) {
    if (isRequestTimeout(error)) return copy.timedOut;
    // 本機找不到那一列也是 404，但只有 GitHub 那一端找不到才帶這個 code
    const goneFromGitHub = error.status === 404 && error.code === ERROR_CODES.GITHUB_NOT_FOUND;
    if (goneFromGitHub && copy.goneFromGitHub !== undefined) return copy.goneFromGitHub;
    cause = knownCause(error, t);
  }
  return interpolate(t.failure.withCause, {
    outcome: copy.notDone,
    cause: cause ?? t.failure.retry,
  });
}
