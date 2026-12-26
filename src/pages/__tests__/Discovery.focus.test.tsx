/**
 * 探索頁拿掉篩選標籤（一個或清除全部）、批次加入做完或批次加入列跟著背景重讀拿掉之後，鍵盤焦點移到哪裡；
 * 以及沒有結果時換條件，當下說什麼。
 * 頁面、篩選標籤、結果區、批次加入列與搜尋（含 300ms 的 debounce）用真的；篩選列換成幾顆直接套條件的按鈕，
 * 搜尋與批次加入的 API 換成假的：搜尋可以先不回，看「搜尋中」那段時間焦點在哪裡。
 */
import type { ReactNode } from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { createTestQueryClient } from "../../lib/react-query";
import { ToastProvider } from "../../components/Toast";
import type { SearchFilters } from "../../api/client";

const search = vi.hoisted(() => ({
  /** 還沒回的搜尋 */
  pending: [] as (() => void)[],
  /** false：搜尋先不回，等測試呼叫 pending 裡的 */
  auto: true,
  /** 批次加入的回應 */
  batchResult: null as unknown,
  /** 搜尋回來的結果 */
  ids: [1, 2],
}));

vi.mock("../../api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../api/client")>()),
  searchRepos: () =>
    new Promise((resolve) => {
      const repos = search.ids.map((id) => ({
        id,
        full_name: `a/r${id}`,
        owner: "a",
        name: `r${id}`,
        description: null,
        language: null,
        stars: 1,
        forks: 0,
        url: `https://github.com/a/r${id}`,
        topics: [],
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
        owner_avatar_url: null,
        open_issues_count: 0,
        license_spdx: null,
        license_name: null,
        archived: false,
      }));
      const respond = () => resolve({ repos, total_count: repos.length, has_more: false });
      if (search.auto) respond();
      else search.pending.push(respond);
    }),
  batchAddRepos: () => Promise.resolve(search.batchResult),
}));

vi.mock("../../contexts/WatchlistContext", () => ({
  useWatchlistState: () => ({
    repos: [],
    reposLoad: { ready: true, failed: false, inProgress: false, retry: vi.fn() },
  }),
  useWatchlistActions: () => ({ invalidateRepos: vi.fn() }),
}));

vi.mock("../../components/motion", () => ({
  AnimatedPage: ({ children, className }: { children: ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
}));

vi.mock("../../components/discovery", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../components/discovery")>()),
  RecommendedForYou: () => null,
  ForYouFeed: () => null,
  TrendingFilters: () => null,
  DiscoverySearchBar: () => null,
  DiscoveryFilters: ({ onFiltersChange }: { onFiltersChange: (f: SearchFilters) => void }) => (
    <div>
      <button onClick={() => onFiltersChange({ language: "Rust" })}>set-language</button>
      <button onClick={() => onFiltersChange({ minStars: 100, maxStars: 900 })}>
        set-star-range
      </button>
      <button onClick={() => onFiltersChange({ language: "Rust", topic: "cli" })}>
        set-language-and-topic
      </button>
    </div>
  ),
}));

import { Discovery } from "../Discovery";

let client: QueryClient;

function renderPage() {
  client = createTestQueryClient();
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <Discovery />
      </ToastProvider>
    </QueryClientProvider>
  );
}

/** 套上條件、等結果出來 */
async function applyFilters(user: ReturnType<typeof userEvent.setup>, button: string) {
  await user.click(screen.getByText(button));
  await screen.findByText("2 results", {}, { timeout: 2000 });
}

/** 用鍵盤拿掉標籤：聚焦它的 ×、按 Enter */
async function removeWithKeyboard(user: ReturnType<typeof userEvent.setup>, tag: string) {
  const button = screen.getByRole("button", { name: `Remove ${tag} filter` });
  button.focus();
  await user.keyboard("{Enter}");
  await waitFor(() => expect(button).not.toBeInTheDocument());
}

beforeEach(() => {
  search.pending = [];
  search.auto = true;
  search.batchResult = null;
  search.ids = [1, 2];
});

describe("Discovery focus after a filter tag is removed", () => {
  it("moves to the page title after the only tag is removed", async () => {
    const user = userEvent.setup();
    renderPage();
    await applyFilters(user, "set-language");

    await removeWithKeyboard(user, "language");

    await waitFor(() => expect(screen.getByTestId("page-title")).toHaveFocus());
  });

  it("stays on the page title when removing the star range brings up a new max stars tag and the results start loading again", async () => {
    // 範圍標籤拿掉的是最小值：冒出來的「≤ 最大值」是新的標籤，拿掉的當下沒有別的標籤可以接焦點
    const user = userEvent.setup();
    renderPage();
    await applyFilters(user, "set-star-range");
    search.auto = false;

    await removeWithKeyboard(user, "min stars");

    await waitFor(() => expect(screen.getByTestId("page-title")).toHaveFocus());
    expect(screen.getByRole("button", { name: "Remove max stars filter" })).toBeInTheDocument();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 400));
    });
    expect(screen.getByText("Searching...")).toBeInTheDocument();
    expect(screen.getByTestId("page-title")).toHaveFocus();

    act(() => search.pending.forEach((respond) => respond()));
    await screen.findByText("2 results");
    expect(screen.getByTestId("page-title")).toHaveFocus();
  });

  it("moves to the next tag itself when one of two tags is removed", async () => {
    // 焦點不移到下一個標籤的 ×：再按一次 Enter 就拿掉那一個
    const user = userEvent.setup();
    renderPage();
    await applyFilters(user, "set-language-and-topic");

    await removeWithKeyboard(user, "language");

    await waitFor(() => expect(screen.getByRole("group", { name: "#cli" })).toHaveFocus());
  });
});

describe("Discovery when the conditions change after nothing was found", () => {
  it("says it is searching right away, before the new search is sent", async () => {
    const user = userEvent.setup();
    search.ids = [];
    renderPage();
    await user.click(screen.getByText("set-language"));
    await screen.findByText("No repositories found", {}, { timeout: 2000 });

    await user.click(screen.getByText("set-star-range"));

    expect(screen.queryByText("No repositories found")).toBeNull();
    expect(screen.getByText("Searching...")).toBeInTheDocument();
    // 送出、讀完之後照樣說沒有
    await screen.findByText("No repositories found", {}, { timeout: 2000 });
  });
});

describe("Discovery focus after clearing all filters", () => {
  it("moves to the page title", async () => {
    // 條件列與搜尋結果都換成推薦，結果數也不在了
    const user = userEvent.setup();
    renderPage();
    await applyFilters(user, "set-language-and-topic");
    const clearAll = screen.getByRole("button", { name: "Clear all" });
    clearAll.focus();

    await user.keyboard("{Enter}");

    await waitFor(() => expect(clearAll).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByTestId("page-title")).toHaveFocus());
  });
});

describe("Discovery focus after a batch add", () => {
  /** 選兩個結果、聚焦批次加入鈕 */
  async function selectTwo(user: ReturnType<typeof userEvent.setup>) {
    renderPage();
    await applyFilters(user, "set-language");
    screen.getByRole("button", { name: "Select" }).focus();
    await user.keyboard("{Enter}");
    for (const box of screen.getAllByRole("checkbox")) await user.click(box);
    const add = screen.getByRole("button", { name: "Add 2 to Watchlist" });
    add.focus();
    return add;
  }

  /** 選兩個結果、在批次加入鈕上按 Enter */
  async function batchAddTwo(user: ReturnType<typeof userEvent.setup>, result: unknown) {
    search.batchResult = result;
    const add = await selectTwo(user);
    await user.keyboard("{Enter}");
    return add;
  }

  it("moves to the results count once everything was added and the bar goes away", async () => {
    // 焦點不移到「選取」：再按一下 Enter 就又進入選取模式。結果數那時還在、內容不變（批次加入不改搜尋條件）
    const user = userEvent.setup();
    const add = await batchAddTwo(user, {
      total: 2,
      success: 2,
      skipped: 0,
      failed: 0,
      failures: [],
      rate_limited: false,
    });

    await waitFor(() => expect(add).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByText("2 results")).toHaveFocus());
  });

  it("leaves focus on the add button when some could not be added and the bar stays", async () => {
    const user = userEvent.setup();
    const add = await batchAddTwo(user, {
      total: 2,
      success: 1,
      skipped: 0,
      failed: 1,
      failures: [{ full_name: "a/r2", code: "UNEXPECTED" }],
      rate_limited: false,
    });

    await screen.findByText(/Added 1/);
    await act(async () => {});

    expect(add).toBeInTheDocument();
    expect(add).toHaveFocus();
  });

  it("moves to the page title when a reread comes back empty and the bar goes away with the selection", async () => {
    // 背景重讀回來沒有結果：要加入的只算結果裡還有的選取，一個都不剩時這一列拿掉，結果數也換成沒有結果的說明
    const user = userEvent.setup();
    const add = await selectTwo(user);

    search.ids = [];
    await act(() => client.invalidateQueries());

    await waitFor(() => expect(add).not.toBeInTheDocument());
    expect(screen.queryByText(/^\d+ results$/)).toBeNull();
    await waitFor(() => expect(screen.getByTestId("page-title")).toHaveFocus());
  });
});
