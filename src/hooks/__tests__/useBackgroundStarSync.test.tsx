/**
 * 背景的星標同步、抓取、HN 與新版本的檢查、訊號偵測、快照清理都不會通知前端：只能定期看同步狀態裡的五個時間
 * （最後同步、最新快照、最新情境訊號、偵測完成、快照清理；各為什麼要看，見 hook 的 lastChange），
 * 有一個變了就重取追蹤名單（連帶重讀哪些見 invalidateTrackedRepos）與儀表板。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { ReactNode } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useBackgroundStarSync } from "../useBackgroundStarSync";
import { getSyncStatus } from "../../api/client";
import { queryKeys } from "../../lib/react-query";

vi.mock("../../api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../api/client")>()),
  getSyncStatus: vi.fn(),
}));

function renderWatcher(enabled = true) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  // 代表追蹤名單的快取：被標成過期＝watcher 要求重取了
  client.setQueryData(queryKeys.repos.lists(), []);
  // 儀表板的新鮮度標籤讀的那份
  client.setQueryData(queryKeys.connection.diagnostics(), {});
  // 儀表板的週摘要：也是從快照算的
  client.setQueryData(queryKeys.dashboard.weeklySummary(), {});
  // 儀表板的訊號區塊：沒有訊號時說檢查過了沒
  client.setQueryData(queryKeys.signals.summary(), {});
  // 也從快照算：展開的星數圖表、比較頁的圖表、趨勢列表、回填狀態、探索頁的推薦
  const snapshotDerived = [
    queryKeys.starsChart.data(1, "30d"),
    queryKeys.comparison.chart([1, 2], "30d", true),
    queryKeys.trends.list({ sortBy: "velocity", language: "", minStars: null }),
    queryKeys.backfill.status(1),
    queryKeys.recommendations.personalized(10),
  ];
  for (const key of snapshotDerived) client.setQueryData(key, []);
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const hook = renderHook(() => useBackgroundStarSync(enabled), { wrapper });
  const reposInvalidated = () => client.getQueryState(queryKeys.repos.lists())?.isInvalidated;
  const diagnosticsInvalidated = () =>
    client.getQueryState(queryKeys.connection.diagnostics())?.isInvalidated;
  const dashboardInvalidated = () =>
    client.getQueryState(queryKeys.dashboard.weeklySummary())?.isInvalidated;
  const snapshotDerivedInvalidated = () =>
    snapshotDerived.map((key) => client.getQueryState(key)?.isInvalidated);
  const signalSummaryInvalidated = () =>
    client.getQueryState(queryKeys.signals.summary())?.isInvalidated;
  return {
    client,
    hook,
    reposInvalidated,
    diagnosticsInvalidated,
    dashboardInvalidated,
    snapshotDerivedInvalidated,
    signalSummaryInvalidated,
  };
}

const status = (
  last_sync_at: string | null,
  last_snapshot_at: string | null = null,
  last_context_signal_at: string | null = null,
  last_signal_detection_at: string | null = null,
  last_snapshot_cleanup_at: string | null = null
) => ({
  last_sync_at,
  running: false,
  last_snapshot_at,
  last_context_signal_at,
  last_signal_detection_at,
  last_triggered_alert_at: null,
  last_snapshot_cleanup_at,
  pending_local_only: [],
  name_held: [],
  name_held_by_deleted: [],
});
const settle = () => act(() => new Promise<void>((r) => setTimeout(r, 20)));

describe("useBackgroundStarSync", () => {
  beforeEach(() => {
    vi.mocked(getSyncStatus).mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("takes the first reading as the baseline without reloading anything", async () => {
    vi.mocked(getSyncStatus).mockResolvedValue(status("2026-09-29T10:00:00Z"));
    const { reposInvalidated } = renderWatcher();

    await waitFor(() => expect(getSyncStatus).toHaveBeenCalledTimes(1));
    await settle();

    expect(reposInvalidated()).toBe(false);
  });

  it("reloads the tracked repos when a sync finished in the background", async () => {
    vi.mocked(getSyncStatus)
      .mockResolvedValueOnce(status("2026-09-29T10:00:00Z"))
      .mockResolvedValueOnce(status("2026-09-29T11:00:00Z"));
    const { client, reposInvalidated } = renderWatcher();
    await waitFor(() => expect(getSyncStatus).toHaveBeenCalledTimes(1));
    await settle();

    await act(() => client.refetchQueries({ queryKey: queryKeys.repos.syncStatus() }));

    await waitFor(() => expect(reposInvalidated()).toBe(true));
  });

  it("reloads the tracked repos and the fetch time when a background fetch wrote new data", async () => {
    // 排程與 launchd 收集器的抓取不會通知前端：沒有同步、只有抓取時，最後同步時間不會變
    vi.mocked(getSyncStatus)
      .mockResolvedValueOnce(status("2026-09-29T10:00:00Z", "2026-11-26T03:00:00+00:00"))
      .mockResolvedValueOnce(status("2026-09-29T10:00:00Z", "2026-11-26T03:30:00+00:00"));
    const {
      client,
      reposInvalidated,
      diagnosticsInvalidated,
      dashboardInvalidated,
      snapshotDerivedInvalidated,
    } = renderWatcher();
    await waitFor(() => expect(getSyncStatus).toHaveBeenCalledTimes(1));
    await settle();
    expect(reposInvalidated()).toBe(false);
    expect(diagnosticsInvalidated()).toBe(false);
    expect(dashboardInvalidated()).toBe(false);
    expect(snapshotDerivedInvalidated()).toEqual([false, false, false, false, false]);

    await act(() => client.refetchQueries({ queryKey: queryKeys.repos.syncStatus() }));

    await waitFor(() => expect(reposInvalidated()).toBe(true));
    expect(diagnosticsInvalidated()).toBe(true);
    // 週摘要與每日 star 也從快照算（dashboard 底下）
    expect(dashboardInvalidated()).toBe(true);
    // 從快照算的這幾種也都標過期（含推薦）；畫面上的會重讀，見 react-query.test 的 restarts … first request
    expect(snapshotDerivedInvalidated()).toEqual([true, true, true, true, true]);
  });

  it("reloads the weekly summary and the tracked repos when only HN or releases were written", async () => {
    // HN 與新版本由另外的排程寫：快照時間與同步時間都沒變，近 7 天摘要與卡片的情境徽章要靠這個時間
    vi.mocked(getSyncStatus)
      .mockResolvedValueOnce(
        status("2026-09-29T10:00:00Z", "2026-11-26T03:00:00+00:00", "2026-11-26T03:05:00+00:00")
      )
      .mockResolvedValueOnce(
        status("2026-09-29T10:00:00Z", "2026-11-26T03:00:00+00:00", "2026-11-26T03:35:00+00:00")
      );
    const { client, reposInvalidated, dashboardInvalidated } = renderWatcher();
    await waitFor(() => expect(getSyncStatus).toHaveBeenCalledTimes(1));
    await settle();
    expect(dashboardInvalidated()).toBe(false);

    await act(() => client.refetchQueries({ queryKey: queryKeys.repos.syncStatus() }));

    await waitFor(() => expect(dashboardInvalidated()).toBe(true));
    // 追蹤清單重讀過，卡片的情境徽章才會重抓（見 useWindowedBatchRepoData 的 dataVersion）
    expect(reposInvalidated()).toBe(true);
  });

  it("reloads the signal summary when only signal detection finished", async () => {
    // 一輪抓取裡每個 repo 都剛抓過（30 分鐘內）時快照時間不變，只有偵測做完：
    // 不重讀的話，儀表板的訊號區塊停在「還沒檢查過」，要等重新掛載、或下一輪有寫快照的抓取
    const at = (detection: string | null) =>
      status("2026-09-29T10:00:00Z", "2026-11-26T03:00:00+00:00", null, detection);
    vi.mocked(getSyncStatus)
      .mockResolvedValueOnce(at(null))
      .mockResolvedValueOnce(at("2026-11-26T03:30:00+00:00"));
    const { client, signalSummaryInvalidated } = renderWatcher();
    await waitFor(() => expect(getSyncStatus).toHaveBeenCalledTimes(1));
    await settle();
    expect(signalSummaryInvalidated()).toBe(false);

    await act(() => client.refetchQueries({ queryKey: queryKeys.repos.syncStatus() }));

    await waitFor(() => expect(signalSummaryInvalidated()).toBe(true));
  });

  it("reloads what is drawn from snapshots when the daily cleanup deleted old ones", async () => {
    // 清理只刪超過保留天數的舊快照，最新快照的寫入時間不變：範圍比保留天數長的圖表與回填的「已有歷史資料 (N 天)」
    // 不重讀的話留著剛刪掉的那幾天
    const at = (cleanup: string | null) =>
      status("2026-09-29T10:00:00Z", "2026-11-26T03:00:00+00:00", null, null, cleanup);
    vi.mocked(getSyncStatus)
      .mockResolvedValueOnce(at(null))
      .mockResolvedValueOnce(at("2026-11-26T04:00:00+00:00"));
    const { client, snapshotDerivedInvalidated } = renderWatcher();
    await waitFor(() => expect(getSyncStatus).toHaveBeenCalledTimes(1));
    await settle();
    expect(snapshotDerivedInvalidated()).toEqual([false, false, false, false, false]);

    await act(() => client.refetchQueries({ queryKey: queryKeys.repos.syncStatus() }));

    await waitFor(() =>
      expect(snapshotDerivedInvalidated()).toEqual([true, true, true, true, true])
    );
  });

  it("does not keep reading its own status again while a background fetch is still writing", async () => {
    // 收集器每寫完一個 repo，最新快照時間就往前走：重取追蹤名單時連同步狀態一起重讀的話（key 在 repos 底下），
    // 每次都讀到新值、又觸發一次，一路連到寫完為止
    let tick = 0;
    vi.mocked(getSyncStatus).mockImplementation(() => {
      tick += 1;
      return Promise.resolve(
        status("2026-09-29T10:00:00Z", `2026-11-26T03:00:${String(tick).padStart(2, "0")}+00:00`)
      );
    });
    const { client, reposInvalidated } = renderWatcher();
    await waitFor(() => expect(getSyncStatus).toHaveBeenCalledTimes(1));
    await settle();

    await act(() => client.refetchQueries({ queryKey: queryKeys.repos.syncStatus() }));
    await waitFor(() => expect(reposInvalidated()).toBe(true));
    await act(() => new Promise<void>((r) => setTimeout(r, 100)));

    // 第一次讀到＋明確重讀一次，沒有自己再讀；寫入期間的最後一個值由下一輪（一分鐘後）接到
    expect(getSyncStatus).toHaveBeenCalledTimes(2);
  });

  it("treats the very first sync after install as a change", async () => {
    // 從沒同步過（null）到有值，同樣是剛完成一次同步
    vi.mocked(getSyncStatus)
      .mockResolvedValueOnce(status(null))
      .mockResolvedValueOnce(status("2026-09-29T10:00:00Z"));
    const { client, reposInvalidated } = renderWatcher();
    await waitFor(() => expect(getSyncStatus).toHaveBeenCalledTimes(1));
    await settle();
    expect(reposInvalidated()).toBe(false);

    await act(() => client.refetchQueries({ queryKey: queryKeys.repos.syncStatus() }));

    await waitFor(() => expect(reposInvalidated()).toBe(true));
  });

  it("does not reload again when a later reading has not changed", async () => {
    // 之後的輪詢、或別處的重讀（例如刪除分類之後的 invalidateTrackedRepos）讀到同一個值，不能再觸發
    vi.mocked(getSyncStatus)
      .mockResolvedValueOnce(status("2026-09-29T10:00:00Z"))
      .mockResolvedValueOnce(status("2026-09-29T11:00:00Z"))
      .mockResolvedValue(status("2026-09-29T11:00:00Z"));
    const { client, reposInvalidated } = renderWatcher();
    await waitFor(() => expect(getSyncStatus).toHaveBeenCalledTimes(1));
    await settle();
    await act(() => client.refetchQueries({ queryKey: queryKeys.repos.syncStatus() }));
    await waitFor(() => expect(reposInvalidated()).toBe(true));
    await settle();
    client.setQueryData(queryKeys.repos.lists(), []);

    await act(() => client.refetchQueries({ queryKey: queryKeys.repos.syncStatus() }));
    await settle();

    expect(reposInvalidated()).toBe(false);
  });

  it("does not count the same reading after Reset All Data cleared the cache", async () => {
    // 重設所有資料時查詢會退回沒有資料、再讀回同一個時間（後端重設不清最後同步時間），那不是新的同步。
    // 真的重設還會刪光快照，快照時間從有變成沒有，算一次變化（重讀的都是重設之後送的請求，無害，見 hook 裡的說明）
    vi.mocked(getSyncStatus).mockResolvedValue(status("2026-09-29T10:00:00Z"));
    const { client, reposInvalidated } = renderWatcher();
    await waitFor(() => expect(getSyncStatus).toHaveBeenCalledTimes(1));
    await settle();

    let answerAgain: () => void = () => {};
    vi.mocked(getSyncStatus).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answerAgain = () => resolve(status("2026-09-29T10:00:00Z"));
        })
    );
    // 跟 DataManagementSection 清快取的兩步一樣：沒有元件在用的移除，在用的退回沒有資料、接著重讀
    act(() => {
      client.removeQueries({ predicate: (query) => query.getObserversCount() === 0 });
      void client.resetQueries({ predicate: (query) => query.getObserversCount() > 0 });
    });
    client.setQueryData(queryKeys.repos.lists(), []);
    // 停在「沒有資料」夠久，hook 才會真的用 undefined 畫過一次
    await settle();
    expect(client.getQueryData(queryKeys.repos.syncStatus())).toBeUndefined();
    await act(async () => answerAgain());
    await settle();

    expect(client.getQueryData(queryKeys.repos.syncStatus())).toBeDefined();
    expect(reposInvalidated()).toBe(false);
  });

  it("checks again every minute", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.mocked(getSyncStatus).mockResolvedValue(status("2026-09-29T10:00:00Z"));
    renderWatcher();
    await waitFor(() => expect(getSyncStatus).toHaveBeenCalledTimes(1));

    await act(() => vi.advanceTimersByTimeAsync(59_000));
    expect(getSyncStatus).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(2_000));

    await waitFor(() => expect(getSyncStatus).toHaveBeenCalledTimes(2));
  });

  it("stays quiet while the sidecar is not connected", async () => {
    vi.mocked(getSyncStatus).mockResolvedValue(status("2026-09-29T10:00:00Z"));
    renderWatcher(false);
    await settle();

    expect(getSyncStatus).not.toHaveBeenCalled();
  });
});
