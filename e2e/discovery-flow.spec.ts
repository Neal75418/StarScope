import { test, expect, type Page } from "@playwright/test";

/**
 * 探索頁的搜尋一律攔截，不送到 sidecar。
 *
 * 這些測試要驗的是 UI 接線——按下去有沒有照選的條件發搜尋、畫面上是不是那一次的結果：
 * 攔截回一筆假的 repo，描述寫的就是這次收到的搜尋字串。e2e 的 sidecar 只連本機的
 * 假 GitHub（e2e/fake_github/server.py），假 GitHub 沒有搜尋端點：不攔的話 sidecar 的搜尋請求會拿到 501，
 * CI 的「Check fake GitHub got only expected requests」也會紅。
 *
 * GitHub 整合本身由 sidecar 的單元測試涵蓋。
 */
function resultFor(query: string | null) {
  return {
    id: 1,
    full_name: "octo/result",
    owner: "octo",
    name: "result",
    description: `searched: ${query}`,
    language: "TypeScript",
    stars: 1001,
    forks: 101,
    url: "https://github.com/octo/result",
    topics: ["testing"],
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-08-01T00:00:00Z",
    owner_avatar_url: null,
    open_issues_count: 3,
    license_spdx: "MIT",
    license_name: "MIT License",
  };
}

test.describe("Discovery Flow", () => {
  test.beforeEach(async ({ page }) => {
    await page.route("**/api/discovery/search*", (route) => {
      const query = new URL(route.request().url()).searchParams.get("q");
      return route.fulfill({
        json: {
          success: true,
          data: {
            repos: [resultFor(query)],
            total_count: 1,
            page: 1,
            per_page: 30,
            has_more: false,
          },
          message: null,
        },
      });
    });

    await page.goto("/");
    await page.waitForSelector('[data-testid="page-title"]', { timeout: 15000 });
    await page.locator('[data-testid="nav-discovery"]').click();
    await expect(page.locator('[data-testid="page-title"]')).toBeVisible({ timeout: 10000 });
  });

  /** 畫面上那一筆結果寫著是哪個搜尋字串找到的（見 resultFor） */
  const searchedFor = (page: Page) =>
    page.locator('[data-testid="discovery-result-1"]').getByText(/^searched: /);

  test("discovery page loads with search bar", async ({ page }) => {
    await expect(page.locator('[data-testid="discovery-search-input"]')).toBeVisible({
      timeout: 5000,
    });
    await expect(page.locator('[data-testid="discovery-search-submit"]')).toBeVisible();
  });

  test("trending period buttons are visible", async ({ page }) => {
    await expect(page.locator('[data-testid="trending-daily"]')).toBeVisible({ timeout: 10000 });
    await expect(page.locator('[data-testid="trending-weekly"]')).toBeVisible();
    await expect(page.locator('[data-testid="trending-monthly"]')).toBeVisible();
  });

  test("can search and see results", async ({ page }) => {
    const searchInput = page.locator('[data-testid="discovery-search-input"]');
    await searchInput.fill("react");
    await page.locator('[data-testid="discovery-search-submit"]').click();

    await expect(searchedFor(page)).toHaveText("searched: react", { timeout: 15000 });
  });

  test("filter controls are visible", async ({ page }) => {
    await expect(page.locator('[data-testid="discovery-filters"]')).toBeVisible({ timeout: 10000 });
    await expect(page.locator('[data-testid="filter-language"]')).toBeVisible();
  });

  test("clicking trending period loads results", async ({ page }) => {
    const dailyBtn = page.locator('[data-testid="trending-daily"]');
    await expect(dailyBtn).toBeVisible({ timeout: 10000 });

    await dailyBtn.click();

    await expect(searchedFor(page)).toHaveText(
      // 星數門檻每個期間不一樣，10 是今日的
      /^searched: created:>\d{4}-\d{2}-\d{2} stars:>=10$/,
      { timeout: 15000 }
    );
  });

  test("a second search shows the results for the new keyword", async ({ page }) => {
    const searchInput = page.locator('[data-testid="discovery-search-input"]');
    await searchInput.fill("vue");
    await page.locator('[data-testid="discovery-search-submit"]').click();
    await expect(searchedFor(page)).toHaveText("searched: vue", { timeout: 15000 });

    await searchInput.clear();
    await searchInput.fill("svelte");
    await page.locator('[data-testid="discovery-search-submit"]').click();

    await expect(searchedFor(page)).toHaveText("searched: svelte", { timeout: 15000 });
  });

  test("filter-only search (language, no keyword) shows results", async ({ page }) => {
    const langSelect = page.locator('[data-testid="filter-language"]');
    await langSelect.selectOption("Python");

    await expect(searchedFor(page)).toHaveText("searched: language:python", { timeout: 15000 });
  });
});

test.describe("Discovery search GitHub does not accept", () => {
  test("drops the retry and keeps keyboard focus on the message when a retry turns out rejected", async ({
    page,
  }) => {
    // 先是一般的失敗（給重試），用鍵盤按重試之後這次是 GitHub 不收這組條件：按鈕消失，焦點不能掉到 body。
    // 要在真的瀏覽器看：移除拿著焦點的按鈕時 chromium 會發 blur、webkit 不發
    let probes = 0;
    await page.route("**/api/discovery/search*", async (route) => {
      if (!route.request().url().includes("rejected-probe")) {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            success: true,
            data: { repos: [], total_count: 0, page: 1, per_page: 30, has_more: false },
            message: null,
          }),
        });
        return;
      }
      probes += 1;
      await route.fulfill({
        status: 400,
        contentType: "application/json",
        body: JSON.stringify(
          probes === 1
            ? { detail: "Bad request" }
            : { detail: "GitHub rejected the search query", code: "SEARCH_QUERY_REJECTED" }
        ),
      });
    });
    await page.goto("/");
    await page.waitForSelector('[data-testid="page-title"]', { timeout: 15000 });
    await page.locator('[data-testid="nav-discovery"]').click();

    await page.locator('[data-testid="discovery-search-input"]').fill("rejected-probe");
    await page.locator('[data-testid="discovery-search-submit"]').click();
    const failed = page.locator('[data-testid="discovery-search-failed"]');
    const retry = failed.getByRole("button");
    await expect(retry).toBeVisible({ timeout: 15000 });

    await retry.focus();
    await page.keyboard.press("Enter");

    await expect(retry).toHaveCount(0, { timeout: 15000 });
    await expect(failed.getByRole("alert")).toBeFocused();
    expect(probes).toBe(2);
  });
});
