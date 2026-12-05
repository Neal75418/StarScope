import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { CategoryAddForm } from "../CategoryAddForm";
import { ApiError } from "../../../api/types";
import { API_ERROR_MESSAGES } from "../../../constants/api";
import { interpolate } from "../../../i18n";
import { translations } from "../../../i18n/translations";
import type { CategoryTreeNode } from "../../../api/types";

const t = translations.en;
const copy = t.categories.createFailed;

describe("CategoryAddForm", () => {
  const mockOnSubmit = vi.fn();
  const mockOnCancel = vi.fn();

  beforeEach(() => {
    // 連 mockResolvedValueOnce 排著沒用到的也清掉：clearAllMocks 不清，會漏到下一條
    vi.resetAllMocks();
  });

  function renderForm(tree: CategoryTreeNode[] = []) {
    return render(<CategoryAddForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} tree={tree} />);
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
    // Form should not be stuck in the submitting state
    expect(screen.getByRole("textbox")).toHaveProperty("readOnly", false);
    expect(screen.getByRole("textbox")).toHaveAttribute("aria-disabled", "false");
    expect(screen.getByRole("button", { name: /Add|新增/ })).toHaveAttribute(
      "aria-disabled",
      "false"
    );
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

    // 送出中都不能再操作。按 Enter 或送出鈕之後焦點在輸入框或送出鈕上：原生 disabled 會把焦點丟到 body，
    // 這兩個只讀＋aria-disabled；取消鈕送出中焦點不在它上面，維持原生 disabled
    const textbox = screen.getByRole("textbox");
    expect(textbox).toHaveProperty("readOnly", true);
    expect(textbox).toHaveAttribute("aria-disabled", "true");
    expect(textbox).not.toBeDisabled();
    const submit = screen.getByRole("button", { name: /Loading|載入/ });
    expect(submit).toHaveAttribute("aria-disabled", "true");
    expect(submit).not.toBeDisabled();
    expect(screen.getByRole("button", { name: /Cancel|取消/ })).toBeDisabled();

    // Resolve to clean up
    resolveSubmit?.({ ok: true });
  });

  it("does not submit again while the first one is still being sent", async () => {
    const user = userEvent.setup();
    mockOnSubmit.mockReturnValue(new Promise(() => {}));
    renderForm();

    await user.type(screen.getByRole("textbox"), "Test");
    await user.click(screen.getByRole("button", { name: /Add|新增/ }));
    await user.type(screen.getByRole("textbox"), "{Enter}");
    await user.click(screen.getByRole("button", { name: /Loading|載入/ }));

    expect(mockOnSubmit).toHaveBeenCalledTimes(1);
  });

  it("cancel clears input and calls onCancel", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.type(screen.getByRole("textbox"), "Draft");
    await user.click(screen.getByRole("button", { name: /Cancel|取消/ }));

    expect(mockOnCancel).toHaveBeenCalled();
    expect(screen.getByRole("textbox")).toHaveValue("");
  });

  describe("after no response, once the category list read again shows it was added", () => {
    const node = (
      id: number,
      name: string,
      children: CategoryTreeNode[] = []
    ): CategoryTreeNode => ({
      id,
      name,
      description: null,
      icon: null,
      color: null,
      sort_order: id,
      repo_count: 0,
      children,
    });
    const FRONTEND = node(1, "Frontend", [node(2, "React")]);

    async function addWithoutAnswer(tree: CategoryTreeNode[], typed = "Backend") {
      const user = userEvent.setup();
      mockOnSubmit.mockResolvedValue({
        ok: false,
        error: new ApiError(0, API_ERROR_MESSAGES.TIMED_OUT),
      });
      const view = renderForm(tree);
      await user.type(screen.getByRole("textbox"), typed);
      await user.click(screen.getByRole("button", { name: /Add|新增/ }));
      await screen.findByRole("status");
      const rerenderWith = (next: CategoryTreeNode[]) =>
        view.rerender(
          <CategoryAddForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} tree={next} />
        );
      return { user, rerenderWith };
    }

    it("closes as if it was added once a new category with that name shows up", async () => {
      // 分類名稱可以重複：說明清掉、表單還開著的話，再按一次會多一個同名的。送出的是去掉前後空白的名稱
      const { rerenderWith } = await addWithoutAnswer([FRONTEND], " Backend ");

      rerenderWith([FRONTEND, node(7, "Backend")]);

      expect(mockOnCancel).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole("status")).toBeNull();
      expect(screen.getByRole("textbox")).toHaveValue("");
    });

    it("only stops saying it is unclear when the name was changed meanwhile", async () => {
      // 使用者已經在打別的名稱：不關表單、不丟掉打的字
      const { user, rerenderWith } = await addWithoutAnswer([FRONTEND]);
      await user.type(screen.getByRole("textbox"), " API");

      rerenderWith([FRONTEND, node(7, "Backend")]);

      expect(screen.queryByRole("status")).toBeNull();
      expect(mockOnCancel).not.toHaveBeenCalled();
      expect(screen.getByRole("textbox")).toHaveValue("Backend API");

      // 清掉了就不會再冒出來
      rerenderWith([FRONTEND]);
      expect(screen.queryByRole("status")).toBeNull();
    });

    it.each([
      ["no category with that name shows up", [FRONTEND], [FRONTEND, node(7, "Backends")]],
      [
        "the category with that name was already there when pressed",
        [FRONTEND, node(3, "Backend")],
        [FRONTEND, node(3, "Backend")],
      ],
      [
        "an existing category is renamed to it",
        [FRONTEND, node(3, "Old")],
        [FRONTEND, node(3, "Backend")],
      ],
      [
        "an existing child category is renamed to it",
        [FRONTEND],
        [node(1, "Frontend", [node(2, "Backend")])],
      ],
    ])("keeps saying it is unclear when %s", async (_label, before, after) => {
      const { rerenderWith } = await addWithoutAnswer(before);

      rerenderWith(after);

      expect(screen.getByRole("status")).toHaveTextContent(
        interpolate(copy.timedOut, { name: "Backend" })
      );
      expect(mockOnCancel).not.toHaveBeenCalled();
    });

    it("finds it among child categories too", async () => {
      const { rerenderWith } = await addWithoutAnswer([FRONTEND]);

      rerenderWith([node(1, "Frontend", [node(2, "React"), node(7, "Backend")])]);

      expect(mockOnCancel).toHaveBeenCalledTimes(1);
    });

    it("keeps saying it was not added when the server said so", async () => {
      // 自己收起來的只有「不確定」：伺服器明說沒做成的那一次，就是沒做成
      const user = userEvent.setup();
      mockOnSubmit.mockResolvedValue({
        ok: false,
        error: new ApiError(500, "Internal server error"),
      });
      const view = renderForm([FRONTEND]);
      await user.type(screen.getByRole("textbox"), "Backend");
      await user.click(screen.getByRole("button", { name: /Add|新增/ }));
      await screen.findByRole("alert");

      view.rerender(
        <CategoryAddForm
          onSubmit={mockOnSubmit}
          onCancel={mockOnCancel}
          tree={[FRONTEND, node(7, "Backend")]}
        />
      );

      expect(screen.getByRole("alert")).toBeInTheDocument();
      expect(mockOnCancel).not.toHaveBeenCalled();
    });
  });
});
