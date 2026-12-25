import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  buildCombinedQuery,
  getStartDateForPeriod,
  getMinStarsForPeriod,
  fetchSearchResults,
} from "../searchHelpers";

vi.mock("../../api/client", () => {
  class MockApiError extends Error {
    status: number;
    detail: string;
    constructor(status: number, detail: string) {
      super(detail);
      this.status = status;
      this.detail = detail;
      this.name = "ApiError";
    }
  }
  return {
    searchRepos: vi.fn(),
    ApiError: MockApiError,
  };
});

import { searchRepos, ApiError } from "../../api/client";
const mockSearchRepos = vi.mocked(searchRepos);

describe("searchHelpers", () => {
  describe("buildCombinedQuery", () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2024-06-15T12:00:00Z"));
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("returns keyword only when no period or language", () => {
      expect(buildCombinedQuery("react", undefined, undefined)).toBe("react");
    });

    it("returns empty string for empty keyword and no filters", () => {
      expect(buildCombinedQuery("", undefined, undefined)).toBe("");
    });

    it.each([
      ["daily", "react created:>2024-06-14 stars:>=10"],
      ["weekly", "react created:>2024-06-08 stars:>=50"],
      ["monthly", "react created:>2024-05-16 stars:>=100"],
      ["yearly", "react created:>2023-06-16 stars:>=500"],
    ] as const)(
      "limits a %s search by that period's start date and star count",
      (period, query) => {
        expect(buildCombinedQuery("react", period, undefined)).toBe(query);
      }
    );

    it("combines all filters", () => {
      expect(buildCombinedQuery("web", "daily", "JavaScript")).toBe(
        "web created:>2024-06-14 stars:>=10 language:JavaScript"
      );
    });

    it("trims keyword whitespace", () => {
      expect(buildCombinedQuery("  react ", undefined, undefined)).toBe("react");
      expect(buildCombinedQuery("  ", undefined, undefined)).toBe("");
    });

    it("separates qualifiers with spaces — GitHub search needs that exact shape", () => {
      // 分隔符要是空格：改成逗號的話 GitHub 不把 language: 當成篩選條件，別的語言也會搜到
      expect(buildCombinedQuery("react", undefined, "TypeScript")).toBe(
        "react language:TypeScript"
      );
    });
  });

  describe("getStartDateForPeriod", () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2024-06-15T12:00:00Z"));
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("returns yesterday for daily", () => {
      expect(getStartDateForPeriod("daily")).toBe("2024-06-14");
    });

    it("returns 7 days ago for weekly", () => {
      expect(getStartDateForPeriod("weekly")).toBe("2024-06-08");
    });

    it("returns 30 days ago for monthly", () => {
      expect(getStartDateForPeriod("monthly")).toBe("2024-05-16");
    });

    it("returns 365 days ago for yearly", () => {
      expect(getStartDateForPeriod("yearly")).toBe("2023-06-16");
    });

    describe("in Taiwan before 8 in the morning", () => {
      const originalTz = process.env.TZ;

      beforeEach(() => {
        process.env.TZ = "Asia/Taipei";
        // 台灣 6 月 16 日 07:30，UTC 還是 15 日
        vi.setSystemTime(new Date("2024-06-15T23:30:00Z"));
      });

      afterEach(() => {
        if (originalTz === undefined) delete process.env.TZ;
        else process.env.TZ = originalTz;
      });

      it("counts back from the UTC date, the one GitHub goes by", () => {
        // 前提：這時本機日期真的跟 UTC 日期不同
        expect(new Date().getDate()).toBe(16);
        // 用本機日期會是 06-15：GitHub 只回 UTC 16 日起建立的，那時還沒有
        expect(getStartDateForPeriod("daily")).toBe("2024-06-14");
      });
    });
  });

  describe("getMinStarsForPeriod", () => {
    it("returns 10 for daily", () => {
      expect(getMinStarsForPeriod("daily")).toBe(10);
    });

    it("returns 50 for weekly", () => {
      expect(getMinStarsForPeriod("weekly")).toBe(50);
    });

    it("returns 100 for monthly", () => {
      expect(getMinStarsForPeriod("monthly")).toBe(100);
    });

    it("returns 500 for yearly", () => {
      expect(getMinStarsForPeriod("yearly")).toBe(500);
    });
  });

  describe("fetchSearchResults", () => {
    beforeEach(() => {
      vi.clearAllMocks();
    });

    it("returns search results on success", async () => {
      mockSearchRepos.mockResolvedValueOnce({
        repos: [
          {
            id: 1,
            full_name: "facebook/react",
            owner: "facebook",
            name: "react",
            description: "A JS library",
            url: "https://github.com/facebook/react",
            stars: 200000,
            forks: 40000,
            language: "JavaScript",
            topics: [],
            created_at: "2013-01-01",
            updated_at: "2024-01-01",
            owner_avatar_url: null,
            open_issues_count: 0,
            license_spdx: null,
            license_name: null,
            archived: false,
          },
        ],
        total_count: 1,
        page: 1,
        per_page: 30,
        has_more: false,
      });

      const result = await fetchSearchResults("react", {}, 1);
      expect(result.repos).toHaveLength(1);
      expect(result.totalCount).toBe(1);
      expect(result.hasMore).toBe(false);
    });

    it("re-throws AbortError", async () => {
      const abortError = new DOMException("Aborted", "AbortError");
      mockSearchRepos.mockRejectedValueOnce(abortError);

      try {
        await fetchSearchResults("react", {}, 1);
        expect.unreachable("Should have thrown");
      } catch (err) {
        expect((err as Error).message).toBe("Aborted");
      }
    });

    it.each([
      ["a rate limit", new ApiError(429, "Too many requests")],
      ["any other error", new Error("Server error")],
    ])("passes %s on as a failure instead of an empty page", async (_what, error) => {
      // 包成一頁空的結果的話，React Query 當成成功的一頁快取起來：同樣條件再搜也不再讀、沒有重試
      mockSearchRepos.mockRejectedValueOnce(error);

      await expect(fetchSearchResults("react", {}, 1)).rejects.toBe(error);
    });

    it("passes abort signal to searchRepos", async () => {
      mockSearchRepos.mockResolvedValueOnce({
        repos: [],
        total_count: 0,
        page: 1,
        per_page: 30,
        has_more: false,
      });

      const controller = new AbortController();
      await fetchSearchResults("react", {}, 1, controller.signal);
      expect(mockSearchRepos).toHaveBeenCalledWith("react", {}, 1, controller.signal);
    });

    it("does not send a search whose signal is already aborted", async () => {
      const controller = new AbortController();
      controller.abort();

      await expect(fetchSearchResults("react", {}, 1, controller.signal)).rejects.toBeDefined();
      expect(mockSearchRepos).not.toHaveBeenCalled();
    });

    it("passes filters and page to searchRepos", async () => {
      mockSearchRepos.mockResolvedValueOnce({
        repos: [],
        total_count: 0,
        page: 3,
        per_page: 30,
        has_more: false,
      });

      await fetchSearchResults("test", { language: "Python" }, 3);
      expect(mockSearchRepos).toHaveBeenCalledWith("test", { language: "Python" }, 3, undefined);
    });
  });
});
