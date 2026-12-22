/**
 * 頁首標題（h1）。也是焦點救援的頁面落點：頁面上拿著焦點的東西被移除、附近又沒有別的落點時，焦點落到這裡。
 * 它在 App 的 `<main data-focus-region>` 底下、沒有別的區塊包住，所以也是 main 的區塊落點：換到已經載入過的別頁時，
 * 焦點若還在舊頁裡、用預設落點的標記元素上（例如分類、警報規則、封存列），會落到新頁的標題。
 * 換頁與整頁換掉（錯誤畫面重試成功）時，新頁的標題掛上時接手（見 requestPageLanding）：第一次造訪的頁面要先載入，標題晚很多才出現。
 */
import type { ReactNode } from "react";
import { focusRescueRef, lost, takePendingPageLanding } from "../lib/focusRescue";

// 同一頁有好幾個版面各帶一個標題（Dashboard 的載入中、空狀態與內容）：換版面時焦點若在舊標題上，交給新的
const rescueRef = focusRescueRef({ to: ["page"] });

/** 頁面標題的 ref。app 發生錯誤的畫面佔著整頁的位置，它的標題也用這個（ErrorBoundary） */
export function pageTitleRef(el: HTMLHeadingElement | null) {
  // 焦點還在別處（例如用鍵盤按的導覽鈕還在）就不動，只把等著的取走。
  // focus 不加 preventScroll，要讓瀏覽器捲到看得到標題的地方：換頁時 App 會捲回頂端，但從說明資料引擎狀況的整頁畫面
  // （App 的 SidecarUnavailable）恢復時沒有換頁，不會捲；使用者在那個畫面上捲動過的話，標題可能在固定的頂部列底下
  // （頂部列的高度由 App.css 的 scroll-margin-top 留出來）
  if (el && takePendingPageLanding() && lost()) el.focus();
  return rescueRef(el);
}

export function PageTitle({ children }: { children: ReactNode }) {
  return (
    <h1 ref={pageTitleRef} tabIndex={-1} data-focus-landing="page" data-testid="page-title">
      {children}
    </h1>
  );
}
