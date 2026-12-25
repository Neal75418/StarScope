/**
 * Star 歷史回填操作。
 */

import { useState, useCallback, useLayoutEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { backfillStarHistory } from "../api/client";
import type { BackfillResult } from "../api/client";
import { ERROR_CODES } from "../constants/errorCodes";
import { interpolate, useI18n } from "../i18n";
import type { TranslationKeys } from "../i18n";
import { keepRefetchingAfterTimeout, queryKeys } from "../lib/react-query";
import { getBackfillErrorMessage } from "../utils/backfillErrorHelper";
import { MAX_STARS_FOR_BACKFILL } from "../utils/backfillHelpers";
import { logger } from "../utils/logger";
import { isRequestTimeout } from "../utils/writeFailure";

/**
 * 回填的累計數比某天的快照大時會調高那一列，但不動寫入時間（每日新增星數靠它分辨觀測列與回填列），背景偵測看不到；
 * 回填新建的列背景偵測看得到，但要等它每分鐘那一次。所以都由這裡重讀：
 * - 最新那一列被調高，或回填新建了日期更晚的一列時，追蹤清單、趨勢列表、推薦卡片的星數會變
 * - 儀表板的每日新增星數只看觀測列，範圍內任何一天的觀測列被調高都會變
 * - 儀表板的近 7 天摘要比今天與 7 天前（沒有就再往前找）兩端的快照，不分觀測列或回填列：任一端被調高，
 *   或 7 天前那一端由回填補上時會變
 * 名單沒變，不必走 invalidateTrackedRepos。先中止再失效的理由同 invalidateTrackedRepos：第一次讀取還在途中時，
 * 只失效會併進寫入前送出的請求
 */
function invalidateLatestStars(queryClient: QueryClient): void {
  for (const queryKey of [
    queryKeys.repos.lists(),
    queryKeys.trends.all,
    queryKeys.recommendations.all,
    queryKeys.dashboard.all,
  ]) {
    void queryClient.cancelQueries({ queryKey });
    void queryClient.invalidateQueries({ queryKey });
  }
}

/** 後端拒絕回填（success=false）時的說明：認得的 code 各有說法，其餘說沒有回填、請再試一次 */
function describeRefusal(result: BackfillResult, t: TranslationKeys): string {
  if (result.code === ERROR_CODES.TOO_MANY_STARS) {
    return interpolate(t.starHistory.backfillTooManyStars, { count: MAX_STARS_FOR_BACKFILL });
  }
  if (result.code === ERROR_CODES.GITHUB_NOT_CONNECTED) return t.starHistory.backfillNeedsGithub;
  return interpolate(t.failure.withCause, {
    outcome: t.starHistory.backfillFailure.notDone,
    cause: t.failure.retry,
  });
}

interface UseBackfillActionProps {
  repoId: number;
  isOffline: boolean;
  onSuccess: () => Promise<void>;
  /** 讀到的回填狀態裡回填新建的列數（還沒讀到是 null）：逾時之後拿來確認伺服器後來做完了 */
  backfilledRows: number | null;
}

/** 等不到回應時的說明，連同按下去時讀到的列數（還沒讀到是 null，那就確認不了） */
interface UnclearBackfill {
  message: string;
  rowsBefore: number | null;
}

export function useBackfillAction({
  repoId,
  isOffline,
  onSuccess,
  backfilledRows,
}: UseBackfillActionProps) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [backfilling, setBackfilling] = useState(false);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  // 回填動作自己的說明，跟讀回填狀態的說明（離線）分開：狀態讀回來不會清掉回填失敗的原因
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  // 等不到回應時的說明：不確定不是失敗，用警告顯示，不走錯誤（紅字＋role=alert）
  const [unclear, setUnclear] = useState<UnclearBackfill | null>(null);

  // 逾時之後重讀到回填新建的列比按下去時多＝回填做完了（抓取寫的列不算在內）：說明清掉，在畫上去之前清；清掉之後列數再變也不會又冒出來。
  // 確認不了的照舊：按下去時還沒讀到狀態、回填只補了已有那幾天的星數（沒有新建列）、這之間保留天數清理刪掉了回填列（淨增不到一列）
  const backfillDone =
    unclear !== null &&
    unclear.rowsBefore !== null &&
    backfilledRows !== null &&
    backfilledRows > unclear.rowsBefore;
  useLayoutEffect(() => {
    if (backfillDone) setUnclear(null);
  }, [backfillDone]);

  const handleBackfill = useCallback(async () => {
    const rowsBefore = backfilledRows;
    setUnclear(null);
    if (isOffline) {
      setErrorMessage(t.starHistory.offlineNoBackfill);
      return;
    }

    try {
      setBackfilling(true);
      setErrorMessage(null);
      setSuccessMessage(null);
      const result = await backfillStarHistory(repoId);
      if (result.success) {
        setSuccessMessage(
          t.starHistory.backfillComplete.replace("{count}", String(result.snapshots_created))
        );
        // 回填完成後重新載入狀態（失敗不應歸因於回填本身）
        try {
          await onSuccess();
        } catch (refreshErr) {
          logger.warn("[BackfillAction] 回填成功但刷新失敗:", refreshErr);
        }
        // 這個 repo 每個範圍的圖表都重讀（同失敗那條路）：只重讀目前這個範圍的話，
        // 切到之前看過的其他範圍（例如「全部」），5 分鐘內還是回填前的資料。比較頁的圖表也是從快照算的
        void queryClient.invalidateQueries({ queryKey: queryKeys.starsChart.repo(repoId) });
        void queryClient.invalidateQueries({ queryKey: queryKeys.comparison.all });
        invalidateLatestStars(queryClient);
      } else {
        // 後端確定沒有寫入（拒絕回填），不用重讀；message 是英文內部用語，不上畫面
        setErrorMessage(describeRefusal(result, t));
      }
    } catch (err) {
      logger.error("[BackfillAction] 回填失敗:", err);
      const message = getBackfillErrorMessage(err, t);
      if (isRequestTimeout(err)) setUnclear({ message, rowsBefore });
      else setErrorMessage(message);
      // 失敗也可能已經寫了：重讀這個 repo 的圖表、比較頁的圖表與回填狀態（徽章的「已有歷史資料 (N 天)」），逾時時伺服器多半還在做，
      // 接下來一陣子定期重讀。走 queryClient（元件卸載後仍有效）；這裡的說明是自己的 state，狀態讀回來不會清掉它
      const reload = () => {
        void queryClient.invalidateQueries({ queryKey: queryKeys.starsChart.repo(repoId) });
        void queryClient.invalidateQueries({ queryKey: queryKeys.comparison.all });
        void queryClient.invalidateQueries({ queryKey: queryKeys.backfill.status(repoId) });
        invalidateLatestStars(queryClient);
      };
      reload();
      if (isRequestTimeout(err)) keepRefetchingAfterTimeout(reload);
    } finally {
      setBackfilling(false);
    }
  }, [repoId, isOffline, t, onSuccess, queryClient, backfilledRows]);

  return {
    backfilling,
    errorMessage,
    successMessage,
    warningMessage: unclear?.message ?? null,
    handleBackfill,
  };
}
