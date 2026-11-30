/**
 * Star 同步設定區塊。
 *
 * 顯示上「什麼都沒發生」必須說得出原因：同步在沒有 token、取得失敗、回傳 0 筆、
 * 或已有一輪在跑時，都會刻意不執行任何移除。這些情況只顯示「完成」會讓使用者
 * 以為 GitHub 上真的沒有變動，而實際上是這一輪根本沒比對。
 */
import { useI18n } from "../../i18n";
import { useStarSync } from "../../hooks/useStarSync";
import { formatRelativeTime } from "../../utils/format";
import { describeWriteFailure, failureTone } from "../../utils/writeFailure";
import { LoadError } from "../LoadError";

export function StarSyncSection() {
  const { t } = useI18n();
  const copy = t.settings.starSync;
  const { status, statusLoad, sync, isSyncing, lastResult, failure, resolve, isResolving } =
    useStarSync();
  // 說明照是哪個動作失敗：後端的原字不上畫面；逾時只是不確定有沒有做完，用警告色、role=status
  const failureCopy =
    failure?.kind === "star"
      ? copy.resolveStarFailed
      : failure?.kind === "archive"
        ? copy.resolveArchiveFailed
        : copy.syncFailed;
  const failureMessage = failure ? describeWriteFailure(failure.error, t, failureCopy) : null;
  const warning = failure !== null && failureTone(failure.error) === "warning";

  const skippedMessage =
    lastResult?.skipped_reason != null
      ? (copy.skipped as Record<string, string>)[lastResult.skipped_reason]
      : null;

  return (
    <div className="settings-section" data-testid="star-sync-section">
      <div className="settings-section-header">
        <div>
          <h2>{copy.title}</h2>
          <p className="settings-description">{copy.description}</p>
        </div>
        <div className="settings-section-actions">
          <button
            className="btn btn-primary"
            data-testid="star-sync-btn"
            disabled={isSyncing}
            onClick={() => void sync().catch(() => undefined)}
          >
            {isSyncing ? copy.syncing : copy.sync}
          </button>
        </div>
      </div>

      {statusLoad.failed && (
        <LoadError
          testId="star-sync-status-error"
          // 讀到過的話「上次同步」那行留在畫面上：說沒有更新成功，沒讀到過才說讀不到
          message={statusLoad.ready ? copy.statusRefreshFailed : copy.statusLoadError}
          isRetrying={statusLoad.inProgress}
          onRetry={statusLoad.retry}
        />
      )}

      {/* 讀到狀態才顯示這行：「尚未同步」在還沒讀到（載入中、查詢暫停、讀不到）時是一句錯的話，
          而使用者無從分辨它是事實還是還沒讀到 */}
      {status !== null && (
        <p className="settings-hint" data-testid="star-sync-stamp">
          {status?.last_sync_at
            ? `${copy.lastSynced} ${formatRelativeTime(status.last_sync_at)}`
            : copy.never}
        </p>
      )}

      {failureMessage !== null && (
        <p
          className={warning ? "settings-error warning" : "settings-error"}
          role={warning ? "status" : "alert"}
        >
          {failureMessage}
        </p>
      )}

      {/* 略過的原因優先於計數：計數全是 0 時，「為什麼」才是使用者要看的 */}
      {skippedMessage ? (
        <p className="settings-hint" data-testid="star-sync-skipped">
          {skippedMessage}
        </p>
      ) : (
        lastResult != null && (
          <p className="settings-hint" data-testid="star-sync-result">
            {copy.resultAdded} {lastResult.added} · {copy.resultRestored} {lastResult.restored} ·{" "}
            {copy.resultRenamed} {lastResult.renamed} · {copy.resultArchived} {lastResult.archived}
          </p>
        )
      )}

      {lastResult != null && lastResult.pending_local_only.length > 0 && (
        <div className="settings-subsection" data-testid="star-sync-pending">
          <h3>{copy.pendingTitle}</h3>
          <p className="settings-description">{copy.pendingHint}</p>
          <ul className="settings-plain-list">
            {lastResult.pending_local_only.map((fullName) => (
              <li key={fullName}>{fullName}</li>
            ))}
          </ul>
          <div className="settings-section-actions">
            <button
              className="btn btn-sm"
              data-testid="star-sync-pending-star"
              disabled={isResolving}
              onClick={() =>
                void resolve("star", lastResult.pending_local_only).catch(() => undefined)
              }
            >
              {copy.pendingStar}
            </button>
            <button
              className="btn btn-sm"
              data-testid="star-sync-pending-archive"
              disabled={isResolving}
              onClick={() =>
                void resolve("archive", lastResult.pending_local_only).catch(() => undefined)
              }
            >
              {copy.pendingArchive}
            </button>
          </div>
        </div>
      )}

      {/* 計數只算加入了的：沒列出來的話，看起來像 GitHub 上的都加進來了。兩種的處理方式不同：
          佔名的舊專案 GitHub 上已經刪掉（後端用 id 問過）才叫人永久刪除；其他的下次同步會再試 */}
      {lastResult != null &&
        (lastResult.name_held_by_deleted.length > 0 || lastResult.name_held.length > 0) && (
          <div className="settings-subsection" data-testid="star-sync-name-held">
            <h3>{copy.nameHeldTitle}</h3>
            {lastResult.name_held_by_deleted.length > 0 && (
              <div data-testid="star-sync-name-held-deleted">
                <p className="settings-description">{copy.nameHeldByDeletedHint}</p>
                <ul className="settings-plain-list">
                  {lastResult.name_held_by_deleted.map((fullName) => (
                    <li key={fullName}>{fullName}</li>
                  ))}
                </ul>
              </div>
            )}
            {lastResult.name_held.length > 0 && (
              <div data-testid="star-sync-name-held-retry">
                <p className="settings-description">{copy.nameHeldHint}</p>
                <ul className="settings-plain-list">
                  {lastResult.name_held.map((fullName) => (
                    <li key={fullName}>{fullName}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
    </div>
  );
}
