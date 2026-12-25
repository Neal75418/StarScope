/**
 * 分類拖曳排序失敗時怎麼說：側欄 → useCategoryReorder → updateCategory。
 * 拖曳本身換成一顆直接呼叫 onReorder 的按鈕；真的拖曳在 category-sidebar/__tests__/DraggableCategoryList.test.tsx 驗。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { CategorySidebar } from "../CategorySidebar";
import type { CategoryTreeData } from "../CategorySidebar";
import * as apiClient from "../../api/client";
import { ApiError } from "../../api/types";
import { API_ERROR_MESSAGES } from "../../constants/api";
import { translations } from "../../i18n/translations";
import { interpolate } from "../../i18n";

const mockShowToast = vi.fn();
vi.mock("../../contexts/WatchlistContext", () => ({
  useWatchlistActions: () => ({ showToast: mockShowToast, invalidateRepos: vi.fn() }),
}));

vi.mock("../../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api/client")>();
  return { ...actual, updateCategory: vi.fn() };
});

const keepRefetchingMock = vi.hoisted(() => vi.fn());
vi.mock("../../lib/react-query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/react-query")>()),
  keepRefetchingAfterTimeout: keepRefetchingMock,
}));

vi.mock("../category-sidebar/DraggableCategoryList", () => ({
  DraggableCategoryList: ({
    onReorder,
  }: {
    onReorder: (activeId: number, overId: number) => Promise<void>;
  }) => (
    <button type="button" onClick={() => void onReorder(3, 1)}>
      move Backend to the top
    </button>
  ),
}));

const t = translations.en;

const tree: apiClient.CategoryTreeNode[] = [
  {
    id: 1,
    name: "Frontend",
    description: null,
    icon: null,
    color: null,
    sort_order: 0,
    repo_count: 1,
    children: [],
  },
  {
    id: 3,
    name: "Backend",
    description: null,
    icon: null,
    color: null,
    sort_order: 1,
    repo_count: 1,
    children: [],
  },
];

function renderSidebar() {
  const fetchCategories = vi.fn().mockResolvedValue(undefined);
  const categoryTree: CategoryTreeData = {
    tree,
    load: { ready: true, failed: false, inProgress: false, retry: vi.fn() },
    fetchCategories,
    handleCreateCategory: vi.fn(),
    handleUpdateCategory: vi.fn(),
    handleDeleteCategory: vi.fn(),
  };
  render(
    <CategorySidebar
      selectedCategoryId={null}
      onSelectCategory={vi.fn()}
      categoryTree={categoryTree}
    />
  );
  return { fetchCategories };
}

describe("CategorySidebar reorder failure", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("says the new order was not fully saved, in the app's words, and reads the tree again", async () => {
    // 用 app 自己的話說，不把後端的英文原字塞進訊息
    vi.mocked(apiClient.updateCategory).mockRejectedValue(
      new ApiError(500, "Internal Server Error")
    );
    const { fetchCategories } = renderSidebar();

    fireEvent.click(screen.getByRole("button", { name: "move Backend to the top" }));

    await waitFor(() =>
      expect(mockShowToast).toHaveBeenCalledWith(
        "error",
        interpolate(t.failure.withCause, {
          outcome: t.categories.reorderFailed.notDone,
          cause: t.failure.retry,
        })
      )
    );
    expect(mockShowToast.mock.calls[0][1]).not.toContain("Internal Server Error");
    expect(fetchCategories).toHaveBeenCalled();
    expect(keepRefetchingMock).not.toHaveBeenCalled();
  });

  it("says it is unsure whether the order was saved when there is no answer, and keeps reading the tree", async () => {
    // 逾時時伺服器可能還在寫：不能說沒有存，用警告；之後一陣子定期重讀，清單才會跟上做完的結果
    vi.mocked(apiClient.updateCategory).mockRejectedValue(
      new ApiError(0, API_ERROR_MESSAGES.TIMED_OUT)
    );
    const { fetchCategories } = renderSidebar();

    fireEvent.click(screen.getByRole("button", { name: "move Backend to the top" }));

    await waitFor(() =>
      expect(mockShowToast).toHaveBeenCalledWith("warning", t.categories.reorderFailed.timedOut)
    );
    expect(keepRefetchingMock).toHaveBeenCalledTimes(1);
    fetchCategories.mockClear();
    keepRefetchingMock.mock.calls[0][0]();
    expect(fetchCategories).toHaveBeenCalledTimes(1);
  });
});
