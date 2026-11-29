/**
 * 把 repo 移出分類。
 */

import { useCallback } from "react";
import { removeRepoFromCategory } from "../api/client";
import { ApiError } from "../api/types";
import { keepRefetchingAfterTimeout } from "../lib/react-query";
import { logger } from "../utils/logger";
import { describeWriteFailure, isRequestTimeout } from "../utils/writeFailure";
import { useI18n } from "../i18n";

type ReportType = "error" | "warning" | "info";

interface CategoryOperationsResult {
  /** 移出成功時回 true；失敗（含已經不在這個分類）時已經用 onReport 說過，回 false */
  removeFromCategory: (categoryId: number, repoId: number) => Promise<boolean>;
}

/**
 * @param reload 重讀追蹤清單（各 repo 的 category_ids、分類數量）：成功與失敗都呼叫，失敗也可能是別處改過
 * @param onReport 失敗時怎麼說（type 給 toast 的樣式：逾時用 warning、已經不在用 info）
 */
export function useCategoryOperations(
  reload?: () => void,
  onReport?: (type: ReportType, message: string) => void
): CategoryOperationsResult {
  const { t } = useI18n();

  const removeFromCategory = useCallback(
    async (categoryId: number, repoId: number): Promise<boolean> => {
      try {
        await removeRepoFromCategory(categoryId, repoId);
        reload?.();
        return true;
      } catch (err) {
        logger.error("[CategoryOps] Repo 移出分類失敗:", err);
        reload?.();
        if (reload && isRequestTimeout(err)) keepRefetchingAfterTimeout(reload);
        // 404：分類、repo（永久刪除）或這個歸屬已經不在＝使用者要的結果已經成立，不說成沒做成。
        // 封存的 repo 後端照樣移出（allow_archived），不會走到這裡
        if (err instanceof ApiError && err.status === 404) {
          onReport?.("info", t.categories.removeFailed.alreadyOut);
          return false;
        }
        onReport?.(
          isRequestTimeout(err) ? "warning" : "error",
          describeWriteFailure(err, t, t.categories.removeFailed)
        );
        return false;
      }
    },
    [reload, onReport, t]
  );

  return { removeFromCategory };
}
