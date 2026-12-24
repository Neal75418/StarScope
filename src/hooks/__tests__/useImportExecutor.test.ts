/**
 * useImportExecutor 的測試：
 * - 匯入之後（有加入、加入失敗或等不到回應的）讓追蹤清單重讀：不主動 invalidate 的話，匯入的 repo 要等別的重讀才出現在清單。
 *   全部略過時不重讀
 * - 等不到回應的，接下來一陣子定期重讀；追蹤清單上有了就把那幾列改成已匯入
 * - 匯入中再按不會再匯入一次
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { useState } from "react";
import { renderHook, act } from "@testing-library/react";
import { useImportExecutor } from "../useImportExecutor";
import { executeImportFlow } from "../../utils/importExecutorHelpers";
import type { ParsedRepo } from "../../utils/importHelpers";

vi.mock("../../utils/importExecutorHelpers", () => ({
  executeImportFlow: vi.fn(),
}));

const invalidateReposMock = vi.hoisted(() => vi.fn());
const keepRefetchingMock = vi.hoisted(() => vi.fn());
vi.mock("../../lib/react-query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/react-query")>()),
  keepRefetchingAfterTimeout: keepRefetchingMock,
}));
/** 讀到的追蹤清單（測試改它再重畫） */
const watchlist = vi.hoisted(() => ({ repos: [] as { full_name: string }[] }));
vi.mock("../../contexts/WatchlistContext", () => ({
  useWatchlistActions: () => ({ invalidateRepos: invalidateReposMock }),
  useWatchlistState: () => ({ repos: watchlist.repos }),
}));

function makeParsed(fullName: string): ParsedRepo {
  const [owner, name] = fullName.split("/");
  return { owner, name, fullName, status: "pending" };
}

describe("useImportExecutor", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    watchlist.repos = [];
  });

  it("有 repo 匯入成功時 invalidate repos query", async () => {
    vi.mocked(executeImportFlow).mockResolvedValue({
      success: 2,
      skipped: 0,
      failed: 0,
      uncertain: 0,
    });

    const { result } = renderHook(() =>
      useImportExecutor({
        parsedRepos: [makeParsed("a/one"), makeParsed("a/two")],
        setParsedRepos: vi.fn(),
      })
    );

    await act(async () => {
      await result.current.startImport();
    });

    expect(invalidateReposMock).toHaveBeenCalledTimes(1);
    expect(result.current.result).toMatchObject({ total: 2, success: 2 });
  });

  it("有 repo 加入失敗時也 invalidate：失敗後一律重讀受影響的資料", async () => {
    vi.mocked(executeImportFlow).mockResolvedValue({
      success: 0,
      skipped: 0,
      failed: 1,
      uncertain: 0,
    });

    const { result } = renderHook(() =>
      useImportExecutor({
        parsedRepos: [makeParsed("a/one")],
        setParsedRepos: vi.fn(),
      })
    );

    await act(async () => {
      await result.current.startImport();
    });

    expect(invalidateReposMock).toHaveBeenCalledTimes(1);
    expect(keepRefetchingMock).not.toHaveBeenCalled();
  });

  it("有 repo 等不到回應時，接下來一陣子定期重讀：伺服器可能晚一點才加完", async () => {
    vi.mocked(executeImportFlow).mockResolvedValue({
      success: 0,
      skipped: 0,
      failed: 0,
      uncertain: 1,
    });

    const { result } = renderHook(() =>
      useImportExecutor({
        parsedRepos: [makeParsed("a/one")],
        setParsedRepos: vi.fn(),
      })
    );

    await act(async () => {
      await result.current.startImport();
    });

    expect(invalidateReposMock).toHaveBeenCalledTimes(1);
    expect(keepRefetchingMock).toHaveBeenCalledWith(invalidateReposMock);
  });

  it("匯入中再按開始匯入不再匯入一次（按鈕只標 aria-disabled，按得到）", async () => {
    vi.mocked(executeImportFlow).mockReturnValue(new Promise(() => {}));

    const { result } = renderHook(() =>
      useImportExecutor({
        parsedRepos: [makeParsed("a/one")],
        setParsedRepos: vi.fn(),
      })
    );

    act(() => {
      void result.current.startImport();
    });
    expect(result.current.isImporting).toBe(true);
    act(() => {
      void result.current.startImport();
    });

    expect(executeImportFlow).toHaveBeenCalledTimes(1);
  });

  it("全部略過時不 invalidate：清單沒有變", async () => {
    vi.mocked(executeImportFlow).mockResolvedValue({
      success: 0,
      skipped: 1,
      failed: 0,
      uncertain: 0,
    });

    const { result } = renderHook(() =>
      useImportExecutor({
        parsedRepos: [makeParsed("a/one")],
        setParsedRepos: vi.fn(),
      })
    );

    await act(async () => {
      await result.current.startImport();
    });

    expect(invalidateReposMock).not.toHaveBeenCalled();
  });

  describe("rows that got no response, once the watchlist shows them", () => {
    /** 匯入列表放在真的 state 裡（executeImportFlow 是 mock，用它拿到的 updateRepo 標列） */
    function renderWithRows(rows: ParsedRepo[]) {
      return renderHook(() => {
        const [parsedRepos, setParsedRepos] = useState(rows);
        return { parsedRepos, ...useImportExecutor({ parsedRepos, setParsedRepos }) };
      });
    }
    /** 匯入時 a/one 等不到回應、a/two 伺服器說沒加入 */
    function importWithoutAnswer(waitFor?: Promise<void>) {
      vi.mocked(executeImportFlow).mockImplementation(async (_rows, _controller, updateRepo) => {
        updateRepo("a/one", { status: "uncertain", error: "unclear" });
        updateRepo("a/two", { status: "error", error: "not added" });
        await waitFor;
        return { success: 0, skipped: 0, failed: 1, uncertain: 1 };
      });
    }
    const statusOf = (rows: ParsedRepo[], fullName: string) =>
      rows.find((r) => r.fullName === fullName)?.status;

    it("turns them into imported and counts them so once the watchlist has them", async () => {
      // 名稱大小寫跟清單上的不同也算（GitHub 不分大小寫）；伺服器說沒加入的那一列不動，就算清單上有
      importWithoutAnswer();
      const { result, rerender } = renderWithRows([makeParsed("a/one"), makeParsed("a/two")]);
      await act(async () => {
        await result.current.startImport();
      });
      expect(statusOf(result.current.parsedRepos, "a/one")).toBe("uncertain");

      watchlist.repos = [{ full_name: "A/One" }, { full_name: "a/two" }];
      rerender();

      expect(result.current.parsedRepos.find((r) => r.fullName === "a/one")).toMatchObject({
        status: "success",
        error: undefined,
      });
      expect(statusOf(result.current.parsedRepos, "a/two")).toBe("error");
      expect(result.current.result).toMatchObject({ success: 1, failed: 1, uncertain: 0 });
    });

    it("keeps them unclear while the watchlist does not have them", async () => {
      importWithoutAnswer();
      const { result, rerender } = renderWithRows([makeParsed("a/one"), makeParsed("a/two")]);
      await act(async () => {
        await result.current.startImport();
      });

      watchlist.repos = [{ full_name: "a/other" }];
      rerender();

      expect(statusOf(result.current.parsedRepos, "a/one")).toBe("uncertain");
      expect(result.current.result).toMatchObject({ success: 0, uncertain: 1 });
    });

    it("waits until the import is done, so the counts match the rows", async () => {
      // 匯入中計數在迴圈裡：中途改列的話，最後的統計還是算它不確定
      let finish: () => void = () => {};
      importWithoutAnswer(new Promise<void>((resolve) => (finish = resolve)));
      const { result, rerender } = renderWithRows([makeParsed("a/one"), makeParsed("a/two")]);
      let importing: Promise<void> = Promise.resolve();
      act(() => {
        importing = result.current.startImport();
      });
      await act(async () => {});
      watchlist.repos = [{ full_name: "a/one" }];
      rerender();
      expect(statusOf(result.current.parsedRepos, "a/one")).toBe("uncertain");

      await act(async () => {
        finish();
        await importing;
      });

      expect(statusOf(result.current.parsedRepos, "a/one")).toBe("success");
      expect(result.current.result).toMatchObject({ success: 1, uncertain: 0 });
    });

    it("turns them into imported after the import was cancelled, without counts to change", async () => {
      // 取消時立刻不算匯入中（迴圈在下一筆才停），也沒有統計
      let finish: () => void = () => {};
      importWithoutAnswer(new Promise<void>((resolve) => (finish = resolve)));
      const { result, rerender } = renderWithRows([makeParsed("a/one"), makeParsed("a/two")]);
      let importing: Promise<void> = Promise.resolve();
      act(() => {
        importing = result.current.startImport();
      });
      await act(async () => {});
      act(() => result.current.cancelImport());

      watchlist.repos = [{ full_name: "a/one" }];
      rerender();

      expect(statusOf(result.current.parsedRepos, "a/one")).toBe("success");
      expect(result.current.result).toBeNull();
      await act(async () => {
        finish();
        await importing;
      });
    });

    it("does not turn them back when the repo leaves the watchlist later", async () => {
      importWithoutAnswer();
      const { result, rerender } = renderWithRows([makeParsed("a/one"), makeParsed("a/two")]);
      await act(async () => {
        await result.current.startImport();
      });
      watchlist.repos = [{ full_name: "a/one" }];
      rerender();

      watchlist.repos = [];
      rerender();

      expect(statusOf(result.current.parsedRepos, "a/one")).toBe("success");
      expect(result.current.result).toMatchObject({ success: 1, uncertain: 0 });
    });
  });
});
