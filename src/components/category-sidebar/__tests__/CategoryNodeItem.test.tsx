import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { CategoryNodeItem } from "../CategoryNodeItem";
import type { CategoryTreeNode } from "../../../api/client";

function makeNode(overrides: Partial<CategoryTreeNode> = {}): CategoryTreeNode {
  return {
    id: 1,
    name: "Frontend",
    description: null,
    icon: null,
    color: null,
    sort_order: 0,
    repo_count: 5,
    children: [],
    ...overrides,
  };
}

describe("CategoryNodeItem", () => {
  const defaultProps = {
    node: makeNode(),
    depth: 0,
    isSelected: false,
    isExpanded: false,
    hasChildren: false,
    onSelect: vi.fn(),
    onToggleExpand: vi.fn(),
    onEdit: vi.fn(),
    onDelete: vi.fn(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("renders node name and repo count", () => {
    render(<CategoryNodeItem {...defaultProps} />);
    expect(screen.getByText("Frontend")).toBeInTheDocument();
    expect(screen.getByText("5")).toBeInTheDocument();
  });

  it("calls onSelect when clicked", async () => {
    const user = userEvent.setup();
    render(<CategoryNodeItem {...defaultProps} />);
    await user.click(screen.getByText("Frontend"));
    expect(defaultProps.onSelect).toHaveBeenCalledWith(1);
  });

  it("calls onSelect on Enter key", () => {
    const { container } = render(<CategoryNodeItem {...defaultProps} />);
    const item = container.querySelector(".category-item") as HTMLElement;
    fireEvent.keyDown(item, { key: "Enter" });
    expect(defaultProps.onSelect).toHaveBeenCalledWith(1);
  });

  it("calls onSelect on Space key", () => {
    const { container } = render(<CategoryNodeItem {...defaultProps} />);
    const item = container.querySelector(".category-item") as HTMLElement;
    fireEvent.keyDown(item, { key: " " });
    expect(defaultProps.onSelect).toHaveBeenCalledWith(1);
  });

  it("does not call onSelect on other keys", () => {
    const { container } = render(<CategoryNodeItem {...defaultProps} />);
    const item = container.querySelector(".category-item") as HTMLElement;
    fireEvent.keyDown(item, { key: "Escape" });
    expect(defaultProps.onSelect).not.toHaveBeenCalled();
  });

  it("shows expand button when hasChildren is true", () => {
    render(<CategoryNodeItem {...defaultProps} hasChildren={true} />);
    expect(screen.getByLabelText("Expand")).toBeInTheDocument();
  });

  it("shows collapse indicator when expanded", () => {
    render(<CategoryNodeItem {...defaultProps} hasChildren={true} isExpanded={true} />);
    expect(screen.getByLabelText("Collapse")).toBeInTheDocument();
  });

  it("calls onToggleExpand when expand button clicked", async () => {
    const user = userEvent.setup();
    render(<CategoryNodeItem {...defaultProps} hasChildren={true} />);
    await user.click(screen.getByLabelText("Expand"));
    expect(defaultProps.onToggleExpand).toHaveBeenCalledWith(1, expect.any(Object));
  });

  it("calls onEdit when edit button clicked", async () => {
    const user = userEvent.setup();
    render(<CategoryNodeItem {...defaultProps} />);
    await user.click(screen.getByTitle("Edit category"));
    expect(defaultProps.onEdit).toHaveBeenCalledWith(defaultProps.node, expect.any(Object));
  });

  it("calls onDelete when delete button clicked", async () => {
    const user = userEvent.setup();
    render(<CategoryNodeItem {...defaultProps} />);
    await user.click(screen.getByTitle("Delete category"));
    expect(defaultProps.onDelete).toHaveBeenCalledWith(1, expect.any(Object));
  });

  // 整列也聽 Enter／Space（選取分類）。焦點在列內的按鈕上時不能把按鍵攔走，否則按鈕用鍵盤按不下去
  it.each([
    ["Edit category", "onEdit", "{Enter}"],
    ["Edit category", "onEdit", " "],
    ["Delete category", "onDelete", "{Enter}"],
    ["Delete category", "onDelete", " "],
  ] as const)("activates the %s button (%s) with key %j", async (title, handler, key) => {
    const user = userEvent.setup();
    render(<CategoryNodeItem {...defaultProps} />);
    screen.getByTitle(title).focus();

    await user.keyboard(key);

    expect(defaultProps[handler]).toHaveBeenCalledTimes(1);
  });

  it.each(["{Enter}", " "])("activates the expand button with key %j", async (key) => {
    const user = userEvent.setup();
    render(<CategoryNodeItem {...defaultProps} hasChildren={true} />);
    screen.getByLabelText("Expand").focus();

    await user.keyboard(key);

    expect(defaultProps.onToggleExpand).toHaveBeenCalledTimes(1);
  });

  // 按住不放時 keydown 會一直重複：每一下都選的話，按多久就選幾次
  describe("holding a key on the row", () => {
    const row = (container: HTMLElement) =>
      container.querySelector(".category-item") as HTMLElement;

    it("selects it once for one press of Enter", async () => {
      const user = userEvent.setup();
      const { container } = render(<CategoryNodeItem {...defaultProps} />);
      row(container).focus();

      await user.keyboard("{Enter}");

      expect(defaultProps.onSelect).toHaveBeenCalledTimes(1);
    });

    it("selects it once while Enter is held", async () => {
      const user = userEvent.setup();
      const { container } = render(<CategoryNodeItem {...defaultProps} />);
      row(container).focus();

      await user.keyboard("{Enter>5/}");

      expect(defaultProps.onSelect).toHaveBeenCalledTimes(1);
    });

    it("selects it once while Enter is held on a platform that does not mark the repeats", () => {
      // 舊版 WebKitGTK 按住時每一下的 repeat 都是 false：只看 repeat 的話每一下都會選
      const { container } = render(<CategoryNodeItem {...defaultProps} />);
      row(container).focus();

      for (let i = 0; i < 3; i++) fireEvent.keyDown(row(container), { key: "Enter" });
      fireEvent.keyUp(row(container), { key: "Enter" });

      expect(defaultProps.onSelect).toHaveBeenCalledTimes(1);
    });
  });

  it("applies selected class when isSelected", () => {
    const { container } = render(<CategoryNodeItem {...defaultProps} isSelected={true} />);
    expect(container.querySelector(".category-item.selected")).toBeInTheDocument();
  });

  it("renders icon when node has icon", () => {
    render(<CategoryNodeItem {...defaultProps} node={makeNode({ icon: "🎨" })} />);
    expect(screen.getByText("🎨")).toBeInTheDocument();
  });

  it("applies color to name when node has color", () => {
    render(<CategoryNodeItem {...defaultProps} node={makeNode({ color: "#ff0000" })} />);
    const nameEl = screen.getByText("Frontend");
    expect(nameEl).toHaveStyle({ color: "#ff0000" });
  });

  it("indents based on depth", () => {
    const { container } = render(<CategoryNodeItem {...defaultProps} depth={2} />);
    const item = container.querySelector(".category-item");
    expect(item).toHaveStyle({ paddingLeft: "40px" }); // 2 * 16 + 8
  });
});
