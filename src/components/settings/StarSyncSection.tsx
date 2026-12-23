/**
 * Star 同步設定區塊。
 *
 * 顯示上「什麼都沒發生」必須說得出原因：沒有或讀不到 token、已有一輪在跑、取得失敗、GitHub 回傳 0 筆、
 * 途中在 app 裡加入了同一個 repo 時，同步這一輪不動追蹤清單（各自的說明在翻譯檔的 starSync.skipped）。
 * 只顯示「完成」的話，使用者會以為 GitHub 上真的沒有變動。
 */
import { useI18n } from "../../i18n";
import { useStarSync } from "../../hooks/useStarSync";
import { formatRelativeTime } from "../../utils/format";
import { describeWriteFailure, failureTone } from "../../utils/writeFailure";
import { LoadError } from "../LoadError";
import { focusRescueRef } from "../../lib/focusRescue";

// 待處理的都處理完（或背景同步重算過）時整塊拿掉：鍵盤焦點移到這一區的標題。不移到「立即同步」：接著按 Enter 會再同步一次
const pendingRescueRef = focusRescueRef({ to: ["region"] });

export function StarSyncSection() {
  const { t } = useI18n();
  const copy = t.settings.starSync;
  const {
    status,
    statusLoad,
    sync,
    isSyncing,
    lastResult,
    failure,
    resolve,
    isResolving,
    lastResolve,
    isBusyNow,
  } = useStarSync();
  // 三顆按鈕在同步或處理清單時都用 aria-disabled、不用 disabled（理由見 useInFlight），按了也不送由各自的 onClick 擋
  const busy = isSyncing || isResolving;
  // 說明照是哪個動作失敗：後端的原字不上畫面；逾時只是不確定有沒有做完，用警告色、role=status
  const failureCopy =
    failure?.kind === "star"
      ? copy.resolveStarFailed
      : failure?.kind === "archive"
        ? copy.resolveArchiveFailed
        : copy.syncFailed;
  const failureMessage = failure ? describeWriteFailure(failure.error, t, failureCopy) : null;
  const warning = failure !== null && failureTone(failure.error) === "warning";

  // 清單從同步狀態讀：後端存著最近一次同步（手動或背景）留下的，背景同步列出的也看得到，離開設定頁也不會不見
  const pending = status?.pending_local_only ?? [];
  const nameHeld = status?.name_held ?? [];
  const nameHeldByDeleted = status?.name_held_by_deleted ?? [];
  // 上一次清單動作沒處理到的，只說目前清單上還有的：背景同步重算過、已經用新名稱列出的就不再提
  const notOnGitHub = (lastResolve?.not_on_github ?? []).filter((n) => pending.includes(n));
  const renamedOrGone = (lastResolve?.not_found ?? []).filter((n) => pending.includes(n));

  const skippedMessage =
    lastResult?.skipped_reason != null
      ? (copy.skipped as Record<string, string>)[lastResult.skipped_reason]
      : null;

  return (
    <div className="settings-section" data-testid="star-sync-section" data-focus-region>
      <div className="settings-section-header">
        <div>
          <h2 tabIndex={-1} data-focus-landing>
            {copy.title}
          </h2>
          <p className="settings-description">{copy.description}</p>
        </div>
        <div className="settings-section-actions">
          <button
            className="btn btn-primary"
            data-testid="star-sync-btn"
            // 處理清單時也停用：同一把鎖，按了只會說已有一輪在進行（背景收集器的同步由後端的鎖擋）
            aria-disabled={busy}
            onClick={() => {
              if (isBusyNow()) return;
              void sync().catch(() => undefined);
            }}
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
            : // 首次同步跑過、有待決定的就還不算完成：說「尚未同步」的話，追蹤清單明明已經多了一批
              pending.length > 0
              ? copy.firstSyncPending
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

      {/* 同步進行中按鈕停用：同步拿到 starred 之後清單先被處理完的話，這輪同步會把剛加星的封存
          （後端用同一把鎖擋，背景收集器的同步就靠那個；這裡讓手動同步時不用撞上 409） */}
      {pending.length > 0 && (
        <div className="settings-subsection" data-testid="star-sync-pending" ref={pendingRescueRef}>
          <h3>{copy.pendingTitle}</h3>
          <p className="settings-description">{copy.pendingHint}</p>
          <ul className="settings-plain-list">
            {pending.map((fullName) => (
              <li key={fullName}>{fullName}</li>
            ))}
          </ul>
          {/* 上一次清單動作沒處理到的：說明為什麼還留在清單上，不然看起來像按了沒反應 */}
          {notOnGitHub.length > 0 && (
            <p className="settings-description" data-testid="star-sync-pending-not-on-github">
              {copy.pendingNotOnGitHub} {notOnGitHub.join(", ")}
            </p>
          )}
          {renamedOrGone.length > 0 && (
            <p className="settings-description" data-testid="star-sync-pending-renamed">
              {copy.pendingRenamed} {renamedOrGone.join(", ")}
            </p>
          )}
          <div className="settings-section-actions">
            <button
              className="btn btn-sm"
              data-testid="star-sync-pending-star"
              aria-disabled={busy}
              onClick={() => {
                if (isBusyNow()) return;
                void resolve("star", pending).catch(() => undefined);
              }}
            >
              {copy.pendingStar}
            </button>
            <button
              className="btn btn-sm"
              data-testid="star-sync-pending-archive"
              aria-disabled={busy}
              onClick={() => {
                if (isBusyNow()) return;
                void resolve("archive", pending).catch(() => undefined);
              }}
            >
              {copy.pendingArchive}
            </button>
          </div>
        </div>
      )}

      {/* 計數只算加入了的：沒列出來的話，看起來像 GitHub 上的都加進來了。兩種的處理方式不同：
          佔名的舊專案 GitHub 上已經刪掉（後端用 id 問過）才叫人永久刪除；其他的下次同步會再試 */}
      {(nameHeldByDeleted.length > 0 || nameHeld.length > 0) && (
        <div className="settings-subsection" data-testid="star-sync-name-held">
          <h3>{copy.nameHeldTitle}</h3>
          {nameHeldByDeleted.length > 0 && (
            <div data-testid="star-sync-name-held-deleted">
              <p className="settings-description">{copy.nameHeldByDeletedHint}</p>
              <ul className="settings-plain-list">
                {nameHeldByDeleted.map((fullName) => (
                  <li key={fullName}>{fullName}</li>
                ))}
              </ul>
            </div>
          )}
          {nameHeld.length > 0 && (
            <div data-testid="star-sync-name-held-retry">
              <p className="settings-description">{copy.nameHeldHint}</p>
              <ul className="settings-plain-list">
                {nameHeld.map((fullName) => (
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
