/**
 * 批次操作列：固定底部，顯示批次加入分類、刷新、移除操作。
 */

import { useState, useCallback, useId, useMemo, useRef, memo } from "react";
import { useI18n, interpolate } from "../../i18n";
import { useClickOutside } from "../../hooks/useClickOutside";
import { useEscapeKey } from "../../hooks/useEscapeKey";
import { useMenuNavigation } from "../../hooks/useMenuNavigation";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import type { CategoryTreeNode } from "../../api/client";
import type { LoadStatus } from "../../lib/react-query";
import { LoadError } from "../../components/LoadError";
import type { BatchFailures } from "../../hooks/useWatchlistBatchActions";
import type { TranslationKeys } from "../../i18n";
import { causeOfFailure } from "../../utils/writeFailure";
import { focusRescueRef } from "../../lib/focusRescue";
import type { FailureTone } from "../../utils/writeFailure";

interface BatchResult {
  success: number;
  failed: number;
  total: number;
}

/** 重新整理與取消追蹤（會打 GitHub）：沒做成的照原因分開數 */
interface GitHubBatchResult extends BatchResult {
  /** 做完的：從選取拿掉，沒做成的留著 */
  doneIds: number[];
  failures: BatchFailures;
  /** 算在 failures.other 的那幾個錯誤 */
  otherErrors: unknown[];
}

/**
 * 「其他」那幾個的原因：只有一種時說它（說不出原因的說再試一次）；不只一種時請使用者逐一操作，
 * 單一的重新整理與取消追蹤會說各自的原因（同探索頁批次加入）
 */
function otherCause(errors: unknown[], t: TranslationKeys): string {
  const causes = new Set(errors.map((err) => causeOfFailure(err, t) ?? t.failure.retry));
  if (causes.size > 1) return t.watchlist.batch.reasons.mixedCauses;
  return [...causes][0] ?? t.failure.retry;
}

interface BatchActionBarProps {
  selectedCount: number;
  isProcessing: boolean;
  onBatchAddToCategory: (categoryId: number) => Promise<BatchResult & { doneIds: number[] }>;
  onBatchRefresh: () => Promise<GitHubBatchResult>;
  onBatchRemove: () => Promise<GitHubBatchResult>;
  /**
   * 從當下的選取拿掉做完的（處理中使用者改過的選取照樣留著）。批次列只在選取模式中掛著（離開就拿掉、再進入掛新的），
   * 做完時呼叫的是按下時那一段選取的 onDeselect／onDone；它們只動那一段（見 useSelectionMode），
   * 處理中離開又重新進入的話不動新的選取
   */
  onDeselect: (doneIds: number[]) => void;
  /** 全部完成：做完的（就是送出的那幾個） */
  onDone: (doneIds: number[]) => void;
  /** 沒做完的說明；逾時只是不確定有沒有做完，用 warning */
  onError: (msg: string, tone?: FailureTone) => void;
  categoryTree: CategoryTreeNode[];
  /** 分類樹的讀取狀態：沒有分類可選時，選單裡說是讀不到、還在讀，還是真的沒有 */
  categoryLoad: LoadStatus;
}

/**
 * 這一列整個拿掉（做完離開選取模式，或選取變成 0）時焦點若在列裡（或在列裡打開的確認框裡）：
 * 落到工具列的「多選」，還在選取模式就落到「已選 N 項」。整頁換掉時不在這裡處理
 */
const batchBarRef = focusRescueRef({ to: ["@selection-enter", "@selection-count"] });

export const BatchActionBar = memo(function BatchActionBar({
  selectedCount,
  isProcessing,
  onBatchAddToCategory,
  onBatchRefresh,
  onBatchRemove,
  onDeselect,
  onDone,
  onError,
  categoryTree,
  categoryLoad,
}: BatchActionBarProps) {
  const { t } = useI18n();
  const tree = categoryTree;
  const [showCategoryPicker, setShowCategoryPicker] = useState(false);
  const [showRemoveConfirm, setShowRemoveConfirm] = useState(false);
  const [isRemoving, setIsRemoving] = useState(false);
  const pickerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const pickerId = useId();
  // 在外面按下滑鼠、或 Tab 出去時只收起來：焦點已經往別處去了（同 DropdownMenu）
  const closePicker = useCallback(() => setShowCategoryPicker(false), []);
  // 按 Esc 或選了分類時焦點在選單裡，選單一收起來焦點就會掉到 body：交回打開它的按鈕
  // （接著處理中這顆按鈕只標 aria-disabled、不停用，焦點留得住）
  const closePickerAndRefocus = useCallback(() => {
    setShowCategoryPicker(false);
    triggerRef.current?.focus();
  }, []);
  useClickOutside(pickerRef, closePicker, showCategoryPicker);
  useEscapeKey(closePickerAndRefocus, showCategoryPicker);

  // 先說完成幾個，再一種原因一句：被 GitHub 限流停下的說配額用完、稍後再試（「部分項目失敗」會讓人馬上再按，
  // 又撞上同一個限制）；限流之前因為別的原因沒做成的分開說，不一起算成配額
  const reportFailures = useCallback(
    (result: GitHubBatchResult) => {
      const { failures } = result;
      const reasons = t.watchlist.batch.reasons;
      const sentences = [
        interpolate(t.watchlist.batch.summary, { success: result.success, total: result.total }),
      ];
      for (const reason of ["quota", "goneFromGitHub", "timedOut"] as const) {
        if (failures[reason] > 0) {
          sentences.push(interpolate(reasons[reason], { count: failures[reason] }));
        }
      }
      if (failures.other > 0) {
        sentences.push(
          interpolate(reasons.other, { count: failures.other }),
          otherCause(result.otherErrors, t)
        );
      }
      const message = sentences.reduce((outcome, cause) =>
        interpolate(t.failure.withCause, { outcome, cause })
      );
      // 沒做成的都只是等不到回應：不確定有沒有做完，不是失敗
      const onlyUnclear = failures.timedOut === result.total - result.success;
      onError(message, onlyUnclear ? "warning" : "error");
    },
    [onError, t]
  );

  // 處理中三顆按鈕都用 aria-disabled、不用 disabled：按下之後焦點在它上面（選了分類之後交回「加入分類」），
  // 停用的話焦點會掉到 body。按了也不做由各自的 handler 擋
  const handleRefresh = useCallback(async () => {
    if (isProcessing) return;
    const result = await onBatchRefresh();
    if (result.success === result.total) {
      onDone(result.doneIds);
    } else {
      // 做完的從選取拿掉、沒做成的留著（同取消追蹤）：原因不只一種時要逐一試，才分得出是哪幾個
      onDeselect(result.doneIds);
      reportFailures(result);
    }
  }, [isProcessing, onBatchRefresh, onDone, onDeselect, reportFailures]);

  const handleAddToCategory = useCallback(
    async (categoryId: number) => {
      closePickerAndRefocus();
      const result = await onBatchAddToCategory(categoryId);
      if (result.success === result.total) {
        onDone(result.doneIds);
      } else if (result.success > 0) {
        onDeselect(result.doneIds);
        onError(
          interpolate(t.watchlist.batch.partial, {
            success: result.success,
            total: result.total,
          })
        );
      } else {
        onError(t.watchlist.batch.error);
      }
    },
    [closePickerAndRefocus, onBatchAddToCategory, onDeselect, onDone, onError, t]
  );

  const handleRemoveClick = useCallback(() => {
    if (isProcessing) return;
    setShowRemoveConfirm(true);
  }, [isProcessing]);
  const closeRemoveConfirm = useCallback(() => setShowRemoveConfirm(false), []);

  const handleRemoveConfirm = useCallback(async () => {
    setIsRemoving(true);
    try {
      const result = await onBatchRemove();
      if (result.success === result.total) {
        onDone(result.doneIds);
      } else {
        // 做完的從選取拿掉、沒做成的留著（同重新整理）
        onDeselect(result.doneIds);
        reportFailures(result);
      }
    } catch {
      onError(t.watchlist.batch.error);
    } finally {
      setIsRemoving(false);
      // 做完就關上，一個都沒做成或出錯也一樣：結果另外用說明交代，留著確認框像在等人馬上再按一次確認。
      // 沒做成的留在選取裡，要再試就再按一次「移除」
      setShowRemoveConfirm(false);
    }
  }, [onBatchRemove, onDeselect, onDone, onError, reportFailures, t]);

  // 攤平所有分類（包含子分類），memoize 避免每次 render 重建
  const flatCategories = useMemo(() => {
    const result: { id: number; name: string; depth: number }[] = [];
    function flatten(nodes: typeof tree, depth: number) {
      for (const node of nodes) {
        result.push({ id: node.id, name: node.name, depth });
        if (node.children?.length) flatten(node.children, depth + 1);
      }
    }
    flatten(tree, 0);
    return result;
  }, [tree]);

  // 沒有分類時打開的只是一段說明、不是選單
  const handleMenuKeyDown = useMenuNavigation(
    menuRef,
    showCategoryPicker && flatCategories.length > 0
  );

  // 選取變成 0（例如重讀之後選的都不在清單上了）時這一列不畫，開著的確認框與選單一起收掉：
  // 狀態留著的話，之後一選到東西又跳出來
  if (selectedCount === 0) {
    if (showRemoveConfirm) setShowRemoveConfirm(false);
    if (showCategoryPicker) setShowCategoryPicker(false);
    return null;
  }

  return (
    <div ref={batchBarRef} className="batch-action-bar" data-testid="batch-action-bar">
      <span className="batch-count">
        {interpolate(t.watchlist.batch.selected, { count: selectedCount })}
      </span>

      <div className="batch-actions">
        <div className="batch-category-wrapper" ref={pickerRef}>
          <button
            ref={triggerRef}
            className="btn btn-sm"
            onClick={() => {
              if (isProcessing) return;
              setShowCategoryPicker((prev) => !prev);
            }}
            // 沒有分類可選時也能打開：選單裡說是讀不到、還在讀，還是真的沒有（停用的話看不出原因）
            aria-disabled={isProcessing}
            data-testid="batch-add-to-category"
            aria-expanded={showCategoryPicker}
            // 有分類可選時是選單；沒有時打開的只是一段說明（disclosure），aria-haspopup 的 true 等於 menu，不給
            aria-haspopup={flatCategories.length > 0 ? "menu" : undefined}
            aria-controls={showCategoryPicker ? pickerId : undefined}
          >
            {t.watchlist.batch.addToCategory}
          </button>
          {showCategoryPicker &&
            (flatCategories.length === 0 ? (
              // 沒有選項時不是選單：role=menu 裡只能放 menuitem
              <div
                className="batch-category-picker"
                id={pickerId}
                data-testid="batch-category-picker"
              >
                {categoryLoad.failed ? (
                  <LoadError
                    message={t.watchlist.batch.categoriesLoadFailed}
                    onRetry={categoryLoad.retry}
                    isRetrying={categoryLoad.inProgress}
                  />
                ) : (
                  <p className="batch-category-empty" role="status">
                    {categoryLoad.ready ? t.watchlist.batch.noCategories : t.common.loading}
                  </p>
                )}
              </div>
            ) : (
              <div className="batch-category-picker" data-testid="batch-category-picker">
                {/* 重讀失敗時列的是上次讀到的：照樣能加，但要說（側欄的同一句可能在畫面外）。
                    說明與重試鈕放在選單外：role=menu 裡只能放 menuitem。按鈕說它是選單（aria-haspopup），
                    aria-controls 指的就要是 role=menu 那一層 */}
                {categoryLoad.failed && (
                  <LoadError
                    message={t.categories.refreshFailed}
                    onRetry={categoryLoad.retry}
                    isRetrying={categoryLoad.inProgress}
                  />
                )}
                <div ref={menuRef} id={pickerId} role="menu" onKeyDown={handleMenuKeyDown}>
                  {flatCategories.map((cat) => (
                    <button
                      key={cat.id}
                      role="menuitem"
                      className="batch-category-option"
                      style={{ paddingLeft: `${8 + cat.depth * 16}px` }}
                      onClick={() => handleAddToCategory(cat.id)}
                    >
                      {cat.name}
                    </button>
                  ))}
                </div>
              </div>
            ))}
        </div>

        <button
          className="btn btn-sm"
          onClick={handleRefresh}
          aria-disabled={isProcessing}
          data-testid="batch-refresh"
        >
          {isProcessing ? t.watchlist.batch.processing : t.watchlist.batch.refresh}
        </button>

        <button
          className="btn btn-sm btn-danger"
          onClick={handleRemoveClick}
          aria-disabled={isProcessing}
          data-testid="batch-remove"
        >
          {t.watchlist.batch.remove}
        </button>
      </div>

      <ConfirmDialog
        isOpen={showRemoveConfirm}
        title={t.watchlist.batch.remove}
        message={interpolate(t.watchlist.batch.confirmRemove, { count: selectedCount })}
        variant="danger"
        isProcessing={isRemoving}
        onConfirm={handleRemoveConfirm}
        onCancel={closeRemoveConfirm}
      />
    </div>
  );
});
