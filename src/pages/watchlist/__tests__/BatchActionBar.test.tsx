import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { BatchActionBar } from "../BatchActionBar";
import { translations } from "../../../i18n/translations";
import { ApiError } from "../../../api/types";

const t = translations.en;
const NO_FAILURES = { timedOut: 0, goneFromGitHub: 0, quota: 0, other: 0 };
/** 後端分不出原因的失敗 */
const serverError = () => new ApiError(500, "Internal error");
const authFailed = () => new ApiError(502, "GitHub authentication failed", "GITHUB_AUTH_FAILED");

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
      .mockResolvedValue({ success: 3, failed: 0, total: 3, doneIds: [1, 2, 3] }),
    onBatchRefresh: vi.fn().mockResolvedValue({
      success: 3,
      failed: 0,
      total: 3,
      doneIds: [1, 2, 3],
      failures: NO_FAILURES,
      otherErrors: [],
    }),
    onBatchRemove: vi.fn().mockResolvedValue({
      success: 3,
      failed: 0,
      total: 3,
      doneIds: [1, 2, 3],
      failures: NO_FAILURES,
      otherErrors: [],
    }),
    onDeselect: vi.fn(),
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
      expect(button).toHaveAttribute("aria-disabled", "false");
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
    // 是選單時指向 role=menu 那一層（重讀失敗的說明在它外面）；只是說明時指向那段說明
    const controlled = menus
      ? screen.getByRole("menu")
      : screen.getByTestId("batch-category-picker");
    expect(controlled.id).not.toBe("");
    expect(button).toHaveAttribute("aria-controls", controlled.id);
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

  it("still lists the categories already on screen when reading them again fails, and says so", async () => {
    // 重讀失敗時手上的分類樹還在：照樣能加。列的是上次讀到的，選單裡也要說（側欄可能在畫面外），並給重試
    const user = userEvent.setup();
    const retry = vi.fn();
    render(
      <BatchActionBar
        {...defaultProps}
        categoryLoad={{ ready: true, failed: true, inProgress: false, retry }}
      />
    );
    await user.click(screen.getByTestId("batch-add-to-category"));
    expect(screen.getAllByRole("menuitem")).toHaveLength(3);
    const picker = screen.getByTestId("batch-category-picker");
    expect(picker).toHaveTextContent(t.categories.refreshFailed);
    // 說明與重試鈕不在選單裡：role=menu 裡只能放 menuitem
    expect(within(screen.getByRole("menu")).queryByRole("button")).toBeNull();
    await user.click(within(picker).getByRole("button", { name: t.common.retry }));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("does not say the categories are out of date when reading them again worked", async () => {
    const user = userEvent.setup();
    render(<BatchActionBar {...defaultProps} />);
    await user.click(screen.getByTestId("batch-add-to-category"));
    expect(screen.getByTestId("batch-category-picker")).not.toHaveTextContent(
      t.categories.refreshFailed
    );
  });

  // 選取變成 0 時這一列不畫：開著的確認框與選單不收的話，之後一選到東西又跳出來
  it("does not bring the remove confirmation back after the selection became empty", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<BatchActionBar {...defaultProps} />);
    await user.click(screen.getByTestId("batch-remove"));
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();

    rerender(<BatchActionBar {...defaultProps} selectedCount={0} />);
    rerender(<BatchActionBar {...defaultProps} selectedCount={2} />);
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("does not bring the category menu back after the selection became empty", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<BatchActionBar {...defaultProps} />);
    await user.click(screen.getByTestId("batch-add-to-category"));
    expect(screen.getByTestId("batch-category-picker")).toBeInTheDocument();

    rerender(<BatchActionBar {...defaultProps} selectedCount={0} />);
    rerender(<BatchActionBar {...defaultProps} selectedCount={2} />);
    expect(screen.queryByTestId("batch-category-picker")).toBeNull();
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
    expect(defaultProps.onDone).toHaveBeenCalledWith([1, 2, 3]);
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
    expect(defaultProps.onDone).toHaveBeenCalledWith([1, 2, 3]);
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

    it("holding Enter on its button opens the menu once without adding to a category", async () => {
      // 選單一打開焦點就移到第一個分類，按住的 Enter 接著會一直重複：重複的那幾下不能把選取的加進去
      const user = userEvent.setup();
      render(<BatchActionBar {...defaultProps} />);
      screen.getByTestId("batch-add-to-category").focus();

      await user.keyboard("{Enter>4/}");

      expect(defaultProps.onBatchAddToCategory).not.toHaveBeenCalled();
      expect(screen.getByRole("menu")).toBeInTheDocument();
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

    it("adds to the category chosen from the keyboard, closes, and returns focus to its button", async () => {
      const user = userEvent.setup();
      render(<BatchActionBar {...defaultProps} />);
      await user.click(screen.getByTestId("batch-add-to-category"));

      await user.keyboard("{ArrowDown}{Enter}");

      expect(defaultProps.onBatchAddToCategory).toHaveBeenCalledWith(2);
      expect(screen.queryByTestId("batch-category-picker")).not.toBeInTheDocument();
      // 選單裡那一項跟著選單拿掉：不交回的話焦點掉到 body
      expect(screen.getByTestId("batch-add-to-category")).toHaveFocus();
    });

    it("closes when the user tabs out of it, leaving focus where it went", async () => {
      // Tab 離開時選單不收的話，Tab 到「刷新」按 Enter 時選單還開著，處理中也還點得到分類
      const user = userEvent.setup();
      render(<BatchActionBar {...defaultProps} />);
      await user.click(screen.getByTestId("batch-add-to-category"));
      menuItem("API").focus();

      await user.tab();

      expect(screen.queryByTestId("batch-category-picker")).not.toBeInTheDocument();
      expect(screen.getByTestId("batch-refresh")).toHaveFocus();
    });
  });

  it("marks the buttons unavailable without disabling them when processing", () => {
    const { rerender } = render(<BatchActionBar {...defaultProps} isProcessing={true} />);
    for (const id of ["batch-add-to-category", "batch-refresh", "batch-remove"]) {
      expect(screen.getByTestId(id)).toHaveAttribute("aria-disabled", "true");
      expect(screen.getByTestId(id)).not.toBeDisabled();
    }

    rerender(<BatchActionBar {...defaultProps} isProcessing={false} />);
    for (const id of ["batch-add-to-category", "batch-refresh", "batch-remove"]) {
      expect(screen.getByTestId(id)).toHaveAttribute("aria-disabled", "false");
    }
  });

  it("does not open the menu, refresh, or ask to remove when pressed while processing", async () => {
    const user = userEvent.setup();
    render(<BatchActionBar {...defaultProps} isProcessing={true} />);

    await user.click(screen.getByTestId("batch-add-to-category"));
    expect(screen.queryByTestId("batch-category-picker")).not.toBeInTheDocument();
    await user.click(screen.getByTestId("batch-refresh"));
    expect(defaultProps.onBatchRefresh).not.toHaveBeenCalled();
    await user.click(screen.getByTestId("batch-remove"));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("calls onDone on full success (refresh)", async () => {
    const user = userEvent.setup();
    render(<BatchActionBar {...defaultProps} />);

    await user.click(screen.getByTestId("batch-refresh"));
    expect(defaultProps.onDone).toHaveBeenCalledWith([1, 2, 3]);
    expect(defaultProps.onError).not.toHaveBeenCalled();
  });

  // 處理中離開選取模式時批次列卸載，重新進入時掛上新的一個、拿到新一段選取的 onDone／onDeselect（見 useSelectionMode）：
  // 舊的那一個做完時要用自己按下時那一個，只動那一段的選取（取消追蹤處理中有確認框擋著碰不到，照樣用按下時那一個）
  describe("when selection mode is left and entered again while a batch runs", () => {
    type Batch = "refresh" | "addToCategory" | "remove";
    const batchProp = {
      refresh: "onBatchRefresh",
      addToCategory: "onBatchAddToCategory",
      remove: "onBatchRemove",
    } as const;

    async function press(batch: Batch, user: ReturnType<typeof userEvent.setup>) {
      if (batch === "refresh") {
        await user.click(screen.getByTestId("batch-refresh"));
      } else if (batch === "addToCategory") {
        await user.click(screen.getByTestId("batch-add-to-category"));
        await user.click(screen.getByText("Frontend"));
      } else {
        await user.click(screen.getByTestId("batch-remove"));
        await user.click(screen.getByRole("button", { name: "Confirm" }));
      }
    }

    /**
     * 按下 batch、它還沒回來時把批次列換成新的一個（給它 later），再讓它回來。
     * 舊的已經卸載、拿不到新的 props，later 沒被呼叫是重新掛載本來就保證的；這裡守的是卸載之後還在跑的批次
     * 照樣用按下時那一個交出結果（「動不到新一段的選取」由 useSelectionMode 的 session 與 Watchlist 頁的測試守）
     */
    async function runAcrossRemount(
      batch: Batch,
      result: unknown,
      first: Partial<React.ComponentProps<typeof BatchActionBar>>,
      later: Partial<React.ComponentProps<typeof BatchActionBar>>
    ) {
      const user = userEvent.setup();
      let settle: (value: unknown) => void = () => {};
      const pending = vi.fn().mockReturnValue(
        new Promise((resolve) => {
          settle = resolve;
        })
      );
      const { rerender } = render(
        <BatchActionBar
          key="first"
          {...defaultProps}
          {...first}
          {...{ [batchProp[batch]]: pending }}
        />
      );
      await press(batch, user);
      rerender(<BatchActionBar key="later" {...defaultProps} {...later} />);
      await act(async () => {
        settle(result);
      });
    }

    it.each<Batch>(["refresh", "addToCategory", "remove"])(
      "%s: finishes with the onDone it had when pressed",
      async (batch) => {
        const firstDone = vi.fn();
        const laterDone = vi.fn();
        await runAcrossRemount(
          batch,
          {
            success: 3,
            failed: 0,
            total: 3,
            doneIds: [1, 2, 3],
            failures: NO_FAILURES,
            otherErrors: [],
          },
          { onDone: firstDone },
          { onDone: laterDone }
        );

        expect(firstDone).toHaveBeenCalledWith([1, 2, 3]);
        expect(laterDone).not.toHaveBeenCalled();
      }
    );

    it.each<Batch>(["refresh", "addToCategory", "remove"])(
      "%s: takes the done ones out with the onDeselect it had when pressed",
      async (batch) => {
        const firstDeselect = vi.fn();
        const laterDeselect = vi.fn();
        await runAcrossRemount(
          batch,
          {
            success: 1,
            failed: 2,
            total: 3,
            doneIds: [1],
            failures: { ...NO_FAILURES, other: 2 },
            otherErrors: [serverError(), serverError()],
          },
          { onDeselect: firstDeselect },
          { onDeselect: laterDeselect }
        );

        expect(firstDeselect).toHaveBeenCalledWith([1]);
        expect(laterDeselect).not.toHaveBeenCalled();
      }
    );
  });

  it("calls onError on partial failure (refresh)", async () => {
    const user = userEvent.setup();
    const props = {
      ...defaultProps,
      onBatchRefresh: vi.fn().mockResolvedValue({
        success: 1,
        failed: 2,
        total: 3,
        doneIds: [1],
        failures: { ...NO_FAILURES, other: 2 },
        otherErrors: [serverError(), serverError()],
      }),
    };
    render(<BatchActionBar {...props} />);

    await user.click(screen.getByTestId("batch-refresh"));
    expect(props.onDone).not.toHaveBeenCalled();
    // 做完的從選取拿掉、沒做成的留著（同取消追蹤）：說明叫人逐一試時才分得出是哪幾個
    expect(props.onDeselect).toHaveBeenCalledWith([1]);
    expect(props.onError).toHaveBeenCalledWith("Completed 1 of 3. 2 failed. Try again.", "error");
  });

  it("takes the removed ones out of the selection on partial remove", async () => {
    const user = userEvent.setup();
    const props = {
      ...defaultProps,
      onBatchRemove: vi.fn().mockResolvedValue({
        success: 2,
        failed: 1,
        total: 3,
        doneIds: [1, 2],
        failures: { ...NO_FAILURES, other: 1 },
        otherErrors: [serverError()],
      }),
    };
    render(<BatchActionBar {...props} />);

    await user.click(screen.getByTestId("batch-remove"));
    const confirmBtn = screen.getByRole("button", { name: "Confirm" });
    await user.click(confirmBtn);

    expect(props.onDeselect).toHaveBeenCalledWith([1, 2]);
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

  it("takes the added ones out of the selection on partial add-to-category", async () => {
    const user = userEvent.setup();
    const props = {
      ...defaultProps,
      onBatchAddToCategory: vi
        .fn()
        .mockResolvedValue({ success: 2, failed: 1, total: 3, doneIds: [1, 2] }),
    };
    render(<BatchActionBar {...props} />);

    await user.click(screen.getByTestId("batch-add-to-category"));
    await user.click(screen.getByText("Frontend"));

    expect(props.onDeselect).toHaveBeenCalledWith([1, 2]);
    expect(props.onDone).not.toHaveBeenCalled();
    expect(props.onError).toHaveBeenCalled();
  });

  // 有結果就關上確認框，一個都沒做成也一樣：結果另外用說明交代，留著確認框像在等人馬上再按一次確認。
  // 沒做成的留在選取裡（拿掉的只有做完的，這裡一個都沒有）
  it.each([
    ["no answer for any of them", { timedOut: 3 }, []],
    ["GitHub's quota used up from the first one", { quota: 3 }, []],
    [
      "a reason the user has to deal with",
      { other: 3 },
      [authFailed(), authFailed(), authFailed()],
    ],
    ["mixed reasons", { timedOut: 2, other: 1 }, [serverError()]],
  ])("closes the confirmation when none were removed: %s", async (_name, failures, otherErrors) => {
    const user = userEvent.setup();
    const props = {
      ...defaultProps,
      onBatchRemove: vi.fn().mockResolvedValue({
        success: 0,
        failed: 3,
        total: 3,
        doneIds: [],
        failures: { ...NO_FAILURES, ...failures },
        otherErrors,
      }),
    };
    render(<BatchActionBar {...props} />);

    await user.click(screen.getByTestId("batch-remove"));
    await user.click(screen.getByRole("button", { name: "Confirm" }));

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(props.onError).toHaveBeenCalledTimes(1);
    expect(props.onDone).not.toHaveBeenCalled();
    expect(props.onDeselect.mock.calls).toEqual([[[]]]);
  });

  it("says it is unclear, as a warning, when none of the removals got an answer", async () => {
    const user = userEvent.setup();
    const props = {
      ...defaultProps,
      onBatchRemove: vi.fn().mockResolvedValue({
        success: 0,
        failed: 3,
        total: 3,
        doneIds: [],
        failures: { ...NO_FAILURES, timedOut: 3 },
        otherErrors: [],
      }),
    };
    render(<BatchActionBar {...props} />);

    await user.click(screen.getByTestId("batch-remove"));
    await user.click(screen.getByRole("button", { name: "Confirm" }));

    expect(props.onError).toHaveBeenCalledWith(
      "Completed 0 of 3. 3 unconfirmed: no response yet. Your watchlist will update on its own over the next few minutes.",
      "warning"
    );
  });

  it("closes the confirmation when removing fails unexpectedly", async () => {
    const user = userEvent.setup();
    const props = { ...defaultProps, onBatchRemove: vi.fn().mockRejectedValue(new Error("boom")) };
    render(<BatchActionBar {...props} />);

    await user.click(screen.getByTestId("batch-remove"));
    await user.click(screen.getByRole("button", { name: "Confirm" }));

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(props.onError).toHaveBeenCalledWith(t.watchlist.batch.error);
    expect(props.onDone).not.toHaveBeenCalled();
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
        doneIds: [1],
        rateLimited: true,
        failures: { ...NO_FAILURES, quota: 2 },
        otherErrors: [],
      }),
    };
    render(<BatchActionBar {...props} />);

    await user.click(screen.getByTestId("batch-remove"));
    await user.click(screen.getByRole("button", { name: "Confirm" }));

    expect(props.onDeselect).toHaveBeenCalledWith([1]);
    expect(props.onError).toHaveBeenCalledWith(
      "Completed 1 of 3. 2 not done: GitHub's API quota is used up. Try again later.",
      "error"
    );
  });

  it("says each reason the rest were not removed", async () => {
    const user = userEvent.setup();
    const props = {
      ...defaultProps,
      selectedCount: 6,
      onBatchRemove: vi.fn().mockResolvedValue({
        success: 1,
        failed: 5,
        total: 6,
        doneIds: [4],
        rateLimited: true,
        failures: { timedOut: 1, goneFromGitHub: 1, quota: 2, other: 1 },
        otherErrors: [serverError()],
      }),
    };
    render(<BatchActionBar {...props} />);

    await user.click(screen.getByTestId("batch-remove"));
    await user.click(screen.getByRole("button", { name: "Confirm" }));

    expect(props.onError).toHaveBeenCalledWith(
      "Completed 1 of 6. 2 not done: GitHub's API quota is used up. Try again later. " +
        "1 can't be found on GitHub (deleted, renamed or made private). " +
        "1 unconfirmed: no response yet. Your watchlist will update on its own over the next few minutes. " +
        "1 failed. Try again.",
      "error"
    );
  });

  it("uses a warning when the only ones not done got no response (refresh)", async () => {
    // 逾時只是不確定有沒有做完，不是失敗（同單一動作）
    const user = userEvent.setup();
    const props = {
      ...defaultProps,
      onBatchRefresh: vi.fn().mockResolvedValue({
        success: 1,
        failed: 2,
        total: 3,
        doneIds: [1],
        rateLimited: false,
        failures: { ...NO_FAILURES, timedOut: 2 },
        otherErrors: [],
      }),
    };
    render(<BatchActionBar {...props} />);

    await user.click(screen.getByTestId("batch-refresh"));

    expect(props.onError).toHaveBeenCalledWith(
      "Completed 1 of 3. 2 unconfirmed: no response yet. Your watchlist will update on its own over the next few minutes.",
      "warning"
    );
  });

  it("says GitHub's quota stopped the batch (refresh)", async () => {
    const user = userEvent.setup();
    const props = {
      ...defaultProps,
      onBatchRefresh: vi.fn().mockResolvedValue({
        success: 2,
        failed: 1,
        total: 3,
        doneIds: [1, 2],
        rateLimited: true,
        failures: { ...NO_FAILURES, quota: 1 },
        otherErrors: [],
      }),
    };
    render(<BatchActionBar {...props} />);

    await user.click(screen.getByTestId("batch-refresh"));

    expect(props.onError).toHaveBeenCalledWith(
      "Completed 2 of 3. 1 not done: GitHub's API quota is used up. Try again later.",
      "error"
    );
  });
  // 「其他」不一定再試就好（授權失效要重新連結）：原因只有一種時說它
  it("says why the rest failed when they all failed for the same known reason (refresh)", async () => {
    const user = userEvent.setup();
    const props = {
      ...defaultProps,
      onBatchRefresh: vi.fn().mockResolvedValue({
        success: 1,
        failed: 2,
        total: 3,
        doneIds: [1],
        rateLimited: false,
        failures: { ...NO_FAILURES, other: 2 },
        otherErrors: [authFailed(), authFailed()],
      }),
    };
    render(<BatchActionBar {...props} />);

    await user.click(screen.getByTestId("batch-refresh"));

    expect(props.onError).toHaveBeenCalledWith(
      "Completed 1 of 3. 2 failed. GitHub rejected the saved sign-in — it may have expired or been revoked. Reconnect GitHub in Settings.",
      "error"
    );
  });

  it("asks to try them one at a time when the rest failed for different reasons (remove)", async () => {
    // 一個是授權失效、一個說不出原因：兩種都不能說成對方的
    const user = userEvent.setup();
    const props = {
      ...defaultProps,
      onBatchRemove: vi.fn().mockResolvedValue({
        success: 1,
        failed: 2,
        total: 3,
        doneIds: [1],
        rateLimited: false,
        failures: { ...NO_FAILURES, other: 2 },
        otherErrors: [authFailed(), serverError()],
      }),
    };
    render(<BatchActionBar {...props} />);

    await user.click(screen.getByTestId("batch-remove"));
    await user.click(screen.getByRole("button", { name: "Confirm" }));

    expect(props.onError).toHaveBeenCalledWith(
      "Completed 1 of 3. 2 failed. They failed for different reasons — try them one at a time to see each reason.",
      "error"
    );
  });
});
