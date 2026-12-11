import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { BackfillStatusBadge } from "../BackfillStatusBadge";
import type { TranslationKeys } from "../../i18n";

const mockT = {
  starHistory: {
    alreadyBackfilled: "Backfilled {days} days of history",
    eligible: "Eligible for backfill",
  },
} as unknown as TranslationKeys;

describe("BackfillStatusBadge", () => {
  it("shows eligible message when has_backfilled_data is false", () => {
    render(
      <BackfillStatusBadge
        repoId={1}
        status={{ has_backfilled_data: false, can_backfill: true }}
        lastUpdated={null}
        lastUpdatedText=""
        t={mockT}
      />
    );

    expect(screen.getByText("Eligible for backfill")).toBeInTheDocument();
    expect(screen.getByText("Eligible for backfill")).toHaveClass("eligible");
  });

  it("shows backfilled message when has_backfilled_data is true", () => {
    render(
      <BackfillStatusBadge
        repoId={1}
        status={{ has_backfilled_data: true, backfilled_days: 30, can_backfill: false }}
        lastUpdated={null}
        lastUpdatedText=""
        t={mockT}
      />
    );

    expect(screen.getByText("Backfilled 30 days of history")).toBeInTheDocument();
    expect(screen.getByText("Backfilled 30 days of history")).toHaveClass("has-data");
  });

  it("shows last updated text when provided", () => {
    const lastUpdated = new Date("2024-01-15T12:00:00Z");
    render(
      <BackfillStatusBadge
        repoId={1}
        status={{ has_backfilled_data: false, can_backfill: true }}
        lastUpdated={lastUpdated}
        lastUpdatedText="5m ago"
        t={mockT}
      />
    );

    expect(screen.getByText("5m ago")).toBeInTheDocument();
    expect(screen.getByText("5m ago")).toHaveAttribute("title", lastUpdated.toLocaleString());
  });

  it("does not show last updated when null", () => {
    const { container } = render(
      <BackfillStatusBadge
        repoId={1}
        status={{ has_backfilled_data: false, can_backfill: true }}
        lastUpdated={null}
        lastUpdatedText=""
        t={mockT}
      />
    );

    expect(container.querySelector(".backfill-last-updated")).not.toBeInTheDocument();
  });

  it("uses app language for locale formatting in title", () => {
    const lastUpdated = new Date("2024-01-15T12:00:00Z");
    render(
      <BackfillStatusBadge
        repoId={1}
        status={{ has_backfilled_data: false, can_backfill: true }}
        lastUpdated={lastUpdated}
        lastUpdatedText="5m ago"
        t={mockT}
        language="zh-TW"
      />
    );

    expect(screen.getByText("5m ago")).toHaveAttribute(
      "title",
      lastUpdated.toLocaleString("zh-TW")
    );
  });

  it("handles undefined backfilled_days gracefully", () => {
    render(
      <BackfillStatusBadge
        repoId={1}
        status={{ has_backfilled_data: true, can_backfill: false }}
        lastUpdated={null}
        lastUpdatedText=""
        t={mockT}
      />
    );

    // backfilled_days 未提供時應 fallback 為 0，不應顯示 "undefined"
    expect(screen.getByText("Backfilled 0 days of history")).toBeInTheDocument();
    expect(screen.queryByText(/undefined/)).not.toBeInTheDocument();
  });
});
