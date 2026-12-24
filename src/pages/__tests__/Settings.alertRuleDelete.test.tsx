/**
 * 設定頁刪掉一條警報規則、重讀回來那一列消失之後，鍵盤焦點移到哪裡：下一條（沒有就上一條）規則的刪除鈕，
 * 沒有可以聚焦的鄰列就移到警報區塊的標題。警報相關的 useAlertRules、AlertRuleList 與確認框用真的，
 * API、toast、系統通知與其他設定區塊換成假的（同 Settings.alertRuleEdit.test.tsx）。
 */

import { createElement } from "react";
import type { ReactNode } from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import { createTestQueryClient } from "../../lib/react-query";
import type { AlertRule, RepoWithSignals } from "../../api/client";

vi.mock("../../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api/client")>();
  return {
    ...actual,
    listAlertRules: vi.fn(),
    listSignalTypes: vi.fn(),
    getRepos: vi.fn(),
    deleteAlertRule: vi.fn(),
  };
});

const { mockToast, mockOSNotification } = vi.hoisted(() => ({
  mockToast: {
    addToast: vi.fn(),
    dismissToast: vi.fn(),
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
  },
  mockOSNotification: {
    isGranted: false,
    isLoading: false,
    requestNotificationPermission: vi.fn(),
    sendOSNotification: vi.fn(),
  },
}));

vi.mock("../../components/Toast", () => ({ useToast: () => mockToast }));

vi.mock("../../hooks/useOSNotification", () => ({ useOSNotification: () => mockOSNotification }));

vi.mock("../../components/motion", () => ({
  AnimatedPage: ({ children, className }: { children: ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
}));

vi.mock("../../components/GitHubConnection", () => ({ GitHubConnection: () => null }));
vi.mock("../../components/settings/ImportSection", () => ({ ImportSection: () => null }));
vi.mock("../../components/settings/StarSyncSection", () => ({ StarSyncSection: () => null }));
vi.mock("../../components/settings/ArchivedRepos", () => ({ ArchivedRepos: () => null }));
vi.mock("../../components/settings/DataManagementSection", () => ({
  DataManagementSection: () => null,
}));
vi.mock("../../components/settings/AboutSection", () => ({ AboutSection: () => null }));
vi.mock("../../components/settings/ScheduledRefreshSection", () => ({
  ScheduledRefreshSection: () => null,
}));
vi.mock("../../components/settings/SnapshotRetentionSection", () => ({
  SnapshotRetentionSection: () => null,
}));
vi.mock("../../components/settings/SignalThresholdsSection", () => ({
  SignalThresholdsSection: () => null,
}));
vi.mock("../../components/settings/InterestsSection", () => ({ InterestsSection: () => null }));
vi.mock("../../components/settings/DiagnosticsSection", () => ({
  DiagnosticsSection: () => null,
}));

import { listAlertRules, listSignalTypes, getRepos, deleteAlertRule } from "../../api/client";
import { Settings } from "../Settings";

function makeRule(id: number, name: string): AlertRule {
  return {
    id,
    name,
    description: null,
    repo_id: null,
    repo_name: null,
    signal_type: "velocity",
    operator: ">",
    threshold: 10,
    enabled: true,
    created_at: "2026-11-01T00:00:00Z",
    updated_at: "2026-11-01T00:00:00Z",
  };
}

let serverRules: AlertRule[] = [];

function renderSettings() {
  const client = createTestQueryClient();
  return render(createElement(QueryClientProvider, { client }, <Settings />));
}

/** 用鍵盤刪除：在刪除鈕上按 Enter 打開確認框（焦點在取消），Tab 到確認再按 Enter */
async function deleteWithKeyboard(user: ReturnType<typeof userEvent.setup>, ruleName: string) {
  (await screen.findByRole("button", { name: `Delete ${ruleName}` })).focus();
  await user.keyboard("{Enter}");
  const dialog = await screen.findByRole("alertdialog");
  expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();
  await user.keyboard("{Tab}{Enter}");
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: `Delete ${ruleName}` })).not.toBeInTheDocument()
  );
}

describe("Settings focus after an alert rule is deleted", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    serverRules = [makeRule(1, "Rule A"), makeRule(2, "Rule B"), makeRule(3, "Rule C")];
    vi.mocked(listAlertRules).mockImplementation(async () => serverRules);
    vi.mocked(deleteAlertRule).mockImplementation(async (id: number) => {
      serverRules = serverRules.filter((r) => r.id !== id);
      return { status: "deleted", id };
    });
    vi.mocked(listSignalTypes).mockResolvedValue([
      { type: "velocity", name: "Velocity", description: "Star velocity" },
    ]);
    vi.mocked(getRepos).mockResolvedValue({
      repos: [{ id: 3, full_name: "facebook/react" } as RepoWithSignals],
      total: 1,
    } as Awaited<ReturnType<typeof getRepos>>);
  });

  it("moves to the next rule's delete button", async () => {
    const user = userEvent.setup();
    renderSettings();

    await deleteWithKeyboard(user, "Rule A");

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Delete Rule B" })).toHaveFocus()
    );
  });

  it("moves to the previous rule's delete button after the last rule in the list is deleted", async () => {
    const user = userEvent.setup();
    renderSettings();

    await deleteWithKeyboard(user, "Rule C");

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Delete Rule B" })).toHaveFocus()
    );
  });

  it("moves to the section heading after the only rule is deleted", async () => {
    serverRules = [makeRule(1, "Rule A")];
    const user = userEvent.setup();
    renderSettings();

    await deleteWithKeyboard(user, "Rule A");

    await waitFor(() =>
      expect(screen.getByRole("heading", { level: 2, name: "Alert Rules" })).toHaveFocus()
    );
  });

  it("moves to the section heading when the neighbouring delete button is locked for editing", async () => {
    // 正在編輯的那一條，刪除鈕停用、拿不到焦點：焦點移到區塊標題，不移到別的地方
    serverRules = [makeRule(1, "Rule A"), makeRule(2, "Rule B")];
    const user = userEvent.setup();
    renderSettings();
    await user.click(await screen.findByRole("button", { name: "Edit Rule B" }));
    expect(screen.getByRole("button", { name: "Delete Rule B" })).toBeDisabled();

    await deleteWithKeyboard(user, "Rule A");

    await waitFor(() =>
      expect(screen.getByRole("heading", { level: 2, name: "Alert Rules" })).toHaveFocus()
    );
  });
});
