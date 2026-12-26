/**
 * Repo 卡片元件，顯示 repo 資訊、訊號與情境徽章。
 */

import { useState, useCallback, memo, useMemo } from "react";
import type { KeyboardEvent, MouseEvent, RefObject } from "react";
import type { ContextBadge, EarlySignal, RepoWithSignals } from "../api/client";
import { useFocusRescue } from "../hooks/useFocusRescue";
import { useRepoCardData } from "../hooks/useRepoCardData";
import { isHeldRepeat } from "../lib/repeatKeyGuard";
import { RepoCardHeader, RepoCardStats, RepoCardContent, RepoCardPanels } from "./repo-card";

/**
 * 選取模式下整張卡片是一顆「切換選取」的按鈕，但卡片裡的勾選框、連結與按鈕要自己處理自己的點擊與按鍵：
 * 傳上來再切換一次的話，勾選框等於沒勾，標題列的按鈕按下去還順便改了選取，鍵盤在按鈕上按 Enter 反而只切換選取
 */
function fromInteractiveElement(target: EventTarget): boolean {
  return target instanceof Element && target.closest("a, button, input") !== null;
}

interface RepoCardHandlers {
  onFetch: (id: number) => void;
  onRemove: (id: number) => void;
}

interface RepoCardPreloadedData {
  /** 由父層批次預載的 badges，避免每張卡個別請求 */
  badges?: ContextBadge[];
  /** 由父層批次預載的 signals，避免每張卡個別請求 */
  signals?: EarlySignal[];
  /** 這一批送出的先後：卡片只採用比自己快取裡晚送出的（見 useRepoCardData） */
  requestSeq: number;
}

interface RepoCardCategoryContext {
  selectedId?: number | null;
  onRemoveFromCategory?: (categoryId: number, repoId: number) => void;
}

interface RepoCardProps {
  repo: RepoWithSignals;
  isLoading?: boolean;
  handlers: RepoCardHandlers;
  preloadedData?: RepoCardPreloadedData;
  /** 由清單設定：批次載入負責供資料時，卡片不自行發請求。 */
  deferToBatch?: boolean;
  /** 外部控制圖表展開（虛擬清單的列卸載再掛回時要保持展開）。scalar 而非物件——inline 物件
   *  每次 render 都是新引用，會讓 memo 的淺比較必不等。 */
  chartExpanded?: boolean;
  onChartToggle?: (repoId: number) => void;
  categoryContext?: RepoCardCategoryContext;
  compact?: boolean;
  isSelectionMode?: boolean;
  isSelected?: boolean;
  onToggleSelection?: (repoId: number) => void;
  /**
   * 清單上現在列出的 repo id（虛擬清單傳入）：卡片被移除時 id 還在，是捲出畫面而不是從清單上拿掉，不移焦點
   */
  displayedIdsRef?: RefObject<ReadonlySet<number>>;
}

export const RepoCard = memo(function RepoCard({
  repo,
  isLoading,
  handlers,
  preloadedData,
  deferToBatch = false,
  chartExpanded,
  onChartToggle,
  categoryContext,
  compact,
  isSelectionMode,
  isSelected,
  onToggleSelection,
  displayedIdsRef,
}: RepoCardProps) {
  const { badges, badgesLoading, activeSignalCount } = useRepoCardData(
    repo.id,
    preloadedData,
    deferToBatch
  );
  // 圖表狀態：外部控制優先（虛擬清單），否則使用內部狀態
  const [internalShowChart, setInternalShowChart] = useState(false);
  const showChart = chartExpanded ?? internalShowChart;
  // Memoize handler 以避免 memoized 子元件不必要的 re-render
  const handleToggleChart = useCallback(() => {
    if (onChartToggle) {
      onChartToggle(repo.id);
    } else {
      setInternalShowChart((prev) => !prev);
    }
  }, [onChartToggle, repo.id]);
  const handleFetch = useCallback(() => handlers.onFetch(repo.id), [handlers, repo.id]);
  const handleRemove = useCallback(() => handlers.onRemove(repo.id), [handlers, repo.id]);
  const handleRemoveFromCategory = useCallback(
    () =>
      categoryContext?.selectedId &&
      categoryContext.onRemoveFromCategory?.(categoryContext.selectedId, repo.id),
    [categoryContext, repo.id]
  );
  const stableOnRemoveFromCategory = useMemo(
    () =>
      categoryContext?.selectedId && categoryContext.onRemoveFromCategory
        ? handleRemoveFromCategory
        : undefined,
    [categoryContext?.selectedId, categoryContext?.onRemoveFromCategory, handleRemoveFromCategory]
  );

  const handleCardClick = useCallback(
    (e: MouseEvent) => {
      if (fromInteractiveElement(e.target)) return;
      if (isSelectionMode && onToggleSelection) {
        onToggleSelection(repo.id);
      }
    },
    [isSelectionMode, onToggleSelection, repo.id]
  );

  // 卡片從清單上拿掉時，焦點若在卡片裡，依序移到：
  // ① 下一張（沒有就上一張）卡片。焦點原本在標了 data-focus-key 的「移除」鈕上，就移到那張卡片的同一顆按鈕；原本在別的
  //    控制項上（移出分類），或那張的「移除」鈕停用，就移到卡片本身。選取模式例外：卡片本身是切換選取的按鈕，
  //    按 Enter 會按到，不當落點
  // ② 清單的落點（清單空了才有：空狀態的標題）
  // ③ 頁首標題
  const rescueRef = useFocusRescue<HTMLDivElement>({
    to: ["row", "region", "page"],
    when: () => !displayedIdsRef?.current.has(repo.id),
  });

  const cardClassName = [
    "repo-card",
    compact ? "repo-card-compact" : "",
    isSelectionMode ? "repo-card-selectable" : "",
    isSelected ? "repo-card-selected" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const handleToggleSelected = useCallback(
    () => onToggleSelection?.(repo.id),
    [onToggleSelection, repo.id]
  );

  const handleKeyDown = useCallback(
    (e: KeyboardEvent) => {
      // 只處理焦點在卡片本身時的按鍵（焦點在勾選框、按鈕、連結上時由它們自己處理）；按住不放的重複不算。
      // 不看 e.repeat：舊版 WebKitGTK 按住時永遠是 false。重複的 Space 捲頁由全域的擋重複擋掉
      if (e.target !== e.currentTarget || isHeldRepeat(e.nativeEvent)) return;
      if (isSelectionMode && onToggleSelection && (e.key === "Enter" || e.key === " ")) {
        e.preventDefault();
        onToggleSelection(repo.id);
      }
    },
    [isSelectionMode, onToggleSelection, repo.id]
  );

  return (
    <div
      ref={rescueRef}
      className={cardClassName}
      data-focus-row="repo"
      {...(isSelectionMode
        ? {
            onClick: handleCardClick,
            onKeyDown: handleKeyDown,
            role: "button" as const,
            tabIndex: 0,
            // 沒給名稱的話，名稱是卡片裡所有文字串起來；選取與否用 aria-pressed 說（同分類列）
            "aria-label": repo.full_name,
            "aria-pressed": isSelected ?? false,
          }
        : // 焦點救援的落點：Enter／空白鍵在卡片上不觸發任何東西。div 要有 role 才能有名稱
          { role: "group" as const, tabIndex: -1, "aria-label": repo.full_name })}
    >
      <RepoCardHeader
        repo={repo}
        showChart={showChart}
        isLoading={isLoading}
        selectedCategoryId={categoryContext?.selectedId}
        activeSignalCount={activeSignalCount}
        onToggleChart={handleToggleChart}
        onFetch={handleFetch}
        onRemove={handleRemove}
        onRemoveFromCategory={stableOnRemoveFromCategory}
        selectable={isSelectionMode}
        selected={isSelected ?? false}
        onToggleSelected={handleToggleSelected}
      />

      <RepoCardContent
        repoId={repo.id}
        description={repo.description}
        badges={badges}
        badgesLoading={badgesLoading}
      />

      {!compact && <RepoCardStats repo={repo} />}

      {!compact && <RepoCardPanels repoId={repo.id} stars={repo.stars} showChart={showChart} />}
    </div>
  );
});
