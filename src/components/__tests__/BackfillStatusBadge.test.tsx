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
  it("shows eligible message when has_history is false", () => {
    render(
      <BackfillStatusBadge
        repoId={1}
        status={{ has_history: false, history_days: 0 }}
        lastUpdated={null}
        lastUpdatedText=""
        t={mockT}
      />
    );

    expect(screen.getByText("Eligible for backfill")).toBeInTheDocument();
    expect(screen.getByText("Eligible for backfill")).toHaveClass("eligible");
  });

  it("shows backfilled message when has_history is true", () => {
    render(
      <BackfillStatusBadge
        repoId={1}
        status={{ has_history: true, history_days: 30 }}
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
        status={{ has_history: false, history_days: 0 }}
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
        status={{ has_history: false, history_days: 0 }}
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
        status={{ has_history: false, history_days: 0 }}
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
});
