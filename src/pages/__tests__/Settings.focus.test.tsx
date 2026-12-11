/**
 * 設定頁警報區塊裡的按鈕按下之後被拿掉（「建立警報」換成表單、表單存好或取消、「啟用系統通知」換成「已啟用」），
 * 鍵盤焦點落到哪裡。警報相關的 useAlertRules、表單、清單與系統通知的 hook 用真的，
 * API、toast、Tauri 通知外掛與其他設定區塊換成假的（同 Settings.alertRuleDelete.test.tsx）。
 */

import { createElement } from "react";
import type { ReactNode } from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import { createTestQueryClient, queryKeys } from "../../lib/react-query";
import type { AlertRule, RepoWithSignals } from "../../api/client";
import { ApiError } from "../../api/types";

vi.mock("../../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api/client")>();
  return {
    ...actual,
    listAlertRules: vi.fn(),
    listSignalTypes: vi.fn(),
    getRepos: vi.fn(),
    createAlertRule: vi.fn(),
    updateAlertRule: vi.fn(),
  };
});

const { mockToast, mockRequestPermission } = vi.hoisted(() => ({
  mockToast: {
    addToast: vi.fn(),
    dismissToast: vi.fn(),
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
  },
  mockRequestPermission: vi.fn(),
}));

vi.mock("../../components/Toast", () => ({ useToast: () => mockToast }));

// jsdom 沒有 Tauri：hook 一掛上就當成沒有權限、顯示「啟用系統通知」，按下去才問外掛
vi.mock("@tauri-apps/plugin-notification", () => ({
  isPermissionGranted: vi.fn(),
  requestPermission: mockRequestPermission,
  sendNotification: vi.fn(),
}));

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

import {
  listAlertRules,
  listSignalTypes,
  getRepos,
  createAlertRule,
  updateAlertRule,
} from "../../api/client";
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
  render(createElement(QueryClientProvider, { client }, <Settings />));
  return client;
}

type User = ReturnType<typeof userEvent.setup>;

/** 用鍵盤按一個按鈕：給它焦點再按 Enter */
async function press(user: User, button: HTMLElement) {
  button.focus();
  await user.keyboard("{Enter}");
}

const alertsHeading = () => screen.getByRole("heading", { level: 2, name: "Alert Rules" });

async function openCreateForm(user: User) {
  await press(user, await screen.findByRole("button", { name: "Create Alert" }));
  await user.type(screen.getByLabelText("Alert Name"), "New rule");
}

async function openEditForm(user: User, ruleName: string) {
  await press(user, await screen.findByRole("button", { name: `Edit ${ruleName}` }));
  await screen.findByRole("form", { name: "Edit alert rule" });
}

describe("Settings focus when an alert button goes away", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    serverRules = [makeRule(1, "Rule A"), makeRule(2, "Rule B"), makeRule(3, "Rule C")];
    vi.mocked(listAlertRules).mockImplementation(async () => serverRules);
    vi.mocked(listSignalTypes).mockResolvedValue([
      { type: "velocity", name: "Velocity", description: "Star velocity" },
    ]);
    vi.mocked(getRepos).mockResolvedValue({
      repos: [{ id: 3, full_name: "facebook/react" } as RepoWithSignals],
      total: 1,
    } as Awaited<ReturnType<typeof getRepos>>);
    vi.mocked(createAlertRule).mockImplementation(async (rule) => {
      const created = { ...makeRule(4, rule.name) };
      serverRules = [...serverRules, created];
      return created;
    });
    vi.mocked(updateAlertRule).mockImplementation(
      async (id: number) => serverRules.find((r) => r.id === id) as AlertRule
    );
  });

  it("moves to the new rule form once Create Alert is pressed", async () => {
    const user = userEvent.setup();
    renderSettings();

    await press(user, await screen.findByRole("button", { name: "Create Alert" }));

    await waitFor(() => expect(screen.getByRole("form", { name: "New alert rule" })).toHaveFocus());
  });

  it("moves back to Create Alert once the new rule is saved", async () => {
    const user = userEvent.setup();
    renderSettings();

    await openCreateForm(user);
    // 新增表單的送出鈕也叫「建立警報」；表單開著時標題列那顆不在
    const form = screen.getByRole("form", { name: "New alert rule" });
    await press(user, within(form).getByRole("button", { name: "Create Alert" }));

    await waitFor(() => expect(screen.getByRole("button", { name: "Create Alert" })).toHaveFocus());
    expect(createAlertRule).toHaveBeenCalledTimes(1);
  });

  it("moves back to Create Alert once the new rule is cancelled", async () => {
    const user = userEvent.setup();
    renderSettings();

    await openCreateForm(user);
    await press(user, screen.getByRole("button", { name: "Cancel" }));

    await waitFor(() => expect(screen.getByRole("button", { name: "Create Alert" })).toHaveFocus());
  });

  it("moves back to the rule's Edit button once the edit is saved", async () => {
    const user = userEvent.setup();
    renderSettings();

    await openEditForm(user, "Rule B");
    await press(user, screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(screen.getByRole("button", { name: "Edit Rule B" })).toHaveFocus());
    expect(updateAlertRule).toHaveBeenCalledTimes(1);
  });

  it("moves back to the rule's Edit button once the edit is cancelled", async () => {
    const user = userEvent.setup();
    renderSettings();

    await openEditForm(user, "Rule B");
    await press(user, screen.getByRole("button", { name: "Cancel" }));

    await waitFor(() => expect(screen.getByRole("button", { name: "Edit Rule B" })).toHaveFocus());
  });

  it("moves to the section heading when the rule left the list while its edit was being saved", async () => {
    // 存檔送出去之後、回來之前，清單重讀時那條規則已經不在（別處刪了）：表單關掉時編輯鈕已經沒了
    const user = userEvent.setup();
    let rejectSave: (error: unknown) => void = () => {};
    vi.mocked(updateAlertRule).mockImplementation(
      () =>
        new Promise((_, reject) => {
          rejectSave = reject;
        })
    );
    const client = renderSettings();

    await openEditForm(user, "Rule B");
    await press(user, screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(updateAlertRule).toHaveBeenCalledTimes(1));
    serverRules = serverRules.filter((r) => r.id !== 2);
    await act(() => client.invalidateQueries({ queryKey: queryKeys.alerts.rules() }));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Edit Rule B" })).not.toBeInTheDocument()
    );
    expect(screen.getByRole("form", { name: "Edit alert rule" })).toBeInTheDocument();

    act(() => rejectSave(new ApiError(404, "Rule not found", "ALERT_RULE_NOT_FOUND")));

    await waitFor(() =>
      expect(screen.queryByRole("form", { name: "Edit alert rule" })).not.toBeInTheDocument()
    );
    await waitFor(() => expect(alertsHeading()).toHaveFocus());
  });

  it("moves on to the section heading when the rule leaves the list after its edit form closed", async () => {
    // 存檔時才發現規則不在：表單先關、焦點回到還沒重讀掉的編輯鈕，重讀回來那一列消失時再落到標題
    const user = userEvent.setup();
    const pendingLoads: Array<() => void> = [];
    vi.mocked(updateAlertRule).mockImplementation(async () => {
      serverRules = serverRules.filter((r) => r.id !== 2);
      vi.mocked(listAlertRules).mockImplementation(
        () =>
          new Promise((resolve) => {
            pendingLoads.push(() => resolve(serverRules));
          })
      );
      throw new ApiError(404, "Rule not found", "ALERT_RULE_NOT_FOUND");
    });
    renderSettings();

    await openEditForm(user, "Rule B");
    await press(user, screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(screen.getByRole("button", { name: "Edit Rule B" })).toHaveFocus());
    expect(pendingLoads.length).toBeGreaterThan(0);

    act(() => pendingLoads.forEach((load) => load()));

    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Edit Rule B" })).not.toBeInTheDocument()
    );
    await waitFor(() => expect(alertsHeading()).toHaveFocus());
  });

  it("moves to the Enabled status once notifications are allowed", async () => {
    const user = userEvent.setup();
    mockRequestPermission.mockResolvedValue("granted");
    renderSettings();

    await press(user, await screen.findByRole("button", { name: "Enable Notifications" }));

    await waitFor(() =>
      expect(
        screen.getByText("Enabled", { selector: ".os-notification-status", exact: false })
      ).toHaveFocus()
    );
    expect(screen.queryByRole("button", { name: "Enable Notifications" })).not.toBeInTheDocument();
  });

  it("keeps focus on Enable Notifications when notifications are not allowed", async () => {
    const user = userEvent.setup();
    mockRequestPermission.mockResolvedValue("denied");
    renderSettings();

    const enable = await screen.findByRole("button", { name: "Enable Notifications" });
    await press(user, enable);
    await waitFor(() => expect(mockRequestPermission).toHaveBeenCalledTimes(1));
    await act(async () => {});

    expect(enable).toBeInTheDocument();
    expect(enable).toHaveFocus();
  });
});
