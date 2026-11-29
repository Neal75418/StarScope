/**
 * 探索頁的個人化推薦接真的 usePersonalizedRecs：讀取狀態怎麼上畫面（第一次讀不到、斷線、有推薦之後重讀失敗）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { RecommendedForYou } from "../RecommendedForYou";
import { getPersonalizedRecommendations } from "../../../api/client";
import type { PersonalizedRecommendation, PersonalizedResponse } from "../../../api/types";
import { createTestQueryClient, queryKeys } from "../../../lib/react-query";
import { interpolate } from "../../../i18n";
import { translations } from "../../../i18n/translations";

vi.mock("../../../api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../api/client")>()),
  getPersonalizedRecommendations: vi.fn(),
}));
vi.mock("../../../utils/url", () => ({ safeOpenUrl: vi.fn() }));
let mockLevel: "online" | "offline" | "sidecar-down" = "online";
vi.mock("../../../contexts/AppStatusContext", () => ({
  useAppStatus: () => ({
    isOnline: true,
    level: mockLevel,
    showBanner: false,
    bannerMessage: null,
  }),
}));
vi.mock("../../Skeleton", () => ({
  Skeleton: () => <span data-testid="skeleton" />,
}));

const t = translations.en;
const copy = t.discovery.recommendations;

function rec(repo_id: number, full_name: string): PersonalizedRecommendation {
  return {
    repo_id,
    full_name,
    description: null,
    language: null,
    url: `https://github.com/${full_name}`,
    stars: 100,
    velocity: null,
    trend: null,
    similarity_score: 0.5,
    shared_topics: [],
    same_language: false,
    source_repo_id: 99,
    source_repo_name: "vuejs/vue",
  };
}

const response = (recs: PersonalizedRecommendation[]): PersonalizedResponse => ({
  recommendations: recs,
  total: recs.length,
  based_on_repos: 1,
});
const withCause = (outcome: string, cause: string) =>
  interpolate(t.failure.withCause, { outcome, cause });

function later<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function renderRecs() {
  const client = createTestQueryClient();
  render(
    <QueryClientProvider client={client}>
      <RecommendedForYou watchlistFullNames={new Set()} onAddToWatchlist={vi.fn()} />
    </QueryClientProvider>
  );
  return client;
}

beforeEach(() => {
  vi.resetAllMocks();
  mockLevel = "online";
  localStorage.clear();
});
afterEach(() => {
  onlineManager.setOnline(true);
});

describe("RecommendedForYou loading", () => {
  it("says the recommendations could not be loaded and offers a retry, keeping both while retrying", async () => {
    const retry = later<PersonalizedResponse>();
    vi.mocked(getPersonalizedRecommendations)
      .mockRejectedValueOnce(new Error("Internal server error"))
      .mockReturnValueOnce(retry.promise);
    renderRecs();

    const error = await screen.findByTestId("recs-load-error");
    expect(error).toHaveTextContent(withCause(copy.loadError, t.failure.retry));
    expect(screen.getByRole("heading", { name: copy.title })).toBeInTheDocument();
    expect(screen.queryByText("Internal server error")).toBeNull();

    fireEvent.click(within(error).getByRole("button", { name: "Retry" }));

    expect(await within(error).findByRole("button", { name: "Retrying…" })).toHaveAttribute(
      "aria-disabled",
      "true"
    );
    expect(screen.getByTestId("recs-load-error")).toBe(error);
    await act(async () => {
      retry.resolve(response([rec(1, "facebook/react")]));
    });
    expect(await screen.findByText("facebook/react")).toBeInTheDocument();
    expect(screen.queryByTestId("recs-load-error")).toBeNull();
  });

  it("says the data engine is not responding when that is why the recommendations could not be loaded", async () => {
    mockLevel = "sidecar-down";
    vi.mocked(getPersonalizedRecommendations).mockRejectedValueOnce(new Error("boom"));
    renderRecs();

    expect(await screen.findByTestId("recs-load-error")).toHaveTextContent(
      withCause(copy.loadError, t.status.sidecarDown)
    );
  });

  it("shows a skeleton instead of dropping the section while the first load waits for the connection", async () => {
    act(() => onlineManager.setOnline(false));
    vi.mocked(getPersonalizedRecommendations).mockResolvedValue(
      response([rec(1, "facebook/react")])
    );
    renderRecs();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(getPersonalizedRecommendations).not.toHaveBeenCalled();
    expect(screen.getAllByTestId("skeleton").length).toBeGreaterThan(0);
    act(() => onlineManager.setOnline(true));
    expect(await screen.findByText("facebook/react")).toBeInTheDocument();
  });

  it("keeps the recommendations and says they were not updated when a reload fails, until a retry comes back", async () => {
    // 讀到的那批不能整格換成錯誤
    const retry = later<PersonalizedResponse>();
    vi.mocked(getPersonalizedRecommendations)
      .mockResolvedValueOnce(response([rec(1, "facebook/react")]))
      .mockRejectedValueOnce(new Error("boom"))
      .mockReturnValueOnce(retry.promise);
    const client = renderRecs();
    await screen.findByText("facebook/react");

    await act(async () => {
      await client.refetchQueries({ queryKey: queryKeys.recommendations.all });
    });

    const notice = await screen.findByTestId("recs-refresh-failed");
    expect(notice).toHaveTextContent(copy.refreshFailed);
    expect(screen.getByText("facebook/react")).toBeInTheDocument();
    expect(screen.queryByTestId("recs-load-error")).toBeNull();
    fireEvent.click(within(notice).getByRole("button", { name: "Retry" }));
    expect(await within(notice).findByRole("button", { name: "Retrying…" })).toHaveAttribute(
      "aria-disabled",
      "true"
    );
    await act(async () => {
      retry.resolve(response([rec(1, "facebook/react")]));
    });
    await waitFor(() => expect(screen.queryByTestId("recs-refresh-failed")).toBeNull());
  });

  it("says nothing extra while a reload of the recommendations is still out", async () => {
    vi.mocked(getPersonalizedRecommendations)
      .mockResolvedValueOnce(response([rec(1, "facebook/react")]))
      .mockReturnValueOnce(new Promise(() => {}));
    const client = renderRecs();
    await screen.findByText("facebook/react");

    await act(async () => {
      void client.refetchQueries({ queryKey: queryKeys.recommendations.all });
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(getPersonalizedRecommendations).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId("recs-refresh-failed")).toBeNull();
    expect(screen.getByText("facebook/react")).toBeInTheDocument();
  });

  it("says the recommendations could not be loaded when a reload with nothing to show fails", async () => {
    // 沒有可顯示的推薦時整區不出現；這時重讀失敗不能也什麼都不說
    vi.mocked(getPersonalizedRecommendations)
      .mockResolvedValueOnce(response([]))
      .mockRejectedValueOnce(new Error("boom"));
    const client = renderRecs();
    await waitFor(() => expect(getPersonalizedRecommendations).toHaveBeenCalledTimes(1));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(screen.queryByRole("heading", { name: copy.title })).toBeNull();

    await act(async () => {
      await client.refetchQueries({ queryKey: queryKeys.recommendations.all });
    });

    expect(await screen.findByTestId("recs-load-error")).toHaveTextContent(
      withCause(copy.loadError, t.failure.retry)
    );
  });

  it("says the recommendations could not be loaded when a reload fails after every one was dismissed", async () => {
    vi.mocked(getPersonalizedRecommendations)
      .mockResolvedValueOnce(response([rec(1, "facebook/react")]))
      .mockRejectedValueOnce(new Error("boom"));
    const client = renderRecs();
    await screen.findByText("facebook/react");
    fireEvent.click(screen.getByRole("button", { name: copy.dismiss }));
    expect(screen.queryByText("facebook/react")).toBeNull();

    await act(async () => {
      await client.refetchQueries({ queryKey: queryKeys.recommendations.all });
    });

    expect(await screen.findByTestId("recs-load-error")).toHaveTextContent(
      withCause(copy.loadError, t.failure.retry)
    );
    expect(screen.queryByTestId("recs-refresh-failed")).toBeNull();
  });

  it("says the recommendations were not updated only while the section is expanded", async () => {
    // 收合時畫面上沒有推薦，說「顯示的是之前讀到的」對不上；展開時才說
    vi.mocked(getPersonalizedRecommendations)
      .mockResolvedValueOnce(response([rec(1, "facebook/react")]))
      .mockRejectedValueOnce(new Error("boom"));
    const client = renderRecs();
    await screen.findByText("facebook/react");
    fireEvent.click(screen.getByRole("button", { name: t.categories.collapse }));

    await act(async () => {
      await client.refetchQueries({ queryKey: queryKeys.recommendations.all });
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(getPersonalizedRecommendations).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId("recs-refresh-failed")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: t.categories.expand }));
    expect(screen.getByTestId("recs-refresh-failed")).toHaveTextContent(copy.refreshFailed);
  });
});
