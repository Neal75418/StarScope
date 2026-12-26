/**
 * ConfirmDialog 元件的單元測試。
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { ConfirmDialog } from "../ConfirmDialog";

describe("ConfirmDialog", () => {
  const mockOnConfirm = vi.fn();
  const mockOnCancel = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("renders nothing when isOpen is false", () => {
    const { baseElement } = render(
      <ConfirmDialog
        isOpen={false}
        title="Test"
        message="Test message"
        onConfirm={mockOnConfirm}
        onCancel={mockOnCancel}
      />
    );

    expect(baseElement.querySelector(".dialog-overlay")).toBeNull();
  });

  it("renders dialog when isOpen is true", () => {
    render(
      <ConfirmDialog
        isOpen={true}
        title="Delete Item"
        message="Are you sure?"
        onConfirm={mockOnConfirm}
        onCancel={mockOnCancel}
      />
    );

    expect(screen.getByText("Delete Item")).toBeInTheDocument();
    expect(screen.getByText("Are you sure?")).toBeInTheDocument();
  });

  it("uses default confirm and cancel text from i18n", () => {
    render(
      <ConfirmDialog
        isOpen={true}
        title="Test"
        message="Test"
        onConfirm={mockOnConfirm}
        onCancel={mockOnCancel}
      />
    );

    expect(screen.getByText("Confirm")).toBeInTheDocument();
    expect(screen.getByText("Cancel")).toBeInTheDocument();
  });

  it("uses custom confirm and cancel text when provided", () => {
    render(
      <ConfirmDialog
        isOpen={true}
        title="Test"
        message="Test"
        confirmText="Delete"
        cancelText="Keep"
        onConfirm={mockOnConfirm}
        onCancel={mockOnCancel}
      />
    );

    expect(screen.getByText("Delete")).toBeInTheDocument();
    expect(screen.getByText("Keep")).toBeInTheDocument();
  });

  it("calls onConfirm when confirm button clicked", async () => {
    const user = userEvent.setup();
    render(
      <ConfirmDialog
        isOpen={true}
        title="Test"
        message="Test"
        onConfirm={mockOnConfirm}
        onCancel={mockOnCancel}
      />
    );

    await user.click(screen.getByText("Confirm"));

    expect(mockOnConfirm).toHaveBeenCalled();
  });

  it("calls onCancel when cancel button clicked", async () => {
    const user = userEvent.setup();
    render(
      <ConfirmDialog
        isOpen={true}
        title="Test"
        message="Test"
        onConfirm={mockOnConfirm}
        onCancel={mockOnCancel}
      />
    );

    await user.click(screen.getByText("Cancel"));

    expect(mockOnCancel).toHaveBeenCalled();
  });

  it("calls onCancel when overlay clicked", async () => {
    const user = userEvent.setup();
    const { baseElement } = render(
      <ConfirmDialog
        isOpen={true}
        title="Test"
        message="Test"
        onConfirm={mockOnConfirm}
        onCancel={mockOnCancel}
      />
    );

    const overlay = baseElement.querySelector(".dialog-overlay") as HTMLElement;
    expect(overlay).not.toBeNull();
    await user.click(overlay);

    expect(mockOnCancel).toHaveBeenCalled();
  });

  it("applies danger variant class", () => {
    render(
      <ConfirmDialog
        isOpen={true}
        title="Test"
        message="Test"
        variant="danger"
        onConfirm={mockOnConfirm}
        onCancel={mockOnCancel}
      />
    );

    const confirmBtn = screen.getByText("Confirm");
    expect(confirmBtn).toHaveClass("btn-danger");
  });

  it("applies warning variant class", () => {
    render(
      <ConfirmDialog
        isOpen={true}
        title="Test"
        message="Test"
        variant="warning"
        onConfirm={mockOnConfirm}
        onCancel={mockOnCancel}
      />
    );

    const confirmBtn = screen.getByText("Confirm");
    expect(confirmBtn).toHaveClass("btn-warning");
  });

  it("applies primary variant class by default", () => {
    render(
      <ConfirmDialog
        isOpen={true}
        title="Test"
        message="Test"
        onConfirm={mockOnConfirm}
        onCancel={mockOnCancel}
      />
    );

    const confirmBtn = screen.getByText("Confirm");
    expect(confirmBtn).toHaveClass("btn-primary");
  });

  it("has proper ARIA attributes", () => {
    render(
      <ConfirmDialog
        isOpen={true}
        title="Confirm Action"
        message="Are you sure?"
        onConfirm={mockOnConfirm}
        onCancel={mockOnCancel}
      />
    );

    const dialog = screen.getByRole("alertdialog");
    expect(dialog).toHaveAttribute("aria-modal", "true");
  });

  it("marks both buttons unavailable without disabling them when isProcessing is true", () => {
    const { rerender } = render(
      <ConfirmDialog
        isOpen={true}
        title="Test"
        message="Test"
        isProcessing={true}
        onConfirm={mockOnConfirm}
        onCancel={mockOnCancel}
      />
    );

    // 原生 disabled 會把拿著焦點的按鈕的焦點丟到 body：處理中只標 aria-disabled
    for (const name of ["Confirm", "Cancel"]) {
      expect(screen.getByRole("button", { name })).toHaveAttribute("aria-disabled", "true");
      expect(screen.getByRole("button", { name })).not.toBeDisabled();
    }

    rerender(
      <ConfirmDialog
        isOpen={true}
        title="Test"
        message="Test"
        isProcessing={false}
        onConfirm={mockOnConfirm}
        onCancel={mockOnCancel}
      />
    );
    for (const name of ["Confirm", "Cancel"]) {
      expect(screen.getByRole("button", { name })).toHaveAttribute("aria-disabled", "false");
    }
  });

  it("does not confirm or cancel again while isProcessing", () => {
    render(
      <ConfirmDialog
        isOpen={true}
        title="Test"
        message="Test"
        isProcessing={true}
        onConfirm={mockOnConfirm}
        onCancel={mockOnCancel}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(mockOnConfirm).not.toHaveBeenCalled();
    expect(mockOnCancel).not.toHaveBeenCalled();
  });

  it("does not call onCancel on ESC key when isProcessing", async () => {
    const user = userEvent.setup();
    render(
      <ConfirmDialog
        isOpen={true}
        title="Test"
        message="Test"
        isProcessing={true}
        onConfirm={mockOnConfirm}
        onCancel={mockOnCancel}
      />
    );

    await user.keyboard("{Escape}");

    expect(mockOnCancel).not.toHaveBeenCalled();
  });

  it("does not call onCancel on overlay click when isProcessing", async () => {
    const user = userEvent.setup();
    const { baseElement } = render(
      <ConfirmDialog
        isOpen={true}
        title="Test"
        message="Test"
        isProcessing={true}
        onConfirm={mockOnConfirm}
        onCancel={mockOnCancel}
      />
    );

    const overlay = baseElement.querySelector(".dialog-overlay") as HTMLElement;
    expect(overlay).not.toBeNull();
    await user.click(overlay);

    expect(mockOnCancel).not.toHaveBeenCalled();
  });

  it("does not cancel when a press that started inside the dialog ends on the overlay", () => {
    // 瀏覽器把 click 發給按下與放開兩處的共同祖先，也就是遮罩；只看 click 會誤判成點了空白處
    const { baseElement } = render(
      <ConfirmDialog
        isOpen={true}
        title="Test"
        message="Are you sure?"
        onConfirm={mockOnConfirm}
        onCancel={mockOnCancel}
      />
    );
    const overlay = baseElement.querySelector(".dialog-overlay") as HTMLElement;

    fireEvent.mouseDown(screen.getByText("Are you sure?"));
    fireEvent.mouseUp(overlay);
    fireEvent.click(overlay);

    expect(mockOnCancel).not.toHaveBeenCalled();
  });

  it("opens with focus on Cancel, not on the destructive button", () => {
    // 確認框打開時焦點要在取消：開框之後多按到的一下 Enter 只會取消，不會直接刪掉
    render(
      <ConfirmDialog
        isOpen={true}
        title="Delete rule"
        message="This cannot be undone"
        variant="danger"
        onConfirm={mockOnConfirm}
        onCancel={mockOnCancel}
      />
    );

    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
  });

  it.each([
    ["keeps ESC from leaving macOS fullscreen while processing", true, false],
    ["leaves ESC to the system when closed", false, true],
  ])("%s", (_what, isOpen, leftToSystem) => {
    render(
      <ConfirmDialog
        isOpen={isOpen}
        title="Test"
        message="Test"
        isProcessing={isOpen}
        onConfirm={mockOnConfirm}
        onCancel={mockOnCancel}
      />
    );

    expect(fireEvent.keyDown(document.body, { key: "Escape" })).toBe(leftToSystem);
  });

  it("calls onCancel on ESC key while focus is inside the dialog", async () => {
    const user = userEvent.setup();
    render(
      <ConfirmDialog
        isOpen={true}
        title="Test"
        message="Test"
        onConfirm={mockOnConfirm}
        onCancel={mockOnCancel}
      />
    );
    // 對話框一打開焦點就在框內的第一個按鈕上，Esc 由它送出
    expect(screen.getByText("Cancel")).toHaveFocus();

    await user.keyboard("{Escape}");

    expect(mockOnCancel).toHaveBeenCalledTimes(1);
  });

  it("keeps Tab inside the dialog when focus is on the last button", async () => {
    const user = userEvent.setup();
    render(
      <>
        <button>Behind the dialog</button>
        <ConfirmDialog
          isOpen={true}
          title="Test"
          message="Test"
          onConfirm={mockOnConfirm}
          onCancel={mockOnCancel}
        />
      </>
    );
    screen.getByText("Confirm").focus();

    await user.tab();

    expect(screen.getByText("Cancel")).toHaveFocus();
  });

  it("brings Shift+Tab back into the dialog after the user clicks its text", async () => {
    // 點框內不可聚焦的文字，焦點會落到外層的遮罩（tabIndex -1）；往回 Tab 要回到框內，不是框後面的頁面
    const user = userEvent.setup();
    render(
      <>
        <button>Behind the dialog</button>
        <ConfirmDialog
          isOpen={true}
          title="Test"
          message="Are you sure?"
          onConfirm={mockOnConfirm}
          onCancel={mockOnCancel}
        />
      </>
    );
    await user.click(screen.getByText("Are you sure?"));
    expect(screen.getByRole("alertdialog")).not.toContainElement(
      document.activeElement as HTMLElement
    );

    await user.tab({ shift: true });

    expect(screen.getByText("Confirm")).toHaveFocus();
  });

  it("does not let Tab reach the page while processing", async () => {
    const user = userEvent.setup();
    render(
      <>
        <button>Behind the dialog</button>
        <ConfirmDialog
          isOpen={true}
          title="Test"
          message="Test"
          isProcessing={true}
          onConfirm={mockOnConfirm}
          onCancel={mockOnCancel}
        />
      </>
    );

    await user.tab();

    expect(screen.getByText("Behind the dialog")).not.toHaveFocus();
  });

  it("keeps keydown inside the dialog away from page-level shortcuts", async () => {
    // 探索頁在 document 上聽「/」聚焦搜尋框；確認框開著時在框內按鍵不能觸發它
    const user = userEvent.setup();
    const pageShortcut = vi.fn();
    document.addEventListener("keydown", pageShortcut);
    try {
      render(
        <ConfirmDialog
          isOpen={true}
          title="Test"
          message="Test"
          onConfirm={mockOnConfirm}
          onCancel={mockOnCancel}
        />
      );
      expect(screen.getByText("Cancel")).toHaveFocus();

      await user.keyboard("/");

      expect(pageShortcut).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener("keydown", pageShortcut);
    }
  });
});
