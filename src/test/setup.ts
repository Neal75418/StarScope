import "@testing-library/jest-dom/vitest";
import { afterAll, afterEach, vi } from "vitest";
import * as React from "react";
import { installRepeatKeyGuard, resetRepeatKeyGuardForTests } from "../lib/repeatKeyGuard";
import { resetFocusRescueForTests } from "../lib/focusRescue";

// 跟 main.tsx 同一個入口：元件測試裡按住按鍵的結果要跟正式環境一樣（main.tsx 不會被測試載入）。
// 每個測試檔有自己的 jsdom 與模組，各裝一次
installRepeatKeyGuard();
// fireEvent.keyDown 只送 keydown、不送 keyup：不清的話，上一條測試按過的 Enter 會讓下一條的第一下被當成重複。
// 焦點救援的還焦點目標與計畫是模組層級的，同一個檔案裡的測試共用
afterEach(() => {
  resetRepeatKeyGuardForTests();
  resetFocusRescueForTests();
});

// 測試一律不打真的網路：開發時 127.0.0.1:8008 上跑著真的 sidecar（開發模式不驗 session secret），
// 連線狀態那支會拿真的 token 打 GitHub、token 失效時還會刪掉它。沒有 mock 的 fetch 在這裡擋下並記下來，
// 回傳跟 sidecar 沒開時一樣的連線失敗；jsdom 的 XMLHttpRequest、WebSocket 也會真的連線，一建立就丟錯並記下來。
// 換的是測試的全域：iframe 的 contentWindow 與 jsdom 執行的 <script> 用 jsdom 自己的 window，擋不到。
// 這條測試結束時（afterEach）有記錄就紅；最後一條測試結束後、這個檔的 hook 跑完之前同步發出的，由 afterAll
// 讓整個檔紅。用計時器延到檔案結束之後才發的不會被記到，但擋板不還原，照樣擋下、不會送出。
// 直接寫 globalThis、不用 vi.stubGlobal：測試檔自己 stubGlobal 後的 vi.unstubAllGlobals() 會還原成這一個，
// 不會還原成真的 fetch。也刻意不還原：effect 裡用計時器延後才發的請求在測試結束之後才呼叫 fetch，
// 還原了就漏到真的網路。所以延後的請求可能記在下一條測試頭上，訊息帶 URL 好找來源
const unmockedRequests: string[] = [];
const blockedFetch: typeof fetch = (input, init) => {
  const request = input instanceof Request ? input : null;
  unmockedRequests.push(
    `${init?.method ?? request?.method ?? "GET"} ${request?.url ?? String(input)}`
  );
  return Promise.reject(new TypeError("fetch failed"));
};
function blockedConstructor(name: string) {
  return function (url?: string | URL): never {
    unmockedRequests.push(url === undefined ? name : `${name} ${String(url)}`);
    throw new TypeError(`${name} is blocked in tests`);
  };
}
for (const [name, value] of [
  ["fetch", blockedFetch],
  ["XMLHttpRequest", blockedConstructor("XMLHttpRequest")],
  ["WebSocket", blockedConstructor("WebSocket")],
] as const) {
  Object.defineProperty(globalThis, name, {
    value,
    writable: true,
    configurable: true,
    enumerable: true,
  });
}
function failOnUnmockedRequest(when: string): void {
  if (unmockedRequests.length === 0) return;
  const calls = unmockedRequests.splice(0);
  throw new Error(`${when}發出了沒有 mock 的網路請求（已擋下、沒有送出）：\n${calls.join("\n")}`);
}
afterEach(() => failOnUnmockedRequest("這條測試（或前一條測試延後發出的請求）"));
afterAll(() => failOnUnmockedRequest("這個檔的最後一條測試結束後"));

// jsdom 沒有版面，window.scrollTo 只會印「Not implemented」；App 一掛上、每次換頁都會呼叫。換成不做事的，
// 要看有沒有呼叫的測試自己 vi.spyOn(window, "scrollTo")
window.scrollTo = () => {};

// Global i18n mock using actual English translations.
// Individual tests can override with their own vi.mock if needed.
vi.mock("../i18n", async () => {
  const { createI18nMock } = await import("./mockI18n");
  return createI18nMock(vi.fn());
});

// Mock react-window for testing - renders all items without virtualization.
// 必須把 rowProps 展開給 row（真實 react-window 就是這樣傳資料的）：
// 少了它，改用 rowProps 傳資料的列表在測試裡會拿到 undefined，
// 而且會讓「rowComponent 引用穩定性」這類回歸完全測不出來
// （見 RepoListRowStability.test.tsx，那條測試刻意不用這個 mock）。
vi.mock("react-window", async (importOriginal) => {
  return {
    // 只換掉 List：useDynamicRowHeight 等其他匯出照用真的
    ...(await importOriginal<typeof import("react-window")>()),
    List: ({
      rowComponent: RowComponent,
      rowCount,
      rowProps,
      rowKey,
    }: {
      rowComponent: React.ComponentType<Record<string, unknown>>;
      rowCount: number;
      rowProps?: Record<string, unknown>;
      rowKey?: (index: number, data: Record<string, unknown>) => React.Key;
    }) => {
      return React.createElement(
        "div",
        { "data-testid": "virtual-list" },
        Array.from({ length: rowCount }, (_, index) =>
          React.createElement(RowComponent, {
            // 跟正式環境一樣：有給 rowKey 就照它（react-window 預設才是 index）
            key: rowKey ? rowKey(index, rowProps ?? {}) : index,
            ...(rowProps ?? {}),
            index,
            style: {},
            ariaAttributes: {
              "aria-posinset": index + 1,
              "aria-setsize": rowCount,
              role: "listitem",
            },
          })
        )
      );
    },
  };
});

// Mock react-virtualized-auto-sizer for testing - provides fixed dimensions
vi.mock("react-virtualized-auto-sizer", () => ({
  AutoSizer: ({
    renderProp,
  }: {
    renderProp: (size: { height: number; width: number }) => React.ReactNode;
  }) => {
    return renderProp({ height: 600, width: 800 });
  },
}));
