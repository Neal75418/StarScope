import { test, expect } from "@playwright/test";

/**
 * 探索頁的搜尋一律攔截，回傳固定資料。
 *
 * 這些測試要驗的是 UI 接線——按下去會不會發搜尋、結果會不會顯示。e2e 的 sidecar 只連本機的
 * 假 GitHub（e2e/fake_github/server.py），假 GitHub 沒有搜尋端點：不攔的話 sidecar 的搜尋請求會拿到 501，
 * CI 的「Check fake GitHub got only expected requests」也會紅。
 * 「清空後再搜一次」那條只看第二次也有結果：攔截對任何關鍵字都回同樣兩筆，分不出是不是新的搜尋。
 *
 * GitHub 整合本身由 sidecar 的單元測試涵蓋。
 */
function makeRepo(id: number, fullName: string) {
  const [owner, name] = fullName.split("/");
  return {
    id,
    full_name: fullName,
    owner,
    name,
    description: `${name} description`,
    language: "TypeScript",
    stars: 1000 + id,
    forks: 100 + id,
    url: `https://github.com/${fullName}`,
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
    await page.route("**/api/discovery/search*", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          success: true,
          data: {
            repos: [makeRepo(1, "facebook/react"), makeRepo(2, "vuejs/vue")],
            total_count: 2,
            page: 1,
            per_page: 30,
            has_more: false,
          },
          message: null,
        }),
      });
    });

    await page.goto("/");
    await page.waitForSelector('[data-testid="page-title"]', { timeout: 15000 });
    await page.locator('[data-testid="nav-discovery"]').click();
    await expect(page.locator('[data-testid="page-title"]')).toBeVisible({ timeout: 10000 });
  });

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

    await expect(page.locator('[data-testid^="discovery-result-"]').first()).toBeVisible({
      timeout: 15000,
    });
  });

  test("filter controls are visible", async ({ page }) => {
    await expect(page.locator('[data-testid="discovery-filters"]')).toBeVisible({ timeout: 10000 });
    await expect(page.locator('[data-testid="filter-language"]')).toBeVisible();
  });

  test("clicking trending period loads results", async ({ page }) => {
    const dailyBtn = page.locator('[data-testid="trending-daily"]');
    await expect(dailyBtn).toBeVisible({ timeout: 10000 });

    await dailyBtn.click();

    await expect(
      page
        .locator('[data-testid="discovery-results"]')
        .or(page.locator('[data-testid^="discovery-result-"]').first())
    ).toBeVisible({ timeout: 30000 });
  });

  test("search input can be cleared and re-searched", async ({ page }) => {
    const searchInput = page.locator('[data-testid="discovery-search-input"]');
    await searchInput.fill("vue");
    await page.locator('[data-testid="discovery-search-submit"]').click();

    await expect(page.locator('[data-testid^="discovery-result-"]').first()).toBeVisible({
      timeout: 15000,
    });

    await searchInput.clear();
    await searchInput.fill("svelte");
    await page.locator('[data-testid="discovery-search-submit"]').click();

    await expect(page.locator('[data-testid^="discovery-result-"]').first()).toBeVisible({
      timeout: 15000,
    });
  });

  test("filter-only search (language, no keyword) shows results", async ({ page }) => {
    // 清除預設的 trending filter
    const clearBtn = page.locator("button", { hasText: /清除全部|Clear all/i });
    if (await clearBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
      await clearBtn.click();
    }

    // 只選語言（不輸入關鍵字）
    const langSelect = page.locator('[data-testid="filter-language"]');
    await langSelect.selectOption("Python");

    // 等待搜尋結果出現
    await expect(page.locator('[data-testid^="discovery-result-"]').first()).toBeVisible({
      timeout: 15000,
    });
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
