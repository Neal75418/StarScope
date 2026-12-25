/**
 * 興趣清單與黑名單的寫入失敗：說明沒有做成與原因（後端的英文原字不上畫面）；已經是使用者要的結果時用 info；
 * 逾時用 warning 並定期重讀；任何失敗後都重讀清單。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, render, screen, fireEvent, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { InterestsSection } from "../InterestsSection";
import { createTestQueryClient } from "../../../lib/react-query";
import {
  addExclusion,
  createInterest,
  deleteInterest,
  getExclusions,
  getInterests,
  getTrendingTopics,
  removeExclusion,
} from "../../../api/client";
import { ApiError } from "../../../api/types";
import { API_ERROR_MESSAGES, BATCH_ADD_FOLLOWUP_INTERVAL_MS } from "../../../constants/api";
import { interpolate } from "../../../i18n";
import { translations } from "../../../i18n/translations";

vi.mock("../../../api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../api/client")>()),
  getInterests: vi.fn(),
  getExclusions: vi.fn(),
  createInterest: vi.fn(),
  deleteInterest: vi.fn(),
  addExclusion: vi.fn(),
  removeExclusion: vi.fn(),
  getTrendingTopics: vi.fn(),
  getTrendingProgress: vi.fn(),
  refreshTrendingTopics: vi.fn(),
}));

const t = translations.en;
const copy = t.settings.interests;
const withCause = (outcome: string, cause: string) =>
  interpolate(t.failure.withCause, { outcome, cause });

function renderSection() {
  const onToast = vi.fn();
  render(
    <QueryClientProvider client={createTestQueryClient()}>
      <InterestsSection onToast={onToast} />
    </QueryClientProvider>
  );
  return onToast;
}

async function addInterest(term: string) {
  await screen.findByText("tauri");
  fireEvent.change(screen.getByTestId("interest-term-input"), { target: { value: term } });
  fireEvent.click(screen.getByTestId("interest-add-btn"));
}

async function addExclude(term: string) {
  await screen.findByText("awesome");
  fireEvent.change(screen.getByTestId("exclude-term-input"), { target: { value: term } });
  fireEvent.click(screen.getByTestId("exclude-add-btn"));
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(getInterests).mockResolvedValue({
    interests: [{ id: 1, term: "tauri", kind: "topic", weight: 3 }],
  });
  vi.mocked(getExclusions).mockResolvedValue({ exclusions: [{ id: 7, term: "awesome" }] });
  vi.mocked(getTrendingTopics).mockResolvedValue({
    topics: [{ topic: "mcp", sample_count: 5, global_count: 400, heat: 12, already_added: false }],
    computed_at: "2026-11-01T00:00:00Z",
  });
});

describe("InterestsSection write failures", () => {
  it("says an interest was not added, in the user's words, and reads the list again", async () => {
    vi.mocked(createInterest).mockRejectedValue(new ApiError(500, "Internal server error"));
    const onToast = renderSection();
    await addInterest("rust");

    await waitFor(() =>
      expect(onToast).toHaveBeenCalledWith(
        withCause(copy.addFailed.notDone, t.failure.retry),
        "error"
      )
    );
    expect(onToast).not.toHaveBeenCalledWith("Internal server error", expect.anything());
    await waitFor(() => expect(getInterests).toHaveBeenCalledTimes(2));
  });

  it("says an interest that is already there is there, as info, and clears the input", async () => {
    // 409＝已經在清單裡：結果就是使用者要的（例如上一次加入逾時，其實伺服器已經做完）
    vi.mocked(createInterest).mockRejectedValue(new ApiError(409, "Interest already exists"));
    const onToast = renderSection();
    await addInterest("rust");

    await waitFor(() => expect(onToast).toHaveBeenCalledWith(copy.alreadyAdded, "info"));
    expect(screen.getByTestId("interest-term-input")).toHaveValue("");
    await waitFor(() => expect(getInterests).toHaveBeenCalledTimes(2));
  });

  it("says it is unclear whether an interest was added when there was no response, as a warning that keeps reading", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      vi.mocked(createInterest).mockRejectedValue(new ApiError(0, API_ERROR_MESSAGES.TIMED_OUT));
      const onToast = renderSection();
      await addInterest("rust");

      await waitFor(() => expect(onToast).toHaveBeenCalledWith(copy.addFailed.timedOut, "warning"));
      await waitFor(() => expect(getInterests).toHaveBeenCalledTimes(2));
      // 伺服器可能晚一點才做完：接下來一陣子定期重讀
      await act(async () => {
        await vi.advanceTimersByTimeAsync(BATCH_ADD_FOLLOWUP_INTERVAL_MS);
      });
      expect(getInterests).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not keep reading after a failure that was not a timeout", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      vi.mocked(createInterest).mockRejectedValue(new ApiError(500, "boom"));
      renderSection();
      await addInterest("rust");
      await waitFor(() => expect(getInterests).toHaveBeenCalledTimes(2));

      await act(async () => {
        await vi.advanceTimersByTimeAsync(BATCH_ADD_FOLLOWUP_INTERVAL_MS);
      });

      expect(getInterests).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("says which weight an existing interest has when it is added again with another weight", async () => {
    // 後端只比詞與種類：選了別的權重再加一次多半是想改權重，要說現在的權重是多少，輸入也要留著
    vi.mocked(createInterest).mockRejectedValue(new ApiError(409, "Interest already exists"));
    const onToast = renderSection();
    await addInterest("Tauri");

    await waitFor(() =>
      expect(onToast).toHaveBeenCalledWith(
        interpolate(copy.alreadyAddedOtherWeight, { weight: copy.weight3 }),
        "info"
      )
    );
    expect(screen.getByTestId("interest-term-input")).toHaveValue("Tauri");
  });

  it("compares with the interest of the same kind when the word is also used for another kind", async () => {
    // 後端照權重由高到低排：同一個詞的另一種種類排在前面、權重又剛好跟選的一樣時，不能拿它來比
    vi.mocked(getInterests).mockResolvedValue({
      interests: [
        { id: 1, term: "tauri", kind: "topic", weight: 3 },
        { id: 2, term: "rust", kind: "language", weight: 2 },
        { id: 3, term: "rust", kind: "topic", weight: 1 },
      ],
    });
    vi.mocked(createInterest).mockRejectedValue(new ApiError(409, "Interest already exists"));
    const onToast = renderSection();
    await addInterest("Rust");

    await waitFor(() =>
      expect(onToast).toHaveBeenCalledWith(
        interpolate(copy.alreadyAddedOtherWeight, { weight: copy.weight1 }),
        "info"
      )
    );
    expect(screen.getByTestId("interest-term-input")).toHaveValue("Rust");
  });

  it("says an interest is already there when it is added again with the same weight", async () => {
    vi.mocked(createInterest).mockRejectedValue(new ApiError(409, "Interest already exists"));
    const onToast = renderSection();
    await screen.findByText("tauri");
    fireEvent.change(screen.getByRole("combobox", { name: copy.weightLabel }), {
      target: { value: "3" },
    });
    await addInterest("tauri");

    await waitFor(() => expect(onToast).toHaveBeenCalledWith(copy.alreadyAdded, "info"));
    expect(screen.getByTestId("interest-term-input")).toHaveValue("");
  });

  it("says an interest that is already gone is gone, as info", async () => {
    vi.mocked(deleteInterest).mockRejectedValue(new ApiError(404, "Interest not found"));
    const onToast = renderSection();
    await screen.findByText("tauri");
    fireEvent.click(screen.getByTestId("interest-remove-1"));

    await waitFor(() => expect(onToast).toHaveBeenCalledWith(copy.alreadyRemoved, "info"));
    await waitFor(() => expect(getInterests).toHaveBeenCalledTimes(2));
  });

  it("says an interest was not removed, in the user's words", async () => {
    vi.mocked(deleteInterest).mockRejectedValue(
      new ApiError(0, `${API_ERROR_MESSAGES.NETWORK_ERROR}: Failed to fetch`)
    );
    const onToast = renderSection();
    await screen.findByText("tauri");
    fireEvent.click(screen.getByTestId("interest-remove-1"));

    await waitFor(() =>
      expect(onToast).toHaveBeenCalledWith(
        withCause(copy.removeFailed.notDone, t.failure.engineUnreachable),
        "error"
      )
    );
  });

  it("explains which excluded terms are accepted when one is too short", async () => {
    // 去掉標點後不到 2 個字母或數字的會被後端擋下（422）：照實說規則，不顯示後端的英文
    vi.mocked(addExclusion).mockRejectedValue(
      new ApiError(
        422,
        "term must contain at least 2 letters or digits after punctuation is stripped",
        "VALIDATION_ERROR"
      )
    );
    const onToast = renderSection();
    await addExclude("c#");

    await waitFor(() => expect(onToast).toHaveBeenCalledWith(copy.excludeTooShort, "error"));
    expect(screen.getByTestId("exclude-term-input")).toHaveValue("c#");
  });

  it("says an excluded term that is already there is there, as info", async () => {
    vi.mocked(addExclusion).mockRejectedValue(new ApiError(409, "Exclusion already exists"));
    const onToast = renderSection();
    await addExclude("spam");

    await waitFor(() => expect(onToast).toHaveBeenCalledWith(copy.excludeAlreadyAdded, "info"));
    expect(screen.getByTestId("exclude-term-input")).toHaveValue("");
    // 黑名單在別處變了：重讀
    await waitFor(() => expect(getExclusions).toHaveBeenCalledTimes(2));
  });

  it("does not take a 422 without the validation code for the too-short rule", async () => {
    // 帶 VALIDATION_ERROR 的 422 才說「去掉標點符號後，至少要有 2 個字」；沒帶代碼的 422 照一般的失敗說明
    vi.mocked(addExclusion).mockRejectedValue(new ApiError(422, "Unprocessable"));
    const onToast = renderSection();
    await addExclude("spam");

    await waitFor(() =>
      expect(onToast).toHaveBeenCalledWith(
        withCause(copy.excludeAddFailed.notDone, t.failure.retry),
        "error"
      )
    );
    expect(onToast).not.toHaveBeenCalledWith(copy.excludeTooShort, expect.anything());
  });

  it("says an excluded term was not added, in the user's words", async () => {
    vi.mocked(addExclusion).mockRejectedValue(new ApiError(500, "boom"));
    const onToast = renderSection();
    await addExclude("spam");

    await waitFor(() =>
      expect(onToast).toHaveBeenCalledWith(
        withCause(copy.excludeAddFailed.notDone, t.failure.retry),
        "error"
      )
    );
  });

  it("says an excluded term that is already gone is gone, as info", async () => {
    vi.mocked(removeExclusion).mockRejectedValue(new ApiError(404, "Exclusion not found"));
    const onToast = renderSection();
    await screen.findByText("awesome");
    fireEvent.click(screen.getByTestId("exclude-remove-7"));

    await waitFor(() => expect(onToast).toHaveBeenCalledWith(copy.excludeAlreadyRemoved, "info"));
  });

  it("says an excluded term was not removed when removing it timed out, as a warning that keeps reading", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      vi.mocked(removeExclusion).mockRejectedValue(new ApiError(0, API_ERROR_MESSAGES.TIMED_OUT));
      const onToast = renderSection();
      await screen.findByText("awesome");
      fireEvent.click(screen.getByTestId("exclude-remove-7"));

      await waitFor(() =>
        expect(onToast).toHaveBeenCalledWith(copy.excludeRemoveFailed.timedOut, "warning")
      );
      await waitFor(() => expect(getExclusions).toHaveBeenCalledTimes(2));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(BATCH_ADD_FOLLOWUP_INTERVAL_MS);
      });
      expect(getExclusions).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("caps both inputs at the length the server accepts", async () => {
    renderSection();
    await screen.findByText("awesome");

    expect(screen.getByTestId("interest-term-input")).toHaveAttribute("maxlength", "100");
    expect(screen.getByTestId("exclude-term-input")).toHaveAttribute("maxlength", "100");
  });

  it("says a trending topic that is already an interest is already there, as info", async () => {
    vi.mocked(createInterest).mockRejectedValue(new ApiError(409, "Interest already exists"));
    const onToast = renderSection();
    fireEvent.click(await screen.findByTestId("trending-add-mcp"));

    await waitFor(() => expect(onToast).toHaveBeenCalledWith(copy.alreadyAdded, "info"));
    expect(onToast).not.toHaveBeenCalledWith(expect.anything(), "error");
  });
});
