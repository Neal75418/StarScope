/**
 * useGitHubConnection 接真的輪詢 hook：
 * - 取消之後不再輪詢，代碼的期限到了也不會再跳出過期；代碼回來之前就離開設定頁的話，不開瀏覽器也不輪詢
 * - 還在路上的狀態讀取晚到，不會蓋掉連結、中斷連結寫入的狀態
 * - 連上之後重讀剩餘配額；連結、中斷連結之後重讀星標同步的狀態，並通知清掉上一次同步的結果
 * 卡片怎麼顯示由 GitHubConnection 的測試守。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Mock } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { createElement } from "react";
import type { ReactNode } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createTestQueryClient, queryKeys } from "../../lib/react-query";
import type { DeviceCodeResponse, GitHubConnectionStatus } from "../../api/types";
import { GITHUB_CONNECTION_CHANGED_EVENT } from "../../constants/events";

vi.mock("../../api/client", () => ({
  getGitHubConnectionStatus: vi.fn(),
  initiateDeviceFlow: vi.fn(),
  disconnectGitHub: vi.fn(),
  pollAuthorization: vi.fn(),
}));
vi.mock("../../utils/url", () => ({
  safeOpenUrl: vi.fn(() => Promise.resolve()),
  isSafeUrl: () => true,
}));
vi.mock("../useOnlineStatus", () => ({ useOnlineStatus: () => true }));

import {
  disconnectGitHub,
  getGitHubConnectionStatus,
  initiateDeviceFlow,
  pollAuthorization,
} from "../../api/client";
import { safeOpenUrl } from "../../utils/url";
import { useGitHubConnection } from "../useGitHubConnection";

const DEVICE_CODE: DeviceCodeResponse = {
  device_code: "dc",
  user_code: "ABCD-1234",
  verification_uri: "https://github.com/login/device",
  expires_in: 900,
  interval: 5,
};

function renderConnection() {
  const client = createTestQueryClient();
  return {
    client,
    ...renderHook(() => useGitHubConnection(), {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client }, children),
      // 跟 app 一樣在 StrictMode 下跑（main.tsx）：掛載時多一次模擬卸載，「卡片還在不在」最後要是 true。
      // 用選項不用 wrapper 包 <StrictMode>：包在 wrapper 裡時 effect 只跑一次
      reactStrictMode: true,
    }),
  };
}

describe("useGitHubConnection", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetAllMocks();
    vi.mocked(getGitHubConnectionStatus).mockResolvedValue({ connected: false });
    vi.mocked(initiateDeviceFlow).mockResolvedValue(DEVICE_CODE);
    vi.mocked(pollAuthorization).mockResolvedValue({ status: "pending" });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("stops polling once cancelled and does not say the code expired later", async () => {
    const { result } = renderConnection();
    await act(async () => {
      await result.current.startDeviceFlow();
    });
    expect(result.current.flow.kind).toBe("awaiting_auth");

    act(() => result.current.cancelAuth());
    await act(async () => {
      await vi.advanceTimersByTimeAsync((DEVICE_CODE.expires_in + 60) * 1000);
    });

    expect(pollAuthorization).not.toHaveBeenCalled();
    expect(result.current.banner).toBeNull();
    expect(result.current.flow.kind).toBe("idle");
  });

  it("does not start polling when cancelled while the browser is still opening", async () => {
    // 代碼已經顯示、取消鈕可以按，瀏覽器還在開（等系統回應）：這時取消，之後不能開始輪詢、15 分鐘後也不說過期
    let browserOpened: () => void = () => undefined;
    vi.mocked(safeOpenUrl).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          browserOpened = resolve;
        })
    );
    const { result } = renderConnection();
    let started: Promise<void> = Promise.resolve();
    await act(async () => {
      started = result.current.startDeviceFlow();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.flow.kind).toBe("awaiting_auth");

    act(() => result.current.cancelAuth());
    await act(async () => {
      browserOpened();
      await started;
      await vi.advanceTimersByTimeAsync((DEVICE_CODE.expires_in + 60) * 1000);
    });

    expect(pollAuthorization).not.toHaveBeenCalled();
    expect(result.current.banner).toBeNull();
    expect(result.current.flow.kind).toBe("idle");
  });

  it("neither opens the browser nor polls when the card is gone before the code arrives", async () => {
    // 按了連結、代碼還沒回來就離開設定頁：代碼只顯示在這張卡片上，開瀏覽器、輪詢都用不到
    let codeArrives: (code: DeviceCodeResponse) => void = () => undefined;
    vi.mocked(initiateDeviceFlow).mockImplementationOnce(
      () =>
        new Promise<DeviceCodeResponse>((resolve) => {
          codeArrives = resolve;
        })
    );
    const { result, unmount } = renderConnection();
    let started: Promise<void> = Promise.resolve();
    act(() => {
      started = result.current.startDeviceFlow();
    });

    unmount();
    await act(async () => {
      codeArrives(DEVICE_CODE);
      await started;
      await vi.advanceTimersByTimeAsync((DEVICE_CODE.expires_in + 60) * 1000);
    });

    expect(safeOpenUrl).not.toHaveBeenCalled();
    expect(pollAuthorization).not.toHaveBeenCalled();
  });

  it("keeps polling while awaiting authorization", async () => {
    // 上面三條「沒有輪詢」的對照組：沒取消、沒離開的話，初始延遲之後就會輪詢。輪詢從來沒開始過的話，那三條也會過
    const { result } = renderConnection();
    await act(async () => {
      await result.current.startDeviceFlow();
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });

    expect(pollAuthorization).toHaveBeenCalled();
    expect(safeOpenUrl).toHaveBeenCalledWith(DEVICE_CODE.verification_uri);
    expect(result.current.flow.kind).toBe("awaiting_auth");
  });

  describe("a status read already on its way does not undo what connecting or disconnecting wrote", () => {
    // 診斷區塊每分鐘重讀、或按 ↻：寫入之前送出的那次讀取晚到的話，會把寫進去的蓋回去（直到下一次重讀）
    const CONNECTED: GitHubConnectionStatus = {
      connected: true,
      username: "someone",
      rate_limit_remaining: 4999,
      rate_limit_total: 5000,
    };
    function readStillOnItsWay() {
      let arrive!: (status: GitHubConnectionStatus) => void;
      vi.mocked(getGitHubConnectionStatus).mockReturnValueOnce(
        new Promise((resolve) => {
          arrive = resolve;
        })
      );
      return (status: GitHubConnectionStatus) => arrive(status);
    }

    it("after disconnecting", async () => {
      vi.mocked(getGitHubConnectionStatus).mockResolvedValue(CONNECTED);
      vi.mocked(disconnectGitHub).mockResolvedValue({ success: true, message: "ok" });
      const { result } = renderConnection();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(result.current.status?.connected).toBe(true);
      const arrive = readStillOnItsWay();
      act(() => {
        void result.current.refresh();
      });

      await act(async () => {
        await result.current.handleDisconnect();
      });
      await act(async () => {
        arrive(CONNECTED);
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(result.current.status).toBeNull();
    });

    it("after connecting", async () => {
      // 連上之後有兩道防線擋住晚到的讀取：寫入前先取消它、寫入後再重讀一次連線狀態（重讀預設也會取消還在路上的）。
      // 只少一道的話，這條照樣會過；中斷連結成功後不重讀連線狀態，少了「寫入前取消」由 after disconnecting 那條抓
      vi.mocked(pollAuthorization).mockResolvedValue({ status: "success", username: "someone" });
      const { result } = renderConnection();
      await act(async () => {
        await result.current.startDeviceFlow();
      });
      const arrive = readStillOnItsWay();
      act(() => {
        void result.current.refresh();
      });
      vi.mocked(getGitHubConnectionStatus).mockResolvedValue(CONNECTED);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      await act(async () => {
        arrive({ connected: false });
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(result.current.flow.kind).toBe("idle");
      expect(result.current.status?.connected).toBe(true);
    });
  });

  it("rereads the status after connecting: polling only says who connected, not the remaining quota", async () => {
    vi.mocked(pollAuthorization).mockResolvedValue({ status: "success", username: "someone" });
    const { result } = renderConnection();
    await act(async () => {
      await result.current.startDeviceFlow();
    });
    vi.mocked(getGitHubConnectionStatus).mockResolvedValue({
      connected: true,
      username: "someone",
      rate_limit_remaining: 4999,
      rate_limit_total: 5000,
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });

    expect(result.current.status?.rate_limit_remaining).toBe(4999);
  });

  describe("rereads the star sync status, which the backend cleared for the new connection", () => {
    // 連結、斷開時後端清掉了星標同步的紀錄與清單（換帳號不能沿用上一個帳號的）：同一頁的星標同步區塊要跟著重讀，
    // 否則上一個帳號的待決清單還留在畫面上
    const rereadsSyncStatus = (client: ReturnType<typeof createTestQueryClient>) =>
      vi.spyOn(client, "invalidateQueries");
    // 上一次同步的結果（計數、「請先連結」）存在 useStarSync 的 mutation 裡：靠這個事件清掉
    let announced: Mock<(event: Event) => void>;
    beforeEach(() => {
      announced = vi.fn<(event: Event) => void>();
      window.addEventListener(GITHUB_CONNECTION_CHANGED_EVENT, announced);
    });
    afterEach(() => {
      window.removeEventListener(GITHUB_CONNECTION_CHANGED_EVENT, announced);
    });

    it("after connecting", async () => {
      vi.mocked(pollAuthorization).mockResolvedValue({ status: "success", username: "someone" });
      const { result, client } = renderConnection();
      const invalidate = rereadsSyncStatus(client);
      await act(async () => {
        await result.current.startDeviceFlow();
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });

      expect(result.current.flow.kind).toBe("idle");
      expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.repos.syncStatus() });
      expect(announced).toHaveBeenCalled();
    });

    it.each([
      [
        "succeeds",
        () => vi.mocked(disconnectGitHub).mockResolvedValue({ success: true, message: "ok" }),
      ],
      // 逾時或失敗時伺服器可能已經斷開
      ["fails", () => vi.mocked(disconnectGitHub).mockRejectedValue(new Error("sidecar down"))],
    ])("after disconnecting, whether it %s", async (_label, arrange) => {
      arrange();
      const { result, client } = renderConnection();
      const invalidate = rereadsSyncStatus(client);

      await act(async () => {
        await result.current.handleDisconnect();
      });

      expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.repos.syncStatus() });
      expect(announced).toHaveBeenCalled();
    });
  });
});
