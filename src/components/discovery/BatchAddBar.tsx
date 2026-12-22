/**
 * 批次加入 watchlist 的操作列，固定在結果區域底部。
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

// 沒有沒加入的（都加入了或本來就在追蹤清單）時離開選取模式、這一列拿掉：落到結果數。批次加入不改搜尋條件，
// 結果數那時還在、內容不變。不落到「選取」：再按一下 Enter 就又進入選取模式。
// 背景重讀回來沒有結果時，要加入的只算結果裡還有的選取，一個都不剩這一列也拿掉，那時結果數換成沒有結果的說明：落到頁首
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
      // INVALID_NAME（探索頁的名稱來自 GitHub，走不到）、UNEXPECTED。GITHUB_RATE_LIMIT 也走不到這裡：
      // 有它時 rate_limited 一定是 true，呼叫端說的是限流那一句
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
  /** 全部完成（沒有沒加入的）：送出的那幾個的 id */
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
        // GitHub 說限流之後後端停止送出：「再按一次重試」會馬上又撞上，要說配額用完、稍後再試。選取留著。
        // 因為別的原因沒加入的（找不到、名稱被佔著、授權失效）分開說：那些稍後再試也不會好。後端把觸發限流的那一個、
        // 與之後還沒加入也不在追蹤清單的記成 GITHUB_RATE_LIMIT（已在追蹤清單的算略過）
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
        // 沒有失敗的就算完成、退出 selection mode：本來就在追蹤清單的（skipped）不是失敗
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
      {/* 加入中用 aria-disabled、不用 disabled：按下之後焦點在它上面，停用的話焦點會掉到 body（加入中再按由 handleBatchAdd 擋）。
          超過上限維持原生 disabled：按下加入不會讓選取變多，焦點不會在它被停用的當下拿在它上面 */}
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
