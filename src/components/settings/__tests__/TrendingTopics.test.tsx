/**
 * 熱門主題建議的行為測試。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, within, act } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { TrendingTopics } from "../TrendingTopics";
import * as client from "../../../api/client";
import { queryKeys } from "../../../lib/react-query";
import { ApiError } from "../../../api/types";
import { API_ERROR_MESSAGES, BATCH_ADD_FOLLOWUP_INTERVAL_MS } from "../../../constants/api";
import { interpolate } from "../../../i18n";
import { translations } from "../../../i18n/translations";

vi.mock("../../../api/client");

function renderWith(ui: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return { ...render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>), qc };
}

const TOPIC = {
  topic: "local-first",
  sample_count: 20,
  global_count: 15196,
  heat: 131.6,
  already_added: false,
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(client.getTrendingTopics).mockResolvedValue({
    topics: [TOPIC],
    computed_at: "2026-08-15T10:00:00Z",
  });
});

describe("TrendingTopics", () => {
  it("shows cached results without calling GitHub", async () => {
    renderWith(<TrendingTopics onAdd={vi.fn()} />);
    expect(await screen.findByText("local-first")).toBeInTheDocument();
    // 讀取快取絕不能自己觸發重算——那會偷偷吃掉與 feed 共用的搜尋配額
    expect(client.refreshTrendingTopics).not.toHaveBeenCalled();
  });

  it("says how many repositories carry the topic in the interface language", async () => {
    renderWith(<TrendingTopics onAdd={vi.fn()} />);
    const row = (await screen.findByText("local-first")).closest("li");

    const copy = translations.en.settings.interests.trending;
    expect(row).toHaveTextContent(
      `20 ${copy.sampleLabel} · ${interpolate(copy.totalCount, { count: "15,196" })}`
    );
    expect(copy.totalCount).toBe("{count} total");
    expect(translations["zh-TW"].settings.interests.trending.totalCount).toBe("共 {count} 個");
  });

  it("prompts to refresh when nothing has been computed yet", async () => {
    vi.mocked(client.getTrendingTopics).mockResolvedValue({ topics: [], computed_at: null });
    renderWith(<TrendingTopics onAdd={vi.fn()} />);
    expect(await screen.findByText(/Not checked yet/)).toBeInTheDocument();
  });

  it("recomputes only when the button is pressed", async () => {
    vi.mocked(client.refreshTrendingTopics).mockResolvedValue({
      topics: [{ ...TOPIC, topic: "tauri" }],
      computed_at: "2026-08-15T11:00:00Z",
    });
    renderWith(<TrendingTopics onAdd={vi.fn()} />);
    await screen.findByText("local-first");

    fireEvent.click(screen.getByTestId("trending-refresh-btn"));
    await waitFor(() => expect(client.refreshTrendingTopics).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("tauri")).toBeInTheDocument();
  });

  it("adds a topic to interests when + is clicked", async () => {
    const onAdd = vi.fn().mockResolvedValue(undefined);
    renderWith(<TrendingTopics onAdd={onAdd} />);
    await screen.findByText("local-first");
    fireEvent.click(screen.getByTestId("trending-add-local-first"));
    expect(onAdd).toHaveBeenCalledWith("local-first");
  });

  it("locks the button for topics already in the interest list", async () => {
    vi.mocked(client.getTrendingTopics).mockResolvedValue({
      topics: [{ ...TOPIC, already_added: true }],
      computed_at: "2026-08-15T10:00:00Z",
    });
    const onAdd = vi.fn();
    renderWith(<TrendingTopics onAdd={onAdd} />);
    await screen.findByText("local-first");

    const btn = screen.getByTestId("trending-add-local-first");
    expect(btn).toHaveAttribute("aria-disabled", "true");
    expect(btn).not.toBeDisabled();
    fireEvent.click(btn);
    expect(onAdd).not.toHaveBeenCalled();
  });

  it("offers + for a topic not in the interest list yet", async () => {
    renderWith(<TrendingTopics onAdd={vi.fn()} />);
    await screen.findByText("local-first");
    expect(screen.getByTestId("trending-add-local-first")).toHaveAttribute(
      "aria-disabled",
      "false"
    );
  });

  it("marks refresh unavailable while recomputing, and a quick second press does not recompute again", async () => {
    vi.mocked(client.refreshTrendingTopics).mockReturnValue(new Promise(() => {}));
    renderWith(<TrendingTopics onAdd={vi.fn()} />);
    await screen.findByText("local-first");
    const button = screen.getByTestId("trending-refresh-btn");
    expect(button).toHaveAttribute("aria-disabled", "false");

    // 連按兩下：第二下時畫面還沒收到第一下的通知
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(button).toHaveAttribute("aria-disabled", "true"));
    expect(button).not.toBeDisabled();
    fireEvent.click(button);
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));

    expect(client.refreshTrendingTopics).toHaveBeenCalledTimes(1);
  });

  it("says the refresh did not go through and why, without the server's words", async () => {
    // 配額與 feed、探索搜尋共用：用完時照實說，不是一律說連不上 GitHub
    vi.mocked(client.refreshTrendingTopics).mockRejectedValue(
      new ApiError(429, "GitHub API rate limit exceeded", "GITHUB_RATE_LIMIT")
    );
    renderWith(<TrendingTopics onAdd={vi.fn()} />);
    await screen.findByText("local-first");
    fireEvent.click(screen.getByTestId("trending-refresh-btn"));

    const t = translations.en;
    expect(await screen.findByRole("alert")).toHaveTextContent(
      interpolate(t.failure.withCause, {
        outcome: t.settings.interests.trending.refreshFailed.notDone,
        cause: t.failure.githubRateLimit,
      })
    );
    expect(screen.queryByText(/rate limit exceeded/)).toBeNull();
    // 失敗不會存結果：不用重讀
    expect(client.getTrendingTopics).toHaveBeenCalledTimes(1);
  });

  it("says it is unclear whether the refresh finished when there was no response, and reads the results again", async () => {
    // 伺服器可能晚一點才做完並存下結果
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      vi.mocked(client.refreshTrendingTopics).mockRejectedValue(
        new ApiError(0, API_ERROR_MESSAGES.TIMED_OUT)
      );
      renderWith(<TrendingTopics onAdd={vi.fn()} />);
      await screen.findByText("local-first");
      fireEvent.click(screen.getByTestId("trending-refresh-btn"));

      const notice = await screen.findByRole("status");
      expect(notice).toHaveTextContent(
        translations.en.settings.interests.trending.refreshFailed.timedOut
      );
      expect(notice).toHaveClass("interest-trending-error", "warning");
      await waitFor(() => expect(client.getTrendingTopics).toHaveBeenCalledTimes(2));

      await act(async () => {
        await vi.advanceTimersByTimeAsync(BATCH_ADD_FOLLOWUP_INTERVAL_MS);
      });
      expect(client.getTrendingTopics).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops saying it is unclear once reading again shows the refresh finished", async () => {
    // 逾時之後伺服器算完存下了：重讀到的是新的結果，上次查詢時間與清單已經是做完的樣子
    vi.mocked(client.refreshTrendingTopics).mockRejectedValue(
      new ApiError(0, API_ERROR_MESSAGES.TIMED_OUT)
    );
    vi.mocked(client.getTrendingTopics)
      .mockResolvedValueOnce({ topics: [TOPIC], computed_at: "2026-08-15T10:00:00Z" })
      .mockResolvedValue({
        topics: [{ ...TOPIC, topic: "tauri" }],
        computed_at: "2026-08-15T11:00:00Z",
      });
    renderWith(<TrendingTopics onAdd={vi.fn()} />);
    await screen.findByText("local-first");
    fireEvent.click(screen.getByTestId("trending-refresh-btn"));

    expect(await screen.findByText("tauri")).toBeInTheDocument();
    expect(
      screen.queryByText(translations.en.settings.interests.trending.refreshFailed.timedOut)
    ).toBeNull();
  });

  it("does not bring the unclear refresh back once it has been settled", async () => {
    // 確認做完時是把錯誤清掉、不是每次重新比對：之後查詢時間不管變成什麼（目前沒有路徑會變回去）都不會又冒出來
    vi.mocked(client.refreshTrendingTopics).mockRejectedValue(
      new ApiError(0, API_ERROR_MESSAGES.TIMED_OUT)
    );
    vi.mocked(client.getTrendingTopics)
      .mockResolvedValueOnce({ topics: [TOPIC], computed_at: "2026-08-15T10:00:00Z" })
      .mockResolvedValue({
        topics: [{ ...TOPIC, topic: "tauri" }],
        computed_at: "2026-08-15T11:00:00Z",
      });
    const { qc } = renderWith(<TrendingTopics onAdd={vi.fn()} />);
    await screen.findByText("local-first");
    fireEvent.click(screen.getByTestId("trending-refresh-btn"));
    await screen.findByText("tauri");

    act(() => {
      qc.setQueryData(queryKeys.interests.trending(), {
        topics: [TOPIC],
        computed_at: "2026-08-15T10:00:00Z",
      });
    });
    await screen.findByText("local-first");
    expect(
      screen.queryByText(translations.en.settings.interests.trending.refreshFailed.timedOut)
    ).toBeNull();
  });

  it("keeps saying the refresh was not done when newer results show up from elsewhere", async () => {
    // 伺服器明說沒做成，就是這次沒做成；清單後來換成別處算的結果，也不能把這句收起來
    vi.mocked(client.refreshTrendingTopics).mockRejectedValue(
      new ApiError(500, "Internal server error")
    );
    const { qc } = renderWith(<TrendingTopics onAdd={vi.fn()} />);
    await screen.findByText("local-first");
    fireEvent.click(screen.getByTestId("trending-refresh-btn"));
    const notice = await screen.findByRole("alert");

    act(() => {
      qc.setQueryData(queryKeys.interests.trending(), {
        topics: [{ ...TOPIC, topic: "tauri" }],
        computed_at: "2026-08-15T11:00:00Z",
      });
    });
    await screen.findByText("tauri");
    expect(notice).toBeInTheDocument();
  });

  it("keeps saying it is unclear while reading again still shows the earlier results", async () => {
    vi.mocked(client.refreshTrendingTopics).mockRejectedValue(
      new ApiError(0, API_ERROR_MESSAGES.TIMED_OUT)
    );
    renderWith(<TrendingTopics onAdd={vi.fn()} />);
    await screen.findByText("local-first");
    fireEvent.click(screen.getByTestId("trending-refresh-btn"));

    await waitFor(() => expect(client.getTrendingTopics).toHaveBeenCalledTimes(2));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(
      screen.getByText(translations.en.settings.interests.trending.refreshFailed.timedOut)
    ).toBeInTheDocument();
  });

  it("keeps saying it is unclear when the earlier results had not been read before pressing", async () => {
    // 按下去時還沒讀到上次的結果：不知道之前是哪一次，重讀到什麼都分不出是不是這次算的
    const firstRead = deferredRead();
    vi.mocked(client.getTrendingTopics).mockReturnValueOnce(firstRead.promise);
    vi.mocked(client.refreshTrendingTopics).mockRejectedValue(
      new ApiError(0, API_ERROR_MESSAGES.TIMED_OUT)
    );
    renderWith(<TrendingTopics onAdd={vi.fn()} />);
    fireEvent.click(screen.getByTestId("trending-refresh-btn"));
    await screen.findByText(translations.en.settings.interests.trending.refreshFailed.timedOut);

    // 按下去之前送出的那次讀取現在才回來：是上次的結果
    firstRead.resolve({ topics: [TOPIC], computed_at: "2026-08-15T10:00:00Z" });
    await screen.findByText("local-first");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(
      screen.getByText(translations.en.settings.interests.trending.refreshFailed.timedOut)
    ).toBeInTheDocument();
  });
});

function deferredRead() {
  let resolve!: (value: Awaited<ReturnType<typeof client.getTrendingTopics>>) => void;
  const promise = new Promise<Awaited<ReturnType<typeof client.getTrendingTopics>>>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("TrendingTopics 進行中的回饋", () => {
  it("shows progress instead of the empty prompt while refreshing", async () => {
    // 擋的是使用者回報過的情況：按下更新後，畫面正中央還是空狀態提示（「按「更新」看看…」），只有按鈕在轉，
    // 看起來像沒按到。要跑一兩分鐘的操作，內容區不能沒有反應
    vi.mocked(client.getTrendingTopics).mockResolvedValue({ topics: [], computed_at: null });
    vi.mocked(client.refreshTrendingTopics).mockReturnValue(new Promise(() => {}));

    renderWith(<TrendingTopics onAdd={vi.fn()} />);
    await screen.findByText(/Not checked yet/);

    fireEvent.click(screen.getByTestId("trending-refresh-btn"));

    expect(await screen.findByTestId("trending-progress")).toBeInTheDocument();
    expect(screen.queryByText(/Hit Refresh to see/)).not.toBeInTheDocument();
    // 「尚未查詢過」也收起來：正在查，進度條已經說明了
    expect(screen.queryByText(/Not checked yet/)).not.toBeInTheDocument();
  });
});

describe("TrendingTopics 進度回報", () => {
  it("shows the stage and count while a refresh is running", async () => {
    vi.mocked(client.getTrendingTopics).mockResolvedValue({ topics: [], computed_at: null });
    vi.mocked(client.refreshTrendingTopics).mockReturnValue(new Promise(() => {}));
    vi.mocked(client.getTrendingProgress).mockResolvedValue({
      running: true,
      phase: "counting",
      done: 12,
      total: 25,
    });

    renderWith(<TrendingTopics onAdd={vi.fn()} />);
    await screen.findByText(/Not checked yet/);
    fireEvent.click(screen.getByTestId("trending-refresh-btn"));

    // 階段與數字都要出現——只顯示「處理中」無法分辨還在跑或卡住
    expect(
      await screen.findByText(/Measuring how common each topic is 12\/25/)
    ).toBeInTheDocument();
    const bar = screen.getByRole("progressbar");
    // counting 階段佔後 75%：25 + (12/25)*75 = 61
    expect(bar).toHaveAttribute("aria-valuenow", "61");
  });

  it("falls back to an indeterminate bar before the first progress arrives", async () => {
    vi.mocked(client.getTrendingTopics).mockResolvedValue({ topics: [], computed_at: null });
    vi.mocked(client.refreshTrendingTopics).mockReturnValue(new Promise(() => {}));
    vi.mocked(client.getTrendingProgress).mockResolvedValue({
      running: false,
      phase: "",
      done: 0,
      total: 0,
    });

    renderWith(<TrendingTopics onAdd={vi.fn()} />);
    await screen.findByText(/Not checked yet/);
    fireEvent.click(screen.getByTestId("trending-refresh-btn"));

    const bar = await screen.findByRole("progressbar");
    // 還不知道進度時不能假裝 0%，那看起來像卡住
    expect(bar).not.toHaveAttribute("aria-valuenow");
  });

  it.each([
    ["succeeded", () => Promise.resolve({ topics: [TOPIC], computed_at: "2026-08-15T11:00:00Z" })],
    ["failed", () => Promise.reject(new Error("Network error: Load failed"))],
  ])(
    "starts over instead of showing where the last refresh ended when it %s",
    async (_what, end) => {
      let finishFirst = () => {};
      vi.mocked(client.refreshTrendingTopics)
        .mockReturnValueOnce(
          new Promise((resolve) => {
            finishFirst = () => resolve(end());
          })
        )
        .mockReturnValue(new Promise(() => {}));
      vi.mocked(client.getTrendingProgress).mockResolvedValue({
        running: true,
        phase: "counting",
        done: 30,
        total: 30,
      });
      renderWith(<TrendingTopics onAdd={vi.fn()} />);
      await screen.findByText("local-first");
      fireEvent.click(screen.getByTestId("trending-refresh-btn"));
      await screen.findByText(/30\/30/);
      await act(async () => finishFirst());
      await waitFor(() => expect(screen.queryByRole("progressbar")).toBeNull());

      // 這一輪的進度還沒回來
      vi.mocked(client.getTrendingProgress)
        .mockClear()
        .mockReturnValue(new Promise(() => {}));
      fireEvent.click(screen.getByTestId("trending-refresh-btn"));

      expect(await screen.findByRole("progressbar")).not.toHaveAttribute("aria-valuenow");
      expect(screen.queryByText(/30\/30/)).toBeNull();
      expect(client.getTrendingProgress).toHaveBeenCalledTimes(1);
    }
  );

  it("says the saved results failed to load instead of claiming nothing was checked yet", async () => {
    // 「尚未查詢過」與「上次的查詢結果載入失敗」是兩件事
    vi.mocked(client.getTrendingTopics).mockRejectedValue(new Error("boom"));
    renderWith(<TrendingTopics onAdd={vi.fn()} />);

    expect(await screen.findByTestId("trending-load-error")).toHaveTextContent(
      "Couldn't load the previous results."
    );
    expect(screen.queryByText(/Not checked yet/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Hit Refresh/)).not.toBeInTheDocument();
  });

  it("does not claim nothing was checked yet while the saved results are still loading", async () => {
    vi.mocked(client.getTrendingTopics).mockReturnValue(new Promise(() => {}));
    renderWith(<TrendingTopics onAdd={vi.fn()} />);
    // 等一拍：React Query 以 setTimeout(0) 才通知元件，馬上斷言「沒出現」會空過
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));

    expect(screen.queryByText(/Not checked yet/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Hit Refresh/)).not.toBeInTheDocument();
  });

  it("shows the saved results once loading them is retried", async () => {
    vi.mocked(client.getTrendingTopics).mockRejectedValueOnce(new Error("boom"));
    renderWith(<TrendingTopics onAdd={vi.fn()} />);
    const error = await screen.findByTestId("trending-load-error");

    fireEvent.click(within(error).getByRole("button", { name: "Retry" }));

    expect(await screen.findByText("local-first")).toBeInTheDocument();
    expect(screen.queryByTestId("trending-load-error")).not.toBeInTheDocument();
  });

  it("does not prompt to refresh when reloading an empty result fails", async () => {
    // 上一次讀到的是「沒有結果」，不代表現在還是沒有
    vi.mocked(client.getTrendingTopics).mockResolvedValue({ topics: [], computed_at: null });
    const { qc } = renderWith(<TrendingTopics onAdd={vi.fn()} />);
    expect(await screen.findByText(/Hit Refresh/)).toBeInTheDocument();

    vi.mocked(client.getTrendingTopics).mockRejectedValue(new Error("boom"));
    void qc.invalidateQueries({ queryKey: queryKeys.interests.trending() });

    // 空的說明收起來了，但「尚未查詢過」那行是之前讀到的、還在畫面上：說沒有更新成功
    expect(await screen.findByTestId("trending-load-error")).toHaveTextContent(
      "Couldn't update the results. Showing what was loaded earlier."
    );
    expect(screen.getByText(/Not checked yet/)).toBeInTheDocument();
    expect(screen.queryByText(/Hit Refresh/)).not.toBeInTheDocument();
  });

  it("does not say the earlier results are shown while a refresh has replaced them with progress", async () => {
    // 重讀失敗之後按「更新」：重算中清單與「上次查詢」都換成進度條，畫面上沒有之前讀到的；
    // 這時說「顯示的是之前讀到的內容」，剛按完更新的人會讀成更新失敗了
    vi.mocked(client.refreshTrendingTopics).mockReturnValue(new Promise(() => {}));
    const { qc } = renderWith(<TrendingTopics onAdd={vi.fn()} />);
    expect(await screen.findByText("local-first")).toBeInTheDocument();
    vi.mocked(client.getTrendingTopics).mockRejectedValue(new Error("boom"));
    void qc.invalidateQueries({ queryKey: queryKeys.interests.trending() });
    await screen.findByText("Couldn't update the results. Showing what was loaded earlier.");

    fireEvent.click(screen.getByTestId("trending-refresh-btn"));

    await waitFor(() => expect(screen.queryByText("local-first")).not.toBeInTheDocument());
    expect(screen.getByTestId("trending-load-error")).toHaveTextContent(
      "Couldn't load the previous results."
    );
    expect(screen.getByTestId("trending-load-error")).not.toHaveTextContent(
      "Showing what was loaded earlier"
    );
  });

  it("keeps the topics on screen and says they were not updated when reading them again fails", async () => {
    const { qc } = renderWith(<TrendingTopics onAdd={vi.fn()} />);
    expect(await screen.findByText("local-first")).toBeInTheDocument();

    vi.mocked(client.getTrendingTopics).mockRejectedValue(new Error("boom"));
    void qc.invalidateQueries({ queryKey: queryKeys.interests.trending() });

    expect(await screen.findByTestId("trending-load-error")).toHaveTextContent(
      "Couldn't update the results. Showing what was loaded earlier."
    );
    expect(screen.getByText("local-first")).toBeInTheDocument();
  });
});
