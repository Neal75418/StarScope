/**
 * 星數圖表的顏色寫成 CSS 變數：切換主題時，開著的圖表跟著換。
 * jsdom 不會把變數算成顏色，這裡驗圖上每個用到顏色的地方寫的是哪個變數。
 */
import { cloneElement, type ReactElement } from "react";
import { describe, it, expect, vi } from "vitest";
import { fireEvent, render, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { StarsChart } from "../StarsChart";
import { createTestQueryClient } from "../../lib/react-query";

vi.mock("../../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api/client")>();
  return {
    ...actual,
    getStarsChart: vi.fn().mockResolvedValue({
      data_points: [
        { date: "2026-01-01", stars: 100, forks: 0, open_issues: 0 },
        { date: "2026-01-02", stars: 120, forks: 0, open_issues: 0 },
        { date: "2026-01-03", stars: 150, forks: 0, open_issues: 0 },
      ],
    }),
    getBackfillStatus: vi.fn().mockResolvedValue({ can_backfill: false }),
  };
});

// jsdom 沒有版面，ResponsiveContainer 拿不到尺寸就整張不畫：只換掉這一層，底下是真的 recharts
vi.mock("recharts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("recharts")>();
  return {
    ...actual,
    ResponsiveContainer: ({ children }: { children: ReactElement }) =>
      cloneElement(children, { width: 600, height: 180 } as Partial<unknown>),
  };
});

describe("StarsChart colors", () => {
  it("come from the theme's variables everywhere on the chart", async () => {
    const { container } = render(
      <QueryClientProvider client={createTestQueryClient()}>
        <StarsChart repoId={1} />
      </QueryClientProvider>
    );
    const attributes = (selector: string, name: string) => [
      ...new Set([...container.querySelectorAll(selector)].map((el) => el.getAttribute(name))),
    ];
    await waitFor(() =>
      expect(attributes(".recharts-line-curve", "stroke")).toEqual(["var(--chart-line)"])
    );
    expect(attributes(".recharts-cartesian-grid line", "stroke")).toEqual(["var(--chart-grid)"]);
    expect(attributes(".recharts-cartesian-axis-tick-value", "fill")).toEqual([
      "var(--chart-tick)",
    ]);

    fireEvent.mouseMove(container.querySelector(".recharts-wrapper") as HTMLElement, {
      clientX: 300,
      clientY: 80,
    });
    await waitFor(() =>
      expect(attributes(".recharts-active-dot circle", "fill")).toEqual(["var(--chart-line)"])
    );
    expect(container.querySelector<HTMLElement>(".recharts-tooltip-label")?.style.color).toBe(
      "var(--chart-tooltip-text)"
    );
  });
});
