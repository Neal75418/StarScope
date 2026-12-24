/**
 * 推薦卡片按了不感興趣、那一張消失之後，鍵盤焦點移到哪裡。不感興趣的紀錄用真的（存在 localStorage），推薦清單換成假的。
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { PersonalizedRecommendation } from "../../../api/types";
import { PageTitle } from "../../PageTitle";

const recs = vi.hoisted(() => ({ list: [] as PersonalizedRecommendation[] }));

vi.mock("../../../hooks/usePersonalizedRecs", () => ({
  usePersonalizedRecs: () => ({
    data: { recommendations: recs.list },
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

import { RecommendedForYou } from "../RecommendedForYou";

function rec(repoId: number, fullName: string): PersonalizedRecommendation {
  return {
    repo_id: repoId,
    full_name: fullName,
    description: null,
    language: null,
    url: `https://github.com/${fullName}`,
    stars: null,
    velocity: null,
    trend: null,
    similarity_score: 0.5,
    shared_topics: [],
    same_language: false,
    source_repo_id: 99,
    source_repo_name: "z/source",
  };
}

function renderRecs() {
  render(
    <>
      <PageTitle>Discover</PageTitle>
      <RecommendedForYou watchlistFullNames={new Set()} onAddToWatchlist={vi.fn()} />
    </>
  );
}

/** 用鍵盤按不感興趣：聚焦那一張的按鈕、按 Enter，等那一張消失 */
async function dismissWithKeyboard(fullName: string) {
  const user = userEvent.setup();
  within(screen.getByRole("group", { name: fullName }))
    .getByRole("button", { name: "Not interested" })
    .focus();
  await user.keyboard("{Enter}");
  await waitFor(() => expect(screen.queryByRole("group", { name: fullName })).toBeNull());
}

beforeEach(() => {
  localStorage.clear();
  recs.list = [rec(1, "a/one"), rec(2, "b/two"), rec(3, "c/three")];
});

describe("RecommendedForYou focus after a recommendation is dismissed", () => {
  it("moves to the next card itself", async () => {
    // 焦點不移到下一張的同一顆按鈕：再按一次 Enter 就拿掉那一張
    renderRecs();

    await dismissWithKeyboard("a/one");

    await waitFor(() => expect(screen.getByRole("group", { name: "b/two" })).toHaveFocus());
  });

  it("moves to the previous card when the last card is dismissed", async () => {
    renderRecs();

    await dismissWithKeyboard("c/three");

    await waitFor(() => expect(screen.getByRole("group", { name: "b/two" })).toHaveFocus());
  });

  it("moves to the page title after the only card is dismissed and the section goes away", async () => {
    recs.list = [rec(1, "a/one")];
    renderRecs();
    expect(screen.getByRole("heading", { name: "Recommended for You" })).toBeInTheDocument();

    await dismissWithKeyboard("a/one");

    await waitFor(() => expect(screen.getByTestId("page-title")).toHaveFocus());
    expect(screen.queryByRole("heading", { name: "Recommended for You" })).toBeNull();
  });
});
