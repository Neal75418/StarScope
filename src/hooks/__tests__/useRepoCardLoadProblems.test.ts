/**
 * 卡片自己讀的徽章與訊號數有讀不到的：追蹤清單上方說一句、給一個重試。
 * 批次失敗時卡片改走自己讀，通常整批一起壞；每張卡各說一次會洗版，所以合起來看。
 */
import { describe, it, expect, vi } from "vitest";
import { createElement } from "react";
import type { ReactNode } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider, useQuery } from "@tanstack/react-query";
import { createTestQueryClient, queryKeys } from "../../lib/react-query";
import { useRepoCardLoadProblems } from "../useRepoCardLoadProblems";

function wrapperFor(client: ReturnType<typeof createTestQueryClient>) {
  return ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children);
}

const fail = () => Promise.reject(new Error("HTTP 500"));
const ok =
  <T>(value: T) =>
  () =>
    Promise.resolve(value);

describe("useRepoCardLoadProblems", () => {
  it("reports nothing while every card read went through", async () => {
    const client = createTestQueryClient();
    const { result } = renderHook(
      () => {
        useQuery({ queryKey: queryKeys.repoCard.badges(1), queryFn: ok([]) });
        useQuery({ queryKey: queryKeys.repoCard.signals(1), queryFn: ok([]) });
        return useRepoCardLoadProblems();
      },
      { wrapper: wrapperFor(client) }
    );
    await waitFor(() =>
      expect(client.getQueryState(queryKeys.repoCard.signals(1))?.status).toBe("success")
    );
    expect(result.current.failed).toBe(false);
  });

  it.each([
    ["badges", (id: number) => queryKeys.repoCard.badges(id)],
    ["signals", (id: number) => queryKeys.repoCard.signals(id)],
  ] as const)(
    "reports a card whose %s could not be read, as never loaded",
    async (_what, failingKey) => {
      const client = createTestQueryClient();
      const { result } = renderHook(
        () => {
          useQuery({ queryKey: failingKey(1), queryFn: fail });
          useQuery({ queryKey: queryKeys.repoCard.badges(2), queryFn: ok([]) });
          return useRepoCardLoadProblems();
        },
        { wrapper: wrapperFor(client) }
      );
      await waitFor(() => expect(result.current.failed).toBe(true));
      expect(result.current.showingEarlier).toBe(false);
      expect(result.current.inProgress).toBe(false);
    }
  );

  it("says what is shown was loaded earlier when every failed card had been read before", async () => {
    const client = createTestQueryClient();
    let answer = ok<unknown[]>([]);
    const { result } = renderHook(
      () => {
        useQuery({ queryKey: queryKeys.repoCard.badges(1), queryFn: () => answer() });
        return useRepoCardLoadProblems();
      },
      { wrapper: wrapperFor(client) }
    );
    await waitFor(() =>
      expect(client.getQueryState(queryKeys.repoCard.badges(1))?.status).toBe("success")
    );

    answer = fail;
    await act(async () => {
      await client.refetchQueries({ queryKey: queryKeys.repoCard.badges(1) });
    });

    await waitFor(() => expect(result.current.failed).toBe(true));
    expect(result.current.showingEarlier).toBe(true);
  });

  it("does not say it is showing what was loaded earlier when one of the failed cards never loaded", async () => {
    const client = createTestQueryClient();
    let answer = ok<unknown[]>([]);
    const { result } = renderHook(
      () => {
        useQuery({ queryKey: queryKeys.repoCard.badges(1), queryFn: () => answer() });
        useQuery({ queryKey: queryKeys.repoCard.badges(2), queryFn: fail });
        return useRepoCardLoadProblems();
      },
      { wrapper: wrapperFor(client) }
    );
    await waitFor(() =>
      expect(client.getQueryState(queryKeys.repoCard.badges(1))?.status).toBe("success")
    );
    answer = fail;
    await act(async () => {
      await client.refetchQueries({ queryKey: queryKeys.repoCard.badges(1) });
    });

    await waitFor(() =>
      expect(client.getQueryState(queryKeys.repoCard.badges(1))?.status).toBe("error")
    );
    expect(result.current.failed).toBe(true);
    expect(result.current.showingEarlier).toBe(false);
  });

  it.each([
    // 卡片已經卸載（清單捲走、換頁）：畫面上沒有這張卡
    ["no card shows it any more", true],
    // 批次又接手了（卡片的查詢停用）：畫面上等的是批次的資料
    ["the batch has taken over again", false],
  ] as const)("ignores a failed card read when %s", async (_when, unmount) => {
    const client = createTestQueryClient();
    let enabled = true;
    const card = renderHook(
      () => useQuery({ queryKey: queryKeys.repoCard.badges(1), queryFn: fail, enabled }),
      { wrapper: wrapperFor(client) }
    );
    const { result, rerender } = renderHook(
      (batch: { batchOwnsData: boolean; batchLoading: boolean }) => useRepoCardLoadProblems(batch),
      {
        wrapper: wrapperFor(client),
        initialProps: { batchOwnsData: false, batchLoading: false },
      }
    );
    await waitFor(() => expect(result.current.failed).toBe(true));

    if (unmount) {
      card.unmount();
    } else {
      enabled = false;
      card.rerender();
      rerender({ batchOwnsData: true, batchLoading: false });
    }

    await waitFor(() => expect(result.current.failed).toBe(false));
  });

  type Props = { enabled: boolean; batchOwnsData: boolean; batchLoading: boolean };
  function renderCard(queryFn: () => Promise<unknown>) {
    const client = createTestQueryClient();
    return {
      client,
      ...renderHook(
        ({ enabled, batchOwnsData, batchLoading }: Props) => {
          useQuery({ queryKey: queryKeys.repoCard.badges(1), queryFn, enabled });
          return useRepoCardLoadProblems({ batchOwnsData, batchLoading });
        },
        {
          wrapper: wrapperFor(client),
          initialProps: { enabled: true, batchOwnsData: false, batchLoading: false },
        }
      ),
    };
  }

  it("keeps saying so, as retrying, while the batch that took over has not come back yet", async () => {
    // 批次一送出就接手（卡片的查詢停用），回來之前卡片上還是沒有徽章：說明不收起來再冒出來，清單也不跟著跳
    const { result, rerender } = renderCard(fail);
    await waitFor(() => expect(result.current.failed).toBe(true));
    expect(result.current.inProgress).toBe(false);

    rerender({ enabled: false, batchOwnsData: true, batchLoading: true });
    expect(result.current.failed).toBe(true);
    expect(result.current.inProgress).toBe(true);

    // 批次回來了（成功）：卡片的查詢照樣停用，畫面上的是批次的資料
    rerender({ enabled: false, batchOwnsData: true, batchLoading: false });
    expect(result.current.failed).toBe(false);
  });

  it("does not hold a notice while the batch is in flight when nothing had failed", () => {
    const client = createTestQueryClient();
    const { result } = renderHook(
      () => useRepoCardLoadProblems({ batchOwnsData: true, batchLoading: true }),
      { wrapper: wrapperFor(client) }
    );
    expect(result.current.failed).toBe(false);
  });

  it("does not keep saying it is retrying while only a superseded batch is still out and the cards read fine", async () => {
    // 被取代的舊批次不中止：它還在途、最新那批已經失敗時，卡片早就自己讀完了，說明要照卡片讀到的收起
    let answer: () => Promise<unknown> = fail;
    const { client, result, rerender } = renderCard(() => answer());
    await waitFor(() => expect(result.current.failed).toBe(true));

    answer = ok([]);
    rerender({ enabled: true, batchOwnsData: false, batchLoading: true });
    await act(async () => {
      await client.refetchQueries({ queryKey: queryKeys.repoCard.badges(1) });
    });

    await waitFor(() =>
      expect(client.getQueryState(queryKeys.repoCard.badges(1))?.status).toBe("success")
    );
    expect(result.current.failed).toBe(false);
  });

  it("does not drop the notice in the render where the batch gives up, before the cards read again", async () => {
    // 批次放棄的那一次 render，卡片的查詢還沒在 effect 裡改回啟用：說明在這一下掉了的話焦點會掉、清單會跳
    const { result, rerender } = renderCard(fail);
    await waitFor(() => expect(result.current.failed).toBe(true));
    rerender({ enabled: false, batchOwnsData: true, batchLoading: true });

    rerender({ enabled: false, batchOwnsData: false, batchLoading: false });

    expect(result.current.failed).toBe(true);
    // 下一刻卡片改回啟用就會重讀：按鈕不從「重試中」閃回「重試」
    expect(result.current.inProgress).toBe(true);
  });

  it("is not in progress while only some of the failed cards are being read again", async () => {
    // 重試鈕在重試中不吃點擊：還有讀不到的卡沒人在重讀時，按鈕要能按
    const client = createTestQueryClient();
    const second = vi.fn(fail);
    const { result } = renderHook(
      () => {
        useQuery({ queryKey: queryKeys.repoCard.badges(1), queryFn: fail });
        useQuery({ queryKey: queryKeys.repoCard.badges(2), queryFn: second });
        return useRepoCardLoadProblems();
      },
      { wrapper: wrapperFor(client) }
    );
    await waitFor(() =>
      expect(client.getQueryState(queryKeys.repoCard.badges(2))?.status).toBe("error")
    );
    second.mockImplementation(() => new Promise(() => {}));

    act(() => {
      void client.refetchQueries({ queryKey: queryKeys.repoCard.badges(2) });
    });

    await waitFor(() =>
      expect(client.getQueryState(queryKeys.repoCard.badges(2))?.fetchStatus).toBe("fetching")
    );
    expect(result.current.failed).toBe(true);
    expect(result.current.inProgress).toBe(false);
  });

  it("retries a card that had been read before and then failed", async () => {
    const client = createTestQueryClient();
    const read = vi.fn(ok<unknown[]>([]));
    const { result } = renderHook(
      () => {
        useQuery({ queryKey: queryKeys.repoCard.badges(1), queryFn: read });
        return useRepoCardLoadProblems();
      },
      { wrapper: wrapperFor(client) }
    );
    await waitFor(() =>
      expect(client.getQueryState(queryKeys.repoCard.badges(1))?.status).toBe("success")
    );
    read.mockImplementation(fail);
    await act(async () => {
      await client.refetchQueries({ queryKey: queryKeys.repoCard.badges(1) });
    });
    await waitFor(() => expect(result.current.showingEarlier).toBe(true));
    expect(read).toHaveBeenCalledTimes(2);

    act(() => result.current.retry());

    await waitFor(() => expect(read).toHaveBeenCalledTimes(3));
  });

  it("ignores the HN discussion panel, which says so itself", async () => {
    const client = createTestQueryClient();
    const { result } = renderHook(
      () => {
        useQuery({ queryKey: queryKeys.repoCard.hnDiscussions(1), queryFn: fail });
        return useRepoCardLoadProblems();
      },
      { wrapper: wrapperFor(client) }
    );
    await waitFor(() =>
      expect(client.getQueryState(queryKeys.repoCard.hnDiscussions(1))?.status).toBe("error")
    );
    expect(result.current.failed).toBe(false);
  });

  it("retries only the failed card reads, and is in progress until they come back", async () => {
    const client = createTestQueryClient();
    const failing = vi.fn(fail);
    const working = vi.fn(ok([]));
    const { result } = renderHook(
      () => {
        useQuery({ queryKey: queryKeys.repoCard.badges(1), queryFn: failing });
        useQuery({ queryKey: queryKeys.repoCard.signals(1), queryFn: working });
        return useRepoCardLoadProblems();
      },
      { wrapper: wrapperFor(client) }
    );
    await waitFor(() => expect(result.current.failed).toBe(true));
    expect(failing).toHaveBeenCalledTimes(1);
    expect(working).toHaveBeenCalledTimes(1);

    failing.mockImplementation(() => new Promise(() => {}));
    act(() => result.current.retry());

    await waitFor(() => expect(result.current.inProgress).toBe(true));
    // 還沒有資料時一重試，React Query 就把 error 清掉：說明與重試鈕要照樣留著
    expect(result.current.failed).toBe(true);
    expect(failing).toHaveBeenCalledTimes(2);
    expect(working).toHaveBeenCalledTimes(1);
  });
});
