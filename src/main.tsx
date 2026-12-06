/**
 * 應用程式掛載入口，將 React 根元件渲染至 DOM。
 */

import React from "react";
import ReactDOM from "react-dom/client";
import { App } from "./App";
import { installRepeatKeyGuard } from "./lib/repeatKeyGuard";
// 全域 uncaught handler 刻意用裸 console 而非 utils/logger：
// logger 在生產環境是 no-op，這裡是最後的診斷出口，不能被吞掉。
window.onerror = (message, source, lineno, colno, error) => {
  // eslint-disable-next-line no-console
  console.error("Uncaught error:", { message, source, lineno, colno, error });
};
window.addEventListener("unhandledrejection", (event: PromiseRejectionEvent) => {
  // eslint-disable-next-line no-console
  console.error("Unhandled promise rejection:", event.reason);
});
// 整個 app 的鍵盤規則，跟 React 的生命週期無關：放在 effect 裡要等第一次 commit 才生效，StrictMode 還會多裝一次。
// 拿掉這行單元測試照樣綠（src/test/setup.ts 自己裝），守它的是 e2e/import-export.spec.ts 的
// 「holding Enter on the export button opens the menu once and exports nothing」
installRepeatKeyGuard();

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
