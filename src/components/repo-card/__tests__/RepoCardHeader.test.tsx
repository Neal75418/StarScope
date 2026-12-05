import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { RepoCardHeader } from "../RepoCardHeader";
import type { RepoWithSignals } from "../../../api/client";

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn(),
}));

function makeRepo(overrides: Partial<RepoWithSignals> = {}): RepoWithSignals {
  return {
    id: 1,
    owner: "facebook",
    name: "react",
    full_name: "facebook/react",
    url: "https://github.com/facebook/react",
    description: "A JavaScript library",
    github_id: null,
    language: "JavaScript",
    added_at: "2024-01-01T00:00:00Z",
    updated_at: "2024-06-01T00:00:00Z",
    stars: 200000,
    forks: 40000,
    stars_delta_1d: 70,
    stars_delta_7d: 500,
    stars_delta_30d: 2000,
    velocity: 71.4,
    acceleration: 5.2,
    trend: 1,
    forks_delta_7d: null,
    forks_delta_30d: null,
    issues_delta_7d: null,
    issues_delta_30d: null,
    last_fetched: "2024-06-01T00:00:00Z",
    category_ids: [],
    ...overrides,
  };
}

describe("RepoCardHeader", () => {
  const defaultProps = {
    repo: makeRepo(),
    showChart: false,
    isLoading: false,
    onToggleChart: vi.fn(),
    onFetch: vi.fn(),
    onRemove: vi.fn(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("displays repo full name as link", () => {
    render(<RepoCardHeader {...defaultProps} />);
    expect(screen.getByText("facebook/react")).toBeInTheDocument();
    expect(screen.getByText("facebook/react").closest("a")).toHaveAttribute(
      "href",
      "https://github.com/facebook/react"
    );
  });

  it("renders action buttons", () => {
    render(<RepoCardHeader {...defaultProps} />);
    expect(screen.getByTitle("Show chart")).toBeInTheDocument();
    expect(screen.getByTitle("Refresh")).toBeInTheDocument();
    expect(screen.getByTitle("Remove")).toBeInTheDocument();
  });

  it("calls onToggleChart when chart button clicked", async () => {
    const user = userEvent.setup();
    render(<RepoCardHeader {...defaultProps} />);
    await user.click(screen.getByTitle("Show chart"));
    expect(defaultProps.onToggleChart).toHaveBeenCalled();
  });

  it("shows hide chart title when chart is visible", () => {
    render(<RepoCardHeader {...defaultProps} showChart={true} />);
    expect(screen.getByTitle("Hide chart")).toBeInTheDocument();
  });

  it("marks refresh unavailable and disables remove when loading, and a refresh press does not fetch", async () => {
    const user = userEvent.setup();
    const onFetch = vi.fn();
    render(<RepoCardHeader {...defaultProps} onFetch={onFetch} isLoading={true} />);
    const refresh = screen.getByTitle("Refresh");
    expect(refresh).toHaveAttribute("aria-disabled", "true");
    expect(refresh).not.toBeDisabled();
    expect(screen.getByTitle("Remove")).toBeDisabled();
    await user.click(refresh);
    expect(onFetch).not.toHaveBeenCalled();
  });

  it("fetches when refresh is pressed and nothing is loading", async () => {
    const user = userEvent.setup();
    const onFetch = vi.fn();
    render(<RepoCardHeader {...defaultProps} onFetch={onFetch} />);
    const refresh = screen.getByTitle("Refresh");
    expect(refresh).toHaveAttribute("aria-disabled", "false");
    await user.click(refresh);
    expect(onFetch).toHaveBeenCalledTimes(1);
  });

  it("shows signal count badge when activeSignalCount > 0", () => {
    render(<RepoCardHeader {...defaultProps} activeSignalCount={3} />);
    expect(screen.getByText("⚡ 3")).toBeInTheDocument();
  });

  it("reads the signal count as a sentence, not as the symbol and a bare number", () => {
    // 只有 title 的話報讀不一定念：念 sr-only 的整句，看到的「⚡ 3」不念
    render(<RepoCardHeader {...defaultProps} activeSignalCount={3} />);

    const visible = screen.getByText("⚡ 3");
    expect(visible).toHaveAttribute("aria-hidden", "true");
    expect(screen.getByText("Active signals: 3")).toHaveClass("sr-only");
    // 滑鼠提示掛在藏起來的那段：掛在外層的話，報讀可能把同一句當說明再念一次
    expect(visible).toHaveAttribute("title", "Active signals: 3");
    expect(visible.parentElement).not.toHaveAttribute("title");
  });

  it("does not show signal badge when activeSignalCount is 0", () => {
    render(<RepoCardHeader {...defaultProps} activeSignalCount={0} />);
    expect(screen.queryByText(/⚡/)).not.toBeInTheDocument();
  });

  it("shows remove from category button when selectedCategoryId is set", () => {
    const onRemoveFromCategory = vi.fn();
    render(
      <RepoCardHeader
        {...defaultProps}
        selectedCategoryId={5}
        onRemoveFromCategory={onRemoveFromCategory}
      />
    );
    expect(screen.getByTitle("Remove from Category")).toBeInTheDocument();
  });

  it("calls safeOpenUrl when repo link is clicked", async () => {
    const { openUrl } = await import("@tauri-apps/plugin-opener");
    const user = userEvent.setup();
    render(<RepoCardHeader {...defaultProps} />);

    const link = screen.getByText("facebook/react").closest("a") as HTMLAnchorElement;
    await user.click(link);

    expect(openUrl).toHaveBeenCalledWith("https://github.com/facebook/react");
  });

  it("calls onRemove when remove button clicked", async () => {
    const user = userEvent.setup();
    render(<RepoCardHeader {...defaultProps} />);
    await user.click(screen.getByTitle("Remove"));
    expect(defaultProps.onRemove).toHaveBeenCalled();
  });
});
