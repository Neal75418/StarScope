/**
 * 每日推薦接真的 useFeed：讀取與產生的狀態怎麼上畫面（第一次讀不到、斷線、有項目之後重讀失敗、產生失敗）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { ForYouFeed } from "../ForYouFeed";
import { ToastProvider } from "../../Toast";
import { generateFeed, getFeed, getFeedStats } from "../../../api/client";
import { ApiError } from "../../../api/types";
import type { FeedItem, FeedResponse, GenerateFeedResult } from "../../../api/types";
import { API_ERROR_MESSAGES } from "../../../constants/api";
import { createTestQueryClient, queryKeys } from "../../../lib/react-query";
import { interpolate } from "../../../i18n";
import { translations } from "../../../i18n/translations";

vi.mock("../../../api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../api/client")>()),
  getFeed: vi.fn(),
  generateFeed: vi.fn(),
  getFeedStats: vi.fn(),
  sendFeedFeedback: vi.fn(),
}));
vi.mock("../../../utils/url", () => ({ safeOpenUrl: vi.fn() }));
let mockLevel: "online" | "offline" | "sidecar-down" = "online";
vi.mock("../../../contexts/AppStatusContext", () => ({
  useAppStatus: () => ({
    isOnline: true,
    level: mockLevel,
    showBanner: false,
    bannerMessage: null,
  }),
}));
vi.mock("../../Skeleton", () => ({
  Skeleton: () => <span data-testid="skeleton" />,
}));

const t = translations.en;
const copy = t.discovery.forYou;

const ITEM: FeedItem = {
  id: 1,
  github_id: 10,
  full_name: "a/one",
  owner: "a",
  name: "one",
  description: null,
  language: "Rust",
  topics: ["tauri"],
  stars: 380,
  forks: 4,
  url: "https://github.com/a/one",
  owner_avatar_url: null,
  score: 2.5,
  reason: { matched: ["topic:tauri"], stars: 380, age_days: 45, pushed_at: null },
  feedback: null,
};

const feed = (items: FeedItem[]): FeedResponse => ({
  feed_date: "2026-08-01",
  has_interests: true,
  generated: false,
  interests_rejected: false,
  items,
});
const generated = (count: number): GenerateFeedResult => ({
  feed_date: "2026-08-01",
  generated: count,
});
const withCause = (outcome: string, cause: string) =>
  interpolate(t.failure.withCause, { outcome, cause });

function later<T>() {
  let resolve: (value: T) => void = () => {};
  let reject: (error: unknown) => void = () => {};
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// 與正式設定一致的 mutation（networkMode always：斷線時產生直接失敗、不排隊）
function renderFeed(client = createTestQueryClient()) {
  render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <ForYouFeed onAddToWatchlist={vi.fn()} onUnstar={vi.fn()} watchlistFullNames={new Set()} />
      </ToastProvider>
    </QueryClientProvider>
  );
  return client;
}

beforeEach(() => {
  vi.resetAllMocks();
  mockLevel = "online";
  vi.mocked(getFeedStats).mockResolvedValue({
    days: 30,
    shown: 1,
    opened: 0,
    starred: 0,
    dismissed: 0,
  });
});
afterEach(() => {
  onlineManager.setOnline(true);
});

describe("ForYouFeed loading", () => {
  it("does not say there is nothing new while an outdated empty feed is being read again", async () => {
    // 在設定頁改了興趣之後回來：快取裡的空推薦是舊的，「今天沒有新的推薦」「到設定頁新增興趣」都要等重讀回來才說得準
    const answer = later<FeedResponse>();
    vi.mocked(getFeed).mockReturnValueOnce(answer.promise);
    const client = createTestQueryClient();
    client.setQueryDefaults(queryKeys.feed.today(), { gcTime: Infinity });
    client.setQueryData(queryKeys.feed.today(), { ...feed([]), generated: true });
    await client.invalidateQueries({ queryKey: queryKeys.feed.today() });
    renderFeed(client);

    expect(screen.getAllByTestId("skeleton")).not.toHaveLength(0);
    await waitFor(() => expect(getFeed).toHaveBeenCalled());
    expect(screen.queryByTestId("feed-empty-state")).toBeNull();
    expect(screen.queryByText(copy.generating)).toBeNull();

    answer.resolve({ ...feed([]), generated: true });

    expect(await screen.findByTestId("feed-empty-state")).toHaveTextContent(copy.nothingNew);
  });

  it("says today's feed could not be loaded and offers a retry, keeping both while retrying", async () => {
    const retry = later<FeedResponse>();
    vi.mocked(getFeed)
      .mockRejectedValueOnce(new Error("Internal server error"))
      .mockReturnValueOnce(retry.promise);
    renderFeed();

    const error = await screen.findByTestId("feed-load-error");
    expect(error).toHaveTextContent(withCause(copy.loadError, t.failure.retry));
    // 讀不到不是沒設定興趣；後端的原字不上畫面
    expect(screen.queryByTestId("feed-empty-state")).toBeNull();
    expect(screen.queryByText("Internal server error")).toBeNull();

    fireEvent.click(within(error).getByRole("button", { name: "Retry" }));

    expect(await within(error).findByRole("button", { name: "Retrying…" })).toHaveAttribute(
      "aria-disabled",
      "true"
    );
    expect(screen.getByTestId("feed-load-error")).toBe(error);
    await act(async () => {
      retry.resolve(feed([ITEM]));
    });
    expect(await screen.findByText("a/one")).toBeInTheDocument();
    expect(screen.queryByTestId("feed-load-error")).toBeNull();
  });

  it("says the data engine is not responding when that is why today's feed could not be loaded", async () => {
    mockLevel = "sidecar-down";
    vi.mocked(getFeed).mockRejectedValueOnce(new Error("boom"));
    renderFeed();

    expect(await screen.findByTestId("feed-load-error")).toHaveTextContent(
      withCause(copy.loadError, t.status.sidecarDown)
    );
  });

  it("shows a skeleton, not 'add interests', while the first load waits for the connection", async () => {
    act(() => onlineManager.setOnline(false));
    vi.mocked(getFeed).mockResolvedValue(feed([ITEM]));
    renderFeed();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(getFeed).not.toHaveBeenCalled();
    expect(screen.getAllByTestId("skeleton").length).toBeGreaterThan(0);
    expect(screen.queryByTestId("feed-empty-state")).toBeNull();
    act(() => onlineManager.setOnline(true));
    expect(await screen.findByText("a/one")).toBeInTheDocument();
  });

  it("keeps the items and says they were not updated when a reload fails, until a retry comes back", async () => {
    // 例如按「不感興趣」之後重讀失敗：標了不感興趣的那張還在，要說這是之前讀到的
    const retry = later<FeedResponse>();
    vi.mocked(getFeed)
      .mockResolvedValueOnce(feed([ITEM]))
      .mockRejectedValueOnce(new Error("boom"))
      .mockReturnValueOnce(retry.promise);
    const client = renderFeed();
    await screen.findByText("a/one");

    await act(async () => {
      await client.refetchQueries({ queryKey: queryKeys.feed.today() });
    });

    const notice = await screen.findByTestId("feed-refresh-failed");
    expect(notice).toHaveTextContent(copy.refreshFailed);
    expect(screen.getByText("a/one")).toBeInTheDocument();
    expect(screen.queryByTestId("feed-load-error")).toBeNull();
    fireEvent.click(within(notice).getByRole("button", { name: "Retry" }));
    expect(await within(notice).findByRole("button", { name: "Retrying…" })).toHaveAttribute(
      "aria-disabled",
      "true"
    );
    await act(async () => {
      retry.resolve(feed([ITEM]));
    });
    await waitFor(() => expect(screen.queryByTestId("feed-refresh-failed")).toBeNull());
  });

  it("says nothing extra while a reload of the items is still out", async () => {
    vi.mocked(getFeed)
      .mockResolvedValueOnce(feed([ITEM]))
      .mockReturnValueOnce(new Promise(() => {}));
    const client = renderFeed();
    await screen.findByText("a/one");

    await act(async () => {
      void client.refetchQueries({ queryKey: queryKeys.feed.today() });
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(getFeed).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId("feed-refresh-failed")).toBeNull();
    expect(screen.getByText("a/one")).toBeInTheDocument();
  });

  it("says today's feed could not be loaded when a reload of an empty feed fails", async () => {
    // 空的 feed 重讀失敗：畫面上沒有東西能說是「之前讀到的」，也不能說成「今天沒有新的推薦」
    vi.mocked(getFeed)
      .mockResolvedValueOnce(feed([]))
      .mockResolvedValueOnce(feed([]))
      .mockRejectedValueOnce(new Error("boom"));
    vi.mocked(generateFeed).mockResolvedValue(generated(0));
    const client = renderFeed();
    await screen.findByTestId("feed-empty-state");

    await act(async () => {
      await client.refetchQueries({ queryKey: queryKeys.feed.today() });
    });

    expect(await screen.findByTestId("feed-load-error")).toHaveTextContent(
      withCause(copy.loadError, t.failure.retry)
    );
    expect(screen.queryByTestId("feed-empty-state")).toBeNull();
  });
});

describe("ForYouFeed building today's feed", () => {
  it("says why today's feed could not be built and builds it again on retry, keeping the cause meanwhile", async () => {
    const retry = later<GenerateFeedResult>();
    vi.mocked(getFeed)
      .mockResolvedValueOnce(feed([]))
      .mockResolvedValueOnce(feed([ITEM]));
    vi.mocked(generateFeed)
      .mockRejectedValueOnce(
        new ApiError(429, "GitHub API rate limit exceeded", "GITHUB_RATE_LIMIT")
      )
      .mockReturnValueOnce(retry.promise);
    renderFeed();

    const error = await screen.findByTestId("feed-generate-error");
    const message = withCause(copy.generateFailed, t.failure.githubRateLimit);
    expect(error).toHaveTextContent(message);
    expect(screen.queryByTestId("feed-empty-state")).toBeNull();

    fireEvent.click(within(error).getByRole("button", { name: "Retry" }));

    expect(await within(error).findByRole("button", { name: "Retrying…" })).toHaveAttribute(
      "aria-disabled",
      "true"
    );
    expect(generateFeed).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("feed-generate-error")).toHaveTextContent(message);
    await act(async () => {
      retry.resolve(generated(1));
    });
    expect(await screen.findByText("a/one")).toBeInTheDocument();
    expect(screen.queryByTestId("feed-generate-error")).toBeNull();
  });

  it("sends the user to settings without a retry when GitHub rejects every interest", async () => {
    // 當天不改興趣的話，再按一次也一樣：後端記下了，不再搜
    vi.mocked(getFeed).mockResolvedValue(feed([]));
    vi.mocked(generateFeed).mockRejectedValueOnce(
      new ApiError(400, "every interest was rejected", "INTERESTS_REJECTED")
    );
    renderFeed();

    const error = await screen.findByTestId("feed-generate-error");
    expect(error).toHaveTextContent(withCause(copy.generateFailed, t.failure.interestsRejected));
    expect(within(error).queryByRole("button")).toBeNull();
  });

  it("sends the user to settings right away when every interest was already rejected today", async () => {
    vi.mocked(getFeed).mockResolvedValue({ ...feed([]), interests_rejected: true });
    renderFeed();

    const error = await screen.findByTestId("feed-generate-error");
    expect(error).toHaveTextContent(withCause(copy.generateFailed, t.failure.interestsRejected));
    expect(within(error).queryByRole("button")).toBeNull();
    expect(screen.queryByTestId("feed-empty-state")).toBeNull();
    expect(generateFeed).not.toHaveBeenCalled();
  });

  it("moves focus to the message when the retry it was on turns out rejected", async () => {
    // 先是暫時的原因（給重試），按下重試之後這次是每個興趣都被拒：按鈕消失，焦點不能掉到 body
    const retry = later<GenerateFeedResult>();
    vi.mocked(getFeed).mockResolvedValue(feed([]));
    vi.mocked(generateFeed)
      .mockRejectedValueOnce(
        new ApiError(429, "GitHub API rate limit exceeded", "GITHUB_RATE_LIMIT")
      )
      .mockReturnValueOnce(retry.promise);
    renderFeed();
    const error = await screen.findByTestId("feed-generate-error");
    const button = within(error).getByRole("button", { name: "Retry" });
    button.focus();
    fireEvent.click(button);
    await within(error).findByRole("button", { name: "Retrying…" });

    await act(async () => {
      retry.reject(new ApiError(400, "every interest was rejected", "INTERESTS_REJECTED"));
    });

    await waitFor(() => expect(within(error).queryByRole("button")).toBeNull());
    expect(error).toHaveTextContent(t.failure.interestsRejected);
    expect(document.activeElement).toBe(within(error).getByRole("alert"));
  });

  it("shows the empty state once a retry builds nothing, instead of the earlier failure", async () => {
    vi.mocked(getFeed).mockResolvedValue(feed([]));
    vi.mocked(generateFeed)
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce(generated(0));
    renderFeed();
    const error = await screen.findByTestId("feed-generate-error");

    fireEvent.click(within(error).getByRole("button", { name: "Retry" }));

    // 有興趣、產生出來是空的：說沒有新的推薦，不是去新增興趣
    expect(await screen.findByTestId("feed-empty-state")).toHaveTextContent(copy.nothingNew);
    expect(screen.queryByTestId("feed-generate-error")).toBeNull();
  });

  it("says building today's feed got no response when it timed out", async () => {
    vi.mocked(getFeed).mockResolvedValue(feed([]));
    vi.mocked(generateFeed).mockRejectedValueOnce(new ApiError(0, API_ERROR_MESSAGES.TIMED_OUT));
    renderFeed();

    expect(await screen.findByTestId("feed-generate-error")).toHaveTextContent(
      copy.generateTimedOut
    );
  });

  it("keeps saying it is building today's feed until the feed is read again", async () => {
    // 產生完到重讀回來之間，不能先顯示空的說明
    const reread = later<FeedResponse>();
    vi.mocked(getFeed).mockResolvedValueOnce(feed([])).mockReturnValueOnce(reread.promise);
    vi.mocked(generateFeed).mockResolvedValue(generated(1));
    renderFeed();

    await waitFor(() => expect(getFeed).toHaveBeenCalledTimes(2));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(screen.getByText(copy.generating)).toBeInTheDocument();
    expect(screen.queryByTestId("feed-empty-state")).toBeNull();
    await act(async () => {
      reread.resolve(feed([ITEM]));
    });
    expect(await screen.findByText("a/one")).toBeInTheDocument();
  });

  it("does not show the empty state for a moment before building today's feed starts", async () => {
    // 讀到空清單的那次 render，產生還沒開始（effect 之後才送出）
    const build = later<GenerateFeedResult>();
    vi.mocked(getFeed)
      .mockResolvedValueOnce(feed([]))
      .mockResolvedValueOnce(feed([ITEM]));
    vi.mocked(generateFeed).mockReturnValueOnce(build.promise);
    // 每次 DOM 一變就看一次（MutationObserver 在 commit 之後的 microtask 跑，下一次 commit 要等 React Query 的
    // setTimeout）。也要看屬性：骨架與空狀態最外層都是 div，React 沿用同一個節點、只換 data-testid
    let emptyShown = false;
    const observer = new MutationObserver(() => {
      if (document.querySelector('[data-testid="feed-empty-state"]') !== null) emptyShown = true;
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-testid"],
    });
    renderFeed();

    await waitFor(() => expect(generateFeed).toHaveBeenCalledTimes(1));
    await act(async () => {
      build.resolve(generated(1));
    });
    expect(await screen.findByText("a/one")).toBeInTheDocument();
    observer.disconnect();

    expect(emptyShown).toBe(false);
  });

  it("keeps saying it is building today's feed while the reread waits for the connection", async () => {
    const build = later<GenerateFeedResult>();
    vi.mocked(getFeed)
      .mockResolvedValueOnce(feed([]))
      .mockResolvedValueOnce(feed([ITEM]));
    vi.mocked(generateFeed).mockReturnValueOnce(build.promise);
    renderFeed();
    await waitFor(() => expect(generateFeed).toHaveBeenCalledTimes(1));
    act(() => onlineManager.setOnline(false));

    await act(async () => {
      build.resolve(generated(1));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    // 重讀暫停中：不能先顯示空的說明
    expect(getFeed).toHaveBeenCalledTimes(1);
    expect(screen.getByText(copy.generating)).toBeInTheDocument();
    expect(screen.queryByTestId("feed-empty-state")).toBeNull();
    act(() => onlineManager.setOnline(true));
    expect(await screen.findByText("a/one")).toBeInTheDocument();
  });

  it("shows the empty state without a retry when today's feed is really empty", async () => {
    vi.mocked(getFeed).mockResolvedValue(feed([]));
    vi.mocked(generateFeed).mockResolvedValue(generated(0));
    renderFeed();

    const empty = await screen.findByTestId("feed-empty-state");
    expect(empty).toHaveTextContent(copy.nothingNew);
    expect(within(empty).queryByRole("button")).toBeNull();
  });
});
