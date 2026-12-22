/**
 * 儀表板橫向長條圖共用的最小高度。
 *
 * 增長速度分佈與語言分佈並排在同一個 grid 列裡，兩邊的最小高度用同一份算法（每列資料算一樣高、同一個下限）；
 * 兩邊各留一份的話，改了一邊另一邊不會跟著改。只管最小高度：並排時矮的那張會被拉高（見 App.css 的
 * .dashboard-section--chart），長條粗細的上限（maxBarSize）也在各自的圖裡設，實際的列距與粗細仍可能不同。
 */

/** 每一列（一個語言 / 一個速度分組）佔的高度 */
const ROW_HEIGHT = 26;

/** 座標軸刻度那一列的高度 */
const AXIS_HEIGHT = 24;

/** 資料很少時的下限，避免只有一兩列時圖表被壓扁 */
const MIN_HEIGHT = 120;

export function barChartMinHeight(rowCount: number): number {
  return Math.max(MIN_HEIGHT, rowCount * ROW_HEIGHT + AXIS_HEIGHT);
}
