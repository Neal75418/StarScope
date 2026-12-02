import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, waitFor, act } from "@testing-library/react";
import { createElement } from "react";
import type { ReactNode } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { createTestQueryClient, queryKeys } from "../../lib/react-query";

vi.mock("../../api/client", () => ({
  getGitHubConnectionStatus: vi.fn(),
}));

import { getGitHubConnectionStatus } from "../../api/client";
import { useConnectionStatus } from "../useConnectionStatus";

const mockGetStatus = vi.mocked(getGitHubConnectionStatus);

function createWrapper(client: QueryClient = createTestQueryClient()) {
  return ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children);
}

describe("useConnectionStatus", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("is not ready and reading at first", () => {
    mockGetStatus.mockReturnValue(new Promise(() => {}));

    const { result } = renderHook(() => useConnectionStatus(), { wrapper: createWrapper() });

    expect(result.current.status).toBeNull();
    expect(result.current.load.ready).toBe(false);
    expect(result.current.load.failed).toBe(false);
    expect(result.current.load.inProgress).toBe(true);
  });

  it("returns the status once it is read", async () => {
    mockGetStatus.mockResolvedValue({ connected: true, username: "testuser" });

    const { result } = renderHook(() => useConnectionStatus(), { wrapper: createWrapper() });

    await waitFor(() => expect(result.current.load.ready).toBe(true));
    expect(result.current.status?.connected).toBe(true);
    expect(result.current.status?.username).toBe("testuser");
    expect(result.current.load.failed).toBe(false);
  });

  it("reports a failed read through load, without a status", async () => {
    mockGetStatus.mockRejectedValue(new Error("Network error"));

    const { result } = renderHook(() => useConnectionStatus(), { wrapper: createWrapper() });

    await waitFor(() => expect(result.current.load.failed).toBe(true));
    expect(result.current.load.ready).toBe(false);
    expect(result.current.status).toBeNull();
  });

  it("keeps the status it read when a re-read fails", async () => {
    mockGetStatus
      .mockResolvedValueOnce({ connected: true, username: "testuser" })
      .mockRejectedValueOnce(new Error("boom"));
    const { result } = renderHook(() => useConnectionStatus(), { wrapper: createWrapper() });
    await waitFor(() => expect(result.current.load.ready).toBe(true));

    await act(async () => {
      await result.current.refresh();
    });

    // refresh 不會 reject；讀到的狀態留著，另外看 failed
    await waitFor(() => expect(result.current.load.failed).toBe(true));
    expect(result.current.load.ready).toBe(true);
    expect(result.current.status?.username).toBe("testuser");
  });

  it("refresh reads again and resolves once it settled", async () => {
    mockGetStatus.mockResolvedValueOnce({ connected: false });
    const { result } = renderHook(() => useConnectionStatus(), { wrapper: createWrapper() });
    await waitFor(() => expect(result.current.load.ready).toBe(true));
    mockGetStatus.mockResolvedValueOnce({ connected: true, username: "newuser" });

    await act(async () => {
      await result.current.refresh();
    });

    expect(mockGetStatus).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(result.current.status?.username).toBe("newuser"));
  });

  it("setStatus writes into the query that the diagnostics section shares", async () => {
    mockGetStatus.mockResolvedValueOnce({ connected: true, username: "testuser" });
    const client = createTestQueryClient();
    const { result } = renderHook(() => useConnectionStatus(), { wrapper: createWrapper(client) });
    await waitFor(() => expect(result.current.load.ready).toBe(true));

    await act(async () => {
      await result.current.setStatus(null);
    });

    expect(client.getQueryData(queryKeys.connection.status())).toBeNull();
    await waitFor(() => expect(result.current.status).toBeNull());
    // 中斷連結之後設成 null 也算讀到了（同未連線），不是回到讀取中
    expect(result.current.load.ready).toBe(true);
  });
});
