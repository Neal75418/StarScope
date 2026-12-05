/**
 * 追蹤中的專案有幾個還沒檢查過：讀同步狀態裡的 unchecked_repos。前後端版本錯開時舊 sidecar 不回這個欄位，
 * 要當成「還不知道」（null），不能當成每個都檢查過——那樣畫面會說「沒有新版本／HN／訊號」。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ReactNode } from "react";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useUncheckedRepos } from "../useUncheckedRepos";
import { getSyncStatus } from "../../api/client";
import type { SyncStatus } from "../../api/types";
import { queryKeys } from "../../lib/react-query";

vi.mock("../../api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../api/client")>()),
  getSyncStatus: vi.fn(),
}));

const STATUS: SyncStatus = {
  last_sync_at: null,
  running: false,
  last_snapshot_at: null,
  last_context_signal_at: null,
  last_signal_detection_at: null,
  last_triggered_alert_at: null,
  last_snapshot_cleanup_at: null,
  unchecked_repos: { releases: 1, hn: 2, signals: 3, any: 3, tracked: 4 },
  pending_local_only: [],
  name_held: [],
  name_held_by_deleted: [],
};

function renderUnchecked() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return { client, ...renderHook(() => useUncheckedRepos(), { wrapper }) };
}

describe("useUncheckedRepos", () => {
  beforeEach(() => {
    vi.mocked(getSyncStatus).mockReset();
  });

  it("returns the counts from the sync status", async () => {
    vi.mocked(getSyncStatus).mockResolvedValue(STATUS);

    const { result } = renderUnchecked();

    await waitFor(() => expect(result.current).toEqual(STATUS.unchecked_repos));
  });

  it("is null, not all checked, when an older sidecar does not send the counts", async () => {
    const { unchecked_repos: _omitted, ...older } = STATUS;
    vi.mocked(getSyncStatus).mockResolvedValue(older);

    const { result, client } = renderUnchecked();

    await waitFor(() => expect(client.getQueryData(queryKeys.repos.syncStatus())).toEqual(older));
    expect(result.current).toBeNull();
  });

  it("is null while the sync status could not be read", async () => {
    vi.mocked(getSyncStatus).mockRejectedValue(new Error("boom"));

    const { result, client } = renderUnchecked();

    await waitFor(() =>
      expect(client.getQueryState(queryKeys.repos.syncStatus())?.status).toBe("error")
    );
    expect(result.current).toBeNull();
  });

  it("shares the sync status the background poll reads, so it follows each poll", async () => {
    vi.mocked(getSyncStatus).mockResolvedValue(STATUS);
    const { result, client } = renderUnchecked();
    await waitFor(() => expect(result.current).toEqual(STATUS.unchecked_repos));

    const later = { releases: 0, hn: 0, signals: 0, any: 0, tracked: 4 };
    client.setQueryData(queryKeys.repos.syncStatus(), { ...STATUS, unchecked_repos: later });

    await waitFor(() => expect(result.current).toEqual(later));
  });
});
