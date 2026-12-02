/**
 * GitHub 連線元件，使用 OAuth Device Flow 驗證，管理帳號連線狀態。
 */

import { useI18n, interpolate } from "../i18n";
import { useGitHubConnection } from "../hooks/useGitHubConnection";
import { useAppStatus } from "../contexts/AppStatusContext";
import { LoadError } from "./LoadError";
import { ApiError } from "../api/types";
import {
  ConnectionLoading,
  ConnectionDisconnected,
  ConnectionConnecting,
  ConnectionAwaitingAuth,
  ConnectionConnected,
  ErrorBanner,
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
      // 第一次就讀不到：說讀不到並給重試，重試中說明與按鈕留著。原因同趨勢頁：後端的原字不上畫面，
      // 連不上資料引擎時重試在等它恢復。502 是後端確認不了 GitHub 那端（逾時、連不上、回了錯誤）：token 還在，
      // 不給「連接 GitHub」，說是 GitHub 那端。其中 GitHub 拒絕（403）可能是短時間內請求太多，也可能是 token 已失效、
      // 而 GitHub 暫時擋下這個帳號的所有驗證：擋的期間同一個帳號重新連結拿到的新 token 一樣被拒；解除之後檢查拿到 401 的話，
      // 後端清掉 token，卡片就換成未連線
      return load.failed ? (
        <LoadError
          testId="github-status-load-error"
          message={interpolate(t.failure.withCause, {
            outcome: t.githubConnection.loadFailed,
            cause:
              level === "sidecar-down"
                ? t.status.sidecarDown
                : loadError instanceof ApiError && loadError.status === 502
                  ? loadError.code === "GITHUB_FORBIDDEN"
                    ? t.githubConnection.statusForbidden
                    : t.failure.githubUnavailable
                  : t.failure.retry,
          })}
          onRetry={load.retry}
          isRetrying={load.inProgress}
        />
      ) : (
        <ConnectionLoading />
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
    <div className="github-connection">
      <div className="section-header">
        <h3>{t.githubConnection.title}</h3>
      </div>

      {banner && <ErrorBanner error={banner.message} tone={banner.tone} onDismiss={clearBanner} />}

      {renderCard()}
    </div>
  );
}
