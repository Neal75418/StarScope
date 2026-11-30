/**
 * GitHub OAuth Device Flow 連線管理。
 */

import { useState, useCallback } from "react";
import { safeOpenUrl } from "../utils/url";
import type { DeviceCodeResponse } from "../api/client";
import { initiateDeviceFlow, disconnectGitHub } from "../api/client";
import { describeWriteFailure, failureTone, isRequestTimeout } from "../utils/writeFailure";
import type { FailureNotice } from "../utils/writeFailure";
import { keepRefetchingAfterTimeout } from "../lib/react-query";
import type { LoadStatus } from "../lib/react-query";
import { useI18n } from "../i18n";
import { useConnectionStatus } from "./useConnectionStatus";
import { useUserCodeActions } from "./useUserCodeActions";
import { useDeviceFlowPolling } from "./useDeviceFlowPolling";
import { logger } from "../utils/logger";

/**
 * 使用者發起、進行中的流程。idle 時卡片照連線狀態的讀取結果顯示；其他時候照流程顯示，
 * 共用查詢的重讀（診斷區塊每分鐘一次）蓋不掉進行中的 Device Flow。代碼只在等待授權時存在
 */
export type ConnectionFlow =
  | { kind: "idle" }
  | { kind: "connecting" }
  | { kind: "awaiting_auth"; deviceCode: DeviceCodeResponse }
  | { kind: "disconnecting" };

const IDLE: ConnectionFlow = { kind: "idle" };

/** 寫入失敗的說明。逾時（不確定有沒有做完）用 warning */
export type ConnectionBanner = FailureNotice;

interface UseGitHubConnectionResult {
  flow: ConnectionFlow;
  status: ReturnType<typeof useConnectionStatus>["status"];
  load: LoadStatus;
  banner: ConnectionBanner | null;
  pollStatus: string;
  copied: boolean;
  refresh: () => Promise<void>;
  startDeviceFlow: () => Promise<void>;
  cancelAuth: () => void;
  handleDisconnect: () => Promise<void>;
  copyUserCode: () => void;
  openGitHubManually: () => Promise<void>;
  clearBanner: () => void;
}

export function useGitHubConnection(): UseGitHubConnectionResult {
  const { t } = useI18n();
  const { status, load, setStatus, refresh } = useConnectionStatus();
  const [flow, setFlow] = useState<ConnectionFlow>(IDLE);
  const [banner, setBanner] = useState<ConnectionBanner | null>(null);
  const [pollStatus, setPollStatus] = useState<string>("");
  const deviceCode = flow.kind === "awaiting_auth" ? flow.deviceCode : null;

  const { copied, copyUserCode, openGitHubManually } = useUserCodeActions(deviceCode);

  const handlePollingSuccess = useCallback(
    (newStatus: typeof status) => {
      setStatus(newStatus);
      setFlow(IDLE);
    },
    [setStatus]
  );

  const handlePollingError = useCallback(() => {
    setBanner({ message: t.githubConnection.errors.failed, tone: "error" });
    setFlow(IDLE);
  }, [t]);

  const handlePollingExpired = useCallback(() => {
    setBanner({ message: t.githubConnection.errors.expired, tone: "error" });
    setFlow(IDLE);
  }, [t]);

  const { startPolling, stopPolling, resetInterval } = useDeviceFlowPolling({
    onSuccess: handlePollingSuccess,
    onError: handlePollingError,
    onExpired: handlePollingExpired,
    setPollStatus,
  });

  const startDeviceFlow = useCallback(async () => {
    setFlow({ kind: "connecting" });
    setBanner(null);
    setPollStatus("");
    resetInterval();

    try {
      const result = await initiateDeviceFlow();
      setFlow({ kind: "awaiting_auth", deviceCode: result });

      try {
        await safeOpenUrl(result.verification_uri);
      } catch (openErr) {
        logger.warn("[GitHubConnection] 自動開啟瀏覽器失敗:", openErr);
      }

      startPolling(result.device_code, result.interval, result.expires_in);
    } catch (err) {
      // 回到照連線狀態顯示（未連線的卡片，可以再按一次連結）；後端的原字不上畫面
      setFlow(IDLE);
      setBanner({
        message: describeWriteFailure(err, t, {
          notDone: t.githubConnection.errors.startFailed,
          timedOut: t.githubConnection.errors.startTimedOut,
        }),
        tone: "error",
      });
    }
  }, [t, startPolling, resetInterval]);

  const cancelAuth = useCallback(() => {
    stopPolling();
    setPollStatus("");
    setFlow(IDLE);
  }, [stopPolling]);

  const handleDisconnect = useCallback(async () => {
    setFlow({ kind: "disconnecting" });
    setBanner(null);

    try {
      await disconnectGitHub();
      setStatus(null);
    } catch (err) {
      // 逾時時伺服器可能已經做完：說不確定、用 warning，並定期重讀一陣子；其他失敗也重讀，卡片照讀到的顯示
      const timedOut = isRequestTimeout(err);
      setBanner({
        message: describeWriteFailure(err, t, {
          notDone: t.githubConnection.errors.disconnectFailed,
          timedOut: t.githubConnection.errors.disconnectTimedOut,
        }),
        tone: failureTone(err),
      });
      void refresh();
      if (timedOut) keepRefetchingAfterTimeout(() => void refresh());
    } finally {
      setFlow(IDLE);
    }
  }, [t, setStatus, refresh]);

  const clearBanner = useCallback(() => setBanner(null), []);

  return {
    flow,
    status,
    load,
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
  };
}
