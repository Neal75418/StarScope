/**
 * 訊號門檻設定：儲存、重設為預設值、哪些時候按了不送，與存成功、失敗時的提示。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, render, screen, fireEvent, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { createElement } from "react";
import type { ReactNode } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createTestQueryClient } from "../../../lib/react-query";

const mockGetSignalThresholds = vi.fn();
const mockUpdateSignalThresholds = vi.fn();

vi.mock("../../../api/client", () => ({
  getSignalThresholds: (...args: unknown[]) => mockGetSignalThresholds(...args),
  updateSignalThresholds: (...args: unknown[]) => mockUpdateSignalThresholds(...args),
}));

import { SignalThresholdsSection } from "../SignalThresholdsSection";

const DEFAULTS = {
  rising_star_min_velocity: 10,
  sudden_spike_multiplier: 3,
  breakout_velocity_threshold: 2,
  viral_hn_min_score: 100,
};

/** 等 mutation 跑到呼叫 API（中間隔著 onMutate 的 await）與畫面收到通知（setTimeout 0） */
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));

function createWrapper() {
  const client = createTestQueryClient();
  return ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children);
}

describe("SignalThresholdsSection", () => {
  const mockOnToast = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSignalThresholds.mockResolvedValue(DEFAULTS);
  });

  it("renders fields with default values after loading", async () => {
    render(<SignalThresholdsSection onToast={mockOnToast} />, { wrapper: createWrapper() });

    await waitFor(() => {
      expect(screen.getByLabelText(/Rising Star/)).toHaveValue(10);
    });
    expect(screen.getByLabelText(/Sudden Spike/)).toHaveValue(3);
    expect(screen.getByLabelText(/Breakout/)).toHaveValue(2);
    expect(screen.getByLabelText(/Viral HN/)).toHaveValue(100);
  });

  it("marks Save unavailable without disabling it when nothing changed, and a press does not save", async () => {
    render(<SignalThresholdsSection onToast={mockOnToast} />, { wrapper: createWrapper() });

    await waitFor(() => {
      expect(screen.getByLabelText(/Rising Star/)).toBeInTheDocument();
    });

    const save = screen.getByRole("button", { name: /Save|儲存/ });
    expect(save).toHaveAttribute("aria-disabled", "true");
    expect(save).not.toBeDisabled();
    fireEvent.click(save);
    await settle();
    expect(mockUpdateSignalThresholds).not.toHaveBeenCalled();
  });

  it("marks both buttons unavailable while saving, and a quick second press of either does not send again", async () => {
    mockUpdateSignalThresholds.mockReturnValue(new Promise(() => {}));
    render(<SignalThresholdsSection onToast={mockOnToast} />, { wrapper: createWrapper() });
    await waitFor(() => {
      expect(screen.getByLabelText(/Rising Star/)).toBeInTheDocument();
    });
    fireEvent.change(screen.getByLabelText(/Rising Star/), { target: { value: "15" } });
    const save = screen.getByRole("button", { name: /Save|儲存/ });
    const reset = screen.getByRole("button", { name: /Reset|重置/ });
    expect(save).toHaveAttribute("aria-disabled", "false");
    expect(reset).toHaveAttribute("aria-disabled", "false");

    // 連按兩下：第二下時畫面還沒收到第一下的通知
    fireEvent.click(save);
    fireEvent.click(save);
    await waitFor(() => expect(save).toHaveAttribute("aria-disabled", "true"));
    expect(reset).toHaveAttribute("aria-disabled", "true");
    expect(save).not.toBeDisabled();
    expect(reset).not.toBeDisabled();
    fireEvent.click(reset);
    await settle();

    expect(mockUpdateSignalThresholds).toHaveBeenCalledTimes(1);
  });

  it("calls updateSignalThresholds on save with changed values", async () => {
    const user = userEvent.setup();
    mockUpdateSignalThresholds.mockResolvedValue({});
    render(<SignalThresholdsSection onToast={mockOnToast} />, { wrapper: createWrapper() });

    await waitFor(() => {
      expect(screen.getByLabelText(/Rising Star/)).toBeInTheDocument();
    });

    const input = screen.getByLabelText(/Rising Star/);
    await user.clear(input);
    await user.type(input, "15");

    await user.click(screen.getByRole("button", { name: /Save|儲存/ }));

    await waitFor(() => {
      expect(mockUpdateSignalThresholds).toHaveBeenCalledWith(
        expect.objectContaining({ rising_star_min_velocity: 15 })
      );
    });
  });

  it("shows error toast and aborts when draft has NaN value", async () => {
    const user = userEvent.setup();
    render(<SignalThresholdsSection onToast={mockOnToast} />, { wrapper: createWrapper() });

    await waitFor(() => {
      expect(screen.getByLabelText(/Rising Star/)).toBeInTheDocument();
    });

    // 用 fireEvent.change 直接觸發 change：jsdom 會把 number 欄位的 "abc" 清成空字串，草稿變成 ""，parseFloat 得到 NaN
    // （user.type 打不進 "abc"：user-event 自己會擋掉 number 欄位不收的字，值不會變）
    const input = screen.getByLabelText(/Rising Star/);
    fireEvent.change(input, { target: { value: "abc" } });

    await user.click(screen.getByRole("button", { name: /Save|儲存/ }));

    expect(mockOnToast).toHaveBeenCalledWith(expect.any(String), "error");
    expect(mockUpdateSignalThresholds).not.toHaveBeenCalled();
  });

  it("calls updateSignalThresholds with DEFAULTS on reset", async () => {
    const user = userEvent.setup();
    mockUpdateSignalThresholds.mockResolvedValue({});
    render(<SignalThresholdsSection onToast={mockOnToast} />, { wrapper: createWrapper() });

    await waitFor(() => {
      expect(screen.getByLabelText(/Rising Star/)).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: /Reset|重置/ }));

    await waitFor(() => {
      expect(mockUpdateSignalThresholds).toHaveBeenCalledWith(DEFAULTS);
    });
  });

  it("shows success toast after successful save", async () => {
    const user = userEvent.setup();
    mockUpdateSignalThresholds.mockResolvedValue({});
    render(<SignalThresholdsSection onToast={mockOnToast} />, { wrapper: createWrapper() });

    await waitFor(() => {
      expect(screen.getByLabelText(/Rising Star/)).toBeInTheDocument();
    });

    const input = screen.getByLabelText(/Rising Star/);
    await user.clear(input);
    await user.type(input, "20");

    await user.click(screen.getByRole("button", { name: /Save|儲存/ }));

    await waitFor(() => {
      expect(mockOnToast).toHaveBeenCalledWith(expect.any(String), "success");
    });
  });

  it("shows error toast when API fails", async () => {
    const user = userEvent.setup();
    mockUpdateSignalThresholds.mockRejectedValue(new Error("Server error"));
    render(<SignalThresholdsSection onToast={mockOnToast} />, { wrapper: createWrapper() });

    await waitFor(() => {
      expect(screen.getByLabelText(/Rising Star/)).toBeInTheDocument();
    });

    const input = screen.getByLabelText(/Rising Star/);
    await user.clear(input);
    await user.type(input, "20");

    await user.click(screen.getByRole("button", { name: /Save|儲存/ }));

    await waitFor(() => {
      expect(mockOnToast).toHaveBeenCalledWith(expect.any(String), "error");
    });
  });
});
