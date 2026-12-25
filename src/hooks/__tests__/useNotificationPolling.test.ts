import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";
import { createElement } from "react";
import type { ReactNode, SetStateAction } from "react";
import { QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { useNotificationPolling } from "../useNotificationPolling";
import type { Notification } from "../useNotifications";
import type { LocalMarks } from "../../utils/notificationHelpers";
import * as apiClient from "../../api/client";
import { createTestQueryClient, queryKeys } from "../../lib/react-query";
import { NOTIFICATION_POLL_INTERVAL_MS } from "../../constants/polling";

vi.mock("../../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api/client")>();
  return {
    ...actual,
    listTriggeredAlerts: vi.fn(),
  };
});

vi.mock("../../utils/notificationHelpers", () => ({
  alertsToNotifications: vi.fn(() => []),
  sortNotifications: vi.fn((n: Notification[]) => n),
  mergeNotifications: vi.fn((newN: Notification[]) => newN),
}));

vi.mock("../../utils/logger", () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

function createWrapper() {
  const client = createTestQueryClient();
  return ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children);
}

describe("useNotificationPolling", () => {
  let mockSetNotifications: ReturnType<
    typeof vi.fn<(value: SetStateAction<Notification[]>) => void>
  >;
  let mockLocalMarksRef: { current: LocalMarks };

  beforeEach(() => {
    vi.clearAllMocks();
    mockSetNotifications = vi.fn<(value: SetStateAction<Notification[]>) => void>();
    mockLocalMarksRef = { current: { reads: new Set(), dismissals: new Set() } };
    vi.mocked(apiClient.listTriggeredAlerts).mockResolvedValue([]);
  });

  it("counts as loading while the query is paused before its first answer", async () => {
    // sidecar 還沒連上時查詢是暫停的，React Query 自己的 isLoading 是 false：這支 hook 的 isLoading 要看 isPending，
    // 不然鈴鐺會誤說「沒有通知」
    onlineManager.setOnline(false);
    try {
      const { result } = renderHook(
        () => useNotificationPolling(mockSetNotifications, mockLocalMarksRef),
        { wrapper: createWrapper() }
      );
      expect(result.current.isLoading).toBe(true);
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it("fetches notifications on mount", async () => {
    renderHook(() => useNotificationPolling(mockSetNotifications, mockLocalMarksRef), {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      // 鈴鐺不列清除過的（儀表板的近期活動另外讀，照列）
      expect(apiClient.listTriggeredAlerts).toHaveBeenCalledWith(false, 50, undefined, {
        excludeDismissed: true,
      });
    });
  });

  it("starts in loading state and becomes false after fetch", async () => {
    const { result } = renderHook(
      () => useNotificationPolling(mockSetNotifications, mockLocalMarksRef),
      { wrapper: createWrapper() }
    );

    // React Query 掛上就會讀取
    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });
  });

  it("reports the failed load on API failure", async () => {
    vi.mocked(apiClient.listTriggeredAlerts).mockRejectedValue(new Error("Network error"));

    const { result } = renderHook(
      () => useNotificationPolling(mockSetNotifications, mockLocalMarksRef),
      { wrapper: createWrapper() }
    );

    await waitFor(() => {
      expect(result.current.loadFailed).toBe(true);
    });
  });

  it("keeps reporting the failed load while a retry is in flight", async () => {
    // 還沒讀到過任何通知時，重試一開始 React Query 就把 error 清掉；畫面上的「讀不到」不能跟著消失
    vi.mocked(apiClient.listTriggeredAlerts).mockRejectedValueOnce(new Error("Network error"));
    const { result } = renderHook(
      () => useNotificationPolling(mockSetNotifications, mockLocalMarksRef),
      { wrapper: createWrapper() }
    );
    await waitFor(() => expect(result.current.loadFailed).toBe(true));
    expect(result.current.loadInProgress).toBe(false);

    let finishRetry: (alerts: never[]) => void = () => {};
    vi.mocked(apiClient.listTriggeredAlerts).mockReturnValue(
      new Promise((resolve) => {
        finishRetry = resolve;
      })
    );
    act(() => {
      void result.current.refresh();
    });

    await waitFor(() => expect(result.current.loadInProgress).toBe(true));
    expect(result.current.loadFailed).toBe(true);

    await act(async () => {
      finishRetry([]);
    });
    await waitFor(() => expect(result.current.loadFailed).toBe(false));
  });

  it("refresh triggers a new fetch", async () => {
    const { result } = renderHook(
      () => useNotificationPolling(mockSetNotifications, mockLocalMarksRef),
      { wrapper: createWrapper() }
    );

    await waitFor(() => {
      expect(apiClient.listTriggeredAlerts).toHaveBeenCalledTimes(1);
    });

    await act(async () => {
      await result.current.refresh();
    });

    await waitFor(() => {
      expect(apiClient.listTriggeredAlerts).toHaveBeenCalledTimes(2);
    });
  });

  it("refresh also reads the dashboard's triggered alerts again", async () => {
    // 通知中心用它在確認、清除之後重讀：儀表板的「活躍警報」是同一份資料，不輪詢
    // 不回收沒人看的查詢：先放進去的那份要留到斷言的時候
    const client = createTestQueryClient();
    client.setDefaultOptions({
      queries: { ...client.getDefaultOptions().queries, gcTime: Infinity },
    });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);
    client.setQueryData(queryKeys.alerts.triggered(), []);
    const { result } = renderHook(
      () => useNotificationPolling(mockSetNotifications, mockLocalMarksRef),
      { wrapper }
    );

    await act(async () => {
      await result.current.refresh();
    });

    expect(client.getQueryState(queryKeys.alerts.triggered())?.isInvalidated).toBe(true);
  });

  it("reads again right away when the data engine is back, even if it just read", async () => {
    // 正式的全域設定讓 5 分鐘內讀過的不重讀；測試用的 client 是 0，不換掉的話這支 hook 自己有沒有要求重讀看不出來
    const client = createTestQueryClient();
    client.setDefaultOptions({
      queries: { ...client.getDefaultOptions().queries, staleTime: 5 * 60 * 1000 },
    });
    const { result } = renderHook(
      () => useNotificationPolling(mockSetNotifications, mockLocalMarksRef),
      {
        wrapper: ({ children }: { children: ReactNode }) =>
          createElement(QueryClientProvider, { client }, children),
      }
    );
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(apiClient.listTriggeredAlerts).toHaveBeenCalledTimes(1);

    try {
      act(() => onlineManager.setOnline(false));
      act(() => onlineManager.setOnline(true));

      await waitFor(() => expect(apiClient.listTriggeredAlerts).toHaveBeenCalledTimes(2));
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it("reads again at every polling interval, and stops once unmounted", async () => {
    vi.useFakeTimers();
    try {
      const { unmount } = renderHook(
        () => useNotificationPolling(mockSetNotifications, mockLocalMarksRef),
        { wrapper: createWrapper() }
      );
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(apiClient.listTriggeredAlerts).toHaveBeenCalledTimes(1);

      await act(() => vi.advanceTimersByTimeAsync(NOTIFICATION_POLL_INTERVAL_MS));
      expect(apiClient.listTriggeredAlerts).toHaveBeenCalledTimes(2);
      await act(() => vi.advanceTimersByTimeAsync(NOTIFICATION_POLL_INTERVAL_MS));
      expect(apiClient.listTriggeredAlerts).toHaveBeenCalledTimes(3);

      unmount();
      await act(() => vi.advanceTimersByTimeAsync(3 * NOTIFICATION_POLL_INTERVAL_MS));
      expect(apiClient.listTriggeredAlerts).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("handles non-Error exceptions in fetch", async () => {
    vi.mocked(apiClient.listTriggeredAlerts).mockRejectedValue("string error");

    const { result } = renderHook(
      () => useNotificationPolling(mockSetNotifications, mockLocalMarksRef),
      { wrapper: createWrapper() }
    );

    await waitFor(() => {
      expect(result.current.loadFailed).toBe(true);
    });
  });
});
