/**
 * 本週新版本面板。
 *
 * 為什麼加這一欄：HN 一週只講得到 94 個追蹤中 repo 的 5 個，同一份清單近 7 天卻有
 * 14 個發了新版本。標記（破壞性變更 / 安全性）是把「14 個新版本」變成
 * 「這兩個今天該點進去」的關鍵，所以標記顯示不出來這一欄就沒有意義。
 */

import { describe, it, expect, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { createElement } from "react";
import type { ReactNode } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createTestQueryClient } from "../../../lib/react-query";
import { WeeklySummary } from "../WeeklySummary";
import type { UncheckedRepos, WeeklyRelease, WeeklySummaryResponse } from "../../../api/types";

vi.mock("../../../utils/logger", () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../../utils/url", () => ({ safeOpenUrl: vi.fn() }));
vi.mock("../../Skeleton", () => ({ Skeleton: () => null }));

const state = vi.hoisted(() => ({ data: null as unknown }));
vi.mock("../../../hooks/useWeeklySummary", () => ({
  // 元件用 loadStatus 讀這些欄位。這裡固定是「讀到了、沒有失敗」；讀不到的畫面在 WeeklySummaryLoad.test.tsx 測
  useWeeklySummary: () => ({
    data: state.data,
    isError: false,
    isPending: false,
    errorUpdateCount: 0,
    fetchStatus: "idle",
    refetch: vi.fn(),
  }),
}));

function release(overrides: Partial<WeeklyRelease> = {}): WeeklyRelease {
  return {
    repo_id: 1,
    repo_name: "ollama/ollama",
    title: "v0.12.0",
    url: "https://github.com/ollama/ollama/releases/tag/v0.12.0",
    tags: [],
    published_at: "2026-08-14T00:00:00Z",
    ...overrides,
  };
}

const ALL_CHECKED: UncheckedRepos = { releases: 0, hn: 0, signals: 0, any: 0, tracked: 94 };

function renderWith(releases: WeeklyRelease[], unchecked: UncheckedRepos | null = ALL_CHECKED) {
  state.data = {
    period_start: "2026-08-09",
    period_end: "2026-08-16",
    total_repos: 94,
    total_new_stars: 0,
    repos_compared: 94,
    top_gainers: [],
    top_losers: [],
    alerts_triggered: 0,
    early_signals_detected: 0,
    early_signals_by_type: {},
    hn_mentions: [],
    releases,
    accelerating: 0,
    decelerating: 0,
  } satisfies WeeklySummaryResponse;

  const client = createTestQueryClient();
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children);
  return render(createElement(WeeklySummary, { unchecked }), { wrapper });
}

describe("WeeklySummary releases", () => {
  it("lists the week's releases with a link to each", () => {
    renderWith([release(), release({ repo_id: 2, repo_name: "n8n-io/n8n", title: "v1.5.0" })]);

    const panel = screen.getByTestId("weekly-releases");
    expect(within(panel).getByText("ollama/ollama")).toBeInTheDocument();
    expect(within(panel).getByText("v1.5.0")).toBeInTheDocument();
    expect(within(panel).getAllByRole("link")).toHaveLength(2);
  });

  it("shows the tags that decide whether to read it today", () => {
    renderWith([
      release({ repo_name: "redis/jedis", title: "v6.2.0", tags: ["breaking", "deprecation"] }),
    ]);

    const panel = screen.getByTestId("weekly-releases");
    // 測試環境走英文文案（src/test/setup.ts 的全域 mock）
    expect(within(panel).getByText("breaking")).toBeInTheDocument();
    expect(within(panel).getByText("deprecation")).toBeInTheDocument();
  });

  it("renders nothing extra for an untagged release", () => {
    renderWith([release({ tags: [] })]);

    const panel = screen.getByTestId("weekly-releases");
    expect(within(panel).queryByText("breaking")).not.toBeInTheDocument();
    expect(within(panel).queryByText("security")).not.toBeInTheDocument();
  });

  it("says so when the week had no releases", () => {
    renderWith([]);

    expect(screen.getByTestId("weekly-releases")).toHaveTextContent(/no new releases/i);
  });

  it("survives a response from a sidecar that does not send releases yet", () => {
    // 前端比後端新時欄位不存在。少了 `?? []` 的話，讀 releases.length 就拋錯，整個儀表板換成錯誤畫面
    const { releases: _omitted, ...withoutField } = {
      period_start: "2026-08-09",
      period_end: "2026-08-16",
      total_repos: 94,
      total_new_stars: 0,
      repos_compared: 94,
      top_gainers: [],
      top_losers: [],
      alerts_triggered: 0,
      early_signals_detected: 0,
      early_signals_by_type: {},
      hn_mentions: [],
      releases: [],
      accelerating: 0,
      decelerating: 0,
    } satisfies WeeklySummaryResponse;
    state.data = withoutField;

    const client = createTestQueryClient();
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);
    render(createElement(WeeklySummary, { unchecked: ALL_CHECKED }), { wrapper });

    expect(screen.getByTestId("weekly-releases")).toHaveTextContent(/no new releases/i);
  });
});

describe("WeeklySummary empty lists", () => {
  // 「近 7 天無新版本」「近 7 天無 HN 提及」只在現在追蹤的每個都檢查過時才說：之後才加入的、那種檢查沒做完過的，空著不代表沒有
  const NO_RELEASES = "No new releases in the last 7 days";
  const NO_HN = "No HN mentions in the last 7 days";

  it("says releases were not checked for every repo, instead of none, when some were not", () => {
    renderWith([], { ...ALL_CHECKED, releases: 3, any: 3 });

    const panel = screen.getByTestId("weekly-releases");
    expect(panel).toHaveTextContent(
      /not every tracked repo has been checked for releases yet \(3 to go\)/i
    );
    expect(panel).not.toHaveTextContent(NO_RELEASES);
    expect(screen.getByText(NO_HN)).toBeInTheDocument();
  });

  it("says HN was not checked for every repo, instead of none, when some were not", () => {
    renderWith([], { ...ALL_CHECKED, hn: 2, any: 2 });

    expect(
      screen.getByText("Not every tracked repo has been checked on HN yet (2 to go)")
    ).toBeInTheDocument();
    expect(screen.queryByText(NO_HN)).not.toBeInTheDocument();
    expect(screen.getByTestId("weekly-releases")).toHaveTextContent(NO_RELEASES);
  });

  it("says neither while it is not known whether every repo was checked", () => {
    renderWith([], null);

    expect(screen.getByTestId("weekly-releases")).not.toHaveTextContent(NO_RELEASES);
    expect(screen.queryByText(NO_HN)).not.toBeInTheDocument();
    expect(screen.getAllByText("—").length).toBeGreaterThanOrEqual(2);
  });
});
