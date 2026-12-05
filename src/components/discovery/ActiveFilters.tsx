/**
 * 顯示目前啟用的篩選條件，含移除按鈕。
 */

import type { ReactNode } from "react";
import { useI18n } from "../../i18n";
import styles from "./Discovery.module.css";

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
  return (
    <span className={styles.activeFilterTag}>
      {label}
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
    <div className={styles.activeFilters}>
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
