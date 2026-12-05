/**
 * Selection Mode 管理：支援多選搜尋結果並批次加入 watchlist。
 */

import { useState, useCallback } from "react";

interface SelectionState {
  isActive: boolean;
  selectedIds: Set<number>;
}

const INACTIVE: SelectionState = { isActive: false, selectedIds: new Set() };

/** 拿掉 ids 之後的選取；一個都沒拿掉時回原本那一份（不觸發重新渲染） */
function without(selectedIds: Set<number>, ids: number[]): Set<number> {
  const next = new Set(selectedIds);
  for (const id of ids) next.delete(id);
  return next.size === selectedIds.size ? selectedIds : next;
}

export function useSelectionMode() {
  // 模式與選取放在同一份 state：finish 要依拿掉之後還剩什麼決定要不要離開，兩個分開的 state 在 updater 裡讀不到彼此
  const [state, setState] = useState<SelectionState>(INACTIVE);

  const enter = useCallback(() => {
    setState({ isActive: true, selectedIds: new Set() });
  }, []);

  const exit = useCallback(() => {
    setState(INACTIVE);
  }, []);

  const toggleSelection = useCallback((id: number) => {
    setState((prev) => {
      const next = new Set(prev.selectedIds);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return { ...prev, selectedIds: next };
    });
  }, []);

  const selectAll = useCallback((ids: number[]) => {
    setState((prev) => ({ ...prev, selectedIds: new Set(ids) }));
  }, []);

  /**
   * 從當下的選取拿掉這幾個（批次做完的）。不用按下時的那一份整組換掉：處理中使用者可能又選了別的、或離開了選取模式
   */
  const deselect = useCallback((ids: number[]) => {
    setState((prev) => {
      const next = without(prev.selectedIds, ids);
      return next === prev.selectedIds ? prev : { ...prev, selectedIds: next };
    });
  }, []);

  /**
   * 批次全部完成：拿掉這幾個，剩下的選取因此空了才離開選取模式。處理中使用者可能離開又重新進入、選了別的，
   * 整個離開會把新選的一起清掉；重新進入還沒選任何一個時也不離開（拿掉的不是這一次選的）
   */
  const finish = useCallback((ids: number[]) => {
    setState((prev) => {
      const next = without(prev.selectedIds, ids);
      if (next === prev.selectedIds) return prev;
      return next.size === 0 ? INACTIVE : { ...prev, selectedIds: next };
    });
  }, []);

  const clearSelection = useCallback(() => {
    setState((prev) => ({ ...prev, selectedIds: new Set() }));
  }, []);

  /** 修剪 selection，只保留仍在 visibleIds 中的項目 */
  const reconcile = useCallback((visibleIds: Set<number>) => {
    setState((prev) => {
      const next = new Set<number>();
      for (const id of prev.selectedIds) {
        if (visibleIds.has(id)) next.add(id);
      }
      return next.size === prev.selectedIds.size ? prev : { ...prev, selectedIds: next };
    });
  }, []);

  return {
    isActive: state.isActive,
    selectedIds: state.selectedIds,
    selectedCount: state.selectedIds.size,
    enter,
    exit,
    toggleSelection,
    selectAll,
    deselect,
    finish,
    clearSelection,
    reconcile,
  };
}
