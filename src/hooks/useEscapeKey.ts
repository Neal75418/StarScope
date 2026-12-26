/**
 * 按下 Esc 時呼叫 handler（關閉對話框、下拉選單這類浮層）。
 * handler 是 null 時只擋下按鍵、不做事，例如對話框正在處理、還不能關的時候。
 */

import { useEffect } from "react";
import { isImeKeydown } from "../lib/repeatKeyGuard";

export function useEscapeKey(
  handler: ((event: KeyboardEvent) => void) | null,
  enabled = true
): void {
  useEffect(() => {
    if (!enabled) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // 輸入法組字到一半的 Esc 是取消組字，不是關閉浮層（判斷跟擋重複共用，為什麼要看 keyCode 見 isImeKeydown）
      if (isImeKeydown(event)) return;
      // 不擋下的話 macOS 也會收到這個 Esc，全螢幕時關掉浮層的同時會退出全螢幕
      event.preventDefault();
      handler?.(event);
    };

    // capture 階段：對話框會擋掉框內 keydown 往上傳（不讓頁面的快捷鍵收到），
    // 掛在 bubble 階段的話，焦點在框內時永遠收不到 Esc
    document.addEventListener("keydown", handleKeyDown, true);

    return () => {
      document.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [handler, enabled]);
}
