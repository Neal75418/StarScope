/**
 * 應用狀態 Context，統一管理降級狀態。
 * 所有頁面透過 useAppStatus() 取得目前的降級狀態。
 */

import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ReactNode } from "react";
import { useOnlineStatus } from "../hooks/useOnlineStatus";
import { startSidecarConnection, useSidecarBlock, useSidecarPhase } from "../api/sidecarConnection";
import type { SidecarBlock } from "../api/sidecarConnection";

import { RATE_LIMITED_EVENT } from "../constants/events";

/** 應用降級狀態。 */
export type DegradationLevel =
  "online" | "offline" | "sidecar-starting" | "sidecar-down" | "rate-limited";

/** 降級狀態橫幅訊息的 i18n key。 */
export type StatusMessageKey =
  | "offline"
  | "sidecarStarting"
  | "sidecarDown"
  | "sidecarPortInUse"
  | "sidecarSpawnFailed"
  | "sidecarStopped"
  | "rateLimited";

export interface AppStatus {
  /** 當前降級等級。 */
  level: DegradationLevel;
  /** 是否應顯示全域橫幅。 */
  showBanner: boolean;
  /** 橫幅訊息 key（對應 i18n status section）。 */
  bannerMessage: StatusMessageKey | null;
  /** Sidecar 是否可用。 */
  isSidecarUp: boolean;
  /** 是否在線。 */
  isOnline: boolean;
}

/** Rate limit 橫幅自動消失時間（毫秒）。 */
const RATE_LIMIT_BANNER_DURATION_MS = 60_000;

/** Rust 回報的原因決定橫幅說什麼；沒有原因就是一般的「資料引擎沒有回應，正在自動重試…」 */
function downMessage(block: SidecarBlock | null): StatusMessageKey {
  switch (block?.kind) {
    case "port_in_use":
      return "sidecarPortInUse";
    case "spawn_failed":
      return "sidecarSpawnFailed";
    case "exited":
      return "sidecarStopped";
    default:
      return "sidecarDown";
  }
}

const AppStatusContext = createContext<AppStatus | undefined>(undefined);

/** 應用狀態 Provider。 */
export function AppStatusProvider({ children }: { children: ReactNode }) {
  const isOnline = useOnlineStatus();

  // sidecar 連線監測（見 api/sidecarConnection.ts）。用 layout effect：要比子元件查詢的
  // passive effect 先把查詢設成暫停，冷啟動期間發出的查詢才不會先失敗一輪
  useLayoutEffect(() => startSidecarConnection(), []);
  const sidecarPhase = useSidecarPhase();
  const sidecarBlock = useSidecarBlock();
  const isSidecarUp = sidecarPhase === "up";

  // 監聽 rate-limited 事件：apiCall 因為 429 放棄時廣播，本機節流（LOCAL_RATE_LIMIT）的除外
  const [isRateLimited, setRateLimited] = useState(false);
  const rateLimitTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    const handler = () => {
      setRateLimited(true);
      clearTimeout(rateLimitTimerRef.current);
      rateLimitTimerRef.current = setTimeout(
        () => setRateLimited(false),
        RATE_LIMIT_BANNER_DURATION_MS
      );
    };
    window.addEventListener(RATE_LIMITED_EVENT, handler);
    return () => {
      window.removeEventListener(RATE_LIMITED_EVENT, handler);
      clearTimeout(rateLimitTimerRef.current);
    };
  }, []);

  const status = useMemo<AppStatus>(() => {
    // sidecar 的狀態排在斷網前面：sidecar 在本機，它沒在跑才是 app 用不了的原因；
    // 反過來斷網時 sidecar 照樣給得出本機的資料
    if (sidecarPhase === "starting") {
      return {
        level: "sidecar-starting",
        showBanner: true,
        bannerMessage: "sidecarStarting",
        isSidecarUp: false,
        isOnline,
      };
    }
    if (sidecarPhase === "down") {
      return {
        level: "sidecar-down",
        showBanner: true,
        bannerMessage: downMessage(sidecarBlock),
        isSidecarUp: false,
        isOnline,
      };
    }
    if (!isOnline) {
      return {
        level: "offline",
        showBanner: true,
        bannerMessage: "offline",
        isSidecarUp,
        isOnline: false,
      };
    }
    if (isRateLimited) {
      return {
        level: "rate-limited",
        showBanner: true,
        bannerMessage: "rateLimited",
        isSidecarUp,
        isOnline: true,
      };
    }
    return {
      level: "online",
      showBanner: false,
      bannerMessage: null,
      isSidecarUp,
      isOnline: true,
    };
  }, [isOnline, isSidecarUp, sidecarPhase, sidecarBlock, isRateLimited]);

  return <AppStatusContext.Provider value={status}>{children}</AppStatusContext.Provider>;
}

/** 取得應用降級狀態。 */
export function useAppStatus(): AppStatus {
  const ctx = useContext(AppStatusContext);
  if (!ctx) throw new Error("useAppStatus must be used within AppStatusProvider");
  return ctx;
}
