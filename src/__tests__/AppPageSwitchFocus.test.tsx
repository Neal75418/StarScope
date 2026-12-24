/**
 * 換頁之後焦點在哪。焦點在舊頁的控制項上時，舊頁連同它一起不在了：焦點移到新頁的標題。第一次造訪的頁面還要載入，
 * 舊頁先被 Suspense 藏起來，標題晚一點才掛上。焦點在頂部導覽鈕上時留在導覽鈕；在 body 時不搶。
 * fireEvent.click 不移動焦點：先把焦點放好再點，就是點擊時焦點沒有移動的換頁（鍵盤按 Enter 也是）。
 * 真的滑鼠點導覽時，焦點會先移到導覽鈕（Chromium）或留在 body（macOS 的 WebKit）。
 * 各頁的 lazy 在這個檔裡只有第一次 render 會先 suspend：測試的順序有意義，成對的情境（第一次造訪、造訪過）各自斷言走的是哪一條路。
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor, act } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { App } from "../App";
import { queryClient } from "../lib/react-query";
import type { CategoryTreeNode, RepoWithSignals } from "../api/client";
import { STORAGE_KEYS } from "../constants/storage";
import { saveWidgetVisibility } from "../components/dashboard/WidgetCustomizer";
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

function makeRepo(id: number, name: string): RepoWithSignals {
  return {
    id,
    owner: "octo",
    name,
    full_name: `octo/${name}`,
    url: `https://github.com/octo/${name}`,
    description: null,
    github_id: null,
    language: null,
    added_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    stars: 1,
    forks: 0,
    stars_delta_1d: null,
    stars_delta_7d: null,
    stars_delta_30d: null,
    velocity: null,
    acceleration: null,
    trend: null,
    forks_delta_7d: null,
    forks_delta_30d: null,
    issues_delta_7d: null,
    issues_delta_30d: null,
    last_fetched: null,
    category_ids: [],
  };
}

let repos: RepoWithSignals[] = [];
let categoriesFail = false;

function dataFor(url: string): unknown {
  if (url.endsWith("/health")) {
    return { status: "ok", service: "starscope-engine", timestamp: "2026-09-26T00:00:00+00:00" };
  }
  if (url.includes("/categories/tree")) return { tree: [CATEGORY], total: 1 };
  if (url.includes("/repos")) return { repos, total: repos.length };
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
  // 載入整頁可能超過 vitest 預設 10 秒的 hook 時限
  await Promise.all([
    import("../pages/Dashboard"),
    import("../pages/Watchlist"),
    import("../pages/Settings"),
    import("../pages/Discovery"),
    import("../pages/Trends"),
    import("../pages/Compare"),
  ]);
}, 60_000);

beforeEach(() => {
  localStorage.clear(); // 預設落在 Dashboard
  repos = [];
  categoriesFail = false;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (categoriesFail && url.includes("/categories/tree")) {
        return {
          ok: false,
          status: 400,
          json: async () => ({ detail: "Bad request" }),
        } as Response;
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ success: true, data: dataFor(url), message: "" }),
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

async function expectTitle(text: string) {
  // 第一次造訪時，新頁掛上之前找得到的是被藏起來的舊頁標題：每次重找
  const title = await waitFor(
    () => {
      const found = screen.getByTestId("page-title");
      expect(found).toHaveTextContent(text);
      return found;
    },
    { timeout: 10_000 }
  );
  // 標題掛上之後才跑的救援也跑完
  await act(async () => {});
  return title;
}

const rescueWarnings = (warn: ReturnType<typeof vi.spyOn>) =>
  warn.mock.calls.filter(([message]: unknown[]) => String(message).includes("[focusRescue]"));

describe("App focus when switching to another page", () => {
  it("moves focus from a row on the old page to the new page's title", async () => {
    render(<App />);
    await screen.findByText("Overview of your tracked repositories", {}, { timeout: 5_000 });
    // 兩頁都先掛過一次：第一次造訪時 lazy 的頁面還要等，那是另一條路
    fireEvent.click(screen.getByTestId("nav-watchlist"));
    await screen.findByTestId("category-delete-btn", {}, { timeout: 5_000 });
    fireEvent.click(screen.getByTestId("nav-dashboard"));
    await screen.findByText("Overview of your tracked repositories", {}, { timeout: 5_000 });
    fireEvent.click(screen.getByTestId("nav-watchlist"));
    const deleteButton = await screen.findByTestId("category-delete-btn", {}, { timeout: 5_000 });
    deleteButton.focus();
    expect(deleteButton).toHaveFocus();

    fireEvent.click(screen.getByTestId("nav-dashboard"));

    await waitFor(() => {
      const title = screen.getByTestId("page-title");
      expect(title).toHaveTextContent("Dashboard");
      expect(title).toHaveFocus();
    });
  }, 20_000);

  it.each([
    ["on the first visit", true],
    ["on a page visited before", false],
  ])(
    "moves focus to the Settings title after Enter on the alerts card %s",
    async (_name, firstVisit) => {
      // 沒有警報規則時這張卡可以按，帶人去設定頁
      const warn = vi.spyOn(logger, "warn");
      repos = [makeRepo(1, "alpha")];
      saveWidgetVisibility({
        statsGrid: true,
        signalSpotlight: false,
        weeklySummary: false,
        portfolioHistory: false,
        velocityChart: false,
        languageDistribution: false,
        categorySummary: false,
        recentActivity: false,
      });
      startOn("dashboard");
      const card = await screen.findByRole("button", { name: /No rules set/ }, { timeout: 10_000 });
      card.focus();

      await userEvent.setup().keyboard("{Enter}");

      expect(await expectTitle("Settings")).toHaveFocus();
      expect(card).not.toBeInTheDocument();
      expect(wasHidden(card)).toBe(firstVisit);
      expect(rescueWarnings(warn)).toEqual([]);
    },
    30_000
  );

  it.each([
    ["on the first visit", "nav-discovery", "Discover", true],
    ["on a page visited before", "nav-watchlist", "Watchlist", false],
  ])(
    "leaves focus on the top navigation button pressed with the keyboard %s",
    async (_name, nav, title, firstVisit) => {
      startOn("dashboard");
      const subtitle = await screen.findByText(
        "Overview of your tracked repositories",
        {},
        { timeout: 10_000 }
      );
      const button = screen.getByTestId(nav);
      button.focus();

      await userEvent.setup().keyboard("{Enter}");

      await expectTitle(title);
      expect(button).toHaveFocus();
      expect(wasHidden(subtitle)).toBe(firstVisit);
    },
    30_000
  );

  it("does not move focus to the new page's title when focus was on nothing", async () => {
    // macOS 的 WebKit 用滑鼠點按鈕不給焦點：這時還把焦點移到新頁標題的話，標題可能冒出焦點外框
    startOn("dashboard");
    await screen.findByText("Overview of your tracked repositories", {}, { timeout: 10_000 });
    expect(document.body).toHaveFocus();

    fireEvent.click(screen.getByTestId("nav-watchlist"));

    await expectTitle("Watchlist");
    expect(document.body).toHaveFocus();
  }, 30_000);

  it.each([
    ["on the first visit", "nav-trends", "Trends", true],
    ["on a page visited before", "nav-dashboard", "Dashboard", false],
  ])(
    "moves focus from Retry on a load error to the new page's title %s",
    async (_name, nav, title, firstVisit) => {
      // 舊頁裡的「重試」：救援先試舊頁裡的落點（第一次造訪時都被藏起來了），焦點不能移到舊頁上
      const warn = vi.spyOn(logger, "warn");
      categoriesFail = true;
      startOn("watchlist");
      const retry = await waitFor(
        () => {
          const button = document.querySelector<HTMLElement>(".load-error-retry");
          if (!button) throw new Error("no Retry yet");
          return button;
        },
        { timeout: 10_000 }
      );
      retry.focus();

      fireEvent.click(screen.getByTestId(nav));

      expect(await expectTitle(title)).toHaveFocus();
      expect(retry).not.toBeInTheDocument();
      expect(wasHidden(retry)).toBe(firstVisit);
      expect(rescueWarnings(warn)).toEqual([]);
    },
    30_000
  );

  it.each([
    ["on the first visit", "nav-compare", "Compare", true],
    ["on a page visited before", "nav-settings", "Settings", false],
  ])(
    "moves focus from the batch action bar to the new page's title %s",
    async (_name, nav, title, firstVisit) => {
      const warn = vi.spyOn(logger, "warn");
      repos = [makeRepo(1, "alpha"), makeRepo(2, "beta")];
      startOn("watchlist");
      fireEvent.click(await screen.findByTestId("enter-selection-btn", {}, { timeout: 10_000 }));
      fireEvent.click(screen.getByTestId("select-all-btn"));
      const refresh = await screen.findByTestId("batch-refresh");
      refresh.focus();

      fireEvent.click(screen.getByTestId(nav));

      expect(await expectTitle(title)).toHaveFocus();
      expect(refresh).not.toBeInTheDocument();
      expect(wasHidden(refresh)).toBe(firstVisit);
      expect(rescueWarnings(warn)).toEqual([]);
    },
    30_000
  );
});
