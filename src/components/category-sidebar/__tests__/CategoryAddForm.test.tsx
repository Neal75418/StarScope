import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { CategoryAddForm } from "../CategoryAddForm";
import { ApiError } from "../../../api/types";
import { API_ERROR_MESSAGES } from "../../../constants/api";
import { interpolate } from "../../../i18n";
import { translations } from "../../../i18n/translations";

const t = translations.en;
const copy = t.categories.createFailed;

describe("CategoryAddForm", () => {
  const mockOnSubmit = vi.fn();
  const mockOnCancel = vi.fn();

  beforeEach(() => {
    // 連 mockResolvedValueOnce 排著沒用到的也清掉：clearAllMocks 不清，會漏到下一條
    vi.resetAllMocks();
  });

  function renderForm() {
    return render(<CategoryAddForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
  }

  it("renders input and buttons", () => {
    renderForm();
    expect(screen.getByRole("textbox")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Add|新增/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Cancel|取消/ })).toBeInTheDocument();
  });

  it("submit button is disabled when input is empty", () => {
    renderForm();
    expect(screen.getByRole("button", { name: /Add|新增/ })).toBeDisabled();
  });

  it("calls onSubmit and onCancel on success", async () => {
    const user = userEvent.setup();
    mockOnSubmit.mockResolvedValue({ ok: true });
    renderForm();

    await user.type(screen.getByRole("textbox"), "My Category");
    await user.click(screen.getByRole("button", { name: /Add|新增/ }));

    await waitFor(() => {
      expect(mockOnSubmit).toHaveBeenCalledWith("My Category");
      expect(mockOnCancel).toHaveBeenCalled();
    });
  });

  it("says it was not added and why when the server turns it down", async () => {
    // 要說沒加入，也要說為什麼（決定要不要再試）
    const user = userEvent.setup();
    mockOnSubmit.mockResolvedValue({
      ok: false,
      error: new ApiError(500, "Internal server error"),
    });
    renderForm();

    await user.type(screen.getByRole("textbox"), "Backend");
    await user.click(screen.getByRole("button", { name: /Add|新增/ }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(interpolate(copy.notDone, { name: "Backend" }));
    expect(alert).toHaveTextContent(t.failure.retry);
    expect(alert).not.toHaveClass("warning");
    expect(mockOnCancel).not.toHaveBeenCalled();
    // 沒加入：名稱留著，改了再試
    expect(screen.getByRole("textbox")).toHaveValue("Backend");
  });

  it("says it is unclear whether it was added when there is no response", async () => {
    // 逾時：伺服器可能已經建好了，不能說沒加入（再按一次會多一個同名的分類）
    const user = userEvent.setup();
    mockOnSubmit.mockResolvedValue({
      ok: false,
      error: new ApiError(0, API_ERROR_MESSAGES.TIMED_OUT),
    });
    renderForm();

    await user.type(screen.getByRole("textbox"), "Backend");
    await user.click(screen.getByRole("button", { name: /Add|新增/ }));

    const status = await screen.findByRole("status");
    expect(status).toHaveTextContent(interpolate(copy.timedOut, { name: "Backend" }));
    expect(status).toHaveClass("category-add-error", "warning");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("clears the earlier explanation when sending again", async () => {
    const user = userEvent.setup();
    mockOnSubmit.mockResolvedValueOnce({
      ok: false,
      error: new ApiError(500, "Internal server error"),
    });
    let finish: ((value: { ok: true }) => void) | undefined;
    mockOnSubmit.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      })
    );
    renderForm();

    await user.type(screen.getByRole("textbox"), "Backend");
    await user.click(screen.getByRole("button", { name: /Add|新增/ }));
    await screen.findByRole("alert");
    await user.click(screen.getByRole("button", { name: /Add|新增/ }));

    expect(screen.queryByRole("alert")).toBeNull();
    finish?.({ ok: true });
  });

  it("shows error and re-enables form when onSubmit throws", async () => {
    const user = userEvent.setup();
    mockOnSubmit.mockRejectedValue(new Error("Network error"));
    renderForm();

    await user.type(screen.getByRole("textbox"), "Crash");
    await user.click(screen.getByRole("button", { name: /Add|新增/ }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toBeInTheDocument();
    });
    // Form should not be stuck in disabled state
    expect(screen.getByRole("textbox")).not.toBeDisabled();
    expect(screen.getByRole("button", { name: /Add|新增/ })).not.toBeDisabled();
  });

  it("disables controls while submitting", async () => {
    const user = userEvent.setup();
    let resolveSubmit: ((value: { ok: true }) => void) | undefined;
    mockOnSubmit.mockReturnValue(
      new Promise<{ ok: true }>((resolve) => {
        resolveSubmit = resolve;
      })
    );
    renderForm();

    await user.type(screen.getByRole("textbox"), "Test");
    await user.click(screen.getByRole("button", { name: /Add|新增/ }));

    // All controls should be disabled during submit
    expect(screen.getByRole("textbox")).toBeDisabled();
    expect(screen.getByRole("button", { name: /Loading|載入/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: /Cancel|取消/ })).toBeDisabled();

    // Resolve to clean up
    resolveSubmit?.({ ok: true });
  });

  it("cancel clears input and calls onCancel", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.type(screen.getByRole("textbox"), "Draft");
    await user.click(screen.getByRole("button", { name: /Cancel|取消/ }));

    expect(mockOnCancel).toHaveBeenCalled();
    expect(screen.getByRole("textbox")).toHaveValue("");
  });
});
