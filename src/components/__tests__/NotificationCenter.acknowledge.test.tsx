/**
 * 通知中心標已讀、清除時畫面怎麼顯示、要不要說沒做成：
 * - 警報已經不在（標一則、全部標為已讀、清除）
 * - 按「全部標為已讀」，後端還沒回應或沒做成
 * - 標一則已讀後又按清除，兩個都沒做成，或只有標已讀沒做成
 * - 做成了，但更早送出的讀取這時才套到畫面上，帶的還是舊的狀態
 * 通知中心、useNotifications、輪詢查詢與 toast 用真的，API 與系統通知換成假的。
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { ToastProvider } from "../Toast";
import { NotificationCenter } from "../NotificationCenter";
import { createTestQueryClient, queryKeys } from "../../lib/react-query";
import { ApiError } from "../../api/types";
import type { TriggeredAlert } from "../../api/types";
import { API_ERROR_MESSAGES } from "../../constants/api";

vi.mock("../../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api/client")>();
  return {
    ...actual,
    listTriggeredAlerts: vi.fn(),
    acknowledgeTriggeredAlert: vi.fn(),
    dismissTriggeredAlert: vi.fn(),
  };
});

const { mockOSNotification } = vi.hoisted(() => ({
  mockOSNotification: {
    isGranted: false,
    isLoading: false,
    requestNotificationPermission: vi.fn(),
    sendOSNotification: vi.fn(),
  },
}));

vi.mock("../../hooks/useOSNotification", () => ({ useOSNotification: () => mockOSNotification }));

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
  triggered_at: "2026-11-25T00:00:00Z",
  acknowledged: false,
  acknowledged_at: null,
};

let client: QueryClient;
/** 假的通知清單：規則刪掉之後觸發紀錄跟著不在 */
let ruleDeleted: boolean;

function renderCenter() {
  client = createTestQueryClient();
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <NotificationCenter onNavigate={vi.fn()} />
      </ToastProvider>
    </QueryClientProvider>
  );
}

type User = ReturnType<typeof userEvent.setup>;

async function openWithOneUnread(user: User) {
  await user.click(await screen.findByRole("button", { name: "Notifications (1 unread)" }));
  return screen.getByRole("region", { name: "Notifications" });
}

const markAll = (user: User, dropdown: HTMLElement) =>
  user.click(within(dropdown).getByRole("button", { name: "Mark all as read" }));
/** 按通知本身：標成已讀並導頁，下拉跟著收起來 */
const openNotification = (user: User, dropdown: HTMLElement) =>
  user.click(within(dropdown).getByRole("button", { name: "Star spike" }));
/** 清除排第一的那則 */
const clearFirst = (user: User, dropdown: HTMLElement) =>
  user.click(within(dropdown).getAllByRole("button", { name: "Clear" })[0]);

/** 鈴鐺的名稱，帶著未讀數 */
const bell = () =>
  screen.getByRole("button", { name: /^Notifications/ }).getAttribute("aria-label");
/** 下拉裡的每一則：標題與已讀未讀 */
const rows = () =>
  [...document.querySelectorAll(".notification-item")].map((row) => [
    row.querySelector(".notification-title")?.textContent,
    row.classList.contains("unread") ? "unread" : "read",
  ]);
const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });

describe("NotificationCenter when acknowledging does not go through", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    ruleDeleted = false;
    vi.mocked(listTriggeredAlerts).mockImplementation(() =>
      Promise.resolve(ruleDeleted ? [] : [alert])
    );
  });

  afterEach(() => {
    client.clear();
  });

  it.each([
    ["marking all as read", markAll],
    ["marking it as read", openNotification],
    ["clearing it", clearFirst],
  ])(
    "drops a notification whose alert turns out to be gone when %s, without saying it failed",
    async (_what, press) => {
      const gone = () =>
        Promise.reject(new ApiError(404, "Alert not found", "TRIGGERED_ALERT_NOT_FOUND"));
      vi.mocked(acknowledgeTriggeredAlert).mockImplementation(gone);
      vi.mocked(dismissTriggeredAlert).mockImplementation(gone);
      const user = userEvent.setup();
      renderCenter();
      const dropdown = await openWithOneUnread(user);
      ruleDeleted = true;

      await press(user, dropdown);

      // 清除的那則一按就不見了：另外看有沒有重讀
      await waitFor(() => expect(listTriggeredAlerts).toHaveBeenCalledTimes(2));
      await settle();
      expect(bell()).toBe("Notifications");
      if (press === openNotification) {
        await user.click(screen.getByRole("button", { name: "Notifications" }));
      }
      expect(screen.getByText("No notifications")).toBeInTheDocument();
      // 一則提示都沒有（toast 容器在畫面上，裡面是空的）
      expect(document.querySelector(".toast-container")?.children).toHaveLength(0);
    }
  );

  it("keeps it read when the list is read again before the acknowledgement comes back", async () => {
    let answer: () => void = () => {};
    vi.mocked(acknowledgeTriggeredAlert).mockImplementation(
      (id) =>
        new Promise((resolve) => {
          answer = () => resolve({ status: "acknowledged", id });
        })
    );
    const user = userEvent.setup();
    renderCenter();
    const dropdown = await openWithOneUnread(user);
    await user.click(within(dropdown).getByRole("button", { name: "Mark all as read" }));

    // 後端還沒確認完時讀回的清單仍說它未讀，同時多了一則新警報：只有新的那則算未讀
    vi.mocked(listTriggeredAlerts).mockResolvedValue([
      alert,
      { ...alert, id: 43, rule_name: "Another rule", triggered_at: "2026-11-25T02:00:00Z" },
    ]);
    await act(async () => {
      await client.invalidateQueries();
    });
    expect(
      await screen.findByRole("button", { name: "Notifications (1 unread)" })
    ).toBeInTheDocument();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(screen.getByRole("button", { name: "Notifications (1 unread)" })).toBeInTheDocument();

    await act(async () => {
      answer();
    });
  });

  it("shows it unread again when marking it read and then clearing it both fail", async () => {
    // 標已讀與清除的請求都還在路上、之後都失敗：清除失敗時加回的是按清除當下的樣子（已讀），
    // 最後要回到未讀（標已讀失敗時的還原、失敗後的重讀都會改回）
    const answers: ((reason: Error) => void)[] = [];
    const waitForAnswer = () =>
      new Promise<never>((_resolve, reject) => {
        answers.push(reject);
      });
    vi.mocked(acknowledgeTriggeredAlert).mockImplementation(waitForAnswer);
    vi.mocked(dismissTriggeredAlert).mockImplementation(waitForAnswer);
    const user = userEvent.setup();
    renderCenter();
    const dropdown = await openWithOneUnread(user);
    await user.click(within(dropdown).getByRole("button", { name: /Star spike/ }));
    await user.click(await screen.findByRole("button", { name: "Notifications" }));
    await user.click(
      within(screen.getByRole("region", { name: "Notifications" })).getByRole("button", {
        name: "Clear",
      })
    );
    expect(answers).toHaveLength(2);

    const unreachable = () =>
      new ApiError(0, `${API_ERROR_MESSAGES.NETWORK_ERROR}: connection refused`);
    await act(async () => {
      answers[0](unreachable());
      answers[1](unreachable());
    });

    await waitFor(() => {
      expect(listTriggeredAlerts).toHaveBeenCalledTimes(3);
    });
    expect(
      await screen.findByRole("button", { name: "Notifications (1 unread)" })
    ).toBeInTheDocument();
    // 兩個都沒做成，兩個都說
    expect(
      screen.getByText("The notification was not cleared. The data engine can't be reached.")
    ).toBeInTheDocument();
    expect(
      screen.getByText("The notification was not marked as read. The data engine can't be reached.")
    ).toBeInTheDocument();
  });

  it("does not say it was not marked as read when clearing it went through", async () => {
    // 清除會一併確認：標已讀的確認在清除之後才失敗，使用者要的已經達成
    let failAcknowledgement: (reason: Error) => void = () => {};
    vi.mocked(acknowledgeTriggeredAlert).mockImplementation(
      () =>
        new Promise<never>((_resolve, reject) => {
          failAcknowledgement = reject;
        })
    );
    vi.mocked(dismissTriggeredAlert).mockImplementation((id) => {
      ruleDeleted = true;
      return Promise.resolve({ status: "dismissed", id });
    });
    const user = userEvent.setup();
    renderCenter();
    const dropdown = await openWithOneUnread(user);
    await user.click(within(dropdown).getByRole("button", { name: /Star spike/ }));
    await user.click(await screen.findByRole("button", { name: "Notifications" }));
    await user.click(
      within(screen.getByRole("region", { name: "Notifications" })).getByRole("button", {
        name: "Clear",
      })
    );
    expect(await screen.findByText("No notifications")).toBeInTheDocument();

    await act(async () => {
      failAcknowledgement(
        new ApiError(0, `${API_ERROR_MESSAGES.NETWORK_ERROR}: connection refused`)
      );
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(screen.getByText("No notifications")).toBeInTheDocument();
    // 一則提示都沒有（toast 容器在畫面上，裡面是空的）
    expect(document.querySelector(".toast-container")?.children).toHaveLength(0);
  });

  it("says on screen that it was not marked as read and why, and reloads the list", async () => {
    vi.mocked(acknowledgeTriggeredAlert).mockRejectedValue(
      new ApiError(0, `${API_ERROR_MESSAGES.NETWORK_ERROR}: connection refused`)
    );
    const user = userEvent.setup();
    renderCenter();
    const dropdown = await openWithOneUnread(user);

    await user.click(within(dropdown).getByRole("button", { name: "Mark all as read" }));

    expect(
      await screen.findByText(
        "Notifications not marked as read: 1. The data engine can't be reached."
      )
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(listTriggeredAlerts).toHaveBeenCalledTimes(2);
    });
    expect(screen.getByRole("button", { name: "Notifications (1 unread)" })).toBeInTheDocument();
  });
});

describe("NotificationCenter when an earlier read of the list lands late", () => {
  const second: TriggeredAlert = { ...alert, id: 43, rule_name: "Another rule" };
  /** 假後端上的警報 */
  let server: TriggeredAlert[];
  /** 開著之後讀取停在路上，要照順序呼叫這裡的才回來；帶的是送出當下的狀態 */
  let holdReads: boolean;
  let heldReads: (() => void)[];
  /** 依警報 id：讓後端做完那則的確認或清除並回應 */
  let finish: Map<number, () => void>;

  beforeEach(() => {
    vi.clearAllMocks();
    server = [alert, second];
    holdReads = false;
    heldReads = [];
    finish = new Map();
    vi.mocked(listTriggeredAlerts).mockImplementation(() => {
      const snapshot = [...server];
      if (!holdReads) return Promise.resolve(snapshot);
      return new Promise((resolve) => heldReads.push(() => resolve(snapshot)));
    });
    vi.mocked(acknowledgeTriggeredAlert).mockImplementation(
      (id) =>
        new Promise((resolve) => {
          finish.set(id, () => {
            const at = "2026-11-25T01:00:00Z";
            server = server.map((a) =>
              a.id === id ? { ...a, acknowledged: true, acknowledged_at: at } : a
            );
            resolve({ status: "acknowledged", id });
          });
        })
    );
    vi.mocked(dismissTriggeredAlert).mockImplementation(
      (id) =>
        new Promise((resolve) => {
          finish.set(id, () => {
            server = server.filter((a) => a.id !== id);
            resolve({ status: "dismissed", id });
          });
        })
    );
  });

  afterEach(() => {
    client.clear();
  });

  /** 兩則未讀、下拉開著，而且有一次讀取已經送出、還沒回來 */
  async function openWithReadOnItsWay() {
    const user = userEvent.setup();
    renderCenter();
    await user.click(await screen.findByRole("button", { name: "Notifications (2 unread)" }));
    holdReads = true;
    await act(async () => {
      void client.invalidateQueries({ queryKey: queryKeys.notifications.polling() });
    });
    expect(heldReads).toHaveLength(1);
    return { user, dropdown: screen.getByRole("region", { name: "Notifications" }) };
  }

  it("keeps everything read when it comes back while one acknowledgement is still on its way", async () => {
    // 全部標為已讀要等每一則都有結果才重讀：這時回來的還是標之前的狀態，已經確認的那則也要照樣顯示已讀
    const { user, dropdown } = await openWithReadOnItsWay();
    await markAll(user, dropdown);
    await act(async () => finish.get(alert.id)?.());
    await settle();
    expect(heldReads).toHaveLength(1);

    await act(async () => heldReads[0]());
    await settle();

    expect(rows()).toEqual([
      ["Star spike", "read"],
      ["Another rule", "read"],
    ]);
  });

  it.each([
    [
      "marking one as read",
      async (user: User, dropdown: HTMLElement) => {
        await openNotification(user, dropdown);
        // 下拉收起來了，再打開才看得到清單
        await user.click(screen.getByRole("button", { name: /^Notifications/ }));
      },
      [alert.id],
      [
        ["Star spike", "read"],
        ["Another rule", "unread"],
      ],
    ],
    [
      "marking all as read",
      markAll,
      [alert.id, second.id],
      [
        ["Star spike", "read"],
        ["Another rule", "read"],
      ],
    ],
    ["clearing one", clearFirst, [alert.id], [["Another rule", "unread"]]],
  ])(
    "does not go back to the earlier state when it was read just before %s went through",
    async (_what, press, ids, expected) => {
      // 做成之後的重讀會作廢還在路上的讀取，但作廢不了剛讀回、畫面還沒處理到的那次
      const { user, dropdown } = await openWithReadOnItsWay();
      await press(user, dropdown);
      const reads = () =>
        client.getQueryState(queryKeys.notifications.polling())?.dataUpdateCount ?? 0;
      const before = reads();
      await act(async () => {
        heldReads[0]();
        for (let i = 0; i < 50 && reads() === before; i++) await Promise.resolve();
        // 前提：舊的那次已經讀進來了，這時才做成
        expect(reads()).toBe(before + 1);
        for (const id of ids) finish.get(id)?.();
      });
      await settle();
      expect(heldReads).toHaveLength(2);

      // 做成之後的重讀還沒回來：畫面上是舊的那次套上標記
      expect(rows()).toEqual(expected);
      await act(async () => heldReads[1]());
      await settle();
      expect(rows()).toEqual(expected);
    }
  );
});
