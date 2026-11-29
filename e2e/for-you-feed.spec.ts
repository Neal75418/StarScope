/**
 * For You Feed E2E 測試。
 * 驗證 Discovery 預設顯示 feed（或空狀態）、Settings 興趣管理可操作、搜尋時 feed 隱藏。
 */
import { test, expect } from "@playwright/test";
import { removeInterestByTerm } from "./helpers";

// sentinel：絕不與使用者真實興趣撞名；就算清理前恰好觸發 feed 產生，
// 這個 topic 在 GitHub 上也搜不到任何結果，不會污染 feed。
// 必須帶 browserName——三個 browser project 平行跑同一條測試，共用同一個詞
// 會互刪（一邊的 pre-clean 刪掉另一邊剛新增的），見 helpers.ts 檔頭紀律第 1 條。
const probeTerm = (browserName: string) => `e2e-probe-interest-${browserName}`;

test.describe("For You Feed", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/");
    await page.waitForSelector('[data-testid="page-title"]', { timeout: 15000 });
  });

  test("discovery page defaults to the For You feed", async ({ page }) => {
    await page.locator('[data-testid="nav-discovery"]').click();
    // 清單或載入中、空狀態、產生失敗都算：e2e 的資料庫沒有興趣，每次掛上都會產生一次，前面的測試在一分鐘內
    // 進出探索頁好幾次，會碰到本機限流，這時畫面是產生失敗。讀不到不算：e2e 的 sidecar 一直是起來的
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
      await removeInterestByTerm(request, PROBE_TERM); // 斷言失敗也不能留在真實 DB
    }
  });

  test("search still works from discovery search bar", async ({ page }) => {
    await page.locator('[data-testid="nav-discovery"]').click();
    // 輸入關鍵字後應切回搜尋結果視圖（feed 隱藏）
    const searchInput = page.locator('[data-testid="discovery-search-input"]');
    await searchInput.fill("rust");
    await page.locator('[data-testid="discovery-search-submit"]').click();
    await expect(page.locator('[data-testid="for-you-feed"]')).toBeHidden({ timeout: 10000 });
  });
});
