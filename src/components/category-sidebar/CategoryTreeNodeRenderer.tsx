/**
 * 分類樹節點的遞迴渲染器。
 */

import { useCallback, useRef } from "react";
import type { MouseEvent } from "react";
import { CategoryTreeNode } from "../../api/client";
import { CategoryNodeItem } from "./CategoryNodeItem";
import { focusRescueRef } from "../../lib/focusRescue";

// 掛在整個節點（含底下的子分類）上：刪掉展開中的父分類時，底下子分類的畫面節點跟著一起卸載（子分類本身沒有被刪，
// 改掛到頂層），不會被當成鄰列
const categoryNodeRef = focusRescueRef();

interface CategoryTreeNodeRendererProps {
  node: CategoryTreeNode;
  depth?: number;
  selectedCategoryId: number | null;
  isExpanded: (id: number) => boolean;
  onSelect: (id: number) => void;
  onToggleExpand: (id: number, e: MouseEvent) => void;
  onEdit: (node: CategoryTreeNode, e: MouseEvent) => void;
  onDelete: (id: number, e: MouseEvent) => void;
}

export function CategoryTreeNodeRenderer({
  node,
  depth = 0,
  selectedCategoryId,
  isExpanded,
  onSelect,
  onToggleExpand,
  onEdit,
  onDelete,
}: CategoryTreeNodeRendererProps) {
  const hasChildren = node.children.length > 0;
  const expanded = isExpanded(node.id);
  const isSelected = selectedCategoryId === node.id;
  const childrenRef = useRef<HTMLDivElement>(null);

  // 收合會卸載子分類。點擊時焦點沒有移動（例如程式觸發的 click），焦點可能還在子分類裡：先交給收合鈕，
  // 不讓子分類卸載時的焦點救援把它帶到別的分類。真的滑鼠點擊在按下時就把焦點移出子分類
  // （Chromium 移到收合鈕，macOS 的 WebKit 移到父分類那一列），不會進這個分支
  const handleToggleExpand = useCallback(
    (id: number, e: MouseEvent) => {
      const toggle = e.currentTarget;
      if (childrenRef.current?.contains(document.activeElement) && toggle instanceof HTMLElement) {
        toggle.focus({ preventScroll: true });
      }
      onToggleExpand(id, e);
    },
    [onToggleExpand]
  );

  return (
    <div className="category-node" ref={categoryNodeRef} data-focus-row="category">
      <CategoryNodeItem
        node={node}
        depth={depth}
        isSelected={isSelected}
        isExpanded={expanded}
        hasChildren={hasChildren}
        onSelect={onSelect}
        onToggleExpand={handleToggleExpand}
        onEdit={onEdit}
        onDelete={onDelete}
      />

      {hasChildren && expanded && (
        <div className="category-children" ref={childrenRef}>
          {node.children.map((child) => (
            <CategoryTreeNodeRenderer
              key={child.id}
              node={child}
              depth={depth + 1}
              selectedCategoryId={selectedCategoryId}
              isExpanded={isExpanded}
              onSelect={onSelect}
              onToggleExpand={onToggleExpand}
              onEdit={onEdit}
              onDelete={onDelete}
            />
          ))}
        </div>
      )}
    </div>
  );
}
