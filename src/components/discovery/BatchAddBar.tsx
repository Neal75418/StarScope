/**
 * 批次加入追蹤清單的操作列，排在搜尋結果後面（跟著頁面捲動，不固定在畫面上）。
 */

import { useCallback, useId, memo } from "react";
import { batchAddRepos } from "../../api/client";
import { ApiError } from "../../api/types";
import type { BatchFailureCode, BatchImportResult } from "../../api/types";
import { BATCH_ADD_MAX_REPOS } from "../../constants/api";
import { ERROR_CODES } from "../../constants/errorCodes";
import { invalidateTrackedRepos, keepRefetchingAfterTimeout } from "../../lib/react-query";
import { useIsMutating, useMutation, useQueryClient } from "@tanstack/react-query";
import { interpolate, useI18n } from "../../i18n";
import type { TranslationKeys } from "../../i18n";
import {
  describeWriteFailure,
  isRequestTimeout,
  isTokenUnreadable,
} from "../../utils/writeFailure";
import { useToast } from "../Toast";
import styles from "./Discovery.module.css";
import { focusRescueRef } from "../../lib/focusRescue";

// 這一批一個都沒失敗、選取因此空了時離開選取模式，這一列消失：鍵盤焦點移到結果數（批次加入不改搜尋條件，它還在）。
// 不移到「選取」：再按一下 Enter 就又進入選取模式。
// 背景重讀回來沒有結果時，這一列與結果數都會消失（要加入的只算結果裡還有的選取）：移到頁首標題
const batchAddRescueRef = focusRescueRef({ to: ["@discovery-results-count", "page"] });

/** 一種原因的說法。沒有專門說法的說「再按一次」；限流停下時說稍後再試（馬上再按會再撞上限流） */
function failureCause(code: BatchFailureCode, t: TranslationKeys, afterLimit: boolean): string {
  switch (code) {
    case ERROR_CODES.GITHUB_NOT_FOUND:
      return t.discovery.batchAdd.notFound;
    case ERROR_CODES.NAME_HELD:
      return t.discovery.batchAdd.nameHeld;
    case ERROR_CODES.GITHUB_AUTH_FAILED:
      return t.failure.githubAuth;
    case ERROR_CODES.GITHUB_FORBIDDEN:
      return afterLimit ? t.discovery.batchAdd.forbiddenLater : t.failure.githubForbidden;
    case ERROR_CODES.GITHUB_UNAVAILABLE:
      return t.failure.githubUnavailable;
    default:
      // UNEXPECTED。另外兩種走不到這裡：INVALID_NAME，這裡送的是 owner 與 name，格式不對時後端整批回 422；
      // GITHUB_RATE_LIMIT，有它時 rate_limited 一定是 true，呼叫端說的是限流那一句
      return afterLimit ? t.discovery.batchAdd.retryLater : t.discovery.batchAdd.retry;
  }
}

/**
 * 批次加入的 mutation key：送出中要看 mutation cache，不看元件自己的 state。離開選取模式時這個元件卸載，
 * 再進入時是新的實例，自己的 state 會說沒在送，同一批可以再送一次
 */
const BATCH_ADD_KEY = ["discovery", "batchAdd"] as const;

/**
 * 沒加入的原因：只有一種時說它，不只一種時請使用者在卡片上逐一加入看各自的原因。
 * afterLimit：這一批是限流停下的，逐一加入與再按一次都要等配額恢復
 */
function describeFailures(
  failures: BatchImportResult["failures"],
  t: TranslationKeys,
  afterLimit = false
): string {
  const causes = new Set(failures.map((f) => failureCause(f.code, t, afterLimit)));
  if (causes.size > 1) {
    return afterLimit ? t.discovery.batchAdd.mixedCausesLater : t.discovery.batchAdd.mixedCauses;
  }
  return [...causes][0] ?? t.discovery.batchAdd.retry;
}

interface BatchAddBarProps {
  /** 要送出的：數量也照它顯示，畫面上說的跟送出的一定一致 */
  selectedRepos: { id: number; owner: string; name: string }[];
  /** 這一批一個都沒失敗時呼叫；ids 是送出的那幾個 */
  onDone: (ids: number[]) => void;
}

export const BatchAddBar = memo(function BatchAddBar({ selectedRepos, onDone }: BatchAddBarProps) {
  const { t } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();
  const isAdding = useIsMutating({ mutationKey: BATCH_ADD_KEY }) > 0;
  const { mutateAsync: sendBatch } = useMutation({
    mutationKey: BATCH_ADD_KEY,
    mutationFn: (repos: { owner: string; name: string }[]) => batchAddRepos(repos),
  });
  const limitHintId = useId();
  // 後端一次最多收 BATCH_ADD_MAX_REPOS 個、多的整批回 422：送不出去，要說上限，不是讓它失敗後說「再試一次」
  const selectedCount = selectedRepos.length;
  const overLimit = selectedCount > BATCH_ADD_MAX_REPOS;

  const handleBatchAdd = useCallback(async () => {
    // 直接問 mutation cache：useIsMutating 的值要等下一次通知才更新，連按兩下時第二下還看不到第一下
    if (queryClient.isMutating({ mutationKey: BATCH_ADD_KEY }) > 0 || selectedRepos.length === 0) {
      return;
    }
    const sentIds = selectedRepos.map((r) => r.id);
    try {
      const {
        success: added,
        skipped,
        failed,
        total,
        rate_limited: rateLimited,
        failures,
      } = await sendBatch(selectedRepos.map(({ owner, name }) => ({ owner, name })));
      if (rateLimited) {
        // GitHub 說限流之後後端停止送出：說「再按一次可以重試」的話，照做會馬上又撞上，要說配額用完、稍後再試。選取留著。
        // 觸發限流的那一個、與之後還沒加入也不在追蹤清單的，後端記成 GITHUB_RATE_LIMIT（已在追蹤清單的算略過）。
        // 因為別的原因沒加入的（例如找不到、名稱被佔著）分開說：配額恢復了也不一定加得進去
        const quotaFailures = failures.filter((f) => f.code === ERROR_CODES.GITHUB_RATE_LIMIT);
        const otherFailures = failures.filter((f) => f.code !== ERROR_CODES.GITHUB_RATE_LIMIT);
        const quotaCount = quotaFailures.length;
        const quotaMessage =
          skipped > 0
            ? interpolate(t.discovery.batchAdd.rateLimitedSomeTracked, {
                count: added,
                skipped,
                failed: quotaCount,
              })
            : interpolate(t.discovery.batchAdd.rateLimited, { count: added, failed: quotaCount });
        const message =
          otherFailures.length > 0
            ? interpolate(t.failure.withCause, {
                outcome: interpolate(t.failure.withCause, {
                  outcome: quotaMessage,
                  cause: interpolate(t.discovery.batchAdd.alsoNotAdded, {
                    count: otherFailures.length,
                  }),
                }),
                cause: describeFailures(otherFailures, t, true),
              })
            : quotaMessage;
        if (failed < total) toast.warning(message);
        else toast.error(message);
        invalidateTrackedRepos(queryClient);
      } else if (failed === 0) {
        // 沒有失敗的就算完成：本來就在追蹤清單的（skipped）不是失敗。離不離開選取模式由 onDone 決定（見 useSelectionMode 的 finish）
        if (added === 0) {
          toast.info(t.discovery.batchAdd.allTracked);
        } else if (skipped > 0) {
          toast.success(
            interpolate(t.discovery.batchAdd.addedSomeTracked, { count: added, skipped })
          );
        } else {
          toast.success(interpolate(t.discovery.batchAdd.added, { count: added }));
        }
        invalidateTrackedRepos(queryClient);
        onDone(sentIds);
      } else if (failed < total) {
        // 有幾個沒加入 — 保留 selection 讓使用者可重試（已加入的重送時後端會略過、算在 skipped）。
        // 有 skipped 時三個數字都列出來：重試那一次 added 常常是 0，只說「已加入 0 個」交代不了其餘的去向
        const outcome =
          skipped > 0
            ? interpolate(t.discovery.batchAdd.partialSomeTracked, {
                count: added,
                skipped,
                failed,
              })
            : interpolate(t.discovery.batchAdd.partial, { count: added, failed });
        toast.warning(
          interpolate(t.failure.withCause, { outcome, cause: describeFailures(failures, t) })
        );
        invalidateTrackedRepos(queryClient);
      } else {
        toast.error(
          interpolate(t.failure.withCause, {
            outcome: interpolate(t.discovery.batchAdd.allFailed, { count: total }),
            cause: describeFailures(failures, t),
          })
        );
      }
    } catch (err) {
      // 逾時＝伺服器還在逐筆加入（做完會立刻回應，client 斷線也不會讓它停下），說「發生錯誤」會讓人以為沒加入；
      // 其他失敗也可能已經加了前面幾筆，名單一律重抓
      if (isRequestTimeout(err)) {
        // 不確定有沒有做完：跟其他寫入逾時一樣用 warning
        toast.warning(t.discovery.batchAdd.stillProcessing);
        // 計時器不跟著元件卸載清掉：提示叫使用者去追蹤清單看，一離開探索頁這個元件就卸載了；
        // queryClient 跟 app 同壽命，卸載後重抓照樣有效
        keepRefetchingAfterTimeout(() => invalidateTrackedRepos(queryClient));
      } else {
        // 4xx 是請求被擋在門口（節流、格式不對），伺服器一筆都沒處理。讀不到 Keyring 時停在第一筆要寫 GitHub 的，
        // 前面的不用寫（已經在追蹤清單、名稱不對），也是一筆都沒加。其餘的不確定做到哪裡
        const rejectedUpFront =
          (err instanceof ApiError && err.status >= 400 && err.status < 500) ||
          isTokenUnreadable(err);
        toast.error(
          describeWriteFailure(err, t, {
            notDone: rejectedUpFront
              ? t.discovery.addFailed.notDone
              : t.discovery.batchAdd.interrupted,
            timedOut: t.discovery.batchAdd.stillProcessing,
          })
        );
      }
      invalidateTrackedRepos(queryClient);
    }
  }, [selectedRepos, sendBatch, toast, t, queryClient, onDone]);

  if (selectedCount === 0) return null;

  return (
    <div className={styles.batchAddBar} ref={batchAddRescueRef}>
      <span className={styles.batchAddCount}>
        {t.discovery.batchAdd.selected.replace("{count}", String(selectedCount))}
      </span>
      {overLimit && (
        <span id={limitHintId} className={styles.batchAddLimit}>
          {interpolate(t.discovery.batchAdd.overLimit, { max: BATCH_ADD_MAX_REPOS })}
        </span>
      )}
      {/* 加入中用 aria-disabled、不用 disabled（理由見 useInFlight），再按由 handleBatchAdd 擋。
          超過上限用 disabled：按下加入不會讓選取變多，它因此停用的當下焦點不在它上面 */}
      <button
        className={styles.batchAddButton}
        onClick={handleBatchAdd}
        aria-disabled={isAdding}
        disabled={overLimit}
        aria-describedby={overLimit ? limitHintId : undefined}
      >
        {isAdding
          ? t.discovery.batchAdd.adding
          : t.discovery.batchAdd.addToWatchlist.replace("{count}", String(selectedCount))}
      </button>
    </div>
  );
});
