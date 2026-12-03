/**
 * Selection Mode 管理：支援多選搜尋結果並批次加入 watchlist。
 */

import { useState, useCallback } from "react";

export function useSelectionMode() {
  const [isActive, setIsActive] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());

  const enter = useCallback(() => {
    setIsActive(true);
    setSelectedIds(new Set());
  }, []);

  const exit = useCallback(() => {
    setIsActive(false);
    setSelectedIds(new Set());
  }, []);

  const toggleSelection = useCallback((id: number) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }, []);

  const selectAll = useCallback((ids: number[]) => {
    setSelectedIds(new Set(ids));
  }, []);

  /**
   * 從當下的選取拿掉這幾個（批次做完的）。不用按下時的那一份整組換掉：處理中使用者可能又選了別的、或離開了選取模式
   */
  const deselect = useCallback((ids: number[]) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const id of ids) next.delete(id);
      return next;
    });
  }, []);

  const clearSelection = useCallback(() => {
    setSelectedIds(new Set());
  }, []);

  /** 修剪 selection，只保留仍在 visibleIds 中的項目 */
  const reconcile = useCallback((visibleIds: Set<number>) => {
    setSelectedIds((prev) => {
      const next = new Set<number>();
      for (const id of prev) {
        if (visibleIds.has(id)) next.add(id);
      }
      return next.size === prev.size ? prev : next;
    });
  }, []);

  return {
    isActive,
    selectedIds,
    selectedCount: selectedIds.size,
    enter,
    exit,
    toggleSelection,
    selectAll,
    deselect,
    clearSelection,
    reconcile,
  };
}
