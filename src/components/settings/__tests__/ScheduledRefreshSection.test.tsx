/**
 * 定時更新的存檔鈕：沒選別的、存檔中都標成不能按（aria-disabled，不用 disabled：停用正拿著焦點的按鈕，焦點會掉到 body），
 * 按了也不送。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createTestQueryClient } from "../../../lib/react-query";

const mockGetFetchInterval = vi.fn();
const mockUpdateFetchInterval = vi.fn();

vi.mock("../../../api/client", () => ({
  getFetchInterval: (...args: unknown[]) => mockGetFetchInterval(...args),
  updateFetchInterval: (...args: unknown[]) => mockUpdateFetchInterval(...args),
}));

import { ScheduledRefreshSection } from "../ScheduledRefreshSection";

function renderSection() {
  return render(
    <QueryClientProvider client={createTestQueryClient()}>
      <ScheduledRefreshSection onToast={vi.fn()} />
    </QueryClientProvider>
  );
}

/** 等 mutation 跑到呼叫 API（中間隔著 onMutate 的 await）與畫面收到通知（setTimeout 0） */
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));

describe("ScheduledRefreshSection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetFetchInterval.mockResolvedValue({ interval_minutes: 60 });
  });

  it("marks Save unavailable without disabling it until another interval is picked, and a press does not save", async () => {
    renderSection();
    const select = await screen.findByLabelText("Fetch interval");
    const save = screen.getByRole("button", { name: "Save" });
    expect(save).toHaveAttribute("aria-disabled", "true");
    expect(save).not.toBeDisabled();
    fireEvent.click(save);
    await settle();
    expect(mockUpdateFetchInterval).not.toHaveBeenCalled();

    fireEvent.change(select, { target: { value: "360" } });
    expect(save).toHaveAttribute("aria-disabled", "false");
  });

  it("marks Save unavailable while saving, and a quick second press does not save again", async () => {
    mockUpdateFetchInterval.mockReturnValue(new Promise(() => {}));
    renderSection();
    fireEvent.change(await screen.findByLabelText("Fetch interval"), { target: { value: "360" } });
    const save = screen.getByRole("button", { name: "Save" });

    // 連按兩下：第二下時畫面還沒收到第一下的通知
    fireEvent.click(save);
    fireEvent.click(save);
    await waitFor(() => expect(save).toHaveAttribute("aria-disabled", "true"));
    expect(save).not.toBeDisabled();
    fireEvent.click(save);
    await settle();

    expect(mockUpdateFetchInterval).toHaveBeenCalledTimes(1);
    expect(mockUpdateFetchInterval).toHaveBeenCalledWith(360);
  });
});
