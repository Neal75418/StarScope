/**
 * 真的拖曳一列分類（鍵盤與滑鼠，@dnd-kit 用真的）：放開時照拖的那列與放到的那列呼叫 onReorder，放回原位不呼叫。
 * 送出排序與失敗時怎麼說，在 CategorySidebar.reorder.test.tsx 驗。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { DraggableCategoryList } from "../DraggableCategoryList";
import type { CategoryTreeNode } from "../../../api/types";

const ROW_HEIGHT = 40;

const node = (id: number, name: string): CategoryTreeNode => ({
  id,
  name,
  description: null,
  icon: null,
  color: null,
  sort_order: id,
  repo_count: 0,
  children: [],
});

// id 不照順序：拿第幾列當 id 的話對不上
const TREE = [node(11, "Frontend"), node(5, "Backend"), node(8, "Tools")];

const handles = () => screen.getAllByTestId("category-drag-handle");

/** 每一步之後等 dnd-kit 量完位置、換好狀態 */
const step = (send: () => void) =>
  act(async () => {
    send();
    await new Promise((resolve) => setTimeout(resolve, 60));
  });

const press = (target: Element | Document, key: string, code = key) =>
  step(() => fireEvent.keyDown(target, { key, code }));

async function dragWithKeyboard(row: number, arrows: string[]) {
  const handle = handles()[row];
  handle.focus();
  await press(handle, " ", "Space");
  for (const arrow of arrows) await press(document, arrow);
  await press(document, " ", "Space");
}

/** 按住把手，往下（負的是往上）拖 distance 像素，先不放開；回傳放開的動作 */
async function grabWithMouse(row: number, distance: number) {
  const from = row * ROW_HEIGHT + 5;
  const at = (clientY: number) => ({ isPrimary: true, button: 0, clientX: 5, clientY });
  await step(() => fireEvent.pointerDown(handles()[row], at(from)));
  // 先移一小段讓拖曳開始（要移超過 8 像素），再移到定點
  await step(() => fireEvent.pointerMove(document, at(from + Math.sign(distance) * 10)));
  await step(() => fireEvent.pointerMove(document, at(from + distance)));
  return () => step(() => fireEvent.pointerUp(document, at(from + distance)));
}

async function dragWithMouse(row: number, distance: number) {
  const drop = await grabWithMouse(row, distance);
  await drop();
}

/** 按 Esc，回傳它有沒有被擋下（沒擋下的 Esc，macOS 會拿去退出全螢幕） */
async function escapeIsKept() {
  let kept = false;
  await step(() => {
    kept = !fireEvent.keyDown(document.body, { key: "Escape", code: "Escape" });
  });
  return kept;
}

describe("DraggableCategoryList", () => {
  const onReorder = vi.fn(() => Promise.resolve());

  beforeEach(() => {
    onReorder.mockClear();
    // jsdom 沒有版面、每個元素的位置都是 0，dnd-kit 會一律當成放到第一列：給假的，每列高 40、照順序往下排
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element
    ) {
      const row = handles().findIndex(
        (handle) => this.contains(handle) || handle.parentElement?.contains(this) === true
      );
      return new DOMRect(0, Math.max(row, 0) * ROW_HEIGHT, 200, ROW_HEIGHT);
    });
    render(
      <DraggableCategoryList
        tree={TREE}
        selectedCategoryId={null}
        isExpanded={() => false}
        onSelect={vi.fn()}
        onToggleExpand={vi.fn()}
        onEdit={vi.fn()}
        onDelete={vi.fn()}
        onReorder={onReorder}
      />
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ["the first row down one", 0, ["ArrowDown"], [11, 5]],
    ["the first row to the end", 0, ["ArrowDown", "ArrowDown"], [11, 8]],
    ["the last row up one", 2, ["ArrowUp"], [8, 5]],
  ])("moves %s with the keyboard", async (_what, row, arrows, expected) => {
    await dragWithKeyboard(row, arrows);

    expect(onReorder.mock.calls).toEqual([expected]);
  });

  it.each([
    ["the first row down one", 0, ROW_HEIGHT, [11, 5]],
    ["the last row to the top", 2, -2 * ROW_HEIGHT, [8, 11]],
  ])("moves %s with the mouse", async (_what, row, distance, expected) => {
    await dragWithMouse(row, distance);

    expect(onReorder.mock.calls).toEqual([expected]);
  });

  it.each([
    ["the keyboard", () => dragWithKeyboard(1, ["ArrowDown", "ArrowUp"])],
    ["the mouse", () => dragWithMouse(1, 12)],
  ])("does nothing when a row is dropped back where it was with %s", async (_with, drag) => {
    await drag();

    expect(onReorder).not.toHaveBeenCalled();
  });

  it("cancels a mouse drag with Escape without leaving macOS fullscreen", async () => {
    const drop = await grabWithMouse(0, ROW_HEIGHT);

    expect(await escapeIsKept()).toBe(true);
    await drop();

    expect(onReorder).not.toHaveBeenCalled();
    expect(await escapeIsKept()).toBe(false); // 取消之後沒有在拖曳，Esc 照系統的意思
  });

  it("leaves Escape to the system once a row has been dropped", async () => {
    await dragWithMouse(0, ROW_HEIGHT);

    expect(await escapeIsKept()).toBe(false);
  });

  it("leaves Escape to the system after a flick that ends before React redraws", async () => {
    // dnd-kit 這時叫了 onDragStart，卻不會叫 onDragEnd 或 onDragCancel
    const at = (clientY: number) => ({ isPrimary: true, button: 0, clientX: 5, clientY });
    await step(() => {
      fireEvent.pointerDown(handles()[0], at(5));
      fireEvent.pointerMove(document, at(5 + ROW_HEIGHT));
      fireEvent.pointerUp(document, at(5 + ROW_HEIGHT));
    });

    expect(await escapeIsKept()).toBe(false);
  });
});
