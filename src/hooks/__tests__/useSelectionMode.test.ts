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
  it("deselect takes only the given IDs out of the current selection", () => {
    const { result } = renderHook(() => useSelectionMode());

    act(() => {
      result.current.enter();
      result.current.toggleSelection(1);
      result.current.toggleSelection(2);
      result.current.toggleSelection(3);
    });
    // 批次開始之後才選的
    act(() => {
      result.current.toggleSelection(4);
    });

    act(() => {
      result.current.deselect([1, 2]);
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
    act(() => {
      result.current.exit();
    });

    act(() => {
      result.current.deselect([1]);
    });

    expect(result.current.isActive).toBe(false);
    expect(result.current.selectedCount).toBe(0);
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

      act(() => {
        result.current.finish([1, 2]);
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
      act(() => {
        result.current.toggleSelection(3);
      });

      act(() => {
        result.current.finish([1, 2]);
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
      act(() => {
        result.current.exit();
        result.current.enter();
        result.current.toggleSelection(5);
      });

      act(() => {
        result.current.finish([1, 2]);
      });

      expect(result.current.isActive).toBe(true);
      expect([...result.current.selectedIds]).toEqual([5]);
    });

    it("came back meanwhile and hasn't selected anything yet: stays in selection mode", () => {
      // 拿掉的不是這一次選的：離開的話，剛按的「選取」會自己跳回去
      const { result } = renderHook(() => useSelectionMode());
      act(() => {
        result.current.enter();
        result.current.toggleSelection(1);
      });
      act(() => {
        result.current.exit();
        result.current.enter();
      });

      act(() => {
        result.current.finish([1]);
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
      act(() => {
        result.current.exit();
      });

      act(() => {
        result.current.finish([1]);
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
