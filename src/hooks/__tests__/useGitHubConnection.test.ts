/**
 * useGitHubConnection 接真的輪詢 hook：取消之後不再輪詢，代碼的期限到了也不會再跳出過期。
 * 卡片怎麼顯示由 GitHubConnection 的測試守。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { createElement } from "react";
import type { ReactNode } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createTestQueryClient } from "../../lib/react-query";
import type { DeviceCodeResponse } from "../../api/types";

vi.mock("../../api/client", () => ({
  getGitHubConnectionStatus: vi.fn(),
  initiateDeviceFlow: vi.fn(),
  disconnectGitHub: vi.fn(),
  pollAuthorization: vi.fn(),
}));
vi.mock("../../utils/url", () => ({
  safeOpenUrl: vi.fn(() => Promise.resolve()),
  isSafeUrl: () => true,
}));
vi.mock("../useOnlineStatus", () => ({ useOnlineStatus: () => true }));

import { getGitHubConnectionStatus, initiateDeviceFlow, pollAuthorization } from "../../api/client";
import { useGitHubConnection } from "../useGitHubConnection";

const DEVICE_CODE: DeviceCodeResponse = {
  device_code: "dc",
  user_code: "ABCD-1234",
  verification_uri: "https://github.com/login/device",
  expires_in: 900,
  interval: 5,
};

function renderConnection() {
  const client = createTestQueryClient();
  return renderHook(() => useGitHubConnection(), {
    wrapper: ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children),
  });
}

describe("useGitHubConnection", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetAllMocks();
    vi.mocked(getGitHubConnectionStatus).mockResolvedValue({ connected: false });
    vi.mocked(initiateDeviceFlow).mockResolvedValue(DEVICE_CODE);
    vi.mocked(pollAuthorization).mockResolvedValue({ status: "pending" });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("stops polling once cancelled and does not say the code expired later", async () => {
    const { result } = renderConnection();
    await act(async () => {
      await result.current.startDeviceFlow();
    });
    expect(result.current.flow.kind).toBe("awaiting_auth");

    act(() => result.current.cancelAuth());
    await act(async () => {
      await vi.advanceTimersByTimeAsync((DEVICE_CODE.expires_in + 60) * 1000);
    });

    expect(pollAuthorization).not.toHaveBeenCalled();
    expect(result.current.banner).toBeNull();
    expect(result.current.flow.kind).toBe("idle");
  });

  it("keeps polling while awaiting authorization", async () => {
    // 上一條的對照組：沒取消的話，初始延遲之後就會輪詢
    const { result } = renderConnection();
    await act(async () => {
      await result.current.startDeviceFlow();
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });

    expect(pollAuthorization).toHaveBeenCalled();
    expect(result.current.flow.kind).toBe("awaiting_auth");
  });
});
