/**
 * 追蹤清單的工具列：搜尋、新增、全部重新整理、重算相似度、匯出、檢視切換、多選與排序。
 */

import { useState, useRef, useEffect, useCallback } from "react";
import type { RefObject } from "react";
import { useI18n, interpolate } from "../../i18n";
import type { WatchlistSortKey, SortDirection } from "../../hooks/useWatchlistSort";
import type { ViewMode } from "../../hooks/useViewMode";
import { GridIcon, ListIcon } from "../../components/Icons";
import { ExportDropdown } from "./ExportDropdown";
import { focusRescueRef } from "../../lib/focusRescue";

// 「多選」換成選取控制列：焦點移到「已選 0 項」，報讀念出來就知道進了選取模式。不移到「全選」：再按一下 Enter 就全選了
const enterSelectionRescueRef = focusRescueRef({ to: ["@selection-count"] });
// 「取消」之後控制列換回「多選」：焦點移到它
const exitSelectionRescueRef = focusRescueRef({ to: ["@selection-enter"] });

interface ToolbarProps {
  onAddRepo: () => void;
  onRefreshAll: () => void;
  onRecalculateAll: () => void;
  isRefreshing: boolean;
  isRecalculating: boolean;
  selectedCategoryId: number | null;
  displayedCount: number;
  totalCount: number;
  searchQuery: string;
  onSearchChange: (query: string) => void;
  sortKey: WatchlistSortKey;
  sortDirection: SortDirection;
  onSortChange: (key: WatchlistSortKey) => void;
  viewMode: ViewMode;
  onViewModeChange: (mode: ViewMode) => void;
  searchInputRef?: RefObject<HTMLInputElement | null>;
  isSelectionMode?: boolean;
  onEnterSelectionMode?: () => void;
  onExitSelectionMode?: () => void;
  onSelectAll?: () => void;
  selectedCount?: number;
  /** 目前每一筆都沒有值的排序鍵。按了等於沒有排序，所以停用 */
  emptySortKeys?: WatchlistSortKey[];
  onExportSaved: (message: string) => void;
  onExportFailed: (message: string) => void;
}

const SORT_OPTIONS: WatchlistSortKey[] = [
  "added_at",
  "stars",
  "velocity",
  "stars_delta_7d",
  "relative_7d",
  "acceleration",
  "full_name",
];

export function Toolbar({
  onAddRepo,
  onRefreshAll,
  onRecalculateAll,
  isRefreshing,
  isRecalculating,
  selectedCategoryId,
  displayedCount,
  totalCount,
  searchQuery,
  onSearchChange,
  sortKey,
  sortDirection,
  onSortChange,
  viewMode,
  onViewModeChange,
  searchInputRef,
  isSelectionMode,
  onEnterSelectionMode,
  onExitSelectionMode,
  onSelectAll,
  selectedCount,
  emptySortKeys,
  onExportSaved,
  onExportFailed,
}: ToolbarProps) {
  const { t } = useI18n();
  const [localQuery, setLocalQuery] = useState(searchQuery);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  // 同步外部 searchQuery 變更（例如清除篩選時）
  useEffect(() => {
    setLocalQuery(searchQuery);
  }, [searchQuery]);

  const handleSearchChange = useCallback(
    (value: string) => {
      setLocalQuery(value);
      clearTimeout(debounceRef.current);
      debounceRef.current = setTimeout(() => onSearchChange(value), 300);
    },
    [onSearchChange]
  );

  useEffect(() => () => clearTimeout(debounceRef.current), []);

  const sortLabels = t.watchlist.sort;

  return (
    <div className="toolbar">
      <div className="toolbar-row">
        <div className="toolbar-search" role="search">
          <input
            ref={searchInputRef}
            type="text"
            placeholder={t.watchlist.searchPlaceholder}
            value={localQuery}
            onChange={(e) => handleSearchChange(e.target.value)}
            className="search-input"
            data-testid="watchlist-search"
            aria-label={t.watchlist.searchPlaceholder}
          />
        </div>
        <button
          data-testid="add-repo-btn"
          onClick={onAddRepo}
          className="btn btn-primary"
          aria-label={t.watchlist.addRepo}
        >
          + {t.watchlist.addRepo}
        </button>
        {/* 處理中用 aria-disabled、不用 disabled（理由見 useInFlight），再按不做事。
            清單是空的時用 disabled：按這兩顆不會讓清單變空，不會因為按了就被停用、弄丟焦點 */}
        <button
          data-testid="refresh-all-btn"
          onClick={isRefreshing ? undefined : onRefreshAll}
          aria-disabled={isRefreshing}
          disabled={totalCount === 0}
          className="btn"
          aria-label={t.watchlist.refreshAll}
        >
          {isRefreshing ? t.watchlist.refreshing : t.watchlist.refreshAll}
        </button>
        <button
          onClick={isRecalculating ? undefined : onRecalculateAll}
          aria-disabled={isRecalculating}
          disabled={totalCount === 0}
          className="btn"
          title={t.watchlist.recalculateAll}
          aria-label={t.watchlist.recalculateAll}
        >
          {isRecalculating ? t.watchlist.recalculating : t.watchlist.recalculateAll}
        </button>
        <ExportDropdown onSaved={onExportSaved} onFailed={onExportFailed} />
        <div className="view-mode-toggle" data-testid="view-mode-toggle">
          <button
            type="button"
            className={`view-mode-btn${viewMode === "list" ? " active" : ""}`}
            onClick={() => onViewModeChange("list")}
            aria-label={t.watchlist.viewMode.list}
            title={t.watchlist.viewMode.list}
            aria-pressed={viewMode === "list"}
          >
            <ListIcon size={16} />
          </button>
          <button
            type="button"
            className={`view-mode-btn${viewMode === "grid" ? " active" : ""}`}
            onClick={() => onViewModeChange("grid")}
            aria-label={t.watchlist.viewMode.grid}
            title={t.watchlist.viewMode.grid}
            aria-pressed={viewMode === "grid"}
          >
            <GridIcon size={16} />
          </button>
        </div>
        {isSelectionMode ? (
          <div className="selection-controls" data-testid="selection-controls">
            <button className="btn btn-sm" onClick={onSelectAll} data-testid="select-all-btn">
              {t.watchlist.batch.selectAll}
            </button>
            <span className="selection-count" tabIndex={-1} data-focus-name="selection-count">
              {interpolate(t.watchlist.batch.selected, { count: selectedCount ?? 0 })}
            </span>
            <button
              ref={exitSelectionRescueRef}
              className="btn btn-sm"
              onClick={onExitSelectionMode}
              data-testid="cancel-selection-btn"
            >
              {t.watchlist.batch.cancel}
            </button>
          </div>
        ) : (
          <button
            ref={enterSelectionRescueRef}
            className="btn btn-sm"
            onClick={onEnterSelectionMode}
            data-testid="enter-selection-btn"
            data-focus-name="selection-enter"
            title={t.watchlist.batch.select}
          >
            {t.watchlist.batch.select}
          </button>
        )}
        {(selectedCategoryId || searchQuery) && (
          <span className="filter-indicator">
            {interpolate(t.watchlist.showing, {
              count: displayedCount,
              total: totalCount,
            })}
          </span>
        )}
      </div>

      <div className="toolbar-sort-row" data-testid="sort-tabs">
        <span className="sort-label">{t.watchlist.sort.label}</span>
        <div className="sort-tabs" role="toolbar" aria-label={t.watchlist.sort.label}>
          {SORT_OPTIONS.map((key) => {
            // 每一筆都沒值的鍵按了等於沒有排序（變回新加入的在前，升序降序都一樣），但按鈕會亮起方向箭頭，
            // 看起來像生效了：停用並說明原因（什麼時候會這樣見 findEmptySortKeys）
            const empty = emptySortKeys?.includes(key) ?? false;
            return (
              <button
                key={key}
                type="button"
                className={`sort-tab${sortKey === key ? " active" : ""}`}
                onClick={() => onSortChange(key)}
                data-testid={`sort-tab-${key}`}
                aria-pressed={sortKey === key}
                disabled={empty}
                title={empty ? sortLabels.notEnoughData : undefined}
              >
                {sortLabels[key]}
                {/* 空白放在 img 外面：img 的名稱只取 aria-label，放在裡面的空白不算進按鈕名稱（Chromium 會自己補空白，測試算名稱用的 dom-accessibility-api 不會） */}
                {sortKey === key && (
                  <>
                    {" "}
                    <span
                      className="sort-direction"
                      role="img"
                      aria-label={
                        sortDirection === "asc"
                          ? t.watchlist.sort.ascending
                          : t.watchlist.sort.descending
                      }
                    >
                      {sortDirection === "asc" ? "↑" : "↓"}
                    </span>
                  </>
                )}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
