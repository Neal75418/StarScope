/**
 * 追蹤清單上一張卡片（或批次操作列）不見之後，鍵盤焦點移到哪裡。
 * RepoCard、確認框、空狀態、批次操作列、工具列與選取模式用真的；追蹤清單的狀態換成一份假的 store：
 * 寫入只改「伺服器」那一份，測試呼叫 reread() 時畫面才換成伺服器上的清單，跟正式環境「確認框先關、
 * 重讀回來卡片才消失」的順序一樣。
 */
import { createContext, useContext, useState } from "react";
import type { ComponentType, Key, ReactNode } from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import { createTestQueryClient } from "../../lib/react-query";
import type { RepoWithSignals } from "../../api/client";
import type { WatchlistActions, WatchlistState } from "../../contexts/WatchlistContext";

const fake = vi.hoisted(() => ({
  /** 伺服器上的追蹤清單 */
  server: [] as RepoWithSignals[],
  /** 畫面上的狀態由 Harness 的 useState 持有；最後一次 render 的狀態與 setState 由 Harness 掛上來 */
  current: null as unknown,
  setState: (_update: (s: unknown) => unknown) => {},
}));

/** 虛擬清單捲到哪一列：之前的列不渲染 */
const scroll = vi.hoisted(() => {
  let first = 0;
  const listeners = new Set<() => void>();
  return {
    get: () => first,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    to: (index: number) => {
      first = index;
      listeners.forEach((listener) => listener());
    },
    reset: () => {
      first = 0;
    },
  };
});

// setup.ts 的 mock 一律渲染全部的列，測不出「捲出畫面而卸載」；這裡只渲染捲到的那一列之後的列
vi.mock("react-window", async (importOriginal) => {
  const { createElement, useSyncExternalStore } = await import("react");
  return {
    ...(await importOriginal<typeof import("react-window")>()),
    List: ({
      rowComponent: Row,
      rowCount,
      rowProps,
      rowKey,
    }: {
      rowComponent: ComponentType<Record<string, unknown>>;
      rowCount: number;
      rowProps?: Record<string, unknown>;
      rowKey?: (index: number, data: Record<string, unknown>) => Key;
    }) => {
      const first = useSyncExternalStore(scroll.subscribe, scroll.get);
      const rows = [];
      for (let index = first; index < rowCount; index++) {
        rows.push(
          createElement(Row, {
            key: rowKey ? rowKey(index, rowProps ?? {}) : index,
            ...(rowProps ?? {}),
            index,
            style: {},
            ariaAttributes: {
              "aria-posinset": index + 1,
              "aria-setsize": rowCount,
              role: "listitem",
            },
          })
        );
      }
      return createElement("div", { "data-testid": "virtual-list" }, rows);
    },
  };
});

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("../../hooks/useRepoCardData", () => ({
  useRepoCardData: () => ({ badges: [], badgesLoading: false, activeSignalCount: 0 }),
}));

const StateContext = createContext<WatchlistState | null>(null);
function useFakeState(): WatchlistState {
  const state = useContext(StateContext);
  if (!state) throw new Error("render inside Harness");
  return state;
}

function displayed(state: WatchlistState): RepoWithSignals[] {
  const { selectedCategoryId, searchQuery } = state.filters;
  return state.repos.filter(
    (r) =>
      (selectedCategoryId === null || r.category_ids.includes(selectedCategoryId)) &&
      r.full_name.includes(searchQuery.trim())
  );
}

function update(patch: (s: WatchlistState) => Partial<WatchlistState>) {
  fake.setState((s) => ({ ...(s as WatchlistState), ...patch(s as WatchlistState) }));
}

/** 重讀回來：畫面換成伺服器上的清單 */
function reread() {
  update(() => ({ repos: [...fake.server] }));
}

const actions = {
  openRemoveConfirm: (repoId: number, repoName: string) =>
    update((s) => ({ ui: { ...s.ui, removeConfirm: { isOpen: true, repoId, repoName } } })),
  confirmRemove: async () => {
    const removed = (fake.current as WatchlistState).ui.removeConfirm.repoId;
    await Promise.resolve();
    fake.server = fake.server.filter((r) => r.id !== removed);
    update((s) => ({
      ui: { ...s.ui, removeConfirm: { isOpen: false, repoId: null, repoName: "" } },
    }));
  },
  cancelRemove: () =>
    update((s) => ({
      ui: { ...s.ui, removeConfirm: { isOpen: false, repoId: null, repoName: "" } },
    })),
  setSearchQuery: (searchQuery: string) =>
    update((s) => ({ filters: { ...s.filters, searchQuery } })),
  setCategory: (selectedCategoryId: number | null) =>
    update((s) => ({ filters: { ...s.filters, selectedCategoryId } })),
  fetchRepo: vi.fn(),
  refreshAll: vi.fn(),
  recalculateAll: vi.fn(),
  openDialog: vi.fn(),
  closeDialog: vi.fn(),
  addRepo: vi.fn(),
  showToast: vi.fn(),
  invalidateRepos: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  warning: vi.fn(),
  clearError: vi.fn(),
  retry: vi.fn(),
  registerErrorBanner: () => () => undefined,
} as unknown as WatchlistActions;

vi.mock("../../contexts/WatchlistContext", () => ({
  useWatchlistState: () => useFakeState(),
  useWatchlistActions: () => actions,
}));

vi.mock("../../hooks/selectors/useWatchlistSelectors", async (importOriginal) => {
  const { useMemo } = await import("react");
  return {
    ...(await importOriginal<typeof import("../../hooks/selectors/useWatchlistSelectors")>()),
    useSortedFilteredRepos: () => {
      const state = useFakeState();
      return useMemo(() => displayed(state), [state]);
    },
    useLoadingRepo: () => null,
    useIsRefreshing: () => false,
    useIsRecalculating: () => false,
    useIsInitializing: () => false,
  };
});

vi.mock("../../hooks/useCategoryOperations", () => ({
  useCategoryOperations: () => ({
    removeFromCategory: async (categoryId: number, repoId: number) => {
      fake.server = fake.server.map((r) =>
        r.id === repoId ? { ...r, category_ids: r.category_ids.filter((c) => c !== categoryId) } : r
      );
      return true;
    },
  }),
}));

vi.mock("../../hooks/useWatchlistBatchActions", () => ({
  useWatchlistBatchActions: (selectedIds: Set<number>) => {
    const done = (ids: number[]) => ({
      success: ids.length,
      failed: 0,
      total: ids.length,
      doneIds: ids,
      failures: { timedOut: 0, goneFromGitHub: 0, quota: 0, other: 0 },
      otherErrors: [],
    });
    return {
      batchRemove: async () => {
        const ids = [...selectedIds];
        fake.server = fake.server.filter((r) => !ids.includes(r.id));
        return done(ids);
      },
      batchRefresh: async () => done([...selectedIds]),
      batchAddToCategory: async () => done([...selectedIds]),
      isProcessing: false,
    };
  },
}));

vi.mock("../../contexts/NavigationContext", () => ({
  useNavigation: () => ({
    navigateTo: vi.fn(),
    navigationState: null,
    consumeNavigationState: () => null,
  }),
}));
vi.mock("../../contexts/AppStatusContext", () => ({
  useAppStatus: () => ({
    isOnline: true,
    level: "online",
    showBanner: false,
    bannerMessage: null,
    isSidecarUp: true,
  }),
}));
vi.mock("../../hooks/useWatchlistSort", () => ({
  useWatchlistSort: () => ({
    sortKey: "added_at",
    sortDirection: "desc",
    setSort: vi.fn(),
    restoreSort: vi.fn(),
  }),
}));
const view = vi.hoisted(() => ({ mode: "list" as "list" | "grid" }));
vi.mock("../../hooks/useViewMode", () => ({
  useViewMode: () => ({ viewMode: view.mode, setViewMode: vi.fn() }),
}));
vi.mock("../../hooks/useCategoryTree", () => ({
  useCategoryTree: () => ({
    tree: [],
    load: { ready: true, failed: false, inProgress: false, retry: vi.fn() },
    fetchCategories: vi.fn(),
    handleCreateCategory: vi.fn(),
    handleUpdateCategory: vi.fn(),
    handleDeleteCategory: vi.fn(),
  }),
}));
vi.mock("../../hooks/useSignalSummary", () => ({
  useSignalSummary: () => ({
    data: { repos_with_signals: 0 },
    isError: false,
    isPending: false,
    errorUpdateCount: 0,
    fetchStatus: "idle",
    refetch: vi.fn(),
  }),
}));
vi.mock("../../hooks/useUncheckedRepos", () => ({ useUncheckedRepos: () => null }));
vi.mock("../../hooks/useRepoCardLoadProblems", () => ({
  useRepoCardLoadProblems: () => ({
    failed: false,
    showingEarlier: false,
    inProgress: false,
    retry: () => undefined,
  }),
}));
vi.mock("../../hooks/useReposQuery", () => ({ useReposQuery: () => ({ dataUpdatedAt: 1 }) }));
vi.mock("../../hooks/useWindowedBatchRepoData", () => ({
  useWindowedBatchRepoData: () => ({
    dataMap: {},
    loading: false,
    error: null,
    setVisibleRange: vi.fn(),
    batchOwnsData: true,
  }),
}));
vi.mock("../../components/motion", () => ({
  AnimatedPage: ({ children, className }: { children: ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
}));
vi.mock("../../components/CategorySidebar", () => ({ CategorySidebar: () => null }));
vi.mock("../../components/AddRepoDialog", () => ({ AddRepoDialog: () => null }));

import { Watchlist } from "../Watchlist";

function makeRepo(id: number, name: string, categoryIds: number[] = []): RepoWithSignals {
  return {
    id,
    owner: "o",
    name,
    full_name: `o/${name}`,
    url: `https://github.com/o/${name}`,
    description: null,
    github_id: null,
    language: null,
    added_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    stars: 1,
    forks: 0,
    stars_delta_1d: null,
    stars_delta_7d: null,
    stars_delta_30d: null,
    velocity: null,
    acceleration: null,
    trend: null,
    forks_delta_7d: null,
    forks_delta_30d: null,
    issues_delta_7d: null,
    issues_delta_30d: null,
    last_fetched: null,
    category_ids: categoryIds,
  };
}

function initialState(repos: RepoWithSignals[], filters: Partial<WatchlistState["filters"]>) {
  return {
    repos,
    loadingState: { type: "idle" },
    isRefreshingAll: false,
    error: null,
    isConnected: true,
    reposLoad: { ready: true, failed: false, inProgress: false, retry: vi.fn() },
    dialogAddedMeanwhile: null,
    ui: {
      dialog: { isOpen: false, error: null },
      removeConfirm: { isOpen: false, repoId: null, repoName: "" },
    },
    filters: { selectedCategoryId: null, searchQuery: "", ...filters },
  } as WatchlistState;
}

function Harness({ initial }: { initial: WatchlistState }) {
  const [state, setState] = useState(initial);
  fake.current = state;
  fake.setState = setState as typeof fake.setState;
  return (
    <StateContext.Provider value={state}>
      <Watchlist />
    </StateContext.Provider>
  );
}

function renderWatchlist(
  repos: RepoWithSignals[],
  filters: Partial<WatchlistState["filters"]> = {}
) {
  fake.server = [...repos];
  const client = createTestQueryClient();
  return render(
    <QueryClientProvider client={client}>
      <Harness initial={initialState(repos, filters)} />
    </QueryClientProvider>
  );
}

function cardOf(fullName: string): HTMLElement {
  const card = screen.getByText(fullName).closest(".repo-card");
  if (!(card instanceof HTMLElement)) throw new Error(`no card for ${fullName}`);
  return card;
}

const removeButtonOf = (fullName: string) =>
  within(cardOf(fullName)).getByRole("button", { name: "Remove" });

/** 用鍵盤移除：在移除鈕上按 Enter 打開確認框（焦點在取消），Tab 到確認再按 Enter；框關掉時焦點回到移除鈕 */
async function removeWithKeyboard(user: ReturnType<typeof userEvent.setup>, fullName: string) {
  const button = removeButtonOf(fullName);
  button.focus();
  await user.keyboard("{Enter}");
  const dialog = await screen.findByRole("alertdialog");
  expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();
  await user.keyboard("{Tab}{Enter}");
  await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
  expect(button).toHaveFocus();
}

/**
 * 正式環境的排程：在 act 外更新（DefaultLane），passive effect 晚於 commit 之後的 microtask。
 * act 會在 microtask 之前把 passive effect 做完，測不出「卡片被移除時，畫面上的 id 已經換新了沒」
 */
function outsideAct(fn: () => void) {
  const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const previous = env.IS_REACT_ACT_ENVIRONMENT;
  env.IS_REACT_ACT_ENVIRONMENT = false;
  try {
    fn();
  } finally {
    env.IS_REACT_ACT_ENVIRONMENT = previous;
  }
}

const A = makeRepo(1, "alpha", [5]);
const B = makeRepo(2, "beta", [5]);
const C = makeRepo(3, "gamma");

beforeEach(() => {
  vi.clearAllMocks();
  view.mode = "list";
  scroll.reset();
});

describe("Watchlist focus after a card disappears", () => {
  it("moves to the next card's Remove button once the re-read list drops the removed repo", async () => {
    const user = userEvent.setup();
    renderWatchlist([A, B, C]);

    await removeWithKeyboard(user, "o/alpha");
    outsideAct(reread);

    await waitFor(() => expect(removeButtonOf("o/beta")).toHaveFocus());
  });

  it("leaves focus alone when the focused card scrolls out of the virtual list", async () => {
    // 捲出畫面而卸載的卡片還在清單上：不把焦點拖到同樣在畫面外的鄰卡
    renderWatchlist([A, B, C]);
    act(() => {
      removeButtonOf("o/alpha").focus();
    });

    act(() => scroll.to(1));
    await act(async () => {});

    expect(screen.queryByText("o/alpha")).not.toBeInTheDocument();
    expect(document.body).toHaveFocus();
  });

  it("does the same in the grid view", async () => {
    view.mode = "grid";
    const user = userEvent.setup();
    renderWatchlist([A, B, C]);

    await removeWithKeyboard(user, "o/beta");
    act(reread);

    await waitFor(() => expect(removeButtonOf("o/gamma")).toHaveFocus());
  });

  it("moves to the empty-state heading after the last repo is removed", async () => {
    const user = userEvent.setup();
    renderWatchlist([A]);

    await removeWithKeyboard(user, "o/alpha");
    act(reread);

    await waitFor(() =>
      expect(
        screen.getByRole("heading", { name: "No repositories in your watchlist yet." })
      ).toHaveFocus()
    );
  });

  it("moves to the empty-state heading after the only search match is removed", async () => {
    const user = userEvent.setup();
    renderWatchlist([A, B], { searchQuery: "alpha" });

    await removeWithKeyboard(user, "o/alpha");
    act(reread);

    await waitFor(() =>
      expect(
        screen.getByRole("heading", { name: "No repositories match your search." })
      ).toHaveFocus()
    );
  });

  describe("removing a repo from the selected category", () => {
    async function removeFromCategory(user: ReturnType<typeof userEvent.setup>, fullName: string) {
      within(cardOf(fullName)).getByRole("button", { name: "Remove from Category" }).focus();
      await user.keyboard("{Enter}");
      await waitFor(() => expect(actions.success).toHaveBeenCalled());
      act(reread);
    }

    it("moves to the next card itself while other cards remain", async () => {
      // 這顆按鈕不經確認框，鄰卡的同一顆是可以按的：焦點不移過去（再按一次 Enter 就移出那一張），移到卡片本身
      const user = userEvent.setup();
      renderWatchlist([A, B, C], { selectedCategoryId: 5 });

      await removeFromCategory(user, "o/alpha");

      await waitFor(() => expect(screen.getByRole("group", { name: "o/beta" })).toHaveFocus());
      expect(cardOf("o/beta")).toHaveFocus();
    });

    it("moves to the page title in selection mode, where the card itself toggles selection", async () => {
      const user = userEvent.setup();
      renderWatchlist([A, B, C], { selectedCategoryId: 5 });
      await user.click(screen.getByTestId("enter-selection-btn"));

      await removeFromCategory(user, "o/alpha");

      await waitFor(() => expect(screen.getByTestId("page-title")).toHaveFocus());
    });

    it("moves to the empty-state heading when the category becomes empty", async () => {
      const user = userEvent.setup();
      renderWatchlist([A, C], { selectedCategoryId: 5 });

      await removeFromCategory(user, "o/alpha");

      await waitFor(() =>
        expect(
          screen.getByRole("heading", { name: "No repositories in this category." })
        ).toHaveFocus()
      );
    });
  });

  describe("batch actions", () => {
    async function enterSelectionAndSelectAll(user: ReturnType<typeof userEvent.setup>) {
      await user.click(screen.getByTestId("enter-selection-btn"));
      await user.click(screen.getByTestId("select-all-btn"));
    }

    it("moves to the Select button after a batch remove succeeds and selection mode ends", async () => {
      // 做完時批次操作列連同確認框、打開確認框的移除鈕一起卸載：焦點還不回移除鈕，
      // 改放到移除鈕被拿掉時記下的落點（見 focusRescue 的 returnPlans）
      const user = userEvent.setup();
      renderWatchlist([A, B]);
      await enterSelectionAndSelectAll(user);

      screen.getByTestId("batch-remove").focus();
      await user.keyboard("{Enter}");
      const dialog = await screen.findByRole("alertdialog");
      expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();
      await user.keyboard("{Tab}{Enter}");

      await waitFor(() => expect(screen.getByTestId("enter-selection-btn")).toHaveFocus());
    });

    it("moves to the selected count when nothing is selected any more but selection mode stays", async () => {
      // 選的都不在清單上了（重讀之後）：批次操作列不畫，選取模式還在，「多選」鈕不在，焦點移到「已選 0 項」
      const user = userEvent.setup();
      renderWatchlist([A, B]);
      await user.click(screen.getByTestId("enter-selection-btn"));
      await user.click(within(cardOf("o/alpha")).getByRole("checkbox"));
      screen.getByTestId("batch-refresh").focus();

      fake.server = [B];
      act(reread);

      await waitFor(() => expect(screen.getByText("0 selected")).toHaveFocus());
    });
  });
});
