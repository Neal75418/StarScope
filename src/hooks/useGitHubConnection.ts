/**
 * 用 GitHub OAuth Device Flow 連結帳號，也處理中斷連結。
 */

import { useState, useCallback, useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { safeOpenUrl } from "../utils/url";
import type { DeviceCodeResponse } from "../api/client";
import { initiateDeviceFlow, disconnectGitHub } from "../api/client";
import { describeWriteFailure, failureTone, isRequestTimeout } from "../utils/writeFailure";
import type { FailureNotice } from "../utils/writeFailure";
import { keepRefetchingAfterTimeout, queryKeys } from "../lib/react-query";
import type { LoadStatus } from "../lib/react-query";
import { useI18n } from "../i18n";
import { useConnectionStatus } from "./useConnectionStatus";
import { useUserCodeActions } from "./useUserCodeActions";
import { useDeviceFlowPolling } from "./useDeviceFlowPolling";
import { logger } from "../utils/logger";
import { GITHUB_CONNECTION_CHANGED_EVENT } from "../constants/events";

/**
 * 使用者發起、進行中的流程。idle 時卡片照連結狀態的讀取結果顯示；其他時候照流程顯示，
 * 共用查詢的重讀（診斷區塊每分鐘一次）蓋不掉進行中的 Device Flow。代碼只在等待授權時存在
 */
export type ConnectionFlow =
  | { kind: "idle" }
  | { kind: "connecting" }
  | { kind: "awaiting_auth"; deviceCode: DeviceCodeResponse }
  | { kind: "disconnecting" };

const IDLE: ConnectionFlow = { kind: "idle" };

/**
 * 連結、中斷連結失敗或等不到回應時的說明與語氣。只有中斷連結逾時（不確定有沒有斷開）用 warning，
 * 其餘都用 error，開始連結逾時也是
 */
export type ConnectionBanner = FailureNotice;

/** 中斷連結逾時的說明另外記著：之後讀到已經未連結就清掉 */
type BannerState = ConnectionBanner & { clearsOnceDisconnected?: true };

interface UseGitHubConnectionResult {
  flow: ConnectionFlow;
  status: ReturnType<typeof useConnectionStatus>["status"];
  load: LoadStatus;
  loadError: ReturnType<typeof useConnectionStatus>["loadError"];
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
  const { status, load, loadError, setStatus, refresh } = useConnectionStatus();
  const queryClient = useQueryClient();
  // 連結、斷開時後端清掉了星標同步的紀錄與清單（換帳號不能沿用上一個帳號的）：同一頁的星標同步區塊重讀狀態，
  // 上一次同步的結果（計數、「請先連結」）也清掉
  const rereadStarSyncStatus = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.repos.syncStatus() });
    window.dispatchEvent(new Event(GITHUB_CONNECTION_CHANGED_EVENT));
  }, [queryClient]);
  const [flow, setFlow] = useState<ConnectionFlow>(IDLE);
  const [banner, setBanner] = useState<BannerState | null>(null);
  // 中斷連結逾時之後讀到已經未連結＝伺服器後來斷開了：「不確定有沒有中斷連結」清掉（畫上去之前）。
  // 清掉而不是只藏起來：之後又讀到連著（在別處又連上了）也不會又冒出來
  if (banner?.clearsOnceDisconnected && load.ready && !status?.connected) setBanner(null);
  const [pollStatus, setPollStatus] = useState<string>("");
  const deviceCode = flow.kind === "awaiting_auth" ? flow.deviceCode : null;
  // 卡片還在不在（開始連結要等後端拿代碼，這段時間可能離開設定頁）
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const { copied, copyUserCode, openGitHubManually } = useUserCodeActions(deviceCode);

  const handlePollingSuccess = useCallback(
    (newStatus: typeof status) => {
      void (async () => {
        // 卡片 idle 時照連結狀態顯示：先寫好再回到 idle
        await setStatus(newStatus);
        setFlow(IDLE);
        rereadStarSyncStatus();
        // 輪詢只說連上的是誰，剩餘配額要重讀才有
        void refresh();
      })();
    },
    [setStatus, refresh, rereadStarSyncStatus]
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
      // 代碼回來之前就離開設定頁：代碼只顯示在這張卡片上，開瀏覽器、輪詢都用不到
      if (!mountedRef.current) return;
      setFlow({ kind: "awaiting_auth", deviceCode: result });
      // 先開始輪詢再開瀏覽器（輪詢本來就先等一下才問）：開瀏覽器要等系統回應，這段時間代碼已經顯示、可以按取消，
      // 取消作廢的要是已經開始的這次輪詢；反過來的話，取消之後才開始輪詢，代碼的期限到了還跳出過期
      startPolling(result.device_code, result.interval, result.expires_in);

      try {
        await safeOpenUrl(result.verification_uri);
      } catch (openErr) {
        logger.warn("[GitHubConnection] 自動開啟瀏覽器失敗:", openErr);
      }
    } catch (err) {
      // 回到照連結狀態顯示（未連結的卡片，可以再按一次連結）；後端的原字不上畫面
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
      await setStatus(null);
    } catch (err) {
      // 逾時時伺服器可能已經做完：說不確定、用 warning，並定期重讀一陣子；其他失敗也重讀，卡片照讀到的顯示
      const timedOut = isRequestTimeout(err);
      setBanner({
        message: describeWriteFailure(err, t, {
          notDone: t.githubConnection.errors.disconnectFailed,
          timedOut: t.githubConnection.errors.disconnectTimedOut,
        }),
        tone: failureTone(err),
        ...(timedOut && { clearsOnceDisconnected: true }),
      });
      void refresh();
      if (timedOut) keepRefetchingAfterTimeout(() => void refresh());
    } finally {
      setFlow(IDLE);
      // 失敗也重讀：逾時時伺服器可能已經斷開
      rereadStarSyncStatus();
    }
  }, [t, setStatus, refresh, rereadStarSyncStatus]);

  const clearBanner = useCallback(() => setBanner(null), []);

  return {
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
  };
}
