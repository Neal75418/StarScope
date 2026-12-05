/**
 * 探索頁「目前篩選」的標籤。
 */
import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { ActiveFilters } from "../ActiveFilters";

const handlers = {
  onRemoveKeyword: vi.fn(),
  onRemovePeriod: vi.fn(),
  onRemoveLanguage: vi.fn(),
  onRemoveTopic: vi.fn(),
  onRemoveMinStars: vi.fn(),
  onRemoveMaxStars: vi.fn(),
  onRemoveLicense: vi.fn(),
  onRemoveHideArchived: vi.fn(),
  onClearAll: vi.fn(),
};

describe("ActiveFilters star tags", () => {
  it.each([
    ["a range", { minStars: 100, maxStars: 900 }, "★Stars 100 - 900"],
    ["a minimum", { minStars: 100 }, "★Stars ≥ 100"],
    ["a maximum", { maxStars: 900 }, "★Stars ≤ 900"],
  ])("%s reads as Stars, not the ★ symbol", (_, stars, text) => {
    render(<ActiveFilters {...handlers} {...stars} />);

    const star = screen.getByText("★");
    expect(star).toHaveAttribute("aria-hidden", "true");
    expect(screen.getByText("Stars")).toHaveClass("sr-only");
    // 報讀念「Stars ≥ 100」：星數與數字之間要有空白
    expect(star.parentElement).toHaveTextContent(text);
  });

  it("keeps the star, its label and the number in one piece inside the tag", () => {
    // 標籤是 inline-flex＋gap（jsdom 看不到 CSS，這裡守結構）：拆成各自的 flex item 的話，
    // ★ 與數字之間的空白會被吃掉、改成 gap 的寬度，比原本的空白寬
    render(<ActiveFilters {...handlers} minStars={100} />);

    const tag = screen.getByRole("button", { name: /^Remove .* filter$/ }).parentElement;
    const star = screen.getByText("★");
    const item = Array.from(tag?.children ?? []).find((child) => child.contains(star));
    expect(item).toHaveTextContent("★Stars ≥ 100");
  });
});
