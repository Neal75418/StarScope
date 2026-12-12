/**
 * RecommendedForYou 卡片元件測試。
 */

import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("../../../utils/logger", () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

vi.mock("../../../utils/url", () => ({
  safeOpenUrl: vi.fn(),
}));

vi.mock("../../../i18n", async () => {
  const { translations } = await vi.importActual<typeof import("../../../i18n/translations")>(
    "../../../i18n/translations"
  );
  return {
    useI18n: () => ({ t: translations.en, language: "en" }),
    interpolate: (s: string) => s,
  };
});

vi.mock("../../../hooks/usePersonalizedRecs", () => ({
  usePersonalizedRecs: () => ({
    data: {
      recommendations: [
        {
          repo_id: 1,
          full_name: "facebook/react",
          description: "A JavaScript library",
          language: "JavaScript",
          url: "https://github.com/facebook/react",
          stars: 200000,
          velocity: 50,
          trend: 1,
          similarity_score: 0.85,
          shared_topics: ["ui"],
          same_language: true,
          source_repo_id: 2,
          source_repo_name: "vuejs/vue",
        },
      ],
    },
    isError: false,
    isPending: false,
    errorUpdateCount: 0,
    fetchStatus: "idle",
    refetch: vi.fn(),
  }),
}));

vi.mock("../../../contexts/AppStatusContext", () => ({
  useAppStatus: () => ({ isOnline: true, level: "online", showBanner: false, bannerMessage: null }),
}));

vi.mock("../../../hooks/useDismissedRecs", () => ({
  useDismissedRecs: () => ({
    dismissedIds: new Set<number>(),
    dismiss: vi.fn(),
  }),
}));

vi.mock("../Discovery.module.css", () => ({
  default: new Proxy({}, { get: (_, name) => String(name) }),
}));

import { RecommendedForYou } from "../RecommendedForYou";
import { translations } from "../../../i18n/translations";
import { safeOpenUrl } from "../../../utils/url";

describe("RecommendedForYou", () => {
  it("renders repo name as an anchor with correct href", () => {
    render(<RecommendedForYou watchlistFullNames={new Set()} onAddToWatchlist={vi.fn()} />);

    const link = screen.getByText("facebook/react");
    expect(link.tagName).toBe("A");
    expect(link).toHaveAttribute("href", "https://github.com/facebook/react");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
  });

  it("clicking repo name calls safeOpenUrl", async () => {
    render(<RecommendedForYou watchlistFullNames={new Set()} onAddToWatchlist={vi.fn()} />);

    await userEvent.click(screen.getByText("facebook/react"));
    expect(safeOpenUrl).toHaveBeenCalledWith("https://github.com/facebook/react");
  });

  it("names the collapse button after the section and says whether it is open", async () => {
    render(<RecommendedForYou watchlistFullNames={new Set()} onAddToWatchlist={vi.fn()} />);

    const toggle = screen.getByRole("button", {
      name: translations.en.discovery.recommendations.title,
    });
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    await userEvent.click(toggle);

    // 名稱不變：展開了沒有由 aria-expanded 說
    expect(toggle).toHaveAccessibleName(translations.en.discovery.recommendations.title);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("facebook/react")).toBeNull();
  });

  it("shows add-to-watchlist button when handler provided", () => {
    render(<RecommendedForYou watchlistFullNames={new Set()} onAddToWatchlist={vi.fn()} />);

    expect(screen.getByText("+ Watchlist")).toBeInTheDocument();
  });

  it("adds the repo when the button is pressed", async () => {
    const onAdd = vi.fn();
    render(<RecommendedForYou watchlistFullNames={new Set()} onAddToWatchlist={onAdd} />);

    const button = screen.getByRole("button", { name: "+ Watchlist" });
    expect(button).toHaveAttribute("aria-disabled", "false");
    await userEvent.click(button);
    expect(onAdd).toHaveBeenCalledWith(expect.objectContaining({ repo_id: 1 }));
  });

  it("marks the button unavailable while adding, and a press does not add again", async () => {
    const onAdd = vi.fn();
    render(
      <RecommendedForYou
        watchlistFullNames={new Set()}
        onAddToWatchlist={onAdd}
        addingRepoIds={new Set([1])}
      />
    );

    const button = screen.getByRole("button", { name: "+ Watchlist" });
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).not.toBeDisabled();
    await userEvent.click(button);
    expect(onAdd).not.toHaveBeenCalled();
  });

  it("marks the button unavailable once the repo is tracked, and a press does not add it", async () => {
    const onAdd = vi.fn();
    render(
      <RecommendedForYou
        watchlistFullNames={new Set(["facebook/react"])}
        onAddToWatchlist={onAdd}
      />
    );

    const button = screen.getByRole("button", { name: "In Watchlist" });
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).not.toBeDisabled();
    await userEvent.click(button);
    expect(onAdd).not.toHaveBeenCalled();
  });

  it("reads the star count with a word instead of the star symbol", () => {
    render(<RecommendedForYou watchlistFullNames={new Set()} onAddToWatchlist={vi.fn()} />);

    const star = screen.getByText("★");
    expect(star).toHaveAttribute("aria-hidden", "true");
    expect(screen.getByText("Stars")).toHaveClass("sr-only");
    // ★ 不念，念到的是「Stars 200.0K」：標籤與數字之間要有空白
    expect(star.parentElement).toHaveTextContent("★Stars 200.0K");
  });

  it("names the trend arrow by its direction", () => {
    render(<RecommendedForYou watchlistFullNames={new Set()} onAddToWatchlist={vi.fn()} />);

    expect(screen.getByRole("img", { name: "Up" })).toHaveTextContent("↑");
  });
});
