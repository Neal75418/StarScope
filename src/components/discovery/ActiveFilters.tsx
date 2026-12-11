/**
 * 顯示目前啟用的篩選條件，含移除按鈕。
 */

import { useId } from "react";
import type { ReactNode } from "react";
import { useI18n } from "../../i18n";
import { focusRescueRef } from "../../lib/focusRescue";
import styles from "./Discovery.module.css";

// 拿掉一個條件之後那個標籤消失：落到下一個（沒有就上一個）標籤本身，不落在別的 ×（Enter 會再拿掉一個）；
// 沒有別的標籤時落到頁首
const tagRef = focusRescueRef({ to: ["row", "page"] });
// 「清除全部」之後條件列與搜尋結果都換成推薦，結果數也不在了：落到頁首
const activeFiltersRef = focusRescueRef({ to: ["page"] });

function FilterTag({
  label,
  onRemove,
  filterType,
}: {
  label: ReactNode;
  onRemove: () => void;
  filterType: string;
}) {
  const { t } = useI18n();
  const labelId = useId();
  return (
    // 落點：span 要有 role 才能有名稱，名稱是標籤上的條件
    <span
      className={styles.activeFilterTag}
      ref={tagRef}
      data-focus-row="filter"
      role="group"
      tabIndex={-1}
      aria-labelledby={labelId}
    >
      <span id={labelId}>{label}</span>
      <button
        className={styles.removeFilterBtn}
        onClick={onRemove}
        aria-label={t.discovery.removeFilter.replace(
          "{type}",
          (t.discovery.filterTypes as Record<string, string>)?.[filterType] ?? filterType
        )}
      >
        ×
      </button>
    </span>
  );
}

interface ActiveFiltersProps {
  keyword?: string;
  period?: string;
  language?: string;
  topic?: string;
  minStars?: number;
  maxStars?: number;
  license?: string;
  hideArchived?: boolean;
  onRemoveKeyword: () => void;
  onRemovePeriod: () => void;
  onRemoveLanguage: () => void;
  onRemoveTopic: () => void;
  onRemoveMinStars: () => void;
  onRemoveMaxStars: () => void;
  onRemoveLicense: () => void;
  onRemoveHideArchived: () => void;
  onClearAll: () => void;
}

export function ActiveFilters({
  keyword,
  period,
  language,
  topic,
  minStars,
  maxStars,
  license,
  hideArchived,
  onRemoveKeyword,
  onRemovePeriod,
  onRemoveLanguage,
  onRemoveTopic,
  onRemoveMinStars,
  onRemoveMaxStars,
  onRemoveLicense,
  onRemoveHideArchived,
  onClearAll,
}: ActiveFiltersProps) {
  const { t } = useI18n();

  const hasAny =
    keyword || period || language || topic || minStars || maxStars || license || hideArchived;
  if (!hasAny) {
    return null;
  }

  // 星數標籤：範圍、僅最小值、或僅最大值。★ 不念，報讀念 t.repo.stars（同推薦卡片）。
  // 包一層 span：標籤是 inline-flex＋gap，拆成各自的 flex item 的話，★ 與數字之間會變成 gap 的寬度
  const starsTag = (text: string): ReactNode => (
    <span>
      <span aria-hidden="true">★</span>
      <span className="sr-only">{t.repo.stars}</span> {text}
    </span>
  );
  const starLabel =
    minStars && maxStars
      ? starsTag(`${minStars.toLocaleString()} - ${maxStars.toLocaleString()}`)
      : minStars
        ? starsTag(`≥ ${minStars.toLocaleString()}`)
        : null;
  const maxStarLabel = !minStars && maxStars ? starsTag(`≤ ${maxStars.toLocaleString()}`) : null;

  return (
    <div className={styles.activeFilters} ref={activeFiltersRef}>
      <span className={styles.activeFiltersLabel}>{t.discovery.currentFilters}</span>
      <div className={styles.activeFilterTags}>
        {keyword && (
          <FilterTag label={`"${keyword}"`} onRemove={onRemoveKeyword} filterType="keyword" />
        )}
        {period && <FilterTag label={period} onRemove={onRemovePeriod} filterType="period" />}
        {language && (
          <FilterTag label={language} onRemove={onRemoveLanguage} filterType="language" />
        )}
        {license && (
          <FilterTag
            label={license.toUpperCase()}
            onRemove={onRemoveLicense}
            filterType="license"
          />
        )}
        {topic && <FilterTag label={`#${topic}`} onRemove={onRemoveTopic} filterType="topic" />}
        {starLabel && (
          <FilterTag label={starLabel} onRemove={onRemoveMinStars} filterType="min stars" />
        )}
        {maxStarLabel && (
          <FilterTag label={maxStarLabel} onRemove={onRemoveMaxStars} filterType="max stars" />
        )}
        {hideArchived && (
          <FilterTag
            label={t.discovery.filters.hideArchived}
            onRemove={onRemoveHideArchived}
            filterType="hide archived"
          />
        )}
        <button className={styles.clearAllBtn} onClick={onClearAll}>
          {t.discovery.clearAll}
        </button>
      </div>
    </div>
  );
}
