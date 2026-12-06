/**
 * Repo 卡片標題列，含名稱、語言與操作按鈕。
 */

import { memo } from "react";
import type { MouseEvent as ReactMouseEvent } from "react";
import { safeOpenUrl } from "../../utils/url";
import type { RepoWithSignals } from "../../api/client";
import { LinkExternalIcon } from "../Icons";
import { useI18n, interpolate } from "../../i18n";

export interface RepoCardHeaderProps {
  repo: RepoWithSignals;
  showChart: boolean;
  isLoading?: boolean;
  selectedCategoryId?: number | null;
  activeSignalCount?: number;
  onToggleChart: () => void;
  onFetch: () => void;
  onRemove: () => void;
  onRemoveFromCategory?: () => void;
  /** 選取模式：名稱前面多一個勾選框 */
  selectable?: boolean;
  selected?: boolean;
  onToggleSelected?: () => void;
}

export const RepoCardHeader = memo(function RepoCardHeader({
  repo,
  showChart,
  isLoading,
  selectedCategoryId,
  activeSignalCount = 0,
  onToggleChart,
  onFetch,
  onRemove,
  onRemoveFromCategory,
  selectable = false,
  selected = false,
  onToggleSelected,
}: RepoCardHeaderProps) {
  const { t } = useI18n();

  const handleLinkClick = async (e: ReactMouseEvent<HTMLAnchorElement>) => {
    e.preventDefault();
    await safeOpenUrl(repo.url);
  };

  const nameLink = (
    <a href={repo.url} onClick={handleLinkClick} className="repo-name">
      {repo.full_name}
      <LinkExternalIcon size={14} />
    </a>
  );

  return (
    <div className="repo-header">
      <div className="repo-info">
        {selectable ? (
          // 勾選框和名稱包在一起：.repo-info 會換行，分開放的話，窄卡片上勾選框會自己留在上一行
          <span className="repo-select-and-name">
            <input
              type="checkbox"
              className="repo-card-checkbox"
              aria-label={interpolate(t.common.selectItem, { name: repo.full_name })}
              checked={selected}
              onChange={onToggleSelected}
              data-testid={`repo-select-${repo.id}`}
            />
            {nameLink}
          </span>
        ) : (
          nameLink
        )}
        {activeSignalCount > 0 && (
          <span className="signal-badge">
            {/* 報讀只念 sr-only 這句（title 報讀軟體不一定念）：title 掛在藏起來的那段，滑鼠停上去照樣有提示，也不會被當說明再念一次 */}
            <span
              aria-hidden="true"
              title={interpolate(t.repo.activeSignals, { count: activeSignalCount })}
            >
              ⚡ {activeSignalCount}
            </span>
            <span className="sr-only">
              {interpolate(t.repo.activeSignals, { count: activeSignalCount })}
            </span>
          </span>
        )}
      </div>
      <div className="repo-actions">
        <button
          onClick={onToggleChart}
          className={`btn btn-sm ${showChart ? "active" : ""}`}
          title={showChart ? t.repo.hideChart : t.repo.showChart}
          aria-label={showChart ? t.repo.hideChart : t.repo.showChart}
        >
          {showChart ? t.repo.hide : t.repo.chart}
        </button>
        {/* 重新整理中用 aria-disabled、不用 disabled：按下之後焦點在它上面，停用的話焦點會掉到 body。
            後面兩顆移除鈕維持 disabled：只有這顆會開始重新整理，那時焦點不在它們上面 */}
        <button
          onClick={isLoading ? undefined : onFetch}
          aria-disabled={isLoading}
          className="btn btn-sm"
          title={t.repo.refresh}
          aria-label={t.repo.refresh}
        >
          {t.repo.refresh}
        </button>
        {selectedCategoryId && onRemoveFromCategory && (
          <button
            onClick={onRemoveFromCategory}
            disabled={isLoading}
            className="btn btn-sm btn-warning"
            title={t.repo.removeFromCategory}
            aria-label={t.repo.removeFromCategory}
          >
            {t.repo.removeFromCategory}
          </button>
        )}
        <button
          onClick={onRemove}
          disabled={isLoading}
          className="btn btn-sm btn-danger"
          data-focus-key="remove"
          title={t.repo.remove}
          aria-label={t.repo.remove}
        >
          {t.repo.remove}
        </button>
      </div>
    </div>
  );
});
