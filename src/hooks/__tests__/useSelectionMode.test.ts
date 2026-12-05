import { describe, it, expect } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { useSelectionMode } from "../useSelectionMode";

describe("useSelectionMode", () => {
  it("starts inactive with no selections", () => {
    const { result } = renderHook(() => useSelectionMode());
    expect(result.current.isActive).toBe(false);
    expect(result.current.selectedIds.size).toBe(0);
    expect(result.current.selectedCount).toBe(0);
  });

  it("enters selection mode and clears selections", () => {
    const { result } = renderHook(() => useSelectionMode());

    act(() => {
      result.current.enter();
    });

    expect(result.current.isActive).toBe(true);
    expect(result.current.selectedIds.size).toBe(0);
  });

  it("exits selection mode and clears selections", () => {
    const { result } = renderHook(() => useSelectionMode());

    act(() => {
      result.current.enter();
      result.current.toggleSelection(1);
    });

    expect(result.current.selectedCount).toBe(1);

    act(() => {
      result.current.exit();
    });

    expect(result.current.isActive).toBe(false);
    expect(result.current.selectedCount).toBe(0);
  });

  it("toggles selection on and off", () => {
    const { result } = renderHook(() => useSelectionMode());

    act(() => {
      result.current.enter();
      result.current.toggleSelection(42);
    });

    expect(result.current.selectedIds.has(42)).toBe(true);
    expect(result.current.selectedCount).toBe(1);

    act(() => {
      result.current.toggleSelection(42);
    });

    expect(result.current.selectedIds.has(42)).toBe(false);
    expect(result.current.selectedCount).toBe(0);
  });

  it("selects multiple items independently", () => {
    const { result } = renderHook(() => useSelectionMode());

    act(() => {
      result.current.enter();
      result.current.toggleSelection(1);
      result.current.toggleSelection(2);
      result.current.toggleSelection(3);
    });

    expect(result.current.selectedCount).toBe(3);
    expect(result.current.selectedIds.has(1)).toBe(true);
    expect(result.current.selectedIds.has(2)).toBe(true);
    expect(result.current.selectedIds.has(3)).toBe(true);
  });

  it("selectAll replaces current selection", () => {
    const { result } = renderHook(() => useSelectionMode());

    act(() => {
      result.current.enter();
      result.current.toggleSelection(99);
    });

    expect(result.current.selectedCount).toBe(1);

    act(() => {
      result.current.selectAll([10, 20, 30]);
    });

    expect(result.current.selectedCount).toBe(3);
    expect(result.current.selectedIds.has(99)).toBe(false);
    expect(result.current.selectedIds.has(10)).toBe(true);
    expect(result.current.selectedIds.has(20)).toBe(true);
    expect(result.current.selectedIds.has(30)).toBe(true);
  });

  it("clearSelection clears all without exiting mode", () => {
    const { result } = renderHook(() => useSelectionMode());

    act(() => {
      result.current.enter();
      result.current.toggleSelection(1);
      result.current.toggleSelection(2);
    });

    expect(result.current.selectedCount).toBe(2);

    act(() => {
      result.current.clearSelection();
    });

    expect(result.current.selectedCount).toBe(0);
    expect(result.current.isActive).toBe(true);
  });

  it("reconcile prunes IDs not in the visible set", () => {
    const { result } = renderHook(() => useSelectionMode());

    act(() => {
      result.current.enter();
      result.current.toggleSelection(1);
      result.current.toggleSelection(2);
      result.current.toggleSelection(3);
    });

    expect(result.current.selectedCount).toBe(3);

    // Simulate dataset change — only IDs 1 and 3 are still visible
    act(() => {
      result.current.reconcile(new Set([1, 3]));
    });

    expect(result.current.selectedCount).toBe(2);
    expect(result.current.selectedIds.has(1)).toBe(true);
    expect(result.current.selectedIds.has(2)).toBe(false);
    expect(result.current.selectedIds.has(3)).toBe(true);
  });

  it("reconcile is a no-op when all selected IDs are still visible", () => {
    const { result } = renderHook(() => useSelectionMode());

    act(() => {
      result.current.enter();
      result.current.toggleSelection(1);
      result.current.toggleSelection(2);
    });

    const prevIds = result.current.selectedIds;

    act(() => {
      result.current.reconcile(new Set([1, 2, 3]));
    });

    // Should be referentially identical (no unnecessary re-render)
    expect(result.current.selectedIds).toBe(prevIds);
  });

  // 批次做完時從當下的選取拿掉做完的：處理中使用者改過的選取（加選、離開選取模式）不能被按下時的那一份蓋掉
  // 批次列在按下時抓住當時的 deselect／finish、做完才呼叫：測試照這樣，在「按下」那一刻從 result.current 拿
  it("deselect takes only the given IDs out of the current selection", () => {
    const { result } = renderHook(() => useSelectionMode());

    act(() => {
      result.current.enter();
      result.current.toggleSelection(1);
      result.current.toggleSelection(2);
      result.current.toggleSelection(3);
    });
    const deselectBatch = result.current.deselect;
    // 批次開始之後才選的
    act(() => {
      result.current.toggleSelection(4);
    });

    act(() => {
      deselectBatch([1, 2]);
    });

    expect([...result.current.selectedIds].sort()).toEqual([3, 4]);
  });

  it("deselect leaves the selection empty when the user has left selection mode meanwhile", () => {
    const { result } = renderHook(() => useSelectionMode());

    act(() => {
      result.current.enter();
      result.current.toggleSelection(1);
      result.current.toggleSelection(2);
    });
    const deselectBatch = result.current.deselect;
    act(() => {
      result.current.exit();
    });

    act(() => {
      deselectBatch([1]);
    });

    expect(result.current.isActive).toBe(false);
    expect(result.current.selectedCount).toBe(0);
  });

  it("deselect leaves alone what was selected after leaving and coming back, even the same one", () => {
    // 重新進入之後的選取不是這一批的：又勾了同一個也是使用者這一次選的
    const { result } = renderHook(() => useSelectionMode());
    act(() => {
      result.current.enter();
      result.current.toggleSelection(1);
      result.current.toggleSelection(2);
    });
    const deselectBatch = result.current.deselect;
    act(() => {
      result.current.exit();
      result.current.enter();
      result.current.toggleSelection(1);
      result.current.toggleSelection(3);
    });

    act(() => {
      deselectBatch([1]);
    });

    expect([...result.current.selectedIds].sort()).toEqual([1, 3]);
  });

  // 批次全部完成：拿掉送出的那幾個，選取因此空了才離開。處理中使用者可能另選了別的、或離開又重新進入
  describe("finish", () => {
    it("takes out the sent IDs and leaves selection mode when nothing else is selected", () => {
      const { result } = renderHook(() => useSelectionMode());
      act(() => {
        result.current.enter();
        result.current.toggleSelection(1);
        result.current.toggleSelection(2);
      });
      const finishBatch = result.current.finish;

      act(() => {
        finishBatch([1, 2]);
      });

      expect(result.current.isActive).toBe(false);
      expect(result.current.selectedCount).toBe(0);
    });

    it("stays in selection mode with what was selected while the batch was being sent", () => {
      const { result } = renderHook(() => useSelectionMode());
      act(() => {
        result.current.enter();
        result.current.toggleSelection(1);
        result.current.toggleSelection(2);
      });
      const finishBatch = result.current.finish;
      act(() => {
        result.current.toggleSelection(3);
      });

      act(() => {
        finishBatch([1, 2]);
      });

      expect(result.current.isActive).toBe(true);
      expect([...result.current.selectedIds]).toEqual([3]);
    });

    it("left and came back meanwhile, selected others: keeps them", () => {
      const { result } = renderHook(() => useSelectionMode());
      act(() => {
        result.current.enter();
        result.current.toggleSelection(1);
        result.current.toggleSelection(2);
      });
      const finishBatch = result.current.finish;
      act(() => {
        result.current.exit();
        result.current.enter();
        result.current.toggleSelection(5);
      });

      act(() => {
        finishBatch([1, 2]);
      });

      expect(result.current.isActive).toBe(true);
      expect([...result.current.selectedIds]).toEqual([5]);
    });

    it("left and came back meanwhile, selected the same one again: keeps it and stays", () => {
      // 拿掉的話選取空了、還會離開選取模式：使用者剛勾的那一個連同選取模式一起不見
      const { result } = renderHook(() => useSelectionMode());
      act(() => {
        result.current.enter();
        result.current.toggleSelection(1);
      });
      const finishBatch = result.current.finish;
      act(() => {
        result.current.exit();
        result.current.enter();
        result.current.toggleSelection(1);
      });

      act(() => {
        finishBatch([1]);
      });

      expect(result.current.isActive).toBe(true);
      expect([...result.current.selectedIds]).toEqual([1]);
    });

    it("came back meanwhile and hasn't selected anything yet: stays in selection mode", () => {
      // 拿掉的不是這一次選的：離開的話，剛按的「選取」會自己跳回去
      const { result } = renderHook(() => useSelectionMode());
      act(() => {
        result.current.enter();
        result.current.toggleSelection(1);
      });
      const finishBatch = result.current.finish;
      act(() => {
        result.current.exit();
        result.current.enter();
      });

      act(() => {
        finishBatch([1]);
      });

      expect(result.current.isActive).toBe(true);
      expect(result.current.selectedCount).toBe(0);
    });

    it("unselected them all meanwhile: stays in selection mode with nothing selected", () => {
      // 這一批沒動到現在的選取（處理中取消勾選了，或換了篩選被修掉）：選取模式照使用者留下的樣子
      const { result } = renderHook(() => useSelectionMode());
      act(() => {
        result.current.enter();
        result.current.toggleSelection(1);
      });
      const finishBatch = result.current.finish;
      act(() => {
        result.current.toggleSelection(1);
      });

      act(() => {
        finishBatch([1]);
      });

      expect(result.current.isActive).toBe(true);
      expect(result.current.selectedCount).toBe(0);
    });

    it("left meanwhile: stays out of selection mode", () => {
      const { result } = renderHook(() => useSelectionMode());
      act(() => {
        result.current.enter();
        result.current.toggleSelection(1);
      });
      const finishBatch = result.current.finish;
      act(() => {
        result.current.exit();
      });

      act(() => {
        finishBatch([1]);
      });

      expect(result.current.isActive).toBe(false);
      expect(result.current.selectedCount).toBe(0);
    });

    it("a batch started in the new session still finishes it", () => {
      // 重新進入之後按下的批次：抓住的是新一段的 finish，照常拿掉、空了離開
      const { result } = renderHook(() => useSelectionMode());
      act(() => {
        result.current.enter();
        result.current.exit();
        result.current.enter();
        result.current.toggleSelection(1);
      });
      const finishBatch = result.current.finish;

      act(() => {
        finishBatch([1]);
      });

      expect(result.current.isActive).toBe(false);
      expect(result.current.selectedCount).toBe(0);
    });
  });

  it("enter clears any previous selections", () => {
    const { result } = renderHook(() => useSelectionMode());

    act(() => {
      result.current.enter();
      result.current.toggleSelection(1);
      result.current.toggleSelection(2);
    });

    expect(result.current.selectedCount).toBe(2);

    act(() => {
      result.current.enter();
    });

    expect(result.current.isActive).toBe(true);
    expect(result.current.selectedCount).toBe(0);
  });
});
