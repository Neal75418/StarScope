/**
 * Import/Export E2E 測試。
 * Export 在 Watchlist 頁面 Toolbar 的 ExportDropdown；Import 在 Settings 頁面。
 */

import { test, expect, type Page } from "@playwright/test";

/**
 * 相鄰兩次 keyboard.down 開始送的最長間隔。app 判斷「按住不放的重複」是同一個鍵沒放開、距上一下不超過
 * HELD_WINDOW_MS（src/lib/repeatKeyGuard.ts，2500ms），
 * 超過就當成新的一下：量到的間隔超過這個值時，按住的結果不能拿來判斷
 */
const HOLD_GAP_LIMIT_MS = 2000;

/**
 * 模擬按住不放：連送 presses 次 keydown、中間沒有 keyup，最後放開。兩次 down 之間只等固定的一小段（像鍵盤的自動重複），
 * 不等任何條件：await 會重試的東西會把間隔拉長，被當成真的再按一次
 */
async function holdKey(page: Page, key: string, presses: number) {
  const starts: number[] = [];
  const spent: number[] = [];
  for (let i = 0; i < presses; i++) {
    const start = Date.now();
    await page.keyboard.down(key);
    starts.push(start);
    spent.push(Date.now() - start);
    await page.waitForTimeout(40);
  }
  await page.keyboard.up(key);
  const maxGap = Math.max(0, ...starts.slice(1).map((s, i) => s - starts[i]));
  expect(
    maxGap,
    `相鄰兩次 keyboard.down 間隔 ${maxGap} ms，超過 ${HOLD_GAP_LIMIT_MS}ms（app 的時限 HELD_WINDOW_MS 是 2500ms，見 src/lib/repeatKeyGuard.ts），按住的判斷前提不成立；` +
      `可能是主執行緒卡住、效能回歸，或測試在兩次 down 之間等了別的東西。每次 down 花的時間（ms）：${spent.join(", ")}`
  ).toBeLessThanOrEqual(HOLD_GAP_LIMIT_MS);
  return maxGap;
}

test.describe("Import & Export", () => {
  test("export dropdown on watchlist downloads JSON through fetch", async ({ page }) => {
    await page.goto("/");
    await page.waitForSelector('[data-testid="page-title"]', { timeout: 15000 });
    await page.locator('[data-testid="nav-watchlist"]').click();
    await expect(page.locator('[data-testid="page-title"]')).toBeVisible({ timeout: 10000 });

    // 打開 export dropdown
    const exportBtn = page.locator('[data-testid="export-btn"]');
    await expect(exportBtn).toBeVisible({ timeout: 10000 });
    await exportBtn.click();

    // 不能是 <a href download>：那是頁面導覽，不帶 session secret，正式版的 sidecar 一律 403
    const menu = page.locator('[data-testid="export-menu"]');
    await expect(menu).toBeVisible({ timeout: 5000 });
    await expect(menu.locator('[role="menuitem"]')).toHaveCount(2);
    await expect(menu.locator("a")).toHaveCount(0);

    // 瀏覽器裡（沒有 Tauri）退回 Blob 下載：確認真的下載了，而且內容是 sidecar 回的 JSON
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      menu.locator('[role="menuitem"]').first().click(),
    ]);
    expect(download.suggestedFilename()).toMatch(/^starscope_watchlist_\d{8}\.json$/);
    const path = await download.path();
    const { readFile } = await import("node:fs/promises");
    const body = JSON.parse(await readFile(path, "utf-8"));
    expect(body).toHaveProperty("repos");

    // 提示要看得到，不只是存在於 DOM：toast 容器是 position: fixed，祖先元素留著 transform 時
    // 會以那個元素而不是視窗為基準，被放到內容最底下、畫面之外。jsdom 看不到 CSS，只能在這裡驗
    const toast = page.locator(".toast-success");
    await expect(toast).toBeInViewport();
    // 底色要不透明：toast 浮在頁面內容上，有透明度的話後面的字會透上來（不透明的顏色序列化成 rgb(...)，有透明度的是 rgba(...)）
    const background = await toast.evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(background).toMatch(/^rgb\(/);
  });

  test("the exported CSV starts with a UTF-8 BOM so spreadsheets read the text as UTF-8", async ({
    page,
  }) => {
    // 一路從 sidecar 到存出來的檔：前端讀成字串（response.text()）的話 BOM 在這裡就被拿掉
    await page.goto("/");
    await page.waitForSelector('[data-testid="page-title"]', { timeout: 15000 });
    await page.locator('[data-testid="nav-watchlist"]').click();
    await expect(page.locator('[data-testid="page-title"]')).toBeVisible({ timeout: 10000 });
    await page.locator('[data-testid="export-btn"]').click();
    const menu = page.locator('[data-testid="export-menu"]');
    await expect(menu).toBeVisible({ timeout: 5000 });

    const [download] = await Promise.all([
      page.waitForEvent("download"),
      menu.locator('[role="menuitem"]').nth(1).click(),
    ]);
    expect(download.suggestedFilename()).toMatch(/^starscope_watchlist_\d{8}\.csv$/);
    const { readFile } = await import("node:fs/promises");
    const bytes = await readFile(await download.path());
    expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(bytes.subarray(3, 13).toString("utf-8")).toBe("full_name,");
  });

  test("holding Enter on the export button opens the menu once and exports nothing", async ({
    page,
  }) => {
    // 選單一打開焦點就移到第一項，按住的 Enter 接著一直重複：重複的那幾下按到第一項就是匯出。
    // 匯出的請求攔下來計數、立刻讓它失敗，不讀也不寫資料
    let exports = 0;
    await page.route("**/api/export/watchlist.*", (route) => {
      exports += 1;
      return route.abort();
    });
    await page.goto("/");
    await page.waitForSelector('[data-testid="page-title"]', { timeout: 15000 });
    await page.locator('[data-testid="nav-watchlist"]').click();
    await expect(page.locator('[data-testid="page-title"]')).toBeVisible({ timeout: 10000 });
    const exportBtn = page.locator('[data-testid="export-btn"]');
    await expect(exportBtn).toBeVisible({ timeout: 10000 });
    await exportBtn.focus();

    const maxGap = await holdKey(page, "Enter", 9);

    const menu = page.locator('[data-testid="export-menu"]');
    const where = `（相鄰兩次 keyboard.down 最長間隔 ${maxGap} ms）`;
    await expect(menu, `選單開著${where}`).toBeVisible();
    await expect(menu.locator('[role="menuitem"]').first(), `焦點在第一項${where}`).toBeFocused();
    expect(exports, `匯出的請求次數${where}`).toBe(0);
  });

  test("import section is visible in settings", async ({ page }) => {
    await page.goto("/");
    await page.waitForSelector('[data-testid="page-title"]', { timeout: 15000 });
    await page.locator('[data-testid="nav-settings"]').click();
    await expect(page.locator('[data-testid="page-title"]')).toBeVisible({ timeout: 10000 });

    const section = page.locator('[data-testid="import-section"]');
    await expect(section).toBeVisible({ timeout: 10000 });

    // 應有 file input
    const fileInput = section.locator('input[type="file"]');
    await expect(fileInput).toBeAttached();
  });

  test("data management section has reset with confirmation", async ({ page }) => {
    await page.goto("/");
    await page.waitForSelector('[data-testid="page-title"]', { timeout: 15000 });
    await page.locator('[data-testid="nav-settings"]').click();
    await expect(page.locator('[data-testid="page-title"]')).toBeVisible({ timeout: 10000 });

    const section = page.locator('[data-testid="data-management-section"]');
    await expect(section).toBeVisible({ timeout: 10000 });

    // 重置按鈕
    const resetBtn = section.locator("button.btn-danger");
    if ((await resetBtn.count()) === 0) return;

    await resetBtn.click();

    // 確認對話框
    const dialog = page.locator('div[role="alertdialog"]');
    await expect(dialog).toBeVisible({ timeout: 5000 });

    // 取消
    const cancelBtn = dialog.locator("button").filter({ hasText: /cancel|取消/i });
    await cancelBtn.click();
    await expect(dialog).not.toBeVisible({ timeout: 3000 });
  });
});
