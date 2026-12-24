/**
 * useFeed 的測試：
 * - 今日推薦是空的時自動產生，讀到新的一天又是空的再產生一次；沒有興趣、今天已經用目前的興趣產生過、
 *   興趣都被 GitHub 拒收時不產生；正在重讀時先等讀回來，上一次還在跑時不再送
 * - 自動產生沒做成之後：連不上資料引擎的，連上之後再產生一次，其他原因的不會；切到別頁之前送的那次失敗了，
 *   回來的這次再產生一次。興趣都被 GitHub 拒收的話，這兩種都不再產生
 * - 產生、回饋成功後今日推薦與 30 天成效都重讀；回饋失敗時告訴呼叫端並重讀，等不到回應時接著定期重讀
 * - 30 天成效讀不到時說得出來、可以重試
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider, onlineManager } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { useFeed } from "../useFeed";
import * as apiClient from "../../api/client";
import { createTestQueryClient, queryKeys } from "../../lib/react-query";
import { ApiError } from "../../api/types";
import type { FeedItem } from "../../api/types";
import type { SidecarPhase } from "../../api/sidecarConnection";
import { API_ERROR_MESSAGES } from "../../constants/api";

vi.mock("../../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api/client")>();
  return {
    ...actual,
    getFeed: vi.fn(),
    generateFeed: vi.fn(),
    sendFeedFeedback: vi.fn(),
    getFeedStats: vi.fn(),
  };
});

const keepRefetchingMock = vi.hoisted(() => vi.fn());
vi.mock("../../lib/react-query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/react-query")>()),
  keepRefetchingAfterTimeout: keepRefetchingMock,
}));

// 資料引擎連線階段由測試控制：產生因連不上而失敗後，要在它從不是 up 變回 up 時才再產生
const sidecar = vi.hoisted(() => ({ phase: "up" as SidecarPhase }));
vi.mock("../../api/sidecarConnection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../api/sidecarConnection")>()),
  useSidecarPhase: () => sidecar.phase,
}));

function later<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function createWrapper() {
  const client = createTestQueryClient();
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
}

const FEED_ITEM: FeedItem = {
  id: 1,
  github_id: 10,
  full_name: "a/one",
  owner: "a",
  name: "one",
  description: null,
  language: "Rust",
  topics: ["tauri"],
  stars: 100,
  forks: 1,
  url: "https://github.com/a/one",
  owner_avatar_url: null,
  score: 2.5,
  reason: { matched: ["topic:tauri"], stars: 100, age_days: 45, pushed_at: null },
  feedback: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  sidecar.phase = "up";
  vi.mocked(apiClient.getFeedStats).mockResolvedValue({
    days: 30,
    shown: 0,
    opened: 0,
    starred: 0,
    dismissed: 0,
  });
});

describe("useFeed", () => {
  it("returns items when feed is non-empty and does not generate", async () => {
    vi.mocked(apiClient.getFeed).mockResolvedValue({
      feed_date: "2026-08-01",
      has_interests: true,
      generated: false,
      interests_rejected: false,
      items: [FEED_ITEM],
    });

    const { result } = renderHook(() => useFeed(), { wrapper: createWrapper() });

    await waitFor(() => expect(result.current.items).toHaveLength(1));
    expect(apiClient.generateFeed).not.toHaveBeenCalled();
    expect(result.current.generate.inProgress).toBe(false);
  });

  it("auto-generates when today's feed is empty", async () => {
    vi.mocked(apiClient.getFeed)
      .mockResolvedValueOnce({
        feed_date: "2026-08-01",
        has_interests: true,
        generated: false,
        interests_rejected: false,
        items: [],
      })
      .mockResolvedValue({
        feed_date: "2026-08-01",
        has_interests: true,
        generated: false,
        interests_rejected: false,
        items: [FEED_ITEM],
      });
    vi.mocked(apiClient.generateFeed).mockResolvedValue({
      feed_date: "2026-08-01",
      generated: 1,
    });

    const { result } = renderHook(() => useFeed(), { wrapper: createWrapper() });

    await waitFor(() => expect(apiClient.generateFeed).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(result.current.items).toHaveLength(1));
  });

  it("generate is not retriggered when result is still empty (nothing new)", async () => {
    vi.mocked(apiClient.getFeed).mockResolvedValue({
      feed_date: "2026-08-01",
      has_interests: true,
      generated: false,
      interests_rejected: false,
      items: [],
    });
    vi.mocked(apiClient.generateFeed).mockResolvedValue({
      feed_date: "2026-08-01",
      generated: 0,
    });

    renderHook(() => useFeed(), { wrapper: createWrapper() });

    await waitFor(() => expect(apiClient.generateFeed).toHaveBeenCalledTimes(1));
    // 再等一輪確認沒有第二次呼叫（防 infinite generate loop）
    await new Promise((r) => setTimeout(r, 50));
    expect(apiClient.generateFeed).toHaveBeenCalledTimes(1);
  });

  it("generate is in progress while it is pending", async () => {
    vi.mocked(apiClient.getFeed).mockResolvedValue({
      feed_date: "2026-08-01",
      has_interests: true,
      generated: false,
      interests_rejected: false,
      items: [],
    });
    let resolveGenerate!: (value: { feed_date: string; generated: number }) => void;
    vi.mocked(apiClient.generateFeed).mockReturnValue(
      new Promise((resolve) => {
        resolveGenerate = resolve;
      })
    );

    const { result } = renderHook(() => useFeed(), { wrapper: createWrapper() });

    await waitFor(() => expect(result.current.generate.inProgress).toBe(true));

    resolveGenerate({ feed_date: "2026-08-01", generated: 0 });

    await waitFor(() => expect(result.current.generate.inProgress).toBe(false));
  });

  it("feedback calls API", async () => {
    vi.mocked(apiClient.getFeed).mockResolvedValue({
      feed_date: "2026-08-01",
      has_interests: true,
      generated: false,
      interests_rejected: false,
      items: [FEED_ITEM],
    });
    vi.mocked(apiClient.sendFeedFeedback).mockResolvedValue({
      ...FEED_ITEM,
      feedback: "dismissed",
    });

    const { result } = renderHook(() => useFeed(), { wrapper: createWrapper() });

    await waitFor(() => expect(result.current.items).toHaveLength(1));
    result.current.feedback(1, "dismissed");

    await waitFor(() => expect(apiClient.sendFeedFeedback).toHaveBeenCalledWith(1, "dismissed"));
  });

  it("feedback 成功後 invalidate feed.all（starred 統計靠它刷新）", async () => {
    vi.mocked(apiClient.getFeed).mockResolvedValue({
      feed_date: "2026-08-01",
      has_interests: true,
      generated: false,
      interests_rejected: false,
      items: [FEED_ITEM],
    });
    vi.mocked(apiClient.sendFeedFeedback).mockResolvedValue({
      ...FEED_ITEM,
      feedback: "starred",
    });

    const client = createTestQueryClient();
    const invalidateSpy = vi.spyOn(client, "invalidateQueries");
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );

    const { result } = renderHook(() => useFeed(), { wrapper });

    await waitFor(() => expect(result.current.items).toHaveLength(1));
    result.current.feedback(1, "starred");

    // 必須是 feed.all 而非 feed.today：feedback 同時改動 stats
    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.feed.all })
    );
  });

  it("generate 成功後重讀今日 feed、失效 stats（shown 統計靠它刷新）", async () => {
    vi.mocked(apiClient.getFeed).mockResolvedValue({
      feed_date: "2026-08-01",
      has_interests: true,
      generated: false,
      interests_rejected: false,
      items: [],
    });
    vi.mocked(apiClient.generateFeed).mockResolvedValue({
      feed_date: "2026-08-01",
      generated: 1,
    });

    const client = createTestQueryClient();
    const invalidateSpy = vi.spyOn(client, "invalidateQueries");
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );

    renderHook(() => useFeed(), { wrapper });

    // 空 feed 觸發自動 generate，成功後兩份都要重讀
    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.feed.stats() })
    );
    await waitFor(() => expect(apiClient.getFeed).toHaveBeenCalledTimes(2));
  });
});

describe("useFeed building today's feed", () => {
  const empty = (feed_date: string, has_interests = true, generated = false) => ({
    feed_date,
    has_interests,
    generated,
    interests_rejected: false,
    items: [],
  });
  /** 後端記下今天每個興趣都被 GitHub 拒收 */
  const rejectedToday = (feed_date: string) => ({ ...empty(feed_date), interests_rejected: true });
  const rejection = () => new ApiError(400, "every interest was rejected", "INTERESTS_REJECTED");
  const unreachable = () => new ApiError(0, `${API_ERROR_MESSAGES.NETWORK_ERROR}: Failed to fetch`);

  function setup() {
    const client = createTestQueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    return { client, wrapper };
  }

  it("does not build it when there are no interests, and is not busy", async () => {
    // 沒有興趣時產生只會回 0，還會計入本機的限流：一分鐘切換幾次就變成「操作太頻繁」
    vi.mocked(apiClient.getFeed).mockResolvedValue(empty("2026-08-01", false));
    const { result } = renderHook(() => useFeed(), { wrapper: setup().wrapper });

    await waitFor(() => expect(result.current.load.ready).toBe(true));
    await new Promise((r) => setTimeout(r, 30));
    expect(apiClient.generateFeed).not.toHaveBeenCalled();
    expect(result.current.hasInterests).toBe(false);
    expect(result.current.generate.inProgress).toBe(false);
  });

  it("builds it once, not twice, when effects run twice (StrictMode)", async () => {
    // StrictMode 在掛載時把 effect 連跑兩次，第二次看到的還是送出前的那一輪：只看 mutation 的狀態會送兩次。
    // 掛載當下就要有空的 feed（回到探索頁、快取裡是空的），資料之後才到的話 effect 只跑一次
    vi.mocked(apiClient.getFeed).mockResolvedValue(empty("2026-08-01"));
    vi.mocked(apiClient.generateFeed).mockReturnValue(new Promise(() => {}));
    const { client, wrapper } = setup();
    // 快取要算新鮮（app 的 staleTime 是 5 分鐘，測試 client 是 0）：過期的話掛載時先重讀，讀回來才產生，effect 不會連跑兩次
    client.setQueryDefaults(queryKeys.feed.today(), { staleTime: Infinity });
    client.setQueryData(queryKeys.feed.today(), empty("2026-08-01"));
    // StrictMode 要包在最外層（app 的 main.tsx 也是）：放在 wrapper 元件裡的話，effect 不會連跑兩次
    renderHook(() => useFeed(), { wrapper, reactStrictMode: true });

    await waitFor(() => expect(apiClient.generateFeed).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 30));
    expect(apiClient.generateFeed).toHaveBeenCalledTimes(1);
  });

  it("builds it again when a reread finds a new day with nothing in it", async () => {
    // 探索頁開著跨過午夜：讀到新一天空的 feed，這次掛載雖然產生過，那是前一天的
    vi.mocked(apiClient.getFeed)
      .mockResolvedValueOnce(empty("2026-08-01"))
      .mockResolvedValueOnce(empty("2026-08-01"))
      .mockResolvedValue(empty("2026-08-02"));
    vi.mocked(apiClient.generateFeed).mockResolvedValue({ feed_date: "2026-08-01", generated: 0 });
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useFeed(), { wrapper });

    await waitFor(() => expect(apiClient.generateFeed).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(result.current.generate.inProgress).toBe(false));
    await client.invalidateQueries({ queryKey: queryKeys.feed.today() });

    await waitFor(() => expect(apiClient.generateFeed).toHaveBeenCalledTimes(2));
    await new Promise((r) => setTimeout(r, 30));
    expect(apiClient.generateFeed).toHaveBeenCalledTimes(2);
  });

  it("builds once when the cached feed is from the day before and today has nothing new either", async () => {
    // 快取裡是昨天的空推薦、過了午夜回探索頁：先用昨天的日期送出（後端產生的是今天），重讀回來的今天也是空的，
    // 不能因為日期跟送出時記的不一樣就再產生一次
    vi.mocked(apiClient.getFeed).mockResolvedValue(empty("2026-08-02"));
    vi.mocked(apiClient.generateFeed).mockResolvedValue({ feed_date: "2026-08-02", generated: 0 });
    const { client, wrapper } = setup();
    // 跨過午夜前幾分鐘讀到的還算新鮮、掛載時不重讀（過期的話先重讀，讀回來已經是今天）
    client.setQueryDefaults(queryKeys.feed.today(), { gcTime: Infinity, staleTime: Infinity });
    client.setQueryData(queryKeys.feed.today(), empty("2026-08-01"));
    const { result } = renderHook(() => useFeed(), { wrapper });

    await waitFor(() => expect(result.current.feedDate).toBe("2026-08-02"));
    await waitFor(() => expect(result.current.generate.inProgress).toBe(false));
    await new Promise((r) => setTimeout(r, 30));
    expect(apiClient.generateFeed).toHaveBeenCalledTimes(1);
  });

  it("waits for a build still running before building the next day", async () => {
    // 前一天的產生還沒回來就跨過午夜：同時送兩個只會讓兩次都把每個興趣搜一遍
    vi.mocked(apiClient.getFeed)
      .mockResolvedValueOnce(empty("2026-08-01"))
      .mockResolvedValue(empty("2026-08-02"));
    let finishFirst!: (value: { feed_date: string; generated: number }) => void;
    vi.mocked(apiClient.generateFeed)
      .mockReturnValueOnce(new Promise((resolve) => (finishFirst = resolve)))
      .mockResolvedValue({ feed_date: "2026-08-02", generated: 0 });
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useFeed(), { wrapper });

    await waitFor(() => expect(apiClient.generateFeed).toHaveBeenCalledTimes(1));
    await client.invalidateQueries({ queryKey: queryKeys.feed.today() });
    await waitFor(() => expect(result.current.feedDate).toBe("2026-08-02"));
    await new Promise((r) => setTimeout(r, 30));
    expect(apiClient.generateFeed).toHaveBeenCalledTimes(1);

    finishFirst({ feed_date: "2026-08-01", generated: 0 });

    await waitFor(() => expect(apiClient.generateFeed).toHaveBeenCalledTimes(2));
  });

  it("does not build it again when today was already built for these interests and nothing was found", async () => {
    // 搜到的都推薦過、已追蹤或被排除：後端記下產生過，再產生只是把每個興趣再搜一遍、計入本機限流
    vi.mocked(apiClient.getFeed).mockResolvedValue(empty("2026-08-01", true, true));
    const { result } = renderHook(() => useFeed(), { wrapper: setup().wrapper });

    await waitFor(() => expect(result.current.load.ready).toBe(true));
    await new Promise((r) => setTimeout(r, 30));
    expect(apiClient.generateFeed).not.toHaveBeenCalled();
    expect(result.current.generate.inProgress).toBe(false);
  });

  it("does not send a second build when the page comes back while the first is still running", async () => {
    // 產生中切到別頁再回來：新的掛載看到今日推薦還是空的，只看自己的 mutation 的話會再送一次，後端兩個一起搜
    const reread = later<ReturnType<typeof empty>>();
    vi.mocked(apiClient.getFeed)
      .mockResolvedValueOnce(empty("2026-08-01"))
      .mockResolvedValueOnce(empty("2026-08-01"))
      .mockReturnValueOnce(reread.promise)
      .mockResolvedValue(empty("2026-08-01", true, true));
    let finishFirst!: (value: { feed_date: string; generated: number }) => void;
    vi.mocked(apiClient.generateFeed).mockReturnValueOnce(
      new Promise((resolve) => (finishFirst = resolve))
    );
    const { wrapper } = setup();
    const first = renderHook(() => useFeed(), { wrapper });
    await waitFor(() => expect(apiClient.generateFeed).toHaveBeenCalledTimes(1));
    first.unmount();

    const { result } = renderHook(() => useFeed(), { wrapper });
    await waitFor(() => expect(result.current.load.ready).toBe(true));
    await new Promise((r) => setTimeout(r, 30));
    expect(apiClient.generateFeed).toHaveBeenCalledTimes(1);
    expect(result.current.generate.inProgress).toBe(true);

    // 它做完之後在等今日推薦重讀回來：還算進行中，「正在產生」的說明不會中途消失
    finishFirst({ feed_date: "2026-08-01", generated: 0 });
    await waitFor(() => expect(apiClient.getFeed).toHaveBeenCalledTimes(3));
    await new Promise((r) => setTimeout(r, 30));
    expect(result.current.generate.inProgress).toBe(true);

    reread.resolve(empty("2026-08-01", true, true));

    await waitFor(() => expect(result.current.generate.inProgress).toBe(false));
    expect(apiClient.generateFeed).toHaveBeenCalledTimes(1);
  });

  it("builds it once when the build the page came back to fails", async () => {
    // 前一次掛載送的失敗了：這次掛載還沒產生過，照樣產生一次（跟失敗後切走再回來一樣），不會一直等下去
    vi.mocked(apiClient.getFeed).mockResolvedValue(empty("2026-08-01"));
    let failFirst!: (error: unknown) => void;
    vi.mocked(apiClient.generateFeed)
      .mockReturnValueOnce(new Promise((_resolve, reject) => (failFirst = reject)))
      .mockResolvedValue({ feed_date: "2026-08-01", generated: 0 });
    const { client, wrapper } = setup();
    // 照 app 的設定：回來時快取還在、算新鮮，不重讀（重讀做完也會觸發判斷，就看不出前一次做完時有沒有重新判斷）
    client.setQueryDefaults(queryKeys.feed.today(), { gcTime: Infinity, staleTime: Infinity });
    const first = renderHook(() => useFeed(), { wrapper });
    await waitFor(() => expect(apiClient.generateFeed).toHaveBeenCalledTimes(1));
    first.unmount();
    const { result } = renderHook(() => useFeed(), { wrapper });
    await waitFor(() => expect(result.current.load.ready).toBe(true));
    await new Promise((r) => setTimeout(r, 30));
    expect(apiClient.getFeed).toHaveBeenCalledTimes(1);
    expect(result.current.generate.inProgress).toBe(true);

    failFirst(new ApiError(502, "GitHub API error"));

    await waitFor(() => expect(apiClient.generateFeed).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current.generate.inProgress).toBe(false));
    await new Promise((r) => setTimeout(r, 30));
    expect(apiClient.generateFeed).toHaveBeenCalledTimes(2);
  });

  it("sends one build when retry is pressed twice before the screen updates", async () => {
    vi.mocked(apiClient.getFeed).mockResolvedValue(empty("2026-08-01"));
    vi.mocked(apiClient.generateFeed)
      .mockRejectedValueOnce(new ApiError(502, "GitHub API error"))
      .mockReturnValue(new Promise(() => {}));
    const { result } = renderHook(() => useFeed(), { wrapper: setup().wrapper });
    await waitFor(() => expect(result.current.generate.failure).not.toBeNull());

    act(() => {
      result.current.generate.retry();
      result.current.generate.retry();
    });

    await new Promise((r) => setTimeout(r, 30));
    expect(apiClient.generateFeed).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["no interests left", empty("2026-08-01", false)],
    ["today already built for these interests", empty("2026-08-01", true, true)],
  ])(
    "waits for an outdated empty feed to be read again before building it (%s)",
    async (_label, reread) => {
      // 在設定頁改了興趣之後回來：快取裡還寫著有興趣、還沒產生過，照它的話重讀回來之前就先送一次產生
      const answer = later<ReturnType<typeof empty>>();
      vi.mocked(apiClient.getFeed).mockReturnValue(answer.promise);
      const { client, wrapper } = setup();
      client.setQueryDefaults(queryKeys.feed.today(), { gcTime: Infinity });
      client.setQueryData(queryKeys.feed.today(), empty("2026-08-01"));
      await client.invalidateQueries({ queryKey: queryKeys.feed.today() });
      const { result } = renderHook(() => useFeed(), { wrapper });

      await waitFor(() => expect(apiClient.getFeed).toHaveBeenCalled());
      expect(result.current.rereadingEmpty).toBe(true);
      expect(result.current.generate.inProgress).toBe(false);
      await new Promise((r) => setTimeout(r, 30));
      expect(apiClient.generateFeed).not.toHaveBeenCalled();

      answer.resolve(reread);

      await waitFor(() => expect(result.current.rereadingEmpty).toBe(false));
      await new Promise((r) => setTimeout(r, 30));
      expect(apiClient.generateFeed).not.toHaveBeenCalled();
    }
  );

  it("waits for the data engine before deciding on an outdated empty feed", async () => {
    // 連不上資料引擎時重讀會暫停：照快取裡舊的「有興趣、還沒產生過」去產生，請求只會因為連不上而失敗
    vi.mocked(apiClient.getFeed).mockResolvedValue(empty("2026-08-01", false));
    const { client, wrapper } = setup();
    client.setQueryDefaults(queryKeys.feed.today(), { gcTime: Infinity });
    client.setQueryData(queryKeys.feed.today(), empty("2026-08-01"));
    await client.invalidateQueries({ queryKey: queryKeys.feed.today() });
    onlineManager.setOnline(false);
    try {
      const { result } = renderHook(() => useFeed(), { wrapper });

      await waitFor(() => expect(result.current.rereadingEmpty).toBe(true));
      await new Promise((r) => setTimeout(r, 30));
      expect(apiClient.getFeed).not.toHaveBeenCalled();
      expect(apiClient.generateFeed).not.toHaveBeenCalled();

      onlineManager.setOnline(true);

      await waitFor(() => expect(result.current.hasInterests).toBe(false));
      await new Promise((r) => setTimeout(r, 30));
      expect(apiClient.generateFeed).not.toHaveBeenCalled();
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it("builds it once an outdated empty feed read again says it is still needed", async () => {
    // 加了興趣之後回來：快取寫著產生過（用的是舊的興趣），重讀回來說還沒產生過才產生
    const answer = later<ReturnType<typeof empty>>();
    vi.mocked(apiClient.getFeed).mockReturnValue(answer.promise);
    vi.mocked(apiClient.generateFeed).mockReturnValue(new Promise(() => {}));
    const { client, wrapper } = setup();
    client.setQueryDefaults(queryKeys.feed.today(), { gcTime: Infinity });
    client.setQueryData(queryKeys.feed.today(), empty("2026-08-01", true, true));
    await client.invalidateQueries({ queryKey: queryKeys.feed.today() });
    const { result } = renderHook(() => useFeed(), { wrapper });
    await waitFor(() => expect(result.current.rereadingEmpty).toBe(true));

    answer.resolve(empty("2026-08-01"));

    await waitFor(() => expect(apiClient.generateFeed).toHaveBeenCalledTimes(1));
    expect(result.current.rereadingEmpty).toBe(false);
  });

  it("builds it again once the data engine is back after it could not be reached", async () => {
    vi.mocked(apiClient.getFeed).mockResolvedValue(empty("2026-08-01"));
    vi.mocked(apiClient.generateFeed)
      .mockRejectedValueOnce(unreachable())
      .mockResolvedValue({ feed_date: "2026-08-01", generated: 0 });
    const { result, rerender } = renderHook(() => useFeed(), { wrapper: setup().wrapper });

    await waitFor(() => expect(result.current.generate.failure).not.toBeNull());
    // 請求連不上之後要再探測落空才判成 down：失敗當下還是 up，不能一直重送
    await new Promise((r) => setTimeout(r, 30));
    expect(apiClient.generateFeed).toHaveBeenCalledTimes(1);

    sidecar.phase = "down";
    rerender();
    sidecar.phase = "up";
    rerender();

    await waitFor(() => expect(apiClient.generateFeed).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current.generate.failure).toBeNull());
  });

  it("does not send another build when the data engine comes back while a retry is still running", async () => {
    vi.mocked(apiClient.getFeed).mockResolvedValue(empty("2026-08-01"));
    vi.mocked(apiClient.generateFeed)
      .mockRejectedValueOnce(unreachable())
      .mockReturnValue(new Promise(() => {}));
    const { result, rerender } = renderHook(() => useFeed(), { wrapper: setup().wrapper });
    await waitFor(() => expect(result.current.generate.failure).not.toBeNull());

    act(() => result.current.generate.retry());
    await waitFor(() => expect(result.current.generate.inProgress).toBe(true));
    sidecar.phase = "down";
    rerender();
    sidecar.phase = "up";
    rerender();

    await new Promise((r) => setTimeout(r, 30));
    expect(apiClient.generateFeed).toHaveBeenCalledTimes(2);
  });

  it("leaves a failure for another reason alone when the data engine comes back", async () => {
    // GitHub 那端的失敗跟資料引擎連不連得上無關：自己重送只會多打 GitHub，說明與重試鈕留給使用者
    vi.mocked(apiClient.getFeed).mockResolvedValue(empty("2026-08-01"));
    vi.mocked(apiClient.generateFeed).mockRejectedValue(new ApiError(502, "GitHub API error"));
    const { result, rerender } = renderHook(() => useFeed(), { wrapper: setup().wrapper });

    await waitFor(() => expect(result.current.generate.failure).not.toBeNull());
    sidecar.phase = "down";
    rerender();
    sidecar.phase = "up";
    rerender();

    await new Promise((r) => setTimeout(r, 30));
    expect(apiClient.generateFeed).toHaveBeenCalledTimes(1);
    // 後端沒有記下什麼，今日推薦不必重讀
    expect(apiClient.getFeed).toHaveBeenCalledTimes(1);
  });

  it("says GitHub rejected every interest without building when that is already known today", async () => {
    // 再產生一次後端也只會回同一個原因，還計入本機限流：進出探索頁幾次，說明就變成「操作太頻繁」
    vi.mocked(apiClient.getFeed).mockResolvedValue(rejectedToday("2026-08-01"));
    const { result } = renderHook(() => useFeed(), { wrapper: setup().wrapper });

    await waitFor(() =>
      expect(result.current.generate.failure?.error).toMatchObject({
        status: 400,
        code: "INTERESTS_REJECTED",
      })
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(apiClient.generateFeed).not.toHaveBeenCalled();
    expect(result.current.generate.inProgress).toBe(false);
  });

  it("does not build it again on coming back after GitHub rejected every interest", async () => {
    // 被拒收之後要重讀今日推薦：快取裡還寫著沒被拒收的話，5 分鐘內切走再回來又會送一次
    vi.mocked(apiClient.getFeed)
      .mockResolvedValueOnce(empty("2026-08-01"))
      .mockResolvedValue(rejectedToday("2026-08-01"));
    vi.mocked(apiClient.generateFeed).mockRejectedValue(rejection());
    const { client, wrapper } = setup();
    client.setQueryDefaults(queryKeys.feed.today(), { gcTime: Infinity, staleTime: Infinity });
    const first = renderHook(() => useFeed(), { wrapper });
    await waitFor(() => expect(first.result.current.generate.failure).not.toBeNull());
    await waitFor(() => expect(apiClient.getFeed).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(first.result.current.rereadingEmpty).toBe(false));
    first.unmount();

    const { result } = renderHook(() => useFeed(), { wrapper });

    await new Promise((r) => setTimeout(r, 30));
    expect(apiClient.generateFeed).toHaveBeenCalledTimes(1);
    expect(result.current.generate.failure?.error).toMatchObject({ code: "INTERESTS_REJECTED" });
  });

  it("does not send a second build when the one the page came back to is rejected", async () => {
    // 產生中切走再回來，前一次掛載送的那一個被拒收：這次掛載還沒產生過，但再送一次結果一樣
    vi.mocked(apiClient.getFeed)
      .mockResolvedValueOnce(empty("2026-08-01"))
      .mockResolvedValue(rejectedToday("2026-08-01"));
    let failFirst!: (error: unknown) => void;
    vi.mocked(apiClient.generateFeed).mockReturnValueOnce(
      new Promise((_resolve, reject) => (failFirst = reject))
    );
    const { client, wrapper } = setup();
    client.setQueryDefaults(queryKeys.feed.today(), { gcTime: Infinity, staleTime: Infinity });
    const first = renderHook(() => useFeed(), { wrapper });
    await waitFor(() => expect(apiClient.generateFeed).toHaveBeenCalledTimes(1));
    first.unmount();
    const { result } = renderHook(() => useFeed(), { wrapper });
    await waitFor(() => expect(result.current.generate.inProgress).toBe(true));

    failFirst(rejection());

    await waitFor(() =>
      expect(result.current.generate.failure?.error).toMatchObject({ code: "INTERESTS_REJECTED" })
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(apiClient.generateFeed).toHaveBeenCalledTimes(1);
    expect(result.current.generate.inProgress).toBe(false);
  });

  it("does not repeat an outdated rejection while the feed is read again, then builds it", async () => {
    // 照說明到設定頁改了興趣再回來：快取還寫著被拒收，重讀回來之前不能又叫人去改興趣
    const answer = later<ReturnType<typeof empty>>();
    vi.mocked(apiClient.getFeed).mockReturnValue(answer.promise);
    vi.mocked(apiClient.generateFeed).mockReturnValue(new Promise(() => {}));
    const { client, wrapper } = setup();
    client.setQueryDefaults(queryKeys.feed.today(), { gcTime: Infinity });
    client.setQueryData(queryKeys.feed.today(), rejectedToday("2026-08-01"));
    await client.invalidateQueries({ queryKey: queryKeys.feed.today() });
    const { result } = renderHook(() => useFeed(), { wrapper });

    await waitFor(() => expect(apiClient.getFeed).toHaveBeenCalled());
    expect(result.current.rereadingEmpty).toBe(true);
    expect(result.current.generate.failure).toBeNull();
    expect(apiClient.generateFeed).not.toHaveBeenCalled();

    answer.resolve(empty("2026-08-01"));

    await waitFor(() => expect(apiClient.generateFeed).toHaveBeenCalledTimes(1));
  });

  it("says rejected instead of an earlier failure, and does not build again on reconnecting", async () => {
    // 產生時連不上，重讀回來說今天每個興趣都被拒收（例如連不上之前後端其實搜完了）：說得出怎麼處理的是後者，
    // 資料引擎重新連上時也不必再送一次
    vi.mocked(apiClient.getFeed)
      .mockResolvedValueOnce(empty("2026-08-01"))
      .mockResolvedValue(rejectedToday("2026-08-01"));
    vi.mocked(apiClient.generateFeed).mockRejectedValueOnce(unreachable());
    const { client, wrapper } = setup();
    const { result, rerender } = renderHook(() => useFeed(), { wrapper });
    await waitFor(() => expect(result.current.generate.failure).not.toBeNull());

    await act(() => client.invalidateQueries({ queryKey: queryKeys.feed.today() }));

    await waitFor(() =>
      expect(result.current.generate.failure?.error).toMatchObject({ code: "INTERESTS_REJECTED" })
    );
    sidecar.phase = "down";
    rerender();
    sidecar.phase = "up";
    rerender();
    await new Promise((r) => setTimeout(r, 30));
    expect(apiClient.generateFeed).toHaveBeenCalledTimes(1);
  });
});

describe("useFeed feedback that fails", () => {
  it("tells the caller and reads today's feed again", async () => {
    // 沒記到的話卡片要照伺服器的樣子（例如「不感興趣」沒有標上，卡片就還在）
    vi.mocked(apiClient.getFeed).mockResolvedValue({
      feed_date: "2026-08-01",
      has_interests: true,
      generated: false,
      interests_rejected: false,
      items: [FEED_ITEM],
    });
    const error = new ApiError(500, "boom");
    vi.mocked(apiClient.sendFeedFeedback).mockRejectedValue(error);
    const onError = vi.fn();
    const { result } = renderHook(() => useFeed(), { wrapper: createWrapper() });
    await waitFor(() => expect(result.current.items).toHaveLength(1));
    const readsBefore = vi.mocked(apiClient.getFeed).mock.calls.length;

    result.current.feedback(1, "dismissed", onError);

    await waitFor(() => expect(onError).toHaveBeenCalledWith(error));
    await waitFor(() =>
      expect(vi.mocked(apiClient.getFeed).mock.calls.length).toBeGreaterThan(readsBefore)
    );
    // 沒做成就是沒做成：不用接著定期重讀
    expect(keepRefetchingMock).not.toHaveBeenCalled();
  });

  it("tells each caller about its own failure when two are sent before the first one fails", async () => {
    // 資料引擎卡住時按了 A 沒反應、接著按 B：A 之後逾時，A 的 onError 也要收到（畫面靠它說不確定有沒有做成），
    // 不能只通知最後送出的那一筆
    vi.mocked(apiClient.getFeed).mockResolvedValue({
      feed_date: "2026-08-01",
      has_interests: true,
      generated: false,
      interests_rejected: false,
      items: [FEED_ITEM, { ...FEED_ITEM, id: 2, github_id: 20, full_name: "b/two" }],
    });
    const timedOut = new ApiError(0, API_ERROR_MESSAGES.TIMED_OUT);
    let failFirst!: (error: unknown) => void;
    vi.mocked(apiClient.sendFeedFeedback)
      .mockReturnValueOnce(new Promise((_resolve, reject) => (failFirst = reject)))
      .mockResolvedValueOnce({ ...FEED_ITEM, id: 2, feedback: "dismissed" });
    const onErrorA = vi.fn();
    const onErrorB = vi.fn();
    const { result } = renderHook(() => useFeed(), { wrapper: createWrapper() });
    await waitFor(() => expect(result.current.items).toHaveLength(2));

    result.current.feedback(1, "dismissed", onErrorA);
    result.current.feedback(2, "dismissed", onErrorB);
    await waitFor(() => expect(apiClient.sendFeedFeedback).toHaveBeenCalledTimes(2));
    failFirst(timedOut);

    await waitFor(() => expect(onErrorA).toHaveBeenCalledWith(timedOut));
    expect(onErrorB).not.toHaveBeenCalled();
  });

  it("keeps reading today's feed for a while when it got no response", async () => {
    // 逾時時伺服器可能晚一點才做完：卡片與 30 天成效要跟上，不能停在做完之前的樣子
    vi.mocked(apiClient.getFeed).mockResolvedValue({
      feed_date: "2026-08-01",
      has_interests: true,
      generated: false,
      interests_rejected: false,
      items: [FEED_ITEM],
    });
    vi.mocked(apiClient.sendFeedFeedback).mockRejectedValue(
      new ApiError(0, API_ERROR_MESSAGES.TIMED_OUT)
    );
    const client = createTestQueryClient();
    const invalidateSpy = vi.spyOn(client, "invalidateQueries");
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useFeed(), { wrapper });
    await waitFor(() => expect(result.current.items).toHaveLength(1));

    result.current.feedback(1, "dismissed", vi.fn());

    await waitFor(() => expect(keepRefetchingMock).toHaveBeenCalledTimes(1));
    invalidateSpy.mockClear();
    const reread = keepRefetchingMock.mock.calls[0][0] as () => void;
    reread();
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.feed.all });
  });
});

describe("useFeed 30-day summary", () => {
  it("reports that the summary could not be read, and retries it", async () => {
    vi.mocked(apiClient.getFeed).mockResolvedValue({
      feed_date: "2026-08-01",
      has_interests: true,
      generated: false,
      interests_rejected: false,
      items: [FEED_ITEM],
    });
    vi.mocked(apiClient.getFeedStats)
      .mockRejectedValueOnce(new ApiError(500, "boom"))
      .mockResolvedValue({ days: 30, shown: 3, opened: 1, starred: 0, dismissed: 0 });
    const { result } = renderHook(() => useFeed(), { wrapper: createWrapper() });

    await waitFor(() => expect(result.current.statsLoad.failed).toBe(true));
    expect(result.current.stats).toBeNull();

    result.current.statsLoad.retry();

    await waitFor(() => expect(result.current.stats?.shown).toBe(3));
    expect(result.current.statsLoad.failed).toBe(false);
  });
});
