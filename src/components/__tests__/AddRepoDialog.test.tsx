/**
 * AddRepoDialog 元件的單元測試。
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor, fireEvent } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { AddRepoDialog } from "../AddRepoDialog";

describe("AddRepoDialog", () => {
  const mockOnClose = vi.fn();
  const mockOnAdd = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("renders nothing when isOpen is false", () => {
    const { container } = render(
      <AddRepoDialog isOpen={false} onClose={mockOnClose} onAdd={mockOnAdd} />
    );

    expect(container.firstChild).toBeNull();
  });

  it("renders dialog when isOpen is true", () => {
    render(<AddRepoDialog isOpen={true} onClose={mockOnClose} onAdd={mockOnAdd} />);

    expect(screen.getByText("Add Repository")).toBeInTheDocument();
  });

  it("shows hint and examples", () => {
    render(<AddRepoDialog isOpen={true} onClose={mockOnClose} onAdd={mockOnAdd} />);

    expect(
      screen.getByText("Enter a repository in owner/repo format or paste a GitHub URL")
    ).toBeInTheDocument();
    expect(screen.getByText("owner/repo (e.g., facebook/react)")).toBeInTheDocument();
  });

  it("has input field with placeholder", () => {
    render(<AddRepoDialog isOpen={true} onClose={mockOnClose} onAdd={mockOnAdd} />);

    const input = screen.getByPlaceholderText("owner/repo or GitHub URL");
    expect(input).toBeInTheDocument();
  });

  it("calls onClose when close button clicked", async () => {
    const user = userEvent.setup();
    render(<AddRepoDialog isOpen={true} onClose={mockOnClose} onAdd={mockOnAdd} />);

    await user.click(screen.getByLabelText("Close"));

    expect(mockOnClose).toHaveBeenCalled();
  });

  it("calls onClose when cancel button clicked", async () => {
    const user = userEvent.setup();
    render(<AddRepoDialog isOpen={true} onClose={mockOnClose} onAdd={mockOnAdd} />);

    await user.click(screen.getByText("Cancel"));

    expect(mockOnClose).toHaveBeenCalled();
  });

  it("submits form with input value", async () => {
    const user = userEvent.setup();
    mockOnAdd.mockResolvedValue(undefined);

    render(<AddRepoDialog isOpen={true} onClose={mockOnClose} onAdd={mockOnAdd} />);

    const input = screen.getByPlaceholderText("owner/repo or GitHub URL");
    await user.type(input, "facebook/react");
    await user.click(screen.getByText("Add"));

    expect(mockOnAdd).toHaveBeenCalledWith("facebook/react");
  });

  it("disables submit button when input is empty", () => {
    render(<AddRepoDialog isOpen={true} onClose={mockOnClose} onAdd={mockOnAdd} />);

    const submitBtn = screen.getByText("Add");
    expect(submitBtn).toBeDisabled();
  });

  it("enables submit button when input has value", async () => {
    const user = userEvent.setup();
    render(<AddRepoDialog isOpen={true} onClose={mockOnClose} onAdd={mockOnAdd} />);

    const input = screen.getByPlaceholderText("owner/repo or GitHub URL");
    await user.type(input, "test");

    const submitBtn = screen.getByText("Add");
    expect(submitBtn).not.toBeDisabled();
  });

  it("shows loading state with the field read-only but not disabled", () => {
    const { rerender } = render(
      <AddRepoDialog isOpen={true} onClose={mockOnClose} onAdd={mockOnAdd} isLoading={true} />
    );

    expect(screen.getByText("Loading...")).toBeInTheDocument();
    // 原生 disabled 會把按 Enter 之後還在輸入框上的焦點丟到 body：送出中只讀＋aria-disabled
    const input = screen.getByPlaceholderText("owner/repo or GitHub URL");
    expect(input).toHaveProperty("readOnly", true);
    expect(input).toHaveAttribute("aria-disabled", "true");
    expect(input).not.toBeDisabled();
    expect(screen.getByRole("button", { name: "Loading..." })).toHaveAttribute(
      "aria-disabled",
      "true"
    );

    rerender(
      <AddRepoDialog isOpen={true} onClose={mockOnClose} onAdd={mockOnAdd} isLoading={false} />
    );
    expect(input).toHaveProperty("readOnly", false);
    expect(input).toHaveAttribute("aria-disabled", "false");
    expect(screen.getByRole("button", { name: "Add" })).toHaveAttribute("aria-disabled", "false");
  });

  it("does not send again while the first add is still running", async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <AddRepoDialog isOpen={true} onClose={mockOnClose} onAdd={mockOnAdd} />
    );
    const input = screen.getByPlaceholderText("owner/repo or GitHub URL");
    await user.type(input, "facebook/react");
    rerender(
      <AddRepoDialog isOpen={true} onClose={mockOnClose} onAdd={mockOnAdd} isLoading={true} />
    );

    // 焦點還在輸入框上：按 Enter（隱式送出）與按送出鈕都會送出表單
    await user.type(input, "{Enter}");
    await user.click(screen.getByRole("button", { name: "Loading..." }));

    expect(mockOnAdd).not.toHaveBeenCalled();
  });

  it("displays error message when provided", () => {
    render(
      <AddRepoDialog
        isOpen={true}
        onClose={mockOnClose}
        onAdd={mockOnAdd}
        error={{ message: "Repository not found", tone: "error" }}
      />
    );

    expect(screen.getByRole("alert")).toHaveTextContent("Repository not found");
    expect(screen.getByRole("alert")).not.toHaveClass("warning");
  });

  it("shows a timeout as a warning, not as a red alert", () => {
    // 逾時不確定有沒有加入：用 warning（role=status）
    render(
      <AddRepoDialog
        isOpen={true}
        onClose={mockOnClose}
        onAdd={mockOnAdd}
        error={{ message: "No response yet", tone: "warning" }}
      />
    );

    expect(screen.getByRole("status")).toHaveTextContent("No response yet");
    expect(screen.getByRole("status")).toHaveClass("error-message", "warning");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("preserves input after submit so user can retry on failure", async () => {
    const user = userEvent.setup();
    mockOnAdd.mockResolvedValue(undefined);

    render(<AddRepoDialog isOpen={true} onClose={mockOnClose} onAdd={mockOnAdd} />);

    const input = screen.getByPlaceholderText("owner/repo or GitHub URL") as HTMLInputElement;
    await user.type(input, "test/repo");
    await user.click(screen.getByText("Add"));

    await waitFor(() => {
      expect(mockOnAdd).toHaveBeenCalledWith("test/repo");
    });
    // 送出後保留輸入：失敗時使用者可以修改再重試
    expect(input.value).toBe("test/repo");
  });

  it("clears input when dialog reopens", async () => {
    const user = userEvent.setup();
    mockOnAdd.mockResolvedValue(undefined);

    const { rerender } = render(
      <AddRepoDialog isOpen={true} onClose={mockOnClose} onAdd={mockOnAdd} />
    );

    const input = screen.getByPlaceholderText("owner/repo or GitHub URL") as HTMLInputElement;
    await user.type(input, "test/repo");

    rerender(<AddRepoDialog isOpen={false} onClose={mockOnClose} onAdd={mockOnAdd} />);
    rerender(<AddRepoDialog isOpen={true} onClose={mockOnClose} onAdd={mockOnAdd} />);

    const freshInput = screen.getByPlaceholderText("owner/repo or GitHub URL") as HTMLInputElement;
    expect(freshInput.value).toBe("");
  });

  it("has proper ARIA attributes", () => {
    render(<AddRepoDialog isOpen={true} onClose={mockOnClose} onAdd={mockOnAdd} />);

    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveAttribute("aria-modal", "true");
  });

  it("calls onClose when overlay clicked", async () => {
    const user = userEvent.setup();
    render(<AddRepoDialog isOpen={true} onClose={mockOnClose} onAdd={mockOnAdd} />);

    await user.click(screen.getByRole("dialog").parentElement as HTMLElement);

    expect(mockOnClose).toHaveBeenCalledTimes(1);
  });

  it("does not close on overlay click while loading", async () => {
    const user = userEvent.setup();
    render(
      <AddRepoDialog isOpen={true} onClose={mockOnClose} onAdd={mockOnAdd} isLoading={true} />
    );

    await user.click(screen.getByRole("dialog").parentElement as HTMLElement);

    expect(mockOnClose).not.toHaveBeenCalled();
  });

  it("stays open when a press that started in the input ends on the overlay", () => {
    // 拖曳選取輸入的文字時滑出框外才放開：瀏覽器把 click 發給共同祖先，也就是遮罩
    render(<AddRepoDialog isOpen={true} onClose={mockOnClose} onAdd={mockOnAdd} />);
    const overlay = screen.getByRole("dialog").parentElement as HTMLElement;

    fireEvent.mouseDown(screen.getByPlaceholderText("owner/repo or GitHub URL"));
    fireEvent.mouseUp(overlay);
    fireEvent.click(overlay);

    expect(mockOnClose).not.toHaveBeenCalled();
  });

  it("calls onClose on ESC key while typing in the input", async () => {
    const user = userEvent.setup();
    render(<AddRepoDialog isOpen={true} onClose={mockOnClose} onAdd={mockOnAdd} />);

    await user.type(screen.getByPlaceholderText("owner/repo or GitHub URL"), "facebook/react");
    await user.keyboard("{Escape}");

    expect(mockOnClose).toHaveBeenCalledTimes(1);
  });

  it("brings Tab back into the dialog after the user clicks its text", async () => {
    // 點框內不可聚焦的文字，焦點會落到 body；下一次 Tab 要回到框內，不是框後面的頁面
    const user = userEvent.setup();
    render(
      <>
        <button>Behind the dialog</button>
        <AddRepoDialog isOpen={true} onClose={mockOnClose} onAdd={mockOnAdd} />
      </>
    );
    await user.click(
      screen.getByText("Enter a repository in owner/repo format or paste a GitHub URL")
    );
    expect(document.body).toHaveFocus();

    await user.tab();

    expect(screen.getByRole("button", { name: "Close" })).toHaveFocus();
  });

  it("moves focus to the input when opened", () => {
    const { rerender } = render(
      <AddRepoDialog isOpen={false} onClose={mockOnClose} onAdd={mockOnAdd} />
    );

    rerender(<AddRepoDialog isOpen={true} onClose={mockOnClose} onAdd={mockOnAdd} />);

    expect(screen.getByPlaceholderText("owner/repo or GitHub URL")).toHaveFocus();
  });

  it("returns focus to the button that opened it when closed", () => {
    // 輸入框搶在 trap 記下「先前的焦點」之前聚焦的話，記到的是輸入框自己；關閉後它不在了，焦點掉到 body
    const trigger = document.createElement("button");
    document.body.appendChild(trigger);
    trigger.focus();
    try {
      const { rerender } = render(
        <AddRepoDialog isOpen={false} onClose={mockOnClose} onAdd={mockOnAdd} />
      );
      rerender(<AddRepoDialog isOpen={true} onClose={mockOnClose} onAdd={mockOnAdd} />);
      expect(trigger).not.toHaveFocus();

      rerender(<AddRepoDialog isOpen={false} onClose={mockOnClose} onAdd={mockOnAdd} />);

      expect(trigger).toHaveFocus();
    } finally {
      trigger.remove();
    }
  });

  it("does not close on ESC while an input method is composing in the input", () => {
    // 注音、日文等輸入法組字到一半按 Esc 是取消組字，不能關掉對話框（關掉的話，打好的字下次打開時就清空了）
    render(<AddRepoDialog isOpen={true} onClose={mockOnClose} onAdd={mockOnAdd} />);

    fireEvent.keyDown(screen.getByPlaceholderText("owner/repo or GitHub URL"), {
      key: "Escape",
      isComposing: true,
    });

    expect(mockOnClose).not.toHaveBeenCalled();
  });

  it.each([
    ["keeps ESC from leaving macOS fullscreen while adding", true, false],
    ["leaves ESC to the system when closed", false, true],
  ])("%s", (_what, isOpen, leftToSystem) => {
    render(
      <AddRepoDialog isOpen={isOpen} onClose={mockOnClose} onAdd={mockOnAdd} isLoading={isOpen} />
    );

    expect(fireEvent.keyDown(document.body, { key: "Escape" })).toBe(leftToSystem);
    expect(mockOnClose).not.toHaveBeenCalled();
  });

  describe("once the watchlist read again shows the repo got added after no response", () => {
    async function sendThenSeeItAdded(typed: string, typedAfter = "") {
      const user = userEvent.setup();
      mockOnAdd.mockResolvedValue(undefined);
      const onAddedMeanwhile = vi.fn();
      const props = { isOpen: true, onClose: mockOnClose, onAdd: mockOnAdd, onAddedMeanwhile };
      const { rerender } = render(<AddRepoDialog {...props} addedMeanwhile={false} />);
      const input = screen.getByPlaceholderText("owner/repo or GitHub URL");
      await user.type(input, typed);
      await user.click(screen.getByText("Add"));
      if (typedAfter) await user.type(input, typedAfter);

      rerender(<AddRepoDialog {...props} addedMeanwhile={true} />);
      return onAddedMeanwhile;
    }

    it("treats it as added while the input is still what was sent", async () => {
      // 送出的是去掉前後空白的
      const onAddedMeanwhile = await sendThenSeeItAdded(" facebook/react ");

      expect(mockOnAdd).toHaveBeenCalledWith("facebook/react");
      expect(onAddedMeanwhile).toHaveBeenCalledTimes(1);
    });

    it("leaves the dialog open once the input was changed to add another", async () => {
      const onAddedMeanwhile = await sendThenSeeItAdded("facebook/react", "-native");

      expect(onAddedMeanwhile).not.toHaveBeenCalled();
    });
  });
});
