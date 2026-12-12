/**
 * Discovery 頁面的搜尋結果容器。
 */

import { memo } from "react";
import { DiscoveryRepo } from "../../api/client";
import { DiscoveryResultCard } from "./DiscoveryResultCard";
import { GridIcon, ListIcon } from "../Icons";
import { useI18n } from "../../i18n";
import { normalizeRepoName } from "../../utils/format";
import { useIntersectionObserver } from "../../hooks/useIntersectionObserver";
import type { ViewMode } from "../../hooks/useViewMode";
import type { SearchStatus } from "../../hooks/useDiscoverySearch";
import { LoadError } from "../LoadError";
import styles from "./Discovery.module.css";

export interface WatchlistSignal {
  velocity: number | null;
  trend: number | null;
}

interface DiscoveryResultsProps {
  repos: DiscoveryRepo[];
  totalCount: number;
  hasMore: boolean;
  loading: boolean;
  /** 搜尋的讀取狀態（見 useDiscoverySearch 的 SearchStatus） */
  status: SearchStatus;
  watchlistFullNames: Set<string>;
  /** 追蹤清單的 GitHub id：本機那一列可能還是改名前的名稱，只比名稱會把它當成沒追蹤 */
  watchlistGithubIds?: Set<number>;
  /** 追蹤清單的速度與趨勢，依名稱查 */
  watchlistSignalMap?: Map<string, WatchlistSignal>;
  /** 同上，依 GitHub id 查：本機那一列可能還是改名前的名稱，先用它找，找不到才用名稱（那一列可能沒有 GitHub id） */
  watchlistSignalsByGithubId?: Map<number, WatchlistSignal>;
  onAddToWatchlist: (repo: DiscoveryRepo) => void;
  onLoadMore: () => void;
  addingRepoIds: Set<number>;
  hasSearched: boolean;
  onViewRepo?: (repo: DiscoveryRepo) => void;
  isSelectionMode?: boolean;
  selectedIds?: Set<number>;
  onToggleSelection?: (id: number) => void;
  onEnterSelectionMode?: () => void;
  onExitSelectionMode?: () => void;
  /** 當 key 變更時觸發淡入動畫（sort/filter 切換） */
  resultsKey?: string;
  viewMode?: ViewMode;
  onViewModeChange?: (mode: ViewMode) => void;
}

export const DiscoveryResults = memo(function DiscoveryResults({
  repos,
  totalCount,
  hasMore,
  loading,
  status,
  watchlistFullNames,
  watchlistGithubIds,
  watchlistSignalMap,
  watchlistSignalsByGithubId,
  onAddToWatchlist,
  onLoadMore,
  addingRepoIds,
  hasSearched,
  onViewRepo,
  isSelectionMode = false,
  selectedIds,
  onToggleSelection,
  onEnterSelectionMode,
  onExitSelectionMode,
  resultsKey,
  viewMode = "list",
  onViewModeChange,
}: DiscoveryResultsProps) {
  const { t } = useI18n();

  // Infinite scroll：sentinel 進入視窗時自動載入下一頁。載入更多失敗之後停下來，由重試鈕接手：
  // sentinel 還在畫面上的話會一直重送、一直失敗
  const { sentinelRef, isSupported: isIntersectionSupported } = useIntersectionObserver({
    onIntersect: onLoadMore,
    enabled: hasMore && !loading && !status.nextPageFailed,
  });

  // 第一頁就讀不到：說原因並給重試，重試中說明、原因與按鈕都留著（useDiscoverySearch 記住最後一次讀完時的原因）；
  // 後端的原字不上畫面。GitHub 不收這組條件時不給重試（同樣條件再搜一次、改了條件都會重新讀）
  if (hasSearched && !status.load.ready && status.load.failed) {
    return (
      <div className={styles.emptyState}>
        <LoadError
          testId="discovery-search-failed"
          message={status.failureMessage ?? ""}
          onRetry={status.canRetry ? status.load.retry : undefined}
          isRetrying={status.load.inProgress}
        />
      </div>
    );
  }

  // 初始狀態：尚未搜尋
  if (!hasSearched && repos.length === 0) {
    return (
      <div className={styles.emptyState}>
        <p>{t.discovery.empty.startSearch}</p>
      </div>
    );
  }

  // 初次搜尋的載入狀態。看讀取狀態不看 isFetching：斷線時讀取是暫停的（isFetching 為 false），
  // 只看它的話會掉到「沒有結果」
  if (!status.load.ready && !status.load.failed && status.load.inProgress) {
    return (
      <div className={styles.emptyState}>
        <p>{t.discovery.searching}</p>
      </div>
    );
  }

  // 有結果之後重讀失敗（重新連線、從別的條件換回來而已過期、同樣條件再搜一次而上次是重讀失敗）：保留結果，另外說沒有更新成功
  const refreshFailed = status.refreshFailed && (
    <LoadError
      testId="discovery-search-refresh-failed"
      message={status.failureMessage ?? ""}
      onRetry={status.load.retry}
      isRetrying={status.load.inProgress}
    />
  );

  // 搜尋後無結果
  if (hasSearched && repos.length === 0) {
    return (
      <div className={styles.emptyState}>
        {refreshFailed}
        <p>{t.discovery.empty.noResults}</p>
        <p className={styles.emptyHint}>{t.discovery.empty.tryDifferent}</p>
      </div>
    );
  }

  return (
    <div className={styles.results}>
      {refreshFailed}
      <div className={styles.resultsHeader}>
        <span
          className={styles.resultsCount}
          role="status"
          aria-live="polite"
          tabIndex={-1}
          data-focus-name="discovery-results-count"
        >
          {t.discovery.results.replace("{count}", totalCount.toLocaleString())}
        </span>
        <div className={styles.resultsHeaderActions}>
          {onViewModeChange && (
            <div className={styles.viewModeToggle}>
              <button
                type="button"
                className={`${styles.viewModeButton} ${viewMode === "list" ? styles.viewModeActive : ""}`}
                onClick={() => onViewModeChange("list")}
                aria-label={t.discovery.viewMode.list}
                title={t.discovery.viewMode.list}
                aria-pressed={viewMode === "list"}
              >
                <ListIcon size={16} />
              </button>
              <button
                type="button"
                className={`${styles.viewModeButton} ${viewMode === "grid" ? styles.viewModeActive : ""}`}
                onClick={() => onViewModeChange("grid")}
                aria-label={t.discovery.viewMode.grid}
                title={t.discovery.viewMode.grid}
                aria-pressed={viewMode === "grid"}
              >
                <GridIcon size={16} />
              </button>
            </div>
          )}
          {repos.length > 0 && onEnterSelectionMode && onExitSelectionMode && (
            <button
              type="button"
              className={styles.selectionToggle}
              onClick={isSelectionMode ? onExitSelectionMode : onEnterSelectionMode}
            >
              {isSelectionMode ? t.discovery.batchAdd.cancel : t.discovery.batchAdd.select}
            </button>
          )}
        </div>
      </div>

      <div
        key={resultsKey ?? "results"}
        className={`${styles.resultsList} ${viewMode === "grid" ? styles.resultsGrid : ""} animated-page`}
      >
        {repos.map((repo) => (
          <DiscoveryResultCard
            key={repo.id}
            repo={repo}
            isInWatchlist={
              watchlistFullNames.has(normalizeRepoName(repo.full_name)) ||
              (watchlistGithubIds?.has(repo.id) ?? false)
            }
            onAddToWatchlist={onAddToWatchlist}
            isAdding={addingRepoIds.has(repo.id)}
            signal={
              watchlistSignalsByGithubId?.get(repo.id) ??
              watchlistSignalMap?.get(normalizeRepoName(repo.full_name))
            }
            onView={onViewRepo}
            isSelectionMode={isSelectionMode}
            isSelected={selectedIds?.has(repo.id) ?? false}
            onToggleSelection={onToggleSelection}
            compact={viewMode === "grid"}
          />
        ))}
        {/* 載入更多失敗：已載入的留著，說明並給重試（「載入更多」不能直接消失，那樣看起來像已經列完）。
            放在清單裡、緊接最後一筆：重試成功時新的結果插在它原本的位置，焦點救援往後找就落在新的第一筆，
            那裡接在畫面上舊結果的下面，不必捲動，報讀軟體也不會跳過整頁新內容 */}
        {status.nextPageFailed && (
          <div className={styles.loadMoreWrapper}>
            <LoadError
              testId="discovery-load-more-failed"
              message={status.failureMessage ?? ""}
              onRetry={status.canRetry ? status.retryNextPage : undefined}
              isRetrying={status.nextPageInProgress}
            />
          </div>
        )}
      </div>

      {!status.nextPageFailed &&
        hasMore &&
        (isIntersectionSupported ? (
          <div ref={sentinelRef} className={styles.infiniteScrollSentinel}>
            {loading && <div className={styles.spinner} />}
          </div>
        ) : (
          <div className={styles.loadMoreWrapper}>
            {/* 讀取中用 aria-disabled、不用 disabled：按下載入更多之後焦點在它上面，停用的話焦點會掉到 body */}
            <button
              className={styles.loadMoreButton}
              onClick={loading ? undefined : onLoadMore}
              aria-disabled={loading}
            >
              {loading ? t.discovery.searching : t.discovery.loadMore}
            </button>
          </div>
        ))}
    </div>
  );
});
