/**
 * 分類被刪掉（或編輯時發現它已經不在）、那一列從樹上消失之後，以及新增分類的表單關掉之後，鍵盤焦點移到哪裡。
 * 樹由 prop 傳入：重讀回來的樹用 rerender 換上，跟正式環境「確認框先關、重讀回來列才消失」的順序一樣。
 */
import { Profiler, useState } from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { CategorySidebar, type CategoryTreeData } from "../CategorySidebar";
import type { CategoryTreeNode } from "../../api/client";
import * as apiClient from "../../api/client";
import { ApiError } from "../../api/types";
import { API_ERROR_MESSAGES } from "../../constants/api";

const mockShowToast = vi.fn();
const mockInvalidateRepos = vi.fn();
vi.mock("../../contexts/WatchlistContext", () => ({
  useWatchlistActions: () => ({ showToast: mockShowToast, invalidateRepos: mockInvalidateRepos }),
}));

vi.mock("../../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api/client")>();
  return { ...actual, getCategory: vi.fn() };
});

function node(id: number, name: string, children: CategoryTreeNode[] = []): CategoryTreeNode {
  return {
    id,
    name,
    description: null,
    icon: null,
    color: null,
    sort_order: id,
    repo_count: 0,
    children,
  };
}

const READY = { ready: true, failed: false, inProgress: false, retry: vi.fn() };

function treeData(tree: CategoryTreeNode[], overrides: Partial<CategoryTreeData> = {}) {
  return {
    tree,
    load: READY,
    fetchCategories: vi.fn().mockResolvedValue(undefined),
    handleCreateCategory: vi.fn().mockResolvedValue({ ok: true }),
    handleUpdateCategory: vi.fn().mockResolvedValue({ ok: true }),
    handleDeleteCategory: vi.fn().mockResolvedValue({ ok: true }),
    ...overrides,
  } satisfies CategoryTreeData;
}

function renderSidebar(tree: CategoryTreeNode[], overrides: Partial<CategoryTreeData> = {}) {
  const view = render(
    <CategorySidebar
      selectedCategoryId={null}
      onSelectCategory={vi.fn()}
      categoryTree={treeData(tree, overrides)}
    />
  );
  /** 重讀回來的樹 */
  const reread = (next: CategoryTreeNode[]) =>
    view.rerender(
      <CategorySidebar
        selectedCategoryId={null}
        onSelectCategory={vi.fn()}
        categoryTree={treeData(next, overrides)}
      />
    );
  return { reread };
}

/** 那個分類那一列上的按鈕（每一列的刪除、編輯鈕名稱都一樣，先找到列） */
function buttonOf(name: string, title: "Delete category" | "Edit category"): HTMLElement {
  const row = screen.getByRole("button", { name }).closest(".category-node");
  if (!(row instanceof HTMLElement)) throw new Error(`no row for ${name}`);
  return within(row).getAllByTitle(title)[0];
}

/** 用鍵盤刪除：在 × 上按 Enter 打開確認框（焦點在取消），Tab 到確認再按 Enter */
async function deleteWithKeyboard(user: ReturnType<typeof userEvent.setup>, name: string) {
  buttonOf(name, "Delete category").focus();
  await user.keyboard("{Enter}");
  const dialog = await screen.findByRole("alertdialog");
  expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();
  await user.keyboard("{Tab}");
  expect(within(dialog).getByRole("button", { name: "Delete category" })).toHaveFocus();
  await user.keyboard("{Enter}");
  await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
}

const FRONTEND = node(1, "Frontend", [node(2, "React")]);
const BACKEND = node(3, "Backend");
const TOOLS = node(4, "Tools");

/**
 * 刪除的 handler 自己換掉樹（不等重讀）：swap 決定換掉的時機。
 * 每次 commit 在 commits 記一筆 Backend 那一列與確認框在不在
 */
function DeletingSidebar({
  swap,
  commits,
}: {
  swap: (apply: () => void) => void | Promise<void>;
  commits: string[];
}) {
  const [tree, setTree] = useState([FRONTEND, BACKEND, TOOLS]);
  const record = () => {
    const row = document.querySelector('[aria-label="Backend"]') !== null;
    const dialog = document.querySelector('[role="alertdialog"]') !== null;
    commits.push(`row=${row} dialog=${dialog}`);
  };
  return (
    <Profiler id="deleting-sidebar" onRender={record}>
      <CategorySidebar
        selectedCategoryId={null}
        onSelectCategory={vi.fn()}
        categoryTree={treeData(tree, {
          handleDeleteCategory: async (id: number) => {
            await swap(() => setTree((all) => all.filter((n) => n.id !== id)));
            return { ok: true };
          },
        })}
      />
    </Profiler>
  );
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("CategorySidebar focus after a category disappears", () => {
  it("moves to the next category's delete button once the re-read tree drops the deleted one", async () => {
    const user = userEvent.setup();
    const { reread } = renderSidebar([FRONTEND, BACKEND, TOOLS]);
    const deleted = buttonOf("Backend", "Delete category");

    await deleteWithKeyboard(user, "Backend");
    // 確認框關掉時列還在：陷阱把焦點還給它的刪除鈕
    expect(deleted).toHaveFocus();

    reread([FRONTEND, TOOLS]);

    await waitFor(() => expect(buttonOf("Tools", "Delete category")).toHaveFocus());
  });

  it("moves to the previous category when the last one in the list was deleted", async () => {
    const user = userEvent.setup();
    const { reread } = renderSidebar([FRONTEND, BACKEND]);

    await deleteWithKeyboard(user, "Backend");
    reread([FRONTEND]);

    await waitFor(() => expect(buttonOf("Frontend", "Delete category")).toHaveFocus());
  });

  it("skips the former children of an expanded parent and lands on the parent's next sibling", async () => {
    // 子分類在刪掉父分類後變成頂層、DOM 重建，不算鄰列
    const user = userEvent.setup();
    const { reread } = renderSidebar([FRONTEND, BACKEND]);
    await user.click(screen.getByLabelText("Expand"));
    expect(screen.getByRole("button", { name: "React" })).toBeInTheDocument();

    await deleteWithKeyboard(user, "Frontend");
    reread([node(2, "React"), BACKEND]);

    await waitFor(() => expect(buttonOf("Backend", "Delete category")).toHaveFocus());
  });

  it("moves to the Categories heading after the only category is deleted", async () => {
    const user = userEvent.setup();
    const { reread } = renderSidebar([BACKEND]);

    await deleteWithKeyboard(user, "Backend");
    reread([]);

    await waitFor(() => expect(screen.getByRole("heading", { name: "Categories" })).toHaveFocus());
  });

  it("takes over when the category disappears while the dialog is still open", async () => {
    // 刪除的 handler 在回報成功前就同步換掉樹：列在框還開著時先消失，之後的 commit 才關框。
    // 列消失時焦點在框裡，關框時還焦點的目標已經不在，由陷阱還焦點的計畫接手
    const user = userEvent.setup();
    const commits: string[] = [];
    render(<DeletingSidebar swap={(apply) => apply()} commits={commits} />);

    await deleteWithKeyboard(user, "Backend");

    await waitFor(() => expect(buttonOf("Tools", "Delete category")).toHaveFocus());
    expect(commits).toContain("row=false dialog=true");
  });

  it("takes over when the dialog closes and the category disappears in the same commit", async () => {
    // handler 晚一個 microtask 才換掉樹：關框與列消失在同一次 commit，焦點還在框裡。
    // 刪除流程若在關框前多等一個 setTimeout，列會先消失，這條就變得跟上一條一樣，這個檔就沒有測試走到
    // 「同一次 commit」：最後一行用 commits 的紀錄確認兩者真的同時消失
    const user = userEvent.setup();
    const commits: string[] = [];
    render(
      <DeletingSidebar
        commits={commits}
        swap={async (apply) => {
          await Promise.resolve();
          apply();
        }}
      />
    );

    await deleteWithKeyboard(user, "Backend");

    await waitFor(() => expect(buttonOf("Tools", "Delete category")).toHaveFocus());
    // 列與框都還在的最後一次 commit 之後，下一次就是兩者一起不在（先消失的不論是列還是框都會紅）
    expect(commits[commits.lastIndexOf("row=true dialog=true") + 1]).toBe("row=false dialog=false");
  });

  describe("collapsing a parent", () => {
    // fireEvent.click 不移動焦點，模擬點擊時焦點沒有跟著移動的情況。真的滑鼠點擊在 Chromium 與 macOS 的 WebKit
    // 都會先把焦點移出子分類
    it("hands focus to the collapse button when focus was in one of the children", async () => {
      renderSidebar([FRONTEND, BACKEND]);
      fireEvent.click(screen.getByLabelText("Expand"));
      buttonOf("React", "Delete category").focus();

      fireEvent.click(screen.getByLabelText("Collapse"));
      await act(async () => {});

      // 不是下一個分類（Backend）的刪除鈕
      expect(screen.getByLabelText("Expand")).toHaveFocus();
    });

    it("leaves focus where it is when it was not in the children", async () => {
      renderSidebar([FRONTEND, BACKEND]);
      fireEvent.click(screen.getByLabelText("Expand"));
      const backendDelete = buttonOf("Backend", "Delete category");
      backendDelete.focus();

      fireEvent.click(screen.getByLabelText("Collapse"));
      await act(async () => {});

      expect(backendDelete).toHaveFocus();
    });
  });

  describe("editing a category that is already gone", () => {
    it("lands on the Categories heading after saving finds it gone", async () => {
      const user = userEvent.setup();
      vi.mocked(apiClient.getCategory).mockResolvedValueOnce({
        ...BACKEND,
        parent_id: null,
        created_at: "2026-01-01T00:00:00Z",
      });
      const { reread } = renderSidebar([FRONTEND, BACKEND], {
        handleUpdateCategory: vi
          .fn()
          .mockResolvedValue({ ok: false, error: new ApiError(404, "Category not found") }),
      });
      const edit = buttonOf("Backend", "Edit category");

      edit.focus();
      await user.keyboard("{Enter}");
      const dialog = await screen.findByRole("dialog");
      await user.click(within(dialog).getByRole("button", { name: "Save" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      expect(edit).toHaveFocus();

      reread([FRONTEND]);

      // 編輯鈕沒有標 data-focus-key，不會去鄰列找同一顆；鄰列也沒有標成落點（標 data-focus-row 的那層要有
      // tabindex=-1 才算）：焦點移到區塊標題
      await waitFor(() =>
        expect(screen.getByRole("heading", { name: "Categories" })).toHaveFocus()
      );
    });

    it("lands on the Categories heading when opening the editor finds it gone", async () => {
      const user = userEvent.setup();
      vi.mocked(apiClient.getCategory).mockRejectedValueOnce(
        new ApiError(404, "Category not found")
      );
      const { reread } = renderSidebar([FRONTEND, BACKEND]);
      const edit = buttonOf("Backend", "Edit category");

      edit.focus();
      await user.keyboard("{Enter}");
      await waitFor(() => expect(mockInvalidateRepos).toHaveBeenCalled());
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(edit).toHaveFocus();

      reread([FRONTEND]);

      await waitFor(() =>
        expect(screen.getByRole("heading", { name: "Categories" })).toHaveFocus()
      );
    });
  });
});

describe("CategorySidebar focus after the add-category form closes", () => {
  /** 用鍵盤打開新增表單、打好名稱；焦點留在輸入框 */
  async function openFormAndType(user: ReturnType<typeof userEvent.setup>, name: string) {
    screen.getByRole("button", { name: "Add category" }).focus();
    await user.keyboard("{Enter}");
    const input = await screen.findByPlaceholderText("Category name");
    expect(input).toHaveFocus();
    await user.keyboard(name);
    return input;
  }

  it("moves to the add button after the category is created", async () => {
    // 焦點不移到分類樹裡：「全部」與分類節點按 Enter 會選取
    const user = userEvent.setup();
    renderSidebar([FRONTEND]);
    const input = await openFormAndType(user, "Backend");

    await user.keyboard("{Enter}");

    await waitFor(() => expect(input).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole("button", { name: "Add category" })).toHaveFocus());
  });

  it("moves to the add button after Cancel is pressed", async () => {
    const user = userEvent.setup();
    renderSidebar([FRONTEND]);
    const input = await openFormAndType(user, "Backend");
    screen.getByRole("button", { name: "Cancel" }).focus();

    await user.keyboard("{Enter}");

    await waitFor(() => expect(input).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole("button", { name: "Add category" })).toHaveFocus());
  });

  it("moves to the add button when the form closes itself once the timed-out category shows up", async () => {
    // 逾時之後重讀的樹裡出現了同名的新分類＝建好了：表單自己關掉，焦點還在輸入框裡
    const user = userEvent.setup();
    const { reread } = renderSidebar([FRONTEND], {
      handleCreateCategory: vi
        .fn()
        .mockResolvedValue({ ok: false, error: new ApiError(0, API_ERROR_MESSAGES.TIMED_OUT) }),
    });
    const input = await openFormAndType(user, "Backend");
    await user.keyboard("{Enter}");
    await screen.findByText(/Backend/, { selector: ".category-add-error.warning" });
    expect(input).toHaveFocus();

    reread([FRONTEND, node(7, "Backend")]);

    await waitFor(() => expect(input).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole("button", { name: "Add category" })).toHaveFocus());
  });
});
