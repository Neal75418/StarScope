/**
 * DropdownMenu 元件測試：開關、ESC、focus return、arrow key 導航。
 */

import { describe, it, expect, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { DropdownMenu } from "../DropdownMenu";

vi.mock("../../utils/logger", () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

function renderMenu(onClose?: () => void) {
  return render(
    <DropdownMenu label="Export" buttonTestId="trigger" menuTestId="menu" onClose={onClose}>
      {(close) => (
        <>
          {/* eslint-disable-next-line jsx-a11y/anchor-is-valid */}
          <a
            role="menuitem"
            href="#"
            onClick={(e) => {
              e.preventDefault();
              close();
            }}
          >
            JSON
          </a>
          {/* eslint-disable-next-line jsx-a11y/anchor-is-valid */}
          <a
            role="menuitem"
            href="#"
            onClick={(e) => {
              e.preventDefault();
              close();
            }}
          >
            CSV
          </a>
        </>
      )}
    </DropdownMenu>
  );
}

describe("DropdownMenu", () => {
  it("stays closed when it comes back after being disabled while open", async () => {
    // 開著時變成停用（例如趨勢頁換篩選、結果還沒讀到）：之後重新可用時不能自己彈出來
    const user = userEvent.setup();
    const menu = (disabled: boolean) => (
      <DropdownMenu label="Export" buttonTestId="trigger" menuTestId="menu" disabled={disabled}>
        {() => <span role="menuitem">JSON</span>}
      </DropdownMenu>
    );
    const { rerender } = render(menu(false));
    await user.click(screen.getByTestId("trigger"));
    expect(screen.getByTestId("menu")).toBeInTheDocument();

    rerender(menu(true));
    expect(screen.queryByTestId("menu")).not.toBeInTheDocument();
    // 停用的當下就收起來：只藏起來的話停用的按鈕上還掛著 aria-expanded=true
    expect(screen.getByTestId("trigger")).toHaveAttribute("aria-expanded", "false");
    rerender(menu(false));

    expect(screen.queryByTestId("menu")).not.toBeInTheDocument();
    expect(screen.getByTestId("trigger")).toHaveAttribute("aria-expanded", "false");
  });

  it("opens on trigger click and closes on second click", async () => {
    renderMenu();
    const trigger = screen.getByTestId("trigger");

    await userEvent.click(trigger);
    expect(screen.getByTestId("menu")).toBeInTheDocument();

    await userEvent.click(trigger);
    expect(screen.queryByTestId("menu")).not.toBeInTheDocument();
  });

  it("closes on ESC and returns focus to trigger", async () => {
    renderMenu();
    const trigger = screen.getByTestId("trigger");

    await userEvent.click(trigger);
    expect(screen.getByTestId("menu")).toBeInTheDocument();

    await userEvent.keyboard("{Escape}");
    expect(screen.queryByTestId("menu")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it("leaves ESC to the system when closed", () => {
    renderMenu();

    // 回 true＝按鍵沒被擋下（見 useEscapeKey）
    expect(fireEvent.keyDown(document.body, { key: "Escape" })).toBe(true);
  });

  it("auto-focuses first menuitem on open", async () => {
    renderMenu();
    await userEvent.click(screen.getByTestId("trigger"));
    expect(screen.getByText("JSON")).toHaveFocus();
  });

  it("ArrowDown moves focus to next item", async () => {
    renderMenu();
    await userEvent.click(screen.getByTestId("trigger"));
    expect(screen.getByText("JSON")).toHaveFocus();

    await userEvent.keyboard("{ArrowDown}");
    expect(screen.getByText("CSV")).toHaveFocus();
  });

  it("ArrowDown wraps from last to first", async () => {
    renderMenu();
    await userEvent.click(screen.getByTestId("trigger"));
    await userEvent.keyboard("{ArrowDown}"); // CSV
    await userEvent.keyboard("{ArrowDown}"); // 繞回第一個 → JSON
    expect(screen.getByText("JSON")).toHaveFocus();
  });

  it("ArrowUp from first wraps to last", async () => {
    renderMenu();
    await userEvent.click(screen.getByTestId("trigger"));
    // 初始 focus 在 JSON (first)
    await userEvent.keyboard("{ArrowUp}");
    expect(screen.getByText("CSV")).toHaveFocus();
  });

  it("returns focus to its button when an option is chosen from the keyboard", async () => {
    // 選項跟著選單消失：不拉回按鈕的話焦點掉到 body，鍵盤使用者得從頭 Tab 回來
    renderMenu();
    await userEvent.click(screen.getByTestId("trigger"));
    expect(screen.getByText("JSON")).toHaveFocus();

    await userEvent.keyboard("{Enter}");

    expect(screen.queryByTestId("menu")).not.toBeInTheDocument();
    expect(screen.getByTestId("trigger")).toHaveFocus();
  });

  it("closes on a press outside", async () => {
    const onClose = vi.fn();
    renderMenu(onClose);
    await userEvent.click(screen.getByTestId("trigger"));
    expect(screen.getByTestId("menu")).toBeInTheDocument();

    fireEvent.mouseDown(document.body);

    expect(screen.queryByTestId("menu")).not.toBeInTheDocument();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes without pulling focus back when the user tabs out of it", async () => {
    // 只在外面按下滑鼠時關的話，Tab 出去之後選單還開著；關的時候也不能把焦點拉回按鈕，使用者是要往下走
    const onClose = vi.fn();
    renderMenu(onClose);
    // 排在選單後面：Tab 從最後一個選項出去會停在這裡
    const after = document.createElement("button");
    after.textContent = "After the menu";
    document.body.appendChild(after);
    try {
      await userEvent.click(screen.getByTestId("trigger"));
      expect(screen.getByText("JSON")).toHaveFocus();

      await userEvent.tab();
      await userEvent.tab();

      expect(screen.queryByTestId("menu")).not.toBeInTheDocument();
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(after).toHaveFocus();
    } finally {
      after.remove();
    }
  });

  it("clicking menuitem closes the menu", async () => {
    renderMenu();
    await userEvent.click(screen.getByTestId("trigger"));
    await userEvent.click(screen.getByText("JSON"));
    expect(screen.queryByTestId("menu")).not.toBeInTheDocument();
  });
});
