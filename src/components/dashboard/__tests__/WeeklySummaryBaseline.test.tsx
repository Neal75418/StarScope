/**
 * 「近 7 天摘要」在沒有 7 天前快照可比時，不能講得像已經比過了。
 * 那時後端的總和是 0，跟「比過、沒有變動」的 0 分不出來，要看 repos_compared。另外驗不畫訊號總覽。
 */

import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { createElement } from "react";
import type { ReactNode } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createTestQueryClient } from "../../../lib/react-query";
import { WeeklySummary } from "../WeeklySummary";
import type { WeeklySummaryResponse } from "../../../api/types";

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

function summary(overrides: Partial<WeeklySummaryResponse> = {}): WeeklySummaryResponse {
  return {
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
    ...overrides,
  };
}

function renderWith(data: WeeklySummaryResponse) {
  state.data = data;
  const client = createTestQueryClient();
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children);
  return render(createElement(WeeklySummary, { unchecked: null }), { wrapper });
}

describe("WeeklySummary without a 7-day baseline", () => {
  it("does not claim zero stars when nothing could be compared", () => {
    renderWith(summary({ repos_compared: 0, total_new_stars: 0 }));

    // 測試環境走英文文案（src/test/setup.ts 的全域 mock）
    expect(screen.getByTestId("weekly-total-stars")).toHaveTextContent(/not comparable/i);
    expect(screen.getByTestId("weekly-total-stars")).not.toHaveTextContent(
      /stars in the last 7 days/i
    );
  });

  it("reports a real zero as a total, not as 'not comparable'", () => {
    // 94 個都比對過了、就是沒動：這個 0 有意義，標題旁要照常顯示總和
    renderWith(summary({ repos_compared: 94, total_new_stars: 0 }));

    expect(screen.getByTestId("weekly-total-stars")).toHaveTextContent(/stars in the last 7 days/i);
  });

  it("shows the real total once repos can be compared", () => {
    renderWith(summary({ repos_compared: 94, total_new_stars: 1234 }));

    // formatDelta 會縮寫成 +1.2K，不是原始數字
    expect(screen.getByTestId("weekly-total-stars")).toHaveTextContent("+1.2K");
  });
});

describe("WeeklySummary against an older sidecar", () => {
  it("treats a missing repos_compared as nothing compared", () => {
    // 前端比後端新時（開發常態）欄位不存在。只比 `=== 0` 的話，`undefined === 0` 是 false，
    // 於是走進有把握的那一支，把「沒得比」講成「0 顆星」——正是要消掉的行為。
    const { repos_compared: _omitted, ...withoutField } = summary({ total_new_stars: 0 });
    renderWith(withoutField as WeeklySummaryResponse);

    expect(screen.getByTestId("weekly-total-stars")).toHaveTextContent(/not comparable/i);
  });
});

describe("WeeklySummary signals overview", () => {
  it("不渲染訊號總覽——那四個數字都有更好的去處", () => {
    // 訊號總覽只有數字，點不進去、也看不出是哪幾個。要看是哪幾個：警報在「自上次以來」（上次看過之後的），
    // 早期訊號在「訊號焦點」（最多 5 則）。
    // 四個都用畫面上別處不會有的數字
    const { container } = renderWith(
      summary({
        alerts_triggered: 701,
        early_signals_detected: 702,
        accelerating: 703,
        decelerating: 704,
      })
    );

    expect(screen.getByTestId("weekly-releases")).toBeInTheDocument();
    expect(container).not.toHaveTextContent(/70[1-4]/);
  });
});
