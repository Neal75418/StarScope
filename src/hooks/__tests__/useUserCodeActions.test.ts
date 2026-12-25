/**
 * useUserCodeActions 測試：開授權頁（不安全的網址不開）與複製代碼。
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";

vi.mock("../../utils/url", () => ({
  isSafeUrl: vi.fn(),
  safeOpenUrl: vi.fn(),
}));

vi.mock("../../constants/api", () => ({
  CLIPBOARD_FEEDBACK_MS: 100,
}));

import { useUserCodeActions } from "../useUserCodeActions";
import { isSafeUrl, safeOpenUrl } from "../../utils/url";
import type { DeviceCodeResponse } from "../../api/client";

function makeDeviceCode(overrides: Partial<DeviceCodeResponse> = {}): DeviceCodeResponse {
  return {
    device_code: "abc123",
    user_code: "ABCD-1234",
    verification_uri: "https://github.com/login/device",
    expires_in: 900,
    interval: 5,
    ...overrides,
  };
}

describe("useUserCodeActions", () => {
  let mockWindowOpen: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockWindowOpen = vi.fn();
    vi.stubGlobal("open", mockWindowOpen);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("opens URL via safeOpenUrl when Tauri opener works", async () => {
    vi.mocked(safeOpenUrl).mockResolvedValue(undefined);
    const { result } = renderHook(() => useUserCodeActions(makeDeviceCode()));

    await act(async () => {
      await result.current.openGitHubManually();
    });

    expect(safeOpenUrl).toHaveBeenCalledWith("https://github.com/login/device");
    expect(mockWindowOpen).not.toHaveBeenCalled();
  });

  it("falls back to window.open when safeOpenUrl fails and URL is safe", async () => {
    vi.mocked(safeOpenUrl).mockRejectedValue(new Error("Tauri not available"));
    vi.mocked(isSafeUrl).mockReturnValue(true);
    const { result } = renderHook(() => useUserCodeActions(makeDeviceCode()));

    await act(async () => {
      await result.current.openGitHubManually();
    });

    expect(isSafeUrl).toHaveBeenCalledWith("https://github.com/login/device");
    expect(mockWindowOpen).toHaveBeenCalledWith(
      "https://github.com/login/device",
      "_blank",
      "noopener,noreferrer"
    );
  });

  it("does NOT fall back to window.open when URL is unsafe", async () => {
    vi.mocked(safeOpenUrl).mockRejectedValue(new Error("Tauri not available"));
    vi.mocked(isSafeUrl).mockReturnValue(false);
    const code = makeDeviceCode({ verification_uri: "javascript:alert(1)" });
    const { result } = renderHook(() => useUserCodeActions(code));

    await act(async () => {
      await result.current.openGitHubManually();
    });

    expect(isSafeUrl).toHaveBeenCalledWith("javascript:alert(1)");
    expect(mockWindowOpen).not.toHaveBeenCalled();
  });

  it("does nothing when deviceCode is null", async () => {
    const { result } = renderHook(() => useUserCodeActions(null));

    await act(async () => {
      await result.current.openGitHubManually();
    });

    expect(safeOpenUrl).not.toHaveBeenCalled();
    expect(mockWindowOpen).not.toHaveBeenCalled();
  });

  it("copies the code and says so for a while, counted from the last press", () => {
    // 說明顯示 100ms（見上面的 mock）。第 60ms 再按一次：第 110ms 還在（第一次的計時器要取消），第 160ms 才收掉
    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    try {
      const { result } = renderHook(() => useUserCodeActions(makeDeviceCode()));
      expect(result.current.copied).toBe(false);

      act(() => result.current.copyUserCode());
      expect(writeText).toHaveBeenCalledWith("ABCD-1234");
      expect(result.current.copied).toBe(true);

      act(() => vi.advanceTimersByTime(60));
      act(() => result.current.copyUserCode());
      act(() => vi.advanceTimersByTime(50));
      expect(result.current.copied).toBe(true);
      act(() => vi.advanceTimersByTime(50));
      expect(result.current.copied).toBe(false);
    } finally {
      Reflect.deleteProperty(navigator, "clipboard");
      vi.useRealTimers();
    }
  });
});
