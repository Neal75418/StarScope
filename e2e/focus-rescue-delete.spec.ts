/**
 * 經過確認框的刪除，按住 Enter 時只刪一列，刪完焦點移到下一列的刪除鈕。
 * 這支會連續建三個分類：別的 spec 剛好同時建的可能插進中間、讓落點不一樣，所以收在 playwright.config 的
 * DB_MUTATING_SPECS。一律用鍵盤操作。
 */

import { test, expect } from "@playwright/test";
import { holdKey, tabKey } from "./keyboard";
import { SIDECAR, removeCategoryByName } from "./helpers";

const NAMES = ["e2e-focus-rescue-a", "e2e-focus-rescue-b", "e2e-focus-rescue-c"];

test.describe("Focus after deleting through a confirmation dialog", () => {
  test("holding Enter deletes one category and leaves focus on the next one's delete button", async ({
    page,
    request,
    browserName,
  }) => {
    for (const name of NAMES) await removeCategoryByName(request, name);
    try {
      for (const name of NAMES) {
        const created = await request.post(`${SIDECAR}/api/categories`, { data: { name } });
        expect(created.ok()).toBe(true);
      }

      await page.goto("/");
      await page.waitForSelector('[data-testid="page-title"]', { timeout: 15000 });
      await page.getByTestId("nav-watchlist").focus();
      await page.keyboard.press("Enter");
      const sidebar = page.locator(".category-sidebar");
      const rowOf = (name: string) => sidebar.locator(".category-node", { hasText: name });
      const deleteOf = (name: string) =>
        rowOf(name).getByRole("button", { name: /^(Delete category|刪除分類)$/ });
      for (const name of NAMES) await expect(rowOf(name)).toBeVisible({ timeout: 10000 });
      const order = await sidebar
        .locator(".category-node")
        .evaluateAll((rows) => rows.map((r) => r.textContent ?? ""));
      const [first, second, third] = NAMES.map((name) => ({
        name,
        at: order.findIndex((text) => text.includes(name)),
      }))
        .sort((a, b) => a.at - b.at)
        .map((n) => n.name);
      const dialog = page.locator('div[role="alertdialog"]');

      // 刪除鈕上按住：打開確認框之後的重複不能按到確認，三個分類都還在
      await deleteOf(first).focus();
      const openGap = await holdKey(page, "Enter", 5);
      for (const name of NAMES) {
        await expect(rowOf(name), `沒有刪掉任何分類（最長間隔 ${openGap} ms）`).toBeVisible();
      }
      if (await dialog.isVisible()) {
        await page.keyboard.press("Escape");
        await expect(dialog).toBeHidden();
      }

      // 確認鈕上按住：第一下確認刪除，重讀回來那一列消失，焦點移到下一列的刪除鈕
      await deleteOf(first).focus();
      await page.keyboard.press("Enter");
      await expect(dialog).toBeVisible();
      await page.keyboard.press(tabKey(browserName));
      await expect(
        dialog.getByRole("button", { name: /^(Delete category|刪除分類)$/ })
      ).toBeFocused();
      const confirmGap = await holdKey(page, "Enter", 5);
      const where = `（最長間隔 ${confirmGap} ms）`;
      await expect(rowOf(first), `刪掉按住的那一個${where}`).toHaveCount(0, { timeout: 10000 });
      await expect(rowOf(second), `只刪一個${where}`).toBeVisible();
      await expect(rowOf(third), `只刪一個${where}`).toBeVisible();
      await expect(deleteOf(second)).toBeFocused();

      // 從落點按 Tab 走到下一列。分類可以拖曳排序，每一列外面包著一層可聚焦的拖曳項目，Tab 先到那一層
      await page.keyboard.press(tabKey(browserName));
      await expect(
        sidebar.locator('[tabindex="0"]', {
          has: page.locator(".category-node", { hasText: third }),
        })
      ).toBeFocused();
    } finally {
      for (const name of NAMES) await removeCategoryByName(request, name);
    }
  });
});
