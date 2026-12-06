/**
 * e2e 的鍵盤操作 helper。
 */

import { expect, type Page } from "@playwright/test";

/**
 * 相鄰兩次 keyboard.down 開始送的最長間隔。app 判斷「按住不放的重複」是同一個鍵沒放開、距上一下不超過
 * HELD_WINDOW_MS（src/lib/repeatKeyGuard.ts，2500ms），
 * 超過就當成新的一下：量到的間隔超過這個值時，按住的結果不能拿來判斷
 */
const HOLD_GAP_LIMIT_MS = 2000;

/** WebKit 預設只有文字欄位吃 Tab，要用 Option+Tab 才會走到按鈕（同 skip-link.spec.ts） */
export const tabKey = (browserName: string) => (browserName === "webkit" ? "Alt+Tab" : "Tab");

/**
 * 模擬按住不放：連送 presses 次 keydown、中間沒有 keyup，最後放開。兩次 down 之間只等固定的一小段（像鍵盤的自動重複），
 * 不等任何條件：await 會重試的東西會把間隔拉長，被當成真的再按一次
 */
export async function holdKey(page: Page, key: string, presses: number) {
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
