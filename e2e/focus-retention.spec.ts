/**
 * 處理中、收起選單時焦點留在原處，這裡在瀏覽器裡量：停用拿著焦點的元素時，焦點要到畫面更新才被移走，
 * jsdom 有沒有做、什麼時候做隨版本不同，可聚焦的判斷也是簡化的（例如 inert 裡的元素照樣能聚焦）。
 *
 * - 處理中的按鈕與欄位用 aria-disabled（欄位再加唯讀），不用 disabled：停用正拿著焦點的元素，瀏覽器會把焦點移到 body
 * - 按 Esc 收起選單時焦點交回打開它的按鈕：選單裡拿著焦點的元素跟著選單拿掉，焦點同樣會掉到 body
 *
 * 測試的操作會送出的寫入一律攔住，量完才讓它失敗（route.abort），不會送到 sidecar。例外是開探索頁的那一條：別的 spec 剛好
 * 加了興趣時，前端會自己送「產生推薦」，這裡沒有攔，斷言也不看它
 */

import { test, expect, type Page, type Route } from "@playwright/test";

async function openPage(page: Page, nav: "watchlist" | "discovery" | "settings") {
  await page.goto("/");
  await page.waitForSelector('[data-testid="page-title"]', { timeout: 15000 });
  await page.locator(`[data-testid="nav-${nav}"]`).click();
  await expect(page.locator('[data-testid="page-title"]')).toBeVisible({ timeout: 10000 });
}

/**
 * 等過兩格畫面：停用拿著焦點的元素時，瀏覽器到下一次畫面更新才把焦點移到 body。
 * 不等的話，焦點還沒被移走就量完了，改回 disabled 也可能照樣過
 */
async function afterTwoFrames(page: Page) {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      )
  );
}

/**
 * 攔住 pathname 相符的請求，直到 release() 才讓它失敗。測試結束前一定要 release()：
 * 攔著不回的請求在 WebKit 關頁時會被送到後端
 */
async function holdRequests(page: Page, pathname: string, method: string) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  const held: Promise<void>[] = [];
  await page.route(
    (url) => url.pathname === pathname,
    (route: Route) => {
      if (route.request().method() !== method) return route.fallback();
      const done = released.then(() => route.abort());
      held.push(done);
      return done;
    }
  );
  return {
    release: async () => {
      release();
      await Promise.all(held);
    },
  };
}

test.describe("focus while busy", () => {
  test("the confirm button keeps the focus while the confirmed action runs", async ({ page }) => {
    // 重置所有資料的 POST 攔住不放行：不會真的重置
    const reset = await holdRequests(page, "/api/settings/reset-data", "POST");
    try {
      await openPage(page, "settings");
      await page.locator('[data-testid="data-management-section"]').locator(".btn-danger").click();
      const dialog = page.locator('[role="alertdialog"]');
      const confirm = dialog.locator(".btn-danger");
      await confirm.focus();
      await page.keyboard.press("Enter");

      await expect(confirm).toHaveAttribute("aria-disabled", "true");
      await afterTwoFrames(page);
      await expect(confirm).toBeFocused();
    } finally {
      await reset.release();
    }
  });

  test("the search field keeps the focus while a search submitted with Enter runs", async ({
    page,
  }) => {
    const search = await holdRequests(page, "/api/discovery/search", "GET");
    try {
      await openPage(page, "discovery");
      const input = page.locator('[data-testid="discovery-search-input"]');
      await input.fill("e2e-probe-focus");
      await input.press("Enter");

      await expect(input).toHaveAttribute("aria-disabled", "true");
      await expect(input).toHaveJSProperty("readOnly", true);
      await afterTwoFrames(page);
      await expect(input).toBeFocused();
    } finally {
      await search.release();
    }
  });

  test("Escape in the notification list closes it and returns the focus to the bell", async ({
    page,
  }) => {
    // 給一則通知，清單裡才有拿得到焦點的按鈕（只讀，不寫資料庫）
    await page.route(
      (url) => url.pathname === "/api/alerts/triggered",
      (route) =>
        route.request().method() === "GET"
          ? route.fulfill({
              json: {
                success: true,
                data: [
                  {
                    id: 9001,
                    rule_id: 1,
                    rule_name: "e2e-probe-rule",
                    repo_id: 1,
                    repo_name: "octocat/e2e-probe",
                    signal_type: "velocity",
                    signal_value: 12,
                    threshold: 10,
                    operator: ">",
                    triggered_at: new Date().toISOString(),
                    acknowledged: false,
                    acknowledged_at: null,
                  },
                ],
                message: null,
              },
            })
          : route.fallback()
    );
    await openPage(page, "watchlist");
    const bell = page.locator(".notification-trigger");
    await bell.click();
    const viewAll = page.locator(".notification-view-all");
    await expect(viewAll).toBeVisible();
    await viewAll.focus();

    await page.keyboard.press("Escape");

    await expect(page.locator(".notification-dropdown")).toHaveCount(0);
    await expect(bell).toBeFocused();
  });
});
