/**
 * Alert Rules E2E 測試。
 * 設定頁的警報規則區塊：清單或空狀態會出現、建立表單打得開且有基本欄位、條件選得到 sidecar 給的每一種訊號。
 * 不送出表單，也不驗啟用／停用與刪除。
 */

import { test, expect } from "@playwright/test";
import { SIDECAR } from "./helpers";

test.describe("Alert Rules", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/");
    await page.waitForSelector('[data-testid="page-title"]', { timeout: 15000 });
    await page.locator('[data-testid="nav-settings"]').click();
    await expect(page.locator('[data-testid="page-title"]')).toBeVisible({ timeout: 10000 });
  });

  test("alert rule list shows rules or empty state", async ({ page }) => {
    const alertsSection = page.locator('[data-testid="alerts-section"]');
    await expect(alertsSection).toBeVisible({ timeout: 10000 });

    // 區塊先出現、規則晚一點才讀到：等規則列表或空狀態其中之一出現
    await expect(alertsSection.locator(".alert-rule-card, .alert-rule-empty").first()).toBeVisible({
      timeout: 10000,
    });
  });

  // 建立按鈕的實際文案是 "Create Alert"／「建立警報」。selector 找錯文案（例如 "Add"／「新增」）
  // 會永遠 0 命中：按鈕找不到就該紅，不是跳過——條件 skip 的話，兩條測試會一直靜默不跑。
  const CREATE_BTN = 'button:has-text("Create Alert"), button:has-text("建立警報")';

  test("create alert button opens a form with name, condition, operator and threshold", async ({
    page,
  }) => {
    const alertsSection = page.locator('[data-testid="alerts-section"]');
    await expect(alertsSection).toBeVisible({ timeout: 10000 });

    await alertsSection.locator(CREATE_BTN).click();

    const form = page.locator(".alert-rule-form");
    await expect(form).toBeVisible({ timeout: 5000 });
    await expect(form.getByRole("textbox", { name: /^(Alert Name|警報名稱)$/ })).toBeVisible();
    await expect(form.getByRole("combobox", { name: /^(Condition|條件)$/ })).toBeVisible();
    await expect(form.getByRole("combobox", { name: /^(Operator|運算子)$/ })).toBeVisible();
    await expect(form.getByRole("spinbutton", { name: /^(Threshold|閾值)$/ })).toBeVisible();
    await expect(form.locator('button[type="submit"]')).toBeVisible();
  });

  test("every signal type the sidecar reports can be picked as the condition", async ({
    page,
    request,
  }) => {
    const reported = await request.get(`${SIDECAR}/api/alerts/signal-types`);
    const types = (await reported.json()).data.map((signal: { type: string }) => signal.type);
    expect(types.length).toBeGreaterThan(0);

    await page.locator('[data-testid="alerts-section"]').locator(CREATE_BTN).click();

    const condition = page.locator("#alert-rule-signal");
    const options = condition.locator("option");
    await expect
      .poll(() => options.evaluateAll((all) => all.map((o) => (o as HTMLOptionElement).value)))
      .toEqual(types);
    expect(await options.allTextContents(), "選項都有字").not.toContain("");
    for (const type of types) {
      await condition.selectOption(type);
      await expect(condition).toHaveValue(type);
    }
  });
});
