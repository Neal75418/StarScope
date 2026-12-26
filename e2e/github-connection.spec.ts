/**
 * GitHub Connection E2E 測試。
 * 設定頁的 GitHub 連結區塊說還沒連結、給連結的按鈕；錯誤說明很長時關閉鈕不折行；診斷區塊顯示版本號與資料庫大小。
 * 已連結的樣子不驗：e2e 的 sidecar 一律沒有 token。
 */

import { test, expect } from "@playwright/test";

test.describe("GitHub Connection", () => {
  test("says GitHub is not connected and offers to connect", async ({ page }) => {
    await page.goto("/");
    await page.locator('[data-testid="nav-settings"]').click();
    await expect(page.locator('[data-testid="page-title"]')).toBeVisible({ timeout: 10000 });

    const githubSection = page.locator("#github");
    await expect(githubSection).toBeVisible({ timeout: 5000 });

    await expect(githubSection.getByText(/^(Not connected|未連結)$/)).toBeVisible({
      timeout: 5000,
    });
    await expect(
      githubSection.getByRole("button", { name: /^(Connect GitHub|連結 GitHub)$/ })
    ).toBeVisible();
  });

  test("a long error keeps its dismiss button on one line", async ({ page }) => {
    // 中文按鈕的字之間可以斷行，說明又比一行長：按鈕不能被擠窄
    await page.addInitScript(() => localStorage.setItem("starscope-language", "zh-TW"));
    await page.route("**/api/github-auth/device-code", (route) =>
      route.fulfill({
        status: 503,
        json: { detail: "No credential store", code: "TOKEN_STORE_MISSING" },
      })
    );
    await page.setViewportSize({ width: 800, height: 700 });
    await page.goto("/");
    await page.getByTestId("nav-settings").focus();
    await page.keyboard.press("Enter");

    await page.getByRole("button", { name: "連結 GitHub" }).press("Enter");

    const error = page.locator("#github").getByRole("alert");
    await expect(error).toContainText("系統密碼儲存");
    const { errorLines, buttonLines } = await error.evaluate((el) => {
      const lines = (node: Node) => {
        const range = document.createRange();
        range.selectNodeContents(node);
        return new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size;
      };
      return {
        errorLines: lines(el.firstChild!),
        buttonLines: lines(el.querySelector("button")!),
      };
    });
    expect(errorLines, "the message fits on one line").toBeGreaterThan(1);
    expect(buttonLines).toBe(1);
  });

  test("diagnostics section shows version and database size", async ({ page }) => {
    await page.goto("/");
    await page.locator('[data-testid="nav-settings"]').click();

    const diagnostics = page.locator('[data-testid="diagnostics-section"]');
    await expect(diagnostics).toBeVisible({ timeout: 5000 });

    await expect(diagnostics.locator("text=/\\d+\\.\\d+\\.\\d+/")).toBeVisible({ timeout: 5000 });
    await expect(diagnostics.locator("text=/MB/")).toBeVisible({ timeout: 5000 });
  });
});
