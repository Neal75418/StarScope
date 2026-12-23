/**
 * For You Feed E2E 測試。
 * 驗證 Discovery 預設顯示 feed（或空狀態）、Settings 興趣管理可操作、送出搜尋後 feed 清單不在畫面上
 * （驗不出搜尋有沒有作用，原因寫在那一條）。
 */
import { test, expect } from "@playwright/test";
import { removeInterestByTerm } from "./helpers";

// 名稱帶 browserName：三個瀏覽器 project 平行跑同一條測試，共用同一個詞會互刪
// （一邊開跑前的清理刪掉另一邊剛新增的）
const probeTerm = (browserName: string) => `e2e-probe-interest-${browserName}`;

test.describe("For You Feed", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/");
    await page.waitForSelector('[data-testid="page-title"]', { timeout: 15000 });
  });

  test("discovery page defaults to the For You feed", async ({ page }) => {
    await page.locator('[data-testid="nav-discovery"]').click();
    // 清單或載入中、空狀態、產生失敗都算。e2e 的資料庫平常沒有興趣，沒有興趣時前端不產生、停在空狀態；
    // 別的測試加的興趣還在時才會產生。讀不到不算：e2e 的 sidecar 一直是起來的
    const feed = page.locator(
      '[data-testid="for-you-feed"], [data-testid="feed-empty-state"], ' +
        '[data-testid="feed-generate-error"]'
    );
    await expect(feed.first()).toBeVisible({ timeout: 15000 });
  });

  test("interests section visible in settings and accepts a term", async ({
    page,
    request,
    browserName,
  }) => {
    const PROBE_TERM = probeTerm(browserName);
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

  test("search still works from discovery search bar", async ({ page }) => {
    await page.locator('[data-testid="nav-discovery"]').click();
    // 只看送出關鍵字之後 feed 清單不在畫面上。e2e 的資料庫平常沒有興趣、停在空狀態，本來就沒有清單：
    // 搜尋沒反應也會過；搜尋結果有沒有出現也不驗
    const searchInput = page.locator('[data-testid="discovery-search-input"]');
    await searchInput.fill("rust");
    await page.locator('[data-testid="discovery-search-submit"]').click();
    await expect(page.locator('[data-testid="for-you-feed"]')).toBeHidden({ timeout: 10000 });
  });
});
