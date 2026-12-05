/**
 * DiagnosticsSection 元件測試。
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { createElement } from "react";
import type { ReactNode } from "react";
import { QueryClientProvider, useQuery } from "@tanstack/react-query";
import { createTestQueryClient, queryKeys } from "../../../lib/react-query";

vi.mock("../../../utils/logger", () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

vi.mock("../../../hooks/useSmartInterval", () => ({
  useSmartInterval: () => () => 60_000,
}));

vi.mock("../../../contexts/AppStatusContext", () => ({
  useAppStatus: () => ({ isOnline: true, level: "online", showBanner: false, bannerMessage: null }),
}));

const mockGetDiagnostics = vi.fn();
const mockGetGitHubConnectionStatus = vi.fn();
const mockGetRecentLogs = vi.fn();

vi.mock("../../../api/client", () => ({
  getDiagnostics: (...args: unknown[]) => mockGetDiagnostics(...args),
  getGitHubConnectionStatus: (...args: unknown[]) => mockGetGitHubConnectionStatus(...args),
  getRecentLogs: (...args: unknown[]) => mockGetRecentLogs(...args),
}));

const mockSaveFile = vi.fn();
vi.mock("../../../utils/saveFile", () => ({
  saveFile: (...args: unknown[]) => mockSaveFile(...args),
}));

import { DiagnosticsSection } from "../DiagnosticsSection";

const mockDiagnostics = {
  version: "0.4.0",
  db_path: "~/.starscope/starscope.db",
  db_size_mb: 5.2,
  total_repos: 10,
  total_snapshots: 150,
  last_snapshot_at: "2026-03-22T10:00:00Z",
  uptime_seconds: 3600,
  last_fetch_success: "2026-03-22T09:55:00Z",
  last_fetch_failure: null,
  last_fetch_error: null,
  last_alert_check: "2026-03-22T09:50:00Z",
  last_alert_check_problem: null,
  last_backup: "2026-03-22T02:00:00Z",
};

// 5 分 30 秒前：formatRelativeTime 的分鐘數無條件捨去成「5m」，測試跑得慢也不會跨到 6m
const fiveAndAHalfMinutesAgo = () => new Date(Date.now() - 5.5 * 60_000).toISOString();

function createWrapper() {
  const client = createTestQueryClient();
  return ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children);
}

describe("DiagnosticsSection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetDiagnostics.mockResolvedValue(mockDiagnostics);
    mockGetGitHubConnectionStatus.mockResolvedValue({
      connected: true,
      rate_limit_remaining: 4500,
      rate_limit_total: 5000,
    });
  });

  it("renders version and db size after loading", async () => {
    render(<DiagnosticsSection />, { wrapper: createWrapper() });

    await waitFor(() => {
      expect(screen.getByText("0.4.0")).toBeInTheDocument();
    });
    expect(screen.getByText("5.2 MB")).toBeInTheDocument();
  });

  // 只有最近做完的時間的話，分不出排程沒跑與每輪都有規則沒檢查完
  it("says how many rules the last alert check did not get to", async () => {
    mockGetDiagnostics.mockResolvedValue({
      ...mockDiagnostics,
      // 時間是這一輪的、不是上一次做完的（fixture 的 last_alert_check 是好幾個月前）
      last_alert_check_problem: { at: fiveAndAHalfMinutesAgo(), failed_rule_count: 2 },
    });
    render(<DiagnosticsSection />, { wrapper: createWrapper() });

    expect(await screen.findByText("Scheduled Alert Check Incomplete")).toBeInTheDocument();
    expect(screen.getByText("2 rule(s) not fully checked · 5m")).toBeInTheDocument();
  });

  it("says the last alert check failed when the whole round failed", async () => {
    mockGetDiagnostics.mockResolvedValue({
      ...mockDiagnostics,
      last_alert_check_problem: { at: fiveAndAHalfMinutesAgo(), failed_rule_count: null },
    });
    render(<DiagnosticsSection />, { wrapper: createWrapper() });

    expect(await screen.findByText("Scheduled Alert Check Incomplete")).toBeInTheDocument();
    expect(screen.getByText("Check failed · 5m")).toBeInTheDocument();
    expect(screen.queryByText(/not fully checked/)).not.toBeInTheDocument();
  });

  it("says nothing about the alert check when the last round completed", async () => {
    render(<DiagnosticsSection />, { wrapper: createWrapper() });

    await screen.findByText("0.4.0");
    expect(screen.queryByText("Scheduled Alert Check Incomplete")).not.toBeInTheDocument();
  });

  it("renders rate limit when available", async () => {
    render(<DiagnosticsSection />, { wrapper: createWrapper() });

    await waitFor(() => {
      expect(screen.getByText("4500 / 5000")).toBeInTheDocument();
    });
  });

  it("shows success feedback after log export", async () => {
    mockGetRecentLogs.mockResolvedValue({ logs: "some log content" });
    mockSaveFile.mockResolvedValue("saved");

    render(<DiagnosticsSection />, { wrapper: createWrapper() });

    await waitFor(() => {
      expect(screen.getByText("0.4.0")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText(/Export Logs|匯出日誌/));

    await waitFor(() => {
      expect(screen.getByText(/Export successful|匯出成功/)).toBeInTheDocument();
    });
    // 勾號是裝飾，報讀只念「匯出成功」
    expect(screen.getByText("✓")).toHaveAttribute("aria-hidden", "true");
  });

  it("marks Export Logs unavailable while exporting, and a press does not export again", async () => {
    mockGetRecentLogs.mockReturnValue(new Promise(() => {}));
    render(<DiagnosticsSection />, { wrapper: createWrapper() });
    await waitFor(() => expect(screen.getByText("0.4.0")).toBeInTheDocument());
    const button = screen.getByRole("button", { name: /Export Logs|匯出日誌/ });
    expect(button).toHaveAttribute("aria-disabled", "false");

    fireEvent.click(button);
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).not.toBeDisabled();
    fireEvent.click(button);

    expect(mockGetRecentLogs).toHaveBeenCalledTimes(1);
  });

  it("hands the logs to saveFile instead of a web download", async () => {
    // wry 在 macOS 上沒有 download handler 時會直接取消 <a download>，按了沒反應
    mockGetRecentLogs.mockResolvedValue({ logs: "some log content" });
    mockSaveFile.mockResolvedValue("saved");

    render(<DiagnosticsSection />, { wrapper: createWrapper() });
    await waitFor(() => expect(screen.getByText("0.4.0")).toBeInTheDocument());
    fireEvent.click(screen.getByText(/Export Logs|匯出日誌/));

    await waitFor(() => expect(mockSaveFile).toHaveBeenCalled());
    const [name, contents] = mockSaveFile.mock.calls[0];
    expect(name).toMatch(/^starscope-logs-\d{4}-\d{2}-\d{2}\.txt$/);
    expect(contents).toBe("some log content");
  });

  it("shows no feedback when the user cancels the save dialog", async () => {
    mockGetRecentLogs.mockResolvedValue({ logs: "some log content" });
    mockSaveFile.mockResolvedValue("cancelled");

    render(<DiagnosticsSection />, { wrapper: createWrapper() });
    await waitFor(() => expect(screen.getByText("0.4.0")).toBeInTheDocument());
    fireEvent.click(screen.getByText(/Export Logs|匯出日誌/));

    await waitFor(() => expect(mockSaveFile).toHaveBeenCalled());
    expect(screen.queryByText(/Export successful|匯出成功/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Export failed|匯出失敗/)).not.toBeInTheDocument();
  });

  it("shows error feedback when saving the file fails", async () => {
    mockGetRecentLogs.mockResolvedValue({ logs: "some log content" });
    mockSaveFile.mockRejectedValue("Permission denied");

    render(<DiagnosticsSection />, { wrapper: createWrapper() });
    await waitFor(() => expect(screen.getByText("0.4.0")).toBeInTheDocument());
    fireEvent.click(screen.getByText(/Export Logs|匯出日誌/));

    await waitFor(() => expect(screen.getByText(/Export failed|匯出失敗/)).toBeInTheDocument());
  });

  it("shows empty feedback when no logs available", async () => {
    mockGetRecentLogs.mockResolvedValue({ logs: "" });

    render(<DiagnosticsSection />, { wrapper: createWrapper() });

    await waitFor(() => {
      expect(screen.getByText("0.4.0")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText(/Export Logs|匯出日誌/));

    await waitFor(() => {
      expect(screen.getByText(/No logs available|無日誌可匯出/)).toBeInTheDocument();
    });
  });

  it("shows error feedback when export fails", async () => {
    mockGetRecentLogs.mockRejectedValue(new Error("Server error"));

    render(<DiagnosticsSection />, { wrapper: createWrapper() });

    await waitFor(() => {
      expect(screen.getByText("0.4.0")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText(/Export Logs|匯出日誌/));

    await waitFor(() => {
      expect(screen.getByText(/Export failed|匯出失敗/)).toBeInTheDocument();
    });
  });

  it("shares the connection status query with the rest of the app", async () => {
    // 兩個消費端各用一把 key 時，同一支端點會被抓兩次——而它每次都實際打一趟
    // GitHub 驗證 token（實測 414ms 與 766ms），且 Diagnostics 還每分鐘輪詢一次。
    mockGetDiagnostics.mockResolvedValue({ sidecar: { status: "ok" } });
    mockGetGitHubConnectionStatus.mockResolvedValue({ connected: true });

    const qc = createTestQueryClient();
    function Probe() {
      useQuery({
        queryKey: queryKeys.connection.status(),
        queryFn: () => mockGetGitHubConnectionStatus(),
      });
      return null;
    }
    render(
      createElement(QueryClientProvider, { client: qc }, [
        createElement(DiagnosticsSection, { key: "d" }),
        createElement(Probe, { key: "p" }),
      ])
    );

    await waitFor(() => expect(mockGetGitHubConnectionStatus).toHaveBeenCalled());
    expect(mockGetGitHubConnectionStatus).toHaveBeenCalledTimes(1);
  });
});
