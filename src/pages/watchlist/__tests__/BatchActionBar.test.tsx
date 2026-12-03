import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { BatchActionBar } from "../BatchActionBar";

describe("BatchActionBar", () => {
  const mockCategoryTree = [
    {
      id: 1,
      name: "Frontend",
      description: null,
      icon: null,
      color: null,
      sort_order: 0,
      repo_count: 0,
      children: [],
    },
    {
      id: 2,
      name: "Backend",
      description: null,
      icon: null,
      color: null,
      sort_order: 1,
      repo_count: 0,
      children: [
        {
          id: 3,
          name: "API",
          description: null,
          icon: null,
          color: null,
          sort_order: 0,
          repo_count: 0,
          children: [],
        },
      ],
    },
  ];

  const defaultProps = {
    selectedCount: 3,
    isProcessing: false,
    onBatchAddToCategory: vi
      .fn()
      .mockResolvedValue({ success: 3, failed: 0, total: 3, failedIds: [] }),
    onBatchRefresh: vi.fn().mockResolvedValue({ success: 3, failed: 0, total: 3 }),
    onBatchRemove: vi.fn().mockResolvedValue({ success: 3, failed: 0, total: 3, failedIds: [] }),
    onPruneSelection: vi.fn(),
    onDone: vi.fn(),
    onError: vi.fn(),
    categoryTree: mockCategoryTree,
    categoryLoad: { ready: true, failed: false, inProgress: false, retry: vi.fn() },
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("renders when selectedCount > 0", () => {
    render(<BatchActionBar {...defaultProps} />);
    expect(screen.getByTestId("batch-action-bar")).toBeInTheDocument();
    expect(screen.getByText(/3 selected/)).toBeInTheDocument();
  });

  it.each([
    [
      "cannot be read",
      { ready: false, failed: true, inProgress: false },
      "Couldn't load the categories.",
    ],
    ["are still loading", { ready: false, failed: false, inProgress: true }, "Loading..."],
    [
      "do not exist yet",
      { ready: true, failed: false, inProgress: false },
      "No categories yet. Click + next to Categories to create one.",
    ],
  ] as const)(
    "lets Add to Category open and says why there is nothing to pick when the categories %s",
    async (_why, state, message) => {
      // 停用的話看不出原因：讀不到、還在讀、真的沒有分類看起來都一樣
      const user = userEvent.setup();
      render(
        <BatchActionBar
          {...defaultProps}
          categoryTree={[]}
          categoryLoad={{ ...state, retry: vi.fn() }}
        />
      );

      const button = screen.getByTestId("batch-add-to-category");
      expect(button).toBeEnabled();
      await user.click(button);

      expect(screen.getByTestId("batch-category-picker")).toHaveTextContent(message);
      expect(screen.queryByRole("menuitem")).not.toBeInTheDocument();
    }
  );

  it.each([
    ["has categories to pick", mockCategoryTree, "menu", 1],
    // 沒有分類時打開的只是一段說明：aria-haspopup 的 true 等於 menu，不能給
    ["has nothing to pick", [], null, 0],
  ] as const)("announces a menu only when it %s", async (_when, tree, haspopup, menus) => {
    const user = userEvent.setup();
    render(<BatchActionBar {...defaultProps} categoryTree={[...tree]} />);
    const button = screen.getByTestId("batch-add-to-category");
    expect(button.getAttribute("aria-haspopup")).toBe(haspopup);

    await user.click(button);

    expect(screen.queryAllByRole("menu")).toHaveLength(menus);
    expect(button).toHaveAttribute("aria-controls", screen.getByTestId("batch-category-picker").id);
  });

  it("shows Retrying… in the picker while the categories are read again", async () => {
    const user = userEvent.setup();
    render(
      <BatchActionBar
        {...defaultProps}
        categoryTree={[]}
        categoryLoad={{ ready: false, failed: true, inProgress: true, retry: vi.fn() }}
      />
    );
    await user.click(screen.getByTestId("batch-add-to-category"));
    expect(
      within(screen.getByTestId("batch-category-picker")).getByRole("button", {
        name: "Retrying…",
      })
    ).toBeInTheDocument();
  });

  it("still says there are no categories while an empty category list is read again in the background", async () => {
    const user = userEvent.setup();
    render(
      <BatchActionBar
        {...defaultProps}
        categoryTree={[]}
        categoryLoad={{ ready: true, failed: false, inProgress: true, retry: vi.fn() }}
      />
    );
    await user.click(screen.getByTestId("batch-add-to-category"));
    expect(screen.getByTestId("batch-category-picker")).toHaveTextContent(
      "No categories yet. Click + next to Categories to create one."
    );
  });

  it("says the categories could not be read when there were none and reading them again fails", async () => {
    // 選單裡沒有任何之前讀到的東西（空的說明收起來了）：說讀不到，不說「顯示的是之前讀到的內容」
    const user = userEvent.setup();
    render(
      <BatchActionBar
        {...defaultProps}
        categoryTree={[]}
        categoryLoad={{ ready: true, failed: true, inProgress: false, retry: vi.fn() }}
      />
    );
    await user.click(screen.getByTestId("batch-add-to-category"));
    expect(screen.getByTestId("batch-category-picker")).toHaveTextContent(
      "Couldn't load the categories."
    );
  });

  it("retries reading the categories from the picker", async () => {
    const user = userEvent.setup();
    const retry = vi.fn();
    render(
      <BatchActionBar
        {...defaultProps}
        categoryTree={[]}
        categoryLoad={{ ready: false, failed: true, inProgress: false, retry }}
      />
    );
    await user.click(screen.getByTestId("batch-add-to-category"));

    await user.click(
      within(screen.getByTestId("batch-category-picker")).getByRole("button", { name: "Retry" })
    );

    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("still lists the categories already on screen when reading them again fails", async () => {
    // 重讀失敗時手上的分類樹還在：照樣能加（側欄另外說沒有更新成功）
    const user = userEvent.setup();
    render(
      <BatchActionBar
        {...defaultProps}
        categoryLoad={{ ready: true, failed: true, inProgress: false, retry: vi.fn() }}
      />
    );
    await user.click(screen.getByTestId("batch-add-to-category"));
    expect(screen.getAllByRole("menuitem")).toHaveLength(3);
  });

  it("does not render when selectedCount is 0", () => {
    render(<BatchActionBar {...defaultProps} selectedCount={0} />);
    expect(screen.queryByTestId("batch-action-bar")).not.toBeInTheDocument();
  });

  it("calls onBatchRefresh and onDone when refresh clicked", async () => {
    const user = userEvent.setup();
    render(<BatchActionBar {...defaultProps} />);

    await user.click(screen.getByTestId("batch-refresh"));
    expect(defaultProps.onBatchRefresh).toHaveBeenCalled();
  });

  it("calls onBatchRemove and onDone when remove clicked and confirmed", async () => {
    const user = userEvent.setup();
    render(<BatchActionBar {...defaultProps} />);

    await user.click(screen.getByTestId("batch-remove"));
    // ConfirmDialog 應出現
    const confirmBtn = screen.getByRole("button", { name: "Confirm" });
    expect(confirmBtn).toBeInTheDocument();
    await user.click(confirmBtn);
    expect(defaultProps.onBatchRemove).toHaveBeenCalled();
  });

  it("does not call onBatchRemove when remove cancelled", async () => {
    const user = userEvent.setup();
    render(<BatchActionBar {...defaultProps} />);

    await user.click(screen.getByTestId("batch-remove"));
    // ConfirmDialog 應出現，點取消
    const cancelBtn = screen.getByRole("button", { name: "Cancel" });
    await user.click(cancelBtn);
    expect(defaultProps.onBatchRemove).not.toHaveBeenCalled();
  });

  it("shows category picker when add-to-category clicked", async () => {
    const user = userEvent.setup();
    render(<BatchActionBar {...defaultProps} />);

    await user.click(screen.getByTestId("batch-add-to-category"));
    expect(screen.getByTestId("batch-category-picker")).toBeInTheDocument();
    expect(screen.getByText("Frontend")).toBeInTheDocument();
    expect(screen.getByText("Backend")).toBeInTheDocument();
    expect(screen.getByText("API")).toBeInTheDocument();
  });

  it("calls onBatchAddToCategory with category id when category selected", async () => {
    const user = userEvent.setup();
    render(<BatchActionBar {...defaultProps} />);

    await user.click(screen.getByTestId("batch-add-to-category"));
    await user.click(screen.getByText("Frontend"));
    expect(defaultProps.onBatchAddToCategory).toHaveBeenCalledWith(1);
  });

  describe("category menu from the keyboard", () => {
    const menuItem = (name: string) => screen.getByRole("menuitem", { name });

    it("moves focus to the first category when it opens", async () => {
      const user = userEvent.setup();
      render(<BatchActionBar {...defaultProps} />);

      await user.click(screen.getByTestId("batch-add-to-category"));

      expect(menuItem("Frontend")).toHaveFocus();
    });

    it("moves between the categories with the arrow keys, Home and End", async () => {
      const user = userEvent.setup();
      render(<BatchActionBar {...defaultProps} />);
      await user.click(screen.getByTestId("batch-add-to-category"));

      await user.keyboard("{ArrowDown}");
      expect(menuItem("Backend")).toHaveFocus();
      await user.keyboard("{ArrowDown}{ArrowDown}");
      expect(menuItem("Frontend")).toHaveFocus();
      await user.keyboard("{ArrowUp}");
      expect(menuItem("API")).toHaveFocus();
      await user.keyboard("{Home}");
      expect(menuItem("Frontend")).toHaveFocus();
      await user.keyboard("{End}");
      expect(menuItem("API")).toHaveFocus();
    });

    it("moves focus into the menu when the categories arrive while it is open", async () => {
      const user = userEvent.setup();
      const { rerender } = render(<BatchActionBar {...defaultProps} categoryTree={[]} />);
      await user.click(screen.getByTestId("batch-add-to-category"));
      expect(screen.getByTestId("batch-add-to-category")).toHaveFocus();

      rerender(<BatchActionBar {...defaultProps} />);

      expect(menuItem("Frontend")).toHaveFocus();
    });

    it("closes on Esc and returns focus to its button", async () => {
      const user = userEvent.setup();
      render(<BatchActionBar {...defaultProps} />);
      await user.click(screen.getByTestId("batch-add-to-category"));

      await user.keyboard("{Escape}");

      expect(screen.queryByTestId("batch-category-picker")).not.toBeInTheDocument();
      expect(screen.getByTestId("batch-add-to-category")).toHaveFocus();
    });

    it("adds to the category chosen from the keyboard and closes", async () => {
      const user = userEvent.setup();
      render(<BatchActionBar {...defaultProps} />);
      await user.click(screen.getByTestId("batch-add-to-category"));

      await user.keyboard("{ArrowDown}{Enter}");

      expect(defaultProps.onBatchAddToCategory).toHaveBeenCalledWith(2);
      expect(screen.queryByTestId("batch-category-picker")).not.toBeInTheDocument();
    });

    it("closes when the user tabs out of it, leaving focus where it went", async () => {
      // 以前 Tab 到「刷新」按 Enter 時選單還開著，處理中也還點得到分類
      const user = userEvent.setup();
      render(<BatchActionBar {...defaultProps} />);
      await user.click(screen.getByTestId("batch-add-to-category"));
      menuItem("API").focus();

      await user.tab();

      expect(screen.queryByTestId("batch-category-picker")).not.toBeInTheDocument();
      expect(screen.getByTestId("batch-refresh")).toHaveFocus();
    });
  });

  it("disables buttons when processing", () => {
    render(<BatchActionBar {...defaultProps} isProcessing={true} />);
    expect(screen.getByTestId("batch-refresh")).toBeDisabled();
    expect(screen.getByTestId("batch-remove")).toBeDisabled();
  });

  it("calls onDone on full success (refresh)", async () => {
    const user = userEvent.setup();
    render(<BatchActionBar {...defaultProps} />);

    await user.click(screen.getByTestId("batch-refresh"));
    expect(defaultProps.onDone).toHaveBeenCalled();
    expect(defaultProps.onError).not.toHaveBeenCalled();
  });

  it("calls onError on partial failure (refresh)", async () => {
    const user = userEvent.setup();
    const props = {
      ...defaultProps,
      onBatchRefresh: vi.fn().mockResolvedValue({ success: 1, failed: 2, total: 3 }),
    };
    render(<BatchActionBar {...props} />);

    await user.click(screen.getByTestId("batch-refresh"));
    expect(props.onDone).not.toHaveBeenCalled();
    expect(props.onError).toHaveBeenCalledWith(expect.stringContaining("1"));
  });

  it("prunes selection to failed IDs on partial remove", async () => {
    const user = userEvent.setup();
    const props = {
      ...defaultProps,
      onBatchRemove: vi.fn().mockResolvedValue({ success: 2, failed: 1, total: 3, failedIds: [3] }),
    };
    render(<BatchActionBar {...props} />);

    await user.click(screen.getByTestId("batch-remove"));
    const confirmBtn = screen.getByRole("button", { name: "Confirm" });
    await user.click(confirmBtn);

    expect(props.onPruneSelection).toHaveBeenCalledWith([3]);
    expect(props.onDone).not.toHaveBeenCalled();
    expect(props.onError).toHaveBeenCalled();
  });

  it("keeps confirm dialog open while remove is in-flight", async () => {
    const user = userEvent.setup();
    const props = {
      ...defaultProps,
      onBatchRemove: vi.fn().mockReturnValue(new Promise(() => {})), // never resolves
    };
    render(<BatchActionBar {...props} />);

    await user.click(screen.getByTestId("batch-remove"));
    const confirmBtn = screen.getByRole("button", { name: "Confirm" });
    await user.click(confirmBtn);

    // Dialog should still be visible (not dismissed prematurely)
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
  });

  it("prunes selection to failed IDs on partial add-to-category", async () => {
    const user = userEvent.setup();
    const props = {
      ...defaultProps,
      onBatchAddToCategory: vi
        .fn()
        .mockResolvedValue({ success: 2, failed: 1, total: 3, failedIds: [3] }),
    };
    render(<BatchActionBar {...props} />);

    await user.click(screen.getByTestId("batch-add-to-category"));
    await user.click(screen.getByText("Frontend"));

    expect(props.onPruneSelection).toHaveBeenCalledWith([3]);
    expect(props.onDone).not.toHaveBeenCalled();
    expect(props.onError).toHaveBeenCalled();
  });

  it("calls onError on full failure (remove)", async () => {
    const user = userEvent.setup();
    const props = {
      ...defaultProps,
      onBatchRemove: vi
        .fn()
        .mockResolvedValue({ success: 0, failed: 3, total: 3, failedIds: [1, 2, 3] }),
    };
    render(<BatchActionBar {...props} />);

    await user.click(screen.getByTestId("batch-remove"));
    const confirmBtn = screen.getByRole("button", { name: "Confirm" });
    await user.click(confirmBtn);
    expect(props.onDone).not.toHaveBeenCalled();
    expect(props.onError).toHaveBeenCalled();
  });

  // GitHub 限流時後面的沒有送出：說配額用完、稍後再試，不說「部分項目失敗」讓人馬上重按
  it("says GitHub's quota stopped the batch (remove)", async () => {
    const user = userEvent.setup();
    const props = {
      ...defaultProps,
      onBatchRemove: vi.fn().mockResolvedValue({
        success: 1,
        failed: 2,
        total: 3,
        failedIds: [2, 3],
        rateLimited: true,
      }),
    };
    render(<BatchActionBar {...props} />);

    await user.click(screen.getByTestId("batch-remove"));
    await user.click(screen.getByRole("button", { name: "Confirm" }));

    expect(props.onPruneSelection).toHaveBeenCalledWith([2, 3]);
    expect(props.onError).toHaveBeenCalledWith(
      "Completed 1 of 3 — GitHub's API quota is used up, so the rest weren't done. Try again later."
    );
  });

  it("says GitHub's quota stopped the batch (remove, nothing done)", async () => {
    const user = userEvent.setup();
    const props = {
      ...defaultProps,
      onBatchRemove: vi.fn().mockResolvedValue({
        success: 0,
        failed: 3,
        total: 3,
        failedIds: [1, 2, 3],
        rateLimited: true,
      }),
    };
    render(<BatchActionBar {...props} />);

    await user.click(screen.getByTestId("batch-remove"));
    await user.click(screen.getByRole("button", { name: "Confirm" }));

    expect(props.onError).toHaveBeenCalledWith(
      "Completed 0 of 3 — GitHub's API quota is used up, so the rest weren't done. Try again later."
    );
  });

  it("says GitHub's quota stopped the batch (refresh)", async () => {
    const user = userEvent.setup();
    const props = {
      ...defaultProps,
      onBatchRefresh: vi
        .fn()
        .mockResolvedValue({ success: 2, failed: 1, total: 3, rateLimited: true }),
    };
    render(<BatchActionBar {...props} />);

    await user.click(screen.getByTestId("batch-refresh"));

    expect(props.onError).toHaveBeenCalledWith(
      "Completed 2 of 3 — GitHub's API quota is used up, so the rest weren't done. Try again later."
    );
  });
});
