/**
 * useDiscovery 測試：改條件、移除條件、全部清除之後，畫面上的條件與送出的搜尋。搜尋本身見 useDiscoverySearch.test.ts。
 */

import { createElement } from "react";
import type { ReactNode } from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { useDiscovery } from "../useDiscovery";
import type { DiscoveryRepo } from "../../api/client";
import * as searchHelpers from "../../utils/searchHelpers";
import { createTestQueryClient } from "../../lib/react-query";

vi.mock("../../utils/searchHelpers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../utils/searchHelpers")>()),
  fetchSearchResults: vi.fn(),
}));

/** 送出過的搜尋：查詢字串與篩選條件 */
const sentSearches = () =>
  vi
    .mocked(searchHelpers.fetchSearchResults)
    .mock.calls.map(([query, filters]) => [query, filters]);

/** 每一種條件都設了的搜尋 */
const ALL = {
  keyword: "react",
  period: "weekly",
  language: "TypeScript",
  topic: "ui",
  minStars: 100,
  maxStars: 9000,
  license: "mit",
  hideArchived: true,
} as const;

/** 畫面上的條件，攤平成跟 ALL 一樣的一層 */
const shownConditions = ({ keyword, period, filters }: ReturnType<typeof useDiscovery>) => ({
  keyword,
  period,
  ...filters,
});

const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

function renderDiscovery() {
  const client = createTestQueryClient();
  return renderHook(() => useDiscovery(), {
    wrapper: ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children),
  });
}

/** 設好 ALL 並等它搜尋完 */
async function searchForAll(result: { current: ReturnType<typeof useDiscovery> }) {
  const { keyword, period, ...filters } = ALL;
  act(() => result.current.setKeyword(keyword));
  act(() => result.current.setPeriod(period));
  act(() => result.current.setFilters(filters));
  await advance(300);
  await advance(0); // 結果要再過一次計時器才到畫面（React Query 用 setTimeout(0) 通知）
}

describe("useDiscovery", () => {
  beforeEach(() => {
    // 固定在中午：查詢字串裡的日期照今天算，送出跟比對之間不會剛好跨日
    vi.useFakeTimers({ now: new Date("2026-09-25T12:00:00Z") });
    vi.mocked(searchHelpers.fetchSearchResults)
      .mockReset()
      .mockResolvedValue({
        repos: [{ id: 1, full_name: "facebook/react" } as DiscoveryRepo],
        totalCount: 1,
        hasMore: false,
      });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("searches 300ms after the last change, once, with every condition chosen by then", async () => {
    const { result } = renderDiscovery();

    act(() => result.current.setKeyword("re"));
    await advance(200);
    act(() => result.current.setKeyword("react"));
    await advance(200);
    act(() => result.current.setPeriod("weekly"));
    await advance(200);
    act(() => result.current.setFilters({ minStars: 1000 }));
    // 畫面上的條件馬上換
    expect(result.current).toMatchObject({
      keyword: "react",
      period: "weekly",
      filters: { minStars: 1000 },
    });

    await advance(299);
    expect(sentSearches()).toEqual([]);
    await advance(1);
    expect(sentSearches()).toEqual([
      [searchHelpers.buildCombinedQuery("react", "weekly", undefined), { minStars: 1000 }],
    ]);
    await advance(1_000);
    expect(sentSearches()).toHaveLength(1);
  });

  it("says a search is waiting to be sent from the change until it is sent", async () => {
    const { result } = renderDiscovery();
    expect(result.current.searchPending).toBe(false);

    act(() => result.current.setPeriod("weekly"));
    expect(result.current.searchPending).toBe(true);
    await advance(299);
    expect(result.current.searchPending).toBe(true);
    await advance(1);
    expect(result.current.searchPending).toBe(false);

    // 同樣的條件再搜一次、改了又改回來：手上的就是這組條件的結果，不算在等
    act(() => result.current.setPeriod("weekly"));
    expect(result.current.searchPending).toBe(false);
    act(() => result.current.setFilters({ minStars: 1000 }));
    expect(result.current.searchPending).toBe(true);
    act(() => result.current.removeMinStars());
    expect(result.current.searchPending).toBe(false);

    act(() => result.current.setFilters({ minStars: 1000 }));
    await advance(300);
    expect(result.current.searchPending).toBe(false);

    act(() => result.current.setKeyword("vue"));
    act(() => result.current.reset());
    expect(result.current.searchPending).toBe(false);
  });

  it("does not say so again when the day changes", async () => {
    // 期間換成日期才送出：拿送出的字串比的話，換了一天就對不上，會一直說在等
    const { result, rerender } = renderDiscovery();
    act(() => result.current.setPeriod("weekly"));
    await advance(300);

    vi.setSystemTime(new Date("2026-09-26T12:00:00Z"));
    rerender();

    expect(result.current.searchPending).toBe(false);
  });

  it("clears the conditions and the results, and does not send the search that was still waiting", async () => {
    const { result } = renderDiscovery();
    await searchForAll(result);
    expect(result.current.repos).toHaveLength(1);

    act(() => result.current.setKeyword("vue"));
    act(() => result.current.reset());
    await advance(1_000);

    expect(shownConditions(result.current)).toEqual({ keyword: "", period: undefined });
    expect(result.current.hasSearched).toBe(false);
    expect(result.current.repos).toEqual([]);
    expect(sentSearches()).toHaveLength(1);
  });

  it.each([
    ["removeKeyword", "keyword", ""],
    ["removePeriod", "period", undefined],
    ["removeLanguage", "language", undefined],
    ["removeTopic", "topic", undefined],
    ["removeMinStars", "minStars", undefined],
    ["removeMaxStars", "maxStars", undefined],
    ["removeLicense", "license", undefined],
    ["removeHideArchived", "hideArchived", undefined],
  ] as const)("%s searches again without that condition only", async (remove, removed, empty) => {
    const { result } = renderDiscovery();
    await searchForAll(result);

    act(() => result.current[remove]());
    const left = { ...ALL, [removed]: empty };
    expect(shownConditions(result.current)).toEqual(left);

    await advance(300);
    const { keyword, period, ...filters } = left;
    expect(sentSearches().slice(1)).toEqual([
      [searchHelpers.buildCombinedQuery(keyword, period, filters.language), filters],
    ]);
  });
});
