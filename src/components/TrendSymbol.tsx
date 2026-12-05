/**
 * 趨勢方向符號（↑ → ↓），帶報讀名稱。
 * 符號本身就是資訊、旁邊沒有文字說方向：不給名稱的話報讀軟體只會念箭頭的字元名。
 */

import { useI18n } from "../i18n";
import { TREND_ARROWS } from "../constants/trends";

type TrendDirection = "up" | "stable" | "down";

// 1／0／-1 以外的值畫持平的箭頭，名稱也說持平：看到的符號和念出來的方向不能互相矛盾
function directionOf(trend: number): TrendDirection {
  if (trend === 1) return "up";
  if (trend === -1) return "down";
  return "stable";
}

const ARROWS: Record<TrendDirection, string> = {
  up: TREND_ARROWS[1],
  stable: TREND_ARROWS[0],
  down: TREND_ARROWS[-1],
};

export function TrendSymbol({ trend }: { trend: number }) {
  const { t } = useI18n();
  const direction = directionOf(trend);
  return (
    <span role="img" aria-label={t.compare.trendLabels[direction]}>
      {ARROWS[direction]}
    </span>
  );
}
