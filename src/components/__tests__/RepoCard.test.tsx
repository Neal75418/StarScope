/**
 * 追蹤清單選取模式：點卡片本身、在卡片上按 Enter／空白鍵各只切換一次；勾選框、按鈕與連結各自做自己的事，不另外切換選取。
 * 另外驗勾選框與卡片念出來的名稱與選取狀態，以及卡片從清單上拿掉時焦點移到哪裡；只是捲出虛擬清單時不移焦點。
 */
import { describe, it, expect, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { useState } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createTestQueryClient } from "../../lib/react-query";
import { openUrl } from "@tauri-apps/plugin-opener";
import { RepoCard } from "../RepoCard";
import { getBackfillStatus } from "../../api/client";
import type { RepoWithSignals } from "../../api/client";

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("../../hooks/useRepoCardData", () => ({
  useRepoCardData: () => ({ badges: [], badgesLoading: false, activeSignalCount: 0 }),
}));
vi.mock("../../api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../api/client")>()),
  // 展開的星數圖表讀不到：顯示說明與重試
  getStarsChart: vi.fn().mockRejectedValue(new Error("boom")),
  getBackfillStatus: vi.fn().mockResolvedValue({ can_backfill: false }),
}));

const repo: RepoWithSignals = {
  id: 1,
  owner: "facebook",
  name: "react",
  full_name: "facebook/react",
  url: "https://github.com/facebook/react",
  description: "A JavaScript library",
  github_id: null,
  language: "JavaScript",
  added_at: "2024-01-01T00:00:00Z",
  updated_at: "2024-06-01T00:00:00Z",
  stars: 200000,
  forks: 40000,
  stars_delta_1d: 70,
  stars_delta_7d: 500,
  stars_delta_30d: 2000,
  velocity: 71.4,
  acceleration: 5.2,
  trend: 1,
  forks_delta_7d: null,
  forks_delta_30d: null,
  issues_delta_7d: null,
  issues_delta_30d: null,
  last_fetched: "2024-06-01T00:00:00Z",
  category_ids: [],
};

const noop = () => {};

/** 選取狀態放在外層的 state（同 Watchlist）：切換兩次就等於沒切換，畫面上看得出來 */
function Selectable({
  onToggle,
  onFetch = noop,
}: {
  onToggle: (id: number) => void;
  onFetch?: (id: number) => void;
}) {
  const [selected, setSelected] = useState(false);
  const [client] = useState(createTestQueryClient);
  return (
    <QueryClientProvider client={client}>
      <RepoCard
        repo={repo}
        handlers={{ onFetch, onRemove: noop }}
        compact
        isSelectionMode
        isSelected={selected}
        onToggleSelection={(id) => {
          onToggle(id);
          setSelected((s) => !s);
        }}
      />
    </QueryClientProvider>
  );
}

describe("RepoCard selection", () => {
  it("names the checkbox and the card, and says whether the card is selected", async () => {
    render(<Selectable onToggle={vi.fn()} />);
    expect(screen.getByRole("checkbox", { name: "Select facebook/react" })).not.toBeChecked();
    const card = screen.getByRole("button", { name: "facebook/react", pressed: false });

    await userEvent.setup().click(card);

    expect(screen.getByRole("button", { name: "facebook/react", pressed: true })).toBe(card);
  });

  it("clicking the checkbox selects the card once", async () => {
    // 卡片沒有略過勾選框上的點擊的話：勾選框切換一次、click 冒泡到卡片又切換一次，最後等於沒勾
    const onToggle = vi.fn();
    render(<Selectable onToggle={onToggle} />);

    await userEvent.setup().click(screen.getByTestId("repo-select-1"));

    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("repo-select-1")).toBeChecked();
  });

  it("Space on the focused checkbox selects it once", async () => {
    const user = userEvent.setup();
    const onToggle = vi.fn();
    render(<Selectable onToggle={onToggle} />);
    screen.getByTestId("repo-select-1").focus();

    await user.keyboard(" ");

    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("repo-select-1")).toBeChecked();
  });

  it("clicking the card itself selects it once", async () => {
    const onToggle = vi.fn();
    render(<Selectable onToggle={onToggle} />);

    await userEvent.setup().click(screen.getByText("A JavaScript library"));

    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("repo-select-1")).toBeChecked();
  });

  it.each([" ", "{Enter}"])("pressing %s on the focused card selects it once", async (key) => {
    const user = userEvent.setup();
    const onToggle = vi.fn();
    const { container } = render(<Selectable onToggle={onToggle} />);
    (container.querySelector(".repo-card") as HTMLElement).focus();

    await user.keyboard(key);

    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("repo-select-1")).toBeChecked();
  });

  it("Enter on the focused checkbox does nothing, like any checkbox", async () => {
    // 原生勾選框不理 Enter；傳上去的話卡片的鍵盤處理會把它當成切換
    const user = userEvent.setup();
    const onToggle = vi.fn();
    render(<Selectable onToggle={onToggle} />);
    screen.getByTestId("repo-select-1").focus();

    await user.keyboard("{Enter}");

    expect(onToggle).not.toHaveBeenCalled();
  });

  it.each([
    ["the checkbox", () => screen.getByTestId("repo-select-1")],
    ["the card", (container: HTMLElement) => container.querySelector(".repo-card") as HTMLElement],
  ])("holding Space on %s selects it once", async (_where, target) => {
    // 按住不放時 keydown 會一直重複：每次都切換的話，放開時停在哪裡看按了多久
    const user = userEvent.setup();
    const onToggle = vi.fn();
    const { container } = render(<Selectable onToggle={onToggle} />);
    target(container).focus();

    await user.keyboard("[Space>4/]");

    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("repo-select-1")).toBeChecked();
  });

  it("holding Space on the card selects it once on a platform that does not mark the repeats", () => {
    // 舊版 WebKitGTK 按住時每一下的 repeat 都是 false：只看 repeat 的話每一下都切換，放開時停在哪裡看按了多久。
    // 上一條的 user-event 從第二下起帶 repeat，分不出卡片看的是 repeat 還是自己判斷的重複
    const onToggle = vi.fn();
    const { container } = render(<Selectable onToggle={onToggle} />);
    const card = container.querySelector(".repo-card") as HTMLElement;
    card.focus();

    for (let i = 0; i < 3; i++) fireEvent.keyDown(card, { key: " " });
    fireEvent.keyUp(card, { key: " " });

    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("repo-select-1")).toBeChecked();
  });

  it("clicking a button on the card does what the button says, without changing the selection", async () => {
    const onToggle = vi.fn();
    const onFetch = vi.fn();
    render(<Selectable onToggle={onToggle} onFetch={onFetch} />);

    await userEvent.setup().click(screen.getByRole("button", { name: "Refresh" }));

    expect(onFetch).toHaveBeenCalledWith(1);
    expect(onToggle).not.toHaveBeenCalled();
  });

  it.each(["{Enter}", " "])(
    "pressing %s on a focused button on the card presses the button, not the selection",
    async (key) => {
      // 卡片不能接走在按鈕上按的鍵：接走的話會變成切換選取，按鈕本身沒反應
      const user = userEvent.setup();
      const onToggle = vi.fn();
      const onFetch = vi.fn();
      render(<Selectable onToggle={onToggle} onFetch={onFetch} />);
      screen.getByRole("button", { name: "Refresh" }).focus();

      await user.keyboard(key);

      expect(onFetch).toHaveBeenCalledWith(1);
      expect(onToggle).not.toHaveBeenCalled();
    }
  );

  it("clicking the repository name opens it without changing the selection", async () => {
    const onToggle = vi.fn();
    render(<Selectable onToggle={onToggle} />);

    await userEvent.setup().click(screen.getByRole("link", { name: "facebook/react" }));

    expect(openUrl).toHaveBeenCalledWith("https://github.com/facebook/react");
    expect(onToggle).not.toHaveBeenCalled();
  });
});

/** 卡片在一個有標題落點的區塊裡（同 Watchlist 的清單與空狀態標題），shown 為 false 時卡片被拿掉 */
function InList({
  shown,
  listedIds,
  chartExpanded,
}: {
  shown: boolean;
  listedIds?: ReadonlySet<number>;
  chartExpanded?: boolean;
}) {
  const [client] = useState(createTestQueryClient);
  const displayedIdsRef = listedIds ? { current: listedIds } : undefined;
  return (
    <QueryClientProvider client={client}>
      <div data-focus-region>
        <h3 tabIndex={-1} data-focus-landing>
          Repos
        </h3>
        {shown && (
          <RepoCard
            repo={repo}
            handlers={{ onFetch: noop, onRemove: noop }}
            displayedIdsRef={displayedIdsRef}
            chartExpanded={chartExpanded}
          />
        )}
      </div>
    </QueryClientProvider>
  );
}

describe("RepoCard focus when the card goes away", () => {
  async function removeCardWithFocusOnRemove(listedIds?: ReadonlySet<number>) {
    const view = render(<InList shown listedIds={listedIds} />);
    screen.getByRole("button", { name: "Remove" }).focus();
    view.rerender(<InList shown={false} listedIds={listedIds} />);
    // 焦點在卡片被拿掉之後的 microtask 才移
    await act(async () => {});
  }

  it("moves focus when its repo is no longer listed", async () => {
    await removeCardWithFocusOnRemove(new Set());

    expect(screen.getByRole("heading", { name: "Repos" })).toHaveFocus();
  });

  it("moves focus when the list does not say which repos are listed", async () => {
    await removeCardWithFocusOnRemove(undefined);

    expect(screen.getByRole("heading", { name: "Repos" })).toHaveFocus();
  });

  it("leaves focus alone when its repo is still listed (scrolled out of a virtual list)", async () => {
    await removeCardWithFocusOnRemove(new Set([repo.id]));

    expect(document.activeElement).toBe(document.body);
  });

  it("leaves focus alone when it is scrolled out with focus on its chart's Retry", async () => {
    // 圖表讀不到時的那一行自己也會救焦點：卡片說不救，它也不能把焦點移到別的卡片或區塊標題
    const listedIds = new Set([repo.id]);
    const view = render(<InList shown listedIds={listedIds} chartExpanded />);
    (await screen.findByRole("button", { name: "Retry" })).focus();
    view.rerender(<InList shown={false} listedIds={listedIds} chartExpanded />);
    await act(async () => {});

    expect(document.activeElement).toBe(document.body);
  });
});

describe("RepoCard chart", () => {
  function showChart(stars: number) {
    vi.mocked(getBackfillStatus).mockClear();
    render(
      <QueryClientProvider client={createTestQueryClient()}>
        <RepoCard
          repo={{ ...repo, stars }}
          handlers={{ onFetch: noop, onRemove: noop }}
          chartExpanded
        />
      </QueryClientProvider>
    );
  }

  it("does not check whether history can be filled in when the repo has too many stars for it", async () => {
    // 會問的話，先冒出「檢查中」再消失
    showChart(5001);

    await screen.findByRole("button", { name: "Retry" });
    expect(getBackfillStatus).not.toHaveBeenCalled();
  });

  it("checks whether history can be filled in up to that many stars", async () => {
    showChart(5000);

    await screen.findByRole("button", { name: "Retry" });
    expect(getBackfillStatus).toHaveBeenCalledWith(1);
  });
});
