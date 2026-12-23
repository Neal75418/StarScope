/**
 * 通用收合狀態 hook，持久化到 localStorage。
 */

import { useState, useCallback } from "react";

export function useCollapsible(storageKey: string, defaultCollapsed = false) {
  const [collapsed, setCollapsed] = useState<boolean>(() => {
    try {
      const stored = localStorage.getItem(storageKey);
      if (stored === "true" || stored === "false") return stored === "true";
    } catch {
      // 讀不到就用預設值
    }
    return defaultCollapsed;
  });

  const toggle = useCallback(() => {
    setCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(storageKey, String(next));
      } catch {
        // 存不進去只是下次打開不記得，現在照樣收合或展開
      }
      return next;
    });
  }, [storageKey]);

  return { collapsed, toggle };
}
