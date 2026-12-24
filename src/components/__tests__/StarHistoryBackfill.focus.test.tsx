/**
 * 回填區塊離線時按「重試」、重新連上之後重試鈕拿掉，鍵盤焦點移到哪裡。
 * 回填區塊與 useBackfillStatus 用真的，回填狀態的 API 換成假的。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import { StarHistoryBackfill } from "../StarHistoryBackfill";
import { PageTitle } from "../PageTitle";
import * as apiClient from "../../api/client";
import type { BackfillStatus } from "../../api/client";
import { createTestQueryClient } from "../../lib/react-query";
import { translations } from "../../i18n/translations";

vi.mock("../../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api/client")>();
  return { ...actual, getBackfillStatus: vi.fn(), backfillStarHistory: vi.fn() };
});

const t = translations.en;

const status = (overrides: Partial<BackfillStatus> = {}): BackfillStatus => ({
  repo_id: 1,
  repo_name: "test/repo",
  can_backfill: true,
  current_stars: 100,
  max_stars_allowed: 5000,
  has_backfilled_data: false,
  backfilled_days: 0,
  backfilled_rows: 0,
  message: "",
  ...overrides,
});

const offline = () => new apiClient.ApiError(0, "Network error: Load failed");

/** 第一次讀就連不上（離線），用鍵盤按離線時的重試；重讀的結果由 next 決定 */
async function retryAfterOffline(next: () => Promise<BackfillStatus>) {
  vi.mocked(apiClient.getBackfillStatus).mockRejectedValueOnce(offline()).mockImplementation(next);
  const user = userEvent.setup();
  render(
    <QueryClientProvider client={createTestQueryClient()}>
      <main data-focus-region>
        <PageTitle>Watchlist</PageTitle>
        <StarHistoryBackfill repoId={1} currentStars={100} />
      </main>
    </QueryClientProvider>
  );
  await screen.findByText(t.starHistory.offlineNoStatus);
  const retry = screen.getByRole("button", { name: t.common.retry });
  retry.focus();
  await user.keyboard("{Enter}");
  await waitFor(() => expect(retry).not.toBeInTheDocument());
}

describe("StarHistoryBackfill focus after the offline retry goes away", () => {
  beforeEach(() => {
    vi.mocked(apiClient.getBackfillStatus).mockReset();
  });

  it("moves to the status it read", async () => {
    // 焦點不移到回填鈕：按下去會開始回填
    await retryAfterOffline(() => Promise.resolve(status()));

    const badge = await screen.findByText(t.starHistory.eligible);
    await waitFor(() => expect(badge.closest(".backfill-info")).toHaveFocus());
  });

  it("moves to the backfill button when there is no status to show", async () => {
    // 404：後端找不到這個 repo，沒有狀態可以顯示，畫面上只剩回填鈕
    await retryAfterOffline(() => Promise.reject(new apiClient.ApiError(404, "Not found")));

    await waitFor(() =>
      expect(screen.getByRole("button", { name: t.starHistory.backfill })).toHaveFocus()
    );
  });

  it("moves to the page title when the status it read says the repo cannot be backfilled", async () => {
    // 回填區塊整塊不畫：重試鈕的兩個落點都跟著不在
    await retryAfterOffline(() => Promise.resolve(status({ can_backfill: false })));

    await waitFor(() => expect(screen.getByRole("heading", { name: "Watchlist" })).toHaveFocus());
    expect(screen.queryByRole("button", { name: t.starHistory.backfill })).toBeNull();
  });
});

/**
 * 每張卡的星數圖表下面各有一個回填區塊，同一頁可能有好幾個：第一塊照 first 讀，第二塊第一次讀就連不上，
 * 用鍵盤按第二塊的重試，重讀的結果由 secondRetry 決定。落點都要在第二塊（或頁首標題），焦點不移到第一塊
 */
async function retrySecondOfTwo(
  first: () => Promise<BackfillStatus>,
  secondRetry: () => Promise<BackfillStatus>
) {
  let secondReads = 0;
  vi.mocked(apiClient.getBackfillStatus).mockImplementation((repoId: number) => {
    if (repoId === 1) return first();
    secondReads += 1;
    return secondReads === 1 ? Promise.reject(offline()) : secondRetry();
  });
  const user = userEvent.setup();
  render(
    <QueryClientProvider client={createTestQueryClient()}>
      <main data-focus-region>
        <PageTitle>Watchlist</PageTitle>
        <section aria-label="first">
          <StarHistoryBackfill repoId={1} currentStars={100} />
        </section>
        <section aria-label="second">
          <StarHistoryBackfill repoId={2} currentStars={100} />
        </section>
      </main>
    </QueryClientProvider>
  );
  const firstBlock = screen.getByRole("region", { name: "first" });
  const secondBlock = screen.getByRole("region", { name: "second" });
  await waitFor(() => expect(within(firstBlock).queryByText(t.starHistory.checking)).toBeNull());
  await within(secondBlock).findByText(t.starHistory.offlineNoStatus);

  const retry = within(secondBlock).getByRole("button", { name: t.common.retry });
  retry.focus();
  await user.keyboard("{Enter}");
  await waitFor(() => expect(retry).not.toBeInTheDocument());
  return { firstBlock, secondBlock };
}

describe("StarHistoryBackfill focus after the offline retry goes away, with another block on the page", () => {
  beforeEach(() => {
    vi.mocked(apiClient.getBackfillStatus).mockReset();
  });

  it("moves to the status in its own block when the other block shows one too", async () => {
    const { firstBlock, secondBlock } = await retrySecondOfTwo(
      () => Promise.resolve(status()),
      () => Promise.resolve(status({ repo_id: 2 }))
    );
    expect(within(firstBlock).getByText(t.starHistory.eligible)).toBeInTheDocument();

    const badge = await within(secondBlock).findByText(t.starHistory.eligible);
    await waitFor(() => expect(badge.closest(".backfill-info")).toHaveFocus());
  });

  it("moves to its own backfill button when it has no status to show and the other block shows one", async () => {
    const { firstBlock, secondBlock } = await retrySecondOfTwo(
      () => Promise.resolve(status()),
      () => Promise.reject(new apiClient.ApiError(404, "Not found"))
    );
    expect(within(firstBlock).getByText(t.starHistory.eligible)).toBeInTheDocument();

    await waitFor(() =>
      expect(
        within(secondBlock).getByRole("button", { name: t.starHistory.backfill })
      ).toHaveFocus()
    );
  });

  it("moves to the page title when its repo cannot be backfilled and the other block shows a status", async () => {
    const { firstBlock } = await retrySecondOfTwo(
      () => Promise.resolve(status()),
      () => Promise.resolve(status({ repo_id: 2, can_backfill: false }))
    );
    expect(within(firstBlock).getByText(t.starHistory.eligible)).toBeInTheDocument();

    await waitFor(() => expect(screen.getByRole("heading", { name: "Watchlist" })).toHaveFocus());
  });

  it("moves to the page title, not the other block's backfill button, when its repo cannot be backfilled", async () => {
    // 焦點移到別塊的回填鈕的話，按 Enter 會替另一個 repo 開始回填
    const { firstBlock } = await retrySecondOfTwo(
      () => Promise.reject(new apiClient.ApiError(404, "Not found")),
      () => Promise.resolve(status({ repo_id: 2, can_backfill: false }))
    );
    expect(
      within(firstBlock).getByRole("button", { name: t.starHistory.backfill })
    ).toBeInTheDocument();

    await waitFor(() => expect(screen.getByRole("heading", { name: "Watchlist" })).toHaveFocus());
  });
});
