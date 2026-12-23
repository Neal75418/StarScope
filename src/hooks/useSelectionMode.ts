/**
 * 多選模式的狀態，兩頁共用：探索頁批次加入追蹤清單，追蹤清單頁批次加入分類、重新整理、取消追蹤。
 */

import { useState, useCallback } from "react";

interface SelectionState {
  isActive: boolean;
  selectedIds: Set<number>;
  /** 第幾次進入選取模式：離開不變、再進入加一。批次做完時看它分辨現在的選取是不是送出時那一段 */
  session: number;
}

const NOTHING_SELECTED: Set<number> = new Set();

/** 拿掉 ids 之後的選取；一個都沒拿掉時回原本那一份（不觸發重新渲染） */
function without(selectedIds: Set<number>, ids: number[]): Set<number> {
  const next = new Set(selectedIds);
  for (const id of ids) next.delete(id);
  return next.size === selectedIds.size ? selectedIds : next;
}

export function useSelectionMode() {
  // 模式、選取與 session 放在同一份 state：finish 要依拿掉之後還剩什麼決定要不要離開、deselect 與 finish 要對 session，
  // 分開的 state 在 updater 裡讀不到彼此
  const [state, setState] = useState<SelectionState>({
    isActive: false,
    selectedIds: NOTHING_SELECTED,
    session: 0,
  });
  const { session } = state;

  const enter = useCallback(() => {
    setState((prev) => ({ isActive: true, selectedIds: new Set(), session: prev.session + 1 }));
  }, []);

  const exit = useCallback(() => {
    setState((prev) => ({ isActive: false, selectedIds: NOTHING_SELECTED, session: prev.session }));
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

  // deselect 與 finish 記住建立當下的 session，批次按下時拿到的就是那時的兩個函式。處理中使用者離開又重新進入的話
  // session 已經不同，做完時不動新的選取（就算又勾了同一個也一樣）；同一個 session 裡又選的照樣留著

  /**
   * 從當下的選取拿掉這幾個（批次做完的）。不用按下時的那一份整組換掉：處理中使用者可能又選了別的、或離開了選取模式
   */
  const deselect = useCallback(
    (ids: number[]) => {
      setState((prev) => {
        if (prev.session !== session) return prev;
        const next = without(prev.selectedIds, ids);
        return next === prev.selectedIds ? prev : { ...prev, selectedIds: next };
      });
    },
    [session]
  );

  /**
   * 批次全部完成：拿掉這幾個，剩下的選取因此空了才離開選取模式（處理中又選的留著）。
   * 這幾個都已經不在選取裡時（處理中取消勾選了，或換了篩選、搜尋被修掉）不離開：這一批沒動到現在的選取，
   * 選取模式照使用者留下的樣子
   */
  const finish = useCallback(
    (ids: number[]) => {
      setState((prev) => {
        if (prev.session !== session) return prev;
        const next = without(prev.selectedIds, ids);
        if (next === prev.selectedIds) return prev;
        return next.size === 0
          ? { isActive: false, selectedIds: NOTHING_SELECTED, session: prev.session }
          : { ...prev, selectedIds: next };
      });
    },
    [session]
  );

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
