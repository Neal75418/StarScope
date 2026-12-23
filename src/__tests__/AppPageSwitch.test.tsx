/**
 * 從導覽列換頁：某一頁出錯換成錯誤畫面之後看得到新頁、焦點照平常換頁的規則；換到不同的頁時回到頂端。
 * 頁面換成可以控制會不會出錯的假頁面：要看的是 App 怎麼接，不是哪一頁會壞。
 * jsdom 沒有版面，這裡只看有沒有叫瀏覽器捲；真的捲到哪由 e2e/page-scroll.spec.ts 量。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { App } from "../App";
import { PageTitle } from "../components/PageTitle";
import { queryClient } from "../lib/react-query";
import { STORAGE_KEYS } from "../constants/storage";
import { logger } from "../utils/logger";

const broken = vi.hoisted(() => new Set<string>());
const renders = vi.hoisted(() => ({ Trends: 0 }));

vi.mock("../i18n", async (importOriginal) => await importOriginal());
vi.mock("../api/sessionSecret", () => ({ getSessionSecret: async () => null }));
vi.mock("../pages/Trends", () => ({
  Trends: () => {
    renders.Trends += 1;
    if (broken.has("Trends")) throw new Error("trends broke");
    return <PageTitle>Trends</PageTitle>;
  },
}));
vi.mock("../pages/Compare", () => ({
  Compare: () => {
    if (broken.has("Compare")) throw new Error("compare broke");
    return <PageTitle>Compare</PageTitle>;
  },
}));
vi.mock("../pages/Watchlist", () => ({ Watchlist: () => <PageTitle>Watchlist</PageTitle> }));

const ERROR_TITLE = "Something went wrong";

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem(STORAGE_KEYS.PAGE, "trends");
  broken.clear();
  // 出錯的紀錄（React 與 ErrorBoundary 都會記）不是這裡要看的
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(logger, "error").mockImplementation(() => {});
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const data = url.endsWith("/health")
        ? { status: "ok", service: "starscope-engine", timestamp: "2026-09-26T00:00:00+00:00" }
        : url.includes("/repos")
          ? { repos: [], total: 0 }
          : url.endsWith("/digest")
            ? {
                items: [],
                other_total: 0,
                cursor: { context_signal_id: 0, early_signal_id: 0, triggered_alert_id: 0 },
                last_seen_at: null,
              }
            : [];
      return {
        ok: true,
        status: 200,
        json: async () => ({ success: true, data, message: "" }),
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

/** 打開 app 停在趨勢頁，而它一掛上就出錯 */
async function openBrokenTrends() {
  broken.add("Trends");
  render(<App />);
  await screen.findByRole("heading", { name: ERROR_TITLE }, { timeout: 10_000 });
}

/** 錯誤畫面的錯誤詳情（開發模式才有）：看得出是哪一頁的錯誤 */
const errorDetails = () => document.querySelector(".error-details pre")?.textContent;

describe("App after a page crashes", () => {
  it("shows the page picked from the navigation and leaves focus on its button", async () => {
    await openBrokenTrends();
    const button = screen.getByTestId("nav-watchlist");
    button.focus();

    fireEvent.click(button);

    expect(await screen.findByTestId("page-title")).toHaveTextContent("Watchlist");
    expect(screen.queryByRole("heading", { name: ERROR_TITLE })).toBeNull();
    await act(async () => {});
    expect(button).toHaveFocus();
  }, 20_000);

  it("moves focus from the error screen to the title of the page picked from the navigation", async () => {
    // fireEvent.click 不移動焦點：焦點還在錯誤畫面的按鈕上，跟著錯誤畫面一起不在了
    const warn = vi.spyOn(logger, "warn");
    await openBrokenTrends();
    screen.getByRole("button", { name: "Try Again" }).focus();

    fireEvent.click(screen.getByTestId("nav-watchlist"));

    const title = await screen.findByTestId("page-title");
    expect(title).toHaveTextContent("Watchlist");
    await act(async () => {});
    expect(title).toHaveFocus();
    expect(
      warn.mock.calls.filter(([message]) => String(message).includes("[focusRescue]"))
    ).toEqual([]);
  }, 20_000);

  it("shows the next page's own error when it crashes too, and a healthy page after that", async () => {
    broken.add("Compare");
    await openBrokenTrends();
    expect(errorDetails()).toContain("trends broke");

    fireEvent.click(screen.getByTestId("nav-compare"));

    await vi.waitFor(() => expect(errorDetails()).toContain("compare broke"));
    expect(screen.getByRole("heading", { name: ERROR_TITLE })).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("nav-watchlist"));

    expect(await screen.findByTestId("page-title")).toHaveTextContent("Watchlist");
  }, 20_000);

  it("leaves the error screen alone when the page it is on is picked again", async () => {
    // 平常按目前這一頁的導覽鈕什麼都不做；要再試一次，錯誤畫面自己有按鈕
    await openBrokenTrends();
    const heading = screen.getByRole("heading", { name: ERROR_TITLE });
    const before = renders.Trends;
    broken.clear();

    fireEvent.click(screen.getByTestId("nav-trends"));
    await act(async () => {});

    expect(screen.getByRole("heading", { name: ERROR_TITLE })).toBe(heading);
    expect(renders.Trends).toBe(before);
  }, 20_000);
});

const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

describe("App scroll position when switching pages", () => {
  it("goes to the top in one step when the page changes, and stays put otherwise", async () => {
    render(<App />);
    await screen.findByText("Trends", { selector: "h1" }, { timeout: 10_000 });
    const scrollTo = vi.spyOn(window, "scrollTo");

    fireEvent.click(screen.getByTestId("nav-watchlist"));

    // 新頁還在載入時就已經捲了，不等它掛上；下一格再捲一次：換頁時平滑捲動還沒停的話，Chromium 會在第一次之後才補上最後一格的位移
    const toTop = [{ top: 0, behavior: "instant" }];
    expect(scrollTo.mock.calls).toEqual([toTop]);
    await screen.findByText("Watchlist", { selector: "h1" });
    await act(nextFrame);
    expect(scrollTo.mock.calls).toEqual([toTop, toTop]);

    // 按目前這一頁的導覽鈕；切主題會讓整個 App 重新 render
    fireEvent.click(screen.getByTestId("nav-watchlist"));
    fireEvent.click(screen.getByTestId("theme-toggle"));
    await act(nextFrame);

    expect(scrollTo).toHaveBeenCalledTimes(2);
  }, 20_000);
});
