/**
 * 相對變化：star 增量除以期初的星數。
 *
 * 這份追蹤清單的規模從 1K 到 400K 星都有，絕對增量彼此不可比——
 * +125 對一個 62K 星的專案是雜訊，對一個 1K 星的專案是翻倍前兆。
 * 儀表板的「在動」面板、追蹤清單的排序與卡片都用這一份：各寫一份的話，改了一邊就跟其他處對不上。
 */

/**
 * @param stars 目前星數
 * @param delta 期間增量
 * @returns 相對變化的比值（0.6 = +60%）；期初不大於零、沒有星數或沒有增量時回 null
 */
export function relativeDelta(
  stars: number | null | undefined,
  delta: number | null | undefined
): number | null {
  if (stars == null || delta == null) return null;
  // 期初為 0 時「從 0 漲到 5」是無限大成長，排序會被它永遠霸佔
  const base = stars - delta;
  if (base <= 0) return null;
  return delta / base;
}
