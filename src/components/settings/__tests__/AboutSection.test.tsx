/**
 * AboutSection：logo 的星號是裝飾，旁邊的 app 名稱才是要念的。
 */

import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { AboutSection } from "../AboutSection";

describe("AboutSection", () => {
  it("hides the star logo from screen readers and keeps the app name", () => {
    render(<AboutSection />);

    expect(screen.getByText("★")).toHaveAttribute("aria-hidden", "true");
    expect(screen.getByText("StarScope")).not.toHaveAttribute("aria-hidden");
  });
});
