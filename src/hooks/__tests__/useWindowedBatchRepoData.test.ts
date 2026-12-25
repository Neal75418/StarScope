import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";
import { useState } from "react";
import { useWindowedBatchRepoData } from "../useWindowedBatchRepoData";
import { nextRequestSeq } from "../../utils/requestSeq";

const mockBadgesResponse = {
  "1": {
    repo_id: 1,
    badges: [
      { type: "hn" as const, label: "HN", url: "https://hn.com", score: 100, is_recent: true },
    ],
  },
  "2": { repo_id: 2, badges: [] },
};
const mockSignalsResponse = {
  "1": {
    signals: [
      {
        id: 100,
        repo_id: 1,
        signal_type: "rising_star",
        severity: "medium",
        description: "test",
        detected_at: "2024-01-01",
        acknowledged: false,
      },
    ],
  },
  "2": { signals: [] },
};

vi.mock("../../api/client", () => ({
  getContextBadgesBatch: vi.fn(() => Promise.resolve(mockBadgesResponse)),
  getRepoSignalsBatch: vi.fn(() => Promise.resolve(mockSignalsResponse)),
}));

vi.mock("../../utils/logger", () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));

// 兩個批次端點對每個要求的 id 都回一格，這裡照做：只回一部分的話，沒回的那幾個算沒載入、會再抓一次，
// 送出的次數就不對了
const badgesFor = (ids: number[]) =>
  Object.fromEntries(ids.map((id) => [String(id), { repo_id: id, badges: [] }]));
const signalsFor = (ids: number[]) =>
  Object.fromEntries(ids.map((id) => [String(id), { signals: [], total: 0 }]));

describe("useWindowedBatchRepoData", () => {
  beforeEach(() => {
    // 還原成檔案開頭的假回應：clearAllMocks 只清呼叫紀錄，前一條換掉的實作、沒用完的 once 會留到下一條
    vi.resetAllMocks();
  });

  it("returns empty dataMap when no repo IDs provided", () => {
    const { result } = renderHook(() => useWindowedBatchRepoData([]));

    expect(result.current.dataMap).toEqual({});
    expect(result.current.loading).toBe(false);
    expect(result.current.error).toBeNull();
  });

  it("fetches data for visible repo IDs", async () => {
    const { getContextBadgesBatch, getRepoSignalsBatch } = await import("../../api/client");

    const { result } = renderHook(() => useWindowedBatchRepoData([1, 2], { debounceMs: 0 }));

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
      expect(getContextBadgesBatch).toHaveBeenCalled();
      expect(getRepoSignalsBatch).toHaveBeenCalled();
    });

    expect(result.current.dataMap[1].badges).toHaveLength(1);
    expect(result.current.dataMap[1].signals).toHaveLength(1);
    expect(result.current.dataMap[2].badges).toHaveLength(0);
  });

  it("setVisibleRange updates the visible window", async () => {
    const { result } = renderHook(() => useWindowedBatchRepoData([1, 2, 3], { debounceMs: 0 }));

    act(() => {
      result.current.setVisibleRange({ start: 0, stop: 2 });
    });

    // 設了範圍之後照樣讀完、提供資料
    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    expect(result.current.dataMap[1]).toBeDefined();
    expect(result.current.dataMap[2]).toBeDefined();
  });

  it("returns empty badges and signals for IDs not in API response", async () => {
    const { result } = renderHook(() => useWindowedBatchRepoData([1, 2, 999], { debounceMs: 0 }));

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    // mock 回應裡沒有 ID 999：dataMap 只放讀到的
    expect(result.current.dataMap[999]).toBeUndefined();
  });

  it("handles API error gracefully", async () => {
    const { getContextBadgesBatch } = await import("../../api/client");
    // 每次呼叫都要失敗：下面每次 render 都是新的陣列，失敗後重畫會再送一次，只排一次失敗的話第二次就成功、error 被清掉
    vi.mocked(getContextBadgesBatch).mockImplementation(() =>
      Promise.reject(new Error("Network error"))
    );

    const { result } = renderHook(() => useWindowedBatchRepoData([1], { debounceMs: 0 }));

    await waitFor(() => {
      expect(result.current.error).not.toBeNull();
    });

    expect(result.current.error?.message).toBe("Network error");
    expect(result.current.loading).toBe(false);
  });

  it("does not re-fetch already loaded IDs", async () => {
    const { getContextBadgesBatch, getRepoSignalsBatch } = await import("../../api/client");

    const { result, rerender } = renderHook(
      ({ ids }: { ids: number[] }) => useWindowedBatchRepoData(ids, { debounceMs: 0 }),
      { initialProps: { ids: [1, 2] } }
    );

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });
    expect(Object.keys(result.current.dataMap)).toEqual(["1", "2"]);

    const callCountBadges = vi.mocked(getContextBadgesBatch).mock.calls.length;
    const callCountSignals = vi.mocked(getRepoSignalsBatch).mock.calls.length;

    // 清單縮短再回到原樣（例如篩選之後清掉）：載入過的不會重新讀取
    rerender({ ids: [2] });
    rerender({ ids: [1, 2] });

    // 把 microtask 跑完，確定沒有還在排隊的呼叫
    await act(async () => {});

    expect(vi.mocked(getContextBadgesBatch).mock.calls.length).toBe(callCountBadges);
    expect(vi.mocked(getRepoSignalsBatch).mock.calls.length).toBe(callCountSignals);
  });

  it("in-flight 批次不因視窗改變而中止（regression：中止會讓這些 id 卡死）", async () => {
    // 批次還在路上時可見範圍變了、但沒有新的 id 要抓：這一批要跑完、資料要存起來。
    // 在 effect 的 cleanup 中止的話，清單陣列不變時這些 id 會停在沒載入，直到可見範圍再變動或清單更新
    const { getContextBadgesBatch } = await import("../../api/client");
    let answerBadges: () => void = () => {};
    // 跟真的 API 一樣，被中止就失敗
    vi.mocked(getContextBadgesBatch).mockImplementation(
      (_ids, signal) =>
        new Promise((resolve, reject) => {
          answerBadges = () => resolve(mockBadgesResponse);
          signal?.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError"))
          );
        })
    );

    // 同一個陣列：Watchlist 傳的是 useMemo 過的
    const ids = [1, 2];
    const { result } = renderHook(() => useWindowedBatchRepoData(ids, { debounceMs: 0 }));
    expect(getContextBadgesBatch).toHaveBeenCalledTimes(1);

    // 批次還在路上時改變可見範圍：要的還是 1、2，沒有新的要抓。等新的範圍套用（debounce 0 也要一次計時器）再放行。
    // 上面不能用 waitFor：等的時候第一次的 debounce 先套用一次範圍，這裡就成了第二次，被中止的 id 會因此重抓，看不到卡住
    act(() => {
      result.current.setVisibleRange({ start: 0, stop: 1 });
    });
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(result.current.loading).toBe(true);
    await act(async () => answerBadges());

    await waitFor(() => {
      expect(result.current.dataMap[1]).toBeDefined();
      expect(result.current.dataMap[2]).toBeDefined();
      expect(result.current.loading).toBe(false);
    });
    expect(getContextBadgesBatch).toHaveBeenCalledTimes(1);
  });

  it("keeps what a replaced batch loaded when it comes back after the newer one", async () => {
    // A 抓 1、2 還沒回來，視窗多了 3 由 B 抓、B 先回來；A 之後才回來：資料照樣要存，1、2 不重抓
    const { getContextBadgesBatch, getRepoSignalsBatch } = await import("../../api/client");
    let answerA: () => void = () => {};
    vi.mocked(getRepoSignalsBatch).mockImplementation((ids) => Promise.resolve(signalsFor(ids)));
    vi.mocked(getContextBadgesBatch)
      .mockImplementationOnce(
        (ids) =>
          new Promise((resolve) => {
            answerA = () => resolve(badgesFor(ids));
          })
      )
      .mockImplementation((ids) => Promise.resolve(badgesFor(ids)));

    const { result, rerender } = renderHook(
      ({ ids }: { ids: number[] }) => useWindowedBatchRepoData(ids, { debounceMs: 0 }),
      { initialProps: { ids: [1, 2] } }
    );
    rerender({ ids: [1, 2, 3] });
    await waitFor(() => expect(Object.keys(result.current.dataMap)).toEqual(["3"]));
    // A 還在路上就還算讀取中：讀不到的說明靠它決定要不要先留著（見 useRepoCardLoadProblems）
    expect(result.current.loading).toBe(true);

    await act(async () => answerA());

    await waitFor(() => expect(Object.keys(result.current.dataMap)).toEqual(["1", "2", "3"]));
    expect(result.current.loading).toBe(false);
    expect(vi.mocked(getContextBadgesBatch).mock.calls.map(([ids]) => ids)).toEqual([[1, 2], [3]]);
  });

  it("被取代批次的失敗不得汙染當前視窗的 error / batchOwnsData", async () => {
    // error 同時是 batchOwnsData：若舊批次的暫時性失敗寫進全域 error，
    // 整頁會掉回每卡自抓的 N+1 模式，且要等下一個有 missingIds 的 effect 才復原
    const { getContextBadgesBatch } = await import("../../api/client");
    let rejectA: ((e: Error) => void) | undefined;
    vi.mocked(getContextBadgesBatch)
      .mockImplementationOnce(
        () =>
          new Promise((_, rej) => {
            rejectA = rej;
          })
      )
      .mockResolvedValue({ "3": { repo_id: 3, badges: [] } });

    const { result, rerender } = renderHook(
      ({ ids }: { ids: number[] }) => useWindowedBatchRepoData(ids, { debounceMs: 0 }),
      { initialProps: { ids: [1, 2] } }
    );

    await waitFor(() => {
      expect(vi.mocked(getContextBadgesBatch)).toHaveBeenCalledTimes(1);
    });

    // 視窗移到新批次（B），B 先成功
    rerender({ ids: [3] });
    await waitFor(() => expect(result.current.dataMap[3]).toBeDefined());

    // 舊批次 A 這時才失敗——不得動到 error
    await act(async () => {
      rejectA?.(new Error("stale batch failure"));
    });

    expect(result.current.error).toBeNull();
    expect(result.current.batchOwnsData).toBe(true);
  });

  describe("when a batch fails", () => {
    it("fetches again what a replaced batch failed to load while it is still in view", async () => {
      // A 抓 1、2 還沒回來，視窗多了 3 由 B 抓、B 先成功；A 才失敗：1、2 從載入中的記號（ref）拿掉了，
      // 但 ref 變了不會讓 missingIds 重算，要另外觸發重抓才有資料
      const { getContextBadgesBatch, getRepoSignalsBatch } = await import("../../api/client");
      let rejectA: ((e: Error) => void) | undefined;
      vi.mocked(getRepoSignalsBatch).mockImplementation((ids) => Promise.resolve(signalsFor(ids)));
      vi.mocked(getContextBadgesBatch)
        .mockImplementationOnce(
          () =>
            new Promise((_, rej) => {
              rejectA = rej;
            })
        )
        .mockImplementation((ids) => Promise.resolve(badgesFor(ids)));

      const { result, rerender } = renderHook(
        ({ ids }: { ids: number[] }) => useWindowedBatchRepoData(ids, { debounceMs: 0 }),
        { initialProps: { ids: [1, 2] } }
      );
      await waitFor(() => expect(vi.mocked(getContextBadgesBatch)).toHaveBeenCalledTimes(1));
      rerender({ ids: [1, 2, 3] });
      await waitFor(() => expect(result.current.dataMap[3]).toBeDefined());

      await act(async () => {
        rejectA?.(new Error("stale batch failure"));
      });

      await waitFor(() => expect(result.current.dataMap[1]).toBeDefined());
      expect(vi.mocked(getContextBadgesBatch).mock.calls.map(([ids]) => ids)).toEqual([
        [1, 2],
        [3],
        [1, 2],
      ]);
      expect(result.current.error).toBeNull();
    });

    it("does not fetch again when the latest batch fails", async () => {
      // 最新一批失敗時卡片改走自己讀（batchOwnsData false）；批次這邊再抓的話，一直失敗就一直送
      const { getContextBadgesBatch } = await import("../../api/client");
      let rejectLatest: ((e: Error) => void) | undefined;
      vi.mocked(getContextBadgesBatch).mockImplementationOnce(
        () =>
          new Promise((_, rej) => {
            rejectLatest = rej;
          })
      );

      // 同一個陣列：Watchlist 傳的是 useMemo 過的；每次 render 都給新的陣列的話，任何重畫都會重算要抓的、再抓一次
      const ids = [1, 2];
      const { result } = renderHook(() => useWindowedBatchRepoData(ids, { debounceMs: 0 }));
      await waitFor(() => expect(vi.mocked(getContextBadgesBatch)).toHaveBeenCalledTimes(1));
      // 等視窗範圍的 debounce 做完再失敗：之前就失敗的話，失敗後重算出來要抓的跟送出時一樣、不會再送，
      // 就算失敗後多重算了一次也看不出來
      await act(() => new Promise((r) => setTimeout(r, 20)));
      await act(async () => {
        rejectLatest?.(new Error("down"));
      });
      await waitFor(() => expect(result.current.error).not.toBeNull());
      await act(() => new Promise((r) => setTimeout(r, 50)));

      expect(vi.mocked(getContextBadgesBatch)).toHaveBeenCalledTimes(1);
      expect(result.current.batchOwnsData).toBe(false);
    });

    // A 抓 1、2，視窗多了 3 由 B 抓，兩批都停著、由測試決定什麼時候失敗；之後的每一批 10ms 後失敗（資料引擎一直回錯）。
    // 格狀檢視一打開就是這樣：先抓前面一段，接著把範圍設成整份、再送一批
    async function twoBatchesOnTheirWay() {
      const { getContextBadgesBatch, getRepoSignalsBatch } = await import("../../api/client");
      const rejects: ((e: Error) => void)[] = [];
      const held = () =>
        new Promise<never>((_, rej) => {
          rejects.push(rej);
        });
      vi.mocked(getRepoSignalsBatch).mockImplementation((ids) => Promise.resolve(signalsFor(ids)));
      vi.mocked(getContextBadgesBatch)
        .mockImplementationOnce(held)
        .mockImplementationOnce(held)
        .mockImplementation(
          () => new Promise((_, rej) => setTimeout(() => rej(new Error("down")), 10))
        );
      const { result, rerender } = renderHook(
        ({ ids }: { ids: number[] }) => useWindowedBatchRepoData(ids, { debounceMs: 0 }),
        { initialProps: { ids: [1, 2] } }
      );
      await waitFor(() => expect(vi.mocked(getContextBadgesBatch)).toHaveBeenCalledTimes(1));
      rerender({ ids: [1, 2, 3] });
      await waitFor(() => expect(vi.mocked(getContextBadgesBatch)).toHaveBeenCalledTimes(2));
      const fail = (i: number) =>
        act(async () => {
          rejects[i]?.(new Error("down"));
        });
      return { result, getContextBadgesBatch, failA: () => fail(0), failB: () => fail(1) };
    }

    it("stops when both batches on their way fail", async () => {
      // A 失敗時 B 還在路上：交給 B 回來時處理（成功會重算還缺的；失敗就設 error、卡片改走自己讀）。
      // A 失敗當下就重抓的話，兩批失敗的時間錯開時會輪流取代對方、一直重送
      const { result, getContextBadgesBatch, failA, failB } = await twoBatchesOnTheirWay();
      await failA();
      await failB();
      await waitFor(() => expect(result.current.error).not.toBeNull());
      await act(() => new Promise((r) => setTimeout(r, 100)));

      expect(vi.mocked(getContextBadgesBatch)).toHaveBeenCalledTimes(2);
      expect(result.current.batchOwnsData).toBe(false);
    });

    it("does not fetch again when the latest batch failed before the replaced one", async () => {
      // B（最新）先失敗、卡片已改走自己讀；A 才失敗時再抓的話，會把 error 清掉、卡片又改回等批次
      const { result, getContextBadgesBatch, failA, failB } = await twoBatchesOnTheirWay();
      await failB();
      await waitFor(() => expect(result.current.error).not.toBeNull());
      await failA();
      await act(() => new Promise((r) => setTimeout(r, 100)));

      expect(vi.mocked(getContextBadgesBatch)).toHaveBeenCalledTimes(2);
      expect(result.current.batchOwnsData).toBe(false);
    });

    it("fetches again what a replaced batch failed to load, even after an earlier batch failed", async () => {
      // 之前有一批失敗過，之後又開始新的批次：「最新一批失敗過」要跟著新批次重算，否則之後被取代的那批失敗時不會再抓
      const { getContextBadgesBatch, getRepoSignalsBatch } = await import("../../api/client");
      const rejects: ((e: Error) => void)[] = [];
      const held = () =>
        new Promise<never>((_, rej) => {
          rejects.push(rej);
        });
      vi.mocked(getRepoSignalsBatch).mockImplementation((ids) => Promise.resolve(signalsFor(ids)));
      vi.mocked(getContextBadgesBatch)
        .mockImplementationOnce(held)
        .mockImplementationOnce(held)
        .mockImplementation((ids) => Promise.resolve(badgesFor(ids)));

      const { result, rerender } = renderHook(
        ({ ids }: { ids: number[] }) => useWindowedBatchRepoData(ids, { debounceMs: 0 }),
        { initialProps: { ids: [1, 2] } }
      );
      await waitFor(() => expect(vi.mocked(getContextBadgesBatch)).toHaveBeenCalledTimes(1));
      // 等視窗範圍的 debounce 做完再失敗（見上）
      await act(() => new Promise((r) => setTimeout(r, 20)));
      await act(async () => {
        rejects[0]?.(new Error("down"));
      });
      await waitFor(() => expect(result.current.error).not.toBeNull());

      rerender({ ids: [1, 2, 3] });
      await waitFor(() => expect(vi.mocked(getContextBadgesBatch)).toHaveBeenCalledTimes(2));
      rerender({ ids: [1, 2, 3, 4] });
      await waitFor(() => expect(result.current.dataMap[4]).toBeDefined());
      await act(async () => {
        rejects[1]?.(new Error("stale batch failure"));
      });

      await waitFor(() => expect(result.current.dataMap[1]).toBeDefined());
      expect(vi.mocked(getContextBadgesBatch).mock.calls.map(([ids]) => ids)).toEqual([
        [1, 2],
        [1, 2, 3],
        [4],
        [1, 2, 3],
      ]);
      expect(result.current.error).toBeNull();
    });
  });

  describe("追蹤清單重讀過（dataVersion 變了）", () => {
    // 卡片上的「N 個活躍訊號」與情境徽章由這裡批次抓：卡片上的抓取、全部重新整理、背景抓取之後追蹤清單會重讀，
    // 這裡要跟著重抓（卡片怎麼採用新的一批見 useRepoCardData 與 useWindowedBatchRepoData.card.test）

    // 同一個陣列：頁面上的 id 清單有 memo，追蹤清單重讀到一樣的內容時陣列不變。
    // 每次 render 都給新陣列的話，id 清單本身就會觸發重算，測不到版本有沒有接上
    const ids = [1, 2];

    const signalsWith = (count: number) => ({
      "1": {
        signals: Array.from({ length: count }, (_, i) => ({
          id: 100 + i,
          repo_id: 1,
          signal_type: "rising_star",
          severity: "medium",
          description: "test",
          detected_at: "2024-01-01",
          acknowledged: false,
        })),
      },
      "2": { signals: [] },
    });

    it("re-fetches what is on screen when the tracked list was read again", async () => {
      const { getRepoSignalsBatch } = await import("../../api/client");
      vi.mocked(getRepoSignalsBatch)
        .mockResolvedValueOnce(signalsWith(1) as never)
        .mockResolvedValueOnce(signalsWith(3) as never);
      const { result, rerender } = renderHook(
        ({ version }) => useWindowedBatchRepoData(ids, { debounceMs: 0, dataVersion: version }),
        { initialProps: { version: 1 } }
      );
      await waitFor(() => expect(result.current.dataMap[1]?.signals).toHaveLength(1));

      rerender({ version: 2 });

      await waitFor(() => expect(result.current.dataMap[1]?.signals).toHaveLength(3));
      expect(getRepoSignalsBatch).toHaveBeenCalledTimes(2);
    });

    it("stamps each entry with when its batch was sent", async () => {
      // 卡片只採用比自己快取裡晚送出的：批次失敗、卡片改走自己抓之後，先送出的那批晚回來不能蓋掉新的結果
      const { getRepoSignalsBatch } = await import("../../api/client");
      vi.mocked(getRepoSignalsBatch)
        .mockResolvedValueOnce(signalsWith(1) as never)
        .mockResolvedValueOnce(signalsWith(3) as never);
      const before = nextRequestSeq();
      const { result, rerender } = renderHook(
        ({ version }) => useWindowedBatchRepoData(ids, { debounceMs: 0, dataVersion: version }),
        { initialProps: { version: 1 } }
      );
      await waitFor(() => expect(result.current.dataMap[1]?.signals).toHaveLength(1));
      const firstSent = result.current.dataMap[1].requestSeq;
      expect(firstSent).toBeGreaterThan(before);

      const between = nextRequestSeq();
      rerender({ version: 2 });

      await waitFor(() => expect(result.current.dataMap[1]?.signals).toHaveLength(3));
      expect(result.current.dataMap[1].requestSeq).toBeGreaterThan(between);
    });

    it("keeps showing what was loaded while re-fetching", async () => {
      // 追蹤清單每次重讀都會換版本：重抓期間清空的話，卡片上的徽章與訊號會先消失再出現
      const { getRepoSignalsBatch } = await import("../../api/client");
      let releaseNew: (v: unknown) => void = () => {};
      vi.mocked(getRepoSignalsBatch)
        .mockResolvedValueOnce(signalsWith(1) as never)
        .mockImplementationOnce(() => new Promise((r) => (releaseNew = r)) as never);
      const { result, rerender } = renderHook(
        ({ version }) => useWindowedBatchRepoData(ids, { debounceMs: 0, dataVersion: version }),
        { initialProps: { version: 1 } }
      );
      await waitFor(() => expect(result.current.dataMap[1]?.signals).toHaveLength(1));

      rerender({ version: 2 });
      await waitFor(() => expect(getRepoSignalsBatch).toHaveBeenCalledTimes(2));

      expect(result.current.dataMap[1]?.signals).toHaveLength(1);
      expect(result.current.dataMap[1]?.badges).toEqual(mockBadgesResponse["1"].badges);
      await act(async () => {
        releaseNew(signalsWith(3));
      });
      await waitFor(() => expect(result.current.dataMap[1]?.signals).toHaveLength(3));
    });

    it("only fetches what is new when the view moves within the same version", async () => {
      // 每個 id 記著是哪個版本讀到的：記不住的話，捲動時視窗裡已經讀過的也會跟著重抓
      const api = await import("../../api/client");
      const reply = (make: (id: number) => unknown) => (batch: number[]) =>
        Promise.resolve(Object.fromEntries(batch.map((id) => [String(id), make(id)]))) as never;
      vi.mocked(api.getRepoSignalsBatch).mockImplementation(reply(() => ({ signals: [] })));
      vi.mocked(api.getContextBadgesBatch).mockImplementation(
        reply((id) => ({ repo_id: id, badges: [] }))
      );
      const many = Array.from({ length: 40 }, (_, i) => i + 1);
      const { result } = renderHook(() =>
        useWindowedBatchRepoData(many, { bufferSize: 0, debounceMs: 0, dataVersion: 1 })
      );
      await waitFor(() => expect(result.current.dataMap[20]).toBeDefined());

      act(() => result.current.setVisibleRange({ start: 10, stop: 30 }));

      await waitFor(() => expect(result.current.dataMap[30]).toBeDefined());
      expect(vi.mocked(api.getRepoSignalsBatch).mock.lastCall?.[0]).toEqual(many.slice(20, 30));
    });

    it("does not re-fetch while the version stays the same", async () => {
      const { getRepoSignalsBatch } = await import("../../api/client");
      const { result, rerender } = renderHook(
        ({ version }) => useWindowedBatchRepoData(ids, { debounceMs: 0, dataVersion: version }),
        { initialProps: { version: 1 } }
      );
      await waitFor(() => expect(result.current.dataMap[1]).toBeDefined());

      rerender({ version: 1 });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });

      expect(getRepoSignalsBatch).toHaveBeenCalledTimes(1);
    });

    it("re-fetches again when a batch sent before the change comes back after it", async () => {
      const { getRepoSignalsBatch } = await import("../../api/client");
      let releaseOld: (v: unknown) => void = () => {};
      vi.mocked(getRepoSignalsBatch)
        .mockImplementationOnce(() => new Promise((r) => (releaseOld = r)) as never)
        .mockResolvedValueOnce(signalsWith(3) as never)
        .mockResolvedValue(signalsWith(3) as never);
      const { result, rerender } = renderHook(
        ({ version }) => useWindowedBatchRepoData(ids, { debounceMs: 0, dataVersion: version }),
        { initialProps: { version: 1 } }
      );
      await waitFor(() => expect(getRepoSignalsBatch).toHaveBeenCalledTimes(1));

      rerender({ version: 2 });
      // 舊的那批（版本變動前送出）這時才回來，帶著舊的資料
      await act(async () => {
        releaseOld(signalsWith(1));
        await new Promise((r) => setTimeout(r, 20));
      });

      await waitFor(() => expect(result.current.dataMap[1]?.signals).toHaveLength(3));
    });

    it("re-fetches when the change and an earlier batch land in the same render", async () => {
      // 途中那批回來時剛好遇上追蹤清單又重讀，React 把兩個更新合成一次畫面：
      // 缺的 id 跟那批送出時一模一樣，只看 id 的話不會再抓，卡片停在舊資料
      const { getRepoSignalsBatch } = await import("../../api/client");
      let releaseInFlight: (v: unknown) => void = () => {};
      vi.mocked(getRepoSignalsBatch)
        .mockResolvedValueOnce(signalsWith(1) as never)
        .mockImplementationOnce(() => new Promise((r) => (releaseInFlight = r)) as never)
        .mockResolvedValue(signalsWith(3) as never);
      // 版本放在 state 裡：rerender 自己包一層 act、當場畫完，跟批次的結果合不到同一次畫面
      let setVersion: (v: number) => void = () => {};
      const { result } = renderHook(() => {
        const [version, set] = useState(1);
        setVersion = set;
        return useWindowedBatchRepoData(ids, { debounceMs: 0, dataVersion: version });
      });
      await waitFor(() => expect(result.current.dataMap[1]?.signals).toHaveLength(1));
      // 等 debounce 停下：之後沒有別的東西會讓缺的 id 重算
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });

      act(() => setVersion(2));
      await waitFor(() => expect(getRepoSignalsBatch).toHaveBeenCalledTimes(2));

      await act(async () => {
        releaseInFlight(signalsWith(2));
        setVersion(3);
        await new Promise((r) => setTimeout(r, 0));
      });

      await waitFor(() => expect(result.current.dataMap[1]?.signals).toHaveLength(3));
      expect(getRepoSignalsBatch).toHaveBeenCalledTimes(3);
    });
  });
});
