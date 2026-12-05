/**
 * 回填區塊：讀不到回填狀態時說讀不到並給重試（不說成離線、不停用回填鈕）。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { createElement } from "react";
import type { ReactNode } from "react";
import { act, render, screen, fireEvent, waitFor } from "@testing-library/react";
import { QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { StarHistoryBackfill } from "../StarHistoryBackfill";
import * as apiClient from "../../api/client";
import { createTestQueryClient, queryKeys } from "../../lib/react-query";
import { translations } from "../../i18n/translations";
import { API_ERROR_MESSAGES } from "../../constants/api";

vi.mock("../../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api/client")>();
  return { ...actual, getBackfillStatus: vi.fn(), backfillStarHistory: vi.fn() };
});
// 逾時之後的定期重讀用真的計時器會在測試結束後繼續跑：這裡只看失敗當下那次重讀
vi.mock("../../lib/react-query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/react-query")>()),
  keepRefetchingAfterTimeout: vi.fn(),
}));

const t = translations.en;

function renderBackfill() {
  const client = createTestQueryClient();
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children);
  return render(<StarHistoryBackfill repoId={1} currentStars={100} />, { wrapper });
}

describe("StarHistoryBackfill", () => {
  beforeEach(() => {
    vi.mocked(apiClient.getBackfillStatus).mockReset();
  });

  it("says the status could not be loaded and offers a retry, without calling it offline", async () => {
    vi.mocked(apiClient.getBackfillStatus).mockRejectedValue(
      new apiClient.ApiError(500, "Internal server error")
    );
    renderBackfill();

    expect(await screen.findByText(t.starHistory.statusLoadFailed)).toBeInTheDocument();
    expect(
      screen.queryByText(t.starHistory.offlineLabel, { exact: false })
    ).not.toBeInTheDocument();
    // 引擎連得到：回填照常可以按
    expect(screen.getByRole("button", { name: t.starHistory.backfill })).toHaveAttribute(
      "aria-disabled",
      "false"
    );

    fireEvent.click(screen.getByRole("button", { name: t.common.retry }));
    await waitFor(() => expect(apiClient.getBackfillStatus).toHaveBeenCalledTimes(2));
  });

  it("keeps the status on screen and says it was not updated when reading it again fails", async () => {
    // 讀到過之後重讀失敗：「可以回填」那行是之前讀到的、還在畫面上，說「讀不到」的話像是什麼都沒有
    vi.mocked(apiClient.getBackfillStatus)
      .mockResolvedValueOnce({
        repo_id: 1,
        repo_name: "test/repo",
        can_backfill: true,
        current_stars: 100,
        max_stars_allowed: 5000,
        has_backfilled_data: false,
        backfilled_days: 0,
        backfilled_rows: 0,
        message: "",
      })
      .mockRejectedValue(new apiClient.ApiError(500, "Internal server error"));
    const client = createTestQueryClient();
    render(<StarHistoryBackfill repoId={1} currentStars={100} />, {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client }, children),
    });
    expect(await screen.findByText(t.starHistory.eligible)).toBeInTheDocument();

    void client.invalidateQueries({ queryKey: queryKeys.backfill.status(1) });

    expect(await screen.findByText(t.starHistory.statusRefreshFailed)).toBeInTheDocument();
    expect(screen.queryByText(t.starHistory.statusLoadFailed)).not.toBeInTheDocument();
    expect(screen.getByText(t.starHistory.eligible)).toBeInTheDocument();
  });

  it.each([
    [
      "the repository was not found",
      // 404：後端找不到這個 repo（get_repo_or_404，預設也濾掉已封存的）
      () => new apiClient.ApiError(404, "Repository not found"),
      false,
    ],
    [
      "the data engine could not be reached on the first read",
      // 連不上引擎時 queryFn 回上一次的狀態；第一次讀就連不上的話沒有上一次，是 null。之後那次重讀要隔一個
      // macrotask 才回：同一輪 microtask 就 reject 的話，useBackfillStatus 看不到 isFetching 由 true 變 false，
      // 離線狀態收不起來，提示不出來
      () => new apiClient.ApiError(0, "Network error: Load failed"),
      true,
    ],
  ] as const)(
    "says the status could not be loaded when the last read had no status to show (%s)",
    async (_why, firstError, answerLater) => {
      // 讀到過、但讀到的是 null：畫面上沒有狀態那行，重讀失敗時說讀不到，不說「顯示的是之前讀到的內容」
      vi.mocked(apiClient.getBackfillStatus)
        .mockRejectedValueOnce(firstError())
        .mockImplementation(() => {
          const serverError = new apiClient.ApiError(500, "Internal server error");
          return answerLater
            ? new Promise((_, reject) => setTimeout(() => reject(serverError), 20))
            : Promise.reject(serverError);
        });
      const client = createTestQueryClient();
      render(<StarHistoryBackfill repoId={1} currentStars={100} />, {
        wrapper: ({ children }: { children: ReactNode }) =>
          createElement(QueryClientProvider, { client }, children),
      });
      await waitFor(() =>
        expect(client.getQueryState(queryKeys.backfill.status(1))?.status).toBe("success")
      );
      expect(client.getQueryData(queryKeys.backfill.status(1))).toBeNull();
      expect(screen.queryByText(t.starHistory.eligible)).not.toBeInTheDocument();

      void client.invalidateQueries({ queryKey: queryKeys.backfill.status(1) });

      expect(await screen.findByText(t.starHistory.statusLoadFailed)).toBeInTheDocument();
      expect(screen.queryByText(t.starHistory.statusRefreshFailed)).not.toBeInTheDocument();
    }
  );

  it("keeps the retry button in place while retrying before any status was read", async () => {
    // 還沒有資料時重讀，React Query 會把查詢改回 pending：整塊不能被換成「檢查中」，重試鈕要留著顯示重試中
    vi.mocked(apiClient.getBackfillStatus)
      .mockRejectedValueOnce(new apiClient.ApiError(500, "Internal server error"))
      .mockImplementationOnce(() => new Promise(() => {}));
    renderBackfill();
    await screen.findByText(t.starHistory.statusLoadFailed);

    fireEvent.click(screen.getByRole("button", { name: t.common.retry }));

    expect(await screen.findByRole("button", { name: t.common.retrying })).toBeInTheDocument();
    expect(screen.queryByText(t.starHistory.checking)).not.toBeInTheDocument();
  });

  it("keeps the backfill's error when the status is read back successfully", async () => {
    // 回填動作的說明是它自己的：讀回狀態成功只清掉讀狀態那邊的說明（離線），不清掉回填失敗的原因
    // 延遲回應（像真的 HTTP）：立刻回應的 mock 會讓 React Query 把 isFetching 的 true→false 通知合併掉，
    // useBackfillStatus 的 effect 不跑，舊寫法清掉錯誤的那一步也就測不到
    const later = <T,>(settle: () => T) =>
      new Promise<T>((resolve, reject) =>
        setTimeout(() => {
          try {
            resolve(settle());
          } catch (e) {
            reject(e);
          }
        }, 10)
      );
    vi.mocked(apiClient.getBackfillStatus)
      .mockImplementationOnce(() =>
        later(() => {
          throw new apiClient.ApiError(500, "Internal server error");
        })
      )
      .mockImplementation(() =>
        later(() => ({
          repo_id: 1,
          repo_name: "test/repo",
          can_backfill: true,
          current_stars: 100,
          max_stars_allowed: 5000,
          has_backfilled_data: false,
          backfilled_days: 0,
          backfilled_rows: 0,
          message: "",
        }))
      );
    vi.mocked(apiClient.backfillStarHistory).mockRejectedValue(
      new apiClient.ApiError(502, "GitHub authentication failed", "GITHUB_AUTH_FAILED")
    );
    renderBackfill();
    await screen.findByText(t.starHistory.statusLoadFailed);

    fireEvent.click(screen.getByRole("button", { name: t.starHistory.backfill }));
    const reason = t.failure.githubAuth;
    await screen.findByText(reason, { exact: false });

    // 回填失敗後自己會重讀狀態（徽章要跟上）：讀回成功、讀不到的說明消失，回填失敗的原因要還在
    await waitFor(() =>
      expect(screen.queryByText(t.starHistory.statusLoadFailed)).not.toBeInTheDocument()
    );
    expect(screen.getByText(reason, { exact: false })).toBeInTheDocument();
  });

  it.each([
    [
      "stops saying it is unclear once the status read again shows more backfilled rows",
      40,
      30,
      false,
    ],
    // 新的一個 UTC 日抓取過：快照多一列，回填新建的列沒變
    ["keeps saying it is unclear when only a fetch added a row", 11, 0, true],
  ])("after a backfill got no response, %s", async (_label, daysAfter, rowsAfter, stillUnclear) => {
    // 接線：回填動作拿到的是讀到的狀態裡回填新建的列數（按下去時與重讀之後），不是全部的快照列
    const status = (backfilled_days: number, backfilled_rows: number) => ({
      repo_id: 1,
      repo_name: "test/repo",
      can_backfill: true,
      current_stars: 100,
      max_stars_allowed: 5000,
      has_backfilled_data: backfilled_days > 1,
      backfilled_days,
      backfilled_rows,
      message: "",
    });
    let answerReread: (value: ReturnType<typeof status>) => void = () => {};
    vi.mocked(apiClient.getBackfillStatus)
      .mockResolvedValueOnce(status(10, 0))
      .mockImplementation(() => new Promise((resolve) => (answerReread = resolve)));
    vi.mocked(apiClient.backfillStarHistory).mockRejectedValue(
      new apiClient.ApiError(0, API_ERROR_MESSAGES.TIMED_OUT)
    );
    renderBackfill();
    await screen.findByText(t.starHistory.alreadyBackfilled.replace("{days}", "10"));

    fireEvent.click(screen.getByRole("button", { name: t.starHistory.backfill }));
    await screen.findByText(t.starHistory.backfillFailure.timedOut);
    await waitFor(() => expect(apiClient.getBackfillStatus).toHaveBeenCalledTimes(2));
    await act(async () => answerReread(status(daysAfter, rowsAfter)));

    await screen.findByText(t.starHistory.alreadyBackfilled.replace("{days}", String(daysAfter)));
    expect(screen.queryByText(t.starHistory.backfillFailure.timedOut) !== null).toBe(stillUnclear);
  });

  it("says the status is offline when the engine can't be reached", async () => {
    vi.mocked(apiClient.getBackfillStatus).mockRejectedValue(
      new apiClient.ApiError(0, "Network error: Load failed")
    );
    renderBackfill();

    // 第一次讀就連不上：沒有之前讀到的狀態可以顯示，不說「顯示快取資料」
    expect(await screen.findByText(t.starHistory.offlineNoStatus)).toBeInTheDocument();
    expect(screen.queryByText(t.starHistory.offline)).not.toBeInTheDocument();
    // 不能回填，但不用原生 disabled（按下回填之後才發現離線時，焦點還在這顆上）
    const backfill = screen.getByRole("button", { name: t.starHistory.backfill });
    expect(backfill).toHaveAttribute("aria-disabled", "true");
    expect(backfill).not.toBeDisabled();
  });

  it("shows it is checking while the first read waits for the connection", () => {
    // sidecar 斷線時查詢暫停：還沒讀到狀態，不能只畫一顆回填鈕（看起來像讀完了、可以回填）
    vi.mocked(apiClient.getBackfillStatus).mockResolvedValue({
      repo_id: 1,
      repo_name: "test/repo",
      can_backfill: true,
      current_stars: 100,
      max_stars_allowed: 5000,
      has_backfilled_data: false,
      backfilled_days: 0,
      backfilled_rows: 0,
      message: "",
    });
    onlineManager.setOnline(false);
    try {
      renderBackfill();

      expect(screen.getByText(t.starHistory.checking)).toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: t.starHistory.backfill })
      ).not.toBeInTheDocument();
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it("shows the offline retry as busy while it reads again", async () => {
    // 離線時的 ↻：按下去在重讀的期間標成進行中、不再接受點擊，不然看起來沒反應、再按又從頭讀。
    // 用 aria-disabled、不停用：焦點要留在按鈕上
    vi.mocked(apiClient.getBackfillStatus)
      .mockRejectedValueOnce(new apiClient.ApiError(0, "Network error: Load failed"))
      .mockImplementationOnce(() => new Promise(() => {}));
    renderBackfill();
    await screen.findByText(t.starHistory.offlineNoStatus);
    const retry = screen.getByRole("button", { name: t.common.retry });
    expect(retry).not.toHaveAttribute("aria-disabled", "true");

    fireEvent.click(retry);

    await waitFor(() =>
      expect(screen.getByRole("button", { name: t.common.retry })).toHaveAttribute(
        "aria-disabled",
        "true"
      )
    );
    const busy = screen.getByRole("button", { name: t.common.retry });
    expect(busy).not.toBeDisabled();
    expect(busy).toHaveTextContent("...");
    fireEvent.click(busy);
    expect(apiClient.getBackfillStatus).toHaveBeenCalledTimes(2);
  });
});
