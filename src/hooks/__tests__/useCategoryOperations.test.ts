import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, act } from "@testing-library/react";

vi.mock("../../api/client", () => ({
  removeRepoFromCategory: vi.fn(),
}));

vi.mock("../../utils/logger", () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

const keepRefetchingMock = vi.hoisted(() => vi.fn());
vi.mock("../../lib/react-query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/react-query")>()),
  keepRefetchingAfterTimeout: keepRefetchingMock,
}));

import { removeRepoFromCategory } from "../../api/client";
import { ApiError } from "../../api/types";
import { API_ERROR_MESSAGES } from "../../constants/api";
import { interpolate } from "../../i18n";
import { translations } from "../../i18n/translations";
import { useCategoryOperations } from "../useCategoryOperations";

const t = translations.en;

const mockRemove = vi.mocked(removeRepoFromCategory);

describe("useCategoryOperations", () => {
  const reload = vi.fn<() => void>();
  const onReport = vi.fn<(type: "error" | "warning" | "info", msg: string) => void>();

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("removeFromCategory calls API and returns true on success", async () => {
    mockRemove.mockResolvedValue(undefined as never);

    const { result } = renderHook(() => useCategoryOperations(reload, onReport));

    let success: boolean | undefined;
    await act(async () => {
      success = await result.current.removeFromCategory(1, 42);
    });

    expect(success).toBe(true);
    expect(mockRemove).toHaveBeenCalledWith(1, 42);
    expect(reload).toHaveBeenCalled();
    expect(onReport).not.toHaveBeenCalled();
  });

  it("gives the same function when rendered again with the same callbacks", () => {
    // 追蹤清單把它包成一個函式傳給每張卡片：每次都換的話，選了分類時 RepoCard 的 memo 全部失效
    const { result, rerender } = renderHook(() => useCategoryOperations(reload, onReport));
    const first = result.current.removeFromCategory;

    rerender();

    expect(result.current.removeFromCategory).toBe(first);
  });

  it("says it was not removed, in the app's words, and reads the list again when removing fails", async () => {
    // 用 app 自己的話說，不把後端的英文原字直接給使用者看；失敗也可能是別處改過，一律重讀
    mockRemove.mockRejectedValue(new ApiError(500, "Internal Server Error"));

    const { result } = renderHook(() => useCategoryOperations(reload, onReport));

    let success: boolean | undefined;
    await act(async () => {
      success = await result.current.removeFromCategory(1, 42);
    });

    expect(success).toBe(false);
    expect(onReport).toHaveBeenCalledWith(
      "error",
      interpolate(t.failure.withCause, {
        outcome: t.categories.removeFailed.notDone,
        cause: t.failure.retry,
      })
    );
    expect(reload).toHaveBeenCalledTimes(1);
    expect(keepRefetchingMock).not.toHaveBeenCalled();
  });

  it("says it is unsure when there is no answer, and keeps reading the list for a while", async () => {
    mockRemove.mockRejectedValue(new ApiError(0, API_ERROR_MESSAGES.TIMED_OUT));

    const { result } = renderHook(() => useCategoryOperations(reload, onReport));

    await act(async () => {
      await result.current.removeFromCategory(1, 42);
    });

    expect(onReport).toHaveBeenCalledWith("warning", t.categories.removeFailed.timedOut);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(keepRefetchingMock).toHaveBeenCalledTimes(1);
    keepRefetchingMock.mock.calls[0][0]();
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it.each(["Category not found", "Repository not found", "Repository is not in this category"])(
    "says it is already out of the category when the server answers 404 %s",
    async (detail) => {
      // 404：分類、repo（永久刪除）或這個歸屬已經不在＝使用者要的結果已經成立，不說成沒做成。
      // 封存的 repo 後端照樣移出（allow_archived），不會走到這裡
      mockRemove.mockRejectedValue(new ApiError(404, detail));

      const { result } = renderHook(() => useCategoryOperations(reload, onReport));

      let success: boolean | undefined;
      await act(async () => {
        success = await result.current.removeFromCategory(1, 42);
      });

      expect(success).toBe(false);
      expect(onReport).toHaveBeenCalledWith("info", t.categories.removeFailed.alreadyOut);
      expect(reload).toHaveBeenCalledTimes(1);
    }
  );

  it("works without reload/onReport callbacks", async () => {
    mockRemove.mockResolvedValue(undefined as never);

    const { result } = renderHook(() => useCategoryOperations());

    let success: boolean | undefined;
    await act(async () => {
      success = await result.current.removeFromCategory(1, 42);
    });

    expect(success).toBe(true);
  });

  it.each([
    ["the server fails", new ApiError(500, "Internal Server Error")],
    ["it is already out of the category", new ApiError(404, "Category not found")],
    ["there is no answer", new ApiError(0, API_ERROR_MESSAGES.TIMED_OUT)],
  ])("returns false without reload/onReport callbacks when %s", async (_how, error) => {
    mockRemove.mockRejectedValue(error);

    const { result } = renderHook(() => useCategoryOperations());

    let success: boolean | undefined;
    await act(async () => {
      success = await result.current.removeFromCategory(1, 42);
    });

    expect(success).toBe(false);
    // 沒有東西可以重讀：逾時也不排定期重讀，不然時間到才會呼叫到 undefined
    expect(keepRefetchingMock).not.toHaveBeenCalled();
  });
});
