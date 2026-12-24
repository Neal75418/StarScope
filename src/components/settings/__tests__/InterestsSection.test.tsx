/**
 * InterestsSection 的列出、新增、移除，以及清單讀不到、查詢暫停、重讀失敗時怎麼說。
 * 寫入失敗、送出中再按、移除後的焦點分別在 write、inFlight、focus 三個檔。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, within, act } from "@testing-library/react";
import { QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { InterestsSection } from "../InterestsSection";
import { createTestQueryClient, queryKeys } from "../../../lib/react-query";
import * as apiClient from "../../../api/client";

vi.mock("../../../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../api/client")>();
  return {
    ...actual,
    getInterests: vi.fn(),
    getExclusions: vi.fn(),
    createInterest: vi.fn(),
    deleteInterest: vi.fn(),
    // 區塊裡的熱門主題會自己讀（測試不打真的網路，見 src/test/setup.ts）
    getTrendingTopics: vi.fn(),
  };
});

function renderSection(onToast = vi.fn()) {
  const client = createTestQueryClient();
  return {
    onToast,
    client,
    ...render(
      <QueryClientProvider client={client}>
        <InterestsSection onToast={onToast} />
      </QueryClientProvider>
    ),
  };
}

describe("InterestsSection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(apiClient.getInterests).mockResolvedValue({
      interests: [{ id: 1, term: "tauri", kind: "topic", weight: 3 }],
    });
    vi.mocked(apiClient.getExclusions).mockResolvedValue({
      exclusions: [{ id: 1, term: "awesome" }],
    });
    vi.mocked(apiClient.getTrendingTopics).mockResolvedValue({ topics: [], computed_at: null });
  });

  it("renders interests and exclusions", async () => {
    renderSection();
    expect(await screen.findByText("tauri")).toBeInTheDocument();
    expect(await screen.findByText("awesome")).toBeInTheDocument();
  });

  it("tells apart the remove buttons of one term added under several types", async () => {
    // 同一個詞可以用不同類型各加一次：按鈕的名稱只念詞的話，聽不出要移除哪一個
    vi.mocked(apiClient.getInterests).mockResolvedValue({
      interests: [
        { id: 1, term: "rust", kind: "topic", weight: 2 },
        { id: 2, term: "rust", kind: "language", weight: 2 },
        { id: 3, term: "rust", kind: "keyword", weight: 2 },
      ],
    });
    renderSection();

    expect(await screen.findByRole("button", { name: "Remove rust (Topic)" })).toHaveAttribute(
      "data-testid",
      "interest-remove-1"
    );
    expect(screen.getByRole("button", { name: "Remove rust (Language)" })).toHaveAttribute(
      "data-testid",
      "interest-remove-2"
    );
    expect(screen.getByRole("button", { name: "Remove rust (Keyword)" })).toHaveAttribute(
      "data-testid",
      "interest-remove-3"
    );
    // 排除字詞沒有類型
    expect(screen.getByRole("button", { name: "Remove awesome" })).toHaveAttribute(
      "data-testid",
      "exclude-remove-1"
    );
  });

  it("shows the type the way the add form names it, not the stored value", async () => {
    renderSection();
    const row = (await screen.findByText("tauri")).closest(".interest-item");

    expect(row).toHaveTextContent("Topic · 3 · Strong");
    expect(row).not.toHaveTextContent("topic");
  });

  it("adds an interest via form and shows a success toast", async () => {
    vi.mocked(apiClient.createInterest).mockResolvedValue({
      id: 2,
      term: "rust",
      kind: "language",
      weight: 2,
    });
    const { onToast } = renderSection();
    await screen.findByText("tauri");
    fireEvent.change(screen.getByTestId("interest-term-input"), { target: { value: "rust" } });
    fireEvent.click(screen.getByTestId("interest-add-btn"));
    await waitFor(() => expect(apiClient.createInterest).toHaveBeenCalled());
    await waitFor(() => expect(onToast).toHaveBeenCalledWith("Interest added", "success"));
    expect(onToast).not.toHaveBeenCalledWith(expect.any(String), "error");
  });

  it("removes an interest and shows a success toast", async () => {
    vi.mocked(apiClient.deleteInterest).mockResolvedValue(undefined);
    const { onToast } = renderSection();
    await screen.findByText("tauri");
    fireEvent.click(screen.getByTestId("interest-remove-1"));
    await waitFor(() => expect(apiClient.deleteInterest).toHaveBeenCalledWith(1));
    await waitFor(() => expect(onToast).toHaveBeenCalledWith("Interest removed", "success"));
    expect(onToast).not.toHaveBeenCalledWith(expect.any(String), "error");
  });

  it("says the interests failed to load instead of asking the user to add some", async () => {
    // 讀不到時說「尚無興趣項目」、請他新增 3–5 個，使用者會以為清單不見了而重加一遍
    vi.mocked(apiClient.getInterests).mockRejectedValue(new Error("boom"));
    renderSection();

    expect(await screen.findByTestId("interests-load-error")).toHaveTextContent(
      "Couldn't load your interests."
    );
    expect(screen.queryByText(/No interests yet/)).not.toBeInTheDocument();
    // 排除清單讀到了，照樣列出
    expect(await screen.findByText("awesome")).toBeInTheDocument();
  });

  it("says the excluded terms failed to load instead of showing none", async () => {
    // 整塊不見的話看起來就是「沒有排除任何詞」
    vi.mocked(apiClient.getExclusions).mockRejectedValue(new Error("boom"));
    renderSection();

    expect(await screen.findByTestId("exclusions-load-error")).toHaveTextContent(
      "Couldn't load the excluded terms."
    );
    expect(await screen.findByText("tauri")).toBeInTheDocument();
    expect(screen.queryByTestId("interests-load-error")).not.toBeInTheDocument();
  });

  it("loads the interests again when retry is pressed", async () => {
    vi.mocked(apiClient.getInterests).mockRejectedValueOnce(new Error("boom"));
    renderSection();
    const error = await screen.findByTestId("interests-load-error");

    fireEvent.click(within(error).getByRole("button", { name: "Retry" }));

    expect(await screen.findByText("tauri")).toBeInTheDocument();
    expect(screen.queryByTestId("interests-load-error")).not.toBeInTheDocument();
  });

  it("does not ask the user to add interests while the queries are paused", async () => {
    onlineManager.setOnline(false);
    try {
      renderSection();
      // 等一拍：React Query 以 setTimeout(0) 才通知元件，馬上斷言「沒出現」會空過
      await act(() => new Promise((resolve) => setTimeout(resolve, 20)));

      expect(apiClient.getInterests).not.toHaveBeenCalled();
      expect(screen.queryByText(/No interests yet/)).not.toBeInTheDocument();
      // 還不知道清單內容時整塊是骨架，表單也還沒出現
      expect(screen.getByTestId("interests-section").querySelector(".skeleton")).not.toBeNull();
      expect(screen.queryByTestId("interest-term-input")).not.toBeInTheDocument();
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it("does not ask the user to add interests when reloading an empty list fails", async () => {
    // 上一次讀到的是空清單，不代表現在還是空的
    vi.mocked(apiClient.getInterests).mockResolvedValue({ interests: [] });
    const { client } = renderSection();
    expect(await screen.findByText(/No interests yet/)).toBeInTheDocument();

    vi.mocked(apiClient.getInterests).mockRejectedValue(new Error("boom"));
    void client.invalidateQueries({ queryKey: queryKeys.interests.list() });

    // 畫面上沒有之前讀到的東西（空的說明也收起來了）：照樣說讀不到，不說「顯示的是之前讀到的內容」
    expect(await screen.findByTestId("interests-load-error")).toHaveTextContent(
      "Couldn't load your interests."
    );
    expect(screen.queryByText(/No interests yet/)).not.toBeInTheDocument();
  });

  it("still says the excluded terms failed to load when reloading an empty list fails", async () => {
    // 黑名單是空的時候沒有清單、也沒有空的說明：重讀失敗時畫面上沒有之前讀到的東西，照樣說讀不到
    vi.mocked(apiClient.getExclusions).mockResolvedValue({ exclusions: [] });
    const { client } = renderSection();
    expect(await screen.findByText("tauri")).toBeInTheDocument();

    vi.mocked(apiClient.getExclusions).mockRejectedValue(new Error("boom"));
    void client.invalidateQueries({ queryKey: queryKeys.interests.exclusions() });

    expect(await screen.findByTestId("exclusions-load-error")).toHaveTextContent(
      "Couldn't load the excluded terms."
    );
  });

  it.each([
    [
      "the interests",
      () => queryKeys.interests.list(),
      () => vi.mocked(apiClient.getInterests),
      "tauri",
      "interests-load-error",
      "Couldn't update your interests. Showing what was loaded earlier.",
    ],
    [
      "the excluded terms",
      () => queryKeys.interests.exclusions(),
      () => vi.mocked(apiClient.getExclusions),
      "awesome",
      "exclusions-load-error",
      "Couldn't update the excluded terms. Showing what was loaded earlier.",
    ],
  ] as const)(
    "keeps %s on screen and says they were not updated when reading them again fails",
    async (_what, key, fetcher, shown, testId, message) => {
      const { client } = renderSection();
      expect(await screen.findByText(shown)).toBeInTheDocument();

      fetcher().mockRejectedValue(new Error("boom") as never);
      void client.invalidateQueries({ queryKey: key() });

      expect(await screen.findByTestId(testId)).toHaveTextContent(message);
      expect(screen.getByText(shown)).toBeInTheDocument();
    }
  );
});
