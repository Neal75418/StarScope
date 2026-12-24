import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { TrendCard } from "../TrendCard";
import type { TrendingRepo } from "../../../api/client";

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn(),
}));

const mockNavigateTo = vi.fn();
vi.mock("../../../contexts/NavigationContext", () => ({
  useNavigation: () => ({
    navigateTo: mockNavigateTo,
    navigationState: null,
    consumeNavigationState: () => null,
  }),
}));

vi.mock("../../../components/TrendArrow", () => ({
  TrendArrow: ({ trend }: { trend: number | null }) => (
    <span data-testid="trend-arrow">{trend ?? "\u2014"}</span>
  ),
}));

function makeTrending(overrides: Partial<TrendingRepo> = {}): TrendingRepo {
  return {
    id: 1,
    owner: "facebook",
    name: "react",
    full_name: "facebook/react",
    url: "https://github.com/facebook/react",
    description: "A JS library for building UIs",
    language: "JavaScript",
    stars: 200000,
    stars_delta_7d: 500,
    stars_delta_30d: 2000,
    velocity: 71.4,
    acceleration: 5.2,
    trend: 1,
    forks_delta_7d: null,
    forks_delta_30d: null,
    issues_delta_7d: null,
    issues_delta_30d: null,
    rank: 1,
    ...overrides,
  };
}

const mockT = {
  trends: {
    columns: {
      stars: "Stars",
      velocity: "Stars/Day",
      delta7d: "7d \u0394",
    },
    compareWith: "Compare",
  },
  repo: { trend: "Trend" },
} as ReturnType<typeof import("../../../i18n").useI18n>["t"];

describe("TrendCard", () => {
  it("renders repo name and rank badge", () => {
    render(<TrendCard repo={makeTrending()} t={mockT} />);
    expect(screen.getByText("facebook/react")).toBeInTheDocument();
    expect(screen.getByText("#1")).toBeInTheDocument();
  });

  // 這張卡的 7 天 Δ 若寫死 className="trend-card-metric-value positive"，
  // 掉星的 repo 會顯示綠字。斷言 class 而非顏色：測試沒有載入 CSS，
  // 顏色本身由 App.css 的 .trend-card-metric-value.positive／.negative 給
  it("掉星時用負向色，不是寫死的正向色", () => {
    render(<TrendCard repo={makeTrending({ stars_delta_7d: -58 })} t={mockT} />);
    const el = screen.getByText("-58");
    expect(el.className).toContain("negative");
    expect(el.className).not.toContain("positive");
  });

  it("漲星時用正向色", () => {
    render(<TrendCard repo={makeTrending({ stars_delta_7d: 500 })} t={mockT} />);
    expect(screen.getByText("+500").className).toContain("positive");
  });

  it("applies gold class for rank 1", () => {
    render(<TrendCard repo={makeTrending({ rank: 1 })} t={mockT} />);
    const rankEl = screen.getByText("#1");
    expect(rankEl.className).toContain("trend-card-rank-gold");
  });

  it("applies silver class for rank 2", () => {
    render(<TrendCard repo={makeTrending({ rank: 2 })} t={mockT} />);
    const rankEl = screen.getByText("#2");
    expect(rankEl.className).toContain("trend-card-rank-silver");
  });

  it("applies bronze class for rank 3", () => {
    render(<TrendCard repo={makeTrending({ rank: 3 })} t={mockT} />);
    const rankEl = screen.getByText("#3");
    expect(rankEl.className).toContain("trend-card-rank-bronze");
  });

  it("has no special rank class for rank > 3", () => {
    render(<TrendCard repo={makeTrending({ rank: 5 })} t={mockT} />);
    const rankEl = screen.getByText("#5");
    expect(rankEl.className).not.toContain("gold");
    expect(rankEl.className).not.toContain("silver");
    expect(rankEl.className).not.toContain("bronze");
  });

  it("renders description", () => {
    render(<TrendCard repo={makeTrending({ description: "A cool library" })} t={mockT} />);
    expect(screen.getByText("A cool library")).toBeInTheDocument();
  });

  it("renders language badge", () => {
    render(<TrendCard repo={makeTrending({ language: "Rust" })} t={mockT} />);
    expect(screen.getByText("Rust")).toBeInTheDocument();
  });

  it("calls navigateTo with preselectedIds when Compare button is clicked", async () => {
    const user = userEvent.setup();
    mockNavigateTo.mockClear();
    render(<TrendCard repo={makeTrending({ id: 42 })} t={mockT} />);
    await user.click(screen.getByTestId("trend-compare-btn-42"));
    expect(mockNavigateTo).toHaveBeenCalledWith("compare", { preselectedIds: [42] });
  });
});
