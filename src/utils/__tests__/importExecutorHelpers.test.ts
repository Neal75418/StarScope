/**
 * importExecutorHelpers 單元測試 — executeImportFlow、限流、中止、去重
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { executeImportFlow } from "../importExecutorHelpers";
import * as apiClient from "../../api/client";
import type { ParsedRepo } from "../importHelpers";
import { ApiError } from "../../api/types";
import { API_ERROR_MESSAGES } from "../../constants/api";
import { interpolate } from "../../i18n";
import { translations } from "../../i18n/translations";

const t = translations.en;

vi.mock("../../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api/client")>();
  return {
    ...actual,
    addRepo: vi.fn(),
    getRepos: vi.fn(),
  };
});

vi.mock("../logger", () => ({
  logger: {
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
  },
}));

function makeParsedRepo(fullName: string): ParsedRepo {
  const [owner, name] = fullName.split("/");
  return { owner, name, fullName, status: "pending" };
}

describe("executeImportFlow", () => {
  const updateRepo = vi.fn();

  // 用假計時器的測試一條紅、沒走到自己的 useRealTimers，後面的測試就全卡在假計時器上逾時
  afterEach(() => {
    vi.useRealTimers();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    // mockReset：clearAllMocks 不清 mock*Once 排好的佇列，前一條沒用完的會漏到下一條
    vi.mocked(apiClient.getRepos).mockReset();
    vi.mocked(apiClient.addRepo).mockReset();
    vi.mocked(apiClient.getRepos).mockResolvedValue({
      repos: [],
      total: 0,
    } as never);
    vi.mocked(apiClient.addRepo).mockResolvedValue(undefined as never);
  });

  // ==================== 正常流程 ====================

  it("imports all repos successfully", async () => {
    const repos = [makeParsedRepo("owner/repo1"), makeParsedRepo("owner/repo2")];

    const result = await executeImportFlow(repos, new AbortController(), updateRepo, t);

    expect(result.success).toBe(2);
    expect(result.skipped).toBe(0);
    expect(result.failed).toBe(0);
    expect(result.uncertain).toBe(0);
    expect(apiClient.addRepo).toHaveBeenCalledTimes(2);
  });

  it("skips repos that already exist", async () => {
    vi.mocked(apiClient.getRepos).mockResolvedValue({
      repos: [{ full_name: "owner/existing" }],
      total: 1,
    } as never);

    const repos = [makeParsedRepo("owner/existing"), makeParsedRepo("owner/new")];

    const result = await executeImportFlow(repos, new AbortController(), updateRepo, t);

    expect(result.success).toBe(1);
    expect(result.skipped).toBe(1);
    expect(apiClient.addRepo).toHaveBeenCalledTimes(1);
    expect(updateRepo).toHaveBeenCalledWith("owner/existing", { status: "skipped" });
  });

  it("counts failed repos", async () => {
    vi.mocked(apiClient.addRepo).mockRejectedValue(new ApiError(500, "Server error"));

    const repos = [makeParsedRepo("owner/fail")];

    const result = await executeImportFlow(repos, new AbortController(), updateRepo, t);

    expect(result.success).toBe(0);
    expect(result.failed).toBe(1);
    expect(result.uncertain).toBe(0);
    // 後端的原字不上畫面
    expect(updateRepo).toHaveBeenCalledWith("owner/fail", {
      status: "error",
      error: interpolate(t.failure.withCause, {
        outcome: t.discovery.addFailed.notDone,
        cause: t.failure.retry,
      }),
    });
    expect(JSON.stringify(updateRepo.mock.calls)).not.toContain("Server error");
  });

  it("marks repo as 'importing' before API call", async () => {
    const repos = [makeParsedRepo("owner/repo")];

    await executeImportFlow(repos, new AbortController(), updateRepo, t);

    // First updateRepo call should be "importing"
    expect(updateRepo.mock.calls[0]).toEqual(["owner/repo", { status: "importing" }]);
  });

  // ==================== 去重檢查失敗 ====================

  it("still imports when the existing list can't be read, and the server sorts out the ones already tracked", async () => {
    vi.mocked(apiClient.getRepos).mockRejectedValue(new Error("Network error"));
    vi.mocked(apiClient.addRepo)
      .mockResolvedValueOnce(undefined as never)
      .mockRejectedValueOnce(
        new ApiError(400, "Repository owner/old is already in your watchlist", "ALREADY_TRACKED")
      );

    const repos = [makeParsedRepo("owner/new"), makeParsedRepo("owner/old")];
    const result = await executeImportFlow(repos, new AbortController(), updateRepo, t);

    expect(result).toMatchObject({ success: 1, skipped: 1, failed: 0 });
    expect(updateRepo).toHaveBeenCalledWith("owner/old", { status: "skipped" });
  });

  it("does not take a repository with 'rate' in its name for a rate limit", async () => {
    // 已在追蹤的回應 detail 帶著 repo 名稱：看訊息字串判斷限流的話，名字有 rate 的會被當成配額用完
    vi.useFakeTimers();
    vi.mocked(apiClient.addRepo).mockRejectedValue(
      new ApiError(
        400,
        "Repository golang-migrate/migrate is already in your watchlist",
        "ALREADY_TRACKED"
      )
    );

    const promise = executeImportFlow(
      [makeParsedRepo("golang-migrate/migrate")],
      new AbortController(),
      updateRepo,
      t
    );
    await vi.advanceTimersByTimeAsync(10_000);
    const result = await promise;

    expect(apiClient.addRepo).toHaveBeenCalledTimes(1);
    expect(result.skipped).toBe(1);
  });

  it("does not take a repository with '429' in its name for a rate limit", async () => {
    vi.useFakeTimers();
    vi.mocked(apiClient.addRepo).mockRejectedValue(
      new ApiError(400, "Repository owner/rfc-429 is already in your watchlist", "ALREADY_TRACKED")
    );

    const promise = executeImportFlow(
      [makeParsedRepo("owner/rfc-429")],
      new AbortController(),
      updateRepo,
      t
    );
    await vi.advanceTimersByTimeAsync(10_000);
    await promise;

    expect(apiClient.addRepo).toHaveBeenCalledTimes(1);
  });

  // ==================== 失敗的說明 ====================

  it("says why an add failed in the app's words, not the server's", async () => {
    vi.mocked(apiClient.addRepo).mockRejectedValue(
      new ApiError(404, "Repository not found on GitHub", "GITHUB_NOT_FOUND")
    );

    const result = await executeImportFlow(
      [makeParsedRepo("owner/gone")],
      new AbortController(),
      updateRepo,
      t
    );

    expect(result.failed).toBe(1);
    expect(updateRepo).toHaveBeenCalledWith("owner/gone", {
      status: "error",
      error: t.discovery.addFailed.goneFromGitHub,
    });
  });

  it("gives the cause it can tell from the status code", async () => {
    vi.mocked(apiClient.addRepo).mockRejectedValue(
      new ApiError(502, "GitHub authentication failed", "GITHUB_AUTH_FAILED")
    );

    await executeImportFlow([makeParsedRepo("owner/repo")], new AbortController(), updateRepo, t);

    expect(updateRepo).toHaveBeenCalledWith("owner/repo", {
      status: "error",
      error: interpolate(t.failure.withCause, {
        outcome: t.discovery.addFailed.notDone,
        cause: t.failure.githubAuth,
      }),
    });
  });

  it("does not count a timed-out add as failed: it may still go through", async () => {
    vi.mocked(apiClient.addRepo).mockRejectedValue(new ApiError(0, API_ERROR_MESSAGES.TIMED_OUT));

    const result = await executeImportFlow(
      [makeParsedRepo("owner/slow")],
      new AbortController(),
      updateRepo,
      t
    );

    expect(result).toMatchObject({ success: 0, failed: 0, uncertain: 1 });
    expect(updateRepo).toHaveBeenCalledWith("owner/slow", {
      status: "uncertain",
      error: t.discovery.addFailed.timedOut,
    });
  });

  // ==================== 去重大小寫不敏感 ====================

  it("dedup check is case-insensitive", async () => {
    vi.mocked(apiClient.getRepos).mockResolvedValue({
      repos: [{ full_name: "Owner/Repo" }],
      total: 1,
    } as never);

    const repos = [makeParsedRepo("owner/repo")];

    const result = await executeImportFlow(repos, new AbortController(), updateRepo, t);

    expect(result.skipped).toBe(1);
    expect(apiClient.addRepo).not.toHaveBeenCalled();
  });

  // ==================== 中止 ====================

  it("stops processing when aborted before starting", async () => {
    const controller = new AbortController();
    controller.abort();

    const repos = [makeParsedRepo("owner/repo1"), makeParsedRepo("owner/repo2")];

    const result = await executeImportFlow(repos, controller, updateRepo, t);

    expect(result.success).toBe(0);
    expect(apiClient.addRepo).not.toHaveBeenCalled();
  });

  it("abort 落在批次間延遲窗口時仍正常返回計數（不 reject）", async () => {
    // 取消最常落在每筆之間的 500ms abortableDelay 裡：delay reject 不能穿出
    // executeImportFlow，否則呼叫端拿不到計數、無法為已成功的那些 invalidate
    const controller = new AbortController();
    const abortingUpdateRepo = vi.fn((_name: string, updates: Partial<ParsedRepo>) => {
      // 第一筆標成 success 後，用 macrotask 取消：microtask 會搶在 aborted 守衛
      // 之前生效、走不進 delay；macrotask 保證 abortableDelay 已經開始等
      if (updates.status === "success") setTimeout(() => controller.abort(), 0);
    });

    const repos = [makeParsedRepo("owner/repo1"), makeParsedRepo("owner/repo2")];
    const result = await executeImportFlow(repos, controller, abortingUpdateRepo, t);

    expect(result.success).toBe(1);
    expect(apiClient.addRepo).toHaveBeenCalledTimes(1);
  });

  it("stops processing mid-import when aborted", async () => {
    const controller = new AbortController();

    vi.mocked(apiClient.addRepo).mockImplementation(async () => {
      // Abort after the first successful import
      controller.abort();
      return undefined as never;
    });

    const repos = [
      makeParsedRepo("owner/repo1"),
      makeParsedRepo("owner/repo2"),
      makeParsedRepo("owner/repo3"),
    ];

    const result = await executeImportFlow(repos, controller, updateRepo, t);

    // First repo succeeds, then abort triggers
    expect(result.success).toBe(1);
    // Second and third should not be fully processed
    expect(apiClient.addRepo).toHaveBeenCalledTimes(1);
  });

  it("abort during dedup fetch stops import", async () => {
    const controller = new AbortController();

    vi.mocked(apiClient.getRepos).mockImplementation(async () => {
      controller.abort();
      throw new DOMException("Aborted", "AbortError");
    });

    const repos = [makeParsedRepo("owner/repo1")];
    const result = await executeImportFlow(repos, controller, updateRepo, t);

    // Aborted during dedup — should not proceed to import
    expect(result.success).toBe(0);
    expect(apiClient.addRepo).not.toHaveBeenCalled();
    // Abort is not a dedup error
  });

  // ==================== Rate limit ====================

  it("does not retry GitHub's rate limit: the quota resets on GitHub's clock, not in seconds", async () => {
    // 主要配額要等到 GitHub 的重置時間（可能一小時）；次級限制讀取被擋時後端不等，加星被擋且有 Retry-After 時
    // 後端已經等過（沒給時要至少等一分鐘）。幾秒的退避都等不到，再送只會多打一次、多跳一次限流事件
    vi.useFakeTimers();

    vi.mocked(apiClient.addRepo)
      .mockRejectedValueOnce(
        new ApiError(
          429,
          "GitHub API rate limit exceeded. Please try again later.",
          "GITHUB_RATE_LIMIT"
        )
      )
      .mockResolvedValueOnce(undefined as never);

    const repos = [makeParsedRepo("owner/repo")];

    const promise = executeImportFlow(repos, new AbortController(), updateRepo, t);

    await vi.advanceTimersByTimeAsync(10_000);

    const result = await promise;

    expect(apiClient.addRepo).toHaveBeenCalledTimes(1);
    expect(result.failed).toBe(1);
    expect(updateRepo).toHaveBeenLastCalledWith(
      "owner/repo",
      expect.objectContaining({
        status: "error",
        error: expect.stringContaining(t.failure.githubRateLimit),
      })
    );

    vi.useRealTimers();
  });

  it("stops sending once GitHub's quota runs out: the rest say so without another request", async () => {
    // GitHub 要求配額重置之前別再送（繼續送可能被封鎖）。已經在追蹤清單的照樣算略過
    vi.mocked(apiClient.getRepos).mockResolvedValue({
      repos: [{ full_name: "owner/existing" }],
      total: 1,
    } as never);
    vi.mocked(apiClient.addRepo).mockRejectedValueOnce(
      new ApiError(
        429,
        "GitHub API rate limit exceeded. Please try again later.",
        "GITHUB_RATE_LIMIT"
      )
    );

    // 已追蹤的那列大小寫不同、帶著上一輪的說明：跳過時要認得出來、也要清掉舊的說明
    const repos = [
      makeParsedRepo("owner/first"),
      { ...makeParsedRepo("Owner/Existing"), error: "earlier note" },
      makeParsedRepo("owner/later"),
    ];
    // 不再送出就不用等：不到一筆的間隔（500ms）就結束
    vi.useFakeTimers();
    let done = false;
    const promise = executeImportFlow(repos, new AbortController(), updateRepo, t).then((r) => {
      done = true;
      return r;
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(done).toBe(true);
    const result = await promise;

    expect(apiClient.addRepo).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ success: 0, skipped: 1, failed: 2, uncertain: 0 });
    expect(updateRepo).toHaveBeenCalledWith(
      "owner/later",
      expect.objectContaining({
        status: "error",
        error: expect.stringContaining(t.failure.githubRateLimit),
      })
    );
    expect(updateRepo).toHaveBeenCalledWith(
      "Owner/Existing",
      expect.objectContaining({ status: "skipped", error: undefined })
    );
  });

  it("stops sending once the keyring can't be read: the rest say so without another request", async () => {
    // 讀不到的期間每送一筆伺服器就再讀一次 Keyring（可能各跳一次授權視窗），結果也一樣。已經在追蹤清單的照樣算略過
    vi.mocked(apiClient.getRepos).mockResolvedValue({
      repos: [{ full_name: "owner/existing" }],
      total: 1,
    } as never);
    vi.mocked(apiClient.addRepo).mockRejectedValueOnce(
      new ApiError(503, "GitHub token could not be read from the keyring", "TOKEN_UNREADABLE")
    );

    const repos = [
      makeParsedRepo("owner/first"),
      makeParsedRepo("owner/existing"),
      makeParsedRepo("owner/later"),
    ];
    // 不再送出就不用等：不到一筆的間隔（500ms）就結束
    vi.useFakeTimers();
    let done = false;
    const promise = executeImportFlow(repos, new AbortController(), updateRepo, t).then((r) => {
      done = true;
      return r;
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(done).toBe(true);
    const result = await promise;

    expect(apiClient.addRepo).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ success: 0, skipped: 1, failed: 2, uncertain: 0 });
    for (const fullName of ["owner/first", "owner/later"]) {
      expect(updateRepo).toHaveBeenCalledWith(
        fullName,
        expect.objectContaining({
          status: "error",
          error: expect.stringContaining(t.failure.tokenUnreadable),
        })
      );
    }
  });

  it("stops sending once GitHub rejects the saved sign-in: the rest say so without another request", async () => {
    // 後面的帶的是同一個 token，一樣被拒；無效的驗證送多了，GitHub 會暫時連正確的 token 也拒絕。已經在追蹤清單的照樣算略過
    vi.mocked(apiClient.getRepos).mockResolvedValue({
      repos: [{ full_name: "owner/existing" }],
      total: 1,
    } as never);
    vi.mocked(apiClient.addRepo).mockRejectedValueOnce(
      new ApiError(
        502,
        "GitHub API error: GitHub API authentication failed - check token",
        "GITHUB_AUTH_FAILED"
      )
    );

    const repos = [
      makeParsedRepo("owner/first"),
      makeParsedRepo("owner/existing"),
      makeParsedRepo("owner/later"),
    ];
    const result = await executeImportFlow(repos, new AbortController(), updateRepo, t);

    expect(apiClient.addRepo).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ success: 0, skipped: 1, failed: 2, uncertain: 0 });
    for (const fullName of ["owner/first", "owner/later"]) {
      expect(updateRepo).toHaveBeenCalledWith(
        fullName,
        expect.objectContaining({
          status: "error",
          error: expect.stringContaining(t.failure.githubAuth),
        })
      );
    }
  });

  it("does not stop for a server error: the next one may go through", async () => {
    // 對照：其餘的失敗只算這一列，後面的照送
    vi.mocked(apiClient.addRepo).mockRejectedValueOnce(new ApiError(503, "Service Unavailable"));

    const repos = [makeParsedRepo("owner/first"), makeParsedRepo("owner/second")];
    const result = await executeImportFlow(repos, new AbortController(), updateRepo, t);

    expect(apiClient.addRepo).toHaveBeenCalledTimes(2);
    expect(result).toEqual({ success: 1, skipped: 0, failed: 1, uncertain: 0 });
  });

  it("reads the tracked list again once the quota runs out, if it could not be read before", async () => {
    // 預查讀不到時本來靠後端回 ALREADY_TRACKED 認出已追蹤的；配額用完之後不再送出，要再讀一次（只讀本機）
    vi.mocked(apiClient.getRepos)
      .mockRejectedValueOnce(new Error("engine busy"))
      .mockResolvedValueOnce({ repos: [{ full_name: "owner/existing" }], total: 1 } as never);
    vi.mocked(apiClient.addRepo).mockRejectedValueOnce(
      new ApiError(
        429,
        "GitHub API rate limit exceeded. Please try again later.",
        "GITHUB_RATE_LIMIT"
      )
    );

    const repos = [
      makeParsedRepo("owner/first"),
      makeParsedRepo("owner/existing"),
      makeParsedRepo("owner/later"),
    ];
    const result = await executeImportFlow(repos, new AbortController(), updateRepo, t);

    expect(apiClient.getRepos).toHaveBeenCalledTimes(2);
    expect(apiClient.addRepo).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ success: 0, skipped: 1, failed: 2, uncertain: 0 });
    expect(updateRepo).toHaveBeenCalledWith(
      "owner/existing",
      expect.objectContaining({ status: "skipped" })
    );
  });

  it("does not stop for the engine's own rate limit: that is clicking too fast, not GitHub's quota", async () => {
    vi.mocked(apiClient.addRepo).mockRejectedValueOnce(
      new ApiError(429, "Rate limit exceeded: 5 per 1 minute", "LOCAL_RATE_LIMIT")
    );

    const repos = [makeParsedRepo("owner/first"), makeParsedRepo("owner/second")];
    const result = await executeImportFlow(repos, new AbortController(), updateRepo, t);

    expect(apiClient.addRepo).toHaveBeenCalledTimes(2);
    expect(result).toEqual({ success: 1, skipped: 0, failed: 1, uncertain: 0 });
  });

  it("does not count a failure that comes back after cancelling", async () => {
    // 離開頁面時取消：還在路上的那筆回來的失敗不算失敗，也不在那一列寫失敗原因
    const controller = new AbortController();
    vi.mocked(apiClient.addRepo).mockImplementation(async () => {
      controller.abort();
      throw new ApiError(502, "GitHub is unavailable");
    });

    const result = await executeImportFlow(
      [makeParsedRepo("owner/repo")],
      controller,
      updateRepo,
      t
    );

    expect(result.failed).toBe(0);
    expect(updateRepo).not.toHaveBeenCalledWith(
      "owner/repo",
      expect.objectContaining({ status: "error" })
    );
  });

  // ==================== 混合結果 ====================

  it("handles mix of success, skip, and failure", async () => {
    vi.mocked(apiClient.getRepos).mockResolvedValue({
      repos: [{ full_name: "owner/existing" }],
      total: 1,
    } as never);

    vi.mocked(apiClient.addRepo)
      .mockResolvedValueOnce(undefined as never) // repo1 succeeds
      .mockRejectedValueOnce(new Error("fail")); // repo3 fails

    const repos = [
      makeParsedRepo("owner/repo1"),
      makeParsedRepo("owner/existing"),
      makeParsedRepo("owner/repo3"),
    ];

    const result = await executeImportFlow(repos, new AbortController(), updateRepo, t);

    expect(result.success).toBe(1);
    expect(result.skipped).toBe(1);
    expect(result.failed).toBe(1);
  });

  it("adds successfully imported repos to existing set for subsequent dedup", async () => {
    vi.mocked(apiClient.addRepo).mockResolvedValue(undefined as never);

    // Two repos with the same name — second one should be imported too
    // since they're different entries, but if we import owner/repo first,
    // it gets added to existingSet, so a duplicate later would be skipped.
    const repos = [makeParsedRepo("owner/repo"), makeParsedRepo("owner/repo")];

    const result = await executeImportFlow(repos, new AbortController(), updateRepo, t);

    // First succeeds, second should be skipped (added to existingSet after first)
    expect(result.success).toBe(1);
    expect(result.skipped).toBe(1);
    expect(apiClient.addRepo).toHaveBeenCalledTimes(1);
  });
});

describe("importing the same list again", () => {
  // 畫面上的 updateRepo 是 {...r, ...updates} 合併：上一輪的說明沒清掉的話，✓ 旁邊還留著「沒有加入」
  function mergingRows(repos: ParsedRepo[]) {
    const rows = new Map(repos.map((r) => [r.fullName, { ...r }]));
    const update = (fullName: string, updates: Partial<ParsedRepo>) => {
      const row = rows.get(fullName);
      if (row) rows.set(fullName, { ...row, ...updates });
    };
    return { rows, update };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    // mockReset：clearAllMocks 不清 mock*Once 排好的佇列，前一條沒用完的會漏到下一條
    vi.mocked(apiClient.getRepos).mockReset();
    vi.mocked(apiClient.addRepo).mockReset();
    vi.mocked(apiClient.getRepos).mockResolvedValue({ repos: [], total: 0 } as never);
  });

  it("clears a failure's note when the retry goes through", async () => {
    const repos = [makeParsedRepo("o/fail")];
    const { rows, update } = mergingRows(repos);
    vi.mocked(apiClient.addRepo).mockRejectedValueOnce(new ApiError(500, "Server error"));
    await executeImportFlow(repos, new AbortController(), update, t);
    expect(rows.get("o/fail")?.status).toBe("error");

    vi.mocked(apiClient.addRepo).mockResolvedValueOnce(undefined as never);
    await executeImportFlow(repos, new AbortController(), update, t);

    expect(rows.get("o/fail")?.status).toBe("success");
    expect(rows.get("o/fail")?.error).toBeUndefined();
  });

  it("clears an unclear note when the retry finds it was added after all", async () => {
    const repos = [makeParsedRepo("o/slow")];
    const { rows, update } = mergingRows(repos);
    vi.mocked(apiClient.addRepo).mockRejectedValueOnce(
      new ApiError(0, API_ERROR_MESSAGES.TIMED_OUT)
    );
    await executeImportFlow(repos, new AbortController(), update, t);
    expect(rows.get("o/slow")?.status).toBe("uncertain");

    // 伺服器後來做完了：這次預查就看到它
    vi.mocked(apiClient.getRepos).mockResolvedValue({
      repos: [{ full_name: "o/slow" }],
      total: 1,
    } as never);
    await executeImportFlow(repos, new AbortController(), update, t);

    expect(rows.get("o/slow")?.status).toBe("skipped");
    expect(rows.get("o/slow")?.error).toBeUndefined();
  });
});
