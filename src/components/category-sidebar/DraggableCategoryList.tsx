/**
 * 可拖曳排序的分類列表（僅頂層分類）。
 * 使用 @dnd-kit/sortable 實作。
 */

import { useCallback, useMemo } from "react";
import type { MouseEvent } from "react";
import {
  DndContext,
  closestCenter,
  KeyboardSensor,
  PointerSensor,
  useDndContext,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { CategoryTreeNode } from "../../api/client";
import { useEscapeKey } from "../../hooks/useEscapeKey";
import { useI18n } from "../../i18n";
import { CategoryTreeNodeRenderer } from "./CategoryTreeNodeRenderer";

interface DraggableCategoryListProps {
  tree: CategoryTreeNode[];
  selectedCategoryId: number | null;
  isExpanded: (id: number) => boolean;
  onSelect: (id: number) => void;
  onToggleExpand: (id: number, e: MouseEvent) => void;
  onEdit: (node: CategoryTreeNode, e: MouseEvent) => void;
  onDelete: (id: number, e: MouseEvent) => void;
  onReorder: (activeId: number, overId: number) => Promise<void>;
}

function SortableCategoryNode({
  node,
  selectedCategoryId,
  isExpanded,
  onSelect,
  onToggleExpand,
  onEdit,
  onDelete,
}: Omit<DraggableCategoryListProps, "tree" | "onReorder"> & { node: CategoryTreeNode }) {
  const { t } = useI18n();
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: node.id,
  });

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.5 : 1,
  };

  return (
    <div ref={setNodeRef} style={style} {...attributes}>
      <div className="category-drag-wrapper">
        <button
          className="category-drag-handle"
          data-testid="category-drag-handle"
          {...listeners}
          aria-label={t.categories.dragToReorder}
          title={t.categories.dragToReorder}
          type="button"
        >
          ⠿
        </button>
        <div className="category-drag-content">
          <CategoryTreeNodeRenderer
            node={node}
            selectedCategoryId={selectedCategoryId}
            isExpanded={isExpanded}
            onSelect={onSelect}
            onToggleExpand={onToggleExpand}
            onEdit={onEdit}
            onDelete={onDelete}
          />
        </div>
      </div>
    </div>
  );
}

/**
 * 用滑鼠拖曳時按 Esc，dnd-kit 會取消拖曳但不擋下按鍵；取消由它做，這裡只負責擋下（為什麼要擋見 useEscapeKey）。
 * 讀 dnd-kit 自己的狀態，不靠 onDragStart／onDragEnd 記：快速一撥就放開時，它只叫 onDragStart。
 */
function KeepEscapeWhileDragging() {
  const { active } = useDndContext();
  useEscapeKey(null, active !== null);
  return null;
}

export function DraggableCategoryList({
  tree,
  selectedCategoryId,
  isExpanded,
  onSelect,
  onToggleExpand,
  onEdit,
  onDelete,
  onReorder,
}: DraggableCategoryListProps) {
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 8 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  );

  const itemIds = useMemo(() => tree.map((n) => n.id), [tree]);

  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      const { active, over } = event;
      if (over && active.id !== over.id) {
        void onReorder(active.id as number, over.id as number); // 錯誤由 hook 的 onError 回報
      }
    },
    [onReorder]
  );

  return (
    <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
      <KeepEscapeWhileDragging />
      <SortableContext items={itemIds} strategy={verticalListSortingStrategy}>
        {tree.map((node) => (
          <SortableCategoryNode
            key={node.id}
            node={node}
            selectedCategoryId={selectedCategoryId}
            isExpanded={isExpanded}
            onSelect={onSelect}
            onToggleExpand={onToggleExpand}
            onEdit={onEdit}
            onDelete={onDelete}
          />
        ))}
      </SortableContext>
    </DndContext>
  );
}
