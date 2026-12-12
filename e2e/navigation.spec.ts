import { test, expect } from "@playwright/test";
import { nextFrame } from "./helpers";

test.describe("App Navigation", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/");
    await page.waitForSelector('[data-testid="page-title"]', { timeout: 15000 });
  });

  test("loads dashboard by default with page title visible", async ({ page }) => {
    const dashboardNav = page.locator('[data-testid="nav-dashboard"]');
    await expect(dashboardNav).toHaveClass(/active/);
    await expect(page.locator('[data-testid="page-title"]')).toBeVisible();
  });

  test("can navigate to all 6 pages", async ({ page }) => {
    const pages = ["discovery", "watchlist", "trends", "compare", "settings", "dashboard"];

    for (const p of pages) {
      await page.locator(`[data-testid="nav-${p}"]`).click();
      await expect(page.locator('[data-testid="page-title"]')).toBeVisible({ timeout: 10000 });
    }
  });

  test("theme toggle switches between light and dark", async ({ page }) => {
    // 還原放 finally：中途斷言失敗不能把使用者的主題留在切過的狀態
    const themeToggle = page.locator('[data-testid="theme-toggle"]');
    const initialTheme = await page.evaluate(() =>
      document.documentElement.getAttribute("data-theme")
    );

    try {
      await themeToggle.click();
      const newTheme = await page.evaluate(() =>
        document.documentElement.getAttribute("data-theme")
      );
      expect(newTheme).not.toBe(initialTheme);
    } finally {
      const current = await page.evaluate(() =>
        document.documentElement.getAttribute("data-theme")
      );
      if (current !== initialTheme) await themeToggle.click();
    }

    const restored = await page.evaluate(() => document.documentElement.getAttribute("data-theme"));
    expect(restored).toBe(initialTheme);
  });

  test("language toggle switches language", async ({ page }) => {
    const langToggle = page.locator('[data-testid="lang-toggle"]');
    const initial = await langToggle.textContent();

    try {
      await langToggle.click();
      const changed = await langToggle.textContent();
      expect(changed).not.toBe(initial);
    } finally {
      if ((await langToggle.textContent()) !== initial) await langToggle.click();
    }

    const restored = await langToggle.textContent();
    expect(restored).toBe(initial);
  });

  test("page remembers last visited page after reload", async ({ page }) => {
    // 導航至 Trends
    await page.locator('[data-testid="nav-trends"]').click();
    await expect(page.locator('[data-testid="page-title"]')).toBeVisible({ timeout: 10000 });

    // 重新載入
    await page.reload();
    await page.waitForSelector('[data-testid="page-title"]', { timeout: 15000 });

    // 應仍在 Trends（localStorage 持久化）
    await expect(page.locator('[data-testid="nav-trends"]')).toHaveClass(/active/);
  });
});

test.describe("Settings side menu", () => {
  test.beforeEach(async ({ page }) => {
    // 減少動態效果時捲動一步到位，不用等捲動動畫
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto("/");
    await page.getByTestId("nav-settings").click();
    await expect(page.locator(".settings-nav-item").first()).toBeVisible({ timeout: 15000 });
  });

  test("each item brings its section heading into view below the app header", async ({ page }) => {
    const items = page.locator(".settings-nav-item");
    const sections = page.locator(".settings-content > *");
    const count = await items.count();
    expect(count).toBeGreaterThan(1);
    expect(await sections.count()).toBe(count);

    for (let i = 0; i < count; i++) {
      // 選單與區塊的順序相同。最後幾區捲到頁尾就停，不會貼到頂部列；其餘的要真的捲到頂部列下面，
      // 標題本來就在畫面中間的不算。每次重量都重新點：點了之後上面的區塊才載入完、高度變了的話，
      // 捲到的位置會被推開，只點一次就一直量同一個推開之後的位置
      await expect
        .poll(
          async () => {
            await items.nth(i).click();
            return sections.nth(i).evaluate((section) => {
              const header = document.querySelector(".app-header")?.getBoundingClientRect();
              const heading = section.querySelector("h2, h3")?.getBoundingClientRect();
              if (!header || !heading) return "missing";
              if (heading.top < header.bottom) return "under the header";
              if (heading.bottom > window.innerHeight) return "below the fold";
              const bottom = document.documentElement.scrollHeight - window.innerHeight;
              if (window.scrollY >= bottom - 1) return "clear";
              const gap = section.getBoundingClientRect().top - header.bottom;
              return gap <= 40 ? "clear" : "not scrolled to";
            });
          },
          { message: `menu item ${i}: ${await items.nth(i).textContent()}` }
        )
        .toBe("clear");
    }
  });

  test("stays below the app header while the page is scrolled", async ({ page }) => {
    const scrolled = 1000;
    await nextFrame(page);
    await expect
      .poll(() =>
        page.evaluate((top) => {
          window.scrollTo(0, top);
          return window.scrollY;
        }, scrolled)
      )
      .toBe(scrolled);

    const gap = await page.evaluate(() => {
      const header = document.querySelector(".app-header")?.getBoundingClientRect();
      const item = document.querySelector(".settings-nav-item")?.getBoundingClientRect();
      return header && item ? item.top - header.bottom : null;
    });

    expect(gap).toBeGreaterThanOrEqual(0);
    expect(gap).toBeLessThanOrEqual(40);
  });
});
