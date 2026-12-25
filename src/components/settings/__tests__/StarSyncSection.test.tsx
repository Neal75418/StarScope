/**
 * Star 同步設定區塊：
 * - 同步完說改了什麼，略過時說得出原因
 * - 「上次同步」那一行說同步過了沒有；同步狀態還沒讀到、讀不到時怎麼說
 * - 首次同步待決清單的分批處理，與沒處理到的說明
 * - 名稱被佔住而沒加入的
 * - 同步與清單動作不會同時跑，連按同步也只送一次
 * - 同步與清單動作之後重讀追蹤清單與警報規則
 * - 重設資料、連結或中斷 GitHub 之後清掉舊結果
 * - 失敗與逾時怎麼說、什麼時候收起來
 *
 * 待決清單拿掉之後的焦點在 StarSyncSection.focus.test.tsx。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, within, act } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager, useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { StarSyncSection } from "../StarSyncSection";
import * as client from "../../../api/client";
import { queryKeys } from "../../../lib/react-query";
import { DATA_RESET_EVENT, GITHUB_CONNECTION_CHANGED_EVENT } from "../../../constants/events";
import { ApiError } from "../../../api/types";
import {
  API_ERROR_MESSAGES,
  BATCH_ADD_FOLLOWUP_INTERVAL_MS,
  RESOLVE_LOCAL_ONLY_CHUNK,
} from "../../../constants/api";
import { interpolate } from "../../../i18n";
import { translations } from "../../../i18n/translations";

vi.mock("../../../api/client");

function renderWithClient(ui: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return { ...render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>), qc };
}

const NOTHING: client.SyncResult = {
  added: 0,
  restored: 0,
  renamed: 0,
  archived: 0,
  skipped_reason: null,
  pending_local_only: [],
  name_held: [],
  name_held_by_deleted: [],
};

const syncCopy = translations.en.settings.starSync;

// 假的後端：跟 sidecar 一樣存著最近一次同步留下的清單（STAR_SYNC_OUTCOME），同步狀態讀得到；畫面上的清單從狀態讀
let server: client.SyncStatus;

beforeEach(() => {
  vi.clearAllMocks();
  server = {
    last_sync_at: "2026-08-16T01:00:00Z",
    last_snapshot_at: null,
    last_context_signal_at: null,
    last_signal_detection_at: null,
    last_triggered_alert_at: null,
    last_snapshot_cleanup_at: null,
    running: false,
    pending_local_only: [],
    name_held: [],
    name_held_by_deleted: [],
  };
  vi.mocked(client.getSyncStatus).mockImplementation(() => Promise.resolve({ ...server }));
});

function remember(result: client.SyncResult) {
  // 略過的同步不動後端存的清單（取得失敗、回傳 0 筆時，上一次的清單照樣有效）；沒有待決定的才記上同步時間
  if (result.skipped_reason == null) {
    server = {
      ...server,
      pending_local_only: result.pending_local_only,
      name_held: result.name_held,
      name_held_by_deleted: result.name_held_by_deleted,
      last_sync_at:
        result.pending_local_only.length === 0 ? "2026-08-16T02:00:00Z" : server.last_sync_at,
    };
  }
  return result;
}

/** 同步回傳 result，後端跟著存下它的清單 */
function syncReturns(result: client.SyncResult) {
  vi.mocked(client.syncStars).mockImplementation(() => Promise.resolve(remember(result)));
}

function syncReturnsOnce(result: client.SyncResult) {
  vi.mocked(client.syncStars).mockImplementationOnce(() => Promise.resolve(remember(result)));
}

/** 處理待決清單成功：後端把處理過的從清單拿掉；原本有、處理完清空時，首次同步才記成完成 */
function resolveSucceeds() {
  vi.mocked(client.resolveLocalOnly).mockImplementation((_action, fullNames) => {
    const left = server.pending_local_only.filter((n) => !fullNames.includes(n));
    const finished = server.pending_local_only.length > 0 && left.length === 0;
    server = {
      ...server,
      pending_local_only: left,
      last_sync_at:
        finished && server.last_sync_at === null ? "2026-08-16T02:00:00Z" : server.last_sync_at,
    };
    return Promise.resolve({ handled: fullNames.length, not_found: [], not_on_github: [] });
  });
}

describe("StarSyncSection", () => {
  it("reports what the sync changed", async () => {
    syncReturns({ ...NOTHING, added: 93, restored: 4, renamed: 5, archived: 2 });
    renderWithClient(<StarSyncSection />);

    fireEvent.click(await screen.findByTestId("star-sync-btn"));

    expect(await screen.findByTestId("star-sync-result")).toHaveTextContent(
      /^added 93 · restored 4 · renamed 5 · archived 2$/
    );
  });

  it("says how long ago it last synced", async () => {
    server = { ...server, last_sync_at: new Date(Date.now() - 3.5 * 3_600_000).toISOString() };
    renderWithClient(<StarSyncSection />);

    expect((await screen.findByTestId("star-sync-stamp")).textContent).toBe("Last synced 3h");
  });

  it("says why nothing happened instead of showing a silent success", async () => {
    syncReturns({
      ...NOTHING,
      skipped_reason: "empty_response",
    });
    renderWithClient(<StarSyncSection />);

    fireEvent.click(await screen.findByTestId("star-sync-btn"));

    expect(await screen.findByTestId("star-sync-skipped")).toBeInTheDocument();
    expect(screen.queryByTestId("star-sync-result")).not.toBeInTheDocument();
  });

  it("按同步時後端會回的每個 skipped_reason 都有對應文案（新 reason 不得塌回計數顯示）", async () => {
    // 後端多回了一種原因、前端沒有對應文案的話，畫面會退回顯示「新增 0 · 復原 0 …」，看起來像同步做完了、只是沒有變動。
    // rate_limited 不在這裡：只有背景同步會回，設定頁按的拿不到
    const backendReasons = [
      "no_token",
      "token_unreadable",
      "already_running",
      "fetch_failed",
      "empty_response",
      "race_lost",
    ];
    for (const reason of backendReasons) {
      syncReturns({ ...NOTHING, skipped_reason: reason });
      const { unmount } = renderWithClient(<StarSyncSection />);

      fireEvent.click(await screen.findByTestId("star-sync-btn"));

      expect(await screen.findByTestId("star-sync-skipped")).toBeInTheDocument();
      expect(screen.queryByTestId("star-sync-result")).not.toBeInTheDocument();
      unmount();
    }
  });

  it("lists the repos a first sync could not decide about", async () => {
    syncReturns({
      ...NOTHING,
      added: 5,
      pending_local_only: ["a/one", "b/two"],
    });
    renderWithClient(<StarSyncSection />);

    fireEvent.click(await screen.findByTestId("star-sync-btn"));

    const pending = await screen.findByTestId("star-sync-pending");
    expect(pending).toHaveTextContent("a/one");
    expect(pending).toHaveTextContent("b/two");
  });

  describe("lists the backend kept from the latest sync, background or manual", () => {
    // 清單存在後端、從同步狀態讀，所以沒按同步、或按了同步還沒回來就離開設定頁再回來，都看得到
    it("shows a background first sync's pending list without pressing sync, and says the first sync is not done", async () => {
      server = { ...server, last_sync_at: null, pending_local_only: ["a/one"] };
      renderWithClient(<StarSyncSection />);

      const pending = await screen.findByTestId("star-sync-pending");
      expect(pending).toHaveTextContent("a/one");
      // 追蹤清單已經多了一批，說「尚未同步」的話像是什麼都沒發生
      expect(screen.getByTestId("star-sync-stamp")).toHaveTextContent(
        translations.en.settings.starSync.firstSyncPending
      );
      expect(client.syncStars).not.toHaveBeenCalled();
    });

    it("shows the pending list of a sync that finished after leaving the page, once back on it", async () => {
      server = { ...server, last_sync_at: null };
      let finishSync: () => void = () => {};
      vi.mocked(client.syncStars).mockReturnValue(
        new Promise((resolve) => {
          finishSync = () => resolve(remember({ ...NOTHING, pending_local_only: ["a/one"] }));
        })
      );
      // app 的 staleTime 是 5 分鐘：同步狀態剛讀過，回來時要重讀才看得到
      const qc = new QueryClient({
        defaultOptions: { queries: { retry: false, staleTime: 5 * 60_000 } },
      });
      const settingsPage = (
        <QueryClientProvider client={qc}>
          <StarSyncSection />
        </QueryClientProvider>
      );
      const first = render(settingsPage);
      expect(await screen.findByTestId("star-sync-stamp")).toHaveTextContent(syncCopy.never);
      fireEvent.click(screen.getByTestId("star-sync-btn"));
      await waitFor(() => expect(client.syncStars).toHaveBeenCalledTimes(1));
      first.unmount();
      await act(async () => {
        finishSync();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      render(settingsPage);

      expect(await screen.findByTestId("star-sync-pending")).toHaveTextContent("a/one");
    });

    it("still says it has never synced when there is nothing to decide", async () => {
      server = { ...server, last_sync_at: null };
      renderWithClient(<StarSyncSection />);

      expect(await screen.findByTestId("star-sync-stamp")).toHaveTextContent(
        translations.en.settings.starSync.never
      );
    });

    it("shows names a background sync could not add without pressing sync", async () => {
      server = { ...server, name_held: ["o/x"], name_held_by_deleted: ["a/new"] };
      renderWithClient(<StarSyncSection />);

      expect(await screen.findByTestId("star-sync-name-held-retry")).toHaveTextContent("o/x");
      expect(screen.getByTestId("star-sync-name-held-deleted")).toHaveTextContent("a/new");
    });

    it("keeps the held names after the pending list is handled", async () => {
      server = { ...server, last_sync_at: null, pending_local_only: ["a/one"], name_held: ["o/x"] };
      resolveSucceeds();
      renderWithClient(<StarSyncSection />);

      fireEvent.click(await screen.findByTestId("star-sync-pending-archive"));

      await waitFor(() =>
        expect(screen.queryByTestId("star-sync-pending")).not.toBeInTheDocument()
      );
      expect(screen.getByTestId("star-sync-name-held-retry")).toHaveTextContent("o/x");
    });
  });

  it("says when it last synced once the whole pending list is handled", async () => {
    server = { ...server, last_sync_at: null, pending_local_only: ["a/one"] };
    resolveSucceeds();
    renderWithClient(<StarSyncSection />);
    expect(await screen.findByTestId("star-sync-stamp")).toHaveTextContent(
      translations.en.settings.starSync.firstSyncPending
    );

    fireEvent.click(await screen.findByTestId("star-sync-pending-archive"));

    await waitFor(() =>
      expect(screen.getByTestId("star-sync-stamp")).toHaveTextContent(
        translations.en.settings.starSync.lastSynced
      )
    );
  });

  it("does not offer the pending-list actions while a sync is running", async () => {
    // 同步拿到 starred 之後清單先被處理完，這輪同步會把剛加星的封存（後端也用同一把鎖擋）
    server = { ...server, last_sync_at: null, pending_local_only: ["a/one"] };
    vi.mocked(client.syncStars).mockReturnValue(new Promise(() => {}));
    renderWithClient(<StarSyncSection />);
    await screen.findByTestId("star-sync-pending");

    fireEvent.click(screen.getByTestId("star-sync-btn"));

    await waitFor(() =>
      expect(screen.getByTestId("star-sync-pending-star")).toHaveAttribute("aria-disabled", "true")
    );
    expect(screen.getByTestId("star-sync-pending-archive")).toHaveAttribute(
      "aria-disabled",
      "true"
    );
    // 標成不能按、但不停用（焦點才不會掉）：按了也不送
    expect(screen.getByTestId("star-sync-pending-star")).not.toBeDisabled();
    fireEvent.click(screen.getByTestId("star-sync-pending-star"));
    fireEvent.click(screen.getByTestId("star-sync-pending-archive"));
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
    expect(client.resolveLocalOnly).not.toHaveBeenCalled();
  });

  it("does not sync twice when Sync now is pressed twice quickly", async () => {
    vi.mocked(client.syncStars).mockReturnValue(new Promise(() => {}));
    renderWithClient(<StarSyncSection />);
    const button = await screen.findByTestId("star-sync-btn");
    expect(button).toHaveAttribute("aria-disabled", "false");

    // 連按兩下：第二下時畫面還沒收到第一下的通知
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(button).toHaveAttribute("aria-disabled", "true"));
    expect(button).not.toBeDisabled();
    fireEvent.click(button);
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));

    expect(client.syncStars).toHaveBeenCalledTimes(1);
  });

  it("sends a long list a chunk at a time and puts the results together", async () => {
    // 後端一個請求有筆數上限（處理時拿著同步的鎖，一批做太久鎖會過期、同步插進來）：長清單要分批送
    const names = Array.from({ length: RESOLVE_LOCAL_ONLY_CHUNK * 2 + 100 }, (_, i) => `o/r${i}`);
    const firstGone = names[10];
    const lastGone = names[names.length - 10];
    server = { ...server, last_sync_at: null, pending_local_only: names };
    vi.mocked(client.resolveLocalOnly).mockImplementation((_action, fullNames) => {
      const gone = fullNames.filter((n) => n === firstGone || n === lastGone);
      server = {
        ...server,
        pending_local_only: server.pending_local_only.filter(
          (n) => !fullNames.includes(n) || gone.includes(n)
        ),
      };
      return Promise.resolve({
        handled: fullNames.length - gone.length,
        not_found: [],
        not_on_github: gone,
      });
    });
    renderWithClient(<StarSyncSection />);

    fireEvent.click(await screen.findByTestId("star-sync-pending-star"));

    await waitFor(() => expect(client.resolveLocalOnly).toHaveBeenCalledTimes(3));
    const parts = vi.mocked(client.resolveLocalOnly).mock.calls.map(([, part]) => part);
    expect(parts.map((part) => part.length)).toEqual([
      RESOLVE_LOCAL_ONLY_CHUNK,
      RESOLVE_LOCAL_ONLY_CHUNK,
      100,
    ]);
    // 每一筆都送到、照順序、不重複
    expect(parts.flat()).toEqual(names);
    // 不同批的「GitHub 上找不到」合起來說
    const note = await screen.findByTestId("star-sync-pending-not-on-github");
    expect(note).toHaveTextContent(firstGone);
    expect(note).toHaveTextContent(lastGone);
  });

  it("waits for one chunk to finish before sending the next", async () => {
    // 同時送的話，後面幾批拿不到後端的鎖、回 409：每按一次只處理一批，而且每次都報錯
    const names = Array.from({ length: RESOLVE_LOCAL_ONLY_CHUNK + 1 }, (_, i) => `o/r${i}`);
    server = { ...server, last_sync_at: null, pending_local_only: names };
    const finishes: Array<() => void> = [];
    vi.mocked(client.resolveLocalOnly).mockImplementation(
      (_action, fullNames) =>
        new Promise((resolve) => {
          finishes.push(() =>
            resolve({ handled: fullNames.length, not_found: [], not_on_github: [] })
          );
        })
    );
    renderWithClient(<StarSyncSection />);

    fireEvent.click(await screen.findByTestId("star-sync-pending-star"));
    await waitFor(() => expect(client.resolveLocalOnly).toHaveBeenCalledTimes(1));
    // 讓排在後面的工作都跑完：同時送的話，第二個請求這時已經出去了
    await act(() => new Promise((done) => setTimeout(done, 0)));
    expect(client.resolveLocalOnly).toHaveBeenCalledTimes(1);

    act(() => finishes[0]());

    await waitFor(() => expect(client.resolveLocalOnly).toHaveBeenCalledTimes(2));
    expect(vi.mocked(client.resolveLocalOnly).mock.calls[1][1]).toEqual(
      names.slice(RESOLVE_LOCAL_ONLY_CHUNK)
    );
  });

  it("stops at the chunk that fails and shows what is left", async () => {
    // 前面的批已經在後端做完、從清單拿掉。失敗之後不再送（例如被限流時，再送只會多問 GitHub），重讀狀態列出剩下的
    const names = Array.from({ length: RESOLVE_LOCAL_ONLY_CHUNK * 2 + 1 }, (_, i) => `o/r${i}`);
    server = { ...server, last_sync_at: null, pending_local_only: names };
    vi.mocked(client.resolveLocalOnly)
      .mockImplementationOnce((_action, fullNames) => {
        server = {
          ...server,
          pending_local_only: server.pending_local_only.filter((n) => !fullNames.includes(n)),
        };
        return Promise.resolve({ handled: fullNames.length, not_found: [], not_on_github: [] });
      })
      .mockRejectedValueOnce(new Error("sidecar down"))
      .mockResolvedValue({ handled: 1, not_found: [], not_on_github: [] });
    renderWithClient(<StarSyncSection />);

    fireEvent.click(await screen.findByTestId("star-sync-pending-star"));

    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(client.resolveLocalOnly).toHaveBeenCalledTimes(2);
    await waitFor(() =>
      expect(within(screen.getByTestId("star-sync-pending")).queryByText(names[0])).toBeNull()
    );
    const list = within(screen.getByTestId("star-sync-pending"));
    expect(list.getByText(names[RESOLVE_LOCAL_ONLY_CHUNK])).toBeInTheDocument();
    expect(list.getByText(names[names.length - 1])).toBeInTheDocument();
  });

  /**
   * 兩批的清單：第一批做完、回報 GitHub 上找不到 o/r0、o/r1 改了名（兩筆都還留在清單上，處理掉的從清單拿掉），第二批失敗
   */
  function firstChunkLeavesTwoThenSecondFails() {
    const names = Array.from({ length: RESOLVE_LOCAL_ONLY_CHUNK + 1 }, (_, i) => `o/r${i}`);
    server = { ...server, last_sync_at: null, pending_local_only: names };
    vi.mocked(client.resolveLocalOnly)
      .mockImplementationOnce((_action, fullNames) => {
        const left = ["o/r0", "o/r1"];
        server = {
          ...server,
          pending_local_only: server.pending_local_only.filter(
            (n) => left.includes(n) || !fullNames.includes(n)
          ),
        };
        return Promise.resolve({
          handled: fullNames.length - left.length,
          not_found: ["o/r1"],
          not_on_github: ["o/r0"],
        });
      })
      .mockRejectedValueOnce(new Error("sidecar down"));
  }

  it("keeps naming what earlier chunks could not handle when a later chunk fails", async () => {
    // 錯誤要說，第一批的說明（GitHub 上找不到、改了名）也不能跟著消失：那兩筆還在清單上
    firstChunkLeavesTwoThenSecondFails();
    renderWithClient(<StarSyncSection />);

    fireEvent.click(await screen.findByTestId("star-sync-pending-star"));

    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(await screen.findByTestId("star-sync-pending-not-on-github")).toHaveTextContent("o/r0");
    expect(screen.getByTestId("star-sync-pending-renamed")).toHaveTextContent("o/r1");

    // 再按一次、第一批就失敗：這一次什麼都沒做完，不能拿上一次的說明出來
    vi.mocked(client.resolveLocalOnly).mockRejectedValueOnce(new Error("sidecar down"));
    fireEvent.click(screen.getByTestId("star-sync-pending-star"));
    await waitFor(() => expect(client.resolveLocalOnly).toHaveBeenCalledTimes(3));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByTestId("star-sync-pending-not-on-github")).toBeNull());
    expect(screen.queryByTestId("star-sync-pending-renamed")).toBeNull();
  });

  it("drops what earlier chunks could not handle once a sync starts, like a finished action's notes", async () => {
    // 同步開始時清掉上一次清單動作的結果（成功的說明本來就會跟著不見）：失敗時留下的前幾批說明也一樣。
    // 同步不回來，斷言在同步開始、還沒回來時看：清單上 o/r0、o/r1 都還在，說明不是被「只列清單上還有的」濾掉的
    firstChunkLeavesTwoThenSecondFails();
    renderWithClient(<StarSyncSection />);
    fireEvent.click(await screen.findByTestId("star-sync-pending-star"));
    await screen.findByTestId("star-sync-pending-not-on-github");

    vi.mocked(client.syncStars).mockReturnValueOnce(new Promise(() => {}));
    fireEvent.click(screen.getByTestId("star-sync-btn"));

    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    // 同步開始了、還沒回來：按鈕還在同步中，也沒有結果
    expect(client.syncStars).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("star-sync-btn")).toHaveTextContent(
      translations.en.settings.starSync.syncing
    );
    expect(screen.queryByTestId("star-sync-result")).toBeNull();
    // 精確比對：清單上還有 o/r150 這種以 o/r1 開頭的名字，子字串比對的話 o/r1 不在也照樣通過
    const pending = within(screen.getByTestId("star-sync-pending"));
    expect(pending.getByText("o/r0")).toBeInTheDocument();
    expect(pending.getByText("o/r1")).toBeInTheDocument();
    expect(screen.queryByTestId("star-sync-pending-not-on-github")).not.toBeInTheDocument();
    expect(screen.queryByTestId("star-sync-pending-renamed")).not.toBeInTheDocument();
  });

  it("does not offer Sync now while the pending list is being handled", async () => {
    // 同一把鎖：按了只會說已有一輪在進行
    server = { ...server, last_sync_at: null, pending_local_only: ["a/one"] };
    vi.mocked(client.resolveLocalOnly).mockReturnValue(new Promise(() => {}));
    renderWithClient(<StarSyncSection />);

    // 連按兩下：第二下時畫面還沒收到第一下的通知
    fireEvent.click(await screen.findByTestId("star-sync-pending-star"));
    fireEvent.click(screen.getByTestId("star-sync-pending-star"));

    await waitFor(() =>
      expect(screen.getByTestId("star-sync-btn")).toHaveAttribute("aria-disabled", "true")
    );
    expect(screen.getByTestId("star-sync-btn")).not.toBeDisabled();
    fireEvent.click(screen.getByTestId("star-sync-btn"));
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
    expect(client.syncStars).not.toHaveBeenCalled();
    expect(client.resolveLocalOnly).toHaveBeenCalledTimes(1);
  });

  it("drops a failed pending-list action once GitHub is connected", async () => {
    // 沒連結時按「全部加到 GitHub」說還沒連結；接著在同一頁上方連結成功，這句不能留著
    server = { ...server, last_sync_at: null, pending_local_only: ["a/one"] };
    vi.mocked(client.resolveLocalOnly).mockRejectedValue(
      new ApiError(409, "GitHub is not connected", "GITHUB_NOT_CONNECTED")
    );
    renderWithClient(<StarSyncSection />);
    fireEvent.click(await screen.findByTestId("star-sync-pending-star"));
    await screen.findByRole("alert");

    act(() => {
      window.dispatchEvent(new Event(GITHUB_CONNECTION_CHANGED_EVENT));
    });

    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
  });

  it.each([
    // 未連結時按同步說要先連結；接著在同一頁上方連結成功，這句不能留著
    ["why it was skipped", { ...NOTHING, skipped_reason: "no_token" }, "star-sync-skipped"],
    // 中斷連線之後，計數講的是上一個帳號
    ["the counts", { ...NOTHING, added: 3 }, "star-sync-result"],
  ])(
    "drops %s from the last sync once GitHub is connected or disconnected",
    async (_what, result, testId) => {
      syncReturns(result);
      renderWithClient(<StarSyncSection />);
      fireEvent.click(await screen.findByTestId("star-sync-btn"));
      await screen.findByTestId(testId);

      act(() => {
        window.dispatchEvent(new Event(GITHUB_CONNECTION_CHANGED_EVENT));
      });

      await waitFor(() => expect(screen.queryByTestId(testId)).not.toBeInTheDocument());
    }
  );

  describe("says why some repos are still on the pending list after an action", () => {
    // 後端沒處理到的留在清單上：不說明的話看起來像按了沒反應
    const leaves = (result: client.ResolveResult) =>
      vi.mocked(client.resolveLocalOnly).mockImplementation((_action, fullNames) => {
        const left = [...result.not_found, ...result.not_on_github];
        server = {
          ...server,
          pending_local_only: server.pending_local_only.filter(
            (n) => !fullNames.includes(n) || left.includes(n)
          ),
        };
        return Promise.resolve(result);
      });

    it("names the ones GitHub can no longer find, which can only be archived", async () => {
      server = { ...server, last_sync_at: null, pending_local_only: ["a/one", "a/gone"] };
      leaves({ handled: 1, not_found: [], not_on_github: ["a/gone"] });
      renderWithClient(<StarSyncSection />);

      fireEvent.click(await screen.findByTestId("star-sync-pending-star"));

      const note = await screen.findByTestId("star-sync-pending-not-on-github");
      expect(note).toHaveTextContent("a/gone");
      expect(note).toHaveTextContent("archive them instead");
      await waitFor(() =>
        expect(screen.getByTestId("star-sync-pending")).not.toHaveTextContent("a/one")
      );
    });

    it("stops naming the ones a later sync has already listed again", async () => {
      // 背景同步重算過、已經用新名稱列出的：還說「這幾個在列出之後改了名或刪掉了」就是過期的提示
      server = { ...server, last_sync_at: null, pending_local_only: ["a/old-name"] };
      leaves({ handled: 0, not_found: ["a/old-name"], not_on_github: [] });
      const { qc } = renderWithClient(<StarSyncSection />);
      fireEvent.click(await screen.findByTestId("star-sync-pending-archive"));
      await screen.findByTestId("star-sync-pending-renamed");

      server = { ...server, pending_local_only: ["a/new-name"] };
      await act(() => qc.invalidateQueries({ queryKey: queryKeys.repos.syncStatus() }));

      await waitFor(() =>
        expect(screen.getByTestId("star-sync-pending")).toHaveTextContent("a/new-name")
      );
      expect(screen.queryByTestId("star-sync-pending-renamed")).not.toBeInTheDocument();
    });

    it("stops naming the ones GitHub cannot find once they are no longer on the list", async () => {
      server = { ...server, last_sync_at: null, pending_local_only: ["a/gone"] };
      leaves({ handled: 0, not_found: [], not_on_github: ["a/gone"] });
      const { qc } = renderWithClient(<StarSyncSection />);
      fireEvent.click(await screen.findByTestId("star-sync-pending-star"));
      await screen.findByTestId("star-sync-pending-not-on-github");

      // 使用者在追蹤清單取消追蹤了 a/gone，背景同步重算之後待決清單上換成另一個
      server = { ...server, pending_local_only: ["a/other"] };
      await act(() => qc.invalidateQueries({ queryKey: queryKeys.repos.syncStatus() }));

      await waitFor(() =>
        expect(screen.getByTestId("star-sync-pending")).toHaveTextContent("a/other")
      );
      expect(screen.queryByTestId("star-sync-pending-not-on-github")).not.toBeInTheDocument();
    });

    it("names the ones renamed since the list was made", async () => {
      server = { ...server, last_sync_at: null, pending_local_only: ["a/old-name"] };
      leaves({ handled: 0, not_found: ["a/old-name"], not_on_github: [] });
      renderWithClient(<StarSyncSection />);

      fireEvent.click(await screen.findByTestId("star-sync-pending-archive"));

      const note = await screen.findByTestId("star-sync-pending-renamed");
      expect(note).toHaveTextContent("a/old-name");
      expect(note).toHaveTextContent("Press Sync now");
    });

    it("says to connect GitHub first when starring without a connection", async () => {
      server = { ...server, last_sync_at: null, pending_local_only: ["a/one"] };
      vi.mocked(client.resolveLocalOnly).mockRejectedValue(
        new ApiError(409, "GitHub is not connected", "GITHUB_NOT_CONNECTED")
      );
      renderWithClient(<StarSyncSection />);

      fireEvent.click(await screen.findByTestId("star-sync-pending-star"));

      expect(await screen.findByRole("alert")).toHaveTextContent(
        translations.en.failure.githubNotConnected
      );
    });
  });

  // GitHub 上新加星、但名稱被本機另一個專案佔著：這一輪沒加入，只看計數會以為都加了
  it("tells the user to delete the old project when GitHub can no longer find it", async () => {
    syncReturns({
      ...NOTHING,
      added: 2,
      name_held_by_deleted: ["a/new"],
    });
    renderWithClient(<StarSyncSection />);

    fireEvent.click(await screen.findByTestId("star-sync-btn"));

    const deleted = await screen.findByTestId("star-sync-name-held-deleted");
    expect(deleted).toHaveTextContent("a/new");
    expect(deleted).toHaveTextContent("Permanently delete it in Settings → Archived");
    expect(screen.queryByTestId("star-sync-name-held-retry")).not.toBeInTheDocument();
    expect(screen.getByTestId("star-sync-result")).toHaveTextContent("2");
  });

  it("says the next sync tries again when the name is held for another reason", async () => {
    // 佔名的那一列可能是活著、只是改名也被擋著的 repo：不能叫人刪掉它
    syncReturns({ ...NOTHING, name_held: ["o/x"] });
    renderWithClient(<StarSyncSection />);

    fireEvent.click(await screen.findByTestId("star-sync-btn"));

    const retry = await screen.findByTestId("star-sync-name-held-retry");
    expect(retry).toHaveTextContent("o/x");
    expect(retry).toHaveTextContent("The next sync tries again");
    expect(retry).not.toHaveTextContent("delete");
    expect(screen.queryByTestId("star-sync-name-held-deleted")).not.toBeInTheDocument();
  });

  it("shows no held-name list when every starred repo was added", async () => {
    syncReturns({ ...NOTHING, added: 2 });
    renderWithClient(<StarSyncSection />);

    fireEvent.click(await screen.findByTestId("star-sync-btn"));

    await screen.findByTestId("star-sync-result");
    expect(screen.queryByTestId("star-sync-name-held")).not.toBeInTheDocument();
  });

  it("offers a way out of the first sync's pending list", async () => {
    // 只顯示清單而沒有動作，等於讓使用者看到問題卻無從處理
    syncReturns({
      ...NOTHING,
      pending_local_only: ["a/one"],
    });
    resolveSucceeds();
    renderWithClient(<StarSyncSection />);
    fireEvent.click(await screen.findByTestId("star-sync-btn"));

    fireEvent.click(await screen.findByTestId("star-sync-pending-star"));

    await waitFor(() => expect(client.resolveLocalOnly).toHaveBeenCalledWith("star", ["a/one"]));
  });

  it("drops the pending list once a pending-list action is done", async () => {
    // 清單從同步狀態讀：動作做完要重讀狀態，處理掉的才會從畫面上消失
    syncReturns({ ...NOTHING, pending_local_only: ["a/one"] });
    resolveSucceeds();
    renderWithClient(<StarSyncSection />);
    fireEvent.click(await screen.findByTestId("star-sync-btn"));

    fireEvent.click(await screen.findByTestId("star-sync-pending-star"));

    await waitFor(() => expect(client.resolveLocalOnly).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByTestId("star-sync-pending")).not.toBeInTheDocument());
  });

  it("refreshes the alert rule list after a sync and after a pending-list action", async () => {
    // 同步會封存或復原 repo，待決清單的「封存」會封存 repo：綁在上面的規則跟著消失或回來，
    // 而規則清單就在同一頁下方
    syncReturns({ ...NOTHING, pending_local_only: ["a/one"] });
    resolveSucceeds();
    const { qc } = renderWithClient(<StarSyncSection />);
    const rulesInvalidated = () => qc.getQueryState(queryKeys.alerts.rules())?.isInvalidated;

    qc.setQueryData(queryKeys.alerts.rules(), []);
    fireEvent.click(await screen.findByTestId("star-sync-btn"));
    await waitFor(() => expect(rulesInvalidated()).toBe(true));

    // 重新寫入會清掉 invalidated 旗標，才看得出第二次是待決清單的動作觸發的
    qc.setQueryData(queryKeys.alerts.rules(), []);
    fireEvent.click(await screen.findByTestId("star-sync-pending-archive"));
    await waitFor(() => expect(client.resolveLocalOnly).toHaveBeenCalledWith("archive", ["a/one"]));
    await waitFor(() => expect(rulesInvalidated()).toBe(true));
  });

  it.each([
    ["star", syncCopy.resolveStarFailed.notDone],
    ["archive", syncCopy.resolveArchiveFailed.notDone],
  ])(
    "says what did not go through when the pending list's %s button fails",
    async (action, message) => {
      syncReturns({ ...NOTHING, pending_local_only: ["a/one"] });
      vi.mocked(client.resolveLocalOnly).mockRejectedValue(new Error("sidecar down"));
      renderWithClient(<StarSyncSection />);
      fireEvent.click(await screen.findByTestId("star-sync-btn"));

      fireEvent.click(await screen.findByTestId(`star-sync-pending-${action}`));

      expect(await screen.findByRole("alert")).toHaveTextContent(message);
    }
  );

  it("drops a failed pending-list action when a later sync starts", async () => {
    syncReturns({ ...NOTHING, pending_local_only: ["a/one"] });
    vi.mocked(client.resolveLocalOnly).mockRejectedValue(new Error("sidecar down"));
    renderWithClient(<StarSyncSection />);
    fireEvent.click(await screen.findByTestId("star-sync-btn"));
    fireEvent.click(await screen.findByTestId("star-sync-pending-star"));
    await screen.findByRole("alert");

    syncReturns({ ...NOTHING, added: 1 });
    fireEvent.click(screen.getByTestId("star-sync-btn"));

    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
  });

  it("does not sync when Sync now is pressed before the screen shows a pending-list action running, and still reports that action's failure", async () => {
    syncReturns({ ...NOTHING, pending_local_only: ["a/one"] });
    let failResolve: (reason: Error) => void = () => {};
    vi.mocked(client.resolveLocalOnly).mockReturnValue(
      new Promise((_, reject) => {
        failResolve = reject;
      })
    );
    renderWithClient(<StarSyncSection />);
    fireEvent.click(await screen.findByTestId("star-sync-btn"));
    // 兩次點擊之間不等重新渲染：React Query 以 setTimeout(0) 才通知畫面，主執行緒忙的時候
    // 第二次點擊可能搶在前面，判斷「還在跑」不能靠渲染當下的 isPending
    fireEvent.click(await screen.findByTestId("star-sync-pending-star"));
    fireEvent.click(screen.getByTestId("star-sync-btn"));
    await waitFor(() => expect(client.resolveLocalOnly).toHaveBeenCalledTimes(1));
    expect(client.syncStars).toHaveBeenCalledTimes(1);
    failResolve(new Error("sidecar down"));

    expect(await screen.findByRole("alert")).toBeInTheDocument();
  });

  it("does not handle the pending list when it is pressed before the screen shows a sync running", async () => {
    syncReturnsOnce({ ...NOTHING, pending_local_only: ["a/one"] });
    renderWithClient(<StarSyncSection />);
    fireEvent.click(await screen.findByTestId("star-sync-btn"));
    const star = await screen.findByTestId("star-sync-pending-star");

    vi.mocked(client.syncStars).mockReturnValueOnce(new Promise(() => {}));
    // 兩次點擊之間不等重新渲染（同上）
    fireEvent.click(screen.getByTestId("star-sync-btn"));
    fireEvent.click(star);
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));

    expect(client.syncStars).toHaveBeenCalledTimes(2);
    expect(client.resolveLocalOnly).not.toHaveBeenCalled();
  });

  describe("after all data is reset", () => {
    // 重設會刪掉所有 repo：上一次同步的結果講的是已經不在的 repo，按「全部加到 GitHub」後端也找不到它們
    // 跟設定頁的重設一樣（DataManagementSection）：後端刪掉 repo、清掉星標同步存的清單，正在用的查詢重設（重讀），再發事件
    const resetAllData = (qc: QueryClient) =>
      act(() => {
        server = { ...server, pending_local_only: [], name_held: [], name_held_by_deleted: [] };
        void qc.resetQueries({ predicate: (query) => query.getObserversCount() > 0 });
        window.dispatchEvent(new Event(DATA_RESET_EVENT));
      });

    it("drops the last sync's counts and pending list", async () => {
      syncReturns({
        ...NOTHING,
        added: 5,
        pending_local_only: ["a/one"],
      });
      const { qc } = renderWithClient(<StarSyncSection />);
      fireEvent.click(await screen.findByTestId("star-sync-btn"));
      await screen.findByTestId("star-sync-pending");
      expect(screen.getByTestId("star-sync-result")).toHaveTextContent("5");

      resetAllData(qc);

      await waitFor(() => {
        expect(screen.queryByTestId("star-sync-pending")).not.toBeInTheDocument();
      });
      expect(screen.queryByTestId("star-sync-result")).not.toBeInTheDocument();
    });

    it("drops a failed pending-list action's message", async () => {
      syncReturns({ ...NOTHING, pending_local_only: ["a/one"] });
      vi.mocked(client.resolveLocalOnly).mockRejectedValue(new Error("sidecar down"));
      const { qc } = renderWithClient(<StarSyncSection />);
      fireEvent.click(await screen.findByTestId("star-sync-btn"));
      fireEvent.click(await screen.findByTestId("star-sync-pending-star"));
      await screen.findByRole("alert");

      resetAllData(qc);

      await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    });

    it("drops this page's sync failure even while a sync started before leaving the page is still running", async () => {
      // 離開設定頁時元件卸載，舊實例的同步還在 mutation cache 裡跑；回來的新實例只能看自己的請求
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      vi.mocked(client.syncStars).mockReturnValueOnce(new Promise(() => {}));
      const first = render(
        <QueryClientProvider client={qc}>
          <StarSyncSection />
        </QueryClientProvider>
      );
      fireEvent.click(await screen.findByTestId("star-sync-btn"));
      await waitFor(() => expect(client.syncStars).toHaveBeenCalledTimes(1));
      first.unmount();
      render(
        <QueryClientProvider client={qc}>
          <StarSyncSection />
        </QueryClientProvider>
      );
      vi.mocked(client.syncStars).mockRejectedValueOnce(new Error("sidecar down"));
      fireEvent.click(await screen.findByTestId("star-sync-btn"));
      await screen.findByRole("alert");

      resetAllData(qc);

      await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    });

    it("still shows a sync that was running when the data was reset", async () => {
      // 還在跑的不能 reset：之後它的結果（或失敗）就不會回到畫面
      let finishSync: () => void = () => {};
      vi.mocked(client.syncStars).mockReturnValue(
        new Promise((resolve) => {
          finishSync = () => resolve({ ...NOTHING, added: 3 });
        })
      );
      const { qc } = renderWithClient(<StarSyncSection />);
      fireEvent.click(await screen.findByTestId("star-sync-btn"));
      await waitFor(() => expect(client.syncStars).toHaveBeenCalledTimes(1));

      resetAllData(qc);
      finishSync();

      expect(await screen.findByTestId("star-sync-result")).toHaveTextContent("3");
    });

    it("still reports a pending-list action that was running, while dropping the pending list and the last sync's counts", async () => {
      syncReturns({ ...NOTHING, added: 5, pending_local_only: ["a/one"] });
      let failResolve: (reason: Error) => void = () => {};
      vi.mocked(client.resolveLocalOnly).mockReturnValue(
        new Promise((_, reject) => {
          failResolve = reject;
        })
      );
      const { qc } = renderWithClient(<StarSyncSection />);
      fireEvent.click(await screen.findByTestId("star-sync-btn"));
      fireEvent.click(await screen.findByTestId("star-sync-pending-star"));
      await waitFor(() => expect(client.resolveLocalOnly).toHaveBeenCalledTimes(1));

      resetAllData(qc);
      // 重設之後待決清單跟著同步狀態清空；清單動作還在跑，之後失敗照樣要說
      await waitFor(() => {
        expect(screen.queryByTestId("star-sync-pending")).not.toBeInTheDocument();
      });
      // 清單動作還在跑，不影響清掉已經結束的那次同步
      await waitFor(() => {
        expect(screen.queryByTestId("star-sync-result")).not.toBeInTheDocument();
      });
      failResolve(new Error("sidecar down"));

      expect(await screen.findByRole("alert")).toBeInTheDocument();
      expect(screen.queryByTestId("star-sync-pending")).not.toBeInTheDocument();
    });
  });

  it("does not claim it has never synced before the status arrives", async () => {
    vi.mocked(client.getSyncStatus).mockReturnValue(new Promise(() => {}));
    renderWithClient(<StarSyncSection />);

    await screen.findByTestId("star-sync-btn");
    expect(screen.queryByTestId("star-sync-stamp")).not.toBeInTheDocument();
  });

  it("surfaces a failed sync instead of leaving the button silent", async () => {
    vi.mocked(client.syncStars).mockRejectedValue(new Error("sidecar down"));
    renderWithClient(<StarSyncSection />);

    fireEvent.click(await screen.findByTestId("star-sync-btn"));

    expect(await screen.findByRole("alert")).toBeInTheDocument();
  });

  it("says the sync status could not be read instead of claiming it never synced", async () => {
    // 「尚未同步」與「讀不到」是兩件事：讀不到時說尚未同步，使用者會以為同步從沒跑過
    vi.mocked(client.getSyncStatus).mockRejectedValue(new Error("boom"));
    renderWithClient(<StarSyncSection />);

    expect(await screen.findByTestId("star-sync-status-error")).toHaveTextContent(
      "Couldn't load the sync status."
    );
    expect(screen.queryByTestId("star-sync-stamp")).not.toBeInTheDocument();
  });

  it("shows when it last synced once reading the status is retried", async () => {
    vi.mocked(client.getSyncStatus).mockRejectedValueOnce(new Error("boom"));
    renderWithClient(<StarSyncSection />);
    const error = await screen.findByTestId("star-sync-status-error");

    fireEvent.click(within(error).getByRole("button", { name: "Retry" }));

    expect(await screen.findByTestId("star-sync-stamp")).toHaveTextContent("Last synced");
    expect(screen.queryByTestId("star-sync-status-error")).not.toBeInTheDocument();
  });

  it("keeps when it last synced on screen and says the status was not updated when reading it again fails", async () => {
    const { qc } = renderWithClient(<StarSyncSection />);
    expect(await screen.findByTestId("star-sync-stamp")).toHaveTextContent("Last synced");

    vi.mocked(client.getSyncStatus).mockRejectedValue(new Error("boom"));
    void qc.invalidateQueries({ queryKey: queryKeys.repos.syncStatus() });

    expect(await screen.findByTestId("star-sync-status-error")).toHaveTextContent(
      "Couldn't update the sync status. Showing what was loaded earlier."
    );
    expect(screen.getByTestId("star-sync-stamp")).toHaveTextContent("Last synced");
  });

  it("does not claim it never synced while the status query is paused", async () => {
    onlineManager.setOnline(false);
    try {
      renderWithClient(<StarSyncSection />);
      // 等一拍：React Query 以 setTimeout(0) 才通知元件，馬上斷言「沒出現」會空過
      await act(() => new Promise((resolve) => setTimeout(resolve, 20)));

      expect(client.getSyncStatus).not.toHaveBeenCalled();
      expect(screen.queryByTestId("star-sync-stamp")).not.toBeInTheDocument();
    } finally {
      onlineManager.setOnline(true);
    }
  });
});

describe("StarSyncSection write failures", () => {
  // 同頁也掛著追蹤清單底下的查詢（已封存）：失敗後要整個追蹤清單一起重讀，不只同步狀態
  function ArchivedProbe() {
    useQuery({
      queryKey: queryKeys.repos.archived(),
      queryFn: () => client.getArchivedRepos(),
    });
    return null;
  }
  beforeEach(() => {
    vi.mocked(client.getArchivedRepos).mockResolvedValue({ repos: [] } as never);
  });
  const t = translations.en;
  const copy = t.settings.starSync;
  const withCause = (outcome: string, cause: string) =>
    interpolate(t.failure.withCause, { outcome, cause });

  it("says the sync did not go through, in the user's words, and reads the watchlist again", async () => {
    // GitHub 回錯誤或連不上時後端回 200＋skipped_reason，不算失敗。會走到失敗的例如本機限流（每分鐘 4 次）、500、
    // 連不上 sidecar，以及等太久而逾時（GitHub 太慢也會）
    vi.mocked(client.syncStars).mockRejectedValue(
      new ApiError(429, "Rate limit exceeded: 4 per 1 minute", "LOCAL_RATE_LIMIT")
    );
    renderWithClient(
      <>
        <StarSyncSection />
        <ArchivedProbe />
      </>
    );
    await waitFor(() => expect(client.getSyncStatus).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(client.getArchivedRepos).toHaveBeenCalledTimes(1));

    fireEvent.click(await screen.findByTestId("star-sync-btn"));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      withCause(copy.syncFailed.notDone, t.failure.tooManyRequests)
    );
    expect(screen.queryByText(/4 per 1 minute/)).toBeNull();
    // 同步可能已經做了一部分：追蹤清單（同步狀態、已封存都在 repos.all 底下）要重讀
    await waitFor(() => expect(client.getSyncStatus).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(client.getArchivedRepos).toHaveBeenCalledTimes(2));
  });

  it("says it is unclear whether the sync finished when there was no response, as a warning that keeps reading", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      vi.mocked(client.syncStars).mockRejectedValue(new ApiError(0, API_ERROR_MESSAGES.TIMED_OUT));
      renderWithClient(<StarSyncSection />);
      fireEvent.click(await screen.findByTestId("star-sync-btn"));

      const notice = await screen.findByRole("status");
      expect(notice).toHaveTextContent(copy.syncFailed.timedOut);
      expect(notice).toHaveClass("settings-error", "warning");
      expect(screen.queryByRole("alert")).toBeNull();
      await waitFor(() => expect(client.getSyncStatus).toHaveBeenCalledTimes(2));

      await act(async () => {
        await vi.advanceTimersByTimeAsync(BATCH_ADD_FOLLOWUP_INTERVAL_MS);
      });
      expect(client.getSyncStatus).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("says the pending-list action did not go through when it fails after a failed sync", async () => {
    // 背景同步列出的清單：同步按鈕失敗之後清單照樣在，可以接著處理。錯誤區要說最近那一次，不是先前的同步
    server = { ...server, last_sync_at: null, pending_local_only: ["a/one"] };
    vi.mocked(client.syncStars).mockRejectedValue(new ApiError(500, "boom"));
    vi.mocked(client.resolveLocalOnly).mockRejectedValue(new ApiError(500, "boom"));
    renderWithClient(<StarSyncSection />);

    fireEvent.click(await screen.findByTestId("star-sync-btn"));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      withCause(copy.syncFailed.notDone, t.failure.retry)
    );

    fireEvent.click(screen.getByTestId("star-sync-pending-archive"));
    await waitFor(() => expect(client.resolveLocalOnly).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        withCause(copy.resolveArchiveFailed.notDone, t.failure.retry)
      )
    );
  });

  it("keeps saying the sync failed while a pending-list action after it is still running", async () => {
    server = { ...server, last_sync_at: null, pending_local_only: ["a/one"] };
    vi.mocked(client.syncStars).mockRejectedValue(new ApiError(500, "boom"));
    vi.mocked(client.resolveLocalOnly).mockReturnValue(new Promise(() => {}));
    renderWithClient(<StarSyncSection />);

    fireEvent.click(await screen.findByTestId("star-sync-btn"));
    await screen.findByRole("alert");
    fireEvent.click(screen.getByTestId("star-sync-pending-archive"));
    await waitFor(() => expect(client.resolveLocalOnly).toHaveBeenCalledTimes(1));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(screen.getByRole("alert")).toHaveTextContent(
      withCause(copy.syncFailed.notDone, t.failure.retry)
    );
  });

  it("says archiving the pending ones did not go through, in the user's words", async () => {
    syncReturns({ ...NOTHING, pending_local_only: ["a/one"] });
    vi.mocked(client.resolveLocalOnly).mockRejectedValue(new ApiError(500, "boom"));
    renderWithClient(
      <>
        <StarSyncSection />
        <ArchivedProbe />
      </>
    );
    fireEvent.click(await screen.findByTestId("star-sync-btn"));

    await waitFor(() => expect(client.getSyncStatus).toHaveBeenCalledTimes(2));

    fireEvent.click(await screen.findByTestId("star-sync-pending-archive"));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      withCause(copy.resolveArchiveFailed.notDone, t.failure.retry)
    );
    // 清單動作可能做了一部分：追蹤清單（同步狀態、已封存）要重讀
    await waitFor(() => expect(client.getSyncStatus).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(client.getArchivedRepos).toHaveBeenCalledTimes(3));
  });
});

const TIMED_OUT = () => new ApiError(0, API_ERROR_MESSAGES.TIMED_OUT);
/** 讀完、畫面也跟上了（逾時之後的重讀在失敗時就送出） */
async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

describe("StarSyncSection: a sync that got no response", () => {
  it("stops saying it is unclear once reading again shows a sync has finished since pressing", async () => {
    // 伺服器後來做完了：上次同步時間換了，畫面已經是同步後的樣子
    vi.mocked(client.syncStars).mockImplementation(() => {
      server = { ...server, last_sync_at: "2026-08-16T03:00:00Z" };
      return Promise.reject(TIMED_OUT());
    });
    renderWithClient(<StarSyncSection />);
    await screen.findByTestId("star-sync-stamp");
    fireEvent.click(screen.getByTestId("star-sync-btn"));

    await waitFor(() => expect(client.getSyncStatus).toHaveBeenCalledTimes(2));
    await settle();
    expect(screen.queryByText(syncCopy.syncFailed.timedOut)).toBeNull();
  });

  it("stops saying it is unclear once a first sync with nothing to decide turns out done", async () => {
    // 首次同步沒有列出待決的（或 starred 清單被截斷而不列），做完就寫上時間：按下去時讀到的是「還沒同步過」
    server = { ...server, last_sync_at: null };
    vi.mocked(client.syncStars).mockImplementation(() => {
      server = { ...server, last_sync_at: "2026-08-16T03:00:00Z" };
      return Promise.reject(TIMED_OUT());
    });
    renderWithClient(<StarSyncSection />);
    await waitFor(() =>
      expect(screen.getByTestId("star-sync-stamp")).toHaveTextContent(syncCopy.never)
    );
    fireEvent.click(screen.getByTestId("star-sync-btn"));

    await waitFor(() => expect(client.getSyncStatus).toHaveBeenCalledTimes(2));
    await settle();
    expect(screen.queryByText(syncCopy.syncFailed.timedOut)).toBeNull();
  });

  it("keeps saying it is unclear while the last sync is still the one from before pressing", async () => {
    vi.mocked(client.syncStars).mockRejectedValue(TIMED_OUT());
    renderWithClient(<StarSyncSection />);
    await screen.findByTestId("star-sync-stamp");
    fireEvent.click(screen.getByTestId("star-sync-btn"));

    await waitFor(() => expect(client.getSyncStatus).toHaveBeenCalledTimes(2));
    await settle();
    expect(screen.getByRole("status")).toHaveTextContent(syncCopy.syncFailed.timedOut);
  });

  it("keeps saying it is unclear when the status had not been read before pressing", async () => {
    // 不知道按下去之前是哪一次，讀到什麼時間都分不出是不是這次之後的
    let firstRead!: (status: client.SyncStatus) => void;
    vi.mocked(client.getSyncStatus).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          firstRead = resolve;
        })
    );
    vi.mocked(client.syncStars).mockRejectedValue(TIMED_OUT());
    renderWithClient(<StarSyncSection />);
    fireEvent.click(screen.getByTestId("star-sync-btn"));
    await screen.findByText(syncCopy.syncFailed.timedOut);

    await act(async () => {
      firstRead({ ...server });
    });
    await screen.findByTestId("star-sync-stamp");
    await settle();
    expect(screen.getByRole("status")).toHaveTextContent(syncCopy.syncFailed.timedOut);
  });

  it("does not say it is unclear again once it has been settled", async () => {
    vi.mocked(client.syncStars).mockImplementation(() => {
      server = { ...server, last_sync_at: "2026-08-16T03:00:00Z" };
      return Promise.reject(TIMED_OUT());
    });
    const before = { ...server };
    const { qc } = renderWithClient(<StarSyncSection />);
    await screen.findByTestId("star-sync-stamp");
    fireEvent.click(screen.getByTestId("star-sync-btn"));
    await waitFor(() => expect(client.getSyncStatus).toHaveBeenCalledTimes(2));
    await settle();

    act(() => {
      qc.setQueryData(queryKeys.repos.syncStatus(), before);
    });
    await settle();
    expect(screen.queryByText(syncCopy.syncFailed.timedOut)).toBeNull();
  });

  it("keeps saying it is unclear when the sync record has been dropped meanwhile", async () => {
    // 檢查 GitHub 連線拿到 401 時後端會刪掉同步紀錄：上次同步時間變成沒有，不是有一輪同步做完了
    vi.mocked(client.syncStars).mockImplementation(() => {
      server = { ...server, last_sync_at: null };
      return Promise.reject(TIMED_OUT());
    });
    renderWithClient(<StarSyncSection />);
    await screen.findByTestId("star-sync-stamp");
    fireEvent.click(screen.getByTestId("star-sync-btn"));

    await waitFor(() => expect(client.getSyncStatus).toHaveBeenCalledTimes(2));
    await settle();
    expect(screen.getByRole("status")).toHaveTextContent(syncCopy.syncFailed.timedOut);
  });

  it("keeps saying the sync did not go through when a background sync finishes afterwards", async () => {
    // 之後的背景同步做完時，只收起逾時的「不確定」；伺服器回了錯誤的這一次，照樣說同步沒有完成
    vi.mocked(client.syncStars).mockImplementation(() => {
      server = { ...server, last_sync_at: "2026-08-16T03:00:00Z" };
      return Promise.reject(new ApiError(500, "boom"));
    });
    renderWithClient(<StarSyncSection />);
    await screen.findByTestId("star-sync-stamp");
    fireEvent.click(screen.getByTestId("star-sync-btn"));

    await waitFor(() => expect(client.getSyncStatus).toHaveBeenCalledTimes(2));
    await settle();
    expect(screen.getByRole("alert")).toHaveTextContent(syncCopy.syncFailed.notDone);
  });
});

describe("StarSyncSection: a pending-list action that got no response", () => {
  beforeEach(() => {
    server = { ...server, last_sync_at: null, pending_local_only: ["a/one", "b/two"] };
  });

  /** 伺服器後來做完了：跟後端一樣，清單處理完才記上首次同步完成 */
  function resolveFinishesAfterTimingOut() {
    vi.mocked(client.resolveLocalOnly).mockImplementation(() => {
      server = { ...server, pending_local_only: [], last_sync_at: "2026-08-16T02:00:00Z" };
      return Promise.reject(TIMED_OUT());
    });
  }

  it("stops saying it is unclear once the list is handled and the first sync is recorded as done", async () => {
    resolveFinishesAfterTimingOut();
    renderWithClient(<StarSyncSection />);
    fireEvent.click(await screen.findByTestId("star-sync-pending-archive"));

    await waitFor(() => expect(screen.queryByTestId("star-sync-pending")).toBeNull());
    await settle();
    expect(screen.queryByText(syncCopy.resolveArchiveFailed.timedOut)).toBeNull();
  });

  it("keeps saying it is unclear while names are left and the first sync is not recorded as done", async () => {
    vi.mocked(client.resolveLocalOnly).mockImplementation(() => {
      server = { ...server, pending_local_only: ["b/two"] };
      return Promise.reject(TIMED_OUT());
    });
    renderWithClient(<StarSyncSection />);
    fireEvent.click(await screen.findByTestId("star-sync-pending-archive"));

    await waitFor(() =>
      expect(within(screen.getByTestId("star-sync-pending")).queryByText("a/one")).toBeNull()
    );
    await settle();
    expect(screen.getByRole("status")).toHaveTextContent(syncCopy.resolveArchiveFailed.timedOut);
  });

  it("keeps saying it is unclear when the list is gone because the sync record was dropped", async () => {
    // 檢查 GitHub 連線拿到 401 時後端會刪掉同步紀錄，清單跟著沒了：處理完的話會記上首次同步完成
    vi.mocked(client.resolveLocalOnly).mockImplementation(() => {
      server = { ...server, pending_local_only: [] };
      return Promise.reject(TIMED_OUT());
    });
    renderWithClient(<StarSyncSection />);
    fireEvent.click(await screen.findByTestId("star-sync-pending-archive"));

    await waitFor(() => expect(screen.queryByTestId("star-sync-pending")).toBeNull());
    await settle();
    expect(screen.getByRole("status")).toHaveTextContent(syncCopy.resolveArchiveFailed.timedOut);
  });

  it("drops the last sync's counts once it turns out done, like an action that finished", async () => {
    // 清單動作做完，上一次同步的計數就過期了（例如封存數）：直接做完時也是這樣
    server = { ...server, last_sync_at: null };
    syncReturns({ ...NOTHING, added: 3, pending_local_only: ["a/one", "b/two"] });
    resolveFinishesAfterTimingOut();
    renderWithClient(<StarSyncSection />);
    fireEvent.click(await screen.findByTestId("star-sync-btn"));
    expect(await screen.findByTestId("star-sync-result")).toBeInTheDocument();

    fireEvent.click(await screen.findByTestId("star-sync-pending-archive"));

    await waitFor(() => expect(screen.queryByTestId("star-sync-pending")).toBeNull());
    await settle();
    expect(screen.queryByTestId("star-sync-result")).toBeNull();
    expect(screen.queryByText(syncCopy.resolveArchiveFailed.timedOut)).toBeNull();
  });

  it("does not bring back an earlier failed sync once it turns out done", async () => {
    // 直接做完時，先前同步的失敗也不再說：處理完清單之後那則講的已經過去了
    vi.mocked(client.syncStars).mockRejectedValue(new ApiError(500, "boom"));
    resolveFinishesAfterTimingOut();
    renderWithClient(<StarSyncSection />);
    fireEvent.click(await screen.findByTestId("star-sync-btn"));
    await screen.findByRole("alert");

    fireEvent.click(screen.getByTestId("star-sync-pending-archive"));

    await waitFor(() => expect(screen.queryByTestId("star-sync-pending")).toBeNull());
    await settle();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("does not say it is unclear again when the sync record is dropped later", async () => {
    resolveFinishesAfterTimingOut();
    const { qc } = renderWithClient(<StarSyncSection />);
    fireEvent.click(await screen.findByTestId("star-sync-pending-archive"));
    await waitFor(() => expect(screen.queryByTestId("star-sync-pending")).toBeNull());
    await settle();

    // 檢查 GitHub 連線拿到 401 時後端刪掉同步紀錄，上次同步時間（判斷清單動作後來做完了沒的依據）就沒了：已經收起來的
    // 「不確定」不能又跑出來。測的是還沒重新連結的時候（在 app 裡重新連結會把清單動作的結果清掉，本來就不會再出現）
    server = { ...server, last_sync_at: null, pending_local_only: [] };
    await act(async () => {
      await qc.invalidateQueries({ queryKey: queryKeys.repos.syncStatus() });
    });
    await waitFor(() =>
      expect(screen.getByTestId("star-sync-stamp")).toHaveTextContent(syncCopy.never)
    );
    expect(screen.queryByText(syncCopy.resolveArchiveFailed.timedOut)).toBeNull();
  });

  it.each([
    ["the sync record was dropped", null], // 例如檢查 GitHub 連線拿到 401
    ["a background sync finished", "2026-08-16T02:00:00Z"],
  ])(
    "keeps saying it did not go through when the names leave the list because %s",
    async (_why, last_sync_at) => {
      // 伺服器回了錯誤的這一次，照樣說沒有全部封存：自己收起來的只有「不確定」
      vi.mocked(client.resolveLocalOnly).mockImplementation(() => {
        server = { ...server, pending_local_only: [], last_sync_at };
        return Promise.reject(new ApiError(500, "boom"));
      });
      renderWithClient(<StarSyncSection />);
      fireEvent.click(await screen.findByTestId("star-sync-pending-archive"));

      await waitFor(() => expect(screen.queryByTestId("star-sync-pending")).toBeNull());
      await settle();
      expect(screen.getByRole("alert")).toHaveTextContent(syncCopy.resolveArchiveFailed.notDone);
    }
  );
});
