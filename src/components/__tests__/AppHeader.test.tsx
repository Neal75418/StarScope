/**
 * AppHeader：離線指示的警告符號是裝飾，報讀只念「離線」；窄視窗會收起文字的按鈕，名稱不能只靠文字。
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen } from "@testing-library/react";
import { AppHeader } from "../AppHeader";
import { translations } from "../../i18n/translations";

// 通知中心有自己的輪詢與測試，這裡只看 header 本身
vi.mock("../NotificationCenter", () => ({ NotificationCenter: () => null }));

const t = translations.en;

function renderHeader() {
  render(
    <AppHeader
      currentPage="dashboard"
      onPageChange={vi.fn()}
      theme="light"
      onThemeToggle={vi.fn()}
      language="en"
      onLanguageToggle={vi.fn()}
      t={t}
    />
  );
}

describe("AppHeader", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("hides the warning sign of the offline indicator from screen readers", () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    renderHeader();

    const indicator = screen.getByRole("status");
    expect(indicator).toHaveTextContent(`⚠ ${t.common.offline}`);
    expect(screen.getByText("⚠")).toHaveAttribute("aria-hidden", "true");
  });

  it("names the buttons that lose their text in a narrow window", () => {
    renderHeader();

    // 文字收不收由 CSS 決定，這裡看不到：名稱要直接寫在按鈕上
    expect(screen.getByTestId("nav-trends")).toHaveAttribute("aria-label", t.nav.trends);
    expect(screen.getByTestId("nav-trends")).toHaveAttribute("title", t.nav.trends);
    expect(screen.getByRole("button", { name: t.nav.brand })).toHaveAttribute(
      "aria-label",
      t.nav.brand
    );
  });
});
