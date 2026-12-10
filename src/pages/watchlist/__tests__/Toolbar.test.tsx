import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { Toolbar } from "../Toolbar";

describe("Toolbar", () => {
  const defaultProps = {
    onExportSaved: vi.fn(),
    onExportFailed: vi.fn(),
    onAddRepo: vi.fn(),
    onRefreshAll: vi.fn(),
    onRecalculateAll: vi.fn(),
    isRefreshing: false,
    isRecalculating: false,
    selectedCategoryId: null as number | null,
    displayedCount: 10,
    totalCount: 10,
    searchQuery: "",
    onSearchChange: vi.fn(),
    sortKey: "added_at" as const,
    sortDirection: "desc" as const,
    onSortChange: vi.fn(),
    viewMode: "list" as const,
    onViewModeChange: vi.fn(),
    isSelectionMode: false,
    onEnterSelectionMode: vi.fn(),
    onExitSelectionMode: vi.fn(),
    onSelectAll: vi.fn(),
    selectedCount: 0,
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("renders search input, add, refresh, and recalculate buttons", () => {
    render(<Toolbar {...defaultProps} />);
    expect(screen.getByTestId("watchlist-search")).toBeInTheDocument();
    expect(screen.getByTestId("add-repo-btn")).toBeInTheDocument();
    expect(screen.getByTestId("refresh-all-btn")).toBeInTheDocument();
  });

  it("calls onAddRepo when add button clicked", async () => {
    const user = userEvent.setup();
    render(<Toolbar {...defaultProps} />);
    await user.click(screen.getByTestId("add-repo-btn"));
    expect(defaultProps.onAddRepo).toHaveBeenCalled();
  });

  it("debounces search input by 300ms", async () => {
    // fake timers 才守得住 debounce：打完字不得立即呼叫、299ms 仍不得呼叫、
    // 滿 300ms 才以最終值呼叫一次。只 waitFor(被呼叫) 的話，拔掉 debounce 也綠。
    vi.useFakeTimers();
    try {
      render(<Toolbar {...defaultProps} />);

      const input = screen.getByTestId("watchlist-search");
      // fireEvent.change 是同步事件，避免 userEvent 與 fake timers 的互鎖
      fireEvent.change(input, { target: { value: "re" } });
      fireEvent.change(input, { target: { value: "react" } });
      expect(defaultProps.onSearchChange).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(299);
      expect(defaultProps.onSearchChange).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(defaultProps.onSearchChange).toHaveBeenCalledTimes(1);
      expect(defaultProps.onSearchChange).toHaveBeenCalledWith("react");
    } finally {
      vi.useRealTimers();
    }
  });

  it("marks refresh all unavailable without disabling it while refreshing, and a press does not refresh", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<Toolbar {...defaultProps} isRefreshing={true} />);
    const button = screen.getByTestId("refresh-all-btn");
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).not.toBeDisabled();
    await user.click(button);
    expect(defaultProps.onRefreshAll).not.toHaveBeenCalled();

    rerender(<Toolbar {...defaultProps} isRefreshing={false} />);
    expect(button).toHaveAttribute("aria-disabled", "false");
    await user.click(button);
    expect(defaultProps.onRefreshAll).toHaveBeenCalledTimes(1);
  });

  it("marks recalculate unavailable without disabling it while recalculating, and a press does not recalculate", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<Toolbar {...defaultProps} isRecalculating={true} />);
    const button = screen.getByRole("button", { name: "Recalculate" });
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).not.toBeDisabled();
    await user.click(button);
    expect(defaultProps.onRecalculateAll).not.toHaveBeenCalled();

    rerender(<Toolbar {...defaultProps} isRecalculating={false} />);
    expect(button).toHaveAttribute("aria-disabled", "false");
    await user.click(button);
    expect(defaultProps.onRecalculateAll).toHaveBeenCalledTimes(1);
  });

  it("disables refresh all and recalculate when the watchlist is empty", () => {
    render(<Toolbar {...defaultProps} totalCount={0} displayedCount={0} />);
    expect(screen.getByTestId("refresh-all-btn")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Recalculate" })).toBeDisabled();
  });

  it("shows filter indicator when category is selected", () => {
    render(<Toolbar {...defaultProps} selectedCategoryId={1} displayedCount={3} totalCount={10} />);
    expect(screen.getByText(/3.*10/)).toBeInTheDocument();
  });

  it("shows filter indicator when search query exists", () => {
    render(<Toolbar {...defaultProps} searchQuery="react" displayedCount={5} totalCount={10} />);
    expect(screen.getByText(/5.*10/)).toBeInTheDocument();
  });

  it("does not show filter indicator when no filter active", () => {
    render(<Toolbar {...defaultProps} />);
    expect(screen.queryByText(/Showing/)).not.toBeInTheDocument();
  });

  it("shows localized aria-label on sort direction indicator", () => {
    render(<Toolbar {...defaultProps} sortKey="stars" sortDirection="desc" />);
    expect(screen.getByLabelText("Descending")).toBeInTheDocument();
  });

  it("shows ascending aria-label when sort direction is asc", () => {
    render(<Toolbar {...defaultProps} sortKey="stars" sortDirection="asc" />);
    expect(screen.getByLabelText("Ascending")).toBeInTheDocument();
  });

  it("names the sort arrow as an image, so the button reads the direction instead of the arrow", () => {
    // 沒有 role 的 span 不允許有名稱：報讀軟體可能不理 aria-label、直接念箭頭字元
    render(<Toolbar {...defaultProps} sortKey="stars" sortDirection="desc" />);
    const button = screen.getByTestId("sort-tab-stars");

    expect(within(button).getByRole("img", { name: "Descending" })).toHaveTextContent("↓");
    expect(button).toHaveAccessibleName("Stars Descending");
  });
});
