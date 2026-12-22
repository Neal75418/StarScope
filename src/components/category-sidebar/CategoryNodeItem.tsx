/**
 * 樹狀結構中的單一分類節點項目。
 */

import { memo } from "react";
import type { MouseEvent } from "react";
import { CategoryTreeNode } from "../../api/client";
import { useI18n } from "../../i18n";
import { isHeldRepeat } from "../../lib/repeatKeyGuard";

interface CategoryNodeItemProps {
  node: CategoryTreeNode;
  depth: number;
  isSelected: boolean;
  isExpanded: boolean;
  hasChildren: boolean;
  onSelect: (id: number) => void;
  onToggleExpand: (id: number, e: MouseEvent) => void;
  onEdit: (node: CategoryTreeNode, e: MouseEvent) => void;
  onDelete: (id: number, e: MouseEvent) => void;
}

export const CategoryNodeItem = memo(function CategoryNodeItem({
  node,
  depth,
  isSelected,
  isExpanded,
  hasChildren,
  onSelect,
  onToggleExpand,
  onEdit,
  onDelete,
}: CategoryNodeItemProps) {
  const { t } = useI18n();

  return (
    <div
      className={`category-item ${isSelected ? "selected" : ""}`}
      style={{ paddingLeft: `${depth * 16 + 8}px` }}
      onClick={() => onSelect(node.id)}
      onKeyDown={(e) => {
        // 只處理焦點在整列本身時的按鍵：焦點在列內的按鈕（展開、編輯、刪除）上時也攔下 Enter／Space 的話，
        // 那顆按鈕用鍵盤就按不下去
        if (e.target !== e.currentTarget) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          // 按住不放的重複不算：全域的擋重複只擋得到預設動作，擋不到這裡
          if (isHeldRepeat(e.nativeEvent)) return;
          onSelect(node.id);
        }
      }}
      role="button"
      tabIndex={0}
      aria-label={node.name}
      aria-pressed={isSelected}
    >
      {hasChildren ? (
        <button
          className="category-expand-btn"
          onClick={(e) => onToggleExpand(node.id, e)}
          aria-label={isExpanded ? t.categories.collapse : t.categories.expand}
        >
          {isExpanded ? "▼" : "▶"}
        </button>
      ) : (
        <span className="category-expand-spacer" />
      )}

      {node.icon && <span className="category-icon">{node.icon}</span>}

      <span className="category-name" style={node.color ? { color: node.color } : undefined}>
        {node.name}
      </span>

      <span className="category-count">{node.repo_count}</span>

      <button
        className="category-edit-btn"
        data-testid="category-edit-btn"
        onClick={(e) => onEdit(node, e)}
        title={t.categories.editCategory}
        aria-label={t.categories.editCategory}
      >
        &#9998;
      </button>

      <button
        className="category-delete-btn"
        data-testid="category-delete-btn"
        data-focus-key="delete"
        onClick={(e) => onDelete(node.id, e)}
        title={t.categories.deleteCategory}
        aria-label={t.categories.deleteCategory}
      >
        &times;
      </button>
    </div>
  );
});
