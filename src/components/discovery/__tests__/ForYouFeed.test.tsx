/**
 * ForYouFeed 測試：渲染、推薦理由、回饋動作。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { ForYouFeed } from "../ForYouFeed";
import { ToastProvider } from "../../Toast";
import * as client from "../../../api/client";
import { ApiError } from "../../../api/types";
import type { FeedItem } from "../../../api/types";
import { API_ERROR_MESSAGES } from "../../../constants/api";

vi.mock("../../../api/client");
vi.mock("../../../utils/url", () => ({ safeOpenUrl: vi.fn() }));
vi.mock("../../../contexts/AppStatusContext", () => ({
  useAppStatus: () => ({ isOnline: true, level: "online", showBanner: false, bannerMessage: null }),
}));

function renderWithClient(ui: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>{ui}</ToastProvider>
    </QueryClientProvider>
  );
}

function shownToasts(type: "success" | "warning" | "error" | "info"): string[] {
  return [...document.querySelectorAll(`.toast-${type} .toast-message`)].map(
    (el) => el.textContent ?? ""
  );
}

const ITEM = {
  id: 1,
  github_id: 10,
  full_name: "a/one",
  owner: "a",
  name: "one",
  description: "a tauri app",
  language: "Rust",
  topics: ["tauri"],
  stars: 380,
  forks: 4,
  url: "https://github.com/a/one",
  owner_avatar_url: null,
  score: 2.5,
  reason: {
    matched: ["topic:tauri"],
    stars: 380,
    age_days: 45,
    pushed_at: "2026-07-30T00:00:00Z",
  },
  feedback: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(client.getFeed).mockResolvedValue({
    feed_date: "2026-08-01",
    has_interests: true,
    generated: false,
    interests_rejected: false,
    items: [ITEM],
  });
  vi.mocked(client.getFeedStats).mockResolvedValue({
    days: 30,
    shown: 81,
    opened: 12,
    starred: 1,
    dismissed: 3,
  });
  vi.mocked(client.markFeedItemOpened).mockResolvedValue(undefined);
});

describe("ForYouFeed", () => {
  it("reason line shows matched interests without the noisy topic: prefix", async () => {
    renderWithClient(
      <ForYouFeed onAddToWatchlist={vi.fn()} onUnstar={vi.fn()} watchlistFullNames={new Set()} />
    );
    expect(await screen.findByText("a/one")).toBeInTheDocument();
    const reasonLine = screen.getByTestId("feed-reason-1");
    expect(reasonLine).toHaveTextContent("tauri");
    expect(reasonLine.textContent).not.toContain("topic:");
    // 星數只在 meta 列出現一次，理由行不重複同一個數字
    expect(reasonLine.textContent).not.toContain("380");
  });

  it("keeps the kind prefix for non-topic matches (that is how it got pulled in)", async () => {
    vi.mocked(client.getFeed).mockResolvedValue({
      feed_date: "2026-08-01",
      has_interests: true,
      generated: false,
      interests_rejected: false,
      items: [{ ...ITEM, reason: { ...ITEM.reason, matched: ["topic:tauri", "language:rust"] } }],
    });
    renderWithClient(
      <ForYouFeed onAddToWatchlist={vi.fn()} onUnstar={vi.fn()} watchlistFullNames={new Set()} />
    );
    await screen.findByText("a/one");
    expect(screen.getByTestId("feed-reason-1")).toHaveTextContent("tauri · language:rust");
  });

  it("shows 'created today' instead of the awkward '0 days old'", async () => {
    vi.mocked(client.getFeed).mockResolvedValue({
      feed_date: "2026-08-01",
      has_interests: true,
      generated: false,
      interests_rejected: false,
      items: [{ ...ITEM, reason: { ...ITEM.reason, age_days: 0 } }],
    });
    renderWithClient(
      <ForYouFeed onAddToWatchlist={vi.fn()} onUnstar={vi.fn()} watchlistFullNames={new Set()} />
    );
    await screen.findByText("a/one");
    // 動詞開頭（Created …）與其他卡片的「Created 3d」對齊，掃讀時錨點一致
    expect(screen.getByTestId("feed-age-1")).toHaveTextContent("Created today");
  });

  // 這一列旁邊就是「Last push 4h」。寫成 `45 days old` 的話，跟鄰居比不只
  // 單位不同（英文縮寫 vs 完整字），語序也相反（值+標籤 vs 標籤+值）。
  // 全站 14 個相對時間呼叫端都用縮寫，同一頁的搜尋結果卡也是。
  it("建立時間與鄰居同一套縮寫、同一種語序", async () => {
    renderWithClient(
      <ForYouFeed onAddToWatchlist={vi.fn()} onUnstar={vi.fn()} watchlistFullNames={new Set()} />
    );
    await screen.findByText("a/one");

    // ITEM.reason.age_days = 45
    expect(screen.getByTestId("feed-age-1")).toHaveTextContent("Created 1mo");
    expect(screen.getByTestId("feed-age-1")).not.toHaveTextContent("days old");
  });

  it("names the card buttons by their text, without the emoji", async () => {
    // emoji 不藏起來會算進按鈕名稱，被念成字元名（prohibited、star）
    renderWithClient(
      <ForYouFeed
        onAddToWatchlist={vi.fn()}
        onUnstar={vi.fn()}
        watchlistFullNames={new Set(["a/one"])}
      />
    );
    await screen.findByText("a/one");

    expect(screen.getByTestId("feed-dismiss-1")).toHaveAccessibleName("Not interested");
    expect(screen.getByTestId("feed-star-1")).toHaveAccessibleName("In Watchlist");
    expect(screen.getByTestId("feed-dismiss-1")).toHaveTextContent("🚫 Not interested");
    expect(screen.getByTestId("feed-star-1")).toHaveTextContent("⭐ In Watchlist");
  });

  it("dismiss button sends feedback", async () => {
    vi.mocked(client.sendFeedFeedback).mockResolvedValue({ ...ITEM, feedback: "dismissed" });
    renderWithClient(
      <ForYouFeed onAddToWatchlist={vi.fn()} onUnstar={vi.fn()} watchlistFullNames={new Set()} />
    );
    await screen.findByText("a/one");
    fireEvent.click(screen.getByTestId("feed-dismiss-1"));
    await waitFor(() => expect(client.sendFeedFeedback).toHaveBeenCalledWith(1, "dismissed"));
  });

  it("track button calls onAddToWatchlist and sends starred feedback", async () => {
    vi.mocked(client.sendFeedFeedback).mockResolvedValue({ ...ITEM, feedback: "starred" });
    const onAdd = vi.fn().mockResolvedValue(true);
    renderWithClient(
      <ForYouFeed onAddToWatchlist={onAdd} onUnstar={vi.fn()} watchlistFullNames={new Set()} />
    );
    await screen.findByText("a/one");
    fireEvent.click(screen.getByTestId("feed-star-1"));
    await waitFor(() => expect(onAdd).toHaveBeenCalled());
    expect(client.sendFeedFeedback).toHaveBeenCalledWith(1, "starred");
  });

  it("does not send starred feedback when adding to watchlist fails", async () => {
    const onAdd = vi.fn().mockResolvedValue(false);
    renderWithClient(
      <ForYouFeed onAddToWatchlist={onAdd} onUnstar={vi.fn()} watchlistFullNames={new Set()} />
    );
    await screen.findByText("a/one");
    fireEvent.click(screen.getByTestId("feed-star-1"));
    await waitFor(() => expect(onAdd).toHaveBeenCalled());
    expect(client.sendFeedFeedback).not.toHaveBeenCalledWith(1, "starred");
  });

  it("says to add interests, without building anything, when there are none", async () => {
    vi.mocked(client.getFeed).mockResolvedValue({
      feed_date: "2026-08-01",
      has_interests: false,
      generated: false,
      interests_rejected: false,
      items: [],
    });
    renderWithClient(
      <ForYouFeed onAddToWatchlist={vi.fn()} onUnstar={vi.fn()} watchlistFullNames={new Set()} />
    );
    expect(await screen.findByTestId("feed-empty-state")).toHaveTextContent(
      "No feed today. Add interests in Settings to activate."
    );
    expect(client.generateFeed).not.toHaveBeenCalled();
  });

  it("says there is nothing new today, not to add interests, when building finds nothing", async () => {
    // 有興趣、只是搜到的都推薦過、已追蹤或被排除：叫他去新增興趣是答非所問
    vi.mocked(client.getFeed).mockResolvedValue({
      feed_date: "2026-08-01",
      has_interests: true,
      generated: false,
      interests_rejected: false,
      items: [],
    });
    vi.mocked(client.generateFeed).mockResolvedValue({
      feed_date: "2026-08-01",
      generated: 0,
    });
    renderWithClient(
      <ForYouFeed onAddToWatchlist={vi.fn()} onUnstar={vi.fn()} watchlistFullNames={new Set()} />
    );
    const empty = await screen.findByTestId("feed-empty-state");
    expect(empty).toHaveTextContent(
      "No new picks today: nothing recent matched your interests that hasn't already been picked, tracked or excluded. We'll keep looking — you can also add more interests in Settings."
    );
    expect(client.generateFeed).toHaveBeenCalledTimes(1);
  });

  it("shows last push time so a dead project can be ruled out at a glance", async () => {
    renderWithClient(
      <ForYouFeed onAddToWatchlist={vi.fn()} onUnstar={vi.fn()} watchlistFullNames={new Set()} />
    );
    await screen.findByText("a/one");
    expect(screen.getByTestId("feed-pushed-1")).toBeInTheDocument();
  });

  it("omits last push when the repo has no pushed_at", async () => {
    vi.mocked(client.getFeed).mockResolvedValue({
      feed_date: "2026-08-01",
      has_interests: true,
      generated: false,
      interests_rejected: false,
      items: [{ ...ITEM, reason: { ...ITEM.reason, pushed_at: null } }],
    });
    renderWithClient(
      <ForYouFeed onAddToWatchlist={vi.fn()} onUnstar={vi.fn()} watchlistFullNames={new Set()} />
    );
    await screen.findByText("a/one");
    expect(screen.queryByTestId("feed-pushed-1")).not.toBeInTheDocument();
  });

  it("shows the feed date so it is clear which day the picks belong to", async () => {
    renderWithClient(
      <ForYouFeed onAddToWatchlist={vi.fn()} onUnstar={vi.fn()} watchlistFullNames={new Set()} />
    );
    expect(await screen.findByTestId("feed-date")).toHaveTextContent("2026-08-01");
  });

  it("locks the track button while adding so a double-click cannot add twice", async () => {
    let resolveAdd!: (v: boolean) => void;
    const onAdd = vi.fn().mockReturnValue(new Promise<boolean>((r) => (resolveAdd = r)));
    renderWithClient(
      <ForYouFeed onAddToWatchlist={onAdd} onUnstar={vi.fn()} watchlistFullNames={new Set()} />
    );
    await screen.findByText("a/one");
    const btn = screen.getByTestId("feed-star-1");
    expect(btn).toHaveAttribute("aria-disabled", "false");
    fireEvent.click(btn);
    // 鎖住但不停用：停用正拿著焦點的按鈕，焦點會掉到 body
    expect(btn).toHaveAttribute("aria-disabled", "true");
    expect(btn).not.toBeDisabled();
    fireEvent.click(btn);
    expect(onAdd).toHaveBeenCalledTimes(1);
    resolveAdd(true);
    await waitFor(() => expect(btn).toHaveAttribute("aria-disabled", "false"));
  });

  it("never re-adds a repo that is already tracked", async () => {
    // 加成功之後卡片還在清單上。這顆按鈕現在是「取消」而不是鎖住，但它絕不能
    // 再送一次新增——後端會回 400 ALREADY_TRACKED，畫面說已經在追蹤清單。
    const onAdd = vi.fn();
    renderWithClient(
      <ForYouFeed
        onAddToWatchlist={onAdd}
        onUnstar={vi.fn()}
        watchlistFullNames={new Set(["a/one"])}
      />
    );
    await screen.findByText("a/one");

    fireEvent.click(screen.getByTestId("feed-star-1"));

    expect(onAdd).not.toHaveBeenCalled();
  });

  it("knows an item is tracked by its GitHub id when the repo was renamed after the pick", async () => {
    // 卡片停在推薦產生時的名稱 a/one（github_id 10）；之後改名，本機那一列已經是新名稱 a/renamed
    const onAdd = vi.fn();
    renderWithClient(
      <ForYouFeed
        onAddToWatchlist={onAdd}
        onUnstar={vi.fn()}
        watchlistFullNames={new Set(["a/renamed"])}
        watchlistGithubIds={new Set([10])}
      />
    );
    await screen.findByText("a/one");

    fireEvent.click(screen.getByTestId("feed-star-1"));

    expect(onAdd).not.toHaveBeenCalled();
  });

  it("shows all-caught-up message when every item has been dismissed", async () => {
    vi.mocked(client.getFeed).mockResolvedValue({
      feed_date: "2026-08-01",
      has_interests: true,
      generated: false,
      interests_rejected: false,
      items: [{ ...ITEM, feedback: "dismissed" }],
    });
    renderWithClient(
      <ForYouFeed onAddToWatchlist={vi.fn()} onUnstar={vi.fn()} watchlistFullNames={new Set()} />
    );
    expect(await screen.findByTestId("feed-all-dismissed")).toBeInTheDocument();
    expect(screen.queryByText("a/one")).not.toBeInTheDocument();
  });

  it("summary line reports the 30-day counts", async () => {
    renderWithClient(
      <ForYouFeed onAddToWatchlist={vi.fn()} onUnstar={vi.fn()} watchlistFullNames={new Set()} />
    );
    const line = await screen.findByTestId("feed-stats");
    expect(line).toHaveTextContent("81");
    expect(line).toHaveTextContent("12");
  });

  it("hides the summary rather than showing zeros before stats load", async () => {
    // 0 與「還沒載到」是兩件事：用 0 佔位會讓人以為 feed 一條都沒推過
    vi.mocked(client.getFeedStats).mockReturnValue(new Promise(() => {}));
    renderWithClient(
      <ForYouFeed onAddToWatchlist={vi.fn()} onUnstar={vi.fn()} watchlistFullNames={new Set()} />
    );
    await screen.findByText("a/one");
    expect(screen.queryByTestId("feed-stats")).not.toBeInTheDocument();
    expect(screen.queryByTestId("feed-stats-load-error")).not.toBeInTheDocument();
  });

  it("says the summary could not be read and offers a retry, instead of zeros or nothing", async () => {
    let finishRetry!: (value: Awaited<ReturnType<typeof client.getFeedStats>>) => void;
    vi.mocked(client.getFeedStats)
      .mockRejectedValueOnce(new ApiError(500, "boom"))
      .mockReturnValueOnce(new Promise((resolve) => (finishRetry = resolve)));
    renderWithClient(
      <ForYouFeed onAddToWatchlist={vi.fn()} onUnstar={vi.fn()} watchlistFullNames={new Set()} />
    );

    const error = await screen.findByTestId("feed-stats-load-error");
    expect(error).toHaveTextContent("Couldn't load the 30-day summary.");
    expect(screen.queryByTestId("feed-stats")).not.toBeInTheDocument();
    fireEvent.click(within(error).getByRole("button", { name: "Retry" }));

    // 重試中說明與按鈕留著，按鈕說重試中
    expect(await within(error).findByRole("button", { name: "Retrying…" })).toHaveAttribute(
      "aria-disabled",
      "true"
    );
    finishRetry({ days: 30, shown: 81, opened: 12, starred: 1, dismissed: 3 });

    expect(await screen.findByTestId("feed-stats")).toHaveTextContent("81");
    expect(screen.queryByTestId("feed-stats-load-error")).not.toBeInTheDocument();
  });

  it("keeps the summary and says it was not updated when reading it again fails", async () => {
    // 按「不感興趣」之後重讀摘要：讀不到時數字是之前的，要說
    vi.mocked(client.getFeedStats)
      .mockResolvedValueOnce({ days: 30, shown: 81, opened: 12, starred: 1, dismissed: 3 })
      .mockRejectedValue(new ApiError(500, "boom"));
    vi.mocked(client.sendFeedFeedback).mockResolvedValue({ ...ITEM, feedback: "dismissed" });
    renderWithClient(
      <ForYouFeed onAddToWatchlist={vi.fn()} onUnstar={vi.fn()} watchlistFullNames={new Set()} />
    );
    await screen.findByTestId("feed-stats");
    fireEvent.click(screen.getByTestId("feed-dismiss-1"));

    expect(await screen.findByTestId("feed-stats-refresh-failed")).toHaveTextContent(
      "The 30-day numbers weren't updated; these are from earlier."
    );
    expect(screen.getByTestId("feed-stats")).toHaveTextContent("81");
  });
});

describe("ForYouFeed feedback that does not go through", () => {
  it("says which pick was not marked as not interested, and why", async () => {
    vi.mocked(client.sendFeedFeedback).mockRejectedValue(
      new ApiError(0, `${API_ERROR_MESSAGES.NETWORK_ERROR}: Failed to fetch`)
    );
    renderWithClient(
      <ForYouFeed onAddToWatchlist={vi.fn()} onUnstar={vi.fn()} watchlistFullNames={new Set()} />
    );
    await screen.findByText("a/one");
    fireEvent.click(screen.getByTestId("feed-dismiss-1"));

    await waitFor(() =>
      expect(shownToasts("error")).toEqual([
        "a/one: Not marked as not interested. The data engine can't be reached.",
      ])
    );
    // 卡片照伺服器的樣子留著
    expect(screen.getByText("a/one")).toBeInTheDocument();
  });

  it("says it is unclear, as a warning, when marking it got no response", async () => {
    vi.mocked(client.sendFeedFeedback).mockRejectedValue(
      new ApiError(0, API_ERROR_MESSAGES.TIMED_OUT)
    );
    renderWithClient(
      <ForYouFeed onAddToWatchlist={vi.fn()} onUnstar={vi.fn()} watchlistFullNames={new Set()} />
    );
    await screen.findByText("a/one");
    fireEvent.click(screen.getByTestId("feed-dismiss-1"));

    await waitFor(() =>
      expect(shownToasts("warning")).toEqual([
        "a/one: No response yet, so it's unclear whether it was marked as not interested. Today's picks will update on their own over the next few minutes.",
      ])
    );
    expect(shownToasts("error")).toEqual([]);
  });

  it("says the pick was added but not counted, as a warning, when recording the add fails", async () => {
    // 加入本身成功了：只是推薦的「加入」統計沒算到它，不是錯誤，也沒有可以重試的地方
    vi.mocked(client.sendFeedFeedback).mockRejectedValue(new ApiError(500, "boom"));
    const onAdd = vi.fn().mockResolvedValue(true);
    renderWithClient(
      <ForYouFeed onAddToWatchlist={onAdd} onUnstar={vi.fn()} watchlistFullNames={new Set()} />
    );
    await screen.findByText("a/one");
    fireEvent.click(screen.getByTestId("feed-star-1"));

    await waitFor(() =>
      expect(shownToasts("warning")).toEqual([
        "a/one: Added to your watchlist, but today's picks didn't record it, so the 30-day “tracked” count won't include it.",
      ])
    );
    expect(shownToasts("error")).toEqual([]);
  });

  it("says it is unclear whether the add was counted when recording it got no response", async () => {
    vi.mocked(client.sendFeedFeedback).mockRejectedValue(
      new ApiError(0, API_ERROR_MESSAGES.TIMED_OUT)
    );
    const onAdd = vi.fn().mockResolvedValue(true);
    renderWithClient(
      <ForYouFeed onAddToWatchlist={onAdd} onUnstar={vi.fn()} watchlistFullNames={new Set()} />
    );
    await screen.findByText("a/one");
    fireEvent.click(screen.getByTestId("feed-star-1"));

    await waitFor(() =>
      expect(shownToasts("warning")).toEqual([
        "a/one: Added to your watchlist; it's unclear whether today's picks recorded it (no response).",
      ])
    );
  });
});

describe("ForYouFeed 取消追蹤", () => {
  it("asks before removing a star from GitHub", async () => {
    // 探索頁是快速瀏覽的地方，誤點機率比追蹤清單高，而這一下會改公開帳號
    const onUnstar = vi.fn().mockResolvedValue(true);
    renderWithClient(
      <ForYouFeed
        onAddToWatchlist={vi.fn()}
        onUnstar={onUnstar}
        watchlistFullNames={new Set(["a/one"])}
      />
    );

    fireEvent.click(await screen.findByTestId("feed-star-1"));
    expect(onUnstar).not.toHaveBeenCalled();

    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /取消追蹤|Stop tracking/i }));

    await waitFor(() => expect(onUnstar).toHaveBeenCalledWith(expect.objectContaining({ id: 1 })));
  });

  it("leaves the star alone when the confirmation is dismissed", async () => {
    const onUnstar = vi.fn();
    renderWithClient(
      <ForYouFeed
        onAddToWatchlist={vi.fn()}
        onUnstar={onUnstar}
        watchlistFullNames={new Set(["a/one"])}
      />
    );

    fireEvent.click(await screen.findByTestId("feed-star-1"));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /^取消$|^Cancel$/i }));

    expect(onUnstar).not.toHaveBeenCalled();
  });
});

describe("ForYouFeed 點開記錄", () => {
  it("records the click and still opens the link", async () => {
    const { safeOpenUrl } = await import("../../../utils/url");
    renderWithClient(
      <ForYouFeed onAddToWatchlist={vi.fn()} onUnstar={vi.fn()} watchlistFullNames={new Set()} />
    );
    fireEvent.click(await screen.findByText("a/one"));

    await waitFor(() => expect(client.markFeedItemOpened).toHaveBeenCalledWith(1));
    expect(safeOpenUrl).toHaveBeenCalledWith("https://github.com/a/one");
  });

  it("still opens the link when recording fails", async () => {
    // 統計失敗不該被讀成「連結壞了」——這是刻意吞掉錯誤的那條路徑
    const { safeOpenUrl } = await import("../../../utils/url");
    vi.mocked(client.markFeedItemOpened).mockRejectedValue(new Error("sidecar down"));
    renderWithClient(
      <ForYouFeed onAddToWatchlist={vi.fn()} onUnstar={vi.fn()} watchlistFullNames={new Set()} />
    );
    fireEvent.click(await screen.findByText("a/one"));

    await waitFor(() => expect(safeOpenUrl).toHaveBeenCalledWith("https://github.com/a/one"));
  });
});

describe("ForYouFeed focus after a card is marked not interested", () => {
  const SECOND = { ...ITEM, id: 2, github_id: 20, full_name: "a/two", name: "two" };
  /** 伺服器上的今日 feed：標成不感興趣的那一張，重讀回來就不顯示 */
  let items: FeedItem[];

  beforeEach(() => {
    vi.mocked(client.getFeed).mockImplementation(async () => ({
      feed_date: "2026-08-01",
      has_interests: true,
      generated: false,
      interests_rejected: false,
      items,
    }));
    vi.mocked(client.sendFeedFeedback).mockImplementation(async (itemId, action) => {
      items = items.map((item) => (item.id === itemId ? { ...item, feedback: action } : item));
      const updated = items.find((item) => item.id === itemId);
      if (!updated) throw new Error(`feed 上沒有 ${itemId}`);
      return updated;
    });
  });

  async function dismissWithKeyboard(id: number) {
    const user = userEvent.setup();
    renderWithClient(
      <ForYouFeed onAddToWatchlist={vi.fn()} onUnstar={vi.fn()} watchlistFullNames={new Set()} />
    );
    (await screen.findByTestId(`feed-dismiss-${id}`)).focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByTestId(`feed-item-${id}`)).toBeNull());
  }

  it("moves to the next card itself", async () => {
    // 不落在名稱連結：Enter 會開外部網址
    items = [ITEM, SECOND];

    await dismissWithKeyboard(1);

    await waitFor(() => expect(screen.getByRole("article", { name: "a/two" })).toHaveFocus());
  });

  it("moves to the section heading after every card is marked not interested", async () => {
    items = [ITEM];

    await dismissWithKeyboard(1);

    await waitFor(() => expect(screen.getByRole("heading", { name: "For You" })).toHaveFocus());
  });
});
