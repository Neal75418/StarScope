/**
 * 封存清單：重新追蹤、永久刪除，以及清單讀不到或是空的時候的畫面。
 * 只有永久刪除要先確認，理由見 ArchivedRepos.tsx 檔頭。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, within, act } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { ArchivedRepos } from "../ArchivedRepos";
import * as client from "../../../api/client";
import { queryKeys } from "../../../lib/react-query";
import { DATA_RESET_EVENT } from "../../../constants/events";
import { STORAGE_KEYS } from "../../../constants/storage";
import { ApiError } from "../../../api/types";
import { translations } from "../../../i18n/translations";
import { API_ERROR_MESSAGES, BATCH_ADD_FOLLOWUP_INTERVAL_MS } from "../../../constants/api";

vi.mock("../../../api/client");

function renderWithClient(ui: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return { ...render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>), qc };
}

const ROW = {
  id: 7,
  owner: "a",
  name: "one",
  full_name: "a/one",
  url: "https://github.com/a/one",
  description: null,
  github_id: null,
  language: "Rust",
  added_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-08-01T00:00:00Z",
  stars: 120,
  forks: 3,
  stars_delta_1d: null,
  stars_delta_7d: null,
  stars_delta_30d: null,
  velocity: null,
  acceleration: null,
  trend: null,
  forks_delta_7d: null,
  forks_delta_30d: null,
  issues_delta_7d: null,
  issues_delta_30d: null,
  last_fetched: null,
  category_ids: [],
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(client.getArchivedRepos).mockResolvedValue({ repos: [ROW], total: 1 });
  vi.mocked(client.restarRepo).mockResolvedValue(undefined);
  vi.mocked(client.deleteArchivedRepo).mockResolvedValue(undefined);
});

describe("ArchivedRepos", () => {
  it("lists archived repos", async () => {
    renderWithClient(<ArchivedRepos />);
    expect(await screen.findByText("a/one")).toBeInTheDocument();
  });

  it("restores without asking — nothing is lost", async () => {
    renderWithClient(<ArchivedRepos />);
    fireEvent.click(await screen.findByTestId("archived-restar-7"));

    await waitFor(() => expect(client.restarRepo).toHaveBeenCalledWith(7));
  });

  it("marks restore unavailable while it runs, and a quick second press does not restore twice", async () => {
    let finishRestore: () => void = () => {};
    vi.mocked(client.restarRepo).mockReturnValue(
      new Promise<void>((resolve) => {
        finishRestore = resolve;
      })
    );
    renderWithClient(<ArchivedRepos />);
    const button = await screen.findByTestId("archived-restar-7");
    expect(button).toHaveAttribute("aria-disabled", "false");

    // 連按兩下：第二下時畫面還沒收到第一下的通知
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(button).toHaveAttribute("aria-disabled", "true"));
    expect(button).not.toBeDisabled();
    fireEvent.click(button);
    expect(client.restarRepo).toHaveBeenCalledTimes(1);

    await act(async () => finishRestore());
    await waitFor(() => expect(button).toHaveAttribute("aria-disabled", "false"));
  });

  it("does not delete twice when confirm is pressed again while deleting", async () => {
    vi.mocked(client.deleteArchivedRepo).mockReturnValue(new Promise<void>(() => {}));
    renderWithClient(<ArchivedRepos />);
    fireEvent.click(await screen.findByTestId("archived-delete-7"));
    const dialog = await screen.findByRole("alertdialog");
    const confirm = within(dialog).getByRole("button", { name: /永久刪除|Delete permanently/i });

    // 連按兩下：第二下時確認框還沒收到「刪除中」
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await waitFor(() => expect(confirm).toHaveAttribute("aria-disabled", "true"));
    fireEvent.click(confirm);
    expect(client.deleteArchivedRepo).toHaveBeenCalledTimes(1);
  });

  it("refreshes the alert rule list after a restore — rules on that repo come back with it", async () => {
    // 規則清單就在同一頁下方：不重取的話要離開設定頁、等 5 分鐘才會出現
    const { qc } = renderWithClient(<ArchivedRepos />);
    qc.setQueryData(queryKeys.alerts.rules(), []);

    fireEvent.click(await screen.findByTestId("archived-restar-7"));

    await waitFor(() =>
      expect(qc.getQueryState(queryKeys.alerts.rules())?.isInvalidated).toBe(true)
    );
  });

  it("does not delete until the confirmation is accepted", async () => {
    renderWithClient(<ArchivedRepos />);
    fireEvent.click(await screen.findByTestId("archived-delete-7"));

    expect(client.deleteArchivedRepo).not.toHaveBeenCalled();

    // 列上的按鈕與確認鈕同名，必須限定在 dialog 範圍內找
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /永久刪除|Delete permanently/i }));
    await waitFor(() => expect(client.deleteArchivedRepo).toHaveBeenCalledWith(7));
  });

  it("says so when a restore fails instead of just re-enabling the button", async () => {
    // 寫入在 sidecar 連不上時立刻失敗（react-query 的 mutations.networkMode）：沒有提示的話，
    // 使用者看到的只是按鈕轉了一下又恢復
    vi.mocked(client.restarRepo).mockRejectedValue(new Error("Network error: Load failed"));
    renderWithClient(<ArchivedRepos />);
    fireEvent.click(await screen.findByTestId("archived-restar-7"));

    expect(await screen.findByRole("alert")).toBeInTheDocument();
  });

  it.each([
    ["succeeds", () => vi.mocked(client.deleteArchivedRepo).mockResolvedValue(undefined)],
    [
      "fails, which may have deleted it anyway",
      () =>
        vi
          .mocked(client.deleteArchivedRepo)
          .mockRejectedValue(new ApiError(0, API_ERROR_MESSAGES.TIMED_OUT)),
    ],
    [
      "finds it already deleted",
      () =>
        vi
          .mocked(client.deleteArchivedRepo)
          .mockRejectedValue(new ApiError(404, "Repository not found")),
    ],
  ])("forgets what was cached under the repo's id when a delete %s", async (_how, arrange) => {
    // 之後加入的 repo 可能拿到同一個 id（repos 表沒有 AUTOINCREMENT）：封存的 repo 不在追蹤清單上，
    // 清掉它的快取最多讓之後復原時多讀一次
    arrange();
    const { qc } = renderWithClient(<ArchivedRepos />);
    qc.setQueryData(queryKeys.repoCard.badges(7), []);
    qc.setQueryData(queryKeys.starsChart.data(7, "30d"), []);
    qc.setQueryData(queryKeys.repoCard.badges(8), []);
    fireEvent.click(await screen.findByTestId("archived-delete-7"));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /永久刪除|Delete permanently/i }));

    await waitFor(() => expect(qc.getQueryState(queryKeys.repoCard.badges(7))).toBeUndefined());
    expect(qc.getQueryState(queryKeys.starsChart.data(7, "30d"))).toBeUndefined();
    expect(qc.getQueryState(queryKeys.repoCard.badges(8))).toBeDefined();
  });

  it.each([
    ["succeeds", () => vi.mocked(client.deleteArchivedRepo).mockResolvedValue(undefined), true],
    [
      "times out, which may have deleted it anyway",
      () =>
        vi
          .mocked(client.deleteArchivedRepo)
          .mockRejectedValue(new ApiError(0, API_ERROR_MESSAGES.TIMED_OUT)),
      true,
    ],
    [
      "finds it already deleted",
      () =>
        vi
          .mocked(client.deleteArchivedRepo)
          .mockRejectedValue(new ApiError(404, "Repository not found")),
      true,
    ],
    [
      "fails on the server, which may have deleted it already",
      () =>
        vi
          .mocked(client.deleteArchivedRepo)
          .mockRejectedValue(new ApiError(500, "Internal server error")),
      true,
    ],
    [
      "finds it back on the watchlist",
      () =>
        vi
          .mocked(client.deleteArchivedRepo)
          .mockRejectedValue(
            new ApiError(400, "Repository is still tracked; unstar it before deleting")
          ),
      false,
    ],
  ])(
    "takes the repo's id out of the dismissed recommendations and the comparison when a delete %s",
    async (_how, arrange, forgotten) => {
      // 這兩份以 repo id 記在本機：之後加入的 repo 拿到同一個 id 的話，會被當成略過的推薦藏起來、在比較頁被預先選取。
      // 回到追蹤清單的（400）還是同一個 repo，略過與選取是使用者自己設的，不能清
      localStorage.setItem(STORAGE_KEYS.DISMISSED_RECS, JSON.stringify([3, 7]));
      localStorage.setItem(STORAGE_KEYS.COMPARE_REPOS, JSON.stringify([7, 9]));
      arrange();
      renderWithClient(<ArchivedRepos />);
      fireEvent.click(await screen.findByTestId("archived-delete-7"));
      const dialog = await screen.findByRole("alertdialog");
      fireEvent.click(within(dialog).getByRole("button", { name: /永久刪除|Delete permanently/i }));
      await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
      await waitFor(() => expect(client.deleteArchivedRepo).toHaveBeenCalledTimes(1));

      const stored = (key: string) => JSON.parse(localStorage.getItem(key) ?? "null");
      await waitFor(() =>
        expect([stored(STORAGE_KEYS.DISMISSED_RECS), stored(STORAGE_KEYS.COMPARE_REPOS)]).toEqual(
          forgotten
            ? [[3], [9]]
            : [
                [3, 7],
                [7, 9],
              ]
        )
      );
      localStorage.removeItem(STORAGE_KEYS.DISMISSED_RECS);
      localStorage.removeItem(STORAGE_KEYS.COMPARE_REPOS);
    }
  );

  it("closes the confirmation and says so when a delete fails", async () => {
    // 錯誤寫在區塊裡：對話框留著的話會蓋住它
    vi.mocked(client.deleteArchivedRepo).mockRejectedValue(new Error("Network error: Load failed"));
    renderWithClient(<ArchivedRepos />);
    fireEvent.click(await screen.findByTestId("archived-delete-7"));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /永久刪除|Delete permanently/i }));

    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("explains a failed restore in the user's words, not the server's English", async () => {
    // 後端回的是「Resource not found: repositories/1」這種內部用語，不直接給使用者看
    vi.mocked(client.restarRepo).mockRejectedValue(
      new ApiError(404, "Resource not found: repositories/1", "GITHUB_NOT_FOUND")
    );
    renderWithClient(<ArchivedRepos />);
    fireEvent.click(await screen.findByTestId("archived-restar-7"));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      translations.en.settings.archived.restarFailed.goneFromGitHub
    );
  });

  it("says a repo deleted elsewhere is no longer archived instead of asking to retry the restore", async () => {
    // 不帶 GITHUB_NOT_FOUND 的 404＝本機已經沒有這一列（在別處被永久刪除）：重試永遠不會好
    vi.mocked(client.restarRepo).mockRejectedValue(new ApiError(404, "Repository not found"));
    renderWithClient(<ArchivedRepos />);
    fireEvent.click(await screen.findByTestId("archived-restar-7"));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      translations.en.settings.archived.restarFailed.gone
    );
  });

  it("rereads the archive after a failed restore, and keeps rereading for a while after a timeout", async () => {
    // 說明寫的是「封存清單接下來幾分鐘會自己更新」：伺服器可能晚一點才做完，要真的重讀
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      vi.mocked(client.restarRepo).mockRejectedValue(new ApiError(0, API_ERROR_MESSAGES.TIMED_OUT));
      renderWithClient(<ArchivedRepos />);
      fireEvent.click(await screen.findByTestId("archived-restar-7"));
      // 等不到回應：伺服器可能已經做完，不能說沒有做成
      expect(await screen.findByRole("status")).toHaveTextContent(
        translations.en.settings.archived.restarFailed.timedOut
      );
      // 警告色靠這個 class（測試沒有載入 CSS）
      expect(screen.getByRole("status")).toHaveClass("settings-error", "warning");
      await waitFor(() => expect(client.getArchivedRepos).toHaveBeenCalledTimes(2));

      await act(async () => {
        await vi.advanceTimersByTimeAsync(BATCH_ADD_FOLLOWUP_INTERVAL_MS);
      });

      await waitFor(() =>
        expect(vi.mocked(client.getArchivedRepos).mock.calls.length).toBeGreaterThan(2)
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not report a delete as failed when the repo was already deleted", async () => {
    // 本機已經沒有這一列＝已經刪掉了，結果就是使用者要的
    vi.mocked(client.deleteArchivedRepo).mockRejectedValue(
      new ApiError(404, "Repository not found")
    );
    renderWithClient(<ArchivedRepos />);
    fireEvent.click(await screen.findByTestId("archived-delete-7"));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /永久刪除|Delete permanently/i }));

    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("rereads the archive after a failed delete, and keeps rereading for a while after a timeout", async () => {
    // 已經被刪掉的列不重讀的話會一直留著、再按也一樣；逾時的說明寫的是「封存清單接下來幾分鐘會自己更新」
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      vi.mocked(client.deleteArchivedRepo).mockRejectedValue(
        new ApiError(0, API_ERROR_MESSAGES.TIMED_OUT)
      );
      renderWithClient(<ArchivedRepos />);
      fireEvent.click(await screen.findByTestId("archived-delete-7"));
      const dialog = await screen.findByRole("alertdialog");
      fireEvent.click(within(dialog).getByRole("button", { name: /永久刪除|Delete permanently/i }));
      expect(await screen.findByRole("status")).toHaveTextContent(
        translations.en.settings.archived.deleteFailed.timedOut
      );
      // 警告色靠這個 class（測試沒有載入 CSS）
      expect(screen.getByRole("status")).toHaveClass("settings-error", "warning");
      await waitFor(() => expect(client.getArchivedRepos).toHaveBeenCalledTimes(2));

      await act(async () => {
        await vi.advanceTimersByTimeAsync(BATCH_ADD_FOLLOWUP_INTERVAL_MS);
      });

      await waitFor(() =>
        expect(vi.mocked(client.getArchivedRepos).mock.calls.length).toBeGreaterThan(2)
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("says a repo that is back on the watchlist was not deleted, instead of asking to retry", async () => {
    // 那一列又回到追蹤清單時（例如在 GitHub 上重新 star、背景同步把它復原了），刪除才會回 400：重試也不會成功
    vi.mocked(client.deleteArchivedRepo).mockRejectedValue(
      new ApiError(400, "Repository is still tracked; unstar it before deleting")
    );
    renderWithClient(<ArchivedRepos />);
    fireEvent.click(await screen.findByTestId("archived-delete-7"));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /永久刪除|Delete permanently/i }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      translations.en.settings.archived.deleteFailed.backOnWatchlist
    );
  });

  it("explains a failed delete in the user's words", async () => {
    vi.mocked(client.deleteArchivedRepo).mockRejectedValue(
      new ApiError(500, "Internal server error")
    );
    renderWithClient(<ArchivedRepos />);
    fireEvent.click(await screen.findByTestId("archived-delete-7"));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /永久刪除|Delete permanently/i }));

    const en = translations.en;
    expect(await screen.findByRole("alert")).toHaveTextContent(
      `${en.settings.archived.deleteFailed.notDone} ${en.failure.retry}`
    );
  });

  it("drops an earlier restore failure when a delete starts", async () => {
    // 只留最近一次操作的錯誤：重新追蹤失敗後開始刪除，畫面上不能還掛著「沒有重新追蹤」
    vi.mocked(client.restarRepo).mockRejectedValue(new Error("Network error: Load failed"));
    renderWithClient(<ArchivedRepos />);
    fireEvent.click(await screen.findByTestId("archived-restar-7"));
    await screen.findByRole("alert");

    fireEvent.click(screen.getByTestId("archived-delete-7"));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /永久刪除|Delete permanently/i }));

    await waitFor(() => expect(client.deleteArchivedRepo).toHaveBeenCalledWith(7));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
  });

  it("drops an earlier delete failure when a restore starts", async () => {
    vi.mocked(client.deleteArchivedRepo).mockRejectedValue(new Error("Network error: Load failed"));
    renderWithClient(<ArchivedRepos />);
    fireEvent.click(await screen.findByTestId("archived-delete-7"));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /永久刪除|Delete permanently/i }));
    await screen.findByRole("alert");

    fireEvent.click(screen.getByTestId("archived-restar-7"));

    await waitFor(() => expect(client.restarRepo).toHaveBeenCalledWith(7));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
  });

  it("still reports a restore that fails after a delete was started meanwhile", async () => {
    // 請求還在跑時 reset() 會把 hook 從那次請求上拆下來：按鈕馬上又能按、之後失敗也不會說
    const OTHER = {
      ...ROW,
      id: 8,
      name: "two",
      full_name: "a/two",
      url: "https://github.com/a/two",
    };
    vi.mocked(client.getArchivedRepos).mockResolvedValue({ repos: [ROW, OTHER], total: 2 });
    let failRestore: (reason: Error) => void = () => {};
    vi.mocked(client.restarRepo).mockReturnValue(
      new Promise((_, reject) => {
        failRestore = reject;
      })
    );
    renderWithClient(<ArchivedRepos />);
    fireEvent.click(await screen.findByTestId("archived-restar-7"));

    fireEvent.click(screen.getByTestId("archived-delete-8"));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /永久刪除|Delete permanently/i }));
    await waitFor(() => expect(client.deleteArchivedRepo).toHaveBeenCalledWith(8));

    expect(screen.getByTestId("archived-restar-7")).toHaveAttribute("aria-disabled", "true"); // 復原還在跑
    failRestore(new Error("Network error: Load failed"));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
  });

  it.each([
    ["the restore fails first", ["restore", "delete"]],
    ["the delete fails first", ["delete", "restore"]],
  ] as const)("says both when a restore and a delete both fail (%s)", async (_order, order) => {
    // 一個還在跑時可以開始另一個。兩個都沒做成卻只說一個的話，另一個就沒人知道
    vi.mocked(client.getArchivedRepos).mockResolvedValue({
      repos: [ROW, { ...ROW, id: 8, name: "two", full_name: "a/two" }],
      total: 2,
    });
    const fail: Record<"restore" | "delete", (reason: Error) => void> = {
      restore: () => {},
      delete: () => {},
    };
    vi.mocked(client.restarRepo).mockReturnValue(
      new Promise((_, reject) => (fail.restore = reject))
    );
    vi.mocked(client.deleteArchivedRepo).mockReturnValue(
      new Promise((_, reject) => (fail.delete = reject))
    );
    renderWithClient(<ArchivedRepos />);
    fireEvent.click(await screen.findByTestId("archived-restar-7"));
    fireEvent.click(screen.getByTestId("archived-delete-8"));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /永久刪除|Delete permanently/i }));
    await waitFor(() => expect(client.deleteArchivedRepo).toHaveBeenCalledWith(8));

    // 重新追蹤等不到回應（不確定），刪除連不上（沒做成）：各說各的，顏色也各自的
    const reason = {
      restore: new ApiError(0, API_ERROR_MESSAGES.TIMED_OUT),
      delete: new Error("Network error: Load failed"),
    };
    for (const action of order) await act(async () => fail[action](reason[action]));

    const { restarFailed, deleteFailed } = translations.en.settings.archived;
    expect(await screen.findByRole("status")).toHaveTextContent(restarFailed.timedOut);
    expect(await screen.findByRole("alert")).toHaveTextContent(deleteFailed.notDone);
  });

  describe("when the other action has just finished but the screen has not caught up", () => {
    // React Query 以 setTimeout(0) 才通知畫面：這時渲染出來的 isPending 還是 true，要看 mutation cache 才知道它已經結束。
    // cache 在 dispatch 時同步通知 listener：await 回來時畫面還沒收到通知
    const failedInCache = (qc: QueryClient, action: "restar" | "purge") =>
      new Promise<void>((resolve) => {
        const unsubscribe = qc.getMutationCache().subscribe((event) => {
          const [area, name] = event.mutation?.options.mutationKey ?? [];
          if (
            event.type === "updated" &&
            event.action.type === "error" &&
            area === "archivedRepos" &&
            name === action
          ) {
            unsubscribe();
            resolve();
          }
        });
      });

    it("drops a restore failure when a delete is confirmed", async () => {
      let failRestore: (reason: Error) => void = () => {};
      vi.mocked(client.restarRepo).mockReturnValue(
        new Promise((_, reject) => {
          failRestore = reject;
        })
      );
      const { qc } = renderWithClient(<ArchivedRepos />);
      fireEvent.click(await screen.findByTestId("archived-restar-7"));
      await waitFor(() => expect(client.restarRepo).toHaveBeenCalledTimes(1));
      fireEvent.click(screen.getByTestId("archived-delete-7"));
      const dialog = await screen.findByRole("alertdialog");
      const confirm = within(dialog).getByRole("button", { name: /永久刪除|Delete permanently/i });

      const failed = failedInCache(qc, "restar");
      failRestore(new Error("Network error: Load failed"));
      await failed;
      // 前提：復原已經結束（快取不算它在跑），畫面還沒收到通知
      expect(qc.isMutating({ mutationKey: ["archivedRepos", "restar"] })).toBe(0);
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();

      fireEvent.click(confirm);
      await waitFor(() => expect(client.deleteArchivedRepo).toHaveBeenCalledWith(7));
      await act(() => new Promise((r) => setTimeout(r, 50)));

      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    it("drops a delete failure when a restore starts", async () => {
      let failDelete: (reason: Error) => void = () => {};
      vi.mocked(client.deleteArchivedRepo).mockReturnValue(
        new Promise((_, reject) => {
          failDelete = reject;
        })
      );
      const { qc } = renderWithClient(<ArchivedRepos />);
      fireEvent.click(await screen.findByTestId("archived-delete-7"));
      const dialog = await screen.findByRole("alertdialog");
      fireEvent.click(within(dialog).getByRole("button", { name: /永久刪除|Delete permanently/i }));
      await waitFor(() => expect(client.deleteArchivedRepo).toHaveBeenCalledTimes(1));

      // 刪除失敗時 onError 會關確認框（setState 不在 act 裡，會印一次警告）：包進 act 的話畫面先更新，前提就不成立了
      const failed = failedInCache(qc, "purge");
      failDelete(new Error("Network error: Load failed"));
      await failed;
      expect(qc.isMutating({ mutationKey: ["archivedRepos", "purge"] })).toBe(0);
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();

      fireEvent.click(screen.getByTestId("archived-restar-7"));
      await waitFor(() => expect(client.restarRepo).toHaveBeenCalledWith(7));
      await act(() => new Promise((r) => setTimeout(r, 50)));

      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });
  });

  describe("after leaving the page while an earlier restore is still running", () => {
    // 離開設定頁時元件卸載，舊實例的請求還在 mutation cache 裡跑；回來的新實例只能看自己的請求
    const OTHER = {
      ...ROW,
      id: 8,
      name: "two",
      full_name: "a/two",
      url: "https://github.com/a/two",
    };
    const settle = () => act(() => new Promise((r) => setTimeout(r, 50)));

    async function comeBackWhileRestoreRuns() {
      vi.mocked(client.getArchivedRepos).mockResolvedValue({ repos: [ROW, OTHER], total: 2 });
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      vi.mocked(client.restarRepo).mockReturnValueOnce(new Promise(() => {}));
      const first = render(
        <QueryClientProvider client={qc}>
          <ArchivedRepos />
        </QueryClientProvider>
      );
      fireEvent.click(await screen.findByTestId("archived-restar-7"));
      await waitFor(() => expect(client.restarRepo).toHaveBeenCalledTimes(1));
      first.unmount();
      expect(qc.isMutating({ mutationKey: ["archivedRepos", "restar"] })).toBe(1);
      render(
        <QueryClientProvider client={qc}>
          <ArchivedRepos />
        </QueryClientProvider>
      );
      return qc;
    }

    it("drops this page's restore failure when a delete is confirmed", async () => {
      await comeBackWhileRestoreRuns();
      vi.mocked(client.restarRepo).mockRejectedValueOnce(new Error("Network error: Load failed"));
      fireEvent.click(await screen.findByTestId("archived-restar-8"));
      await screen.findByRole("alert");

      fireEvent.click(screen.getByTestId("archived-delete-8"));
      const dialog = await screen.findByRole("alertdialog");
      fireEvent.click(within(dialog).getByRole("button", { name: /永久刪除|Delete permanently/i }));
      await waitFor(() => expect(client.deleteArchivedRepo).toHaveBeenCalledWith(8));
      await settle();

      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    it("drops this page's delete failure when a restore starts", async () => {
      await comeBackWhileRestoreRuns();
      vi.mocked(client.deleteArchivedRepo).mockRejectedValueOnce(
        new Error("Network error: Load failed")
      );
      fireEvent.click(await screen.findByTestId("archived-delete-8"));
      const dialog = await screen.findByRole("alertdialog");
      fireEvent.click(within(dialog).getByRole("button", { name: /永久刪除|Delete permanently/i }));
      await screen.findByRole("alert");

      fireEvent.click(screen.getByTestId("archived-restar-8"));
      await waitFor(() => expect(client.restarRepo).toHaveBeenCalledTimes(2));
      await settle();

      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    it("drops this page's restore failure when all data is reset", async () => {
      await comeBackWhileRestoreRuns();
      vi.mocked(client.restarRepo).mockRejectedValueOnce(new Error("Network error: Load failed"));
      fireEvent.click(await screen.findByTestId("archived-restar-8"));
      await screen.findByRole("alert");

      act(() => {
        window.dispatchEvent(new Event(DATA_RESET_EVENT));
      });
      await settle();

      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });
  });

  describe("after all data is reset", () => {
    // 重設會刪掉所有 repo、封存清單重讀成空：上一次操作的錯誤講的是已經不在的 repo
    const resetAllData = () =>
      act(() => {
        window.dispatchEvent(new Event(DATA_RESET_EVENT));
      });
    const confirmDelete = async () => {
      const dialog = await screen.findByRole("alertdialog");
      fireEvent.click(within(dialog).getByRole("button", { name: /永久刪除|Delete permanently/i }));
    };

    it("drops a restore failure", async () => {
      vi.mocked(client.restarRepo).mockRejectedValue(new Error("Network error: Load failed"));
      renderWithClient(<ArchivedRepos />);
      fireEvent.click(await screen.findByTestId("archived-restar-7"));
      await screen.findByRole("alert");

      resetAllData();

      await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    });

    it("drops a delete failure", async () => {
      vi.mocked(client.deleteArchivedRepo).mockRejectedValue(
        new Error("Network error: Load failed")
      );
      renderWithClient(<ArchivedRepos />);
      fireEvent.click(await screen.findByTestId("archived-delete-7"));
      await confirmDelete();
      await screen.findByRole("alert");

      resetAllData();

      await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    });

    /** app 別處還有寫入在跑（例如同一頁的星標同步，最長 120 秒）：只看這兩個動作自己的 key，不能因此留著錯誤 */
    const startAnotherWrite = (qc: QueryClient) => {
      void qc
        .getMutationCache()
        .build(qc, { mutationKey: ["starSync", "sync"], mutationFn: () => new Promise(() => {}) })
        .execute(undefined);
    };

    it("drops a restore failure while another part of the app is still writing", async () => {
      vi.mocked(client.restarRepo).mockRejectedValue(new Error("Network error: Load failed"));
      const { qc } = renderWithClient(<ArchivedRepos />);
      fireEvent.click(await screen.findByTestId("archived-restar-7"));
      await screen.findByRole("alert");
      startAnotherWrite(qc);

      resetAllData();

      await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    });

    it("drops a delete failure while another part of the app is still writing", async () => {
      vi.mocked(client.deleteArchivedRepo).mockRejectedValue(
        new Error("Network error: Load failed")
      );
      const { qc } = renderWithClient(<ArchivedRepos />);
      fireEvent.click(await screen.findByTestId("archived-delete-7"));
      await confirmDelete();
      await screen.findByRole("alert");
      startAnotherWrite(qc);

      resetAllData();

      await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    });

    it("still reports a restore that was running when the data was reset", async () => {
      // 還在跑的不能 reset：之後它失敗了也不會說
      let failRestore: (reason: Error) => void = () => {};
      vi.mocked(client.restarRepo).mockReturnValue(
        new Promise((_, reject) => {
          failRestore = reject;
        })
      );
      renderWithClient(<ArchivedRepos />);
      fireEvent.click(await screen.findByTestId("archived-restar-7"));
      await waitFor(() => expect(client.restarRepo).toHaveBeenCalledTimes(1));

      resetAllData();
      failRestore(new Error("Network error: Load failed"));

      expect(await screen.findByRole("alert")).toBeInTheDocument();
    });

    it("still reports a delete that was running when the data was reset", async () => {
      let failDelete: (reason: Error) => void = () => {};
      vi.mocked(client.deleteArchivedRepo).mockReturnValue(
        new Promise((_, reject) => {
          failDelete = reject;
        })
      );
      renderWithClient(<ArchivedRepos />);
      fireEvent.click(await screen.findByTestId("archived-delete-7"));
      await confirmDelete();
      await waitFor(() => expect(client.deleteArchivedRepo).toHaveBeenCalledTimes(1));

      resetAllData();
      failDelete(new Error("Network error: Load failed"));

      expect(await screen.findByRole("alert")).toBeInTheDocument();
    });
  });

  it("names alert rules in the confirmation", async () => {
    // 快照與訊號使用者猜得到，警示規則猜不到——那是他自己設定的東西
    renderWithClient(<ArchivedRepos />);
    fireEvent.click(await screen.findByTestId("archived-delete-7"));

    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent ?? "").toMatch(/警示規則|alert rule/i);
  });

  it("does not claim the archive is empty before it has loaded", async () => {
    // 「沒有封存」與「還不知道」是兩件事；先講前者會在資料到達前顯示錯的句子
    let resolveIt: (v: { repos: []; total: number }) => void = () => {};
    vi.mocked(client.getArchivedRepos).mockReturnValue(
      new Promise((r) => {
        resolveIt = r;
      })
    );
    renderWithClient(<ArchivedRepos />);

    expect(screen.queryByTestId("archived-empty")).not.toBeInTheDocument();

    resolveIt({ repos: [], total: 0 });
    expect(await screen.findByTestId("archived-empty")).toBeInTheDocument();
  });

  it("shows an empty state when nothing is archived", async () => {
    vi.mocked(client.getArchivedRepos).mockResolvedValue({ repos: [], total: 0 });
    renderWithClient(<ArchivedRepos />);

    expect(await screen.findByTestId("archived-empty")).toBeInTheDocument();
  });

  it("says the list failed to load instead of claiming the archive is empty", async () => {
    // 「沒有封存」與「讀不到」是兩件事：讀不到時說沒有，使用者會以為封存的專案不見了
    vi.mocked(client.getArchivedRepos).mockRejectedValue(new Error("boom"));
    renderWithClient(<ArchivedRepos />);

    const section = screen.getByTestId("archived-repos");
    expect(await screen.findByTestId("archived-load-error")).toHaveTextContent(
      "Couldn't load the archived list."
    );
    expect(screen.queryByTestId("archived-empty")).not.toBeInTheDocument();
    // 也不留著載入中的骨架：讀取已經有結果了（失敗），不是還在讀
    expect(section.querySelector(".skeleton")).toBeNull();
  });

  it("loads the list again when retry is pressed after a failed load", async () => {
    vi.mocked(client.getArchivedRepos).mockRejectedValueOnce(new Error("boom"));
    renderWithClient(<ArchivedRepos />);
    const error = await screen.findByTestId("archived-load-error");

    fireEvent.click(within(error).getByRole("button", { name: "Retry" }));

    expect(await screen.findByText("a/one")).toBeInTheDocument();
    expect(screen.queryByTestId("archived-load-error")).not.toBeInTheDocument();
  });

  it("keeps the list on screen and says so when a later reload fails", async () => {
    // 復原或刪除之後重讀失敗時，畫面上的清單是舊的（剛刪掉的那筆可能還在）
    const { qc } = renderWithClient(<ArchivedRepos />);
    expect(await screen.findByText("a/one")).toBeInTheDocument();

    vi.mocked(client.getArchivedRepos).mockRejectedValue(new Error("boom"));
    void qc.invalidateQueries({ queryKey: queryKeys.repos.archived() });

    expect(await screen.findByTestId("archived-load-error")).toHaveTextContent(
      "Couldn't update the archived list. Showing what was loaded earlier."
    );
    expect(screen.getByText("a/one")).toBeInTheDocument();
  });

  it("does not claim the archive is empty when the last read was empty and a reload fails", async () => {
    // 上一次讀到的是空清單，不代表現在還是空的
    vi.mocked(client.getArchivedRepos).mockResolvedValue({ repos: [], total: 0 });
    const { qc } = renderWithClient(<ArchivedRepos />);
    expect(await screen.findByTestId("archived-empty")).toBeInTheDocument();

    vi.mocked(client.getArchivedRepos).mockRejectedValue(new Error("boom"));
    void qc.invalidateQueries({ queryKey: queryKeys.repos.archived() });

    // 畫面上沒有之前讀到的東西（空的說明也收起來了）：照樣說讀不到，不說「顯示的是之前讀到的內容」
    expect(await screen.findByTestId("archived-load-error")).toHaveTextContent(
      "Couldn't load the archived list."
    );
    expect(screen.queryByTestId("archived-empty")).not.toBeInTheDocument();
  });

  it("does not claim the archive is empty while the query is paused", async () => {
    // 連上過 sidecar 之後又斷線：查詢是暫停的（isLoading 為 false），還不知道有沒有封存
    onlineManager.setOnline(false);
    try {
      renderWithClient(<ArchivedRepos />);
      // 等一拍：React Query 以 setTimeout(0) 才通知元件，馬上斷言「沒出現」會空過
      await act(() => new Promise((resolve) => setTimeout(resolve, 20)));

      expect(client.getArchivedRepos).not.toHaveBeenCalled();
      expect(screen.getByTestId("archived-repos").querySelector(".skeleton")).not.toBeNull();
      expect(screen.queryByTestId("archived-empty")).not.toBeInTheDocument();
      expect(screen.queryByTestId("archived-load-error")).not.toBeInTheDocument();
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it("shows the retry as running when it is pressed while the connection is down", async () => {
    // 斷線時按重試，讀取只能暫停、等連上才接著讀：按鈕看起來還能按的話，再按也不會有任何反應
    vi.mocked(client.getArchivedRepos).mockRejectedValueOnce(new Error("boom"));
    renderWithClient(<ArchivedRepos />);
    const error = await screen.findByTestId("archived-load-error");
    onlineManager.setOnline(false);
    try {
      fireEvent.click(within(error).getByRole("button", { name: "Retry" }));

      expect(await within(error).findByRole("button", { name: "Retrying…" })).toBeInTheDocument();
      expect(client.getArchivedRepos).toHaveBeenCalledTimes(1);
    } finally {
      onlineManager.setOnline(true);
    }
    // 連上之後自己接著讀
    expect(await screen.findByText("a/one")).toBeInTheDocument();
  });

  it("keeps the error and its retry button in place while the retry is running", async () => {
    // 重試一開始 React Query 就把 error 清掉：錯誤訊息跟著消失的話，焦點會離開重試鈕（掉到 body）
    vi.mocked(client.getArchivedRepos).mockRejectedValueOnce(new Error("boom"));
    renderWithClient(<ArchivedRepos />);
    const error = await screen.findByTestId("archived-load-error");
    const retry = within(error).getByRole("button", { name: "Retry" });
    let finishRetry: (v: { repos: (typeof ROW)[]; total: number }) => void = () => {};
    vi.mocked(client.getArchivedRepos).mockReturnValue(
      new Promise((resolve) => {
        finishRetry = resolve;
      })
    );
    retry.focus();

    fireEvent.click(retry);

    expect(await within(error).findByRole("button", { name: "Retrying…" })).toBe(retry);
    expect(retry).toHaveFocus();
    expect(screen.queryByTestId("archived-empty")).not.toBeInTheDocument();

    finishRetry({ repos: [ROW], total: 1 });
    expect(await screen.findByText("a/one")).toBeInTheDocument();
  });
});

const SECOND = { ...ROW, id: 8, name: "two", full_name: "a/two", url: "https://github.com/a/two" };

async function confirmDelete(id: number) {
  fireEvent.click(await screen.findByTestId(`archived-delete-${id}`));
  const dialog = await screen.findByRole("alertdialog");
  fireEvent.click(within(dialog).getByRole("button", { name: /永久刪除|Delete permanently/i }));
}

const archivedCopy = translations.en.settings.archived;

const unanswered: {
  name: string;
  write: () => ReturnType<typeof vi.fn>;
  press: (id: number) => Promise<void>;
  timedOut: string;
}[] = [
  {
    name: "restore",
    write: () => vi.mocked(client.restarRepo) as unknown as ReturnType<typeof vi.fn>,
    press: async (id) => {
      fireEvent.click(await screen.findByTestId(`archived-restar-${id}`));
    },
    timedOut: archivedCopy.restarFailed.timedOut,
  },
  {
    name: "delete",
    write: () => vi.mocked(client.deleteArchivedRepo) as unknown as ReturnType<typeof vi.fn>,
    press: confirmDelete,
    timedOut: archivedCopy.deleteFailed.timedOut,
  },
];

describe.each(unanswered)("ArchivedRepos: a $name that got no response", (a) => {
  beforeEach(() => {
    a.write().mockRejectedValue(new ApiError(0, API_ERROR_MESSAGES.TIMED_OUT));
  });

  it("stops saying it is unclear once reading again shows the repo has left the archive", async () => {
    // 伺服器後來做完了：重新追蹤的回到追蹤清單、刪掉的就沒了，兩種都不在封存清單裡
    vi.mocked(client.getArchivedRepos)
      .mockResolvedValueOnce({ repos: [ROW, SECOND], total: 2 })
      .mockResolvedValue({ repos: [SECOND], total: 1 });
    renderWithClient(<ArchivedRepos />);
    await a.press(7);

    await waitFor(() => expect(screen.queryByText("a/one")).toBeNull());
    expect(screen.queryByText(a.timedOut)).toBeNull();
  });

  it("does not say it is unclear again when the repo returns to the archive later", async () => {
    // 例如重新追蹤之後又在 GitHub 取消 star，同一列回到封存清單：這時再說「不確定有沒有重新追蹤」，講的是早就做完的那一次
    vi.mocked(client.getArchivedRepos)
      .mockResolvedValueOnce({ repos: [ROW, SECOND], total: 2 })
      .mockResolvedValueOnce({ repos: [SECOND], total: 1 })
      .mockResolvedValue({ repos: [ROW, SECOND], total: 2 });
    const { qc } = renderWithClient(<ArchivedRepos />);
    await a.press(7);
    await waitFor(() => expect(screen.queryByText("a/one")).toBeNull());

    await act(async () => {
      await qc.invalidateQueries({ queryKey: queryKeys.repos.archived() });
    });
    expect(await screen.findByText("a/one")).toBeInTheDocument();
    expect(screen.queryByText(a.timedOut)).toBeNull();
  });

  it("keeps saying it is unclear when it is another repo that has left the archive", async () => {
    vi.mocked(client.getArchivedRepos)
      .mockResolvedValueOnce({ repos: [ROW, SECOND], total: 2 })
      .mockResolvedValue({ repos: [ROW], total: 1 });
    renderWithClient(<ArchivedRepos />);
    await a.press(7);

    await waitFor(() => expect(screen.queryByText("a/two")).toBeNull());
    expect(screen.getByRole("status")).toHaveTextContent(a.timedOut);
  });
});

describe("ArchivedRepos: a failure the server explained, once the repo has left the archive", () => {
  // 失敗也會重讀：伺服器明說的原因本來就會讓那一列離開封存清單，說明要留著解釋它去了哪裡
  beforeEach(() => {
    vi.mocked(client.getArchivedRepos)
      .mockResolvedValueOnce({ repos: [ROW, SECOND], total: 2 })
      .mockResolvedValue({ repos: [SECOND], total: 1 });
  });

  it("still says a repo back on the watchlist was not deleted", async () => {
    vi.mocked(client.deleteArchivedRepo).mockRejectedValue(
      new ApiError(400, "Repository is still tracked; unstar it before deleting")
    );
    renderWithClient(<ArchivedRepos />);
    await confirmDelete(7);

    await waitFor(() => expect(screen.queryByText("a/one")).toBeNull());
    expect(screen.getByRole("alert")).toHaveTextContent(archivedCopy.deleteFailed.backOnWatchlist);
  });

  it("still says a repo deleted elsewhere is no longer archived", async () => {
    vi.mocked(client.restarRepo).mockRejectedValue(new ApiError(404, "Repository not found"));
    renderWithClient(<ArchivedRepos />);
    fireEvent.click(await screen.findByTestId("archived-restar-7"));

    await waitFor(() => expect(screen.queryByText("a/one")).toBeNull());
    expect(screen.getByRole("alert")).toHaveTextContent(archivedCopy.restarFailed.gone);
  });
});

describe("ArchivedRepos: keyboard focus after a row leaves the archive", () => {
  // 重讀回來那一列消失時，焦點不掉到頁面最上層
  let archived: (typeof ROW)[] = [];
  beforeEach(() => {
    archived = [ROW, SECOND];
    vi.mocked(client.getArchivedRepos).mockImplementation(async () => ({
      repos: archived,
      total: archived.length,
    }));
    const leave = async (id: number) => {
      archived = archived.filter((repo) => repo.id !== id);
    };
    vi.mocked(client.deleteArchivedRepo).mockImplementation(leave);
    vi.mocked(client.restarRepo).mockImplementation(leave);
  });

  /** 用鍵盤永久刪除：在刪除鈕上按 Enter 打開確認框（焦點在取消），Tab 到確認再按 Enter */
  async function deleteWithKeyboard(user: ReturnType<typeof userEvent.setup>, id: number) {
    (await screen.findByTestId(`archived-delete-${id}`)).focus();
    await user.keyboard("{Enter}");
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();
    await user.keyboard("{Tab}{Enter}");
    await waitFor(() => expect(screen.queryByTestId(`archived-delete-${id}`)).toBeNull());
  }

  it("moves to the next row's delete button after a permanent delete", async () => {
    const user = userEvent.setup();
    renderWithClient(<ArchivedRepos />);

    await deleteWithKeyboard(user, 7);

    await waitFor(() => expect(screen.getByTestId("archived-delete-8")).toHaveFocus());
  });

  it("moves to the section heading after the last row is deleted", async () => {
    archived = [ROW];
    const user = userEvent.setup();
    renderWithClient(<ArchivedRepos />);

    await deleteWithKeyboard(user, 7);

    await waitFor(() =>
      expect(screen.getByRole("heading", { name: archivedCopy.title })).toHaveFocus()
    );
  });

  it("moves to the next row itself after a repo is tracked again", async () => {
    // 重新追蹤不經確認框：焦點不移到下一列可以按的按鈕上（再按一次 Enter 就重新追蹤那一列），移到列本身
    const user = userEvent.setup();
    renderWithClient(<ArchivedRepos />);
    (await screen.findByTestId("archived-restar-7")).focus();

    await user.keyboard("{Enter}");

    await waitFor(() => expect(screen.queryByTestId("archived-restar-7")).toBeNull());
    await waitFor(() => expect(screen.getByRole("group", { name: "a/two" })).toHaveFocus());
  });

  it("moves to the previous row itself when the last row is tracked again", async () => {
    const user = userEvent.setup();
    renderWithClient(<ArchivedRepos />);
    (await screen.findByTestId("archived-restar-8")).focus();

    await user.keyboard("{Enter}");

    await waitFor(() => expect(screen.queryByTestId("archived-restar-8")).toBeNull());
    await waitFor(() => expect(screen.getByRole("group", { name: "a/one" })).toHaveFocus());
  });
});
