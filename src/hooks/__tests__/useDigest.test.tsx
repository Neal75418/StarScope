import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, waitFor, act } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { useDigest } from "../useDigest";
import { readDigest } from "../../lib/digestBaseline";
import { getDigest, markDigestSeen } from "../../api/client";
import type { DigestResponse, SyncStatus } from "../../api/client";
import { queryKeys } from "../../lib/react-query";

vi.mock("../../api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../api/client")>()),
  getDigest: vi.fn(),
  markDigestSeen: vi.fn(),
}));

const repo = { id: 1, full_name: "o/r", url: "https://github.com/o/r" };

function batch(key: string, cursorId: number): DigestResponse {
  return {
    items: [
      {
        key,
        tier: "highlight",
        kind: "release",
        repo,
        occurred_at: "2026-09-25T00:00:00+00:00",
        url: null,
        title: key,
        tags: ["security"],
      },
    ],
    other_total: 0,
    cursor: { context_signal_id: cursorId, early_signal_id: 0, triggered_alert_id: 0 },
    last_seen_at: "2026-09-22T00:00:00+00:00",
  };
}

function wrapper() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
}

describe("useDigest", () => {
  beforeEach(() => {
    vi.mocked(getDigest).mockReset();
    vi.mocked(markDigestSeen).mockReset();
    vi.mocked(markDigestSeen).mockImplementation(async (c) => c);
  });

  it("marks the batch it received as seen, exactly once", async () => {
    vi.mocked(getDigest).mockResolvedValue(batch("release:1", 1));

    const { result, rerender } = renderHook(
      () => useDigest({ isFetchInProgress: false, canMarkSeen: true }),
      {
        wrapper: wrapper(),
      }
    );

    await waitFor(() => expect(result.current.digest).toBeDefined());
    rerender();
    await waitFor(() => expect(markDigestSeen).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(markDigestSeen).toHaveBeenCalledTimes(1);
    expect(markDigestSeen).toHaveBeenCalledWith({
      context_signal_id: 1,
      early_signal_id: 0,
      triggered_alert_id: 0,
    });
  });

  it("in StrictMode, mounting with a batch already in the cache sends seen once", async () => {
    // StrictMode 只在掛上的那一刻把 effect 跑兩次：要掛上時快取裡就有這一批（從別頁回到儀表板），才測得到去重。
    // 用 reactStrictMode 選項（StrictMode 放在 wrapper 外、在 root）：<StrictMode> 寫在 wrapper 裡、跟 hook 同一次 commit
    // 掛上時，React 19 看不到它、effect 不會重跑（React 19.3＋RTL 16 實測）
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(queryKeys.digest.session(), batch("release:1", 1));

    renderHook(() => useDigest({ isFetchInProgress: false, canMarkSeen: true }), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={qc}>{children}</QueryClientProvider>
      ),
      reactStrictMode: true,
    });

    await waitFor(() => expect(markDigestSeen).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(markDigestSeen).toHaveBeenCalledTimes(1);
    expect(getDigest).not.toHaveBeenCalled();
  });

  it("does not mark anything seen until the panel is actually on screen", async () => {
    // Dashboard 在載入骨架、錯誤畫面、引導卡時不渲染面板，但 hook 必須無條件呼叫
    vi.mocked(getDigest).mockResolvedValue(batch("release:1", 1));

    const { result, rerender } = renderHook(
      ({ visible }: { visible: boolean }) =>
        useDigest({ isFetchInProgress: false, canMarkSeen: visible }),
      { wrapper: wrapper(), initialProps: { visible: false } }
    );
    await waitFor(() => expect(result.current.digest).toBeDefined());
    await new Promise((r) => setTimeout(r, 20));
    expect(markDigestSeen).not.toHaveBeenCalled();

    rerender({ visible: true });

    await waitFor(() => expect(markDigestSeen).toHaveBeenCalledTimes(1));
  });

  it("does not resend the same batch's cursor when the dashboard mounts again", async () => {
    // 換頁回來重新掛載時，快取裡那批的 cursor 若再 POST 一次，會把刪除後被壓低的游標
    // 再抬回去（clamp 後剛好等於新的最大 id），重用 id 的新列就被標成看過
    vi.mocked(getDigest).mockResolvedValue(batch("release:1", 1));
    const sharedWrapper = wrapper();

    const first = renderHook(() => useDigest({ isFetchInProgress: false, canMarkSeen: true }), {
      wrapper: sharedWrapper,
    });
    await waitFor(() => expect(markDigestSeen).toHaveBeenCalledTimes(1));
    first.unmount();

    renderHook(() => useDigest({ isFetchInProgress: false, canMarkSeen: true }), {
      wrapper: sharedWrapper,
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(markDigestSeen).toHaveBeenCalledTimes(1);
  });

  it("does not mark anything seen when loading fails", async () => {
    vi.mocked(getDigest).mockRejectedValue(new Error("500"));

    const { result } = renderHook(
      () => useDigest({ isFetchInProgress: false, canMarkSeen: true }),
      {
        wrapper: wrapper(),
      }
    );

    await waitFor(() => expect(result.current.load.failed).toBe(true));
    expect(markDigestSeen).not.toHaveBeenCalled();
  });

  // 第一次就讀不到、按重試：React Query 一重試就把 error 清掉，只看 isError 的話面板的說明與重試鈕在重試期間消失
  it("a failed first read stays failed while it is being retried", async () => {
    vi.mocked(getDigest)
      .mockRejectedValueOnce(new Error("offline"))
      .mockReturnValueOnce(new Promise<DigestResponse>(() => {}));

    const { result } = renderHook(
      () => useDigest({ isFetchInProgress: false, canMarkSeen: true }),
      {
        wrapper: wrapper(),
      }
    );
    await waitFor(() => expect(result.current.load.failed).toBe(true));

    act(() => result.current.load.retry());

    await waitFor(() => expect(result.current.load.inProgress).toBe(true));
    expect(result.current.load.failed).toBe(true);
    expect(result.current.load.ready).toBe(false);
  });

  it("appendNew keeps what is on screen and adds the newer items", async () => {
    vi.mocked(getDigest)
      .mockResolvedValueOnce(batch("release:1", 1))
      .mockResolvedValueOnce(batch("release:2", 2));

    const { result } = renderHook(
      () => useDigest({ isFetchInProgress: false, canMarkSeen: true }),
      {
        wrapper: wrapper(),
      }
    );
    await waitFor(() => expect(result.current.digest).toBeDefined());

    await act(() => result.current.appendNew());

    expect(result.current.digest?.items.map((i) => i.key).sort()).toEqual([
      "release:1",
      "release:2",
    ]);
    await waitFor(() =>
      expect(markDigestSeen).toHaveBeenLastCalledWith({
        context_signal_id: 2,
        early_signal_id: 0,
        triggered_alert_id: 0,
      })
    );
  });

  // 儀表板的 ↻ 比第一次讀摘要先完成時：附加的那批先寫進快取、送出 seen，第一次讀的結果回來把它蓋掉——
  // 伺服器游標已經推過那批，那些項目從此看不到
  it("an append that starts before the first read finishes keeps both batches", async () => {
    let answerFirst: (digest: DigestResponse) => void = () => {};
    vi.mocked(getDigest)
      .mockReturnValueOnce(
        new Promise<DigestResponse>((resolve) => {
          answerFirst = resolve;
        })
      )
      .mockResolvedValueOnce(batch("release:2", 2));

    const { result } = renderHook(
      () => useDigest({ isFetchInProgress: false, canMarkSeen: true }),
      {
        wrapper: wrapper(),
      }
    );
    await waitFor(() => expect(getDigest).toHaveBeenCalledTimes(1));

    let appended: Promise<void> = Promise.resolve();
    act(() => {
      appended = result.current.appendNew();
    });
    await act(async () => {
      answerFirst(batch("release:1", 1));
    });
    await act(() => appended);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(result.current.digest?.items.map((i) => i.key).sort()).toEqual([
      "release:1",
      "release:2",
    ]);
    expect(result.current.appendFailed).toBe(false);
  });

  it("an append whose first read fails leaves the error to the panel", async () => {
    // 第一次就讀不到：面板自己顯示讀不到與重試，不另外說附加失敗
    vi.mocked(getDigest).mockRejectedValue(new Error("offline"));

    const { result } = renderHook(
      () => useDigest({ isFetchInProgress: false, canMarkSeen: true }),
      {
        wrapper: wrapper(),
      }
    );
    await waitFor(() => expect(result.current.load.failed).toBe(true));

    await act(() => result.current.appendNew());
    // React Query 以 setTimeout 通知畫面：等一拍，快取若被寫進東西才看得到
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(result.current.appendFailed).toBe(false);
    expect(result.current.digest).toBeUndefined();
    expect(result.current.load.failed).toBe(true);
  });

  it("an append does not re-read a batch that is already on screen, even once it is marked stale", async () => {
    // 設定頁「清除快取」會把所有查詢標成過期：按 ↻ 時重讀摘要的話，只會回新項目，畫面上那批（已經送過 seen）被換掉
    vi.mocked(getDigest)
      .mockResolvedValueOnce(batch("release:1", 1))
      .mockResolvedValueOnce(batch("release:2", 2));
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { result } = renderHook(
      () => useDigest({ isFetchInProgress: false, canMarkSeen: true }),
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <QueryClientProvider client={qc}>{children}</QueryClientProvider>
        ),
      }
    );
    await waitFor(() => expect(result.current.digest).toBeDefined());
    await act(() => qc.invalidateQueries({ queryKey: ["digest"], refetchType: "none" }));

    await act(() => result.current.appendNew());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(getDigest).toHaveBeenCalledTimes(2);
    expect(result.current.digest?.items.map((i) => i.key).sort()).toEqual([
      "release:1",
      "release:2",
    ]);
  });

  it("a failed append keeps the batch and says so", async () => {
    vi.mocked(getDigest)
      .mockResolvedValueOnce(batch("release:1", 1))
      .mockRejectedValueOnce(new Error("offline"));

    const { result } = renderHook(
      () => useDigest({ isFetchInProgress: false, canMarkSeen: true }),
      {
        wrapper: wrapper(),
      }
    );
    await waitFor(() => expect(result.current.digest).toBeDefined());

    await act(() => result.current.appendNew());

    expect(result.current.digest?.items.map((i) => i.key)).toEqual(["release:1"]);
    expect(result.current.appendFailed).toBe(true);
  });

  it("appends automatically when a fetch finishes", async () => {
    vi.mocked(getDigest)
      .mockResolvedValueOnce(batch("release:1", 1))
      .mockResolvedValueOnce(batch("release:2", 2));

    const { result, rerender } = renderHook(
      ({ busy }: { busy: boolean }) => useDigest({ isFetchInProgress: busy, canMarkSeen: true }),
      { wrapper: wrapper(), initialProps: { busy: false } }
    );
    await waitFor(() => expect(result.current.digest).toBeDefined());

    rerender({ busy: true });
    rerender({ busy: false });

    await waitFor(() => expect(result.current.digest?.items).toHaveLength(2));
  });

  it("does not append on the first render just because the fetch flag starts false", async () => {
    vi.mocked(getDigest).mockResolvedValue(batch("release:1", 1));

    renderHook(() => useDigest({ isFetchInProgress: false, canMarkSeen: true }), {
      wrapper: wrapper(),
    });

    await waitFor(() => expect(getDigest).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(getDigest).toHaveBeenCalledTimes(1);
  });

  describe("HN 與新版本在背景寫入", () => {
    // HN 與新版本的排程不持有抓取的鎖：抓取結束（fetch_in_progress 轉 false）那一刻還沒寫進去
    const status = (last_context_signal_at: string | null): SyncStatus => ({
      last_sync_at: null,
      running: false,
      last_snapshot_at: null,
      last_context_signal_at,
      last_signal_detection_at: null,
      last_triggered_alert_at: null,
      last_snapshot_cleanup_at: null,
      pending_local_only: [],
      name_held: [],
      name_held_by_deleted: [],
    });

    function withClient() {
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const Wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={qc}>{children}</QueryClientProvider>
      );
      return { qc, Wrapper };
    }

    it("appends when the background check sees HN or releases written", async () => {
      vi.mocked(getDigest)
        .mockResolvedValueOnce(batch("release:1", 1))
        .mockResolvedValueOnce(batch("release:2", 2));
      const { qc, Wrapper } = withClient();
      qc.setQueryData(queryKeys.repos.syncStatus(), status("2026-11-26T03:05:00+00:00"));
      const { result } = renderHook(
        () => useDigest({ isFetchInProgress: false, canMarkSeen: true }),
        { wrapper: Wrapper }
      );
      await waitFor(() => expect(result.current.digest).toBeDefined());
      // 先讓它讀到一次沒有變化的：快照時間只比到掛上之後第一次讀成功為止，之後看的是情境訊號、偵測完成與最新警報的時間。
      // 這條驗情境訊號
      await act(async () => {
        qc.setQueryData(queryKeys.repos.syncStatus(), status("2026-11-26T03:05:00+00:00"));
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(getDigest).toHaveBeenCalledTimes(1);

      act(() => {
        qc.setQueryData(queryKeys.repos.syncStatus(), status("2026-11-26T03:35:00+00:00"));
      });

      await waitFor(() => expect(result.current.digest?.items).toHaveLength(2));
    });

    it("appends when the background check sees signal detection finish or a new alert triggered", async () => {
      // 收集器在另一個行程抓取、偵測、檢查警報，警報檢查也不持有抓取的鎖：抓取結束的轉換接不到，
      // 新的早期訊號與觸發的警報要靠偵測完成的時間、最新警報的觸發時間
      for (const field of ["last_signal_detection_at", "last_triggered_alert_at"] as const) {
        vi.mocked(getDigest)
          .mockReset()
          .mockResolvedValueOnce(batch("release:1", 1))
          .mockResolvedValueOnce(batch(`${field}:2`, 2));
        const { qc, Wrapper } = withClient();
        const at = (value: string): SyncStatus => ({
          ...status("2026-11-26T03:05:00+00:00"),
          [field]: value,
        });
        qc.setQueryData(queryKeys.repos.syncStatus(), at("2026-11-26T03:00:00+00:00"));
        const { result, unmount } = renderHook(
          () => useDigest({ isFetchInProgress: false, canMarkSeen: true }),
          { wrapper: Wrapper }
        );
        await waitFor(() => expect(result.current.digest).toBeDefined());
        await act(async () => {
          qc.setQueryData(queryKeys.repos.syncStatus(), at("2026-11-26T03:00:00+00:00"));
          await new Promise((r) => setTimeout(r, 20));
        });
        expect(getDigest).toHaveBeenCalledTimes(1);

        act(() => {
          qc.setQueryData(queryKeys.repos.syncStatus(), at("2026-11-26T03:30:00+00:00"));
        });

        await waitFor(() => expect(result.current.digest?.items).toHaveLength(2));
        unmount();
      }
    });

    it("appends once when no status was known at the read, then only when the context time changed", async () => {
      // 讀摘要時還不知道同步狀態：不知道這段期間有沒有寫入，第一次讀到時補一次（最多多補一次，不漏）
      vi.mocked(getDigest).mockResolvedValue(batch("release:1", 1));
      const { qc, Wrapper } = withClient();
      const { result } = renderHook(
        () => useDigest({ isFetchInProgress: false, canMarkSeen: true }),
        { wrapper: Wrapper }
      );
      await waitFor(() => expect(result.current.digest).toBeDefined());

      // 每次讀到都等通知送出再下一步：通知排在 setTimeout(0)，同一輪裡連寫兩次的話，送到時快取已經是最後一個值，
      // effect 看不到中間那個
      const reading = async (value: SyncStatus) => {
        await act(async () => {
          qc.setQueryData(queryKeys.repos.syncStatus(), value);
          await new Promise((r) => setTimeout(r, 20));
        });
      };

      // 背景偵測第一次讀到：讀摘要時還不知道，補一次
      await reading(status("2026-11-26T03:05:00+00:00"));
      expect(getDigest).toHaveBeenCalledTimes(2);
      // 之後每分鐘再讀到同一個值（新的物件、同一個時間）
      await reading(status("2026-11-26T03:05:00+00:00"));
      // 只有快照時間變了（抓取逐筆寫入中）：那由抓取結束的轉換接，不在這裡每分鐘多附加一次
      await reading({
        ...status("2026-11-26T03:05:00+00:00"),
        last_snapshot_at: "2026-11-26T03:06:00+00:00",
      });

      expect(getDigest).toHaveBeenCalledTimes(2);
    });
  });

  describe("離開儀表板期間的寫入", () => {
    // 「看過」的基準是讀到畫面上這份摘要時的同步狀態，跟著 QueryClient 走：Dashboard 卸載再掛上不歸零
    const status = (
      last_snapshot_at: string | null,
      last_context_signal_at: string | null
    ): SyncStatus => ({
      last_sync_at: null,
      running: false,
      last_snapshot_at,
      last_context_signal_at,
      last_signal_detection_at: null,
      last_triggered_alert_at: null,
      last_snapshot_cleanup_at: null,
      pending_local_only: [],
      name_held: [],
      name_held_by_deleted: [],
    });
    const settle = () =>
      act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });

    function withClient() {
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const Wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={qc}>{children}</QueryClientProvider>
      );
      return { qc, Wrapper };
    }

    async function visitDashboard(Wrapper: ({ children }: { children: ReactNode }) => ReactNode) {
      const view = renderHook(() => useDigest({ isFetchInProgress: false, canMarkSeen: true }), {
        wrapper: Wrapper,
      });
      await waitFor(() => expect(view.result.current.digest).toBeDefined());
      await settle();
      return view;
    }

    it("appends on coming back when HN or releases were written while away", async () => {
      vi.mocked(getDigest)
        .mockResolvedValueOnce(batch("release:1", 1))
        .mockResolvedValueOnce(batch("release:2", 2));
      const { qc, Wrapper } = withClient();
      qc.setQueryData(
        queryKeys.repos.syncStatus(),
        status("2026-11-26T03:00:00+00:00", "2026-11-26T03:05:00+00:00")
      );
      (await visitDashboard(Wrapper)).unmount();

      qc.setQueryData(
        queryKeys.repos.syncStatus(),
        status("2026-11-26T03:00:00+00:00", "2026-11-26T03:35:00+00:00")
      );
      const again = await visitDashboard(Wrapper);

      await waitFor(() => expect(again.result.current.digest?.items).toHaveLength(2));
      // 補過之後基準換成這次讀的時候：不會一直補下去
      await settle();
      expect(getDigest).toHaveBeenCalledTimes(2);
    });

    it("counts a status that arrives while the digest is being read as a new write", async () => {
      // 輪詢剛好在讀摘要途中更新：基準要用送出前的那份（只會比摘要舊），之後才比得出這次寫入
      let answerFirstRead: (value: DigestResponse) => void = () => {};
      vi.mocked(getDigest)
        .mockReturnValueOnce(
          new Promise((resolve) => {
            answerFirstRead = resolve;
          })
        )
        .mockResolvedValueOnce(batch("release:2", 2));
      const { qc, Wrapper } = withClient();
      qc.setQueryData(
        queryKeys.repos.syncStatus(),
        status("2026-11-26T03:00:00+00:00", "2026-11-26T03:05:00+00:00")
      );
      const view = renderHook(() => useDigest({ isFetchInProgress: false, canMarkSeen: true }), {
        wrapper: Wrapper,
      });
      await waitFor(() => expect(getDigest).toHaveBeenCalledTimes(1));

      act(() => {
        qc.setQueryData(
          queryKeys.repos.syncStatus(),
          status("2026-11-26T03:00:00+00:00", "2026-11-26T03:35:00+00:00")
        );
      });
      await act(async () => {
        answerFirstRead(batch("release:1", 1));
      });

      await waitFor(() => expect(view.result.current.digest?.items).toHaveLength(2));
    });

    it("appends when the first status read after coming back shows a fetch the cache had not seen yet", async () => {
      // 回來時快取裡的同步狀態還是離開前讀的（下一次輪詢還沒到）：要等掛上之後讀到的那份，才算比過
      vi.mocked(getDigest)
        .mockResolvedValueOnce(batch("release:1", 1))
        .mockResolvedValueOnce(batch("release:2", 2));
      const { qc, Wrapper } = withClient();
      const before = status("2026-11-26T03:00:00+00:00", null);
      qc.setQueryData(queryKeys.repos.syncStatus(), before);
      (await visitDashboard(Wrapper)).unmount();

      const again = await visitDashboard(Wrapper);
      expect(getDigest).toHaveBeenCalledTimes(1);

      // 下一次輪詢：別頁那段期間的抓取寫了快照
      act(() => {
        qc.setQueryData(queryKeys.repos.syncStatus(), status("2026-11-26T04:00:00+00:00", null));
      });

      await waitFor(() => expect(again.result.current.digest?.items).toHaveLength(2));
    });

    it("does not count a failed status read after coming back as having compared", async () => {
      // 回來後第一次輪詢讀失敗：還不知道離開期間有沒有抓取，等下一次讀成功的再比快照時間
      vi.mocked(getDigest)
        .mockResolvedValueOnce(batch("release:1", 1))
        .mockResolvedValueOnce(batch("release:2", 2));
      const { qc, Wrapper } = withClient();
      qc.setQueryData(queryKeys.repos.syncStatus(), status("2026-11-26T03:00:00+00:00", null));
      (await visitDashboard(Wrapper)).unmount();

      const again = await visitDashboard(Wrapper);
      await act(async () => {
        await qc
          .fetchQuery({
            queryKey: queryKeys.repos.syncStatus(),
            queryFn: () => Promise.reject(new Error("poll failed")),
            staleTime: 0,
          })
          .catch(() => undefined);
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(getDigest).toHaveBeenCalledTimes(1);

      act(() => {
        qc.setQueryData(queryKeys.repos.syncStatus(), status("2026-11-26T04:00:00+00:00", null));
      });

      await waitFor(() => expect(again.result.current.digest?.items).toHaveLength(2));
    });

    it("stops comparing the fetch time once a read after coming back showed no change", async () => {
      // 回來後讀到一次沒變的：之後只有快照時間變了（抓取逐筆寫入中）不補，交給抓取結束的轉換
      vi.mocked(getDigest).mockResolvedValue(batch("release:1", 1));
      const { qc, Wrapper } = withClient();
      const before = status("2026-11-26T03:00:00+00:00", null);
      qc.setQueryData(queryKeys.repos.syncStatus(), before);
      (await visitDashboard(Wrapper)).unmount();

      await visitDashboard(Wrapper);
      await act(async () => {
        qc.setQueryData(queryKeys.repos.syncStatus(), status("2026-11-26T03:00:00+00:00", null));
        await new Promise((r) => setTimeout(r, 20));
      });
      await act(async () => {
        qc.setQueryData(queryKeys.repos.syncStatus(), status("2026-11-26T03:30:00+00:00", null));
        await new Promise((r) => setTimeout(r, 20));
      });

      expect(getDigest).toHaveBeenCalledTimes(1);
    });

    it("keeps the first look for when the digest is there, if a fetch is seen while it is still loading", async () => {
      // Dashboard 自己第一次讀摘要的途中，輪詢讀到只有快照時間變了：等摘要到了再比，不能先把「第一次比」用掉
      let answerFirstRead: (value: DigestResponse) => void = () => {};
      vi.mocked(getDigest)
        .mockReturnValueOnce(
          new Promise((resolve) => {
            answerFirstRead = resolve;
          })
        )
        .mockResolvedValueOnce(batch("release:2", 2));
      const { qc, Wrapper } = withClient();
      qc.setQueryData(queryKeys.repos.syncStatus(), status("2026-11-26T03:00:00+00:00", null));
      const view = renderHook(() => useDigest({ isFetchInProgress: false, canMarkSeen: true }), {
        wrapper: Wrapper,
      });
      await waitFor(() => expect(getDigest).toHaveBeenCalledTimes(1));

      await act(async () => {
        qc.setQueryData(queryKeys.repos.syncStatus(), status("2026-11-26T04:00:00+00:00", null));
        await new Promise((r) => setTimeout(r, 20));
      });
      await act(async () => {
        answerFirstRead(batch("release:1", 1));
      });

      await waitFor(() => expect(view.result.current.digest?.items).toHaveLength(2));
    });

    it("waits for a status before comparing when the status is not known", async () => {
      // 同步狀態不在快取裡（例如被清掉）：比不了就不補，讀到了再比
      vi.mocked(getDigest).mockResolvedValue(batch("release:1", 1));
      const { qc, Wrapper } = withClient();
      const known = status("2026-11-26T03:00:00+00:00", "2026-11-26T03:05:00+00:00");
      qc.setQueryData(queryKeys.repos.syncStatus(), known);
      (await visitDashboard(Wrapper)).unmount();

      qc.removeQueries({ queryKey: queryKeys.repos.syncStatus() });
      await visitDashboard(Wrapper);
      expect(getDigest).toHaveBeenCalledTimes(1);

      await act(async () => {
        qc.setQueryData(queryKeys.repos.syncStatus(), known);
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(getDigest).toHaveBeenCalledTimes(1);
    });

    it("appends on coming back when a fetch finished while away", async () => {
      vi.mocked(getDigest)
        .mockResolvedValueOnce(batch("release:1", 1))
        .mockResolvedValueOnce(batch("release:2", 2));
      const { qc, Wrapper } = withClient();
      qc.setQueryData(queryKeys.repos.syncStatus(), status("2026-11-26T03:00:00+00:00", null));
      (await visitDashboard(Wrapper)).unmount();

      qc.setQueryData(queryKeys.repos.syncStatus(), status("2026-11-26T04:00:00+00:00", null));
      const again = await visitDashboard(Wrapper);

      await waitFor(() => expect(again.result.current.digest?.items).toHaveLength(2));
    });

    it("appends on the first visit when the startup read came before new releases", async () => {
      // 啟動時沒有重點、落在別頁：啟動頁讀了摘要，接著啟動時的抓取寫入新版本，之後才切到儀表板
      vi.mocked(getDigest)
        .mockResolvedValueOnce(batch("release:1", 1))
        .mockResolvedValueOnce(batch("release:2", 2));
      const { qc, Wrapper } = withClient();
      qc.setQueryData(queryKeys.repos.syncStatus(), status("2026-11-26T03:00:00+00:00", null));
      await qc.fetchQuery({
        queryKey: queryKeys.digest.session(),
        queryFn: ({ signal }) => readDigest(qc, signal),
        staleTime: Infinity,
      });

      qc.setQueryData(
        queryKeys.repos.syncStatus(),
        status("2026-11-26T03:00:00+00:00", "2026-11-26T03:10:00+00:00")
      );
      const view = await visitDashboard(Wrapper);

      await waitFor(() => expect(view.result.current.digest?.items).toHaveLength(2));
    });

    it("does not append on coming back when nothing was written", async () => {
      vi.mocked(getDigest).mockResolvedValue(batch("release:1", 1));
      const { qc, Wrapper } = withClient();
      qc.setQueryData(
        queryKeys.repos.syncStatus(),
        status("2026-11-26T03:00:00+00:00", "2026-11-26T03:05:00+00:00")
      );
      (await visitDashboard(Wrapper)).unmount();

      // 背景偵測每分鐘讀到同一個值（新的物件）
      qc.setQueryData(
        queryKeys.repos.syncStatus(),
        status("2026-11-26T03:00:00+00:00", "2026-11-26T03:05:00+00:00")
      );
      await visitDashboard(Wrapper);

      expect(getDigest).toHaveBeenCalledTimes(1);
    });
  });
});
