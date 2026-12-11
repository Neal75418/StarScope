/**
 * 探索頁拿掉一個篩選標籤之後，鍵盤焦點落到哪裡。頁面、篩選標籤、結果區與搜尋（含 300ms 的 debounce）用真的；
 * 篩選列換成幾顆直接套條件的按鈕，搜尋 API 換成假的：可以讓它先不回，看「搜尋中」那段時間焦點在哪裡。
 */
import type { ReactNode } from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import { createTestQueryClient } from "../../lib/react-query";
import { ToastProvider } from "../../components/Toast";
import type { SearchFilters } from "../../api/client";

const search = vi.hoisted(() => ({
  /** 還沒回的搜尋 */
  pending: [] as (() => void)[],
  /** false：搜尋先不回，等測試呼叫 pending 裡的 */
  auto: true,
}));

vi.mock("../../api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../api/client")>()),
  searchRepos: () =>
    new Promise((resolve) => {
      const repos = [1, 2].map((id) => ({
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
      const respond = () => resolve({ repos, total_count: 2, has_more: false });
      if (search.auto) respond();
      else search.pending.push(respond);
    }),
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

function renderPage() {
  return render(
    <QueryClientProvider client={createTestQueryClient()}>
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
    // 範圍標籤拿掉的是最小值：冒出來的「≤ 最大值」是新的標籤，拿掉的當下沒有別的標籤可落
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
    // 不落到下一個標籤的 ×：再按一次 Enter 就拿掉那一個
    const user = userEvent.setup();
    renderPage();
    await applyFilters(user, "set-language-and-topic");

    await removeWithKeyboard(user, "language");

    await waitFor(() => expect(screen.getByRole("group", { name: "#cli" })).toHaveFocus());
  });
});
