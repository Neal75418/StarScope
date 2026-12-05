/**
 * 趨勢箭頭元件，顯示方向指示。
 * 箭頭旁邊沒有文字說方向（趨勢欄、卡片的趨勢那格），所以有方向的三種帶報讀名稱；沒有資料的「—」不念。
 */

import { useI18n } from "../i18n";

interface TrendArrowProps {
  trend: number | null; // -1, 0, 1
  size?: "sm" | "md" | "lg";
}

export function TrendArrow({ trend, size = "md" }: TrendArrowProps) {
  const { t } = useI18n();
  const sizeClass = `trend-arrow-${size}`;

  if (trend === null) {
    return (
      <span className={`${sizeClass} trend-arrow-neutral`} aria-hidden="true">
        —
      </span>
    );
  }

  if (trend > 0) {
    return (
      <span
        className={`${sizeClass} trend-arrow-up`}
        role="img"
        aria-label={t.compare.trendLabels.up}
      >
        ↑
      </span>
    );
  }

  if (trend < 0) {
    return (
      <span
        className={`${sizeClass} trend-arrow-down`}
        role="img"
        aria-label={t.compare.trendLabels.down}
      >
        ↓
      </span>
    );
  }

  return (
    <span
      className={`${sizeClass} trend-arrow-neutral`}
      role="img"
      aria-label={t.compare.trendLabels.stable}
    >
      →
    </span>
  );
}
