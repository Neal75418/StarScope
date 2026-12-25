/**
 * 快照保留期限的存檔鈕：還沒改、超出範圍（30–730 天）、存檔中都標成不能按（aria-disabled，不用 disabled：
 * 停用正拿著焦點的按鈕，焦點會掉到 body），按了也不送。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createTestQueryClient } from "../../../lib/react-query";

const mockGetSnapshotRetention = vi.fn();
const mockUpdateSnapshotRetention = vi.fn();

vi.mock("../../../api/client", () => ({
  getSnapshotRetention: (...args: unknown[]) => mockGetSnapshotRetention(...args),
  updateSnapshotRetention: (...args: unknown[]) => mockUpdateSnapshotRetention(...args),
}));

import { SnapshotRetentionSection } from "../SnapshotRetentionSection";

function renderSection() {
  return render(
    <QueryClientProvider client={createTestQueryClient()}>
      <SnapshotRetentionSection onToast={vi.fn()} />
    </QueryClientProvider>
  );
}

/** 等 mutation 跑到呼叫 API（中間隔著 onMutate 的 await）與畫面收到通知（setTimeout 0） */
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));

describe("SnapshotRetentionSection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // 不用 90：那是元件裡的備用值，分不出比的是不是存著的
    mockGetSnapshotRetention.mockResolvedValue({ retention_days: 180 });
  });

  it("marks Save unavailable without disabling it until a valid new value is typed, and a press does not save", async () => {
    renderSection();
    const input = await screen.findByLabelText("Retain for (days)");
    const save = screen.getByRole("button", { name: "Save" });
    expect(save).toHaveAttribute("aria-disabled", "true");
    expect(save).not.toBeDisabled();
    fireEvent.click(save);
    await settle();
    expect(mockUpdateSnapshotRetention).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: "120" } });
    expect(save).toHaveAttribute("aria-disabled", "false");
  });

  it.each(["30", "730"])("saves %s days, the edge of the allowed range", async (typed) => {
    mockUpdateSnapshotRetention.mockResolvedValue({ retention_days: Number(typed) });
    renderSection();
    fireEvent.change(await screen.findByLabelText("Retain for (days)"), {
      target: { value: typed },
    });
    const save = screen.getByRole("button", { name: "Save" });
    expect(save).toHaveAttribute("aria-disabled", "false");

    fireEvent.click(save);
    await settle();

    expect(mockUpdateSnapshotRetention.mock.calls).toEqual([[Number(typed)]]);
  });

  it.each([
    ["one day below the range", "29"],
    ["one day above the range", "731"],
    ["the days already saved", "180"],
    ["an empty field", ""],
  ])("marks Save unavailable for %s, and a press does not save", async (_what, typed) => {
    renderSection();
    const input = await screen.findByLabelText("Retain for (days)");
    const save = screen.getByRole("button", { name: "Save" });
    // 先打一個可以存的：不然鈕本來就不能按，看不出是這個值造成的
    fireEvent.change(input, { target: { value: "120" } });
    expect(save).toHaveAttribute("aria-disabled", "false");

    fireEvent.change(input, { target: { value: typed } });
    expect(save).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(save);
    await settle();

    expect(mockUpdateSnapshotRetention).not.toHaveBeenCalled();
  });

  it("marks Save unavailable while saving, and a quick second press does not save again", async () => {
    mockUpdateSnapshotRetention.mockReturnValue(new Promise(() => {}));
    renderSection();
    fireEvent.change(await screen.findByLabelText("Retain for (days)"), {
      target: { value: "120" },
    });
    const save = screen.getByRole("button", { name: "Save" });

    // 連按兩下：第二下時畫面還沒收到第一下的通知
    fireEvent.click(save);
    fireEvent.click(save);
    await waitFor(() => expect(save).toHaveAttribute("aria-disabled", "true"));
    expect(save).not.toBeDisabled();
    fireEvent.click(save);
    await settle();

    expect(mockUpdateSnapshotRetention).toHaveBeenCalledTimes(1);
    expect(mockUpdateSnapshotRetention).toHaveBeenCalledWith(120);
  });
});
