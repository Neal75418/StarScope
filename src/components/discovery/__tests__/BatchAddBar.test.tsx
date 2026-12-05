/**
 * BatchAddBar 的單元測試：批次加入的每一種結果各顯示什麼、留不留在選取模式。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { userEvent } from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import { createTestQueryClient, queryKeys } from "../../../lib/react-query";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ApiError } from "../../../api/types";
import type { BatchFailureCode, BatchImportResult } from "../../../api/types";
import {
  BATCH_ADD_FOLLOWUP_INTERVAL_MS,
  BATCH_ADD_MAX_REPOS,
  BATCH_ADD_TIMEOUT_MS,
} from "../../../constants/api";
import { BatchAddBar } from "../BatchAddBar";
import { ToastProvider } from "../../Toast";

const mockBatchAddRepos = vi.fn();
vi.mock("../../../api/client", () => ({
  batchAddRepos: (...args: unknown[]) => mockBatchAddRepos(...args),
}));

const repos = [
  { id: 1, owner: "a", name: "b" },
  { id: 2, owner: "c", name: "d" },
];
/** 送給後端的只有名稱：id 是做完時從選取拿掉用的 */
const sentRepos = [
  { owner: "a", name: "b" },
  { owner: "c", name: "d" },
];

/** 批次結果；沒寫到的欄位是 0，總數預設是選取的兩筆。failures 預設每一個沒加入的都是 UNEXPECTED */
function batchResult(counts: {
  success?: number;
  skipped?: number;
  failed?: number;
  total?: number;
  rate_limited?: boolean;
  failures?: BatchImportResult["failures"];
}): BatchImportResult {
  const failed = counts.failed ?? counts.failures?.length ?? 0;
  return {
    total: repos.length,
    success: 0,
    skipped: 0,
    rate_limited: false,
    ...counts,
    failed,
    failures:
      counts.failures ??
      Array.from({ length: failed }, (_, i) => ({ full_name: `x/${i}`, code: "UNEXPECTED" })),
  };
}

/** 每一個沒加入的都是同一個原因 */
function failuresOf(code: BatchFailureCode, count: number): BatchImportResult["failures"] {
  return Array.from({ length: count }, (_, i) => ({ full_name: `x/${i}`, code }));
}

function renderBar(
  props: Partial<React.ComponentProps<typeof BatchAddBar>> = {},
  client = createTestQueryClient()
) {
  const ui: ReactElement = <BatchAddBar selectedRepos={repos} onDone={vi.fn()} {...props} />;
  // 用真的 ToastProvider：mock 掉 useToast 只能驗「有呼叫」，看不出訊息有沒有出現在畫面上
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>{ui}</ToastProvider>
    </QueryClientProvider>
  );
}

/** 畫面上某一類 toast 的文字；沒有這類 toast 時是空陣列。 */
function shownToasts(type: "success" | "warning" | "error" | "info"): string[] {
  return [...document.querySelectorAll(`.toast-${type} .toast-message`)].map(
    (el) => el.textContent ?? ""
  );
}

describe("BatchAddBar", () => {
  beforeEach(() => {
    mockBatchAddRepos.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders nothing when nothing is selected", () => {
    renderBar({ selectedRepos: [] });
    // 外層的 ToastProvider 有常駐的空容器，所以看的是這條 bar 自己的內容
    expect(screen.queryByText(/selected/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("shows the count and the add button", () => {
    renderBar();
    expect(screen.getByText("2 selected")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add 2 to Watchlist" })).toBeInTheDocument();
  });

  it("all succeed: success toast and leaves selection mode", async () => {
    const onDone = vi.fn();
    mockBatchAddRepos.mockResolvedValue(batchResult({ success: 2 }));
    renderBar({ onDone });

    await userEvent.setup().click(screen.getByRole("button", { name: "Add 2 to Watchlist" }));

    await waitFor(() => expect(onDone).toHaveBeenCalledWith([1, 2]));
    expect(mockBatchAddRepos).toHaveBeenCalledWith(sentRepos);
    expect(shownToasts("success")).toEqual(["Added 2 to your watchlist"]);
    expect(shownToasts("warning")).toEqual([]);
    expect(shownToasts("error")).toEqual([]);
  });

  it("finishes with the onDone it had when pressed, after selection mode was left and entered again", async () => {
    // 處理中離開選取模式時這一列卸載，重新進入時掛上新的一個、拿到新一段選取的 onDone（見 useSelectionMode）：
    // 舊的那一個做完時用自己按下時那一個，只動那一段的選取
    const firstDone = vi.fn();
    const laterDone = vi.fn();
    let settle: (result: BatchImportResult) => void = () => {};
    mockBatchAddRepos.mockReturnValue(
      new Promise<BatchImportResult>((resolve) => {
        settle = resolve;
      })
    );
    const client = createTestQueryClient();
    const { rerender } = renderBar({ onDone: firstDone }, client);

    await userEvent.setup().click(screen.getByRole("button", { name: "Add 2 to Watchlist" }));
    rerender(
      <QueryClientProvider client={client}>
        <ToastProvider>
          <BatchAddBar key="later" selectedRepos={repos} onDone={laterDone} />
        </ToastProvider>
      </QueryClientProvider>
    );
    await act(async () => {
      settle(batchResult({ success: 2 }));
    });

    await waitFor(() => expect(firstDone).toHaveBeenCalledWith([1, 2]));
    expect(laterDone).not.toHaveBeenCalled();
  });

  it("some were already tracked and none failed: still a success, says how many were already there", async () => {
    // 本來就在追蹤清單的不算失敗：後端把它們算在 skipped，不在 success 也不在 failed
    const onDone = vi.fn();
    mockBatchAddRepos.mockResolvedValue(batchResult({ success: 1, skipped: 1 }));
    renderBar({ onDone });

    await userEvent.setup().click(screen.getByRole("button", { name: "Add 2 to Watchlist" }));

    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(shownToasts("success")).toEqual(["Added 1. Already on your watchlist: 1."]);
    expect(shownToasts("warning")).toEqual([]);
    expect(shownToasts("error")).toEqual([]);
  });

  it("everything was already tracked: says so instead of reporting an error", async () => {
    const onDone = vi.fn();
    mockBatchAddRepos.mockResolvedValue(batchResult({ skipped: 2 }));
    renderBar({ onDone });

    await userEvent.setup().click(screen.getByRole("button", { name: "Add 2 to Watchlist" }));

    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(shownToasts("info")).toEqual(["Everything you selected is already on your watchlist"]);
    expect(shownToasts("error")).toEqual([]);
  });

  it("some fail: warning toast with the count, stays in selection mode for retry", async () => {
    const onDone = vi.fn();
    mockBatchAddRepos.mockResolvedValue(batchResult({ success: 1, failed: 1 }));
    renderBar({ onDone });

    await userEvent.setup().click(screen.getByRole("button", { name: "Add 2 to Watchlist" }));

    await waitFor(() =>
      expect(shownToasts("warning")).toEqual([
        "Added 1; 1 not added. Press the button again to retry.",
      ])
    );
    expect(onDone).not.toHaveBeenCalled();
    expect(shownToasts("success")).toEqual([]);
  });

  it("retrying after a partial failure: accounts for the ones already added instead of saying 0 were added", async () => {
    // 部分沒加入之後照提示再按一次：上次加入的那個這次算在 skipped，沒加入的又失敗
    const onDone = vi.fn();
    mockBatchAddRepos.mockResolvedValue(batchResult({ skipped: 1, failed: 1 }));
    renderBar({ onDone });

    await userEvent.setup().click(screen.getByRole("button", { name: "Add 2 to Watchlist" }));

    await waitFor(() =>
      expect(shownToasts("warning")).toEqual([
        "Added: 0. Already on your watchlist: 1. Not added: 1. Press the button again to retry.",
      ])
    );
    expect(onDone).not.toHaveBeenCalled();
  });

  it("some added, some already tracked, some failed: says all three counts", async () => {
    mockBatchAddRepos.mockResolvedValue(
      batchResult({ success: 1, skipped: 1, failed: 1, total: 3 })
    );
    renderBar();

    await userEvent.setup().click(screen.getByRole("button", { name: "Add 2 to Watchlist" }));

    await waitFor(() =>
      expect(shownToasts("warning")).toEqual([
        "Added: 1. Already on your watchlist: 1. Not added: 1. Press the button again to retry.",
      ])
    );
  });

  // GitHub 限流時後端停止送出：叫人「再按一次重試」會馬上又撞上，要說是配額用完、稍後再試
  it("stopped by GitHub's limit: says the quota is used up instead of suggesting to press again", async () => {
    const onDone = vi.fn();
    mockBatchAddRepos.mockResolvedValue(
      batchResult({ success: 1, failures: failuresOf("GITHUB_RATE_LIMIT", 1), rate_limited: true })
    );
    renderBar({ onDone });

    await userEvent.setup().click(screen.getByRole("button", { name: "Add 2 to Watchlist" }));

    await waitFor(() =>
      expect(shownToasts("warning")).toEqual([
        "Added 1; 1 not added because GitHub's API quota is used up. Try again later.",
      ])
    );
    expect(onDone).not.toHaveBeenCalled();
  });

  it("stopped by GitHub's limit with some already tracked: says all three counts and why", async () => {
    mockBatchAddRepos.mockResolvedValue(
      batchResult({
        success: 1,
        skipped: 1,
        total: 3,
        failures: failuresOf("GITHUB_RATE_LIMIT", 1),
        rate_limited: true,
      })
    );
    renderBar();

    await userEvent.setup().click(screen.getByRole("button", { name: "Add 2 to Watchlist" }));

    await waitFor(() =>
      expect(shownToasts("warning")).toEqual([
        "Added: 1. Already on your watchlist: 1. Not added: 1 — GitHub's API quota is used up. Try again later.",
      ])
    );
  });

  it("stopped by GitHub's limit before anything was added: an error toast that says why", async () => {
    mockBatchAddRepos.mockResolvedValue(
      batchResult({ failures: failuresOf("GITHUB_RATE_LIMIT", 2), rate_limited: true })
    );
    renderBar();

    await userEvent.setup().click(screen.getByRole("button", { name: "Add 2 to Watchlist" }));

    await waitFor(() =>
      expect(shownToasts("error")).toEqual([
        "Added 0; 2 not added because GitHub's API quota is used up. Try again later.",
      ])
    );
    expect(shownToasts("warning")).toEqual([]);
  });

  // 限流之外還有別的原因沒加入的：配額的數字只算限流的那幾個，別的原因另外說（找不到的稍後再試也不會好）
  it.each<[string, { skipped: number; total: number }, string]>([
    [
      "",
      { skipped: 0, total: 3 },
      "Added 1; 1 not added because GitHub's API quota is used up. Try again later.",
    ],
    [
      " and some already tracked",
      { skipped: 1, total: 4 },
      "Added: 1. Already on your watchlist: 1. Not added: 1 — GitHub's API quota is used up. Try again later.",
    ],
  ])(
    "stopped by GitHub's limit after one wasn't found%s: says the two reasons apart",
    async (_label, counts, quotaPart) => {
      mockBatchAddRepos.mockResolvedValue(
        batchResult({
          success: 1,
          ...counts,
          rate_limited: true,
          failures: [
            { full_name: "x/gone", code: "GITHUB_NOT_FOUND" },
            { full_name: "x/late", code: "GITHUB_RATE_LIMIT" },
          ],
        })
      );
      renderBar();

      await userEvent.setup().click(screen.getByRole("button", { name: "Add 2 to Watchlist" }));

      await waitFor(() =>
        expect(shownToasts("warning")).toEqual([
          `${quotaPart} Not added for other reasons: 1. GitHub can't find the ones not added — they may have been deleted, renamed or made private.`,
        ])
      );
    }
  );

  // 限流停下時，別的原因的說法不能叫人馬上再按或現在逐一加入：那樣會再撞上限流
  it.each<[string, BatchImportResult["failures"], string]>([
    [
      "something unexpected",
      [{ full_name: "x/odd", code: "UNEXPECTED" }],
      "Not added for other reasons: 1. Try them again later as well.",
    ],
    [
      "GitHub refusing",
      [{ full_name: "x/refused", code: "GITHUB_FORBIDDEN" }],
      "Not added for other reasons: 1. GitHub refused them — it may be a permissions problem or too many requests in a short time. Try again later; if it keeps happening, check the GitHub connection in Settings.",
    ],
    [
      "different reasons",
      [
        { full_name: "x/gone", code: "GITHUB_NOT_FOUND" },
        { full_name: "x/held", code: "NAME_HELD" },
      ],
      "Not added for other reasons: 2. They failed for different reasons — once the quota is back, add them one at a time from their cards to see each reason.",
    ],
  ])(
    "stopped by GitHub's limit after others failed for %s: says to wait for the quota",
    async (_label, others, otherPart) => {
      mockBatchAddRepos.mockResolvedValue(
        batchResult({
          success: 1,
          total: others.length + 2,
          rate_limited: true,
          failures: [...others, { full_name: "x/late", code: "GITHUB_RATE_LIMIT" }],
        })
      );
      renderBar();

      await userEvent.setup().click(screen.getByRole("button", { name: "Add 2 to Watchlist" }));

      await waitFor(() =>
        expect(shownToasts("warning")).toEqual([
          `Added 1; 1 not added because GitHub's API quota is used up. Try again later. ${otherPart}`,
        ])
      );
    }
  );

  it("all fail: error toast, stays in selection mode", async () => {
    const onDone = vi.fn();
    mockBatchAddRepos.mockResolvedValue(batchResult({ failed: 2 }));
    renderBar({ onDone });

    await userEvent.setup().click(screen.getByRole("button", { name: "Add 2 to Watchlist" }));

    await waitFor(() =>
      expect(shownToasts("error")).toEqual([
        "Nothing was added (2 selected). Press the button again to retry.",
      ])
    );
    expect(onDone).not.toHaveBeenCalled();
    expect(shownToasts("success")).toEqual([]);
    expect(shownToasts("warning")).toEqual([]);
  });

  it("times out: says it is still processing and refetches the tracked repos", async () => {
    // 逾時時伺服器還在逐筆加入：說「發生錯誤」會讓人以為沒加入，名單也要重抓才看得到結果。
    // 逾時後會排 5 分鐘的定期重抓：用 fake timers，測試結束時（afterEach）一起丟掉，不會留在 worker 裡跑
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockBatchAddRepos.mockRejectedValue(new ApiError(0, "Request timed out"));
    const client = createTestQueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    renderBar({}, client);

    await userEvent
      .setup({ advanceTimers: vi.advanceTimersByTime })
      .click(screen.getByRole("button", { name: "Add 2 to Watchlist" }));

    // 不確定有沒有做完：跟其他寫入逾時一樣是 warning（留 10 秒；info 4 秒就消失）
    await waitFor(() =>
      expect(shownToasts("warning")).toEqual([
        "Still adding — your watchlist will update over the next few minutes",
      ])
    );
    expect(shownToasts("info")).toEqual([]);
    expect(shownToasts("error")).toEqual([]);
    expect(invalidate).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: queryKeys.repos.all })
    );
  });

  it("times out: keeps refetching the tracked repos for a while, even after leaving the page", async () => {
    // 逾時當下的那次重抓只拿到做到一半的名單，repos 查詢之後 5 分鐘內又不會自己重抓；
    // 提示叫使用者去追蹤清單看，一離開探索頁這個元件就卸載了，重抓不能跟著停
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockBatchAddRepos.mockRejectedValue(new ApiError(0, "Request timed out"));
    const client = createTestQueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const repoRefetches = () =>
      invalidate.mock.calls.filter(
        ([filters]) => JSON.stringify(filters?.queryKey) === JSON.stringify(queryKeys.repos.all)
      ).length;
    const { unmount } = renderBar({}, client);

    await userEvent
      .setup({ advanceTimers: vi.advanceTimersByTime })
      .click(screen.getByRole("button", { name: "Add 2 to Watchlist" }));
    await waitFor(() => expect(shownToasts("warning")).toHaveLength(1));
    expect(repoRefetches()).toBe(1);
    unmount();

    await vi.advanceTimersByTimeAsync(BATCH_ADD_FOLLOWUP_INTERVAL_MS);
    expect(repoRefetches()).toBe(2);

    await vi.advanceTimersByTimeAsync(BATCH_ADD_TIMEOUT_MS);
    const afterWindow = repoRefetches();
    expect(afterWindow).toBe(1 + BATCH_ADD_TIMEOUT_MS / BATCH_ADD_FOLLOWUP_INTERVAL_MS);

    // 有期限：不會一直重抓下去
    await vi.advanceTimersByTimeAsync(BATCH_ADD_TIMEOUT_MS);
    expect(repoRefetches()).toBe(afterWindow);
  });

  it("network failure: an error toast, not the still-processing hint, and refetches the tracked repos", async () => {
    // 網路錯誤也是 status 0，但多半是連不上 sidecar、伺服器沒有在處理：說「仍在處理」會讓人一直等。
    // 連線也可能在伺服器做到一半時斷掉，所以名單照樣重抓
    mockBatchAddRepos.mockRejectedValue(new ApiError(0, "Network error: Failed to fetch"));
    const client = createTestQueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    renderBar({}, client);

    await userEvent.setup().click(screen.getByRole("button", { name: "Add 2 to Watchlist" }));

    await waitFor(() =>
      expect(shownToasts("error")).toEqual([
        "The batch didn't complete, so it's unclear how many were added. The data engine can't be reached.",
      ])
    );
    expect(shownToasts("warning")).toEqual([]);
    expect(invalidate).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: queryKeys.repos.all })
    );
  });

  it("server error part-way through: says it is unclear how many were added", async () => {
    // 5xx 是伺服器開始處理之後才出錯，前面幾筆可能已經加入
    mockBatchAddRepos.mockRejectedValue(new ApiError(500, "Internal Server Error"));
    renderBar();

    await userEvent.setup().click(screen.getByRole("button", { name: "Add 2 to Watchlist" }));

    await waitFor(() =>
      expect(shownToasts("error")).toEqual([
        "The batch didn't complete, so it's unclear how many were added. Try again.",
      ])
    );
  });

  it("rejected as invalid before anything was processed: says nothing was added", async () => {
    // 超過上限的那種 422 送不出去（按鈕停用，見「more than the limit selected」）；這裡用名單裡有一筆格式不對當例子
    mockBatchAddRepos.mockRejectedValue(
      new ApiError(422, "repos.0.owner: String should match pattern", "VALIDATION_ERROR")
    );
    renderBar();

    await userEvent.setup().click(screen.getByRole("button", { name: "Add 2 to Watchlist" }));

    await waitFor(() =>
      expect(shownToasts("error")).toEqual(["Not added to your watchlist. Try again."])
    );
  });

  it("rejected for going too fast: says nothing was added and to wait a moment", async () => {
    // 被本機的節流擋下時伺服器一筆都沒處理，不能說「可能只加入了一部分」
    mockBatchAddRepos.mockRejectedValue(
      new ApiError(429, "Rate limit exceeded: 5 per 1 minute", "LOCAL_RATE_LIMIT")
    );
    renderBar();

    await userEvent.setup().click(screen.getByRole("button", { name: "Add 2 to Watchlist" }));

    await waitFor(() =>
      expect(shownToasts("error")).toEqual([
        "Not added to your watchlist. Too many requests in a short time. Wait a moment and try again.",
      ])
    );
  });

  it("stopped because the keyring can't be read: says nothing was added and why", async () => {
    // 伺服器停在第一筆要寫 GitHub 的，前面的不用寫：一筆都沒加，不能說「不確定加了幾個」
    mockBatchAddRepos.mockRejectedValue(
      new ApiError(503, "GitHub token could not be read from the keyring", "TOKEN_UNREADABLE")
    );
    renderBar();

    await userEvent.setup().click(screen.getByRole("button", { name: "Add 2 to Watchlist" }));

    await waitFor(() =>
      expect(shownToasts("error")).toEqual([
        "Not added to your watchlist. Couldn't read the GitHub token from the system's credential store (such as the macOS Keychain): it may be locked, StarScope may not be allowed to access it, or there may be no credential store on this computer. Unlock it or allow access, then try again.",
      ])
    );
  });

  it("API throws: error toast, stays in selection mode, button re-enabled", async () => {
    const onDone = vi.fn();
    mockBatchAddRepos.mockRejectedValue(new Error("Network error"));
    renderBar({ onDone });

    await userEvent.setup().click(screen.getByRole("button", { name: "Add 2 to Watchlist" }));

    await waitFor(() => expect(shownToasts("error")).toHaveLength(1));
    expect(onDone).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Add 2 to Watchlist" })).toHaveAttribute(
      "aria-disabled",
      "false"
    );
  });

  // 每一個沒加入的原因後端用 code 回：原因只有一種時說那個原因（重試不會好的要說該怎麼辦），不只一種時請他逐一加入看原因
  it.each<[string, BatchFailureCode, string]>([
    [
      "GitHub can't find them",
      "GITHUB_NOT_FOUND",
      "GitHub can't find the ones not added — they may have been deleted, renamed or made private.",
    ],
    [
      "another project holds their names",
      "NAME_HELD",
      "The names of the ones not added are still used by other projects in your watchlist or archive — most likely old ones GitHub no longer has. Stop tracking those if they're in your watchlist, then permanently delete them in Settings → Archived, and try again.",
    ],
    [
      "GitHub rejects the saved sign-in",
      "GITHUB_AUTH_FAILED",
      "GitHub rejected the saved sign-in — it may have expired or been revoked. Reconnect GitHub in Settings.",
    ],
    [
      "GitHub refuses",
      "GITHUB_FORBIDDEN",
      "GitHub refused this action — it may be a permissions problem or too many requests in a short time. Try again in a minute; if it keeps happening, check the GitHub connection in Settings.",
    ],
    [
      "GitHub errors or can't be reached",
      "GITHUB_UNAVAILABLE",
      "GitHub returned an error or couldn't be reached. Try again later.",
    ],
    ["something unexpected happens", "UNEXPECTED", "Press the button again to retry."],
  ])("some fail because %s: says that reason", async (_label, code, cause) => {
    mockBatchAddRepos.mockResolvedValue(batchResult({ success: 1, failures: failuresOf(code, 1) }));
    renderBar();

    await userEvent.setup().click(screen.getByRole("button", { name: "Add 2 to Watchlist" }));

    await waitFor(() => expect(shownToasts("warning")).toEqual([`Added 1; 1 not added. ${cause}`]));
  });

  it("all fail for the same reason: an error toast with that reason", async () => {
    mockBatchAddRepos.mockResolvedValue(
      batchResult({ failures: failuresOf("GITHUB_AUTH_FAILED", 2) })
    );
    renderBar();

    await userEvent.setup().click(screen.getByRole("button", { name: "Add 2 to Watchlist" }));

    await waitFor(() =>
      expect(shownToasts("error")).toEqual([
        "Nothing was added (2 selected). GitHub rejected the saved sign-in — it may have expired or been revoked. Reconnect GitHub in Settings.",
      ])
    );
  });

  it("some added, some already tracked, the rest not found: says the counts and why", async () => {
    mockBatchAddRepos.mockResolvedValue(
      batchResult({ success: 1, skipped: 1, total: 3, failures: failuresOf("GITHUB_NOT_FOUND", 1) })
    );
    renderBar();

    await userEvent.setup().click(screen.getByRole("button", { name: "Add 2 to Watchlist" }));

    await waitFor(() =>
      expect(shownToasts("warning")).toEqual([
        "Added: 1. Already on your watchlist: 1. Not added: 1. GitHub can't find the ones not added — they may have been deleted, renamed or made private.",
      ])
    );
  });

  it("fails for different reasons: says to add them one at a time to see each reason", async () => {
    mockBatchAddRepos.mockResolvedValue(
      batchResult({
        total: 3,
        success: 1,
        failures: [
          { full_name: "x/gone", code: "GITHUB_NOT_FOUND" },
          { full_name: "x/held", code: "NAME_HELD" },
        ],
      })
    );
    renderBar();

    await userEvent.setup().click(screen.getByRole("button", { name: "Add 2 to Watchlist" }));

    await waitFor(() =>
      expect(shownToasts("warning")).toEqual([
        "Added 1; 2 not added. They failed for different reasons — add them one at a time from their cards to see each reason.",
      ])
    );
  });

  it("failures reported without reasons: says to press the button again", async () => {
    mockBatchAddRepos.mockResolvedValue({
      ...batchResult({ success: 1, failed: 1 }),
      failures: [],
    });
    renderBar();

    await userEvent.setup().click(screen.getByRole("button", { name: "Add 2 to Watchlist" }));

    await waitFor(() =>
      expect(shownToasts("warning")).toEqual([
        "Added 1; 1 not added. Press the button again to retry.",
      ])
    );
  });

  it("reasons that both come down to trying again are one reason", async () => {
    // 名稱不對與未預期的錯誤都沒有專門的說法（探索頁的名稱來自 GitHub，前者走不到）：都說再按一次
    mockBatchAddRepos.mockResolvedValue(
      batchResult({
        failures: [
          { full_name: "x/a", code: "INVALID_NAME" },
          { full_name: "x/b", code: "UNEXPECTED" },
        ],
      })
    );
    renderBar();

    await userEvent.setup().click(screen.getByRole("button", { name: "Add 2 to Watchlist" }));

    await waitFor(() =>
      expect(shownToasts("error")).toEqual([
        "Nothing was added (2 selected). Press the button again to retry.",
      ])
    );
  });

  // 後端一次最多收 BATCH_ADD_MAX_REPOS 個，多的整批回 422；探索頁沒有全選，要一個一個勾才會超過
  it("more than the limit selected: the button is off and says how many can go at once", async () => {
    const many = Array.from({ length: BATCH_ADD_MAX_REPOS + 1 }, (_, i) => ({
      id: i,
      owner: "o",
      name: `r${i}`,
    }));
    renderBar({ selectedRepos: many });

    const button = screen.getByRole("button", { name: `Add ${many.length} to Watchlist` });
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription(
      `You can add up to ${BATCH_ADD_MAX_REPOS} at a time — deselect a few.`
    );
    await userEvent.setup().click(button);
    expect(mockBatchAddRepos).not.toHaveBeenCalled();
  });

  it("exactly the limit selected: can be sent", async () => {
    const most = Array.from({ length: BATCH_ADD_MAX_REPOS }, (_, i) => ({
      id: i,
      owner: "o",
      name: `r${i}`,
    }));
    mockBatchAddRepos.mockResolvedValue(batchResult({ success: most.length, total: most.length }));
    renderBar({ selectedRepos: most });

    const button = screen.getByRole("button", { name: `Add ${most.length} to Watchlist` });
    expect(button).toBeEnabled();
    expect(screen.queryByText(/at a time/)).not.toBeInTheDocument();
    await userEvent.setup().click(button);
    expect(mockBatchAddRepos).toHaveBeenCalledWith(
      most.map(({ owner, name }) => ({ owner, name }))
    );
  });

  it("uses the same limit as the engine", () => {
    // 上限寫在兩邊：sidecar 的 BatchRepoCreate 與這裡。只改一邊的話，不是多擋就是又回 422
    const schema = readFileSync(resolve(process.cwd(), "sidecar/schemas/repo.py"), "utf8");
    const limits = [
      ...schema.matchAll(/repos: list\[RepoCreate\] = Field\(\.\.\., max_length=(\d+)\)/g),
    ].map((m) => Number(m[1]));
    expect(limits).toEqual([BATCH_ADD_MAX_REPOS]);
  });

  it("marks the button unavailable and shows progress while adding", async () => {
    mockBatchAddRepos.mockReturnValue(new Promise(() => {})); // never resolves
    const user = userEvent.setup();
    renderBar();

    await user.click(screen.getByRole("button", { name: "Add 2 to Watchlist" }));

    // 不用原生 disabled：按下之後焦點在這顆上，停用的話焦點會掉到 body
    const button = screen.getByRole("button", { name: "Adding..." });
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).not.toBeDisabled();
    await user.click(button);
    expect(mockBatchAddRepos).toHaveBeenCalledTimes(1);
  });

  it("pressed twice before the button turns off: sends the batch once", async () => {
    mockBatchAddRepos.mockReturnValue(new Promise(() => {}));
    renderBar();
    const button = screen.getByRole("button", { name: "Add 2 to Watchlist" });

    // 兩下之間還沒重畫（React Query 通知元件要等下一個 setTimeout）：按鈕還沒停用，第二下照樣進到處理函式
    fireEvent.click(button);
    fireEvent.click(button);

    expect(button).toHaveAttribute("aria-disabled", "false");
    // 送出在 mutation 的幾個 await 之後；按鈕換成送出中時，兩下各自的送出都已經跑過了
    expect(await screen.findByRole("button", { name: "Adding..." })).toHaveAttribute(
      "aria-disabled",
      "true"
    );
    expect(mockBatchAddRepos).toHaveBeenCalledTimes(1);
  });

  it("leaving selection mode and coming back while a batch is being sent: still shows it is sending and doesn't send it again", async () => {
    let finishBatch: (result: BatchImportResult) => void = () => {};
    mockBatchAddRepos.mockReturnValue(
      new Promise<BatchImportResult>((resolve) => {
        finishBatch = resolve;
      })
    );
    const onDone = vi.fn();
    const client = createTestQueryClient();
    // 探索頁只在選取模式時放批次列：離開選取模式＝卸載，再進入是新的實例。提示放在批次列外面（app 裡在最外層）
    const page = (inSelectionMode: boolean) => (
      <QueryClientProvider client={client}>
        <ToastProvider>
          {inSelectionMode && <BatchAddBar selectedRepos={repos} onDone={onDone} />}
        </ToastProvider>
      </QueryClientProvider>
    );
    const { rerender } = render(page(true));
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Add 2 to Watchlist" }));

    rerender(page(false));
    rerender(page(true));

    const button = screen.getByRole("button", { name: "Adding..." });
    expect(button).toHaveAttribute("aria-disabled", "true");
    await user.click(button);
    expect(mockBatchAddRepos).toHaveBeenCalledTimes(1);

    await act(async () => {
      finishBatch(batchResult({ success: 2 }));
    });
    await waitFor(() => expect(onDone).toHaveBeenCalledWith([1, 2]));
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(shownToasts("success")).toEqual(["Added 2 to your watchlist"]);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Add 2 to Watchlist" })).toHaveAttribute(
        "aria-disabled",
        "false"
      )
    );
  });
});
