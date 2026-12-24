/**
 * 分類側欄接真的 useCategoryTree：讀取狀態怎麼上畫面（第一次讀不到、重試中、有樹之後重讀失敗）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { CategorySidebar } from "../CategorySidebar";
import { useCategoryTree } from "../../hooks/useCategoryTree";
import * as apiClient from "../../api/client";
import { queryKeys } from "../../lib/react-query";
import { translations } from "../../i18n/translations";

vi.mock("../../contexts/WatchlistContext", () => ({
  useWatchlistActions: () => ({ showToast: vi.fn(), invalidateRepos: vi.fn() }),
}));

vi.mock("../../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api/client")>();
  return { ...actual, getCategoryTree: vi.fn() };
});

const t = translations.en.categories;

const tree: apiClient.CategoryTreeNode[] = [
  {
    id: 1,
    name: "Frontend",
    description: null,
    icon: null,
    color: null,
    sort_order: 0,
    repo_count: 2,
    children: [],
  },
];

function Sidebar() {
  const categoryTree = useCategoryTree();
  return (
    <CategorySidebar
      selectedCategoryId={null}
      onSelectCategory={vi.fn()}
      categoryTree={categoryTree}
    />
  );
}

function renderSidebar() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <Sidebar />
    </QueryClientProvider>
  );
  return client;
}

describe("CategorySidebar loading", () => {
  beforeEach(() => {
    vi.mocked(apiClient.getCategoryTree).mockReset();
  });
  afterEach(() => {
    onlineManager.setOnline(true);
  });

  // React Query 以 setTimeout(0) 通知畫面：斷言「沒出現」之前要等過這一拍
  const settle = () =>
    act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

  it("keeps the message and the retry button while retrying after the first load failed", async () => {
    // 換成整塊「載入中」的話，說明、按鈕與焦點一起消失
    let answerRetry: (value: apiClient.CategoryTreeResponse) => void = () => {};
    vi.mocked(apiClient.getCategoryTree)
      .mockRejectedValueOnce(new Error("boom"))
      .mockReturnValueOnce(
        new Promise((resolve) => {
          answerRetry = resolve;
        })
      );
    renderSidebar();
    const message = await screen.findByText(t.loadError);
    const error = message.closest("div") as HTMLElement;

    fireEvent.click(within(error).getByRole("button", { name: "Retry" }));

    const retrying = await within(error).findByRole("button", { name: "Retrying…" });
    expect(retrying).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByText(t.loadError)).toBeInTheDocument();
    await act(async () => {
      answerRetry({ tree, total: 1 });
    });
    expect(await screen.findByText("Frontend")).toBeInTheDocument();
  });

  it("says nothing extra once the tree is read, also while a reload is still out", async () => {
    // 每次打開追蹤清單都會重讀（refetchOnMount always）：重讀中不能閃出「沒有更新成功」
    vi.mocked(apiClient.getCategoryTree)
      .mockResolvedValueOnce({ tree, total: 1 })
      .mockReturnValueOnce(new Promise(() => {}));
    const client = renderSidebar();
    expect(await screen.findByText("Frontend")).toBeInTheDocument();
    await settle();
    expect(screen.queryByText(t.refreshFailed)).toBeNull();

    await act(async () => {
      void client.refetchQueries({ queryKey: queryKeys.repos.categoryTree() });
    });
    await settle();

    expect(client.getQueryState(queryKeys.repos.categoryTree())?.fetchStatus).toBe("fetching");
    expect(screen.queryByText(t.refreshFailed)).toBeNull();
    expect(screen.getByText("Frontend")).toBeInTheDocument();
  });

  it("keeps the tree and says it was not updated when a reload fails, also the second time in a row", async () => {
    // 說明要留在側欄上，直到讀成功：只在狀態變成「重讀失敗」時跳一次 toast 的話，連續第二次失敗時狀態沒有變，
    // 不會再有任何提示
    let failRetry: (reason: Error) => void = () => {};
    vi.mocked(apiClient.getCategoryTree)
      .mockResolvedValueOnce({ tree, total: 1 })
      .mockRejectedValueOnce(new Error("boom"))
      .mockReturnValueOnce(
        new Promise((_, reject) => {
          failRetry = reject;
        })
      );
    const client = renderSidebar();
    expect(await screen.findByText("Frontend")).toBeInTheDocument();
    await act(async () => {
      await client.refetchQueries({ queryKey: queryKeys.repos.categoryTree() });
    });
    const notice = await screen.findByText(t.refreshFailed);
    expect(screen.getByText("Frontend")).toBeInTheDocument();
    const box = notice.closest("div") as HTMLElement;

    fireEvent.click(within(box).getByRole("button", { name: "Retry" }));
    // 重試中：說明留著，按鈕說重試中、不再接受點擊
    const retrying = await within(box).findByRole("button", { name: "Retrying…" });
    expect(retrying).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByText(t.refreshFailed)).toBe(notice);
    await act(async () => {
      failRetry(new Error("again"));
    });

    await within(box).findByRole("button", { name: "Retry" });
    expect(client.getQueryState(queryKeys.repos.categoryTree())?.errorUpdateCount).toBe(2);
    expect(screen.getByText(t.refreshFailed)).toBe(notice);
    expect(screen.getByText("Frontend")).toBeInTheDocument();
  });

  it("drops the notice once a retry after a failed reload comes back", async () => {
    let answerRetry: (value: apiClient.CategoryTreeResponse) => void = () => {};
    vi.mocked(apiClient.getCategoryTree)
      .mockResolvedValueOnce({ tree, total: 1 })
      .mockRejectedValueOnce(new Error("boom"))
      .mockReturnValueOnce(
        new Promise((resolve) => {
          answerRetry = resolve;
        })
      );
    const client = renderSidebar();
    expect(await screen.findByText("Frontend")).toBeInTheDocument();
    await act(async () => {
      await client.refetchQueries({ queryKey: queryKeys.repos.categoryTree() });
    });
    const notice = await screen.findByText(t.refreshFailed);
    fireEvent.click(
      within(notice.closest("div") as HTMLElement).getByRole("button", { name: "Retry" })
    );
    await screen.findByRole("button", { name: "Retrying…" });

    await act(async () => {
      answerRetry({ tree, total: 1 });
    });

    await waitFor(() => expect(screen.queryByText(t.refreshFailed)).toBeNull());
    expect(screen.getByText("Frontend")).toBeInTheDocument();
  });

  it("shows a retry pressed while offline as in progress, and reads the tree when back online", async () => {
    // 斷線時按重試，請求在等連線恢復（paused）：按鈕要說重試中，不能看起來還能按、按了沒反應
    vi.mocked(apiClient.getCategoryTree)
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce({ tree, total: 1 });
    const client = renderSidebar();
    const message = await screen.findByText(t.loadError);
    const box = message.closest("div") as HTMLElement;
    act(() => onlineManager.setOnline(false));

    fireEvent.click(within(box).getByRole("button", { name: "Retry" }));

    const retrying = await within(box).findByRole("button", { name: "Retrying…" });
    expect(retrying).toHaveAttribute("aria-disabled", "true");
    expect(client.getQueryState(queryKeys.repos.categoryTree())?.fetchStatus).toBe("paused");
    act(() => onlineManager.setOnline(true));
    expect(await screen.findByText("Frontend")).toBeInTheDocument();
  });
});
