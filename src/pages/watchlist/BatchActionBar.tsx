/**
 * 批次操作列：固定底部，顯示批次加入分類、刷新、移除操作。
 */

import { useState, useCallback, useMemo, useRef, memo } from "react";
import { useI18n, interpolate } from "../../i18n";
import { useClickOutside } from "../../hooks/useClickOutside";
import { useEscapeKey } from "../../hooks/useEscapeKey";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import type { CategoryTreeNode } from "../../api/client";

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
}: BatchActionBarProps) {
  const { t } = useI18n();
  const tree = categoryTree;
  const [showCategoryPicker, setShowCategoryPicker] = useState(false);
  const [showRemoveConfirm, setShowRemoveConfirm] = useState(false);
  const [isRemoving, setIsRemoving] = useState(false);
  const pickerRef = useRef<HTMLDivElement>(null);
  const closePicker = useCallback(() => setShowCategoryPicker(false), []);
  useClickOutside(pickerRef, closePicker, showCategoryPicker);
  useEscapeKey(closePicker, showCategoryPicker);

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
      setShowCategoryPicker(false);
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
    [onBatchAddToCategory, onPruneSelection, onDone, onError, t]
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

  if (selectedCount === 0) return null;

  return (
    <div className="batch-action-bar" data-testid="batch-action-bar">
      <span className="batch-count">
        {interpolate(t.watchlist.batch.selected, { count: selectedCount })}
      </span>

      <div className="batch-actions">
        <div className="batch-category-wrapper" ref={pickerRef}>
          <button
            className="btn btn-sm"
            onClick={() => setShowCategoryPicker((prev) => !prev)}
            disabled={isProcessing || flatCategories.length === 0}
            data-testid="batch-add-to-category"
            aria-expanded={showCategoryPicker}
            aria-haspopup="menu"
          >
            {t.watchlist.batch.addToCategory}
          </button>
          {showCategoryPicker && (
            <div className="batch-category-picker" role="menu" data-testid="batch-category-picker">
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
          )}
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
