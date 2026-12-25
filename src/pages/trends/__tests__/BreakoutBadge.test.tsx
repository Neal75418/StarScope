import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { BreakoutBadge } from "../BreakoutBadge";
import type { EarlySignal } from "../../../api/types";

// 保留真實模組：formatSignalDescription 要用 interpolate 與 t.dashboard.signals.copy。
// 只把 breakout 標籤固定在這裡（值跟英文翻譯相同）：翻譯改了標籤的字，這裡的斷言不必跟著改
vi.mock("../../../i18n", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../i18n")>();
  const en = actual.getTranslations("en");
  return {
    ...actual,
    useI18n: () => ({
      t: {
        ...en,
        trends: {
          ...en.trends,
          breakouts: {
            more: "+{count} more",
            types: {
              breakout: "Breakout",
              sudden_spike: "Spike",
              rising_star: "Rising",
              viral_hn: "HN Viral",
            },
          },
        },
      },
    }),
  };
});

function makeSignal(overrides: Partial<EarlySignal> = {}): EarlySignal {
  return {
    id: 1,
    repo_id: 1,
    repo_name: "foo/bar",
    signal_type: "breakout",
    severity: "high",
    description: "Breakout detected",
    velocity_value: 50,
    star_count: 1000,
    percentile_rank: 99,
    baseline_value: null,
    context_title: null,
    detected_at: "2024-01-01T00:00:00Z",
    expires_at: null,
    acknowledged: false,
    acknowledged_at: null,
    ...overrides,
  };
}

describe("BreakoutBadge", () => {
  it("renders nothing when signals array is empty", () => {
    const { container } = render(<BreakoutBadge signals={[]} />);
    expect(container.innerHTML).toBe("");
  });

  it("renders nothing when all signals are acknowledged", () => {
    const { container } = render(
      <BreakoutBadge
        signals={[
          makeSignal({ acknowledged: true }),
          makeSignal({ id: 2, signal_type: "rising_star", acknowledged: true }),
        ]}
      />
    );
    expect(container.innerHTML).toBe("");
  });

  it("renders a single badge for one active signal", () => {
    render(<BreakoutBadge signals={[makeSignal()]} />);
    expect(screen.getByTestId("breakout-badges")).toBeInTheDocument();
    expect(screen.getByText("Breakout")).toBeInTheDocument();
  });

  it("renders up to 2 badges and shows '+N more' for extras", () => {
    const signals = [
      makeSignal({ id: 1, signal_type: "breakout" }),
      makeSignal({ id: 2, signal_type: "sudden_spike" }),
      makeSignal({ id: 3, signal_type: "rising_star" }),
      makeSignal({ id: 4, signal_type: "viral_hn" }),
    ];

    render(<BreakoutBadge signals={signals} />);

    // 前 2 種各顯示一個標記
    expect(screen.getByText("Breakout")).toBeInTheDocument();
    expect(screen.getByText("Spike")).toBeInTheDocument();

    // 其餘 2 種只算進 "+2 more"，不另外顯示
    expect(screen.getByText("+2 more")).toBeInTheDocument();
    expect(screen.queryByText("Rising")).not.toBeInTheDocument();
    expect(screen.queryByText("HN Viral")).not.toBeInTheDocument();
  });

  it("deduplicates signals by type", () => {
    const signals = [
      makeSignal({ id: 1, signal_type: "breakout" }),
      makeSignal({ id: 2, signal_type: "breakout" }),
      makeSignal({ id: 3, signal_type: "breakout" }),
    ];

    render(<BreakoutBadge signals={signals} />);

    // 有 3 個訊號，"Breakout" badge 只出現一個
    const badges = screen.getAllByText("Breakout");
    expect(badges).toHaveLength(1);
    expect(screen.queryByText(/\+\d+ more/)).not.toBeInTheDocument();
  });

  it("names each badge by its label for screen readers", () => {
    render(<BreakoutBadge signals={[makeSignal({ id: 1, signal_type: "sudden_spike" })]} />);

    expect(screen.getByRole("img", { name: "Spike" })).toBeInTheDocument();
  });

  it("applies correct CSS class for each signal type", () => {
    const signals = [
      makeSignal({ id: 1, signal_type: "sudden_spike" }),
      makeSignal({ id: 2, signal_type: "viral_hn" }),
    ];

    render(<BreakoutBadge signals={signals} />);

    const spike = screen.getByText("Spike");
    expect(spike.className).toContain("breakout-badge-sudden_spike");

    const viral = screen.getByText("HN Viral");
    expect(viral.className).toContain("breakout-badge-viral_hn");
  });

  it("sets title attribute from signal description", () => {
    const signals = [makeSignal({ description: "Testing tooltip" })];

    render(<BreakoutBadge signals={signals} />);

    const badge = screen.getByText("Breakout");
    expect(badge).toHaveAttribute("title", "Testing tooltip");
  });

  it("exposes description via aria-describedby and sr-only span", () => {
    const signals = [makeSignal({ description: "Velocity exceeds threshold" })];
    render(<BreakoutBadge signals={signals} />);

    const badge = screen.getByText("Breakout");
    const descId = badge.getAttribute("aria-describedby") ?? "";
    expect(descId).not.toBe("");

    const descSpan = document.getElementById(descId);
    expect(descSpan).toBeInTheDocument();
    expect(descSpan).toHaveClass("sr-only");
    expect(descSpan).toHaveTextContent("Velocity exceeds threshold");
  });

  it("omits aria-describedby when description is empty", () => {
    const signals = [makeSignal({ description: "" })];
    render(<BreakoutBadge signals={signals} />);

    const badge = screen.getByText("Breakout");
    expect(badge).not.toHaveAttribute("aria-describedby");
  });

  it("shows all signal type labels correctly", () => {
    // 一次最多顯示 2 種，所以每種各自 render
    const types: Array<{ type: EarlySignal["signal_type"]; label: string }> = [
      { type: "breakout", label: "Breakout" },
      { type: "sudden_spike", label: "Spike" },
      { type: "rising_star", label: "Rising" },
      { type: "viral_hn", label: "HN Viral" },
    ];

    for (const { type, label } of types) {
      const { unmount } = render(<BreakoutBadge signals={[makeSignal({ signal_type: type })]} />);
      expect(screen.getByText(label)).toBeInTheDocument();
      unmount();
    }
  });

  it("renders the template description when the structured params are present", () => {
    // 其他測試的 breakout 訊號沒有 baseline_value，顯示的是後端給的 description；只有這條看模板產生的文字
    const signals = [
      makeSignal({ signal_type: "breakout", velocity_value: 12.3, baseline_value: 2 }),
    ];
    render(<BreakoutBadge signals={signals} />);
    const badge = screen.getByTitle("Breakout: velocity went from 2 to 12.3 stars/day");
    expect(badge).toHaveTextContent("Breakout: velocity went from 2 to 12.3 stars/day");
  });
});
