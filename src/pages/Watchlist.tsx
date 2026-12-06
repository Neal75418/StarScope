/**
 * Watchlist 頁面，顯示所有追蹤中的 repo。
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { AddRepoDialog } from "../components/AddRepoDialog";
import { CategorySidebar } from "../components/CategorySidebar";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { AnimatedPage } from "../components/motion";
import { PageTitle } from "../components/PageTitle";
import { useI18n, interpolate } from "../i18n";
import { useWatchlistState, useWatchlistActions } from "../contexts/WatchlistContext";
import { useNavigation } from "../contexts/NavigationContext";
import {
  useSortedFilteredRepos,
  useLoadingRepo,
  useIsRefreshing,
  useIsRecalculating,
  useIsInitializing,
  findEmptySortKeys,
} from "../hooks/selectors/useWatchlistSelectors";
import { useCategoryOperations } from "../hooks/useCategoryOperations";
import { useCategoryTree } from "../hooks/useCategoryTree";
import { useWatchlistSort } from "../hooks/useWatchlistSort";
import { useViewMode } from "../hooks/useViewMode";
import { useWindowedBatchRepoData } from "../hooks/useWindowedBatchRepoData";
import { useReposQuery } from "../hooks/useReposQuery";
import { useSelectionMode } from "../hooks/useSelectionMode";
import { useWatchlistBatchActions } from "../hooks/useWatchlistBatchActions";
import { STORAGE_KEYS } from "../constants/storage";
import { LoadingState } from "./watchlist/LoadingState";
import { ConnectionError } from "./watchlist/ConnectionError";
import { ErrorBannerSlot } from "./watchlist/ErrorBanner";
import { LoadError } from "../components/LoadError";
import { Toolbar } from "./watchlist/Toolbar";
import { EmptyStateView } from "./watchlist/EmptyStateView";
import { RepoList } from "./watchlist/RepoList";
import { RepoGrid } from "./watchlist/RepoGrid";
import { SummaryPanel } from "./watchlist/SummaryPanel";
import { BatchActionBar } from "./watchlist/BatchActionBar";
import { useRepoCardLoadProblems } from "../hooks/useRepoCardLoadProblems";
import type { FailureTone } from "../utils/writeFailure";

// Watchlist 主元件
export function Watchlist() {
  const { t } = useI18n();

  const state = useWatchlistState();
  const actions = useWatchlistActions();
  const { navigateTo } = useNavigation();

  // 排序 + 檢視模式 hooks
  const { sortKey, sortDirection, setSort } = useWatchlistSort();
  const { viewMode, setViewMode } = useViewMode(STORAGE_KEYS.WATCHLIST_VIEW_MODE);

  const emptySortKeys = useMemo(() => findEmptySortKeys(state.repos), [state.repos]);

  const searchInputRef = useRef<HTMLInputElement>(null);

  // Selector hooks - 精準訂閱，減少 re-render
  const displayedRepos = useSortedFilteredRepos(sortKey, sortDirection);
  const loadingRepoId = useLoadingRepo();
  const isRefreshing = useIsRefreshing();
  const isRecalculating = useIsRecalculating();
  const isInitializing = useIsInitializing();

  // 視窗化批次載入：基於 displayedRepos（已排序 / 過濾）的 ID 順序，
  // 確保 RepoList/RepoGrid 回報的可見範圍 index 對齊正確的 repos
  const repoIds = useMemo(() => displayedRepos.map((r) => r.id), [displayedRepos]);
  // 卡片的訊號與徽章跟著追蹤清單重讀：只讀 dataUpdatedAt 的停用觀察者，只有這一頁會跟著重畫
  const reposVersion = useReposQuery({ enabled: false }).dataUpdatedAt;
  const {
    dataMap: batchData,
    setVisibleRange,
    batchOwnsData,
    loading: batchLoading,
  } = useWindowedBatchRepoData(repoIds, {
    bufferSize: 10,
    dataVersion: reposVersion,
  });

  // 批次操作
  const selection = useSelectionMode();
  const batchActions = useWatchlistBatchActions(selection.selectedIds, actions);

  // 當可見 repo 集合改變時，修剪 selection（分類切換、搜尋、batch 操作後）
  const displayedRepoIdSet = useMemo(
    () => new Set(displayedRepos.map((r) => r.id)),
    [displayedRepos]
  );
  useEffect(() => {
    if (selection.isActive) {
      selection.reconcile(displayedRepoIdSet);
    }
    // selection 是普通 object literal — 拆成穩定引用進 deps，避免無限迴圈
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [displayedRepoIdSet, selection.isActive, selection.reconcile]);

  // 給虛擬清單的卡片分辨「捲出畫面」與「從清單上拿掉」。卡片被移除後的下一個 microtask 就要讀到新的集合，
  // 那時 useEffect 可能還沒跑，所以在 layout 階段更新
  const displayedIdsRef = useRef<ReadonlySet<number>>(displayedRepoIdSet);
  useLayoutEffect(() => {
    displayedIdsRef.current = displayedRepoIdSet;
  });

  const handleSelectAll = useCallback(() => {
    selection.selectAll(displayedRepos.map((r) => r.id));
  }, [selection, displayedRepos]);

  // 全部完成：從選取拿掉做完的，拿掉後空了才離開選取模式（處理中又選的留著；處理中離開又重新進入的話不動新的選取，見 useSelectionMode）
  const handleBatchDone = useCallback(
    (doneIds: number[]) => {
      selection.finish(doneIds);
      actions.success(t.watchlist.batch.done);
    },
    [selection, actions, t.watchlist.batch.done]
  );

  const handleBatchError = useCallback(
    (msg: string, tone: FailureTone = "error") => {
      actions.showToast(tone, msg);
    },
    [actions]
  );

  // 分類樹：提升到頁面層，讓 CategorySidebar 和 BatchActionBar 共用
  const categoryTree = useCategoryTree();
  const cardProblems = useRepoCardLoadProblems({ batchOwnsData, batchLoading });

  // 把 repo 移出分類：成功與失敗都重讀追蹤清單，失敗的說明（逾時用警告、已經不在用 info）走 toast
  const categoryOps = useCategoryOperations(actions.invalidateRepos, actions.showToast);

  // Memoize handlers 以避免不必要的 re-render
  const handleRemove = useCallback(
    (repoId: number) => {
      const repo = state.repos.find((r) => r.id === repoId);
      if (repo) {
        actions.openRemoveConfirm(repoId, repo.full_name);
      }
    },
    [state.repos, actions]
  );

  const handleRemoveFromCategory = useCallback(
    async (categoryId: number, repoId: number) => {
      const success = await categoryOps.removeFromCategory(categoryId, repoId);
      if (success) {
        actions.success(t.categories.removedFromCategory);
      }
    },
    [categoryOps, actions, t.categories.removedFromCategory]
  );

  const handleAddRepo = useCallback(
    async (input: string) => {
      const result = await actions.addRepo(input);
      if (result.alreadyTracked) {
        actions.info(t.discovery.addFailed.alreadyTracked);
      } else if (result.success) {
        actions.success(t.toast.repoAdded);
      }
    },
    [actions, t.toast.repoAdded, t.discovery.addFailed.alreadyTracked]
  );
  // 加入等不到回應、清單重讀看到已經在了：跟伺服器有回應時一樣關掉對話框並說明，按下去時就在清單上的說已在追蹤
  //（輸入框改過的話對話框不會叫這個）
  const addedMeanwhile = state.dialogAddedMeanwhile;
  const handleAddedMeanwhile = useCallback(() => {
    actions.closeDialog();
    if (addedMeanwhile === "alreadyTracked") actions.info(t.discovery.addFailed.alreadyTracked);
    else actions.success(t.toast.repoAdded);
  }, [actions, addedMeanwhile, t.toast.repoAdded, t.discovery.addFailed.alreadyTracked]);

  if (isInitializing) {
    return <LoadingState />;
  }

  // 已經讀到過清單時，資料引擎沒有回應也照樣顯示清單（全域橫幅會說）
  if (!state.isConnected && !state.reposLoad.ready) {
    return <ConnectionError onRetry={actions.retry} />;
  }

  return (
    <AnimatedPage className="page">
      <header className="page-header">
        <PageTitle>{t.watchlist.title}</PageTitle>
        <p className="subtitle">{t.watchlist.subtitle}</p>
      </header>

      <div className="watchlist-with-sidebar">
        <CategorySidebar
          selectedCategoryId={state.filters.selectedCategoryId}
          onSelectCategory={actions.setCategory}
          categoryTree={categoryTree}
        />

        <div className="watchlist-main">
          <Toolbar
            onAddRepo={actions.openDialog}
            onRefreshAll={actions.refreshAll}
            onRecalculateAll={actions.recalculateAll}
            onExportSaved={actions.success}
            onExportFailed={actions.error}
            isRefreshing={isRefreshing}
            isRecalculating={isRecalculating}
            selectedCategoryId={state.filters.selectedCategoryId}
            displayedCount={displayedRepos.length}
            totalCount={state.repos.length}
            searchQuery={state.filters.searchQuery}
            onSearchChange={actions.setSearchQuery}
            sortKey={sortKey}
            emptySortKeys={emptySortKeys}
            sortDirection={sortDirection}
            onSortChange={setSort}
            viewMode={viewMode}
            onViewModeChange={setViewMode}
            searchInputRef={searchInputRef}
            isSelectionMode={selection.isActive}
            onEnterSelectionMode={selection.enter}
            onExitSelectionMode={selection.exit}
            onSelectAll={handleSelectAll}
            selectedCount={selection.selectedCount}
          />

          <ErrorBannerSlot
            notice={state.error}
            onClear={actions.clearError}
            register={actions.registerErrorBanner}
          />

          {state.reposLoad.failed && (
            <LoadError
              testId="watchlist-load-error"
              // 清單不是空的（只可能是讀到的）才說沒有更新成功；上次是空的話空的說明也收起來了，照樣說讀不到
              message={state.repos.length > 0 ? t.watchlist.refreshFailed : t.watchlist.loadError}
              isRetrying={state.reposLoad.inProgress}
              onRetry={state.reposLoad.retry}
            />
          )}

          {state.repos.length > 0 && <SummaryPanel repos={state.repos} />}

          {/* 批次失敗後卡片自己讀的徽章與訊號數讀不到時，卡片上看起來就是「沒有」：在清單上方合起來說一次 */}
          {cardProblems.failed && (
            <LoadError
              testId="watchlist-card-data-load-error"
              message={
                cardProblems.showingEarlier
                  ? t.watchlist.cardDataRefreshFailed
                  : t.watchlist.cardDataLoadFailed
              }
              isRetrying={cardProblems.inProgress}
              onRetry={cardProblems.retry}
            />
          )}

          <div className="repo-list" data-testid="repo-list" data-focus-region>
            {displayedRepos.length === 0 ? (
              // 讀到了追蹤清單才談空不空：還沒讀到（查詢暫停）或讀不到時說「還沒有儲存庫」，
              // 使用者會以為追蹤的專案不見了
              state.reposLoad.ready &&
              !state.reposLoad.failed && (
                <div className="empty-state" data-testid="empty-state">
                  <EmptyStateView
                    hasRepos={state.repos.length > 0}
                    hasSearch={state.filters.searchQuery.trim().length > 0}
                    onGoDiscover={() => navigateTo("discovery")}
                  />
                </div>
              )
            ) : viewMode === "grid" ? (
              <RepoGrid
                repos={displayedRepos}
                loadingRepoId={loadingRepoId}
                onFetch={actions.fetchRepo}
                onRemove={handleRemove}
                selectedCategoryId={state.filters.selectedCategoryId}
                batchData={batchData}
                batchOwnsData={batchOwnsData}
                onRemoveFromCategory={handleRemoveFromCategory}
                onVisibleRangeChange={setVisibleRange}
                isSelectionMode={selection.isActive}
                selectedIds={selection.selectedIds}
                onToggleSelection={selection.toggleSelection}
              />
            ) : (
              <RepoList
                repos={displayedRepos}
                loadingRepoId={loadingRepoId}
                onFetch={actions.fetchRepo}
                onRemove={handleRemove}
                selectedCategoryId={state.filters.selectedCategoryId}
                batchData={batchData}
                batchOwnsData={batchOwnsData}
                onRemoveFromCategory={handleRemoveFromCategory}
                onVisibleRangeChange={setVisibleRange}
                isSelectionMode={selection.isActive}
                selectedIds={selection.selectedIds}
                onToggleSelection={selection.toggleSelection}
                displayedIdsRef={displayedIdsRef}
              />
            )}
          </div>

          {selection.isActive && (
            <BatchActionBar
              selectedCount={selection.selectedCount}
              isProcessing={batchActions.isProcessing}
              onBatchAddToCategory={batchActions.batchAddToCategory}
              onBatchRefresh={batchActions.batchRefresh}
              onBatchRemove={batchActions.batchRemove}
              onDeselect={selection.deselect}
              onDone={handleBatchDone}
              onError={handleBatchError}
              categoryTree={categoryTree.tree}
              categoryLoad={categoryTree.load}
            />
          )}
        </div>
      </div>

      <AddRepoDialog
        isOpen={state.ui.dialog.isOpen}
        onClose={actions.closeDialog}
        onAdd={handleAddRepo}
        isLoading={state.loadingState.type === "adding"}
        error={state.ui.dialog.error}
        addedMeanwhile={addedMeanwhile !== null}
        onAddedMeanwhile={handleAddedMeanwhile}
      />

      <ConfirmDialog
        isOpen={state.ui.removeConfirm.isOpen}
        title={t.dialog.removeRepo.title}
        message={interpolate(t.dialog.removeRepo.message, {
          name: state.ui.removeConfirm.repoName,
        })}
        confirmText={t.dialog.removeRepo.confirm}
        variant="danger"
        isProcessing={state.loadingState.type === "removing"}
        onConfirm={actions.confirmRemove}
        onCancel={actions.cancelRemove}
      />
    </AnimatedPage>
  );
}
