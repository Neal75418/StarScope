import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { resolveStartupPage, useStartupPage } from "../useStartupPage";
import { useDigest } from "../useDigest";
import { getDigest } from "../../api/client";
import { queryClient, queryKeys } from "../../lib/react-query";
import { STARTUP_GRACE_MS } from "../../api/sidecarConnection";

vi.mock("../../api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../api/client")>()),
  getDigest: vi.fn(),
  markDigestSeen: vi.fn(async (cursor: unknown) => cursor),
}));
// hook 看的是 AppStatusProvider 啟動的連線狀態；這裡直接當作已經連上
vi.mock("../../api/sidecarConnection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../api/sidecarConnection")>()),
  getSidecarPhase: vi.fn(() => "up"),
}));
import type { DigestResponse } from "../../api/client";

const repo = { id: 1, full_name: "o/r", url: "https://github.com/o/r" };
const withTier = (tier: "highlight" | "other"): DigestResponse => ({
  items: [
    {
      key: "release:1",
      tier,
      kind: "release",
      repo,
      occurred_at: "2026-09-25T00:00:00+00:00",
      url: null,
      title: "v1",
      tags: [],
    },
  ],
  other_total: tier === "other" ? 1 : 0,
  cursor: { context_signal_id: 1, early_signal_id: 0, triggered_alert_id: 0 },
  last_seen_at: null,
});

const up = async () => true;

describe("resolveStartupPage", () => {
  it("opens the dashboard when there are highlights", async () => {
    const page = await resolveStartupPage("watchlist", {
      fetchDigest: async () => withTier("highlight"),
      sidecarReachable: up,
    });
    expect(page).toBe("dashboard");
  });

  it("keeps the last page when there are only other updates", async () => {
    const page = await resolveStartupPage("watchlist", {
      fetchDigest: async () => withTier("other"),
      sidecarReachable: up,
    });
    expect(page).toBe("watchlist");
  });

  it("keeps the last page when the digest fails", async () => {
    const page = await resolveStartupPage("trends", {
      fetchDigest: async () => {
        throw new Error("down");
      },
      sidecarReachable: up,
    });
    expect(page).toBe("trends");
  });

  it("keeps the last page when the digest takes longer than the timeout", async () => {
    vi.useFakeTimers();
    const pending = resolveStartupPage(
      "compare",
      { fetchDigest: () => new Promise(() => {}), sidecarReachable: up },
      { answerTimeoutMs: 1000 }
    );
    await vi.advanceTimersByTimeAsync(1000);
    expect(await pending).toBe("compare");
    vi.useRealTimers();
  });

  it("waits for a sidecar that is still starting before giving the digest its second", async () => {
    // 發行版的 sidecar 啟動可能比 1 秒久（見 STARTUP_GRACE_MS）：一開始就計 1 秒的話，那時等不到 digest，功能安靜地失效
    vi.useFakeTimers();
    let probes = 0;
    const fetchDigest = vi.fn(async () => withTier("highlight"));
    const pending = resolveStartupPage(
      "watchlist",
      { fetchDigest, sidecarReachable: async () => ++probes > 3 },
      { retryDelayMs: 500, sidecarWaitMs: 30_000 }
    );
    await vi.advanceTimersByTimeAsync(1500);
    expect(await pending).toBe("dashboard");
    expect(fetchDigest).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it("gives up on a sidecar that never comes up and keeps the last page", async () => {
    vi.useFakeTimers();
    const fetchDigest = vi.fn(async () => withTier("highlight"));
    const pending = resolveStartupPage(
      "settings",
      { fetchDigest, sidecarReachable: async () => false },
      { retryDelayMs: 500, sidecarWaitMs: 5_000 }
    );
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await pending).toBe("settings");
    expect(fetchDigest).not.toHaveBeenCalled();
    vi.useRealTimers();
  });
});

describe("resolveStartupPage default wait", () => {
  it("waits for the sidecar as long as the startup window, not less", async () => {
    // 等 sidecar 的上限比啟動時間短的話，過了上限才連上的人就不看 digest、錯過「有重點就落在 Dashboard」
    vi.useFakeTimers();
    try {
      let settled = false;
      void resolveStartupPage("watchlist", {
        fetchDigest: async () => withTier("highlight"),
        sidecarReachable: async () => false,
      }).then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(STARTUP_GRACE_MS - 2_000);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(settled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("useStartupPage", () => {
  beforeEach(() => {
    queryClient.clear();
    vi.mocked(getDigest).mockReset();
  });

  it("saved dashboard needs no decision and does not wait for the digest", () => {
    const { result } = renderHook(() => useStartupPage("dashboard"));
    expect(result.current).toBe("dashboard");
    expect(getDigest).not.toHaveBeenCalled();
  });

  it("another saved page waits (null) and then follows the digest", async () => {
    vi.mocked(getDigest).mockResolvedValue(withTier("highlight"));

    const { result } = renderHook(() => useStartupPage("watchlist"));

    expect(result.current).toBeNull();
    await waitFor(() => expect(result.current).toBe("dashboard"));
  });

  it("leaves the fetched batch in the cache for the dashboard to reuse", async () => {
    vi.mocked(getDigest).mockResolvedValue(withTier("other"));

    const { result } = renderHook(() => useStartupPage("trends"));

    await waitFor(() => expect(result.current).toBe("trends"));
    expect(queryClient.getQueryData(["digest", "session"])).toEqual(withTier("other"));
  });

  it("remembers what had been written when it read, so the dashboard adds nothing when nothing came after", async () => {
    // 沒記到的話儀表板不知道這段期間有沒有寫入，會多讀一次
    vi.mocked(getDigest).mockResolvedValue(withTier("other"));
    queryClient.setQueryData(queryKeys.repos.syncStatus(), {
      last_sync_at: null,
      running: false,
      last_snapshot_at: "2026-11-27T01:00:00+00:00",
      last_context_signal_at: "2026-11-27T01:05:00+00:00",
      last_signal_detection_at: null,
      last_triggered_alert_at: null,
      last_snapshot_cleanup_at: null,
    });
    const startup = renderHook(() => useStartupPage("trends"));
    await waitFor(() => expect(startup.result.current).toBe("trends"));

    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const dashboard = renderHook(
      () => useDigest({ isFetchInProgress: false, canMarkSeen: false }),
      { wrapper }
    );
    await waitFor(() => expect(dashboard.result.current.digest).toBeDefined());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(getDigest).toHaveBeenCalledTimes(1);
  });

  it("remembers what had been written when it read, so the dashboard adds what came after", async () => {
    // 啟動時沒有重點、落在別頁；啟動時的抓取接著寫入新版本，之後才切到儀表板：要補上這段期間的
    const synced = (last_context_signal_at: string | null) => ({
      last_sync_at: null,
      running: false,
      last_snapshot_at: "2026-11-26T03:00:00+00:00",
      last_context_signal_at,
      last_signal_detection_at: null,
      last_triggered_alert_at: null,
      last_snapshot_cleanup_at: null,
    });
    vi.mocked(getDigest)
      .mockResolvedValueOnce(withTier("other"))
      .mockResolvedValueOnce({
        ...withTier("highlight"),
        items: [{ ...withTier("highlight").items[0], key: "release:2" }],
      });
    queryClient.setQueryData(queryKeys.repos.syncStatus(), synced("2026-11-26T03:05:00+00:00"));
    const startup = renderHook(() => useStartupPage("trends"));
    await waitFor(() => expect(startup.result.current).toBe("trends"));

    queryClient.setQueryData(queryKeys.repos.syncStatus(), synced("2026-11-26T03:10:00+00:00"));
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const dashboard = renderHook(
      () => useDigest({ isFetchInProgress: false, canMarkSeen: false }),
      { wrapper }
    );

    await waitFor(() => expect(dashboard.result.current.digest?.items).toHaveLength(2));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(getDigest).toHaveBeenCalledTimes(2);
  });
});
