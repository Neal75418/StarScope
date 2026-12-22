/**
 * 分類側邊欄：以樹狀列出分類，支援選取、新增、編輯、刪除與拖曳排序。
 */

import { useState, useCallback, useEffect, useRef, memo } from "react";
import type { MouseEvent } from "react";
import { CategoryTreeNode, CategoryEditFields, CategoryUpdate, getCategory } from "../api/client";
import { interpolate, useI18n } from "../i18n";
import { useCategoryExpand } from "../hooks/useCategoryExpand";
import { useDeleteConfirm } from "../hooks/useDeleteConfirm";
import { ConfirmDialog } from "./ConfirmDialog";
import { LoadError } from "./LoadError";
import { keepRefetchingAfterTimeout } from "../lib/react-query";
import type { LoadStatus } from "../lib/react-query";
import { isHeldRepeat } from "../lib/repeatKeyGuard";
import {
  CategoryAddForm,
  CategoryEditModal,
  CategorySidebarHeader,
  CategorySidebarLoading,
  CategorySidebarError,
} from "./category-sidebar";
import { DraggableCategoryList } from "./category-sidebar/DraggableCategoryList";
import { useCategoryReorder } from "../hooks/useCategoryReorder";
import { useWatchlistActions } from "../contexts/WatchlistContext";
import { logger } from "../utils/logger";
import { describeWriteFailure, failureTone, isRequestTimeout } from "../utils/writeFailure";
import { ApiError } from "../api/types";
import type { CategoryWriteResult } from "../hooks/useCategoryTree";

export interface CategoryTreeData {
  tree: CategoryTreeNode[];
  load: LoadStatus;
  fetchCategories: () => Promise<void>;
  handleCreateCategory: (name: string) => Promise<CategoryWriteResult>;
  handleUpdateCategory: (categoryId: number, data: CategoryUpdate) => Promise<CategoryWriteResult>;
  handleDeleteCategory: (categoryId: number) => Promise<CategoryWriteResult>;
}

/** 樹裡某個分類的名稱（含子分類）；找不到回 null */
function findCategoryName(nodes: CategoryTreeNode[], id: number): string | null {
  for (const node of nodes) {
    if (node.id === id) return node.name;
    const inChildren = findCategoryName(node.children ?? [], id);
    if (inChildren !== null) return inChildren;
  }
  return null;
}

/**
 * 分類已經不在：被別處刪了，或上一次刪除逾時、其實已經做完。編輯框只送 CategoryEditFields（沒有 parent_id），
 * 所以讀取、更新、刪除回 404 都只會是分類本身不在（不會是父分類不在）
 */
function isCategoryGone(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404;
}

interface CategorySidebarProps {
  selectedCategoryId: number | null;
  onSelectCategory: (categoryId: number | null) => void;
  categoryTree: CategoryTreeData;
}

export const CategorySidebar = memo(function CategorySidebar({
  selectedCategoryId,
  onSelectCategory,
  categoryTree,
}: CategorySidebarProps) {
  const { t } = useI18n();
  const [showAddForm, setShowAddForm] = useState(false);
  const [isAddingCategory, setIsAddingCategory] = useState(false);
  const [editingCategory, setEditingCategory] = useState<CategoryTreeNode | null>(null);
  const [deleteTargetName, setDeleteTargetName] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const editRequestIdRef = useRef(0);

  const {
    tree,
    load,
    fetchCategories,
    handleCreateCategory,
    handleUpdateCategory,
    handleDeleteCategory,
  } = categoryTree;

  const { isExpanded, toggleExpanded } = useCategoryExpand();
  const deleteConfirm = useDeleteConfirm();
  const { showToast, invalidateRepos } = useWatchlistActions();

  // 選取跟著樹走：分類在別處被刪了、或刪除逾時其實已經做完，樹重讀之後選取還指著它的話，側欄沒有任何一項
  // 是選取的、主畫面也是空的。樹還沒讀到（載入中、讀取失敗）時樹是空的，不能拿來判斷
  const treeReady = load.ready;
  useEffect(() => {
    if (!treeReady || selectedCategoryId === null) return;
    if (findCategoryName(tree, selectedCategoryId) === null) onSelectCategory(null);
  }, [tree, treeReady, selectedCategoryId, onSelectCategory]);
  // 失敗之後 useCategoryReorder 會重讀一次樹；逾時的話伺服器可能還在寫，接下來一陣子定期重讀
  const handleReorderError = useCallback(
    (err: unknown) => {
      if (isRequestTimeout(err)) keepRefetchingAfterTimeout(() => void fetchCategories());
      showToast(failureTone(err), describeWriteFailure(err, t, t.categories.reorderFailed));
    },
    [showToast, t, fetchCategories]
  );
  const { reorder } = useCategoryReorder(tree, fetchCategories, handleReorderError);

  const handleCreate = useCallback(
    async (name: string): Promise<CategoryWriteResult> => {
      setIsAddingCategory(true);
      try {
        return await handleCreateCategory(name);
      } finally {
        setIsAddingCategory(false);
      }
    },
    [handleCreateCategory]
  );

  const handleEdit = useCallback(
    async (node: CategoryTreeNode, e: MouseEvent) => {
      e.stopPropagation();
      // 用遞增 ID 防止連點時慢回應覆蓋快回應（stale-response race）
      const requestId = ++editRequestIdRef.current;
      try {
        const freshCategory = await getCategory(node.id);
        if (requestId !== editRequestIdRef.current) return; // 已被更新的請求取代
        setEditingCategory({
          ...node,
          name: freshCategory.name,
          description: freshCategory.description,
          icon: freshCategory.icon,
          color: freshCategory.color,
        });
      } catch (err) {
        if (requestId !== editRequestIdRef.current) return;
        if (isCategoryGone(err)) {
          // 打開框讓人填完才說存不進去，打的字會白費；重讀後它會從樹上消失，選取也會跟著放掉
          showToast("info", interpolate(t.categories.alreadyGone, { name: node.name }));
          invalidateRepos();
          return;
        }
        logger.error("[CategorySidebar] 分類載入失敗，使用快取資料:", err);
        setEditingCategory(node);
      }
    },
    [showToast, invalidateRepos, t]
  );

  const handleEditSubmit = useCallback(
    async (categoryId: number, data: CategoryEditFields) => {
      setIsSubmitting(true);
      try {
        const result = await handleUpdateCategory(categoryId, data);
        if (result.ok) return true;
        // 改名沒有成功，所以提示用它現在的名字，不是剛打進去的新名字
        const name = findCategoryName(tree, categoryId) ?? data.name ?? "";
        if (isCategoryGone(result.error)) {
          // 留著框也存不進去：回 true 讓編輯框關掉。用警告：打好的變更沒有存到，但不是重試能解決的錯誤
          showToast("warning", interpolate(t.categories.updateFailed.gone, { name }));
          return true;
        }
        // 對話框留著讓人重試，但要說出這一下沒有成功與原因：否則按鈕只是從「儲存中」變回「儲存」
        showToast(
          failureTone(result.error),
          describeWriteFailure(result.error, t, {
            notDone: interpolate(t.categories.updateFailed.notDone, { name }),
            timedOut: interpolate(t.categories.updateFailed.timedOut, { name }),
          })
        );
        return false;
      } finally {
        setIsSubmitting(false);
      }
    },
    [handleUpdateCategory, tree, showToast, t]
  );

  const handleDelete = useCallback(
    (categoryId: number, e: MouseEvent) => {
      e.stopPropagation();
      // 名稱在打開確認框的當下記下來：之後樹重讀也不影響框裡與失敗提示寫的是哪一個
      setDeleteTargetName(findCategoryName(tree, categoryId) ?? "");
      deleteConfirm.open(categoryId);
    },
    [deleteConfirm, tree]
  );

  const handleConfirmDelete = useCallback(async () => {
    if (deleteConfirm.itemId === null) return;
    setIsDeleting(true);
    try {
      const result = await handleDeleteCategory(deleteConfirm.itemId);
      // 已經不在＝使用者要的結果已經達成（例如上一次逾時、其實刪掉了），照刪除成功處理
      const alreadyGone = !result.ok && isCategoryGone(result.error);
      if (result.ok || alreadyGone) {
        if (selectedCategoryId === deleteConfirm.itemId) {
          onSelectCategory(null);
        }
        deleteConfirm.close();
        if (alreadyGone) {
          showToast("info", interpolate(t.categories.alreadyGone, { name: deleteTargetName }));
        }
      } else {
        // 失敗時保留 dialog 開啟讓使用者可以重試，並說出這一下沒有成功與原因
        showToast(
          failureTone(result.error),
          describeWriteFailure(result.error, t, {
            notDone: interpolate(t.categories.deleteFailed.notDone, { name: deleteTargetName }),
            timedOut: interpolate(t.categories.deleteFailed.timedOut, { name: deleteTargetName }),
          })
        );
      }
    } finally {
      setIsDeleting(false);
    }
  }, [
    deleteConfirm,
    handleDeleteCategory,
    selectedCategoryId,
    onSelectCategory,
    showToast,
    t,
    deleteTargetName,
  ]);

  if (!load.ready && !load.failed) {
    return <CategorySidebarLoading />;
  }

  if (!load.ready) {
    return <CategorySidebarError onRetry={load.retry} isRetrying={load.inProgress} />;
  }

  return (
    <div className="category-sidebar" data-focus-region>
      <CategorySidebarHeader
        showAddForm={showAddForm}
        onToggleAddForm={() => setShowAddForm(!showAddForm)}
        disabled={isAddingCategory}
      />

      {/* 新增分類後重讀失敗的話，表單已關、側欄卻看不到新分類：不說的話使用者會再建一次 */}
      {load.failed && (
        <LoadError
          message={t.categories.refreshFailed}
          onRetry={load.retry}
          isRetrying={load.inProgress}
        />
      )}

      {showAddForm && (
        <CategoryAddForm
          onSubmit={handleCreate}
          onCancel={() => setShowAddForm(false)}
          tree={tree}
        />
      )}

      <div className="category-list">
        <div
          className={`category-item all-repos ${selectedCategoryId === null ? "selected" : ""}`}
          onClick={() => onSelectCategory(null)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              // 按住不放的重複不算：全域的擋重複只擋得到預設動作，擋不到這裡
              if (isHeldRepeat(e.nativeEvent)) return;
              onSelectCategory(null);
            }
          }}
          role="button"
          tabIndex={0}
          aria-pressed={selectedCategoryId === null}
        >
          <span className="category-expand-spacer" />
          <span className="category-name">{t.categories.allRepos}</span>
        </div>

        <DraggableCategoryList
          tree={tree}
          selectedCategoryId={selectedCategoryId}
          isExpanded={isExpanded}
          onSelect={onSelectCategory}
          onToggleExpand={toggleExpanded}
          onEdit={handleEdit}
          onDelete={handleDelete}
          onReorder={reorder}
        />

        {tree.length === 0 && !showAddForm && (
          <div className="category-empty">{t.categories.empty}</div>
        )}
      </div>

      {editingCategory && (
        <CategoryEditModal
          category={editingCategory}
          isSubmitting={isSubmitting}
          onSubmit={handleEditSubmit}
          onClose={() => setEditingCategory(null)}
        />
      )}

      <ConfirmDialog
        isOpen={deleteConfirm.isOpen}
        title={t.categories.deleteCategory}
        message={interpolate(t.categories.deleteConfirm, { name: deleteTargetName })}
        confirmText={t.categories.deleteCategory}
        variant="danger"
        isProcessing={isDeleting}
        onConfirm={handleConfirmDelete}
        onCancel={deleteConfirm.close}
      />
    </div>
  );
});
