/**
 * 每日新增星數：釘住「哪幾根長條不能全信」這個視覺編碼。
 *
 * 淡色（fillOpacity 0.4）代表推估或未完成的資料：缺口攤平出來的日子，以及還沒過完的今天。
 * 要一眼看出是哪幾根，靠的是深淺；圖下方與滑鼠提示另有文字說明是哪一種。
 *
 * 另外驗標題下的摘要、掉星的日子用警示色、資料縮短時的重新渲染，以及讀取中、讀不到、重讀失敗、資料不足的畫面。
 */
import { cloneElement, type ReactElement } from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { DailyStarsChart } from "../DailyStarsChart";
import { createTestQueryClient, queryKeys } from "../../../lib/react-query";
import { getPortfolioHistory } from "../../../api/client";
import { interpolate } from "../../../i18n";
import { translations } from "../../../i18n/translations";

vi.mock("../../../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../api/client")>();
  return { ...actual, getPortfolioHistory: vi.fn() };
});

// jsdom 沒有版面、也沒有 ResizeObserver，ResponsiveContainer 拿不到尺寸就整張不畫。
// 只換掉這一層，底下 Bar / shape / Rectangle 都是真的 recharts：整包 stub 掉的話就只是在測 stub。
vi.mock("recharts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("recharts")>();
  return {
    ...actual,
    ResponsiveContainer: ({ children }: { children: ReactElement }) => (
      <div data-testid="chart-container">
        {cloneElement(children, { width: 600, height: 300 } as Partial<unknown>)}
      </div>
    ),
  };
});

function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={createTestQueryClient()}>{children}</QueryClientProvider>;
}

function bars(): { fill: string | null; opacity: string }[] {
  return [...document.querySelectorAll(".recharts-bar-rectangle path")].map((p) => ({
    fill: p.getAttribute("fill"),
    opacity: p.getAttribute("fill-opacity") ?? "1",
  }));
}

/** 「今天」固定在 2026-01-20，計時器照常走。時刻選台灣已經是 21 日的：今天要照 UTC 算（在 UTC 的機器上看不出差別） */
function fixToday() {
  vi.useFakeTimers({ now: new Date("2026-01-20T20:00:00Z"), toFake: ["Date"] });
}

describe("DailyStarsChart 的長條標記", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fixToday();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("缺口攤平出來的日子用半透明，實測的日子不透明", async () => {
    // 1/01 → 1/02 是實測（相隔一天）；1/02 → 1/05 中間缺兩天，
    // 攤平成三根 spanDays=3 的長條，全部該是淡的
    vi.mocked(getPortfolioHistory).mockResolvedValue({
      history: [
        { date: "2026-01-01", total_stars: 1000, repo_count: 1, stars_gained: null },
        { date: "2026-01-02", total_stars: 1100, repo_count: 1, stars_gained: 100 },
        { date: "2026-01-05", total_stars: 1400, repo_count: 1, stars_gained: 300 },
      ],
    } as never);

    render(<DailyStarsChart days={30} onChangeDays={vi.fn()} />, { wrapper });

    await waitFor(() => expect(bars().length).toBeGreaterThan(0));

    const rendered = bars();
    const dim = rendered.filter((b) => b.opacity === "0.4");
    const solid = rendered.filter((b) => b.opacity === "1");
    expect(solid).toHaveLength(1); // 1/02 那根實測值
    expect(dim).toHaveLength(3); // 攤平出來的 1/03、1/04、1/05
    // 正向的日子一律主色：「掉星」那條只驗警示色，fill 寫死成警示色要靠這裡才看得出來
    expect(rendered.every((b) => b.fill === "var(--accent-fg)")).toBe(true);
  });

  it("還沒過完的今天用半透明", async () => {
    vi.mocked(getPortfolioHistory).mockResolvedValue({
      history: [
        { date: "2026-01-19", total_stars: 1000, repo_count: 1, stars_gained: null },
        { date: "2026-01-20", total_stars: 1050, repo_count: 1, stars_gained: 50 },
      ],
    } as never);

    render(<DailyStarsChart days={30} onChangeDays={vi.fn()} />, { wrapper });

    await waitFor(() => expect(bars().length).toBe(1));
    expect(bars()[0].opacity).toBe("0.4");
  });

  it("掉星的日子用警示色，不是寫死的正向色", async () => {
    vi.mocked(getPortfolioHistory).mockResolvedValue({
      history: [
        { date: "2026-01-01", total_stars: 1000, repo_count: 1, stars_gained: null },
        { date: "2026-01-02", total_stars: 900, repo_count: 1, stars_gained: -100 },
      ],
    } as never);

    render(<DailyStarsChart days={30} onChangeDays={vi.fn()} />, { wrapper });

    await waitFor(() => expect(bars().length).toBeGreaterThan(0));

    expect(bars()[0].fill).toBe("var(--danger-fg)");
  });
});

describe("DailyStarsChart 的文字說明", () => {
  const copy = translations.en.dashboard.dailyStars;

  beforeEach(() => {
    vi.clearAllMocks();
    fixToday();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** 選 7 天，一月的這幾天各有一筆快照（第一筆只當基準、不畫長條），中間沒有快照的日子是攤平出來的 */
  async function renderSnapshots(daysOfJanuary: number[]) {
    vi.mocked(getPortfolioHistory).mockResolvedValue({
      history: daysOfJanuary.map((day, i) => ({
        date: `2026-01-${String(day).padStart(2, "0")}`,
        total_stars: 1000 + i * 100,
        repo_count: 1,
        stars_gained: i === 0 ? null : 100,
      })),
    } as never);
    render(<DailyStarsChart days={7} onChangeDays={vi.fn()} />, { wrapper });
    await waitFor(() => expect(bars().length).toBeGreaterThan(0));
  }

  it("標題下：實際涵蓋幾天、總共多幾顆星、現在追蹤幾個專案", async () => {
    vi.mocked(getPortfolioHistory).mockResolvedValue({
      history: [
        { date: "2026-01-15", total_stars: 1000, repo_count: 1, stars_gained: null },
        { date: "2026-01-16", total_stars: 1100, repo_count: 2, stars_gained: 100 },
        { date: "2026-01-19", total_stars: 1360, repo_count: 3, stars_gained: 260 },
      ],
    } as never);
    render(<DailyStarsChart days={7} onChangeDays={vi.fn()} />, { wrapper });

    // 選的是 7 天，快照只涵蓋 4 天
    expect(await screen.findByText("Last 4 days · +360 across 3 repos")).toBeInTheDocument();
  });

  it.each([
    ["每天都有量到、範圍也滿了：不說明", [12, 13, 14, 15, 16, 17, 18, 19], []],
    ["有攤平的", [12, 13, 16, 17, 18, 19], [copy.footnoteEstimated]],
    ["有還沒過完的今天", [13, 14, 15, 16, 17, 18, 19, 20], [copy.footnotePartial]],
    [
      "兩種都有：接成一句",
      [13, 14, 17, 18, 19, 20],
      [`${copy.footnoteEstimated} · ${copy.footnotePartial}`],
    ],
    [
      "快照還不夠選的天數",
      [15, 16, 17, 18, 19],
      [interpolate(copy.footnoteCoverage, { coverage: 4, requested: 7 })],
    ],
  ])("圖下方：%s", async (_when, daysOfJanuary, expected) => {
    await renderSnapshots(daysOfJanuary);

    const footnotes = [...document.querySelectorAll(".daily-stars-footnote")];
    expect(footnotes.map((p) => p.textContent)).toEqual(expected);
  });

  it.each([
    ["當天量到的：不註記", [13, 16, 18, 19, 20], 5, "1/19", []],
    [
      "攤平出來的：說是幾天量一次的日均",
      [13, 16, 18, 19, 20],
      1,
      "1/15",
      [interpolate(copy.noteEstimated, { days: 3 })],
    ],
    ["還沒過完的今天", [13, 16, 18, 19, 20], 6, "1/20", [copy.notePartial]],
    [
      "攤平出來的今天：兩個都說",
      [13, 14, 15, 16, 17, 18, 20],
      6,
      "1/20",
      [interpolate(copy.noteEstimated, { days: 2 }), copy.notePartial],
    ],
  ])("滑鼠提示：%s", async (_which, daysOfJanuary, index, date, expected) => {
    await renderSnapshots(daysOfJanuary);
    const chart = document.querySelector(".recharts-wrapper");
    if (!chart) throw new Error("找不到圖表");

    // 圖寬 600，左邊 44 是刻度、右邊留 8，七根長條平分中間
    fireEvent.mouseMove(chart, { clientX: 44 + (548 / 7) * (index + 0.5), clientY: 100 });

    await waitFor(() =>
      expect(document.querySelector(".daily-stars-tooltip__date")).toHaveTextContent(date)
    );
    const notes = [...document.querySelectorAll(".daily-stars-tooltip__note")];
    expect(notes.map((note) => note.textContent)).toEqual(expected);
  });
});

describe("資料縮短時的 re-render", () => {
  it("days 從 30 切到 7 且快取命中（同步縮短）時不得崩潰", async () => {
    // 資料縮短的那一次 render，Recharts 還會拿舊資料的長條呼叫 shape（原因見 DailyStarsChart 的 shape）：
    // 用 props.index 查新陣列的話會拿到 undefined。兩個區間都要先放進快取，新舊資料才會在同一次 render 切換；
    // 沒有快取的話切過去會先拿掉圖表，踩不到
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    const history = (n: number) => ({
      history: Array.from({ length: n + 1 }, (_, i) => ({
        date: `2026-01-${String(i + 1).padStart(2, "0")}`,
        total_stars: 1000 + i * 10,
        repo_count: 1,
        stars_gained: i === 0 ? null : 10,
      })),
    });
    client.setQueryData(queryKeys.dashboard.portfolioHistory(30), history(30));
    client.setQueryData(queryKeys.dashboard.portfolioHistory(7), history(7));
    const Wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );

    const { rerender } = render(<DailyStarsChart days={30} onChangeDays={() => {}} />, {
      wrapper: Wrapper,
    });
    await waitFor(() => expect(bars().length).toBe(30));

    expect(() => rerender(<DailyStarsChart days={7} onChangeDays={() => {}} />)).not.toThrow();
    await waitFor(() => expect(bars().length).toBe(7));
  });
});

describe("DailyStarsChart 的讀取", () => {
  // clearAllMocks 不清 mock*Once 的佇列：某條測試失敗時，沒用完的 once 會漏到下一條。
  // 用大括號：回傳值是函式的話 vitest 當成清理函式，測試結束後會多呼叫一次 mock，回應不會結束的 mock 會卡住清理
  beforeEach(() => {
    vi.mocked(getPortfolioHistory).mockReset();
  });

  const history = {
    history: [
      { date: "2026-01-01", total_stars: 1000, repo_count: 1, stars_gained: null },
      { date: "2026-01-02", total_stars: 1100, repo_count: 1, stars_gained: 100 },
    ],
  };

  it.each([
    ["第一次讀取還沒回來", false],
    ["連不上資料引擎、查詢暫停", true],
  ])("還沒讀到也沒失敗時顯示骨架，不說資料不足也不說讀不到（%s）", async (_why, paused) => {
    vi.mocked(getPortfolioHistory).mockImplementation(() => new Promise(() => {}));
    if (paused) onlineManager.setOnline(false);
    try {
      const { container } = render(<DailyStarsChart days={30} onChangeDays={vi.fn()} />, {
        wrapper,
      });
      // 等 React Query 送出（或暫停）並通知完畫面
      await act(() => new Promise((r) => setTimeout(r, 20)));

      expect(getPortfolioHistory).toHaveBeenCalledTimes(paused ? 0 : 1);
      expect(container.querySelector(".skeleton")).not.toBeNull();
      expect(
        screen.queryByText(translations.en.dashboard.dailyStars.noData)
      ).not.toBeInTheDocument();
      expect(
        screen.queryByText(translations.en.dashboard.dailyStars.loadError)
      ).not.toBeInTheDocument();
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it("讀到了但資料不足時拿掉骨架，說資料不足", async () => {
    vi.mocked(getPortfolioHistory).mockResolvedValueOnce({ history: [] } as never);
    const { container } = render(<DailyStarsChart days={30} onChangeDays={vi.fn()} />, {
      wrapper,
    });

    expect(
      await screen.findByText(translations.en.dashboard.dailyStars.noData)
    ).toBeInTheDocument();
    expect(container.querySelector(".skeleton")).toBeNull();
  });

  it("重讀失敗時保留舊圖，說沒有更新成功，不說載入失敗", async () => {
    const client = createTestQueryClient();
    client.setDefaultOptions({
      queries: { ...client.getDefaultOptions().queries, gcTime: Infinity },
    });
    vi.mocked(getPortfolioHistory).mockResolvedValueOnce(history as never);
    render(
      <QueryClientProvider client={client}>
        <DailyStarsChart days={30} onChangeDays={vi.fn()} />
      </QueryClientProvider>
    );
    await waitFor(() => expect(bars().length).toBeGreaterThan(0));

    vi.mocked(getPortfolioHistory).mockRejectedValueOnce(new Error("boom"));
    await act(async () => {
      await client.refetchQueries({ queryKey: queryKeys.dashboard.portfolioHistory(30) });
    });

    expect(
      await screen.findByText(translations.en.dashboard.dailyStars.refreshFailed)
    ).toBeInTheDocument();
    expect(bars().length).toBeGreaterThan(0);
    expect(
      screen.queryByText(translations.en.dashboard.dailyStars.loadError)
    ).not.toBeInTheDocument();
  });

  it("第一次就讀不到時給重試", async () => {
    vi.mocked(getPortfolioHistory)
      .mockRejectedValueOnce(new Error("boom"))
      .mockImplementationOnce(() => new Promise(() => {}));
    const { container } = render(<DailyStarsChart days={30} onChangeDays={vi.fn()} />, {
      wrapper,
    });

    expect(
      await screen.findByText(translations.en.dashboard.dailyStars.loadError)
    ).toBeInTheDocument();
    // 讀到了才談空不空：讀不到時不能同時說資料不足
    expect(screen.queryByText(translations.en.dashboard.dailyStars.noData)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: translations.en.common.retry }));
    // 還沒有資料時重試：不換成骨架，重試鈕留著顯示重試中
    expect(
      await screen.findByRole("button", { name: translations.en.common.retrying })
    ).toBeInTheDocument();
    expect(container.querySelector(".skeleton")).toBeNull();
  });
});
