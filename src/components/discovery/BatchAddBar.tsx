/**
 * 批次加入 watchlist 的操作列，固定在結果區域底部。
 */

import { useState, useCallback, useRef, useEffect, useId, memo } from "react";
import { batchAddRepos } from "../../api/client";
import { ApiError } from "../../api/types";
import type { BatchFailureCode, BatchImportResult } from "../../api/types";
import { BATCH_ADD_MAX_REPOS } from "../../constants/api";
import { invalidateTrackedRepos, keepRefetchingAfterTimeout } from "../../lib/react-query";
import { useQueryClient } from "@tanstack/react-query";
import { interpolate, useI18n } from "../../i18n";
import type { TranslationKeys } from "../../i18n";
import {
  describeWriteFailure,
  isRequestTimeout,
  isTokenUnreadable,
} from "../../utils/writeFailure";
import { useToast } from "../Toast";
import styles from "./Discovery.module.css";

/** 一種原因的說法。沒有專門說法的說「再按一次」 */
function failureCause(code: BatchFailureCode, t: TranslationKeys): string {
  switch (code) {
    case "GITHUB_NOT_FOUND":
      return t.discovery.batchAdd.notFound;
    case "NAME_HELD":
      return t.discovery.batchAdd.nameHeld;
    case "GITHUB_AUTH_FAILED":
      return t.failure.githubAuth;
    case "GITHUB_FORBIDDEN":
      return t.failure.githubForbidden;
    case "GITHUB_UNAVAILABLE":
      return t.failure.githubUnavailable;
    default:
      // INVALID_NAME（探索頁的名稱來自 GitHub，走不到）、UNEXPECTED。GITHUB_RATE_LIMIT 也走不到這裡：
      // 有它時 rate_limited 一定是 true，呼叫端說的是限流那一句
      return t.discovery.batchAdd.retry;
  }
}

/** 沒加入的原因：只有一種時說它，不只一種時請使用者在卡片上逐一加入看各自的原因 */
function describeFailures(failures: BatchImportResult["failures"], t: TranslationKeys): string {
  const causes = new Set(failures.map((f) => failureCause(f.code, t)));
  if (causes.size > 1) return t.discovery.batchAdd.mixedCauses;
  return [...causes][0] ?? t.discovery.batchAdd.retry;
}

interface BatchAddBarProps {
  selectedRepos: { owner: string; name: string }[];
  selectedCount: number;
  onDone: () => void;
}

export const BatchAddBar = memo(function BatchAddBar({
  selectedRepos,
  selectedCount,
  onDone,
}: BatchAddBarProps) {
  const { t } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();
  const [isAdding, setIsAdding] = useState(false);
  const limitHintId = useId();
  // 後端一次最多收 BATCH_ADD_MAX_REPOS 個、多的整批回 422：送不出去，要說上限，不是讓它失敗後說「再試一次」
  const overLimit = selectedRepos.length > BATCH_ADD_MAX_REPOS;
  const mountedRef = useRef(true);
  useEffect(
    () => () => {
      mountedRef.current = false;
    },
    []
  );

  const handleBatchAdd = useCallback(async () => {
    if (isAdding || selectedRepos.length === 0) return;
    setIsAdding(true);
    try {
      const {
        success: added,
        skipped,
        failed,
        total,
        rate_limited: rateLimited,
        failures,
      } = await batchAddRepos(selectedRepos);
      if (rateLimited) {
        // GitHub 說限流之後後端停止送出：「再按一次重試」會馬上又撞上，要說配額用完、稍後再試。選取留著
        const message =
          skipped > 0
            ? interpolate(t.discovery.batchAdd.rateLimitedSomeTracked, {
                count: added,
                skipped,
                failed,
              })
            : interpolate(t.discovery.batchAdd.rateLimited, { count: added, failed });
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
        onDone();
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
    } finally {
      if (mountedRef.current) setIsAdding(false);
    }
  }, [isAdding, selectedRepos, toast, t, queryClient, onDone]);

  if (selectedCount === 0) return null;

  return (
    <div className={styles.batchAddBar}>
      <span className={styles.batchAddCount}>
        {t.discovery.batchAdd.selected.replace("{count}", String(selectedCount))}
      </span>
      {overLimit && (
        <span id={limitHintId} className={styles.batchAddLimit}>
          {interpolate(t.discovery.batchAdd.overLimit, { max: BATCH_ADD_MAX_REPOS })}
        </span>
      )}
      <button
        className={styles.batchAddButton}
        onClick={handleBatchAdd}
        disabled={isAdding || overLimit}
        aria-describedby={overLimit ? limitHintId : undefined}
      >
        {isAdding
          ? t.discovery.batchAdd.adding
          : t.discovery.batchAdd.addToWatchlist.replace("{count}", String(selectedCount))}
      </button>
    </div>
  );
});
