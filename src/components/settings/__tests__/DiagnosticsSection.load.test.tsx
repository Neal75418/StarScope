/**
 * 設定頁的診斷區塊：讀取狀態怎麼上畫面（第一次讀不到、定期重讀、讀到之後重讀失敗、GitHub 配額讀不到）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { DiagnosticsSection } from "../DiagnosticsSection";
import { getDiagnostics, getGitHubConnectionStatus } from "../../../api/client";
import type { DiagnosticsResponse } from "../../../api/client";
import { ApiError } from "../../../api/types";
import { createTestQueryClient, queryClient, queryKeys } from "../../../lib/react-query";
import { interpolate } from "../../../i18n";
import { translations } from "../../../i18n/translations";

vi.mock("../../../api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../api/client")>()),
  getDiagnostics: vi.fn(),
  getGitHubConnectionStatus: vi.fn(),
  getRecentLogs: vi.fn(),
}));
vi.mock("../../../hooks/useSmartInterval", () => ({
  useSmartInterval: () => false,
}));
let mockLevel: "online" | "offline" | "sidecar-down" = "online";
vi.mock("../../../contexts/AppStatusContext", () => ({
  useAppStatus: () => ({
    isOnline: true,
    level: mockLevel,
    showBanner: false,
    bannerMessage: null,
  }),
}));

const t = translations.en;
const copy = t.settings.diagnostics;

const DIAGNOSTICS: DiagnosticsResponse = {
  version: "0.4.0",
  db_path: "~/.starscope/starscope.db",
  db_size_mb: 5.2,
  total_repos: 10,
  total_snapshots: 150,
  last_snapshot_at: null,
  uptime_seconds: 3600,
  last_fetch_success: null,
  last_fetch_failure: null,
  last_fetch_error: null,
  last_alert_check: null,
  last_alert_check_problem: null,
  last_backup: null,
} as DiagnosticsResponse;

const withCause = (outcome: string, cause: string) =>
  interpolate(t.failure.withCause, { outcome, cause });

function later<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function renderSection() {
  const client = createTestQueryClient();
  render(
    <QueryClientProvider client={client}>
      <DiagnosticsSection />
    </QueryClientProvider>
  );
  return client;
}

const diagnosticsKey = [...queryKeys.connection.all, "diagnostics"];

beforeEach(() => {
  vi.resetAllMocks();
  mockLevel = "online";
  vi.mocked(getGitHubConnectionStatus).mockResolvedValue({
    connected: true,
    rate_limit_remaining: 4500,
    rate_limit_total: 5000,
  });
});
afterEach(() => {
  onlineManager.setOnline(true);
});

describe("DiagnosticsSection loading", () => {
  it("says the diagnostics could not be loaded and offers a retry, keeping both while retrying", async () => {
    const retry = later<DiagnosticsResponse>();
    vi.mocked(getDiagnostics)
      .mockRejectedValueOnce(new Error("Internal server error"))
      .mockReturnValueOnce(retry.promise);
    renderSection();

    const error = await screen.findByTestId("diagnostics-load-error");
    expect(error).toHaveTextContent(withCause(copy.loadFailed, t.failure.retry));
    expect(screen.queryByText("Internal server error")).toBeNull();

    fireEvent.click(within(error).getByRole("button", { name: "Retry" }));

    expect(await within(error).findByRole("button", { name: "Retrying…" })).toHaveAttribute(
      "aria-disabled",
      "true"
    );
    expect(screen.queryByText(t.common.loading)).toBeNull();
    await act(async () => {
      retry.resolve(DIAGNOSTICS);
    });
    expect(await screen.findByText("0.4.0")).toBeInTheDocument();
    expect(screen.queryByTestId("diagnostics-load-error")).toBeNull();
    expect(screen.queryByTestId("diagnostics-refresh-failed")).toBeNull();
    expect(screen.queryByText(t.common.loading)).toBeNull();
  });

  it("keeps saying it could not be loaded while a scheduled re-read is out", async () => {
    // 定期重讀一開始，React Query 就把還沒有資料的查詢的 error 清掉
    vi.mocked(getDiagnostics)
      .mockRejectedValueOnce(new Error("boom"))
      .mockReturnValueOnce(new Promise(() => {}));
    const client = renderSection();
    await screen.findByTestId("diagnostics-load-error");

    await act(async () => {
      void client.refetchQueries({ queryKey: diagnosticsKey });
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(getDiagnostics).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("diagnostics-load-error")).toBeInTheDocument();
    expect(screen.queryByText(t.common.loading)).toBeNull();
  });

  it("says the data engine is not responding when that is why the diagnostics could not be loaded", async () => {
    mockLevel = "sidecar-down";
    vi.mocked(getDiagnostics).mockRejectedValueOnce(new Error("boom"));
    renderSection();

    expect(await screen.findByTestId("diagnostics-load-error")).toHaveTextContent(
      withCause(copy.loadFailed, t.status.sidecarDown)
    );
  });

  it("keeps loading, not failing, while the first read waits for the connection", async () => {
    act(() => onlineManager.setOnline(false));
    vi.mocked(getDiagnostics).mockResolvedValue(DIAGNOSTICS);
    renderSection();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(getDiagnostics).not.toHaveBeenCalled();
    expect(screen.getByText(t.common.loading)).toBeInTheDocument();
    expect(screen.queryByTestId("diagnostics-load-error")).toBeNull();
    act(() => onlineManager.setOnline(true));
    expect(await screen.findByText("0.4.0")).toBeInTheDocument();
  });

  it("keeps the diagnostics and says they were not updated when a re-read fails, until a retry comes back", async () => {
    const retry = later<DiagnosticsResponse>();
    vi.mocked(getDiagnostics)
      .mockResolvedValueOnce(DIAGNOSTICS)
      .mockRejectedValueOnce(new Error("boom"))
      .mockReturnValueOnce(retry.promise);
    const client = renderSection();
    await screen.findByText("0.4.0");

    await act(async () => {
      await client.refetchQueries({ queryKey: diagnosticsKey });
    });

    const notice = await screen.findByTestId("diagnostics-refresh-failed");
    expect(notice).toHaveTextContent(copy.refreshFailed);
    expect(screen.getByText("0.4.0")).toBeInTheDocument();
    expect(screen.queryByTestId("diagnostics-load-error")).toBeNull();
    fireEvent.click(within(notice).getByRole("button", { name: "Retry" }));
    expect(await within(notice).findByRole("button", { name: "Retrying…" })).toHaveAttribute(
      "aria-disabled",
      "true"
    );
    await act(async () => {
      retry.resolve(DIAGNOSTICS);
    });
    await waitFor(() => expect(screen.queryByTestId("diagnostics-refresh-failed")).toBeNull());
  });

  it("says the GitHub quota could not be loaded instead of dropping the row", async () => {
    vi.mocked(getDiagnostics).mockResolvedValue(DIAGNOSTICS);
    vi.mocked(getGitHubConnectionStatus).mockRejectedValue(new Error("boom"));
    renderSection();
    await screen.findByText("0.4.0");

    const label = await screen.findByText(copy.rateLimit);
    expect(label.closest(".diagnostics-item")).toHaveTextContent(copy.rateLimitUnavailable);
  });

  it("says the GitHub quota could not be loaded after asking once, with the app's query defaults", async () => {
    // GitHub 確認不了時後端等到逾時才回 502：再試一次就要多等一輪。測試用的 client 本來就不重試，這裡照 app 的預設值
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: queryClient.getDefaultOptions().queries?.retry, retryDelay: 0 },
      },
    });
    vi.mocked(getDiagnostics).mockResolvedValue(DIAGNOSTICS);
    vi.mocked(getGitHubConnectionStatus).mockRejectedValue(
      new ApiError(502, "Upstream service unreachable")
    );
    render(
      <QueryClientProvider client={client}>
        <DiagnosticsSection />
      </QueryClientProvider>
    );

    const label = await screen.findByText(copy.rateLimit);
    await waitFor(() =>
      expect(label.closest(".diagnostics-item")).toHaveTextContent(copy.rateLimitUnavailable)
    );
    expect(getGitHubConnectionStatus).toHaveBeenCalledTimes(1);
    client.clear();
  });

  it("shows no quota row when GitHub is not connected", async () => {
    vi.mocked(getDiagnostics).mockResolvedValue(DIAGNOSTICS);
    vi.mocked(getGitHubConnectionStatus).mockResolvedValue({ connected: false });
    renderSection();
    await screen.findByText("0.4.0");
    await waitFor(() => expect(getGitHubConnectionStatus).toHaveBeenCalled());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(screen.queryByText(copy.rateLimit)).toBeNull();
  });

  it("shows no quota row while the GitHub status is still being read", async () => {
    vi.mocked(getDiagnostics).mockResolvedValue(DIAGNOSTICS);
    vi.mocked(getGitHubConnectionStatus).mockReturnValue(new Promise(() => {}));
    renderSection();
    await screen.findByText("0.4.0");
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(screen.queryByText(copy.rateLimit)).toBeNull();
  });

  it("keeps showing no quota row when re-reading a not-connected status fails", async () => {
    // 最後讀到的是未連線（沒有配額）：上面的 GitHub 連結卡片會說沒有更新成功，這一列照讀到的不顯示
    vi.mocked(getDiagnostics).mockResolvedValue(DIAGNOSTICS);
    vi.mocked(getGitHubConnectionStatus)
      .mockResolvedValueOnce({ connected: false })
      .mockRejectedValueOnce(new Error("boom"));
    const client = renderSection();
    await screen.findByText("0.4.0");
    await waitFor(() => expect(getGitHubConnectionStatus).toHaveBeenCalledTimes(1));

    await act(async () => {
      await client.refetchQueries({ queryKey: queryKeys.connection.status() });
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(getGitHubConnectionStatus).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(copy.rateLimit)).toBeNull();
  });

  it("keeps saying the quota could not be loaded while it is re-read", async () => {
    // 還沒有資料的查詢一重讀，React Query 就把 error 清掉：只看 isError 的話這一列每分鐘消失一次
    vi.mocked(getDiagnostics).mockResolvedValue(DIAGNOSTICS);
    vi.mocked(getGitHubConnectionStatus)
      .mockRejectedValueOnce(new Error("boom"))
      .mockReturnValueOnce(new Promise(() => {}));
    const client = renderSection();
    await screen.findByText("0.4.0");
    const label = await screen.findByText(copy.rateLimit);
    expect(label.closest(".diagnostics-item")).toHaveTextContent(copy.rateLimitUnavailable);

    await act(async () => {
      void client.refetchQueries({ queryKey: queryKeys.connection.status() });
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(getGitHubConnectionStatus).toHaveBeenCalledTimes(2);
    expect(screen.getByText(copy.rateLimit).closest(".diagnostics-item")).toHaveTextContent(
      copy.rateLimitUnavailable
    );
  });

  it("keeps the quota that was read when re-reading it fails", async () => {
    vi.mocked(getDiagnostics).mockResolvedValue(DIAGNOSTICS);
    vi.mocked(getGitHubConnectionStatus)
      .mockResolvedValueOnce({
        connected: true,
        rate_limit_remaining: 4500,
        rate_limit_total: 5000,
      })
      .mockRejectedValueOnce(new Error("boom"));
    const client = renderSection();
    await screen.findByText("4500 / 5000");

    await act(async () => {
      await client.refetchQueries({ queryKey: queryKeys.connection.status() });
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(getGitHubConnectionStatus).toHaveBeenCalledTimes(2);
    expect(client.getQueryState(queryKeys.connection.status())?.status).toBe("error");
    expect(screen.getByText("4500 / 5000")).toBeInTheDocument();
    expect(screen.queryByText(copy.rateLimitUnavailable)).toBeNull();
  });

  it("shows a retry pressed while the data engine is unreachable as in progress", async () => {
    vi.mocked(getDiagnostics).mockRejectedValueOnce(new Error("boom"));
    renderSection();
    const error = await screen.findByTestId("diagnostics-load-error");
    act(() => onlineManager.setOnline(false));

    fireEvent.click(within(error).getByRole("button", { name: "Retry" }));

    expect(await within(error).findByRole("button", { name: "Retrying…" })).toHaveAttribute(
      "aria-disabled",
      "true"
    );
    expect(getDiagnostics).toHaveBeenCalledTimes(1);
  });
});
