import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { userEvent, type UserEvent } from "@testing-library/user-event";
import { TrendRow } from "../TrendRow";
import { interpolate, translations } from "../../../i18n";
import type { TrendingRepo } from "../../../api/client";
import type { ReactNode } from "react";

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn(),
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
    description: "A JS library",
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

function renderInTable(ui: ReactNode) {
  return render(
    <table>
      <tbody>{ui}</tbody>
    </table>
  );
}

describe("TrendRow", () => {
  it("renders repo name and rank", () => {
    renderInTable(<TrendRow repo={makeTrending()} isExpanded={false} onToggleExpand={vi.fn()} />);
    expect(screen.getByText("facebook/react")).toBeInTheDocument();
    expect(document.querySelector(".rank-badge")).toHaveTextContent("1");
  });

  it("colours the badge by rank, only for the top three", () => {
    // 不照第幾列：展開的詳細資料自己佔一列，「僅顯示有訊號」時第一列也不一定是第 1 名
    const classOf = (rank: number) => {
      const { container, unmount } = renderInTable(
        <TrendRow repo={makeTrending({ rank })} isExpanded={false} onToggleExpand={vi.fn()} />
      );
      const className = container.querySelector(".rank-badge")?.className;
      unmount();
      return className;
    };

    expect([1, 2, 3, 4, 10].map(classOf)).toEqual([
      "rank-badge rank-1",
      "rank-badge rank-2",
      "rank-badge rank-3",
      "rank-badge",
      "rank-badge",
    ]);
  });

  it("shows collapse chevron when expanded", () => {
    renderInTable(<TrendRow repo={makeTrending()} isExpanded={true} onToggleExpand={vi.fn()} />);
    expect(screen.getByText("\u25be")).toBeInTheDocument(); // ▾
  });

  it("shows expand chevron when collapsed", () => {
    renderInTable(<TrendRow repo={makeTrending()} isExpanded={false} onToggleExpand={vi.fn()} />);
    expect(screen.getByText("\u25b8")).toBeInTheDocument(); // ▸
  });

  it("calls onToggleExpand when row is clicked", async () => {
    const user = userEvent.setup();
    const onToggleExpand = vi.fn();
    renderInTable(
      <TrendRow
        repo={makeTrending({ id: 42 })}
        isExpanded={false}
        onToggleExpand={onToggleExpand}
      />
    );
    await user.click(screen.getByTestId("trend-row-42"));
    expect(onToggleExpand).toHaveBeenCalledWith(42);
  });

  it("has a button that names the repo and says whether its details are open", () => {
    const name = interpolate(translations.en.trends.expand.details, { repo: "facebook/react" });
    const { rerender } = renderInTable(
      <TrendRow repo={makeTrending()} isExpanded={false} onToggleExpand={vi.fn()} />
    );
    const button = screen.getByRole("button", { name });
    expect(button).toHaveAttribute("aria-expanded", "false");
    expect(button).not.toHaveAttribute("aria-controls");

    rerender(
      <table>
        <tbody>
          <TrendRow repo={makeTrending()} isExpanded={true} onToggleExpand={vi.fn()} />
        </tbody>
      </table>
    );
    expect(button).toHaveAttribute("aria-expanded", "true");
    // 只有按鈕說：列不是控制項，報讀不會把列上的 aria-expanded 跟按鈕連在一起
    expect(screen.getByTestId("trend-row-1")).not.toHaveAttribute("aria-expanded");
  });

  it.each([
    ["a click", (user: UserEvent, button: HTMLElement) => user.click(button)],
    ["Enter", (user: UserEvent) => user.keyboard("{Enter}")],
    ["Space", (user: UserEvent) => user.keyboard(" ")],
    ["holding Enter", (user: UserEvent) => user.keyboard("{Enter>5/}")],
  ])("toggles once on %s on the button", async (_label, press) => {
    const user = userEvent.setup();
    const onToggleExpand = vi.fn();
    renderInTable(
      <TrendRow
        repo={makeTrending({ id: 42 })}
        isExpanded={false}
        onToggleExpand={onToggleExpand}
      />
    );
    await user.tab();
    const button = screen.getByRole("button");
    expect(button).toHaveFocus();

    await press(user, button);

    expect(onToggleExpand).toHaveBeenCalledTimes(1);
    expect(onToggleExpand).toHaveBeenCalledWith(42);
  });

  it("renders language badge when language is set", () => {
    renderInTable(
      <TrendRow
        repo={makeTrending({ language: "Rust" })}
        isExpanded={false}
        onToggleExpand={vi.fn()}
      />
    );
    expect(screen.getByText("Rust")).toBeInTheDocument();
  });

  it("has expanded class when isExpanded is true", () => {
    renderInTable(<TrendRow repo={makeTrending()} isExpanded={true} onToggleExpand={vi.fn()} />);
    expect(screen.getByTestId("trend-row-1")).toHaveClass("expanded");
  });
});
