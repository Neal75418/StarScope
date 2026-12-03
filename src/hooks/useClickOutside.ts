/**
 * 偵測點擊元素外部的 hook：在外面按下滑鼠、或焦點移到外面（鍵盤 Tab 出去）時呼叫 handler
 */

import { useEffect } from "react";
import type { RefObject } from "react";

export function useClickOutside<T extends HTMLElement>(
  ref: RefObject<T | null>,
  // focusin 是焦點已經移到外面了：handler 不該再把焦點拉回來
  handler: (event: MouseEvent | FocusEvent) => void,
  enabled = true
): void {
  useEffect(() => {
    if (!enabled) return;

    const handleOutside = (event: MouseEvent | FocusEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) {
        handler(event);
      }
    };

    document.addEventListener("mousedown", handleOutside);
    // 只聽滑鼠的話，用鍵盤 Tab 出去之後選單還開著，再打開別的對話框就兩層一起開、Esc 一起關
    document.addEventListener("focusin", handleOutside);

    return () => {
      document.removeEventListener("mousedown", handleOutside);
      document.removeEventListener("focusin", handleOutside);
    };
  }, [ref, handler, enabled]);
}
