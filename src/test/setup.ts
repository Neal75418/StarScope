import "@testing-library/jest-dom/vitest";
import { afterEach, vi } from "vitest";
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
