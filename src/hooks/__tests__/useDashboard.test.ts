import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, waitFor, act } from "@testing-library/react";
import { createElement } from "react";
import type { ReactNode } from "react";
import { QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { useDashboard } from "../useDashboard";
import * as apiClient from "../../api/client";
import { createTestQueryClient, queryKeys } from "../../lib/react-query";
import { computeMovers } from "../../utils/movers";
import { ApiError } from "../../api/types";
import { API_ERROR_MESSAGES, BATCH_ADD_FOLLOWUP_INTERVAL_MS } from "../../constants/api";
import { translations } from "../../i18n/translations";

const en = translations.en;
// 儀表板清單上看到的偵測時間（原字串），確認時帶給後端
const LISTED_AT = "2026-12-01T00:00:00.123456+00:00";

vi.mock("../../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api/client")>();
  return {
    ...actual,
    getRepos: vi.fn(),
    listTriggeredAlerts: vi.fn(),
    listEarlySignals: vi.fn(),
    getSignalSummary: vi.fn(),
    acknowledgeSignal: vi.fn(),
    listAlertRules: vi.fn(),
    getDiagnostics: vi.fn(),
  };
});

const showToastMock = vi.hoisted(() => vi.fn());
vi.mock("../../contexts/WatchlistContext", () => ({
  useWatchlistActions: () => ({ showToast: showToastMock }),
}));

function makeRepo(overrides: Partial<apiClient.RepoWithSignals> = {}): apiClient.RepoWithSignals {
  return {
    id: 1,
    owner: "facebook",
    name: "react",
    full_name: "facebook/react",
    url: "https://github.com/facebook/react",
    description: "A JavaScript library",
    github_id: null,
    language: "JavaScript",
    added_at: "2024-01-15T00:00:00Z",
    updated_at: "2024-01-15T00:00:00Z",
    stars: 200000,
    forks: 40000,
    stars_delta_1d: 20,
    stars_delta_7d: 100,
    stars_delta_30d: 400,
    velocity: 14.3,
    acceleration: 0.5,
    trend: 1,
    forks_delta_7d: null,
    forks_delta_30d: null,
    issues_delta_7d: null,
    issues_delta_30d: null,
    last_fetched: "2024-01-15T00:00:00Z",
    category_ids: [],
    ...overrides,
  };
}

function makeAlert(overrides: Partial<apiClient.TriggeredAlert> = {}): apiClient.TriggeredAlert {
  return {
    id: 1,
    rule_id: 1,
    rule_name: "Star spike",
    repo_id: 1,
    repo_name: "facebook/react",
    signal_type: "velocity",
    signal_value: 50,
    threshold: 30,
    operator: ">" as apiClient.AlertOperator,
    triggered_at: "2024-01-20T00:00:00Z",
    acknowledged: false,
    acknowledged_at: null,
    ...overrides,
  };
}

function makeSignal(overrides: Partial<apiClient.EarlySignal> = {}): apiClient.EarlySignal {
  return {
    id: 1,
    repo_id: 1,
    repo_name: "facebook/react",
    signal_type: "sudden_spike" as apiClient.EarlySignalType,
    severity: "medium" as apiClient.EarlySignalSeverity,
    description: "Velocity spike detected",
    velocity_value: 50,
    star_count: 200000,
    percentile_rank: 95,
    baseline_value: null,
    context_title: null,
    detected_at: "2024-01-20T00:00:00Z",
    expires_at: null,
    acknowledged: false,
    acknowledged_at: null,
    ...overrides,
  };
}

function makeAlertRule(overrides: Partial<apiClient.AlertRule> = {}): apiClient.AlertRule {
  return {
    id: 1,
    name: "Star spike rule",
    description: null,
    repo_id: null,
    repo_name: null,
    signal_type: "velocity",
    operator: ">" as apiClient.AlertOperator,
    threshold: 30,
    enabled: true,
    created_at: "2024-01-01T00:00:00Z",
    updated_at: "2024-01-01T00:00:00Z",
    ...overrides,
  };
}

const defaultSummary: apiClient.SignalSummary = {
  total_active: 2,
  by_type: { sudden_spike: 1, rising_star: 1 },
  by_severity: { medium: 1, high: 1 },
  repos_with_signals: 1,
  snapshot_days_covered: 40,
  detection_ran: true,
  repos_checked: 3,
};

function setupDefaultMocks() {
  vi.mocked(apiClient.getRepos).mockResolvedValue({
    repos: [makeRepo()],
    total: 1,
  });
  vi.mocked(apiClient.listTriggeredAlerts).mockResolvedValue([makeAlert()]);
  vi.mocked(apiClient.listEarlySignals).mockResolvedValue({
    signals: [makeSignal()],
    total: 1,
  });
  vi.mocked(apiClient.getSignalSummary).mockResolvedValue(defaultSummary);
  vi.mocked(apiClient.listAlertRules).mockResolvedValue([]);
}

function createWrapper() {
  const client = createTestQueryClient();
  return ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children);
}

describe("useDashboard", () => {
  beforeEach(() => {
    // 不用 clearAllMocks：它不清實作，前一條設的 getDiagnostics（setupDefaultMocks 沒設它）會留到下一條
    vi.resetAllMocks();
    setupDefaultMocks();
  });

  it("starts not loaded and not failed", () => {
    const { result } = renderHook(() => useDashboard(), { wrapper: createWrapper() });
    expect(result.current.load).toMatchObject({ ready: false, failed: false });
  });

  it("loads all APIs in parallel and sets data", async () => {
    const { result } = renderHook(() => useDashboard(), { wrapper: createWrapper() });

    await waitFor(() => {
      expect(result.current.load.ready).toBe(true);
    });

    expect(apiClient.getRepos).toHaveBeenCalled();
    expect(apiClient.listTriggeredAlerts).toHaveBeenCalledWith(false, 50);
    expect(apiClient.listEarlySignals).toHaveBeenCalledWith({ limit: 5 }); // Spotlight 只顯示 5 筆
    expect(apiClient.getSignalSummary).toHaveBeenCalled();
    expect(apiClient.listAlertRules).toHaveBeenCalled();

    expect(result.current.load.failed).toBe(false);
    expect(result.current.earlySignals).toHaveLength(1);
    expect(result.current.signalSummary).toEqual(defaultSummary);
  });

  it("is not loaded when the first read fails", async () => {
    vi.mocked(apiClient.getRepos).mockRejectedValue(new Error("Network error"));

    const { result } = renderHook(() => useDashboard(), { wrapper: createWrapper() });

    await waitFor(() => {
      expect(result.current.load.failed).toBe(true);
    });
    expect(result.current.load.ready).toBe(false);
  });

  it.each([
    ["the watchlist", () => vi.mocked(apiClient.getRepos)],
    ["the triggered alerts", () => vi.mocked(apiClient.listTriggeredAlerts)],
    ["the early signals", () => vi.mocked(apiClient.listEarlySignals)],
    ["the signal summary", () => vi.mocked(apiClient.getSignalSummary)],
    ["the alert rules", () => vi.mocked(apiClient.listAlertRules)],
  ] as const)("counts %s in what the page needs loaded", async (name, fetcher) => {
    // 五份都要算進來：漏掉一份的話，它第一次就讀不到時既不整頁說讀不到、也沒有提示（例如規則讀不到卻說「未設定規則」）
    fetcher().mockRejectedValueOnce(new Error("HTTP 500") as never);
    const { result } = renderHook(() => useDashboard(), { wrapper: createWrapper() });
    await waitFor(() => {
      expect(result.current.load.failed).toBe(true);
    });
    expect(result.current.load.ready).toBe(false);

    act(() => {
      result.current.refresh();
    });
    await waitFor(() => {
      expect(result.current.load.ready).toBe(true);
    });
    expect(result.current.load.failed).toBe(false);

    fetcher().mockRejectedValueOnce(new Error("HTTP 500") as never);
    act(() => {
      result.current.refresh();
    });
    await waitFor(() => {
      expect(result.current.load.failed).toBe(true);
    });
    expect(result.current.load.ready).toBe(true);
    // 引導卡看的只有追蹤清單那份
    expect(result.current.reposLoad.failed).toBe(name === "the watchlist");
  });

  it("still says the first read failed while it is retried with the data engine unreachable", async () => {
    // 頁面的閘門靠這個：這時 React Query 已經清掉 error、isLoading 也是 false（查詢暫停）
    vi.mocked(apiClient.getRepos).mockRejectedValueOnce(new Error("HTTP 500"));
    const client = createTestQueryClient();
    const { result } = renderHook(() => useDashboard(), {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client }, children),
    });
    await waitFor(() => {
      expect(result.current.load.failed).toBe(true);
    });

    onlineManager.setOnline(false);
    try {
      act(() => {
        result.current.refresh();
      });
      await waitFor(() => {
        expect(result.current.load.inProgress).toBe(true);
      });

      // 前提真的成立：重讀暫停著、React Query 已經把 error 清掉（只看 isError／isLoading 的話會以為沒事）
      expect(client.getQueryState(queryKeys.repos.lists())).toMatchObject({
        status: "pending",
        error: null,
        fetchStatus: "paused",
      });
      expect(result.current.load).toMatchObject({ ready: false, failed: true });
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it("stays loaded and says a read failed when reading again fails after everything was loaded", async () => {
    // 重讀失敗時 React Query 留著上一次讀到的：畫面照常顯示，另外說沒有更新成功
    const { result } = renderHook(() => useDashboard(), { wrapper: createWrapper() });
    await waitFor(() => {
      expect(result.current.load.ready).toBe(true);
    });
    expect(result.current.load.failed).toBe(false);

    vi.mocked(apiClient.listTriggeredAlerts).mockRejectedValue(new Error("HTTP 500"));
    act(() => {
      result.current.refresh();
    });

    await waitFor(() => {
      expect(result.current.load.failed).toBe(true);
    });
    expect(result.current.load.ready).toBe(true);
    expect(result.current.stats.totalRepos).toBe(1);
  });

  it("computes stats correctly", async () => {
    const repos = [
      makeRepo({ id: 1, stars: 100000, stars_delta_7d: 50 }),
      makeRepo({ id: 2, stars: 200000, stars_delta_7d: 150, full_name: "vuejs/vue" }),
    ];
    vi.mocked(apiClient.getRepos).mockResolvedValue({
      repos,
      total: 2,
    });
    vi.mocked(apiClient.listTriggeredAlerts).mockResolvedValue([
      makeAlert({ id: 1, acknowledged: false }),
      makeAlert({ id: 2, acknowledged: true }),
    ]);

    const { result } = renderHook(() => useDashboard(), { wrapper: createWrapper() });

    await waitFor(() => {
      expect(result.current.load.ready).toBe(true);
    });

    expect(result.current.stats.totalRepos).toBe(2);
    expect(result.current.stats.totalStars).toBe(300000);
    expect(result.current.stats.weeklyStars).toBe(200);
    expect(result.current.stats.activeAlerts).toBe(1);
  });

  it("reports weeklyStars as null when no repo has a 7-day baseline", async () => {
    // 斷言 weeklyStars === 0 等於把 bug 寫成規格：全新安裝的 app 沒有 7 天
    // 快照，回 0 的話畫面顯示「近 7 天星數 0」，讀起來像「這週一顆星都沒漲」。
    // stars 仍然是 0：那個 ?? 0 是對的，null 星數的 repo 就是沒有星數可加。
    vi.mocked(apiClient.getRepos).mockResolvedValue({
      repos: [makeRepo({ stars: null, stars_delta_7d: null })],
      total: 1,
    });

    const { result } = renderHook(() => useDashboard(), { wrapper: createWrapper() });

    await waitFor(() => {
      expect(result.current.load.ready).toBe(true);
    });

    expect(result.current.stats.totalStars).toBe(0);
    expect(result.current.stats.weeklyStars).toBeNull();
  });

  it("sums only the repos that have a 7-day delta", async () => {
    // 部分有值時要加總有值的，不能因為有人是 null 就整個放棄
    vi.mocked(apiClient.getRepos).mockResolvedValue({
      repos: [
        makeRepo({ id: 1, stars_delta_7d: 30 }),
        makeRepo({ id: 2, stars_delta_7d: null }),
        makeRepo({ id: 3, stars_delta_7d: -5 }),
      ],
      total: 3,
    });

    const { result } = renderHook(() => useDashboard(), { wrapper: createWrapper() });

    await waitFor(() => {
      expect(result.current.load.ready).toBe(true);
    });

    expect(result.current.stats.weeklyStars).toBe(25);
  });

  it("produces recentActivity sorted by timestamp and limited to 10", async () => {
    const repos = Array.from({ length: 8 }, (_, i) =>
      makeRepo({
        id: i + 1,
        full_name: `owner/repo-${i}`,
        added_at: `2024-01-${String(i + 1).padStart(2, "0")}T00:00:00Z`,
      })
    );
    const alerts = Array.from({ length: 5 }, (_, i) =>
      makeAlert({
        id: i + 1,
        rule_name: `Alert ${i}`,
        triggered_at: `2024-01-${String(i + 10).padStart(2, "0")}T00:00:00Z`,
      })
    );
    vi.mocked(apiClient.getRepos).mockResolvedValue({
      repos,
      total: 8,
    });
    vi.mocked(apiClient.listTriggeredAlerts).mockResolvedValue(alerts);

    const { result } = renderHook(() => useDashboard(), { wrapper: createWrapper() });

    await waitFor(() => {
      expect(result.current.load.ready).toBe(true);
    });

    expect(result.current.recentActivity).toHaveLength(10);
    const timestamps = result.current.recentActivity.map((a) => a.timestamp);
    for (let i = 1; i < timestamps.length; i++) {
      expect(new Date(timestamps[i - 1]).getTime()).toBeGreaterThanOrEqual(
        new Date(timestamps[i]).getTime()
      );
    }
  });

  it("recentActivity 不含 early signals（Signal Spotlight 已有專區，避免同頁重複）", async () => {
    const { result } = renderHook(() => useDashboard(), { wrapper: createWrapper() });

    await waitFor(() => {
      expect(result.current.load.ready).toBe(true);
    });

    // 預設 mock 有 1 筆 early signal（earlySignals 專區看得到），活動清單不得再列一次
    expect(result.current.earlySignals).toHaveLength(1);
    // 訊號不進活動清單；production 也沒有 "signal-" 前綴可以斷言，
    // 所以斷言「活動只能是這些型別」：訊號若被加進來，會多出一種型別而紅
    const allowed = new Set(["alert_triggered", "repo_added"]);
    expect(result.current.recentActivity.every((a) => allowed.has(a.type))).toBe(true);
    expect(result.current.recentActivity).toHaveLength(2); // 1 repo + 1 alert，沒有多出來的
  });

  it("computes velocityDistribution buckets correctly", async () => {
    const repos = [
      makeRepo({ id: 1, velocity: -5 }),
      makeRepo({ id: 2, velocity: 0 }),
      makeRepo({ id: 3, velocity: 5 }),
      makeRepo({ id: 4, velocity: 25 }),
      makeRepo({ id: 5, velocity: 75 }),
      makeRepo({ id: 6, velocity: 150 }),
      makeRepo({ id: 7, velocity: null }),
    ];
    vi.mocked(apiClient.getRepos).mockResolvedValue({
      repos,
      total: 7,
    });

    const { result } = renderHook(() => useDashboard(), { wrapper: createWrapper() });

    await waitFor(() => {
      expect(result.current.load.ready).toBe(true);
    });

    // velocity 為 null 的那個不能被 ?? 0 併進 0-10 桶（併進去的話 low 是 3）：
    // 剛裝好的 app 每個 repo 都是 null，整張圖會全部擠在最低那一格，
    // 看起來像「所有 repo 都幾乎不成長」，而實際上只是還沒得算。
    const dist = result.current.velocityDistribution;
    expect(dist).toHaveLength(6);
    expect(dist[0]).toEqual({ key: "negative", count: 1 });
    expect(dist[1]).toEqual({ key: "low", count: 2 });
    expect(dist[2]).toEqual({ key: "medium", count: 1 });
    expect(dist[3]).toEqual({ key: "high", count: 1 });
    expect(dist[4]).toEqual({ key: "veryHigh", count: 1 });
    expect(dist[5]).toEqual({ key: "unknown", count: 1 });
  });

  it("omits the unknown bucket when every repo has a velocity", async () => {
    // 穩定運轉時不該永遠掛一個空的「資料不足」欄位
    vi.mocked(apiClient.getRepos).mockResolvedValue({
      repos: [makeRepo({ id: 1, velocity: 5 }), makeRepo({ id: 2, velocity: 25 })],
      total: 2,
    });

    const { result } = renderHook(() => useDashboard(), { wrapper: createWrapper() });

    await waitFor(() => {
      expect(result.current.load.ready).toBe(true);
    });

    expect(result.current.velocityDistribution).toHaveLength(5);
    expect(result.current.velocityDistribution.map((d) => d.key)).not.toContain("unknown");
  });

  describe("languageDistribution", () => {
    /** 照給的數量建 repo（語言 → 幾個），讀回語言分佈 */
    async function distributionOf(counts: [language: string | null, count: number][]) {
      const repos = counts
        .flatMap(([language, count]) => Array.from({ length: count }, () => language))
        .map((language, i) => makeRepo({ id: i + 1, language }));
      vi.mocked(apiClient.getRepos).mockResolvedValue({ repos, total: repos.length });
      const { result } = renderHook(() => useDashboard(), { wrapper: createWrapper() });
      await waitFor(() => expect(result.current.load.ready).toBe(true));
      return result.current.languageDistribution.map(({ language, count }) => [language, count]);
    }
    const other = en.dashboard.languageDistribution.other;

    it("keeps the nine most common languages and counts the rest as Other once there are more than ten", async () => {
      // 沒有語言的有 6 個、排在中間：它不能佔掉前 9 種的位置，要跟第 10 名以後的加在一起
      const counts: [string | null, number][] = [
        ["L1", 1],
        ["L2", 2],
        ["L3", 3],
        ["L4", 4],
        ["L5", 5],
        [null, 6],
        ["L7", 7],
        ["L8", 8],
        ["L9", 9],
        ["L10", 10],
        ["L11", 11],
        ["L12", 12],
      ];

      expect(await distributionOf(counts)).toEqual([
        ["L12", 12],
        ["L11", 11],
        ["L10", 10],
        ["L9", 9],
        ["L8", 8],
        ["L7", 7],
        ["L5", 5],
        ["L4", 4],
        ["L3", 3],
        [other, 6 + 2 + 1],
      ]);
    });

    it("counts the languages left out as Other at eleven, even when every repository has a language", async () => {
      const counts = Array.from({ length: 11 }, (_, i): [string, number] => [`L${i + 1}`, i + 1]);

      expect(await distributionOf(counts)).toEqual([...counts.slice(2).reverse(), [other, 2 + 1]]);
    });

    it("lists every language when there are exactly ten, counting Other as one", async () => {
      const counts: [string | null, number][] = [
        ["L1", 1],
        ["L2", 2],
        ["L3", 3],
        ["L4", 4],
        ["L5", 5],
        [null, 6],
        ["L7", 7],
        ["L8", 8],
        ["L9", 9],
        ["L10", 10],
      ];

      expect(await distributionOf(counts)).toEqual([
        ["L10", 10],
        ["L9", 9],
        ["L8", 8],
        ["L7", 7],
        [other, 6],
        ["L5", 5],
        ["L4", 4],
        ["L3", 3],
        ["L2", 2],
        ["L1", 1],
      ]);
    });
  });

  it("acknowledgeSignal calls API and invalidates cache", async () => {
    vi.mocked(apiClient.acknowledgeSignal).mockResolvedValue({
      status: "ok",
      message: "acknowledged",
    });

    const { result } = renderHook(() => useDashboard(), { wrapper: createWrapper() });

    await waitFor(() => {
      expect(result.current.load.ready).toBe(true);
    });

    expect(result.current.earlySignals).toHaveLength(1);

    await act(async () => {
      await result.current.acknowledgeSignal(1, LISTED_AT);
    });

    expect(apiClient.acknowledgeSignal).toHaveBeenCalledWith(1, LISTED_AT);
    // 成功時不該跳錯誤 toast（與失敗案例成對，防方向反轉）
    expect(showToastMock).not.toHaveBeenCalled();
  });

  it("acknowledging a signal marks the watchlist cards' signals stale too", async () => {
    // 卡片自己快取的訊號（批次失敗、卡片改走自己抓時用的就是它）裡還有剛確認的這筆：只失效 signals.* 的話，
    // 5 分鐘內回到追蹤清單，卡片還把它算成活躍
    vi.mocked(apiClient.acknowledgeSignal).mockResolvedValue({
      status: "ok",
      message: "acknowledged",
    });
    const client = createTestQueryClient();
    // 卡片在儀表板上沒有觀察者：測試用的 gcTime 0 會讓它一拍就被清掉，正式是 30 分鐘
    client.setDefaultOptions({
      queries: { ...client.getDefaultOptions().queries, gcTime: Infinity },
    });
    client.setQueryData(queryKeys.repoCard.signals(1), { items: [], requestSeq: 1 });
    client.setQueryData(queryKeys.repoCard.badges(1), { items: [], requestSeq: 1 });
    client.setQueryData(queryKeys.signals.batch([1]), { 1: [] });
    const { result } = renderHook(() => useDashboard(), {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client }, children),
    });
    await waitFor(() => expect(result.current.load.ready).toBe(true));

    await act(async () => {
      await result.current.acknowledgeSignal(1, LISTED_AT);
    });

    expect(client.getQueryState(queryKeys.repoCard.signals(1))?.isInvalidated).toBe(true);
    // 徽章跟確認無關，不動
    expect(client.getQueryState(queryKeys.repoCard.badges(1))?.isInvalidated).toBe(false);
    // 其他頁面的訊號（趨勢頁、比較頁用的那份；儀表板上沒有它的觀察者，只標過期）
    expect(client.getQueryState(queryKeys.signals.batch([1]))?.isInvalidated).toBe(true);
  });

  it.each([
    ["with nothing else written meanwhile", false],
    ["after a recovering batch wrote the same card meanwhile", true],
  ])(
    "a card's own read still out when the signal was acknowledged does not make it fresh, %s",
    async (_when, batchWroteMeanwhile) => {
      // 卡片的請求在確認前送出、使用者離開追蹤清單去儀表板確認，請求之後才回來（帶著還沒確認的那筆）：
      // 寫進快取會清掉失效標記、算成新鮮，回到追蹤清單時卡片不重讀，又把剛確認的算成活躍。
      // 請求途中批次恢復、把它那份寫進同一張卡的話，中止時還原的是那份（新鮮的），先後對調就會蓋掉失效標記
      vi.mocked(apiClient.acknowledgeSignal).mockResolvedValue({
        status: "ok",
        message: "acknowledged",
      });
      const client = createTestQueryClient();
      client.setDefaultOptions({
        queries: { ...client.getDefaultOptions().queries, gcTime: Infinity },
      });
      const key = queryKeys.repoCard.signals(1);
      const unacknowledged = { items: [makeSignal({ id: 1 })], requestSeq: 1 };
      let answer: (value: typeof unacknowledged) => void = () => {};
      const stillOut = client
        .fetchQuery({
          queryKey: key,
          queryFn: () =>
            new Promise<typeof unacknowledged>((resolve) => {
              answer = resolve;
            }),
        })
        .catch(() => undefined);
      if (batchWroteMeanwhile) client.setQueryData(key, { ...unacknowledged, requestSeq: 5 });
      // 請求真的還在途中（沒送出的話下面的斷言跟中止、先後都無關）
      expect(client.isFetching({ queryKey: key, exact: true })).toBe(1);
      const { result } = renderHook(() => useDashboard(), {
        wrapper: ({ children }: { children: ReactNode }) =>
          createElement(QueryClientProvider, { client }, children),
      });
      await waitFor(() => expect(result.current.load.ready).toBe(true));

      await act(async () => {
        await result.current.acknowledgeSignal(1, LISTED_AT);
      });
      await act(async () => {
        answer({ ...unacknowledged, requestSeq: 2 });
        await stillOut;
      });

      // 回到追蹤清單時卡片用的判斷（正式 staleTime 5 分鐘）：要算過期才會重讀
      const cardQuery = client.getQueryCache().find({ queryKey: key, exact: true });
      expect(cardQuery?.isStaleByTime(5 * 60 * 1000)).toBe(true);
    }
  );

  it("acknowledgeSignal 失敗時不吞錯：顯示錯誤 toast 且不 throw", async () => {
    vi.mocked(apiClient.acknowledgeSignal).mockRejectedValue(new Error("fail"));

    const { result } = renderHook(() => useDashboard(), { wrapper: createWrapper() });

    await waitFor(() => {
      expect(result.current.load.ready).toBe(true);
    });

    await act(async () => {
      await result.current.acknowledgeSignal(1, LISTED_AT);
    });

    // 失敗必須讓使用者知道（打勾看起來成功、下次整理又冒回來 = 說謊）
    expect(showToastMock).toHaveBeenCalledWith("error", expect.any(String));
    expect(result.current.earlySignals).toHaveLength(1);
  });

  it.each([
    [
      "says it was not acknowledged, in the user's words",
      () => new ApiError(500, "Internal server error"),
      "error",
      () => `${en.dashboard.signals.acknowledgeFailed.notDone} ${en.failure.retry}`,
    ],
    [
      "says it is unclear whether it was acknowledged when there was no response, as a warning",
      () => new ApiError(0, API_ERROR_MESSAGES.TIMED_OUT),
      "warning",
      () => en.dashboard.signals.acknowledgeFailed.timedOut,
    ],
    [
      "says a signal that is no longer there is gone, as info",
      () => new ApiError(404, "Signal not found"),
      "info",
      () => en.dashboard.signals.alreadyGone,
    ],
  ] as const)(
    "acknowledgeSignal %s, and reads the signals again",
    async (_what, error, type, message) => {
      vi.mocked(apiClient.acknowledgeSignal).mockRejectedValue(error());
      const client = createTestQueryClient();
      const invalidate = vi.spyOn(client, "invalidateQueries");
      const { result } = renderHook(() => useDashboard(), {
        wrapper: ({ children }: { children: ReactNode }) =>
          createElement(QueryClientProvider, { client }, children),
      });
      await waitFor(() => expect(result.current.load.ready).toBe(true));

      await act(async () => {
        await result.current.acknowledgeSignal(1, LISTED_AT);
      });

      expect(showToastMock).toHaveBeenCalledWith(type, message());
      // 只說一句：404 說了「已經不在」又接著說「沒有確認」的話，兩句互相矛盾
      expect(showToastMock).toHaveBeenCalledTimes(1);
      expect(showToastMock).not.toHaveBeenCalledWith(expect.anything(), "Internal server error");
      // 失敗也重讀：可能已經寫了（逾時）、或訊號已經不在（404）。追蹤清單卡片自己快取的那份也要標過期
      const invalidated = (key: readonly unknown[]) =>
        invalidate.mock.calls.some(
          (call) => JSON.stringify(call[0]?.queryKey) === JSON.stringify(key)
        );
      expect(invalidated(queryKeys.signals.all)).toBe(true);
      expect(invalidated(queryKeys.repoCard.allSignals())).toBe(true);
    }
  );

  it.each([
    ["keeps reading the signals for a while after acknowledging got no response", true],
    ["does not keep reading the signals after acknowledging failed outright", false],
  ] as const)("%s", async (_what, timedOut) => {
    // 說明寫「訊號接下來幾分鐘會自己更新」：伺服器可能晚一點才做完，要真的定期重讀。
    // 確定沒做成的失敗（伺服器錯誤）重讀一次就夠，不用每 30 秒再讀
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      vi.mocked(apiClient.acknowledgeSignal).mockRejectedValue(
        timedOut
          ? new ApiError(0, API_ERROR_MESSAGES.TIMED_OUT)
          : new ApiError(500, "Internal server error")
      );
      const client = createTestQueryClient();
      const invalidate = vi.spyOn(client, "invalidateQueries");
      const signalRereads = () =>
        invalidate.mock.calls.filter(
          (call) => JSON.stringify(call[0]?.queryKey) === JSON.stringify(queryKeys.signals.all)
        ).length;
      const { result } = renderHook(() => useDashboard(), {
        wrapper: ({ children }: { children: ReactNode }) =>
          createElement(QueryClientProvider, { client }, children),
      });
      await waitFor(() => expect(result.current.load.ready).toBe(true));
      await act(async () => {
        await result.current.acknowledgeSignal(1, LISTED_AT);
      });
      const before = signalRereads();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(BATCH_ADD_FOLLOWUP_INTERVAL_MS);
      });

      if (timedOut) expect(signalRereads()).toBeGreaterThan(before);
      else expect(signalRereads()).toBe(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refresh invalidates all queries", async () => {
    const { result } = renderHook(() => useDashboard(), { wrapper: createWrapper() });

    await waitFor(() => {
      expect(result.current.load.ready).toBe(true);
    });

    vi.clearAllMocks();
    setupDefaultMocks();

    act(() => {
      result.current.refresh();
    });

    await waitFor(() => {
      expect(apiClient.getRepos).toHaveBeenCalled();
    });

    expect(apiClient.listTriggeredAlerts).toHaveBeenCalled();
    expect(apiClient.listEarlySignals).toHaveBeenCalled();
    expect(apiClient.getSignalSummary).toHaveBeenCalled();
    // rules() 掛在 alerts.all 底下——該被既有的 invalidate 呼叫覆蓋到，不需要另外加一行
    expect(apiClient.listAlertRules).toHaveBeenCalled();
    // 新鮮度標籤讀 diagnostics：它不在上面那幾棵底下，沒重讀的話抓取完成後還停在舊的時間
    await waitFor(() => {
      expect(apiClient.getDiagnostics).toHaveBeenCalled();
    });
  });

  describe("useDashboard 供應段一與段二", () => {
    it("回傳 movers：把 repos 原封不動交給 computeMovers", async () => {
      // 期望值直接用真正的 computeMovers 算：這條只驗 hook 有沒有把 repos 交給它（例如傳成空陣列時結果會不同），
      // 門檻與排序由 movers.test.ts 驗
      const repos = [
        makeRepo({ id: 1, stars: 1100, stars_delta_1d: 100, stars_delta_7d: null }),
        makeRepo({
          id: 2,
          full_name: "vuejs/vue",
          stars: 500,
          stars_delta_1d: -50,
          stars_delta_7d: null,
        }),
      ];
      vi.mocked(apiClient.getRepos).mockResolvedValue({ repos, total: repos.length });

      const { result } = renderHook(() => useDashboard(), { wrapper: createWrapper() });
      await waitFor(() => {
        expect(result.current.load.ready).toBe(true);
      });

      expect(result.current.movers).toEqual(computeMovers(repos));
      // 順帶釘住這份 fixture 真的走到了「有資料」的分支，不是兩邊都回傳同一個空殼
      expect(result.current.movers.window).toBe(1);
      expect(result.current.movers.risers).toHaveLength(1);
    });

    it("hasAlertRules 反映是否真的有規則，而不是猜規則有沒有觸發過", async () => {
      vi.mocked(apiClient.listAlertRules).mockResolvedValue([]);
      const none = renderHook(() => useDashboard(), { wrapper: createWrapper() });
      await waitFor(() => {
        expect(none.result.current.load.ready).toBe(true);
      });
      expect(none.result.current.hasAlertRules).toBe(false);

      vi.mocked(apiClient.listAlertRules).mockResolvedValue([makeAlertRule()]);
      const some = renderHook(() => useDashboard(), { wrapper: createWrapper() });
      await waitFor(() => {
        expect(some.result.current.load.ready).toBe(true);
      });
      expect(some.result.current.hasAlertRules).toBe(true);
    });

    it("load 會等 alertRulesQuery 一起讀到才算 ready，不會提早在規則資料到之前開門", async () => {
      // hasAlertRules 沒有自己專屬的「已檢查」旗標，所以它的真實性完全靠 load（頁面的閘門）確實等到規則資料回來才放行頁面。
      // 用手動控制的 promise 卡住 listAlertRules，其餘 4 個 query 照常秒 resolve——
      // 這樣才能製造出「只剩規則還沒回來」的時刻，而不是靠 mock 秒解的巧合時序。
      let resolveRules: (rules: apiClient.AlertRule[]) => void = () => {};
      vi.mocked(apiClient.listAlertRules).mockReturnValue(
        new Promise((resolve) => {
          resolveRules = resolve;
        })
      );

      const { result } = renderHook(() => useDashboard(), { wrapper: createWrapper() });

      // 等其餘 4 個 query 都確實解完（各自對應一個能觀察到的欄位），
      // 此時如果 load 沒有把 alertRulesQuery 併進去，就會提早變成 ready。
      await waitFor(() => {
        expect(result.current.stats.totalRepos).toBe(1);
        expect(result.current.stats.activeAlerts).toBe(1);
        expect(result.current.earlySignals).toHaveLength(1);
        expect(result.current.signalSummary).not.toBeNull();
      });
      expect(result.current.load.ready).toBe(false);

      await act(async () => {
        resolveRules([]);
      });

      await waitFor(() => {
        expect(result.current.load.ready).toBe(true);
      });
      expect(result.current.hasAlertRules).toBe(false);
    });
  });

  it("reports the fetch status as unavailable when diagnostics fail, without pretending the backend never fetched", async () => {
    vi.mocked(apiClient.getDiagnostics).mockRejectedValue(new Error("500"));
    const { result } = renderHook(() => useDashboard(), { wrapper: createWrapper() });
    await waitFor(() => expect(result.current.fetchStatusLoad.failed).toBe(true));
    expect(result.current.fetchStatusLoad.ready).toBe(false);
    expect(result.current.lastFetchAt).toBeNull();
  });

  it("keeps the fetch status failed while it is being read again", async () => {
    // 第一次就讀不到 diagnostics、之後重讀（按 ↻ 也會）：React Query 一重讀就清掉 error，只看 isError 的話，
    // 標籤會從「無法確認」換成「正在確認」
    vi.mocked(apiClient.getDiagnostics).mockRejectedValue(new Error("500"));
    const { result } = renderHook(() => useDashboard(), { wrapper: createWrapper() });
    await waitFor(() => expect(result.current.fetchStatusLoad.failed).toBe(true));
    vi.mocked(apiClient.getDiagnostics).mockReturnValue(new Promise(() => {}) as never);

    act(() => result.current.fetchStatusLoad.retry());

    await waitFor(() => expect(result.current.fetchStatusLoad.inProgress).toBe(true));
    expect(result.current.fetchStatusLoad.failed).toBe(true);
  });

  describe("後端正在抓取時讀不到狀態", () => {
    const status = (fetch_in_progress: boolean) =>
      ({ last_fetch_success: "2026-09-05T00:19:00Z", fetch_in_progress }) as never;

    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
      onlineManager.setOnline(true);
    });

    /** 讓下一次輪詢（抓取中每 3 秒一次）送出並回來 */
    const nextPoll = () => act(() => vi.advanceTimersByTimeAsync(3_100));

    it("stops saying a fetch is running, keeps checking, and tells the last reading apart", async () => {
      // 抓取中之後每次都讀不到：還說抓取中的話，畫面停在那裡、重新整理鈕一直不能按
      vi.mocked(apiClient.getDiagnostics).mockResolvedValue(status(true));
      const { result } = renderHook(() => useDashboard(), { wrapper: createWrapper() });
      await nextPoll();
      expect(result.current.isFetchInProgress).toBe(true);
      expect(result.current.lastReadFetchInProgress).toBe(true);

      vi.mocked(apiClient.getDiagnostics).mockRejectedValue(new Error("500"));
      await nextPoll();
      expect(result.current.fetchStatusLoad.failed).toBe(true);
      expect(result.current.isFetchInProgress).toBe(false);
      // 沒讀到它變 false：摘要靠這個值的 true → false 判斷抓完，讀不到時不能當成抓完
      expect(result.current.lastReadFetchInProgress).toBe(true);

      const before = vi.mocked(apiClient.getDiagnostics).mock.calls.length;
      await nextPoll();
      expect(vi.mocked(apiClient.getDiagnostics).mock.calls.length).toBeGreaterThan(before);

      vi.mocked(apiClient.getDiagnostics).mockResolvedValue(status(true));
      await nextPoll();
      expect(result.current.isFetchInProgress).toBe(true);

      vi.mocked(apiClient.getDiagnostics).mockResolvedValue(status(false));
      await nextPoll();
      expect(result.current.isFetchInProgress).toBe(false);
      expect(result.current.lastReadFetchInProgress).toBe(false);
    });

    it("stops saying a fetch is running while the data engine can't be reached", async () => {
      // 連不上資料引擎時讀取是暫停的、不算失敗
      vi.mocked(apiClient.getDiagnostics).mockResolvedValue(status(true));
      const { result } = renderHook(() => useDashboard(), { wrapper: createWrapper() });
      await nextPoll();
      expect(result.current.isFetchInProgress).toBe(true);

      act(() => onlineManager.setOnline(false));
      await nextPoll();

      expect(result.current.fetchStatusLoad.failed).toBe(false);
      expect(result.current.isFetchInProgress).toBe(false);
      expect(result.current.lastReadFetchInProgress).toBe(true);
    });
  });

  it("exposes the backend's last fetch time when diagnostics succeed", async () => {
    vi.mocked(apiClient.getDiagnostics).mockResolvedValue({
      last_fetch_success: "2026-09-05T00:19:00Z",
      fetch_in_progress: false,
    } as never);
    const { result } = renderHook(() => useDashboard(), { wrapper: createWrapper() });
    await waitFor(() => expect(result.current.lastFetchAt).toBe("2026-09-05T00:19:00Z"));
    expect(result.current.fetchStatusLoad.ready).toBe(true);
    expect(result.current.fetchStatusLoad.failed).toBe(false);
  });
});
