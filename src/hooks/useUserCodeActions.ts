/**
 * 使用者代碼的剪貼簿與 URL 操作。
 */

import { useState, useCallback, useRef, useEffect } from "react";
import { isSafeUrl, safeOpenUrl } from "../utils/url";
import type { DeviceCodeResponse } from "../api/client";
import { CLIPBOARD_FEEDBACK_MS } from "../constants/api";

interface UseUserCodeActionsResult {
  copied: boolean;
  copyUserCode: () => void;
  openGitHubManually: () => Promise<void>;
}

export function useUserCodeActions(
  deviceCode: DeviceCodeResponse | null
): UseUserCodeActionsResult {
  const [copied, setCopied] = useState(false);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  // 卸載後不讓計時器再更新 state
  useEffect(() => {
    return () => {
      if (timeoutRef.current) {
        clearTimeout(timeoutRef.current);
      }
    };
  }, []);

  const copyUserCode = useCallback(() => {
    if (deviceCode?.user_code) {
      void navigator.clipboard.writeText(deviceCode.user_code);
      setCopied(true);
      // 連按時重新計時，不讓前一次的計時器提早收掉「已複製」
      if (timeoutRef.current) {
        clearTimeout(timeoutRef.current);
      }
      timeoutRef.current = setTimeout(() => setCopied(false), CLIPBOARD_FEEDBACK_MS);
    }
  }, [deviceCode]);

  const openGitHubManually = useCallback(async () => {
    if (deviceCode?.verification_uri) {
      try {
        await safeOpenUrl(deviceCode.verification_uri);
      } catch {
        // Tauri opener 不可用時（如 WebView 限制），以瀏覽器開啟作為 fallback。
        // 仍需通過 isSafeUrl 安全檢查，防止開啟惡意 URL。
        if (isSafeUrl(deviceCode.verification_uri)) {
          window.open(deviceCode.verification_uri, "_blank", "noopener,noreferrer");
        }
      }
    }
  }, [deviceCode]);

  return { copied, copyUserCode, openGitHubManually };
}
