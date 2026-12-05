/**
 * TrendSymbol：箭頭帶報讀名稱，名稱和畫出來的箭頭說的是同一個方向。
 */

import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { TrendSymbol } from "../TrendSymbol";

describe("TrendSymbol", () => {
  it.each([
    [1, "Up", "↑"],
    [0, "Stable", "→"],
    [-1, "Down", "↓"],
  ])("names trend %i as %s and draws %s", (trend, name, arrow) => {
    render(<TrendSymbol trend={trend} />);

    expect(screen.getByRole("img", { name })).toHaveTextContent(arrow);
  });

  it("draws and names an unrecognized value as stable, so the arrow and its name agree", () => {
    render(<TrendSymbol trend={999} />);

    expect(screen.getByRole("img", { name: "Stable" })).toHaveTextContent("→");
  });
});
