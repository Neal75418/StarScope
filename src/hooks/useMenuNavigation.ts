/**
 * role="menu" 的鍵盤操作：打開時焦點移到第一個選項；上下鍵在選項間移動、到底繞回另一頭，
 * Home／End 跳到第一個、最後一個
 */

import { useCallback, useEffect } from "react";
import type { KeyboardEvent, RefObject } from "react";

export function useMenuNavigation(
  menuRef: RefObject<HTMLElement | null>,
  // 選單有畫在畫面上才是 true。選項後來才到的話，到的那一刻才變成 true，焦點那時才移進去
  open: boolean
): (event: KeyboardEvent) => void {
  useEffect(() => {
    if (!open) return;
    menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
  }, [open, menuRef]);

  return useCallback(
    (event: KeyboardEvent) => {
      if (!menuRef.current) return;
      const items = Array.from(menuRef.current.querySelectorAll<HTMLElement>('[role="menuitem"]'));
      if (items.length === 0) return;

      const index = items.indexOf(document.activeElement as HTMLElement);

      switch (event.key) {
        case "ArrowDown":
          event.preventDefault();
          items[index === -1 ? 0 : (index + 1) % items.length]?.focus();
          break;
        case "ArrowUp":
          event.preventDefault();
          items[
            index === -1 ? items.length - 1 : (index - 1 + items.length) % items.length
          ]?.focus();
          break;
        case "Home":
          event.preventDefault();
          items[0]?.focus();
          break;
        case "End":
          event.preventDefault();
          items[items.length - 1]?.focus();
          break;
      }
    },
    [menuRef]
  );
}
