/**
 * 帶人去別頁的控制項（頁面裡的按鈕、通知中心裡的；不含頂部的導覽鈕），用鍵盤按下去之後焦點移到新頁的標題：
 * 控制項自己已經不在了，跟著舊頁換掉，或跟著通知中心的下拉收起來（第一次造訪的頁面還要載入，舊頁先被 Suspense 藏起來）。
 * 各頁的 lazy 在這個檔裡只有第一次 render 會先 suspend：測試的順序有意義，換到別頁的每條都斷言自己走的是哪一條路。
 * 通知中心帶人去的就是目前這一頁時頁面沒有換：焦點回到鈴鐺。
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
import { act, render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { App } from "../App";
import { queryClient } from "../lib/react-query";
import type { CategoryTreeNode, TriggeredAlert } from "../api/client";
import { STORAGE_KEYS } from "../constants/storage";
import { logger } from "../utils/logger";

vi.mock("../i18n", async (importOriginal) => await importOriginal());
vi.mock("../api/sessionSecret", () => ({ getSessionSecret: async () => null }));

const CATEGORY: CategoryTreeNode = {
  id: 1,
  name: "Frontend",
  description: null,
  icon: null,
  color: null,
  sort_order: 1,
  repo_count: 0,
  children: [],
};

const TRENDING = [1, 2].map((id) => ({
  id,
  owner: "octo",
  name: `trending-${id}`,
  full_name: `octo/trending-${id}`,
  url: `https://github.com/octo/trending-${id}`,
  description: null,
  language: "TypeScript",
  stars: 1000 + id,
  stars_delta_7d: 5,
  stars_delta_30d: 20,
  velocity: 1.5,
  acceleration: 0.1,
  trend: 1,
  forks_delta_7d: 1,
  forks_delta_30d: 2,
  issues_delta_7d: 0,
  issues_delta_30d: 1,
  rank: id,
}));

const ALERT: TriggeredAlert = {
  id: 7,
  rule_id: 1,
  rule_name: "Stars jump",
  repo_id: 1,
  repo_name: "octo/trending-1",
  signal_type: "velocity",
  signal_value: 12,
  threshold: 10,
  operator: ">",
  triggered_at: "2026-12-01T00:00:00Z",
  acknowledged: false,
  acknowledged_at: null,
};

let alerts: TriggeredAlert[] = [];

function dataFor(url: string): unknown {
  if (url.endsWith("/health")) {
    return { status: "ok", service: "starscope-engine", timestamp: "2026-09-26T00:00:00+00:00" };
  }
  if (url.includes("/categories/tree")) return { tree: [CATEGORY], total: 1 };
  if (url.includes("/alerts/triggered?")) return alerts;
  if (url.includes("/trends/")) {
    return { repos: TRENDING, total: TRENDING.length, sort_by: "velocity", empty_sorts: [] };
  }
  if (url.includes("/repos")) return { repos: [], total: 0 };
  if (url.includes("/early-signals/?")) return { signals: [], total: 0 };
  if (url.includes("/recommendations/personalized")) {
    return { recommendations: [], total: 0, based_on_repos: 0 };
  }
  if (url.endsWith("/digest")) {
    return {
      items: [],
      other_total: 0,
      cursor: { context_signal_id: 0, early_signal_id: 0, triggered_alert_id: 0 },
      last_seen_at: null,
    };
  }
  return [];
}

beforeAll(async () => {
  // 模組先抓進來，lazy 的頁面在時限內載得完；這個檔裡各頁第一次 render 照樣會先 suspend
  await Promise.all([
    import("../pages/Dashboard"),
    import("../pages/Discovery"),
    import("../pages/Watchlist"),
    import("../pages/Trends"),
    import("../pages/Compare"),
  ]);
}, 60_000);

beforeEach(() => {
  localStorage.clear();
  alerts = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      return {
        ok: true,
        status: 200,
        json: async () => ({ success: true, data: dataFor(String(input)), message: "" }),
      } as Response;
    })
  );
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function startOn(page: string) {
  localStorage.setItem(STORAGE_KEYS.PAGE, page);
  render(<App />);
}

/** Suspense 等新頁載入時把舊頁藏起來（display:none），之後才真正移除：移除後祖先的行內樣式還在 */
function wasHidden(el: HTMLElement) {
  for (let n: HTMLElement | null = el; n; n = n.parentElement) {
    if (n.style.display === "none") return true;
  }
  return false;
}

async function pressEnter(control: HTMLElement) {
  const user = userEvent.setup();
  control.focus();
  expect(control).toHaveFocus();
  await user.keyboard("{Enter}");
}

async function expectTitleFocused(text: string) {
  await waitFor(
    () => {
      const title = screen.getByTestId("page-title");
      expect(title).toHaveTextContent(text);
      expect(title).toHaveFocus();
    },
    { timeout: 10_000 }
  );
}

const rescueWarnings = (warn: ReturnType<typeof vi.spyOn>) =>
  warn.mock.calls.filter(([message]: unknown[]) => String(message).includes("[focusRescue]"));

describe("App focus after a control on the page goes to another page", () => {
  it("lands on the Discover title after the dashboard's first-use button, on the first visit", async () => {
    const warn = vi.spyOn(logger, "warn");
    startOn("dashboard");
    const cta = await screen.findByTestId("dashboard-onboard-cta", {}, { timeout: 10_000 });

    await pressEnter(cta);

    await expectTitleFocused("Discover");
    expect(cta).not.toBeInTheDocument();
    expect(wasHidden(cta)).toBe(true);
    expect(rescueWarnings(warn)).toEqual([]);
  }, 30_000);

  it("lands on the Compare title after a trend card's compare button, on the first visit", async () => {
    const warn = vi.spyOn(logger, "warn");
    localStorage.setItem(STORAGE_KEYS.TRENDS_VIEW_MODE, "grid");
    startOn("trends");
    const compare = await screen.findByTestId("trend-compare-btn-1", {}, { timeout: 10_000 });

    await pressEnter(compare);

    await expectTitleFocused("Compare");
    expect(compare).not.toBeInTheDocument();
    expect(wasHidden(compare)).toBe(true);
    expect(rescueWarnings(warn)).toEqual([]);
  }, 30_000);

  it("lands on the Watchlist title after Enter on a notification, on the first visit", async () => {
    const warn = vi.spyOn(logger, "warn");
    alerts = [ALERT];
    startOn("dashboard");
    const oldPage = await screen.findByTestId("dashboard-onboard", {}, { timeout: 10_000 });
    fireEvent.click(screen.getByRole("button", { name: /Notifications \(1 unread\)/ }));
    const notification = await screen.findByRole("button", { name: "Stars jump" });

    await pressEnter(notification);

    await expectTitleFocused("Watchlist");
    expect(notification).not.toBeInTheDocument();
    // 通知在頂部的下拉裡、不會被 Suspense 藏起來：走的是哪條路看舊頁的內容
    expect(oldPage).not.toBeInTheDocument();
    expect(wasHidden(oldPage)).toBe(true);
    expect(rescueWarnings(warn)).toEqual([]);
  }, 30_000);

  it("lands on the Dashboard title after the notifications' view all, on a page visited before", async () => {
    alerts = [ALERT];
    startOn("watchlist");
    const oldPage = await screen.findByTestId("category-delete-btn", {}, { timeout: 10_000 });
    fireEvent.click(screen.getByRole("button", { name: /Notifications \(1 unread\)/ }));
    const viewAll = await screen.findByRole("button", { name: "View all notifications" });

    await pressEnter(viewAll);

    await expectTitleFocused("Dashboard");
    expect(viewAll).not.toBeInTheDocument();
    expect(oldPage).not.toBeInTheDocument();
    expect(wasHidden(oldPage)).toBe(false);
  }, 30_000);
});

describe("App focus after the notifications lead to the page already shown", () => {
  async function openNotificationsOn(page: string, content: string) {
    alerts = [ALERT];
    startOn(page);
    await screen.findByTestId(content, {}, { timeout: 10_000 });
    const bell = screen.getByRole("button", { name: /Notifications \(1 unread\)/ });
    fireEvent.click(bell);
    return bell;
  }

  it.each([
    ["Enter on a notification", "watchlist", "category-delete-btn", "Stars jump"],
    ["the view all button", "dashboard", "dashboard-onboard", "View all notifications"],
  ])(
    "goes back to the bell after %s",
    async (_name, page, content, label) => {
      const bell = await openNotificationsOn(page, content);
      const control = await screen.findByRole("button", { name: label });

      await pressEnter(control);

      await waitFor(() => expect(control).not.toBeInTheDocument());
      expect(bell).toHaveFocus();
    },
    30_000
  );

  it("stays off the bell when the click did not give the button focus", async () => {
    // macOS 的 WebKit 滑鼠點按鈕不給焦點
    await openNotificationsOn("dashboard", "dashboard-onboard");
    const viewAll = await screen.findByRole("button", { name: "View all notifications" });
    expect(document.body).toHaveFocus();

    fireEvent.click(viewAll);
    await act(async () => {});

    expect(viewAll).not.toBeInTheDocument();
    expect(document.body).toHaveFocus();
  }, 30_000);
});
