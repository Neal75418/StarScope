/**
 * 焦點救援與還焦點在真的瀏覽器裡的行為：jsdom 量不到的 Tab 順序、按住不放的按鍵、:focus-visible 外框。
 * 只讀不寫（探索頁的搜尋攔下來回固定資料），不需要進 DB_MUTATING_SPECS。
 * 一律用鍵盤操作：螢幕鎖定時 WebKit 收不到滑鼠事件。
 */

import { test, expect, type Page } from "@playwright/test";
import { holdKey, tabKey } from "./keyboard";

/** 用鍵盤按導覽列的按鈕換頁 */
async function openPage(page: Page, navTestId: string) {
  await page.goto("/");
  await page.waitForSelector('[data-testid="page-title"]', { timeout: 15000 });
  await page.getByTestId(navTestId).focus();
  await page.keyboard.press("Enter");
}

/** 現在拿著焦點的元素，用來比對「Tab 之後到了哪裡」 */
function describeActive(page: Page) {
  return page.evaluate(() => {
    const el = document.activeElement;
    if (!el || el === document.body) return "body";
    return el.getAttribute("data-testid") ?? el.outerHTML.slice(0, 160);
  });
}

test.describe("Focus rescue", () => {
  test("closing a dialog with Enter and pressing Tab before letting go moves on from the button that opened it", async ({
    page,
    browserName,
  }) => {
    // 還焦點若等到放開 Enter 才做，按 Tab 的當下焦點在 body，Tab 會從別的地方開始走
    await openPage(page, "nav-watchlist");
    const trigger = page.getByTestId("add-repo-btn");
    await expect(trigger).toBeVisible({ timeout: 10000 });
    await trigger.focus();
    await page.keyboard.press(tabKey(browserName));
    const afterTrigger = await describeActive(page);

    await trigger.focus();
    await page.keyboard.press("Enter");
    const dialog = page.locator('div[role="dialog"]');
    await expect(dialog).toBeVisible({ timeout: 5000 });
    await dialog.getByRole("button", { name: /^(Cancel|取消)$/ }).focus();

    await page.keyboard.down("Enter");
    await expect(dialog).toBeHidden();
    await expect(trigger).toBeFocused();
    await page.keyboard.press(tabKey(browserName));
    await page.keyboard.up("Enter");

    expect(await describeActive(page)).toBe(afterTrigger);
  });

  test("holding Enter on a filter tag's remove button removes only that filter", async ({
    page,
  }) => {
    // 標籤被移除後焦點不論落在哪，按住的 Enter 之後的重複都不能再移除別的標籤
    await page.route("**/api/discovery/search*", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          success: true,
          data: { repos: [], total_count: 0, page: 1, per_page: 30, has_more: false },
          message: null,
        }),
      })
    );
    await openPage(page, "nav-discovery");
    const filters = page.getByTestId("discovery-filters");
    await expect(filters).toBeVisible({ timeout: 10000 });
    const clearAll = page.getByRole("button", { name: /^(Clear all|清除全部)$/ });
    if (await clearAll.isVisible()) {
      await clearAll.focus();
      await page.keyboard.press("Enter");
    }
    await page.getByTestId("filter-language").selectOption({ index: 1 });
    await filters.getByRole("combobox", { name: /^(All Licenses|所有授權)$/ }).selectOption({
      index: 1,
    });
    await filters.getByRole("combobox", { name: /^(Min Stars|最低星數)$/ }).selectOption({
      index: 1,
    });
    const removeButtons = page.getByRole("button", { name: /^(Remove .+ filter|移除.+篩選)$/ });
    await expect(removeButtons).toHaveCount(3);

    await removeButtons.first().focus();
    const maxGap = await holdKey(page, "Enter", 5);

    await expect(
      removeButtons,
      `只少一個標籤（相鄰兩次 keyboard.down 最長間隔 ${maxGap} ms）`
    ).toHaveCount(2);
  });

  test("the page title shows a focus ring when focus is moved there after using the keyboard", async ({
    page,
  }) => {
    // 程式把焦點移到標題（救援的落點）時，用鍵盤的人要看得到焦點到了哪裡
    await openPage(page, "nav-watchlist");
    const title = page.getByTestId("page-title");
    await expect(title).toBeVisible({ timeout: 10000 });

    await title.evaluate((el) => (el as HTMLElement).focus());

    await expect(title).toBeFocused();
    const outline = await title.evaluate((el) => {
      const style = getComputedStyle(el);
      return `${style.outlineStyle} ${style.outlineWidth}`;
    });
    expect(outline).toBe("solid 2px");
  });
});
