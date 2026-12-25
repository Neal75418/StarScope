/**
 * For You Feed E2E 測試。
 * 驗證 Discovery 預設顯示每日推薦這一區、Settings 興趣管理可操作、送出搜尋後這一區換成搜尋結果。
 * 收在 playwright.config 的 DB_MUTATING_SPECS：資料庫裡一有興趣，別的 spec 開探索頁時前端就會自己送「產生推薦」。
 */
import { test, expect } from "@playwright/test";
import { removeInterestByTerm } from "./helpers";

const PROBE_TERM = "e2e-probe-interest";

test.describe("For You Feed", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/");
    await page.waitForSelector('[data-testid="page-title"]', { timeout: 15000 });
  });

  test("discovery page defaults to the For You feed", async ({ page }) => {
    await page.locator('[data-testid="nav-discovery"]').click();
    // e2e 的資料庫沒有興趣：前端不產生，停在空狀態
    await expect(page.locator('[data-testid="feed-empty-state"]')).toBeVisible({ timeout: 15000 });
  });

  test("interests section visible in settings and accepts a term", async ({ page, request }) => {
    await removeInterestByTerm(request, PROBE_TERM); // 上次中斷的殘留會讓新增變成 409
    await page.locator('[data-testid="nav-settings"]').click();
    const section = page.locator('[data-testid="interests-section"]');
    await expect(section).toBeVisible({ timeout: 10000 });

    try {
      await section.locator('[data-testid="interest-term-input"]').fill(PROBE_TERM);
      await section.locator('[data-testid="interest-add-btn"]').click();
      await expect(section.locator(".interest-item", { hasText: PROBE_TERM }).first()).toBeVisible({
        timeout: 10000,
      });
    } finally {
      await removeInterestByTerm(request, PROBE_TERM); // 斷言失敗也要清：不能留給同一輪的其他 spec
    }
  });

  test("a search replaces the feed area with its results", async ({ page }) => {
    // 假 GitHub 沒有搜尋端點：攔下來回空的結果，這裡只看換了哪一區
    await page.route("**/api/discovery/search*", (route) =>
      route.fulfill({
        json: {
          success: true,
          data: { repos: [], total_count: 0, page: 1, per_page: 30, has_more: false },
          message: null,
        },
      })
    );
    await page.locator('[data-testid="nav-discovery"]').click();
    const emptyFeed = page.locator('[data-testid="feed-empty-state"]');
    await expect(emptyFeed).toBeVisible({ timeout: 15000 });

    await page.locator('[data-testid="discovery-search-input"]').fill("rust");
    await page.locator('[data-testid="discovery-search-submit"]').click();

    await expect(page.getByText(/^(No repositories found|找不到儲存庫)$/)).toBeVisible({
      timeout: 10000,
    });
    await expect(emptyFeed).toHaveCount(0);
  });
});
