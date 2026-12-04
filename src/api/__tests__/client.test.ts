/**
 * API client 函式單元測試
 * （移除 Tags、Comparisons、Health Score 和 Webhooks 後的簡化版）
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  getRepos,
  addRepo,
  backfillStarHistory,
  unstarRepo,
  deleteArchivedRepo,
  fetchRepo,
  fetchAllRepos,
  getContextBadges,
  getContextSignals,
  getStarsChart,
  getCategoryTree,
  createCategory,
  deleteCategory,
  addRepoToCategory,
  listEarlySignals,
  getSignalSummary,
  ApiError,
  searchRepos,
  listTriggeredAlerts,
  getContextBadgesBatch,
  getRepoSignalsBatch,
  getRepoSignals,
  acknowledgeSignal,
  getExportWatchlistJsonUrl,
  getExportWatchlistCsvUrl,
  getExportTrendsJsonUrl,
  getExportTrendsCsvUrl,
  initiateDeviceFlow,
  pollAuthorization,
  getGitHubConnectionStatus,
  disconnectGitHub,
  listAlertRules,
  createAlertRule,
  updateAlertRule,
  deleteAlertRule,
  acknowledgeTriggeredAlert,
  dismissTriggeredAlert,
  checkAlerts,
  listSignalTypes,
  getFetchInterval,
  updateFetchInterval,
  getSnapshotRetention,
  updateSnapshotRetention,
  getSignalThresholds,
  updateSignalThresholds,
  clearCache,
  resetAllData,
  getWeeklySummary,
  getPortfolioHistory,
  generateFeed,
  batchAddRepos,
  resolveLocalOnly,
  getComparisonChart,
} from "../client";
import { RATE_LIMITED_EVENT } from "../../constants/events";
import {
  BACKFILL_TIMEOUT_MS,
  BATCH_ADD_TIMEOUT_MS,
  DEFAULT_TIMEOUT_MS,
  RESOLVE_LOCAL_ONLY_TIMEOUT_MS,
  STAR_WRITE_INTERVAL_MS,
} from "../../constants/api";

// Mock fetch globally
const mockFetch = vi.fn();
global.fetch = mockFetch;

describe("API Client", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("ApiError", () => {
    it("creates error with status and detail", () => {
      const error = new ApiError(404, "Not found");
      expect(error.status).toBe(404);
      expect(error.detail).toBe("Not found");
      expect(error.name).toBe("ApiError");
    });

    it("extends Error", () => {
      const error = new ApiError(500, "Server error");
      expect(error).toBeInstanceOf(Error);
    });
  });

  describe("getRepos", () => {
    it("returns repos list", async () => {
      const mockResponse = {
        repos: [{ id: 1, full_name: "facebook/react" }],
        total: 1,
      };
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => mockResponse,
      });

      const result = await getRepos();
      expect(result.repos).toHaveLength(1);
      expect(result.total).toBe(1);
    });
  });

  describe("addRepo", () => {
    it("creates repo with owner/name", async () => {
      const mockResponse = { id: 1, full_name: "facebook/react" };
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => mockResponse,
      });

      const result = await addRepo({ owner: "facebook", name: "react" });
      expect(result.full_name).toBe("facebook/react");
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining("/repos"),
        expect.objectContaining({
          method: "POST",
          headers: { "Content-Type": "application/json" },
        })
      );
    });

    it("creates repo with url", async () => {
      const mockResponse = { id: 1, full_name: "vuejs/vue" };
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => mockResponse,
      });

      const result = await addRepo({ url: "https://github.com/vuejs/vue" });
      expect(result.full_name).toBe("vuejs/vue");
    });
  });

  describe("unstarRepo", () => {
    it("posts to the unstar endpoint rather than deleting", async () => {
      // 取消追蹤保留快照與訊號；DELETE 是永久刪除，兩者不可混用
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 204,
        json: async () => ({ success: true }),
      });

      await unstarRepo(1);
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining("/repos/1/unstar"),
        expect.objectContaining({ method: "POST" })
      );
    });
  });

  describe("deleteArchivedRepo", () => {
    it("deletes permanently", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 204,
        json: async () => ({ success: true }),
      });

      await deleteArchivedRepo(1);
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining("/repos/1"),
        expect.objectContaining({ method: "DELETE" })
      );
    });
  });

  describe("fetchRepo", () => {
    it("fetches updated repo data", async () => {
      const mockResponse = { id: 1, full_name: "facebook/react", stars: 200000 };
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => mockResponse,
      });

      const result = await fetchRepo(1);
      expect(result.stars).toBe(200000);
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining("/repos/1/fetch"),
        expect.objectContaining({ method: "POST" })
      );
    });
  });

  describe("fetchAllRepos", () => {
    it("fetches all repos", async () => {
      const mockResponse = { repos: [], total: 0 };
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => mockResponse,
      });

      const result = await fetchAllRepos();
      expect(result.total).toBe(0);
    });
  });

  describe("getContextBadges", () => {
    it("returns context badges", async () => {
      const mockResponse = {
        repo_id: 1,
        badges: [{ type: "hn", label: "Hacker News", url: "#", score: 100, is_recent: true }],
      };
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => mockResponse,
      });

      const result = await getContextBadges(1);
      expect(result.badges).toHaveLength(1);
    });
  });

  describe("getStarsChart", () => {
    it("returns chart data", async () => {
      const mockResponse = {
        repo_id: 1,
        repo_name: "facebook/react",
        time_range: "30d",
        data_points: [],
        min_stars: 0,
        max_stars: 200000,
      };
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => mockResponse,
      });

      const result = await getStarsChart(1, "30d");
      expect(result.time_range).toBe("30d");
    });
  });

  describe("Error handling", () => {
    // 這個 describe 內多用 generateFeed（retries: 0）：錯誤語意跟重試無關，
    // 用零重試端點斷言可以精準到訊息內容，也不用吃退避延遲。
    it("wraps network errors as ApiError(0) with the原始訊息", async () => {
      mockFetch.mockRejectedValue(new Error("Network failure"));

      await expect(generateFeed()).rejects.toMatchObject({
        status: 0,
        detail: expect.stringContaining("Network error: Network failure"),
      });
    });

    it("wraps 200-with-invalid-JSON as retryable ApiError(0)（記錄現狀：無優雅處理路徑）", async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => {
          throw new Error("Invalid JSON");
        },
      });

      await expect(generateFeed()).rejects.toMatchObject({
        status: 0,
        detail: expect.stringContaining("Invalid JSON"),
      });
    });

    it("handles non-ok response with JSON parse failure", async () => {
      mockFetch.mockResolvedValue({
        ok: false,
        status: 500,
        json: async () => {
          throw new Error("not JSON");
        },
      });

      // Falls back to "Unknown error" when JSON parse fails
      await expect(generateFeed()).rejects.toMatchObject({
        status: 500,
        detail: expect.stringContaining("Unknown error"),
      });
    });

    it("uses error.detail when present in non-ok response", async () => {
      expect.assertions(2);
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 422,
        json: async () => ({ detail: "Validation failed" }),
      });

      try {
        await getRepos();
      } catch (e) {
        expect(e).toBeInstanceOf(ApiError);
        expect((e as ApiError).detail).toBe("Validation failed");
      }
    });

    it("falls back to HTTP status when error.detail is missing", async () => {
      expect.assertions(2);
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 418,
        json: async () => ({}),
      });

      try {
        await getRepos();
      } catch (e) {
        expect(e).toBeInstanceOf(ApiError);
        expect((e as ApiError).detail).toContain("HTTP 418");
      }
    });

    // 後端的失敗都走 HTTP 錯誤狀態，沒有端點會回 success 為 false 的 200；
    // 真的收到時要當成錯誤，不能把 data 的 null 當成成功的結果交給呼叫端
    describe("an envelope that says success: false", () => {
      function mockFailedEnvelope(payload: Record<string, unknown>) {
        mockFetch.mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ success: false, data: null, ...payload }),
        });
      }

      it("is thrown as an error carrying the envelope's message", async () => {
        mockFailedEnvelope({ message: "Friendly message" });

        await expect(getRepos()).rejects.toMatchObject({
          status: 200,
          detail: "Friendly message",
        });
      });

      it("falls back to a generic message when the envelope has none", async () => {
        mockFailedEnvelope({});

        await expect(getRepos()).rejects.toMatchObject({
          detail: "API request failed",
        });
      });
    });

    it("handles DOMException AbortError as timeout when no caller signal", async () => {
      const abortError = new DOMException("Aborted", "AbortError");
      mockFetch.mockRejectedValue(abortError);

      await expect(generateFeed()).rejects.toMatchObject({
        status: 0,
        detail: "Request timed out",
      });
    });

    it("handles AbortError as cancelled when caller signal is aborted", async () => {
      const abortError = new DOMException("Aborted", "AbortError");
      mockFetch.mockRejectedValueOnce(abortError);

      const controller = new AbortController();
      controller.abort();

      // signal 必須真的傳進去，才會走 CANCELLED 分支而非 timeout 分支
      await expect(getRepos(controller.signal)).rejects.toMatchObject({
        status: 0,
        detail: "Request cancelled",
      });
    });

    it("throws CANCELLED (not stale error) when aborted during retry backoff", async () => {
      // 第一次請求回傳 429，觸發重試退避
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 429,
        json: async () => ({ detail: "Rate limited" }),
      });

      const controller = new AbortController();

      // 在退避延遲期間 abort
      const promise = searchRepos("test", {}, 1, controller.signal);
      // 立即 abort（退避 delay 中會檢查 signal）
      setTimeout(() => controller.abort(), 10);

      await expect(promise).rejects.toThrow("Request cancelled");
    });

    it("handles non-Error thrown by fetch", async () => {
      expect.assertions(3);
      // Must mock all retry attempts since network errors (status 0) trigger retries
      mockFetch.mockRejectedValue("string error");

      try {
        await getRepos();
      } catch (e) {
        expect(e).toBeInstanceOf(ApiError);
        expect((e as ApiError).detail).toContain("Network error");
        expect((e as ApiError).detail).toContain("Unknown");
      }
    });
  });

  describe("getContextSignals", () => {
    it("returns context signals", async () => {
      const mockResponse = { signals: [], total: 0, repo_id: 1 };
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => mockResponse,
      });

      const result = await getContextSignals(1);
      expect(result.repo_id).toBe(1);
    });

    it("appends signal_type query param when provided", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ signals: [], total: 0, repo_id: 1 }),
      });

      await getContextSignals(1, "hn");
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining("signal_type=hn"),
        expect.any(Object)
      );
    });

    it("does not append signal_type when not provided", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ signals: [], total: 0, repo_id: 1 }),
      });

      await getContextSignals(1);
      const calledUrl = mockFetch.mock.calls[0][0] as string;
      expect(calledUrl).not.toContain("signal_type");
    });
  });

  // Category API tests
  describe("getCategoryTree", () => {
    it("returns category tree", async () => {
      const mockResponse = { tree: [], total: 0 };
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => mockResponse,
      });

      const result = await getCategoryTree();
      expect(result.tree).toEqual([]);
    });
  });

  describe("createCategory", () => {
    it("creates a category", async () => {
      const mockResponse = { id: 1, name: "Backend" };
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => mockResponse,
      });

      const result = await createCategory({ name: "Backend" });
      expect(result.name).toBe("Backend");
    });
  });

  describe("deleteCategory", () => {
    it("deletes a category", async () => {
      const mockResponse = { status: "success", message: "Deleted" };
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => mockResponse,
      });

      const result = await deleteCategory(1);
      expect(result.status).toBe("success");
    });
  });

  describe("addRepoToCategory", () => {
    it("adds repo to category", async () => {
      const mockResponse = { status: "success", message: "Added" };
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => mockResponse,
      });

      const result = await addRepoToCategory(1, 5);
      expect(result.status).toBe("success");
    });
  });

  // Early Signal API tests
  describe("listEarlySignals", () => {
    it("returns early signals", async () => {
      const mockResponse = { signals: [], total: 0 };
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => mockResponse,
      });

      const result = await listEarlySignals();
      expect(result.total).toBe(0);
    });

    it("passes no query params when no options", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ signals: [], total: 0 }),
      });

      await listEarlySignals();
      const calledUrl = mockFetch.mock.calls[0][0] as string;
      // Should end with /early-signals/ (no query string)
      expect(calledUrl).toMatch(/\/early-signals\/$/);
    });
  });

  describe("getSignalSummary", () => {
    it("returns signal summary", async () => {
      const mockResponse = { total_active: 5, by_type: {}, by_severity: {}, repos_with_signals: 3 };
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => mockResponse,
      });

      const result = await getSignalSummary();
      expect(result.total_active).toBe(5);
    });
  });

  // Early signal additional tests
  describe("getRepoSignals", () => {
    it("returns signals for repo", async () => {
      const mockResponse = { signals: [], total: 0 };
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => mockResponse,
      });

      const result = await getRepoSignals(1);
      expect(result.total).toBe(0);
    });

    it("includes options in query", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ signals: [], total: 0 }),
      });

      await getRepoSignals(1, { include_acknowledged: true });
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining("include_acknowledged=true"),
        expect.any(Object)
      );
    });

    it("appends include_expired option to query", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ signals: [], total: 0 }),
      });

      await getRepoSignals(1, { include_expired: true });
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining("include_expired=true"),
        expect.any(Object)
      );
    });
  });

  describe("acknowledgeSignal", () => {
    it("acknowledges a signal", async () => {
      const mockResponse = { status: "success", message: "Acknowledged" };
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => mockResponse,
      });

      const result = await acknowledgeSignal(1, "2026-12-01T00:00:00+00:00");
      expect(result.status).toBe("success");
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining("/early-signals/1/acknowledge"),
        expect.objectContaining({ method: "POST" })
      );
    });

    it("sends the detection time it was listed with, encoded", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ status: "ok", id: 1 }),
      });

      await acknowledgeSignal(1, "2026-12-01T00:00:00.123456+00:00");

      // + 不編碼的話，後端會把它讀成空白，解析失敗回 422
      const url = String(mockFetch.mock.calls[0][0]);
      expect(url).toContain("/early-signals/1/acknowledge?");
      expect(new URL(url).searchParams.get("detected_at")).toBe("2026-12-01T00:00:00.123456+00:00");
      expect(url).not.toContain("+00:00");
    });
  });

  // Export URL tests
  describe("Export URL functions", () => {
    it("getExportWatchlistJsonUrl returns correct URL", () => {
      const url = getExportWatchlistJsonUrl();
      expect(url).toContain("/export/watchlist.json");
    });

    it("getExportWatchlistCsvUrl returns correct URL", () => {
      const url = getExportWatchlistCsvUrl();
      expect(url).toContain("/export/watchlist.csv");
    });

    it("getExportTrendsJsonUrl builds URL with sort param", () => {
      const url = getExportTrendsJsonUrl("stars");
      expect(url).toContain("/export/trends.json");
      expect(url).toContain("sort_by=stars");
    });

    it("getExportTrendsJsonUrl includes language filter", () => {
      const url = getExportTrendsJsonUrl("stars", "TypeScript");
      expect(url).toContain("language=TypeScript");
    });

    it("getExportTrendsJsonUrl includes min_stars filter", () => {
      const url = getExportTrendsJsonUrl("stars", undefined, 500);
      expect(url).toContain("min_stars=500");
    });

    it("getExportTrendsJsonUrl omits min_stars when null", () => {
      const url = getExportTrendsJsonUrl("stars", undefined, null);
      expect(url).not.toContain("min_stars");
    });

    it("getExportTrendsCsvUrl builds URL with sort param", () => {
      const url = getExportTrendsCsvUrl("velocity");
      expect(url).toContain("/export/trends.csv");
      expect(url).toContain("sort_by=velocity");
    });

    it("getExportTrendsCsvUrl includes language and min_stars", () => {
      const url = getExportTrendsCsvUrl("stars", "Python", 1000);
      expect(url).toContain("language=Python");
      expect(url).toContain("min_stars=1000");
    });
  });

  // GitHub Auth tests
  describe("GitHub Auth API", () => {
    it("initiateDeviceFlow starts auth flow", async () => {
      const mockResponse = {
        device_code: "abc123",
        user_code: "ABCD-1234",
        verification_uri: "https://github.com/login/device",
        expires_in: 900,
        interval: 5,
      };
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => mockResponse,
      });

      const result = await initiateDeviceFlow();
      expect(result.user_code).toBe("ABCD-1234");
    });

    it("pollAuthorization polls for auth", async () => {
      const mockResponse = { status: "pending" };
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => mockResponse,
      });

      const result = await pollAuthorization("abc123");
      expect(result.status).toBe("pending");
    });

    it("getGitHubConnectionStatus returns status", async () => {
      const mockResponse = {
        connected: true,
        username: "testuser",
        rate_limit_remaining: 5000,
      };
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => mockResponse,
      });

      const result = await getGitHubConnectionStatus();
      expect(result.connected).toBe(true);
      expect(result.username).toBe("testuser");
    });

    it("disconnectGitHub disconnects", async () => {
      const mockResponse = { success: true, message: "Disconnected" };
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => mockResponse,
      });

      const result = await disconnectGitHub();
      expect(result.success).toBe(true);
    });
  });

  // listEarlySignals with options
  describe("listEarlySignals with options", () => {
    it("passes all options to query string", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ signals: [], total: 0 }),
      });

      await listEarlySignals({
        signal_type: "rising_star",
        severity: "high",
        include_acknowledged: true,
        include_expired: true,
        limit: 10,
      });

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringMatching(/signal_type=rising_star/),
        expect.any(Object)
      );
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringMatching(/severity=high/),
        expect.any(Object)
      );
    });

    it("omits falsy options from query string", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ signals: [], total: 0 }),
      });

      await listEarlySignals({ signal_type: "rising_star" });

      const calledUrl = mockFetch.mock.calls[0][0] as string;
      expect(calledUrl).toContain("signal_type=rising_star");
      expect(calledUrl).not.toContain("include_acknowledged");
      expect(calledUrl).not.toContain("include_expired");
      expect(calledUrl).not.toContain("severity");
      expect(calledUrl).not.toContain("limit");
    });
  });

  // ==================== 未覆蓋分支的新測試 ====================

  describe("searchRepos", () => {
    it("calls discovery/search endpoint with query and page", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ repos: [], total_count: 0, page: 1, per_page: 30, has_more: false }),
      });

      await searchRepos("react");
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining("/discovery/search"),
        expect.any(Object)
      );
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining("q=react"),
        expect.any(Object)
      );
    });

    it("includes language filter in query", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ repos: [], total_count: 0, page: 1, per_page: 30, has_more: false }),
      });

      await searchRepos("web", { language: "TypeScript" });
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining("language=TypeScript"),
        expect.any(Object)
      );
    });

    it("includes minStars filter in query", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ repos: [], total_count: 0, page: 1, per_page: 30, has_more: false }),
      });

      await searchRepos("web", { minStars: 1000 });
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining("min_stars=1000"),
        expect.any(Object)
      );
    });

    it("includes topic filter in query", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ repos: [], total_count: 0, page: 1, per_page: 30, has_more: false }),
      });

      await searchRepos("web", { topic: "frontend" });
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining("topic=frontend"),
        expect.any(Object)
      );
    });

    it("includes sort filter in query", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ repos: [], total_count: 0, page: 1, per_page: 30, has_more: false }),
      });

      await searchRepos("web", { sort: "stars" });
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining("sort=stars"),
        expect.any(Object)
      );
    });

    it("passes abort signal to fetch", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ repos: [], total_count: 0, page: 1, per_page: 30, has_more: false }),
      });

      const controller = new AbortController();
      await searchRepos("test", {}, 1, controller.signal);
      // Signal is wrapped by apiCall's timeout controller, so we just verify fetch was called
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it("does not include empty filters", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ repos: [], total_count: 0, page: 1, per_page: 30, has_more: false }),
      });

      await searchRepos("test", {});
      const calledUrl = mockFetch.mock.calls[0][0] as string;
      expect(calledUrl).not.toContain("language=");
      expect(calledUrl).not.toContain("min_stars=");
      expect(calledUrl).not.toContain("topic=");
      expect(calledUrl).not.toContain("sort=");
    });
  });

  describe("listTriggeredAlerts", () => {
    it("asks to leave out dismissed alerts only when told to", async () => {
      mockFetch.mockResolvedValue({ ok: true, json: async () => [] });

      await listTriggeredAlerts(false, 50, undefined, { excludeDismissed: true });
      await listTriggeredAlerts(false, 50);

      expect(String(mockFetch.mock.calls[0][0])).toContain("exclude_dismissed=true");
      expect(String(mockFetch.mock.calls[1][0])).not.toContain("exclude_dismissed");
    });

    it("includes limit parameter", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => [],
      });

      await listTriggeredAlerts();
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining("limit=50"),
        expect.any(Object)
      );
    });

    it("includes unacknowledged_only when true", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => [],
      });

      await listTriggeredAlerts(true);
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining("unacknowledged_only=true"),
        expect.any(Object)
      );
    });

    it("does not include unacknowledged_only when false", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => [],
      });

      await listTriggeredAlerts(false);
      const calledUrl = mockFetch.mock.calls[0][0] as string;
      expect(calledUrl).not.toContain("unacknowledged_only");
    });

    it("passes custom limit", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => [],
      });

      await listTriggeredAlerts(false, 10);
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining("limit=10"),
        expect.any(Object)
      );
    });
  });

  describe("getContextBadgesBatch", () => {
    it("returns batch results", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          results: {
            "1": { repo_id: 1, badges: [] },
            "2": { repo_id: 2, badges: [] },
          },
        }),
      });

      const result = await getContextBadgesBatch([1, 2]);
      expect(result["1"]).toEqual({ repo_id: 1, badges: [] });
      expect(result["2"]).toEqual({ repo_id: 2, badges: [] });
    });
  });

  describe("getRepoSignalsBatch", () => {
    it("returns batch signal results", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          results: {
            "1": { signals: [], total: 0 },
          },
        }),
      });

      const result = await getRepoSignalsBatch([1]);
      expect(result["1"]).toEqual({ signals: [], total: 0 });
    });
  });

  describe("Alert API functions", () => {
    it("listAlertRules returns rules", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => [],
      });

      const result = await listAlertRules();
      expect(result).toEqual([]);
    });

    it("createAlertRule creates rule", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ id: 1, name: "Test Rule" }),
      });

      const result = await createAlertRule({
        name: "Test Rule",
        signal_type: "rising_star",
        operator: ">",
        threshold: 100,
      });
      expect(result.name).toBe("Test Rule");
    });

    it("updateAlertRule updates rule", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ id: 1, name: "Updated Rule" }),
      });

      const result = await updateAlertRule(1, { name: "Updated Rule" });
      expect(result.name).toBe("Updated Rule");
    });

    it("deleteAlertRule deletes rule", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ status: "success", id: 1 }),
      });

      const result = await deleteAlertRule(1);
      expect(result.status).toBe("success");
    });

    it("acknowledgeTriggeredAlert acknowledges", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ status: "success", id: 1 }),
      });

      const result = await acknowledgeTriggeredAlert(1);
      expect(result.status).toBe("success");
    });

    it("acknowledgeTriggeredAlert sends the trigger time it was listed with, encoded", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ status: "acknowledged", id: 1 }),
      });

      await acknowledgeTriggeredAlert(1, "2026-11-25T00:00:00.123456+00:00");

      // + 不編碼的話，後端會把它讀成空白，時間就對不上
      const url = String(mockFetch.mock.calls[0][0]);
      expect(url).toContain("/alerts/triggered/1/acknowledge?");
      expect(new URL(url).searchParams.get("triggered_at")).toBe(
        "2026-11-25T00:00:00.123456+00:00"
      );
      expect(url).not.toContain("+00:00");
    });

    it("dismissTriggeredAlert posts to the dismiss endpoint with the trigger time, encoded", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ status: "dismissed", id: 1 }),
      });

      await dismissTriggeredAlert(1, "2026-11-25T00:00:00.123456+00:00");

      const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
      expect(url).toContain("/alerts/triggered/1/dismiss?");
      expect(new URL(url).searchParams.get("triggered_at")).toBe(
        "2026-11-25T00:00:00.123456+00:00"
      );
      expect(init.method).toBe("POST");
    });

    it("acknowledgeTriggeredAlert without a trigger time sends no query", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ status: "acknowledged", id: 1 }),
      });

      await acknowledgeTriggeredAlert(1);

      expect(String(mockFetch.mock.calls[0][0])).toMatch(/\/alerts\/triggered\/1\/acknowledge$/);
    });

    it("checkAlerts triggers check", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ status: "success", triggered_count: 2, triggered: [] }),
      });

      const result = await checkAlerts();
      expect(result.triggered_count).toBe(2);
    });

    it("listSignalTypes returns signal types", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => [{ type: "rising_star", name: "Rising Star", description: "desc" }],
      });

      const result = await listSignalTypes();
      expect(result).toHaveLength(1);
    });
  });

  // ==================== 應用程式設定 API ====================

  describe("Settings API functions", () => {
    it("getFetchInterval returns interval", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, data: { interval_minutes: 360 } }),
      });
      const result = await getFetchInterval();
      expect(result).toEqual({ interval_minutes: 360 });
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining("/settings/fetch-interval"),
        expect.any(Object)
      );
    });

    it("updateFetchInterval sends PUT with interval", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, data: { interval_minutes: 720 } }),
      });
      const result = await updateFetchInterval(720);
      expect(result).toEqual({ interval_minutes: 720 });
      const [, opts] = mockFetch.mock.calls[0] as [string, RequestInit];
      expect(opts.method).toBe("PUT");
      expect(opts.body).toContain('"interval_minutes":720');
    });

    it("getSnapshotRetention returns retention days", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, data: { retention_days: 90 } }),
      });
      const result = await getSnapshotRetention();
      expect(result).toEqual({ retention_days: 90 });
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining("/settings/snapshot-retention"),
        expect.any(Object)
      );
    });

    it("updateSnapshotRetention sends PUT with days", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, data: { retention_days: 180 } }),
      });
      const result = await updateSnapshotRetention(180);
      expect(result).toEqual({ retention_days: 180 });
      const [, opts] = mockFetch.mock.calls[0] as [string, RequestInit];
      expect(opts.method).toBe("PUT");
      expect(opts.body).toContain('"retention_days":180');
    });

    it("getSignalThresholds returns thresholds", async () => {
      const thresholds = {
        rising_star_min_velocity: 10,
        sudden_spike_multiplier: 3,
        breakout_velocity_threshold: 2,
        viral_hn_min_score: 100,
      };
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, data: thresholds }),
      });
      const result = await getSignalThresholds();
      expect(result).toEqual(thresholds);
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining("/settings/signal-thresholds"),
        expect.any(Object)
      );
    });

    it("updateSignalThresholds sends PUT with updates", async () => {
      const updated = {
        rising_star_min_velocity: 15,
        sudden_spike_multiplier: 3,
        breakout_velocity_threshold: 2,
        viral_hn_min_score: 100,
      };
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, data: updated }),
      });
      const result = await updateSignalThresholds({ rising_star_min_velocity: 15 });
      expect(result).toEqual(updated);
      const [, opts] = mockFetch.mock.calls[0] as [string, RequestInit];
      expect(opts.method).toBe("PUT");
    });

    it("clearCache sends POST and returns status", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, data: { status: "ok" } }),
      });
      const result = await clearCache();
      expect(result).toEqual({ status: "ok" });
      const [url, opts] = mockFetch.mock.calls[0] as [string, RequestInit];
      expect(url).toContain("/settings/clear-cache");
      expect(opts.method).toBe("POST");
    });

    it("resetAllData sends POST and returns counts", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, data: { status: "reset", deleted_repos: 5 } }),
      });
      const result = await resetAllData();
      expect(result).toEqual({ status: "reset", deleted_repos: 5 });
      const [url, opts] = mockFetch.mock.calls[0] as [string, RequestInit];
      expect(url).toContain("/settings/reset-data");
      expect(opts.method).toBe("POST");
    });
  });

  // ==================== Dashboard 新增 API ====================

  describe("getWeeklySummary", () => {
    it("uses default days=7", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ weeks: [] }),
      });
      await getWeeklySummary();
      expect(mockFetch).toHaveBeenCalledWith(expect.stringContaining("days=7"), expect.any(Object));
    });

    it("passes custom days", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ weeks: [] }),
      });
      await getWeeklySummary(30);
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining("days=30"),
        expect.any(Object)
      );
    });
  });

  describe("getPortfolioHistory", () => {
    it("uses default days=30", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ history: [] }),
      });
      await getPortfolioHistory();
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining("portfolio?days=30"),
        expect.any(Object)
      );
    });

    it("passes custom days", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ history: [] }),
      });
      await getPortfolioHistory(90);
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining("portfolio?days=90"),
        expect.any(Object)
      );
    });
  });
});

describe("429 的兩種來源要能區分", () => {
  // 這個 describe 是 "API Client" 的兄弟，不吃它的 beforeEach/afterEach——
  // 沒有自己的 hooks 就會吃到上一個 describe 殘留的持久 mock。
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 用 generateFeed 測是因為它設定 retries: 0，不必等重試退避。
  function mock429(code: string | undefined) {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 429,
      json: async () => ({ detail: "Rate limit exceeded", ...(code ? { code } : {}) }),
    });
  }

  it("本機 slowapi 節流不廣播全域橫幅（那是「你點太快」，不是 GitHub 配額用盡）", async () => {
    const spy = vi.fn();
    window.addEventListener(RATE_LIMITED_EVENT, spy);
    mock429("LOCAL_RATE_LIMIT");
    await expect(generateFeed()).rejects.toThrow();
    expect(spy).not.toHaveBeenCalled();
    window.removeEventListener(RATE_LIMITED_EVENT, spy);
  });

  it("GitHub 配額用盡要廣播全域橫幅", async () => {
    const spy = vi.fn();
    window.addEventListener(RATE_LIMITED_EVENT, spy);
    mock429("GITHUB_RATE_LIMIT");
    await expect(generateFeed()).rejects.toThrow();
    expect(spy).toHaveBeenCalled();
    window.removeEventListener(RATE_LIMITED_EVENT, spy);
  });

  it("未帶 code 的舊端點維持原行為（照樣廣播）", async () => {
    const spy = vi.fn();
    window.addEventListener(RATE_LIMITED_EVENT, spy);
    mock429(undefined);
    await expect(generateFeed()).rejects.toThrow();
    expect(spy).toHaveBeenCalled();
    window.removeEventListener(RATE_LIMITED_EVENT, spy);
  });

  it("錯誤回應的 code 會帶進 ApiError", async () => {
    mock429("LOCAL_RATE_LIMIT");
    await expect(generateFeed()).rejects.toMatchObject({ status: 429, code: "LOCAL_RATE_LIMIT" });
  });

  it("does not retry local throttling — the limiter window outlives any backoff", async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 429,
      json: async () => ({ detail: "Rate limit exceeded", code: "LOCAL_RATE_LIMIT" }),
    });

    // getRepos 走預設重試設定；本機節流必須一次就丟出，不能吃兩輪退避
    await expect(getRepos()).rejects.toMatchObject({ status: 429, code: "LOCAL_RATE_LIMIT" });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});

// 寫入請求有副作用：逾時時伺服器可能還在做（client 斷線不會取消 handler），重送會讓同一件事並行；
// 回 5xx 時可能已經做了一部分，重送會重做。讀取可以安全重來。
describe("retry policy: writes are sent once, reads retry", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    mockFetch.mockReset();
  });

  /** fetch 一直不回應，直到 doFetch 的逾時把它 abort。 */
  function hangUntilAborted() {
    mockFetch.mockImplementation(
      (_url: string, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError"))
          );
        })
    );
  }

  const serverError = () => ({ ok: false, status: 500, json: async () => ({ detail: "boom" }) });
  const okEnvelope = (data: unknown) => ({
    ok: true,
    status: 200,
    json: async () => ({ success: true, data, message: "" }),
  });

  it.each([
    ["batchAddRepos", () => batchAddRepos([{ owner: "a", name: "b" }])],
    ["addRepo", () => addRepo({ owner: "a", name: "b" })],
    ["createCategory", () => createCategory({ name: "x" })],
    ["deleteCategory", () => deleteCategory(1)],
  ])("%s that times out is sent only once", async (_name, call) => {
    hangUntilAborted();
    const outcome = call().then(
      () => "resolved",
      (e: unknown) => e
    );

    // 推進到足以讓最長的逾時連同重試都跑完：不夠長的話，重送的版本會卡在等 outcome，只看得到測試逾時
    await vi.advanceTimersByTimeAsync(4 * BATCH_ADD_TIMEOUT_MS);

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(await outcome).toMatchObject({ status: 0 });
  });

  it("gives a backfill longer than the default timeout: it fetches up to 50 pages of stargazers", async () => {
    hangUntilAborted();
    let settled: unknown = "pending";
    void backfillStarHistory(1).then(
      () => (settled = "resolved"),
      (e: unknown) => (settled = e)
    );

    await vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS + 1_000);
    expect(settled).toBe("pending");

    // 釘住確切值：差 1ms 還在等，到了才放棄
    await vi.advanceTimersByTimeAsync(BACKFILL_TIMEOUT_MS - DEFAULT_TIMEOUT_MS - 1_000 - 1);
    expect(settled).toBe("pending");
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toMatchObject({ status: 0 });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("getGitHubConnectionStatus asks once when GitHub could not confirm the connection", async () => {
    // 後端每次最多等 GitHub 10 秒：自動重試兩次的話要 30 秒以上才說讀不到
    mockFetch.mockResolvedValue({
      ok: false,
      status: 502,
      json: async () => ({ detail: "Upstream service unreachable" }),
    });
    const outcome = getGitHubConnectionStatus().catch((e: unknown) => e);

    await vi.advanceTimersByTimeAsync(10_000);

    expect(await outcome).toMatchObject({ status: 502 });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("a write that gets a 5xx is sent only once", async () => {
    mockFetch.mockResolvedValue(serverError());
    const outcome = addRepo({ owner: "a", name: "b" }).catch((e: unknown) => e);

    await vi.advanceTimersByTimeAsync(10_000);

    expect(await outcome).toMatchObject({ status: 500 });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["getRepos", () => getRepos()],
    // 下面三個用 POST 只是為了帶 id 清單，後端是唯讀查詢
    ["getContextBadgesBatch", () => getContextBadgesBatch([1])],
    ["getRepoSignalsBatch", () => getRepoSignalsBatch([1])],
    ["getComparisonChart", () => getComparisonChart([1, 2])],
  ])("%s retries a 5xx", async (_name, call) => {
    mockFetch
      .mockResolvedValueOnce(serverError())
      .mockResolvedValueOnce(okEnvelope({ results: {}, repos: [], total: 0 }));
    const outcome = call();

    await vi.advanceTimersByTimeAsync(10_000);

    await expect(outcome).resolves.toBeDefined();
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  // GitHub 說了限流、授權失效，或拒絕了這個請求（GITHUB_FORBIDDEN 也可能是沒認出來的次級限流）：重送結果不會變，只會讓使用者多等
  it.each([
    [429, "GITHUB_RATE_LIMIT"],
    [502, "GITHUB_AUTH_FAILED"],
    [502, "GITHUB_FORBIDDEN"],
  ])("a read that gets %i %s is sent only once", async (status, code) => {
    mockFetch.mockResolvedValue({ ok: false, status, json: async () => ({ detail: "no", code }) });
    const outcome = getRepos().catch((e: unknown) => e);

    await vi.advanceTimersByTimeAsync(10_000);

    expect(await outcome).toMatchObject({ status, code });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("a read that gets GitHub's rate limit still raises the banner", async () => {
    const spy = vi.fn();
    window.addEventListener(RATE_LIMITED_EVENT, spy);
    mockFetch.mockResolvedValue({
      ok: false,
      status: 429,
      json: async () => ({ detail: "no", code: "GITHUB_RATE_LIMIT" }),
    });
    const outcome = getRepos().catch((e: unknown) => e);

    await vi.advanceTimersByTimeAsync(10_000);
    await outcome;

    expect(spy).toHaveBeenCalledTimes(1);
    window.removeEventListener(RATE_LIMITED_EVENT, spy);
  });

  it("a read that gets a 502 without a code (GitHub unreachable) is still retried", async () => {
    mockFetch
      .mockResolvedValueOnce({
        ok: false,
        status: 502,
        json: async () => ({ detail: "Upstream service unreachable" }),
      })
      .mockResolvedValueOnce(okEnvelope({ repos: [], total: 0 }));
    const outcome = getRepos();

    await vi.advanceTimersByTimeAsync(10_000);

    await expect(outcome).resolves.toBeDefined();
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("batchAddRepos keeps waiting for the server past the default 30-second timeout", async () => {
    // 最多 100 筆、每筆先在 GitHub 加星：30 秒內做不完是常態。提早放棄只會顯示失敗，伺服器照樣把它做完
    hangUntilAborted();
    const outcome = batchAddRepos([{ owner: "a", name: "b" }]).catch((e: unknown) => e);

    await vi.advanceTimersByTimeAsync(31_000);
    const firstRequest = mockFetch.mock.calls[0][1] as RequestInit;
    expect(firstRequest.signal?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(4 * BATCH_ADD_TIMEOUT_MS);
    await outcome;
  });

  // 後端的加星每筆至少隔 1 秒：逐筆加星的請求每筆多等這麼久，逾時跟著加，沒有間隔時做得完的照樣做得完
  it.each([
    [
      "batchAddRepos",
      () =>
        batchAddRepos([
          { owner: "a", name: "b" },
          { owner: "c", name: "d" },
          { owner: "e", name: "f" },
        ]),
      BATCH_ADD_TIMEOUT_MS + 3 * STAR_WRITE_INTERVAL_MS,
    ],
    [
      "resolveLocalOnly",
      () => resolveLocalOnly("star", ["a/b", "c/d"]),
      RESOLVE_LOCAL_ONLY_TIMEOUT_MS + 2 * STAR_WRITE_INTERVAL_MS,
    ],
  ])(
    "%s gives each repo the backend's write interval on top of its timeout",
    async (_name, call, limit) => {
      hangUntilAborted();
      let settled: unknown = "pending";
      void call().then(
        () => (settled = "resolved"),
        (e: unknown) => (settled = e)
      );

      await vi.advanceTimersByTimeAsync(limit - 1);
      expect(settled).toBe("pending");
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toMatchObject({ status: 0 });
    }
  );

  it("resolveLocalOnly keeps waiting for the server past the default 30-second timeout", async () => {
    // 清單沒有筆數上限，每筆先用 github_id 問 GitHub 現在的名稱再加星：30 秒內做不完是常態
    hangUntilAborted();
    const outcome = resolveLocalOnly("star", ["a/b"]).catch((e: unknown) => e);

    await vi.advanceTimersByTimeAsync(31_000);
    const firstRequest = mockFetch.mock.calls[0][1] as RequestInit;
    expect(firstRequest.signal?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(4 * RESOLVE_LOCAL_ONLY_TIMEOUT_MS);
    await outcome;
  });
});
