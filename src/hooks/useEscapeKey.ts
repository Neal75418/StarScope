/**
 * 按下 Esc 時呼叫 handler（關閉對話框、下拉選單這類浮層）。
 */

import { useEffect } from "react";
import { isImeKeydown } from "../lib/repeatKeyGuard";

export function useEscapeKey(handler: (event: KeyboardEvent) => void, enabled = true): void {
  useEffect(() => {
    if (!enabled) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // 輸入法組字到一半的 Esc 是取消組字，不是關閉浮層（判斷跟擋重複共用，為什麼要看 keyCode 見 isImeKeydown）
      if (isImeKeydown(event)) return;
      handler(event);
    };

    // capture 階段：對話框會擋掉框內 keydown 往上傳（不讓頁面的快捷鍵收到），
    // 掛在 bubble 階段的話，焦點在框內時永遠收不到 Esc
    document.addEventListener("keydown", handleKeyDown, true);

    return () => {
      document.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [handler, enabled]);
}
