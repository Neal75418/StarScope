/**
 * 批次載入接到卡片：真的 useWindowedBatchRepoData 接真的 useRepoCardData（參數跟 RepoList／RepoGrid 傳的一樣）。
 * hook 自己的測試只驗到 dataMap；卡片顯示的是它自己那份查詢的資料，dataMap 換了不代表卡片會變。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createTestQueryClient, invalidateTrackedRepos } from "../../lib/react-query";
import {
  getContextBadges,
  getContextBadgesBatch,
  getRepoSignals,
  getRepoSignalsBatch,
} from "../../api/client";
import { useWindowedBatchRepoData } from "../useWindowedBatchRepoData";
import { useRepoCardData } from "../useRepoCardData";

vi.mock("../../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api/client")>();
  return {
    ...actual,
    getContextBadgesBatch: vi.fn(),
    getRepoSignalsBatch: vi.fn(),
    getContextBadges: vi.fn(),
    getRepoSignals: vi.fn(),
  };
});

const ids = [1];
const withSecond = [1, 2];

function signals(count: number) {
  return {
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
  };
}

function Card({ version, repoIds = ids }: { version: number; repoIds?: number[] }) {
  const { dataMap, batchOwnsData } = useWindowedBatchRepoData(repoIds, {
    debounceMs: 0,
    dataVersion: version,
  });
  const { activeSignalCount } = useRepoCardData(1, dataMap[1], batchOwnsData);
  return <span data-testid="active-signals">{activeSignalCount}</span>;
}

function CardView({
  preloaded,
  deferToBatch,
}: {
  preloaded: Parameters<typeof useRepoCardData>[1];
  deferToBatch: boolean;
}) {
  const { activeSignalCount } = useRepoCardData(1, preloaded, deferToBatch);
  return <span data-testid="active-signals">{activeSignalCount}</span>;
}

/** 批次讀到的範圍比畫面上掛著的卡片多（列表檢視多讀 buffer 那幾列）：卡片可以晚一點才掛上 */
function Page({
  version,
  repoIds = ids,
  showCard,
}: {
  version: number;
  repoIds?: number[];
  showCard: boolean;
}) {
  const { dataMap, batchOwnsData } = useWindowedBatchRepoData(repoIds, {
    debounceMs: 0,
    dataVersion: version,
  });
  return (
    <>
      <span data-testid="batch-cell">{dataMap[1]?.signals.length ?? "none"}</span>
      <span data-testid="batch-owns">{String(batchOwnsData)}</span>
      {showCard && <CardView preloaded={dataMap[1]} deferToBatch={batchOwnsData} />}
    </>
  );
}

/** 正式的 staleTime 是 5 分鐘：測試 client 的 0 會讓「初始值算不算新鮮」的差別看不出來 */
function clientWithProductionStaleTime() {
  const client = createTestQueryClient();
  client.setDefaultOptions({
    queries: { ...client.getDefaultOptions().queries, staleTime: 5 * 60 * 1000 },
  });
  return client;
}

describe("卡片跟著批次重抓", () => {
  beforeEach(() => {
    vi.mocked(getContextBadgesBatch)
      .mockReset()
      .mockResolvedValue({ "1": { repo_id: 1, badges: [] } } as never);
    vi.mocked(getRepoSignalsBatch).mockReset();
    vi.mocked(getContextBadges).mockReset();
    vi.mocked(getRepoSignals).mockReset();
  });

  // 通知畫面的 setTimeout 要在 act 裡等過，寫進快取的結果才看得到
  const settle = () =>
    act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

  it("shows the new signal count after the tracked list was read again", async () => {
    vi.mocked(getRepoSignalsBatch)
      .mockResolvedValueOnce(signals(1) as never)
      .mockResolvedValue(signals(3) as never);
    const client = createTestQueryClient();
    const { rerender } = render(
      <QueryClientProvider client={client}>
        <Card version={1} />
      </QueryClientProvider>
    );
    await waitFor(() => expect(screen.getByTestId("active-signals")).toHaveTextContent("1"));

    rerender(
      <QueryClientProvider client={client}>
        <Card version={2} />
      </QueryClientProvider>
    );

    await waitFor(() => expect(screen.getByTestId("active-signals")).toHaveTextContent("3"));
  });

  it("keeps what the card read itself when a batch sent earlier arrives later", async () => {
    // 送出 repo 1 的那批還在途中，清單多了 repo 2、只含 repo 2 的那批失敗 → 卡片改走自己抓（讀到 3）；
    // 先送出的那批最後才回來（1），不能蓋掉卡片自己讀到的
    let answerFirstBatch: (value: unknown) => void = () => {};
    vi.mocked(getRepoSignalsBatch)
      .mockReturnValueOnce(
        new Promise((resolve) => {
          answerFirstBatch = resolve;
        }) as never
      )
      .mockRejectedValueOnce(new Error("batch failed"));
    vi.mocked(getContextBadges).mockResolvedValue({ repo_id: 1, badges: [] } as never);
    vi.mocked(getRepoSignals).mockResolvedValue(signals(3)["1"] as never);
    const client = createTestQueryClient();
    const { rerender } = render(
      <QueryClientProvider client={client}>
        <Card version={1} repoIds={ids} />
      </QueryClientProvider>
    );
    await waitFor(() => expect(getRepoSignalsBatch).toHaveBeenCalledTimes(1));

    rerender(
      <QueryClientProvider client={client}>
        <Card version={1} repoIds={withSecond} />
      </QueryClientProvider>
    );
    await waitFor(() => expect(screen.getByTestId("active-signals")).toHaveTextContent("3"));
    expect(vi.mocked(getRepoSignalsBatch).mock.calls[1][0]).toEqual([2]);

    // 那批要等這個 act 結束才 render、寫進卡片的查詢；寫入後 React Query 用 setTimeout 通知畫面，
    // 要在下一個 act 裡等過才看得到：只等一個 act 的話，就算被蓋成 1，畫面上也還是 3，斷言空過
    await act(async () => {
      answerFirstBatch(signals(1));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(screen.getByTestId("active-signals")).toHaveTextContent("3");
  });

  it("sends no per-card requests while the batch owns the data, also when the list is read again", async () => {
    // 批次負責時卡片不自己抓（卡片自己抓的話，200 個 repo 的格狀檢視會發出 348 個請求）；
    // 追蹤清單重讀時卡片的查詢也只標過期，不另外發請求
    vi.mocked(getRepoSignalsBatch).mockResolvedValue(signals(2) as never);
    const client = createTestQueryClient();
    render(
      <QueryClientProvider client={client}>
        <Card version={1} />
      </QueryClientProvider>
    );
    await waitFor(() => expect(screen.getByTestId("active-signals")).toHaveTextContent("2"));

    await act(async () => {
      invalidateTrackedRepos(client);
    });
    await settle();

    expect(getContextBadges).not.toHaveBeenCalled();
    expect(getRepoSignals).not.toHaveBeenCalled();
  });

  it("sends no per-card requests for cards that left the screen either", async () => {
    // 捲出畫面的卡片查詢還留在快取裡（gcTime 30 分鐘），換過一批之後就不算 disabled：
    // 失效時只重抓畫面上的（refetchType active），這些不會一張張被個別重抓
    vi.mocked(getRepoSignalsBatch)
      .mockResolvedValueOnce(signals(1) as never)
      .mockResolvedValue(signals(2) as never);
    const client = createTestQueryClient();
    client.setDefaultOptions({
      queries: { ...client.getDefaultOptions().queries, gcTime: Infinity },
    });
    const { rerender, unmount } = render(
      <QueryClientProvider client={client}>
        <Card version={1} />
      </QueryClientProvider>
    );
    await waitFor(() => expect(screen.getByTestId("active-signals")).toHaveTextContent("1"));
    rerender(
      <QueryClientProvider client={client}>
        <Card version={2} />
      </QueryClientProvider>
    );
    await waitFor(() => expect(screen.getByTestId("active-signals")).toHaveTextContent("2"));
    unmount();

    await act(async () => {
      invalidateTrackedRepos(client);
    });
    await settle();

    expect(getContextBadges).not.toHaveBeenCalled();
    expect(getRepoSignals).not.toHaveBeenCalled();
  });

  it("reads again when the list is re-read while the card's own first request is still out", async () => {
    // 批次失敗、卡片改走自己抓，第一次還沒回來就遇到追蹤清單重讀：還沒有資料時 React Query 不中止
    // 在途的請求，只失效的話會併進這個寫入前送出的請求、停在舊值（跟分類查詢同一個陷阱）
    vi.mocked(getRepoSignalsBatch).mockRejectedValue(new Error("batch failed"));
    vi.mocked(getContextBadges).mockResolvedValue({ repo_id: 1, badges: [] } as never);
    let answerFirstRead: (value: unknown) => void = () => {};
    vi.mocked(getRepoSignals)
      .mockReturnValueOnce(
        new Promise((resolve) => {
          answerFirstRead = resolve;
        }) as never
      )
      .mockResolvedValue(signals(7)["1"] as never);
    const client = createTestQueryClient();
    render(
      <QueryClientProvider client={client}>
        <Card version={1} />
      </QueryClientProvider>
    );
    await waitFor(() => expect(getRepoSignals).toHaveBeenCalledTimes(1));

    await act(async () => {
      invalidateTrackedRepos(client);
    });
    await act(async () => {
      answerFirstRead(signals(2)["1"]);
    });
    await settle();

    expect(screen.getByTestId("active-signals")).toHaveTextContent("7");
    expect(getRepoSignals).toHaveBeenCalledTimes(2);
  });

  it("falls back to its own reads when a later batch fails, even with data from an earlier batch", async () => {
    // 已經有過批次資料的卡片：之後的批次失敗時，dataMap 留著失敗前那批，卡片若還要求「沒有批次資料」才自己抓，
    // 就永遠停在失敗前的值（追蹤清單重讀時的失效對它也沒用）。正式的 staleTime 5 分鐘：靠的是失效，不是過期
    vi.mocked(getRepoSignalsBatch)
      .mockResolvedValueOnce(signals(2) as never)
      .mockRejectedValue(new Error("batch failed"));
    vi.mocked(getContextBadges).mockResolvedValue({ repo_id: 1, badges: [] } as never);
    vi.mocked(getRepoSignals).mockResolvedValue(signals(7)["1"] as never);
    const client = createTestQueryClient();
    client.setDefaultOptions({
      queries: { ...client.getDefaultOptions().queries, staleTime: 5 * 60 * 1000 },
    });
    const { rerender } = render(
      <QueryClientProvider client={client}>
        <Card version={1} />
      </QueryClientProvider>
    );
    await waitFor(() => expect(screen.getByTestId("active-signals")).toHaveTextContent("2"));

    await act(async () => {
      invalidateTrackedRepos(client);
    });
    rerender(
      <QueryClientProvider client={client}>
        <Card version={2} />
      </QueryClientProvider>
    );

    await waitFor(() => expect(screen.getByTestId("active-signals")).toHaveTextContent("7"));
    expect(getRepoSignals).toHaveBeenCalled();
    // 徽章也一樣改走自己讀（卡片畫面上只顯示訊號數，徽章看請求）
    expect(getContextBadges).toHaveBeenCalled();
  });

  it("does not send its own reads while the batch still owns the data, even after a failure is over", async () => {
    // 退路只在批次失敗的時候：批次恢復之後卡片又交回給批次，不自己抓
    vi.mocked(getRepoSignalsBatch)
      .mockRejectedValueOnce(new Error("batch failed"))
      .mockResolvedValue(signals(3) as never);
    vi.mocked(getContextBadges).mockResolvedValue({ repo_id: 1, badges: [] } as never);
    vi.mocked(getRepoSignals).mockResolvedValue(signals(1)["1"] as never);
    const client = createTestQueryClient();
    const { rerender } = render(
      <QueryClientProvider client={client}>
        <Card version={1} />
      </QueryClientProvider>
    );
    await waitFor(() => expect(getRepoSignals).toHaveBeenCalledTimes(1));

    rerender(
      <QueryClientProvider client={client}>
        <Card version={2} />
      </QueryClientProvider>
    );
    await waitFor(() => expect(screen.getByTestId("active-signals")).toHaveTextContent("3"));
    await settle();
    // 失效一次：卡片的查詢沒有交回給批次的話，這時會自己重讀
    await act(async () => {
      invalidateTrackedRepos(client);
    });
    await settle();

    expect(getRepoSignals).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["after the failed re-read", false],
    ["while the re-read that will fail is still out", true],
  ])(
    "a card that mounts %s reads its own data instead of the batch's data from before the re-read",
    async (_when, mountWhileOut) => {
      // 列表檢視的批次讀到的列比畫面上掛著的多：追蹤清單重讀、重抓的那批失敗之後才捲進畫面的卡片，
      // 初始值是重讀前那批讀到的；不標成過期的話，5 分鐘內算新鮮，退路期間也不自己讀、停在舊值
      let failReRead: (reason: Error) => void = () => {};
      vi.mocked(getRepoSignalsBatch)
        .mockResolvedValueOnce(signals(2) as never)
        .mockReturnValueOnce(
          new Promise((_, reject) => {
            failReRead = reject;
          }) as never
        );
      vi.mocked(getContextBadges).mockResolvedValue({ repo_id: 1, badges: [] } as never);
      vi.mocked(getRepoSignals).mockResolvedValue(signals(7)["1"] as never);
      const client = clientWithProductionStaleTime();
      const page = (version: number, showCard: boolean) => (
        <QueryClientProvider client={client}>
          <Page version={version} showCard={showCard} />
        </QueryClientProvider>
      );
      const { rerender } = render(page(1, false));
      await waitFor(() => expect(screen.getByTestId("batch-cell")).toHaveTextContent("2"));

      await act(async () => {
        invalidateTrackedRepos(client);
      });
      rerender(page(2, mountWhileOut));
      await waitFor(() => expect(getRepoSignalsBatch).toHaveBeenCalledTimes(2));
      if (mountWhileOut) {
        // 批次還負責的時候先不自己讀
        await settle();
        expect(getRepoSignals).not.toHaveBeenCalled();
      }
      await act(async () => {
        failReRead(new Error("batch failed"));
      });
      await waitFor(() => expect(screen.getByTestId("batch-owns")).toHaveTextContent("false"));
      rerender(page(2, true));

      await waitFor(() => expect(screen.getByTestId("active-signals")).toHaveTextContent("7"));
      expect(getContextBadges).toHaveBeenCalled();
    }
  );

  it("a batch that lands after a later re-read does not count as fresh when the next batch fails", async () => {
    // 含這張卡的那批還在途中又遇到一次重讀：那批回來時已經是舊版本讀到的。寫進卡片的快取會清掉失效標記，
    // 再當成新鮮的話，接著重抓的那批失敗、卡片改走自己讀時不讀，停在舊值
    let answerSecondBatch: (value: unknown) => void = () => {};
    vi.mocked(getRepoSignalsBatch)
      .mockResolvedValueOnce(signals(1) as never)
      .mockReturnValueOnce(
        new Promise((resolve) => {
          answerSecondBatch = resolve;
        }) as never
      )
      .mockRejectedValue(new Error("batch failed"));
    vi.mocked(getContextBadges).mockResolvedValue({ repo_id: 1, badges: [] } as never);
    vi.mocked(getRepoSignals).mockResolvedValue(signals(7)["1"] as never);
    const client = clientWithProductionStaleTime();
    const card = (version: number) => (
      <QueryClientProvider client={client}>
        <Card version={version} />
      </QueryClientProvider>
    );
    const { rerender } = render(card(1));
    await waitFor(() => expect(screen.getByTestId("active-signals")).toHaveTextContent("1"));

    await act(async () => {
      invalidateTrackedRepos(client);
    });
    rerender(card(2));
    await waitFor(() => expect(getRepoSignalsBatch).toHaveBeenCalledTimes(2));
    await act(async () => {
      invalidateTrackedRepos(client);
    });
    rerender(card(3));
    await act(async () => {
      answerSecondBatch(signals(2));
    });
    await waitFor(() => expect(getRepoSignalsBatch).toHaveBeenCalledTimes(3));

    await waitFor(() => expect(screen.getByTestId("active-signals")).toHaveTextContent("7"));
    expect(getContextBadges).toHaveBeenCalled();
  });

  it("a batch that lands after an invalidation, before the re-read completes, does not count as fresh either", async () => {
    // 兩次寫入連著發生（連按兩張卡的抓取、抓取完成時碰上背景偵測）：第一次重讀後送出的那批還在途中就遇到第二次失效，
    // 它在追蹤清單重讀完成（換版本）之前回來，看資料版本的話還算目前的；寫進卡片的快取會清掉這次失效
    let answerSecondBatch: (value: unknown) => void = () => {};
    vi.mocked(getRepoSignalsBatch)
      .mockResolvedValueOnce(signals(1) as never)
      .mockReturnValueOnce(
        new Promise((resolve) => {
          answerSecondBatch = resolve;
        }) as never
      )
      .mockRejectedValue(new Error("batch failed"));
    vi.mocked(getContextBadges).mockResolvedValue({ repo_id: 1, badges: [] } as never);
    vi.mocked(getRepoSignals).mockResolvedValue(signals(7)["1"] as never);
    const client = clientWithProductionStaleTime();
    const card = (version: number) => (
      <QueryClientProvider client={client}>
        <Card version={version} />
      </QueryClientProvider>
    );
    const { rerender } = render(card(1));
    await waitFor(() => expect(screen.getByTestId("active-signals")).toHaveTextContent("1"));

    await act(async () => {
      invalidateTrackedRepos(client);
    });
    rerender(card(2));
    await waitFor(() => expect(getRepoSignalsBatch).toHaveBeenCalledTimes(2));
    await act(async () => {
      invalidateTrackedRepos(client);
    });
    await act(async () => {
      answerSecondBatch(signals(2));
    });
    await settle();
    rerender(card(3));
    await waitFor(() => expect(getRepoSignalsBatch).toHaveBeenCalledTimes(3));

    await waitFor(() => expect(screen.getByTestId("active-signals")).toHaveTextContent("7"));
    expect(getContextBadges).toHaveBeenCalled();
  });

  it("a card that mounts after an invalidation, before the re-read completes, reads its own data when the re-read fails", async () => {
    // 列表檢視：失效之後、追蹤清單重讀完成之前捲進畫面的卡片，拿到的是失效前送出那批讀到的
    let failReRead: (reason: Error) => void = () => {};
    vi.mocked(getRepoSignalsBatch)
      .mockResolvedValueOnce(signals(2) as never)
      .mockReturnValueOnce(
        new Promise((_, reject) => {
          failReRead = reject;
        }) as never
      );
    vi.mocked(getContextBadges).mockResolvedValue({ repo_id: 1, badges: [] } as never);
    vi.mocked(getRepoSignals).mockResolvedValue(signals(7)["1"] as never);
    const client = clientWithProductionStaleTime();
    const page = (version: number, showCard: boolean) => (
      <QueryClientProvider client={client}>
        <Page version={version} showCard={showCard} />
      </QueryClientProvider>
    );
    const { rerender } = render(page(1, false));
    await waitFor(() => expect(screen.getByTestId("batch-cell")).toHaveTextContent("2"));

    await act(async () => {
      invalidateTrackedRepos(client);
    });
    rerender(page(1, true));
    await settle();
    rerender(page(2, true));
    await waitFor(() => expect(getRepoSignalsBatch).toHaveBeenCalledTimes(2));
    await act(async () => {
      failReRead(new Error("batch failed"));
    });

    await waitFor(() => expect(screen.getByTestId("active-signals")).toHaveTextContent("7"));
    expect(getContextBadges).toHaveBeenCalled();
  });

  it("a card whose data a batch replaced at the current version does not read it again when another batch fails", async () => {
    // 卡片已經有資料、重讀後換來的一批是目前版本讀到的：之後別的批次失敗、切進退路時已經是最新的，不必每張再讀一次
    vi.mocked(getRepoSignalsBatch)
      .mockResolvedValueOnce(signals(1) as never)
      .mockResolvedValueOnce(signals(2) as never)
      .mockRejectedValue(new Error("batch failed"));
    const client = clientWithProductionStaleTime();
    const card = (version: number, repoIds: number[]) => (
      <QueryClientProvider client={client}>
        <Card version={version} repoIds={repoIds} />
      </QueryClientProvider>
    );
    const { rerender } = render(card(1, ids));
    await waitFor(() => expect(screen.getByTestId("active-signals")).toHaveTextContent("1"));
    await act(async () => {
      invalidateTrackedRepos(client);
    });
    rerender(card(2, ids));
    await waitFor(() => expect(screen.getByTestId("active-signals")).toHaveTextContent("2"));

    rerender(card(2, withSecond));
    await waitFor(() => expect(getRepoSignalsBatch).toHaveBeenCalledTimes(3));
    await settle();

    expect(screen.getByTestId("active-signals")).toHaveTextContent("2");
    expect(getRepoSignals).not.toHaveBeenCalled();
    expect(getContextBadges).not.toHaveBeenCalled();
  });

  it("a card that mounts during the fallback with data read after the last re-read does not read it again", async () => {
    // 退路期間掛上的卡片，手上那格是重讀之後送出的那批讀到的（失敗的是另一批）：已經是最新的，不必每張再讀一次。
    // 先失效並重讀一次：從沒失效過的話（repoCardsInvalidatedAt 是 0），把判斷誤寫成「失效過就一律算過期」也驗不出來
    vi.mocked(getRepoSignalsBatch)
      .mockResolvedValueOnce(signals(1) as never)
      .mockResolvedValueOnce(signals(2) as never)
      .mockRejectedValue(new Error("batch failed"));
    const client = clientWithProductionStaleTime();
    const page = (version: number, repoIds: number[], showCard: boolean) => (
      <QueryClientProvider client={client}>
        <Page version={version} repoIds={repoIds} showCard={showCard} />
      </QueryClientProvider>
    );
    const { rerender } = render(page(1, ids, false));
    await waitFor(() => expect(screen.getByTestId("batch-cell")).toHaveTextContent("1"));
    await act(async () => {
      invalidateTrackedRepos(client);
    });
    rerender(page(2, ids, false));
    await waitFor(() => expect(screen.getByTestId("batch-cell")).toHaveTextContent("2"));

    rerender(page(2, withSecond, false));
    await waitFor(() => expect(screen.getByTestId("batch-owns")).toHaveTextContent("false"));
    rerender(page(2, withSecond, true));
    await settle();

    expect(screen.getByTestId("active-signals")).toHaveTextContent("2");
    expect(getRepoSignals).not.toHaveBeenCalled();
    expect(getContextBadges).not.toHaveBeenCalled();
  });
});
