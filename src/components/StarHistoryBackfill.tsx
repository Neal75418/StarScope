/**
 * Star 歷史回填元件，管理 backfill 狀態與操作。
 */

import { useI18n } from "../i18n";
import { formatRelativeTime, MAX_STARS_FOR_BACKFILL } from "../utils/backfillHelpers";
import { useBackfillStatus } from "../hooks/useBackfillStatus";
import { useBackfillAction } from "../hooks/useBackfillAction";
import { BackfillStatusBadge } from "./BackfillStatusBadge";
import { BackfillControls } from "./BackfillControls";
import { BackfillMessages } from "./BackfillMessages";
import { LoadError } from "./LoadError";

interface StarHistoryBackfillProps {
  repoId: number;
  currentStars: number | null;
}

export function StarHistoryBackfill({ repoId, currentStars }: StarHistoryBackfillProps) {
  const { t, language } = useI18n();

  // 依 star 數判斷是否需要顯示
  const exceedsStarLimit = currentStars !== null && currentStars > MAX_STARS_FOR_BACKFILL;

  const { status, loading, error, isOffline, lastUpdated, loadStatus, statusLoad } =
    useBackfillStatus(repoId, exceedsStarLimit);

  const { backfilling, errorMessage, successMessage, warningMessage, handleBackfill } =
    useBackfillAction({
      repoId,
      isOffline,
      onSuccess: loadStatus,
      backfilledRows: status?.backfilled_rows ?? null,
    });

  // star 數超過上限時不顯示
  if (exceedsStarLimit) {
    return null;
  }

  // 還沒讀到狀態（等回應或等連線恢復）。讀不到之後按重試不算（見 useBackfillStatus 的 loading）：重試鈕（與焦點）
  // 要留在原處顯示重試中
  if (loading) {
    return (
      <div className="star-history-backfill">
        <span className="backfill-status checking">{t.starHistory.checking}</span>
      </div>
    );
  }

  // 狀態顯示不符合資格時不渲染
  if (status && !status.can_backfill) {
    return null;
  }

  const lastUpdatedText = formatRelativeTime(
    lastUpdated,
    t.relativeTime.justNow,
    t.relativeTime.suffix
  );

  return (
    <div className={`star-history-backfill ${isOffline ? "offline" : ""}`}>
      <BackfillMessages
        isOffline={isOffline}
        // 回填失敗的原因優先；沒有時才是讀狀態那邊的說明（離線）
        error={errorMessage ?? error}
        successMessage={successMessage}
        warningMessage={warningMessage}
        t={t}
      />
      {/* 讀不到狀態（引擎連得到，只是伺服器錯誤或逾時）：說讀不到並給重試；回填鈕照常可以按 */}
      {statusLoad.failed && !isOffline && (
        <LoadError
          // 畫面上有之前讀到的狀態才說沒有更新成功。讀到過也可能是 null（404、第一次就連不上），那時沒有狀態可看，說讀不到
          message={
            status !== null ? t.starHistory.statusRefreshFailed : t.starHistory.statusLoadFailed
          }
          onRetry={statusLoad.retry}
          isRetrying={statusLoad.inProgress}
        />
      )}

      {status && (
        <BackfillStatusBadge
          repoId={repoId}
          status={status}
          lastUpdated={lastUpdated}
          lastUpdatedText={lastUpdatedText}
          t={t}
          language={language}
        />
      )}

      <BackfillControls
        repoId={repoId}
        handleBackfill={handleBackfill}
        loadStatus={loadStatus}
        backfilling={backfilling}
        isOffline={isOffline}
        loading={statusLoad.inProgress}
        maxStars={MAX_STARS_FOR_BACKFILL}
        t={t}
      />
    </div>
  );
}
