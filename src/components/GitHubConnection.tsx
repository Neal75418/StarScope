/**
 * GitHub 連線元件，使用 OAuth Device Flow 驗證，管理帳號連線狀態。
 */

import { useI18n, interpolate } from "../i18n";
import { useGitHubConnection } from "../hooks/useGitHubConnection";
import { useAppStatus } from "../contexts/AppStatusContext";
import { LoadError } from "./LoadError";
import { ApiError } from "../api/types";
import { ERROR_CODES } from "../constants/errorCodes";
import { isTokenNotDeleted } from "../utils/writeFailure";
import {
  ConnectionLoading,
  ConnectionDisconnected,
  ConnectionConnecting,
  ConnectionAwaitingAuth,
  ConnectionConnected,
  ErrorBanner,
  cardRescueRef,
} from "./github-connection";

export function GitHubConnection() {
  const { t } = useI18n();
  const { level } = useAppStatus();
  const {
    flow,
    status,
    load,
    loadError,
    banner,
    pollStatus,
    copied,
    refresh,
    startDeviceFlow,
    cancelAuth,
    handleDisconnect,
    copyUserCode,
    openGitHubManually,
    clearBanner,
  } = useGitHubConnection();

  // 使用者發起的流程進行中時照流程顯示；其他時候照連線狀態的讀取結果
  const renderCard = () => {
    if (flow.kind === "connecting") return <ConnectionConnecting />;
    if (flow.kind === "awaiting_auth") {
      return (
        <ConnectionAwaitingAuth
          deviceCode={flow.deviceCode}
          pollStatus={pollStatus}
          copied={copied}
          onCopy={copyUserCode}
          onOpenManually={openGitHubManually}
          onCancel={cancelAuth}
        />
      );
    }
    if (flow.kind === "disconnecting") return <ConnectionLoading />;
    if (!load.ready) {
      // 第一次就讀不到：說讀不到並給重試，重試中說明與按鈕留著；後端的原字不上畫面（跟趨勢頁讀不到時一樣）。各種原因：
      // - 連不上資料引擎：重試在等它恢復
      // - 502：後端確認不了 GitHub 那端（逾時、連不上、回了錯誤）。token 還在，不給「連接 GitHub」，說是 GitHub 那端。
      //   其中 GitHub 拒絕（403）可能是短時間內請求太多，也可能是 token 已失效、而 GitHub 暫時擋下這個帳號的所有驗證：
      //   擋的期間同一個帳號重新連結拿到的新 token 一樣被拒；解除之後檢查拿到 401 的話，後端清掉 token，卡片就換成未連線
      // - TOKEN_UNREADABLE：讀不到存 token 的 Keyring（被鎖住、沒有允許存取）。不等於沒連結，也不給「連接 GitHub」
      //   （重跑一次連結，存回 Keyring 時可能一樣失敗）
      // - TOKEN_NOT_DELETED：GitHub 回 401、Keyring 裡的 token 卻刪不掉，或確認不了刪掉沒有。當成 token 還在，
      //   連結與斷開都碰同一個 Keyring，也都不給，解鎖或允許之後重試
      if (!load.failed) return <ConnectionLoading />;
      const sidecarDown = level === "sidecar-down";
      const upstream = loadError instanceof ApiError && loadError.status === 502;
      const forbidden = upstream && loadError.code === ERROR_CODES.GITHUB_FORBIDDEN;
      const tokenUnreadable =
        loadError instanceof ApiError && loadError.code === ERROR_CODES.TOKEN_UNREADABLE;
      const tokenNotDeleted = isTokenNotDeleted(loadError);
      return (
        <>
          <LoadError
            testId="github-status-load-error"
            message={interpolate(t.failure.withCause, {
              outcome: t.githubConnection.loadFailed,
              cause: sidecarDown
                ? t.status.sidecarDown
                : tokenUnreadable
                  ? t.failure.tokenUnreadable
                  : tokenNotDeleted
                    ? t.githubConnection.statusTokenNotDeleted
                    : forbidden
                      ? t.githubConnection.statusForbidden
                      : upstream
                        ? t.failure.githubUnavailable
                        : t.failure.retry,
            })}
            onRetry={load.retry}
            isRetrying={load.inProgress}
          />
          {/* 一直被拒絕（例如帳號被 GitHub 限制）時重試沒有用，要改連其他帳號得先斷開：斷開只刪本機的 token、不用連 GitHub。
              GitHub 連不上時不給：重新連結一樣要 GitHub；資料引擎沒回應時也不給：斷開也要它 */}
          {forbidden && !sidecarDown && (
            <div
              className="github-status"
              data-testid="github-status-forbidden-way-out"
              ref={cardRescueRef}
            >
              <div className="status-content">
                <div className="status-hint">{t.githubConnection.forbiddenWayOut}</div>
              </div>
              <button onClick={() => void handleDisconnect()} className="btn btn-danger">
                {t.githubConnection.disconnect}
              </button>
            </div>
          )}
        </>
      );
    }
    return (
      <>
        {/* 讀到之後重讀失敗（診斷區塊每分鐘共用這個查詢重讀）：保留讀到的狀態，另外說沒有更新成功 */}
        {load.failed && (
          <LoadError
            testId="github-status-refresh-failed"
            message={t.githubConnection.refreshFailed}
            onRetry={load.retry}
            isRetrying={load.inProgress}
          />
        )}
        {status?.connected ? (
          <ConnectionConnected
            status={status}
            onDisconnect={handleDisconnect}
            onRefresh={refresh}
          />
        ) : (
          <ConnectionDisconnected onConnect={startDeviceFlow} />
        )}
      </>
    );
  };

  return (
    <div className="github-connection" data-focus-region>
      <div className="section-header">
        <h3 tabIndex={-1} data-focus-landing>
          {t.githubConnection.title}
        </h3>
      </div>

      {banner && <ErrorBanner error={banner.message} tone={banner.tone} onDismiss={clearBanner} />}

      {renderCard()}
    </div>
  );
}
