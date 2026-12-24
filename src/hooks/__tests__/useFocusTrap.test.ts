import { describe, it, expect, vi, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { useFocusTrap } from "../useFocusTrap";
import { detachFocusRescue } from "../../lib/focusRescue";

function createContainer(...elements: string[]): HTMLDivElement {
  const container = document.createElement("div");
  for (const tag of elements) {
    const el = document.createElement(tag);
    container.appendChild(el);
  }
  document.body.appendChild(container);
  return container;
}

function pressTab(shiftKey = false) {
  const event = new KeyboardEvent("keydown", {
    key: "Tab",
    shiftKey,
    bubbles: true,
  });
  document.dispatchEvent(event);
}

/** 從指定元素送出 Tab（真實按鍵的形狀：事件由焦點所在的元素往上傳），回傳事件供檢查 defaultPrevented */
function pressTabOn(target: EventTarget, shiftKey = false): KeyboardEvent {
  const event = new KeyboardEvent("keydown", {
    key: "Tab",
    shiftKey,
    bubbles: true,
    cancelable: true,
  });
  target.dispatchEvent(event);
  return event;
}

function renderTrap(container: HTMLDivElement, isActive: boolean, autoFocus?: boolean) {
  return renderHook(() => {
    const ref = useFocusTrap(isActive, autoFocus);
    (ref as { current: HTMLDivElement | null }).current = container;
    return ref;
  });
}

describe("useFocusTrap", () => {
  afterEach(() => {
    while (document.body.firstChild) {
      document.body.removeChild(document.body.firstChild);
    }
  });

  it("returns a ref object", () => {
    const { result } = renderHook(() => useFocusTrap(false));
    expect(result.current).toBeDefined();
    expect(result.current.current).toBeNull();
  });

  it("auto-focuses first focusable element when active", () => {
    const container = createContainer("button", "input", "button");
    const firstBtn = container.querySelectorAll("button")[0];

    renderTrap(container, true);

    expect(document.activeElement).toBe(firstBtn);
  });

  it("skips auto-focus when autoFocus is false", () => {
    const container = createContainer("button", "input");
    document.body.focus();

    renderTrap(container, true, false);

    expect(document.activeElement).not.toBe(container.querySelector("button"));
  });

  it("wraps focus from last to first on Tab", () => {
    const container = createContainer("button", "button");
    const buttons = container.querySelectorAll("button");

    renderTrap(container, true);

    act(() => {
      buttons[1].focus();
    });
    expect(document.activeElement).toBe(buttons[1]);

    act(() => {
      pressTab();
    });
    expect(document.activeElement).toBe(buttons[0]);
  });

  it("wraps focus from first to last on Shift+Tab", () => {
    const container = createContainer("button", "button");
    const buttons = container.querySelectorAll("button");

    renderTrap(container, true);

    act(() => {
      buttons[0].focus();
    });
    expect(document.activeElement).toBe(buttons[0]);

    act(() => {
      pressTab(true);
    });
    expect(document.activeElement).toBe(buttons[1]);
  });

  it("does nothing when not active", () => {
    const container = createContainer("button", "button");

    renderTrap(container, false);

    expect(document.activeElement).toBe(document.body);
  });

  it("does not trap when non-Tab key is pressed", () => {
    const container = createContainer("button", "button");
    const buttons = container.querySelectorAll("button");

    renderTrap(container, true);

    act(() => {
      buttons[1].focus();
    });

    const spy = vi.spyOn(KeyboardEvent.prototype, "preventDefault");
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("blocks Tab when the container has nothing focusable", () => {
    // 框裡沒有地方可以停（按鈕全部停用、焦點在 body）時，Tab 也不能走到框後面的頁面。
    // 現在的對話框處理中都還有只標 aria-disabled、能聚焦的按鈕，走不到這裡，這條是保險
    const container = createContainer("button", "button");
    container.querySelectorAll("button").forEach((button) => {
      button.disabled = true;
    });

    renderTrap(container, true, false);

    let event!: KeyboardEvent;
    act(() => {
      event = pressTabOn(document.body);
    });
    expect(event.defaultPrevented).toBe(true);
  });

  it("pulls focus back to the first element on Tab when focus is outside the container", () => {
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    const container = createContainer("button", "button");
    const buttons = container.querySelectorAll("button");

    renderTrap(container, true, false);
    act(() => {
      outside.focus();
    });

    let event!: KeyboardEvent;
    act(() => {
      event = pressTabOn(outside);
    });
    expect(document.activeElement).toBe(buttons[0]);
    expect(event.defaultPrevented).toBe(true);
  });

  it("pulls focus back to the last element on Shift+Tab when focus is outside the container", () => {
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    const container = createContainer("button", "button");
    const buttons = container.querySelectorAll("button");

    renderTrap(container, true, false);
    act(() => {
      outside.focus();
    });

    act(() => {
      pressTabOn(outside, true);
    });
    expect(document.activeElement).toBe(buttons[1]);
  });

  it("restores focus on cleanup", () => {
    const container = createContainer("button");
    const externalBtn = document.createElement("button");
    externalBtn.id = "external";
    document.body.appendChild(externalBtn);

    act(() => {
      externalBtn.focus();
    });
    expect(document.activeElement).toBe(externalBtn);

    const { unmount } = renderTrap(container, true);

    expect(document.activeElement).toBe(container.querySelector("button"));

    act(() => {
      unmount();
    });
    expect(document.activeElement).toBe(externalBtn);
  });

  it("does not wrap Tab when focus is in the middle", () => {
    const container = createContainer("button", "input", "button");
    const input = container.querySelector("input");

    renderTrap(container, true);

    act(() => {
      input?.focus();
    });
    expect(document.activeElement).toBe(input);

    const spy = vi.spyOn(KeyboardEvent.prototype, "preventDefault");
    act(() => {
      pressTab();
    });
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("restores focus without scrolling the page", () => {
    // 元素在對話框打開前就在視野內，.focus() 預設會把它捲進視野——關閉確認框時
    // 把頁面捲走，使用者突然找不到自己剛操作的那一列。
    const trigger = document.createElement("button");
    document.body.appendChild(trigger);
    trigger.focus();
    const focusSpy = vi.spyOn(trigger, "focus");

    const container = createContainer("button");
    document.body.appendChild(container);
    const { unmount } = renderTrap(container, true, false);
    unmount();

    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });
    trigger.remove();
  });

  it("leaves Tab alone inside a dialog opened on top of another one", () => {
    // 兩個對話框疊著時只有最上層的管 Tab：底下那個看到焦點「在自己框外」，不能把它搶回去
    const lower = createContainer("button", "button");
    const upper = createContainer("button", "button", "button");
    const upperButtons = upper.querySelectorAll("button");

    renderTrap(lower, true, false);
    renderTrap(upper, true, false);
    act(() => {
      upperButtons[1].focus();
    });

    let event!: KeyboardEvent;
    act(() => {
      event = pressTabOn(upperButtons[1]);
    });
    expect(event.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(upperButtons[1]);
  });

  it("resumes trapping in the lower dialog once the upper one closes", () => {
    const lower = createContainer("button", "button");
    const lowerButtons = lower.querySelectorAll("button");
    const upper = createContainer("button");

    renderTrap(lower, true, false);
    const { unmount } = renderTrap(upper, true, false);
    unmount();
    act(() => {
      lowerButtons[1].focus();
    });

    act(() => {
      pressTabOn(lowerButtons[1]);
    });
    expect(document.activeElement).toBe(lowerButtons[0]);
  });

  it("leaves Tab alone when its container is no longer in the document", () => {
    // trap 還開著但容器已被移出 document（呼叫端另有條件控制渲染）：不能把整頁的 Tab 吞掉
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    const container = createContainer("button");

    renderTrap(container, true, false);
    container.remove();
    act(() => {
      outside.focus();
    });

    let event!: KeyboardEvent;
    act(() => {
      event = pressTabOn(outside);
    });
    expect(event.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(outside);
  });

  it("wraps focus when the container stops keydown propagation", () => {
    // 對話框擋掉框內 keydown 往上傳（不讓頁面快捷鍵收到），Tab 從框內的元素送出
    const container = createContainer("button", "button");
    container.addEventListener("keydown", (e) => e.stopPropagation());
    const buttons = container.querySelectorAll("button");

    renderTrap(container, true);
    act(() => {
      buttons[1].focus();
    });

    act(() => {
      pressTabOn(buttons[1]);
    });
    expect(document.activeElement).toBe(buttons[0]);
  });

  describe("when the element to return focus to was removed while it was open", () => {
    // 確認框開著時，打開它的刪除鈕連同那一列被移除（關框與重讀在同一次 commit）：焦點還不回去，
    // 照那一列移除時記下的計畫，移到下一列的刪除鈕
    function mountRows() {
      const list = document.createElement("section");
      list.dataset.focusRegion = "";
      list.innerHTML = [1, 2]
        .map(
          (n) =>
            `<div data-focus-row="rule"><button data-focus-key="delete">Delete ${n}</button></div>`
        )
        .join("");
      document.body.appendChild(list);
      const [row1, row2] = Array.from(list.querySelectorAll<HTMLElement>("[data-focus-row]"));
      return { row1, row2, delete1: within(row1), delete2: within(row2) };
    }
    function within(row: HTMLElement): HTMLButtonElement {
      const button = row.querySelector("button");
      if (!button) throw new Error("row has no button");
      return button;
    }

    it("moves focus to the same button in the next row", () => {
      const { row1, delete1, delete2 } = mountRows();
      act(() => {
        delete1.focus();
      });
      const dialog = createContainer("button");
      const { unmount } = renderTrap(dialog, true);
      expect(document.activeElement).toBe(dialog.querySelector("button"));

      detachFocusRescue(row1, {});
      row1.remove();
      dialog.remove();
      act(() => {
        unmount();
      });

      expect(document.activeElement).toBe(delete2);
    });

    it("leaves focus where the trap put it when the target is still there", () => {
      const { row1, delete1, delete2 } = mountRows();
      // 計畫只在還不回去時才走：先走計畫再還焦點的話，焦點會先經過下一列，報讀軟體會先念出那一列
      const visitedNextRow = vi.fn();
      delete2.addEventListener("focus", visitedNextRow);
      act(() => {
        delete1.focus();
      });
      const dialog = createContainer("button");
      const { unmount } = renderTrap(dialog, true);

      detachFocusRescue(row1, {});
      dialog.remove();
      act(() => {
        unmount();
      });

      expect(document.activeElement).toBe(delete1);
      expect(visitedNextRow).not.toHaveBeenCalled();
    });

    it("can land outside its own container once it is closed", () => {
      // 容器關閉後仍留在文件裡（呼叫端用 isActive 控制）：它已不是作用中的框，不擋框外的落點
      const { row1, delete1, delete2 } = mountRows();
      act(() => {
        delete1.focus();
      });
      const dialog = createContainer("button");
      const { rerender } = renderHook(
        ({ active }) => {
          const ref = useFocusTrap(active);
          (ref as { current: HTMLDivElement | null }).current = dialog;
          return ref;
        },
        { initialProps: { active: true } }
      );

      detachFocusRescue(row1, {});
      row1.remove();
      act(() => {
        dialog.querySelector("button")?.blur();
      });
      act(() => {
        rerender({ active: false });
      });

      expect(document.activeElement).toBe(delete2);
    });

    it("only lands inside the dialog that is still open below", () => {
      // 下層的框裡打開上層的框：還焦點目標在下層框裡被移除，落點也只能在下層框裡
      const lower = document.createElement("div");
      lower.innerHTML =
        '<div data-focus-row="rule"><button data-focus-key="delete">Delete 1</button></div>' +
        '<span tabindex="-1" data-focus-name="inside">Inside</span>';
      document.body.appendChild(lower);
      const outside = document.createElement("span");
      outside.tabIndex = -1;
      outside.dataset.focusName = "outside";
      document.body.appendChild(outside);
      const row = lower.querySelector<HTMLElement>("[data-focus-row]");
      const inside = lower.querySelector("[data-focus-name]");
      if (!row || !inside) throw new Error("fixture is incomplete");
      renderTrap(lower, true, false);
      act(() => {
        within(row).focus();
      });
      const upper = createContainer("button");
      const { unmount } = renderTrap(upper, true);

      detachFocusRescue(row, { to: ["@outside", "@inside"] });
      row.remove();
      upper.remove();
      act(() => {
        unmount();
      });

      expect(document.activeElement).toBe(inside);
    });

    it("does not use a plan recorded after it closed", async () => {
      // 框關掉之後，那一列的 ref cleanup 跑了、元素卻沒被移除（例如 Suspense 暫時隱藏）：
      // 這時記下的計畫不屬於任何框，下一次從同一顆按鈕打開的框不能拿來用
      const { row1, delete1 } = mountRows();
      act(() => {
        delete1.focus();
      });
      const first = createContainer("button");
      const firstTrap = renderTrap(first, true);
      first.remove();
      act(() => {
        firstTrap.unmount();
      });
      expect(document.activeElement).toBe(delete1);

      detachFocusRescue(row1, {});
      await act(async () => {});
      const second = createContainer("button");
      const secondTrap = renderTrap(second, true);
      delete1.remove();
      second.remove();
      act(() => {
        secondTrap.unmount();
      });

      expect(document.body).toHaveFocus();
    });
  });
});
