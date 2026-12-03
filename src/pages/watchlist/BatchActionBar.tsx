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

interface BatchResult {
  success: number;
  failed: number;
  total: number;
  /** GitHub 說限流之後就停止送出（刷新與移除會打 GitHub） */
  rateLimited?: boolean;
}

interface DetailedBatchResult extends BatchResult {
  failedIds: number[];
}

interface BatchActionBarProps {
  selectedCount: number;
  isProcessing: boolean;
  onBatchAddToCategory: (categoryId: number) => Promise<DetailedBatchResult>;
  onBatchRefresh: () => Promise<BatchResult>;
  onBatchRemove: () => Promise<DetailedBatchResult>;
  onPruneSelection: (keepIds: number[]) => void;
  onDone: () => void;
  onError: (msg: string) => void;
  categoryTree: CategoryTreeNode[];
  /** 分類樹的讀取狀態：沒有分類可選時，選單裡說是讀不到、還在讀，還是真的沒有 */
  categoryLoad: LoadStatus;
}

export const BatchActionBar = memo(function BatchActionBar({
  selectedCount,
  isProcessing,
  onBatchAddToCategory,
  onBatchRefresh,
  onBatchRemove,
  onPruneSelection,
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
  // 按 Esc 時焦點在選單裡，選單一收起來焦點就會掉到 body：交回打開它的按鈕。
  // 選了分類時不交回：接著處理中按鈕是停用的，交回去也留不住（瀏覽器會把焦點移到 body）
  const closePickerAndRefocus = useCallback(() => {
    setShowCategoryPicker(false);
    triggerRef.current?.focus();
  }, []);
  useClickOutside(pickerRef, closePicker, showCategoryPicker);
  useEscapeKey(closePickerAndRefocus, showCategoryPicker);

  // 被 GitHub 限流停下時說配額用完、稍後再試：「部分項目失敗」會讓人馬上再按，又撞上同一個限制
  const failureMessage = useCallback(
    (result: BatchResult) => {
      const counts = { success: result.success, total: result.total };
      if (result.rateLimited) return interpolate(t.watchlist.batch.rateLimited, counts);
      if (result.success > 0) return interpolate(t.watchlist.batch.partial, counts);
      return t.watchlist.batch.error;
    },
    [t]
  );

  const handleResult = useCallback(
    (result: BatchResult) => {
      if (result.success === result.total) {
        onDone();
      } else {
        onError(failureMessage(result));
      }
    },
    [onDone, onError, failureMessage]
  );

  const handleAddToCategory = useCallback(
    async (categoryId: number) => {
      closePicker();
      const result = await onBatchAddToCategory(categoryId);
      if (result.success === result.total) {
        onDone();
      } else if (result.success > 0) {
        onPruneSelection(result.failedIds);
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
    [closePicker, onBatchAddToCategory, onPruneSelection, onDone, onError, t]
  );

  const handleRefresh = useCallback(async () => {
    const result = await onBatchRefresh();
    handleResult(result);
  }, [onBatchRefresh, handleResult]);

  const handleRemoveClick = useCallback(() => setShowRemoveConfirm(true), []);
  const closeRemoveConfirm = useCallback(() => setShowRemoveConfirm(false), []);

  const handleRemoveConfirm = useCallback(async () => {
    setIsRemoving(true);
    try {
      const result = await onBatchRemove();
      if (result.success === result.total) {
        setShowRemoveConfirm(false);
        onDone();
      } else if (result.success > 0) {
        // 部分成功 — 關閉對話框，選取只留下失敗的 IDs 供重試
        setShowRemoveConfirm(false);
        onPruneSelection(result.failedIds);
        onError(failureMessage(result));
      } else {
        // 全部失敗 — 保持對話框開啟供重試
        onError(failureMessage(result));
      }
    } catch {
      // 非預期錯誤 — 保持對話框開啟供重試
      onError(t.watchlist.batch.error);
    } finally {
      setIsRemoving(false);
    }
  }, [onBatchRemove, onPruneSelection, onDone, onError, failureMessage, t]);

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

  if (selectedCount === 0) return null;

  return (
    <div className="batch-action-bar" data-testid="batch-action-bar">
      <span className="batch-count">
        {interpolate(t.watchlist.batch.selected, { count: selectedCount })}
      </span>

      <div className="batch-actions">
        <div className="batch-category-wrapper" ref={pickerRef}>
          <button
            ref={triggerRef}
            className="btn btn-sm"
            onClick={() => setShowCategoryPicker((prev) => !prev)}
            // 沒有分類可選時也能打開：選單裡說是讀不到、還在讀，還是真的沒有（停用的話看不出原因）
            disabled={isProcessing}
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
              <div
                ref={menuRef}
                className="batch-category-picker"
                id={pickerId}
                role="menu"
                data-testid="batch-category-picker"
                onKeyDown={handleMenuKeyDown}
              >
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
            ))}
        </div>

        <button
          className="btn btn-sm"
          onClick={handleRefresh}
          disabled={isProcessing}
          data-testid="batch-refresh"
        >
          {isProcessing ? t.watchlist.batch.processing : t.watchlist.batch.refresh}
        </button>

        <button
          className="btn btn-sm btn-danger"
          onClick={handleRemoveClick}
          disabled={isProcessing}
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
