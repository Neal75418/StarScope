/**
 * 換頁之後頁面的捲動位置：換到別的頁從頂端開始看，留在同一頁時不動。
 * 捲動的是整個文件；追蹤清單的清單檢視另外在自己的框裡捲。jsdom 沒有版面，捲動位置只有真的瀏覽器量得到。
 * 不需要進 DB_MUTATING_SPECS：會寫入的請求都攔下、不送到 sidecar；追蹤清單用 route 回固定資料，斷言也不看別的 spec
 * 會改的資料。
 * 一律用鍵盤操作：螢幕鎖定時 WebKit 收不到滑鼠事件。
 */

import { test, expect, type Page } from "@playwright/test";
import { nextFrame, SIDECAR } from "./helpers";

/** 捲到這裡時標題在畫面外。預設的視窗裡清單檢視的追蹤清單最遠只捲得到 325（量過），不能比它大 */
const SCROLLED = 200;

const repos = Array.from({ length: 40 }, (_, i) => ({
  id: i + 1,
  owner: "octo",
  name: `repo-${i + 1}`,
  full_name: `octo/repo-${i + 1}`,
  url: `https://github.com/octo/repo-${i + 1}`,
  description: "Sample repository",
  language: "TypeScript",
  added_at: "2026-11-01T00:00:00Z",
  updated_at: "2026-11-10T00:00:00Z",
  stars: 1200 + i,
  forks: 30,
  stars_delta_1d: 3,
  stars_delta_7d: 20,
  stars_delta_30d: 80,
  velocity: 2.5,
  acceleration: 0.1,
  trend: 1,
  forks_delta_7d: 1,
  forks_delta_30d: 2,
  issues_delta_7d: 0,
  issues_delta_30d: 1,
  last_fetched: "2026-11-14T00:00:00Z",
  category_ids: [],
}));

/** 停在儀表板，追蹤 40 個 repo：儀表板與格狀的追蹤清單都比視窗長很多 */
async function openDashboard(page: Page, watchlistView: "grid" | "list" = "grid") {
  await page.addInitScript(
    (view) => localStorage.setItem("starscope_watchlist_view_mode", view),
    watchlistView
  );
  await page.goto("/");
  await expect(page.getByTestId("page-title")).toHaveText("Dashboard", { timeout: 15000 });
}

/** 用鍵盤按導覽列的按鈕，等那一頁的標題出現 */
async function goTo(page: Page, navTestId: string, title: string) {
  await page.getByTestId(navTestId).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("page-title").filter({ visible: true })).toHaveText(title, {
    timeout: 15000,
  });
}

const scrollY = (page: Page) => page.evaluate(() => window.scrollY);

/** 往下捲到 y。一定要捲得到：頁面不夠長的話後面的檢查沒有意義 */
async function scrollDownTo(page: Page, y: number) {
  await nextFrame(page);
  await expect
    .poll(() =>
      page.evaluate((top) => {
        window.scrollTo({ top, behavior: "instant" });
        return window.scrollY;
      }, y)
    )
    .toBe(y);
}

/**
 * 從現在起每一格畫面記下「看得到的標題」與在不在頂端，回傳取出紀錄的函式（連續相同的只留一筆）。
 * 不記捲到幾 px：上面的區塊讀到資料後高度會變，瀏覽器會跟著調整幾 px
 */
async function recordFrames(page: Page) {
  await page.evaluate(() => {
    const frames: string[] = [];
    (window as unknown as { pageScrollFrames: string[] }).pageScrollFrames = frames;
    const record = () => {
      const title = Array.from(document.querySelectorAll('[data-testid="page-title"]')).find(
        (el) => el.getClientRects().length > 0
      );
      const frame = `${title?.textContent ?? "loading"}: ${window.scrollY === 0 ? "top" : "scrolled"}`;
      if (frames[frames.length - 1] !== frame) frames.push(frame);
      requestAnimationFrame(record);
    };
    record();
  });
  return () =>
    page.evaluate(() => (window as unknown as { pageScrollFrames: string[] }).pageScrollFrames);
}

test.beforeEach(async ({ page }) => {
  await page.route(`${SIDECAR}/api/**`, (route) =>
    route.request().method() === "GET" ? route.fallback() : route.abort()
  );
  await page.route(
    (url) => url.pathname === "/api/repos",
    (route) =>
      route.request().method() === "GET"
        ? route.fulfill({
            json: { success: true, data: { repos, total: repos.length }, message: null },
          })
        : route.fallback()
  );
});

test.describe("Scroll position after switching pages", () => {
  test("a page opened before starts at its top in the same frame it appears", async ({ page }) => {
    // 兩頁在同一次更新裡對調，新頁夠長的話捲動位置會原封不動留下來
    await openDashboard(page);
    await goTo(page, "nav-watchlist", "Watchlist");
    await expect(page.getByTestId("repo-grid")).toBeVisible({ timeout: 15000 });
    await goTo(page, "nav-dashboard", "Dashboard");
    await scrollDownTo(page, SCROLLED);
    const frames = await recordFrames(page);

    await goTo(page, "nav-watchlist", "Watchlist");

    expect(await scrollY(page)).toBe(0);
    // 看不到舊頁先跳回頂端，也看不到新頁停在半路。多出來的那一格會一直留在紀錄裡，等也等不到相等
    await expect.poll(frames).toEqual(["Dashboard: scrolled", "Watchlist: top"]);
  });

  test("smooth scrolling set on the page does not turn it into a slow scroll", async ({ page }) => {
    await openDashboard(page);
    await goTo(page, "nav-watchlist", "Watchlist");
    await expect(page.getByTestId("repo-grid")).toBeVisible({ timeout: 15000 });
    await page.addStyleTag({ content: "html { scroll-behavior: smooth }" });
    await scrollDownTo(page, SCROLLED);
    const frames = await recordFrames(page);

    await goTo(page, "nav-dashboard", "Dashboard");

    await expect.poll(frames).toEqual(["Watchlist: scrolled", "Dashboard: top"]);
  });

  test("leaving Settings while it is still scrolling to a section starts at the top", async ({
    page,
  }) => {
    // Chromium（Windows 版的 WebView2 也是）在換頁之後才補上平滑捲動最後一格的位移。要用真的按鍵換頁：
    // 在 requestAnimationFrame 裡用程式點擊的話，不會多出那一段位移，這條就量不到
    await openDashboard(page);
    await goTo(page, "nav-settings", "Settings");
    await page.getByTestId("nav-dashboard").focus();

    await page
      .locator(".settings-nav-item")
      .last()
      .evaluate((el: HTMLElement) => el.click());
    await page.waitForFunction(() => window.scrollY > 100);
    await page.keyboard.press("Enter");

    await expect(page.getByTestId("page-title").filter({ visible: true })).toHaveText("Dashboard");
    // 補上的位移在接下來一兩格才到，等它過了再量
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          let left = 30;
          const next = () => (left-- > 0 ? requestAnimationFrame(next) : resolve());
          next();
        })
    );
    expect(await scrollY(page)).toBe(0);
  });

  test("a page that takes a while to load starts at its top", async ({ page }) => {
    // 視窗矮到載入中的畫面也捲得動：高的視窗裡載入中的畫面裝得下，瀏覽器自己就會退回頂端，量不出來
    await page.setViewportSize({ width: 1280, height: 320 });
    await openDashboard(page);
    await scrollDownTo(page, SCROLLED);
    let release = () => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    let held = 0;
    await page.route(/\/src\/pages\/Watchlist\.tsx/, async (route) => {
      held += 1;
      await released;
      await route.continue();
    });
    const frames = await recordFrames(page);

    try {
      await page.getByTestId("nav-watchlist").focus();
      await page.keyboard.press("Enter");
      await expect(page.locator(".page-loader")).toBeVisible();
      expect(held).toBe(1);
      expect(await scrollY(page)).toBe(0);
    } finally {
      release();
    }

    await expect(page.getByTestId("repo-grid")).toBeVisible({ timeout: 15000 });
    await expect.poll(frames).toEqual(["Dashboard: scrolled", "loading: top", "Watchlist: top"]);
  });

  test("picking the page already shown keeps the scroll position", async ({ page }) => {
    await openDashboard(page);
    await scrollDownTo(page, SCROLLED);

    await page.getByTestId("nav-dashboard").focus();
    await page.keyboard.press("Enter");
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));

    // 不比對 px，理由同 recordFrames；捲回頂端的話是 0
    expect(await scrollY(page)).toBeGreaterThan(SCROLLED / 2);
  });

  test("the watchlist shows its first rows when coming back after scrolling the list", async ({
    page,
  }) => {
    // 清單檢視只畫捲到的那幾列，位置由清單自己的框決定：離開再回來不能是空白
    await openDashboard(page, "list");
    await goTo(page, "nav-watchlist", "Watchlist");
    const rows = page.locator(".virtual-repo-item");
    await expect(rows.first()).toBeInViewport({ timeout: 15000 });
    const list = page.locator(".virtual-repo-list [role='list']");
    await list.evaluate((el) => el.scrollTo({ top: 4000, behavior: "instant" }));
    await expect(page.getByText("octo/repo-1", { exact: true })).toHaveCount(0);
    await scrollDownTo(page, SCROLLED);

    await goTo(page, "nav-dashboard", "Dashboard");
    await goTo(page, "nav-watchlist", "Watchlist");

    expect(await scrollY(page)).toBe(0);
    await expect(page.getByText("octo/repo-1", { exact: true })).toBeInViewport({ timeout: 15000 });
  });
});
