/**
 * 通知中心清除一則通知、或全部標為已讀之後，鍵盤焦點移到哪裡；移到的那一則念出來的名稱分得出兩則一模一樣的警報；
 * 從通知導頁、或在外面按下滑鼠，下拉收起來時，救援不移動焦點（焦點掉到頁面本身），也不記警告。
 * 通知中心、useNotifications 與輪詢查詢用真的，API 與系統通知換成假的；假後端記得哪些清除過。
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { ToastProvider } from "../Toast";
import { NotificationCenter } from "../NotificationCenter";
import { createTestQueryClient } from "../../lib/react-query";
import type { TriggeredAlert } from "../../api/types";
import { logger } from "../../utils/logger";

vi.mock("../../api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../api/client")>()),
  listTriggeredAlerts: vi.fn(),
  acknowledgeTriggeredAlert: vi.fn(),
  dismissTriggeredAlert: vi.fn(),
}));

vi.mock("../../hooks/useOSNotification", () => ({
  useOSNotification: () => ({
    isGranted: true,
    isLoading: false,
    requestNotificationPermission: vi.fn(),
    sendOSNotification: vi.fn(() => Promise.resolve()),
  }),
}));

import {
  listTriggeredAlerts,
  acknowledgeTriggeredAlert,
  dismissTriggeredAlert,
} from "../../api/client";

const alert: TriggeredAlert = {
  id: 42,
  rule_id: 7,
  rule_name: "Star spike",
  repo_id: 3,
  repo_name: "facebook/react",
  signal_type: "velocity",
  signal_value: 31,
  threshold: 30,
  operator: ">",
  triggered_at: "2026-11-25T00:00:00+00:00",
  acknowledged: false,
  acknowledged_at: null,
};
const other: TriggeredAlert = {
  ...alert,
  id: 43,
  rule_name: "Another rule",
  triggered_at: "2026-11-24T00:00:00+00:00",
};

let client: QueryClient;
/** 假後端上的警報（清除的拿掉） */
let alerts: TriggeredAlert[];

function renderCenter(onNavigate = vi.fn()) {
  client = createTestQueryClient();
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <NotificationCenter onNavigate={onNavigate} />
      </ToastProvider>
    </QueryClientProvider>
  );
}

async function openDropdown(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: /^Notifications/ }));
  return screen.getByRole("region", { name: "Notifications" });
}

/** 用鍵盤清除：聚焦那一則的清除鈕、按 Enter，等那一則消失 */
async function clearWithKeyboard(
  user: ReturnType<typeof userEvent.setup>,
  dropdown: HTMLElement,
  title: string
) {
  const item = within(dropdown).getByText(title).closest(".notification-item");
  if (!(item instanceof HTMLElement)) throw new Error(`找不到 ${title} 那一則`);
  within(item).getByRole("button", { name: "Clear" }).focus();
  await user.keyboard("{Enter}");
  await waitFor(() => expect(within(dropdown).queryByText(title)).not.toBeInTheDocument());
}

beforeEach(() => {
  vi.clearAllMocks();
  alerts = [alert, other];
  vi.mocked(listTriggeredAlerts).mockImplementation(() => Promise.resolve([...alerts]));
  vi.mocked(acknowledgeTriggeredAlert).mockImplementation((id) =>
    Promise.resolve({ status: "acknowledged", id })
  );
  vi.mocked(dismissTriggeredAlert).mockImplementation((id) => {
    alerts = alerts.filter((a) => a.id !== id);
    return Promise.resolve({ status: "dismissed", id });
  });
});

afterEach(() => {
  client.clear();
});

describe("NotificationCenter focus after a notification is cleared", () => {
  it("moves to the next notification itself", async () => {
    // 焦點不移到下一則裡可以按的那一塊：按 Enter 會導頁
    const user = userEvent.setup();
    renderCenter();
    const dropdown = await openDropdown(user);

    await clearWithKeyboard(user, dropdown, "Star spike");

    const next = within(dropdown).getByRole("group", { name: /Another rule/ });
    await waitFor(() => expect(next).toHaveFocus());
  });

  it("moves to the dropdown title after the last notification is cleared", async () => {
    // 焦點不移到鈴鐺：鈴鐺上按 Enter 會收起下拉
    alerts = [alert];
    const user = userEvent.setup();
    renderCenter();
    const dropdown = await openDropdown(user);

    await clearWithKeyboard(user, dropdown, "Star spike");

    await waitFor(() =>
      expect(
        within(dropdown).getByText("Notifications", { selector: ".notification-header-title" })
      ).toHaveFocus()
    );
  });

  it("names two otherwise identical notifications differently by when they were triggered", async () => {
    // 同一條規則、同一個 repo、值也一樣：標題與內文一字不差。後端的冷卻期是 55 分鐘（1 小時扣掉 5 分鐘的寬限），這裡取最短的間隔
    alerts = [alert, { ...alert, id: 44, triggered_at: "2026-11-24T23:05:00+00:00" }];
    const user = userEvent.setup();
    renderCenter();
    const dropdown = await openDropdown(user);

    const names: string[] = [];
    within(dropdown).getAllByRole("group", {
      name: (name) => {
        names.push(name);
        return true;
      },
    });

    expect(names).toHaveLength(2);
    for (const name of names) {
      expect(name).toContain("Star spike");
      expect(name).toContain("facebook/react");
    }
    expect(names[0]).not.toBe(names[1]);
  });

  it.each<[string, (user: ReturnType<typeof userEvent.setup>) => unknown, number]>([
    // 這裡的 onNavigate 是假的、沒有新頁：換了頁之後焦點由新頁的標題接手，不在這裡驗
    ["opening a notification", (user) => user.keyboard("{Enter}"), 1],
    // 只送 mousedown：瀏覽器在它的預設動作才移焦點，下拉在那之前就收起來了
    ["pressing outside", () => fireEvent.mouseDown(document.body), 0],
  ])(
    "does not move focus or warn when %s closes the dropdown",
    async (_how, closeDropdown, navigations) => {
      // 整個下拉跟著收起來，沒有地方可落：焦點跟沒有救援時一樣落到頁面本身，不記「找不到落點」
      const warn = vi.spyOn(logger, "warn");
      try {
        const onNavigate = vi.fn();
        const user = userEvent.setup();
        renderCenter(onNavigate);
        const dropdown = await openDropdown(user);
        const notification = within(dropdown).getByRole("button", { name: "Star spike" });
        notification.focus();
        expect(notification).toHaveFocus();

        await closeDropdown(user);
        await waitFor(() =>
          expect(screen.queryByRole("region", { name: "Notifications" })).not.toBeInTheDocument()
        );
        // 救援在收起來那一輪 commit 之後的 microtask 才決定：等它跑完再看
        await act(() => new Promise((resolve) => setTimeout(resolve, 0)));

        expect(onNavigate).toHaveBeenCalledTimes(navigations);
        expect(document.activeElement).toBe(document.body);
        expect(warn).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    }
  );
});

describe("NotificationCenter focus after marking everything as read", () => {
  it("moves to the dropdown title once the button goes away", async () => {
    // 焦點不移到第一則通知：按 Enter 會導頁
    const user = userEvent.setup();
    renderCenter();
    const dropdown = await openDropdown(user);
    const markAll = within(dropdown).getByRole("button", { name: "Mark all as read" });
    markAll.focus();

    await user.keyboard("{Enter}");

    await waitFor(() => expect(markAll).not.toBeInTheDocument());
    await waitFor(() =>
      expect(
        within(dropdown).getByText("Notifications", { selector: ".notification-header-title" })
      ).toHaveFocus()
    );
  });
});
