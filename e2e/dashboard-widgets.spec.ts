/**
 * Dashboard 頁面 E2E 測試。
 *
 * e2e 環境的資料庫是空的（無追蹤 repo），此時儀表板的設計行為是收斂成
 * 單一引導卡、不渲染任何 widget——所以這裡驗證的是引導卡與其導向；
 * widget 在有資料時的渲染由 Dashboard 單元測試（mock 資料）覆蓋。
 */

import { test, expect } from "@playwright/test";

test.describe("Dashboard", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/");
    await page.waitForSelector('[data-testid="page-title"]', { timeout: 15000 });
  });

  test("collapses to an onboarding card when nothing is tracked", async ({ page }) => {
    await expect(page.locator('[data-testid="dashboard-onboard"]')).toBeVisible({
      timeout: 10000,
    });
    // 標題下面只有引導卡，取代各區塊各自喊「沒資料」。整頁列出來比：挑幾個區塊看它們不在的話，
    // 別的區塊多畫出來、或挑的那幾個改了名字都看不出來
    const sections = page.locator(".dashboard-page > *");
    expect(await sections.evaluateAll((all) => all.map((el) => el.className))).toEqual([
      "page-header",
      "dashboard-onboard",
    ]);
  });

  test("onboarding CTA navigates to Discover", async ({ page }) => {
    await page.locator('[data-testid="dashboard-onboard-cta"]').click();

    // 探索頁預設是每日推薦這一區；e2e 的資料庫沒有興趣，停在空狀態
    await expect(page.locator('[data-testid="feed-empty-state"]')).toBeVisible({ timeout: 15000 });
    await expect(page.locator('[data-testid="nav-discovery"]')).toHaveClass(/active/);
  });

  test("theme persists after page reload", async ({ page }) => {
    const initialTheme = await page.evaluate(() =>
      document.documentElement.getAttribute("data-theme")
    );
    await page.locator('[data-testid="theme-toggle"]').click();

    try {
      const themeAfterToggle = await page.evaluate(() =>
        document.documentElement.getAttribute("data-theme")
      );

      await page.reload();
      await page.waitForSelector('[data-testid="page-title"]', { timeout: 15000 });

      const themeAfterReload = await page.evaluate(() =>
        document.documentElement.getAttribute("data-theme")
      );
      expect(themeAfterReload).toBe(themeAfterToggle);
    } finally {
      const current = await page.evaluate(() =>
        document.documentElement.getAttribute("data-theme")
      );
      if (current !== initialTheme) {
        await page.locator('[data-testid="theme-toggle"]').click();
      }
    }
  });
});
