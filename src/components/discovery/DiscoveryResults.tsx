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
  /** 條件換了、搜尋還沒送出：repos 與 status 都還是上一組條件的（見 useDiscovery） */
  searchPending: boolean;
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
  searchPending,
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

  // 還沒送出時，上一組條件的結果先留著；上一組沒有結果或讀不到的話不能留著那句，那說的不是新的條件
  const waitingToSearch = searchPending && repos.length === 0;

  // 第一頁就讀不到：說原因並給重試，重試中說明、原因與按鈕都留著（useDiscoverySearch 記住最後一次讀完時的原因）；
  // 後端的原字不上畫面。GitHub 不收這組條件時不給重試（同樣條件再搜一次、改了條件都會重新讀）
  if (hasSearched && !waitingToSearch && !status.load.ready && status.load.failed) {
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

  if (!hasSearched && repos.length === 0) {
    return (
      <div className={styles.emptyState}>
        <p>{t.discovery.empty.startSearch}</p>
      </div>
    );
  }

  // 這組條件還沒送出，或還沒讀到結果（第一次搜尋、換了條件、斷線時暫停；讀不到的在上面就說了）
  if (waitingToSearch || !status.load.ready) {
    return (
      <div className={styles.emptyState}>
        <p>{t.discovery.searching}</p>
      </div>
    );
  }

  // 有結果之後重讀失敗：保留結果，另外說沒有更新成功。例如重新連線時、換回一組結果已經過期的條件時、
  // 上次重讀失敗後用同樣條件再搜時
  const refreshFailed = status.refreshFailed && (
    <LoadError
      testId="discovery-search-refresh-failed"
      message={status.failureMessage ?? ""}
      onRetry={status.load.retry}
      isRetrying={status.load.inProgress}
    />
  );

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
            放在清單裡、緊接最後一筆：重試成功時新的結果插在它原本的位置，焦點救援往後找，焦點就移到新的第一筆，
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
            {/* 讀取中用 aria-disabled、不用 disabled（理由見 useInFlight） */}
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
