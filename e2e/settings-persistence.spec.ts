/**
 * Settings 持久化跨層流程測試。
 * 驗證設定變更在頁面重新載入後仍然保留。
 */

import { test, expect } from "@playwright/test";
import { SIDECAR } from "./helpers";

test.describe("Settings Persistence", () => {
  // 這支會改「伺服器端全域設定」（快照保留天數不是 per-context 的 localStorage）。
  // 三個 browser project 平行跑會互相覆寫、各自把 stale 的原值寫回去，
  // 最後可能停在錯的值——故由 playwright.config 的 db-mutating project 獨佔串行執行。
  test.beforeEach(async ({ page }) => {
    await page.goto("/");
    await page.locator('[data-testid="nav-settings"]').click();
    await expect(page.locator('[data-testid="page-title"]')).toContainText(/設定|Settings/);
  });

  test("snapshot retention value persists after page reload", async ({ page, request }) => {
    const section = page.locator("#snapshot-retention");
    await expect(section).toBeVisible({ timeout: 5000 });

    const input = section.locator("input[type='number']");
    const currentValue = await input.inputValue();

    const newValue = currentValue === "90" ? "60" : "90";
    try {
      await input.fill(newValue);
      const saveBtn = section.locator("button", { hasText: /儲存|Save/ });
      await saveBtn.click();

      // 儲存中與存好之後（沒有變更可存）按鈕都是停用的，看不出存好了沒；有沒有存進去由下面輪詢 API 確認
      await expect(saveBtn).toBeDisabled({ timeout: 5000 });
      await expect
        .poll(
          async () => {
            const r = await request.get(`${SIDECAR}/api/settings/snapshot-retention`);
            return (await r.json())?.data?.retention_days;
          },
          { timeout: 5000 }
        )
        .toBe(parseInt(newValue, 10));

      await page.reload();
      await page.locator('[data-testid="nav-settings"]').click();

      const retainedValue = await page
        .locator("#snapshot-retention input[type='number']")
        .inputValue();
      expect(retainedValue).toBe(newValue);
    } finally {
      // 還原走 API 不走 UI：沒存成功而斷言失敗時，填回原值等於沒有變更，儲存鈕是停用的，
      // 用 UI 點它會一路等到測試逾時，把真正的失敗蓋掉
      const restore = await request.put(`${SIDECAR}/api/settings/snapshot-retention`, {
        data: { retention_days: parseInt(currentValue, 10) },
      });
      expect(restore.ok(), "還原快照保留設定失敗").toBe(true);
      await expect
        .poll(
          async () => {
            const r = await request.get(`${SIDECAR}/api/settings/snapshot-retention`);
            return (await r.json())?.data?.retention_days;
          },
          { timeout: 5000 }
        )
        .toBe(parseInt(currentValue, 10));
    }
  });

  test("diagnostics section shows sidecar info", async ({ page }) => {
    const section = page.locator('[data-testid="diagnostics-section"]');
    await expect(section).toBeVisible({ timeout: 5000 });

    // 應該顯示版本號（格式 X.Y.Z）
    await expect(section.locator("text=/\\d+\\.\\d+\\.\\d+/")).toBeVisible({ timeout: 5000 });
  });
});
