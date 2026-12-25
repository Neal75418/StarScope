/**
 * 設定頁的 GitHub 連結卡片接真的 hook：讀取狀態怎麼上畫面（第一次讀不到、斷線、讀到之後重讀失敗），
 * 開始連結、中斷連結失敗時說什麼、卡片停在哪裡。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { GitHubConnection } from "../GitHubConnection";
import { disconnectGitHub, getGitHubConnectionStatus, initiateDeviceFlow } from "../../api/client";
import { ApiError } from "../../api/types";
import type { DeviceCodeResponse, GitHubConnectionStatus } from "../../api/types";
import { API_ERROR_MESSAGES } from "../../constants/api";
import {
  createTestQueryClient,
  keepRefetchingAfterTimeout,
  queryKeys,
} from "../../lib/react-query";
import { interpolate } from "../../i18n";
import { translations } from "../../i18n/translations";

vi.mock("../../api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../api/client")>()),
  getGitHubConnectionStatus: vi.fn(),
  initiateDeviceFlow: vi.fn(),
  disconnectGitHub: vi.fn(),
  pollAuthorization: vi.fn(() => new Promise(() => {})),
}));
vi.mock("../../lib/react-query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/react-query")>()),
  keepRefetchingAfterTimeout: vi.fn(),
}));
vi.mock("../../utils/url", () => ({
  safeOpenUrl: vi.fn(() => Promise.resolve()),
  isSafeUrl: () => true,
}));
let mockLevel: "online" | "offline" | "sidecar-down" = "online";
vi.mock("../../contexts/AppStatusContext", () => ({
  useAppStatus: () => ({
    isOnline: true,
    level: mockLevel,
    showBanner: false,
    bannerMessage: null,
  }),
}));

const t = translations.en;
const copy = t.githubConnection;

const CONNECTED: GitHubConnectionStatus = {
  connected: true,
  username: "octocat",
  rate_limit_remaining: 4000,
  rate_limit_total: 5000,
};
const DEVICE_CODE: DeviceCodeResponse = {
  device_code: "dc",
  user_code: "ABCD-1234",
  verification_uri: "https://github.com/login/device",
  expires_in: 900,
  interval: 5,
};
const withCause = (outcome: string, cause: string) =>
  interpolate(t.failure.withCause, { outcome, cause });

function later<T>() {
  let resolve: (value: T) => void = () => {};
  let reject: (error: unknown) => void = () => {};
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function renderCard() {
  const client = createTestQueryClient();
  render(
    <QueryClientProvider client={client}>
      <GitHubConnection />
    </QueryClientProvider>
  );
  return client;
}

const connectedLine = () => screen.findByText("@octocat");

beforeEach(() => {
  vi.resetAllMocks();
  mockLevel = "online";
});
afterEach(() => {
  onlineManager.setOnline(true);
});

describe("GitHubConnection loading", () => {
  it("says the connection status could not be read and offers a retry, keeping both while retrying", async () => {
    const retry = later<GitHubConnectionStatus>();
    vi.mocked(getGitHubConnectionStatus)
      .mockRejectedValueOnce(new ApiError(500, "Internal server error"))
      .mockReturnValueOnce(retry.promise);
    renderCard();

    const error = await screen.findByTestId("github-status-load-error");
    expect(error).toHaveTextContent(withCause(copy.loadFailed, t.failure.retry));
    expect(screen.queryByText(/Internal server error|HTTP 500/)).toBeNull();

    fireEvent.click(within(error).getByRole("button", { name: "Retry" }));

    expect(await within(error).findByRole("button", { name: "Retrying…" })).toHaveAttribute(
      "aria-disabled",
      "true"
    );
    expect(screen.getByTestId("github-status-load-error")).toBe(error);
    expect(screen.queryByText(copy.checking)).toBeNull();
    await act(async () => {
      retry.resolve(CONNECTED);
    });
    expect(await connectedLine()).toBeInTheDocument();
    expect(screen.queryByTestId("github-status-load-error")).toBeNull();
  });

  it("says GitHub could not be reached, without offering to connect, when GitHub could not confirm the token", async () => {
    // 有 token、GitHub 那端逾時或回了錯誤時後端回 502：說是 GitHub 那端，不能顯示成未連線——按「連接 GitHub」會重跑一次 Device Flow
    const firstRetry = later<GitHubConnectionStatus>();
    const secondRetry = later<GitHubConnectionStatus>();
    vi.mocked(getGitHubConnectionStatus)
      .mockRejectedValueOnce(new ApiError(502, "Upstream service unreachable"))
      .mockReturnValueOnce(firstRetry.promise)
      .mockReturnValueOnce(secondRetry.promise);
    renderCard();

    const error = await screen.findByTestId("github-status-load-error");
    expect(error).toHaveTextContent(withCause(copy.loadFailed, t.failure.githubUnavailable));
    expect(screen.queryByRole("button", { name: copy.connect })).toBeNull();

    // 重試中 React Query 把 error 清掉了，原因還是說 GitHub 那端
    fireEvent.click(within(error).getByRole("button", { name: "Retry" }));
    await within(error).findByRole("button", { name: "Retrying…" });
    expect(error).toHaveTextContent(withCause(copy.loadFailed, t.failure.githubUnavailable));

    // 這次換成別的原因失敗：之後的重試說的是這一次的原因
    await act(async () => {
      firstRetry.reject(new ApiError(500, "Internal server error"));
    });
    await waitFor(() =>
      expect(screen.getByTestId("github-status-load-error")).toHaveTextContent(
        withCause(copy.loadFailed, t.failure.retry)
      )
    );
    fireEvent.click(
      within(screen.getByTestId("github-status-load-error")).getByRole("button", { name: "Retry" })
    );
    await screen.findByRole("button", { name: "Retrying…" });
    expect(screen.getByTestId("github-status-load-error")).toHaveTextContent(
      withCause(copy.loadFailed, t.failure.retry)
    );
    await act(async () => {
      secondRetry.resolve(CONNECTED);
    });
    expect(await connectedLine()).toBeInTheDocument();
  });

  it("keeps saying GitHub when the card comes back while the status is re-read", async () => {
    // 離開設定頁會卸載卡片；回來時查詢還在快取裡（正式版 gcTime 30 分鐘），新掛上的卡片第一次 render 就已經在重讀
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const reread = later<GitHubConnectionStatus>();
    vi.mocked(getGitHubConnectionStatus)
      .mockRejectedValueOnce(new ApiError(502, "Upstream service unreachable"))
      .mockReturnValueOnce(reread.promise);
    const card = () => (
      <QueryClientProvider client={client}>
        <GitHubConnection />
      </QueryClientProvider>
    );
    const first = render(card());
    expect(await screen.findByTestId("github-status-load-error")).toHaveTextContent(
      withCause(copy.loadFailed, t.failure.githubUnavailable)
    );
    first.unmount();

    render(card());

    await screen.findByRole("button", { name: "Retrying…" });
    expect(screen.getByTestId("github-status-load-error")).toHaveTextContent(
      withCause(copy.loadFailed, t.failure.githubUnavailable)
    );
    await act(async () => {
      reread.resolve(CONNECTED);
    });
    expect(await connectedLine()).toBeInTheDocument();
    client.clear();
  });

  it("says GitHub refused the check, without offering to connect, when GitHub answered 403", async () => {
    // 403 時授權不一定失效（短時間內請求太多；或同一個帳號多次驗證失敗，被 GitHub 暫時鎖住時連正確的 token 也是 403）：
    // 不能說成未連線
    vi.mocked(getGitHubConnectionStatus).mockRejectedValueOnce(
      new ApiError(502, "GitHub API error: Unexpected status: 403", "GITHUB_FORBIDDEN")
    );
    renderCard();

    expect(await screen.findByTestId("github-status-load-error")).toHaveTextContent(
      withCause(copy.loadFailed, copy.statusForbidden)
    );
    expect(screen.queryByRole("button", { name: copy.connect })).toBeNull();
  });

  it("says the stored token could not be read, without offering to connect, when the keyring is unreadable", async () => {
    // 讀不到 Keyring（被鎖住、沒有允許存取）不等於沒連結：重跑一次連結，存回 Keyring 時可能一樣失敗
    vi.mocked(getGitHubConnectionStatus).mockRejectedValueOnce(
      new ApiError(503, "GitHub token could not be read from the keyring", "TOKEN_UNREADABLE")
    );
    renderCard();

    expect(await screen.findByTestId("github-status-load-error")).toHaveTextContent(
      withCause(copy.loadFailed, t.failure.tokenUnreadable)
    );
    expect(screen.queryByRole("button", { name: copy.connect })).toBeNull();
    expect(screen.queryByRole("button", { name: copy.disconnect })).toBeNull();
  });

  it("says GitHub rejected the token but it could not be removed, offering neither connect nor disconnect", async () => {
    // GitHub 回 401、Keyring 裡的 token 卻刪不掉（被鎖住、沒有允許存取）：token 還在，卡片不能換成未連線。
    // 連結要存新 token、斷開要刪這一個，都碰同一個 Keyring：解鎖或允許存取之後重試，檢查會把它刪掉
    vi.mocked(getGitHubConnectionStatus).mockRejectedValueOnce(
      new ApiError(503, "GitHub token could not be removed from the keyring", "TOKEN_NOT_DELETED")
    );
    renderCard();

    expect(await screen.findByTestId("github-status-load-error")).toHaveTextContent(
      withCause(copy.loadFailed, copy.statusTokenNotDeleted)
    );
    expect(screen.queryByRole("button", { name: copy.connect })).toBeNull();
    expect(screen.queryByRole("button", { name: copy.disconnect })).toBeNull();
  });

  it("offers to disconnect when GitHub refuses the check, and shows the disconnected card once done", async () => {
    // 帳號被 GitHub 限制時一直是 403：重試沒有用，同一個帳號重新連結拿到的新 token 也被拒。斷開只刪本機的 token、
    // 不用連 GitHub，斷開之後才能改連其他帳號
    vi.mocked(getGitHubConnectionStatus).mockRejectedValue(
      new ApiError(502, "GitHub API error: Unexpected status: 403", "GITHUB_FORBIDDEN")
    );
    vi.mocked(disconnectGitHub).mockResolvedValueOnce({ success: true, message: "ok" });
    renderCard();
    await screen.findByTestId("github-status-load-error");
    expect(screen.getByText(copy.forbiddenWayOut)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: copy.disconnect }));

    expect(await screen.findByRole("button", { name: copy.connect })).toBeInTheDocument();
    expect(disconnectGitHub).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("github-status-load-error")).toBeNull();
  });

  it("does not offer to disconnect when GitHub could not be reached: connecting again needs GitHub too", async () => {
    vi.mocked(getGitHubConnectionStatus).mockRejectedValueOnce(
      new ApiError(502, "Upstream service unreachable")
    );
    renderCard();

    expect(await screen.findByTestId("github-status-load-error")).toHaveTextContent(
      withCause(copy.loadFailed, t.failure.githubUnavailable)
    );
    expect(screen.queryByRole("button", { name: copy.disconnect })).toBeNull();
    expect(screen.queryByText(copy.forbiddenWayOut)).toBeNull();
  });

  it("says the data engine is not responding even when the last answer was a 502", async () => {
    // 資料引擎沒回應是更根本的原因：先說它
    mockLevel = "sidecar-down";
    vi.mocked(getGitHubConnectionStatus).mockRejectedValueOnce(
      new ApiError(502, "Upstream service unreachable")
    );
    renderCard();

    expect(await screen.findByTestId("github-status-load-error")).toHaveTextContent(
      withCause(copy.loadFailed, t.status.sidecarDown)
    );
  });

  it("does not offer to disconnect while the data engine is not responding, even after a 403", async () => {
    // 斷開也要資料引擎：這時按了只會再失敗一次
    mockLevel = "sidecar-down";
    vi.mocked(getGitHubConnectionStatus).mockRejectedValueOnce(
      new ApiError(502, "GitHub API error: Unexpected status: 403", "GITHUB_FORBIDDEN")
    );
    renderCard();

    expect(await screen.findByTestId("github-status-load-error")).toHaveTextContent(
      withCause(copy.loadFailed, t.status.sidecarDown)
    );
    expect(screen.queryByRole("button", { name: copy.disconnect })).toBeNull();
  });

  it("says the data engine is not responding when that is why the status could not be read", async () => {
    mockLevel = "sidecar-down";
    vi.mocked(getGitHubConnectionStatus).mockRejectedValueOnce(new Error("boom"));
    renderCard();

    expect(await screen.findByTestId("github-status-load-error")).toHaveTextContent(
      withCause(copy.loadFailed, t.status.sidecarDown)
    );
  });

  it("keeps checking, not failing, while the first read waits for the connection", async () => {
    act(() => onlineManager.setOnline(false));
    vi.mocked(getGitHubConnectionStatus).mockResolvedValue(CONNECTED);
    renderCard();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(getGitHubConnectionStatus).not.toHaveBeenCalled();
    expect(screen.getByText(copy.checking)).toBeInTheDocument();
    expect(screen.queryByTestId("github-status-load-error")).toBeNull();
    act(() => onlineManager.setOnline(true));
    expect(await connectedLine()).toBeInTheDocument();
  });

  it("keeps the connected card and says it was not updated when a re-read fails, until a retry comes back", async () => {
    // 診斷區塊每分鐘共用這個查詢重讀：一次失敗不能把整張卡換成錯誤
    const retry = later<GitHubConnectionStatus>();
    vi.mocked(getGitHubConnectionStatus)
      .mockResolvedValueOnce(CONNECTED)
      .mockRejectedValueOnce(new Error("boom"))
      .mockReturnValueOnce(retry.promise);
    const client = renderCard();
    await connectedLine();

    await act(async () => {
      await client.refetchQueries({ queryKey: queryKeys.connection.status() });
    });

    const notice = await screen.findByTestId("github-status-refresh-failed");
    expect(notice).toHaveTextContent(copy.refreshFailed);
    expect(screen.getByText("@octocat")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: copy.disconnect })).toBeInTheDocument();
    expect(screen.queryByTestId("github-status-load-error")).toBeNull();
    fireEvent.click(within(notice).getByRole("button", { name: "Retry" }));
    expect(await within(notice).findByRole("button", { name: "Retrying…" })).toHaveAttribute(
      "aria-disabled",
      "true"
    );
    await act(async () => {
      retry.resolve(CONNECTED);
    });
    await waitFor(() => expect(screen.queryByTestId("github-status-refresh-failed")).toBeNull());
  });

  it("keeps the connected card while the refresh button re-reads", async () => {
    const reread = later<GitHubConnectionStatus>();
    vi.mocked(getGitHubConnectionStatus)
      .mockResolvedValueOnce(CONNECTED)
      .mockReturnValueOnce(reread.promise);
    renderCard();
    await connectedLine();

    fireEvent.click(screen.getByRole("button", { name: copy.refresh }));

    await waitFor(() => expect(getGitHubConnectionStatus).toHaveBeenCalledTimes(2));
    expect(screen.getByText("@octocat")).toBeInTheDocument();
    expect(screen.queryByText(copy.checking)).toBeNull();
    expect(screen.queryByTestId("github-status-refresh-failed")).toBeNull();
    // 重讀回來之前按鈕停著（refresh 等到讀完才 resolve）
    expect(screen.getByRole("button", { name: copy.refresh })).toHaveAttribute(
      "aria-disabled",
      "true"
    );
    await act(async () => {
      reread.resolve({ ...CONNECTED, rate_limit_remaining: 3999 });
    });
    expect(await screen.findByText(/3,999/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: copy.refresh })).toHaveAttribute(
      "aria-disabled",
      "false"
    );
  });
});

describe("GitHubConnection writes", () => {
  it("says connecting did not start and shows the connect button again, without the server's words", async () => {
    vi.mocked(getGitHubConnectionStatus).mockResolvedValue({ connected: false });
    // 後端把 GitHub 那端的失敗回成 502、不帶 code（見 sidecar 的 initiate_device_flow）
    vi.mocked(initiateDeviceFlow).mockRejectedValueOnce(
      new ApiError(502, "GitHub API error: Failed to initiate device flow: 403")
    );
    renderCard();
    fireEvent.click(await screen.findByRole("button", { name: copy.connect }));

    const banner = await screen.findByRole("alert");
    expect(banner).toHaveTextContent(
      withCause(copy.errors.startFailed, t.failure.githubUnavailable)
    );
    expect(screen.queryByText(/Failed to initiate/)).toBeNull();
    // 卡片回到未連線，可以再按一次連結
    expect(screen.getByRole("button", { name: copy.connect })).toBeInTheDocument();
  });

  it("says there is nowhere to keep the token when the computer has no credential store", async () => {
    vi.mocked(getGitHubConnectionStatus).mockResolvedValue({ connected: false });
    vi.mocked(initiateDeviceFlow).mockRejectedValueOnce(
      new ApiError(
        503,
        "No credential store is available to keep the GitHub token in",
        "TOKEN_STORE_MISSING"
      )
    );
    renderCard();
    fireEvent.click(await screen.findByRole("button", { name: copy.connect }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Didn't start connecting to GitHub. StarScope couldn't find a credential store on this computer"
    );
    // 沒有拿到代碼：不叫使用者去 GitHub 授權
    expect(screen.queryByText(copy.enterCode)).toBeNull();
  });

  it("says starting got no response when connecting timed out", async () => {
    vi.mocked(getGitHubConnectionStatus).mockResolvedValue({ connected: false });
    vi.mocked(initiateDeviceFlow).mockRejectedValueOnce(
      new ApiError(0, API_ERROR_MESSAGES.TIMED_OUT)
    );
    renderCard();
    fireEvent.click(await screen.findByRole("button", { name: copy.connect }));

    expect(await screen.findByRole("alert")).toHaveTextContent(copy.errors.startTimedOut);
  });

  it("clears the earlier failure when connecting again", async () => {
    vi.mocked(getGitHubConnectionStatus).mockResolvedValue({ connected: false });
    vi.mocked(initiateDeviceFlow)
      .mockRejectedValueOnce(new ApiError(500, "boom"))
      .mockReturnValueOnce(new Promise(() => {}));
    renderCard();
    fireEvent.click(await screen.findByRole("button", { name: copy.connect }));
    await screen.findByRole("alert");

    fireEvent.click(screen.getByRole("button", { name: copy.connect }));

    expect(await screen.findByText(copy.initiating)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the device code on screen while the shared status query re-reads", async () => {
    vi.mocked(getGitHubConnectionStatus).mockResolvedValue({ connected: false });
    vi.mocked(initiateDeviceFlow).mockResolvedValueOnce(DEVICE_CODE);
    const client = renderCard();
    fireEvent.click(await screen.findByRole("button", { name: copy.connect }));
    expect(await screen.findByText("ABCD-1234")).toBeInTheDocument();

    await act(async () => {
      await client.refetchQueries({ queryKey: queryKeys.connection.status() });
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(screen.getByText("ABCD-1234")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: copy.connect })).toBeNull();
  });

  it("says disconnecting did not happen, keeps the connected card and reads the status again", async () => {
    vi.mocked(getGitHubConnectionStatus).mockResolvedValue(CONNECTED);
    vi.mocked(disconnectGitHub).mockRejectedValueOnce(new ApiError(500, "Internal server error"));
    renderCard();
    await connectedLine();

    fireEvent.click(screen.getByRole("button", { name: copy.disconnect }));

    const banner = await screen.findByRole("alert");
    expect(banner).toHaveTextContent(withCause(copy.errors.disconnectFailed, t.failure.retry));
    expect(screen.queryByText(/Internal server error/)).toBeNull();
    expect(await connectedLine()).toBeInTheDocument();
    await waitFor(() => expect(getGitHubConnectionStatus).toHaveBeenCalledTimes(2));
    expect(keepRefetchingAfterTimeout).not.toHaveBeenCalled();
  });

  it("says disconnecting did not happen because the token could not be removed, and how to fix it", async () => {
    // Keyring 裡的 token 刪不掉：後端什麼都沒清，卡片留在已連線，說解鎖或允許存取之後再試
    vi.mocked(getGitHubConnectionStatus).mockResolvedValue(CONNECTED);
    vi.mocked(disconnectGitHub).mockRejectedValueOnce(
      new ApiError(503, "GitHub token could not be removed from the keyring", "TOKEN_NOT_DELETED")
    );
    renderCard();
    await connectedLine();

    fireEvent.click(screen.getByRole("button", { name: copy.disconnect }));

    const banner = await screen.findByRole("alert");
    expect(banner).toHaveTextContent(
      withCause(copy.errors.disconnectFailed, t.failure.tokenNotDeleted)
    );
    expect(await connectedLine()).toBeInTheDocument();
  });

  it("says it is unclear whether it disconnected when disconnecting got no response, as a warning", async () => {
    vi.mocked(getGitHubConnectionStatus).mockResolvedValue(CONNECTED);
    vi.mocked(disconnectGitHub).mockRejectedValueOnce(
      new ApiError(0, API_ERROR_MESSAGES.TIMED_OUT)
    );
    renderCard();
    await connectedLine();

    fireEvent.click(screen.getByRole("button", { name: copy.disconnect }));

    // 逾時不確定有沒有做完：用 warning（role=status），不用紅色的 alert
    const banner = await screen.findByRole("status");
    expect(banner).toHaveTextContent(copy.errors.disconnectTimedOut);
    expect(screen.queryByRole("alert")).toBeNull();
    await waitFor(() => expect(getGitHubConnectionStatus).toHaveBeenCalledTimes(2));
    // 之後幾分鐘定期重讀：伺服器可能晚一點才做完
    expect(keepRefetchingAfterTimeout).toHaveBeenCalledTimes(1);
  });

  describe("after disconnecting got no response", () => {
    const DISCONNECTED: GitHubConnectionStatus = { connected: false };
    beforeEach(() => {
      vi.mocked(disconnectGitHub).mockRejectedValueOnce(
        new ApiError(0, API_ERROR_MESSAGES.TIMED_OUT)
      );
    });

    it("stops saying it is unclear once reading again shows it disconnected", async () => {
      // 伺服器後來斷開了：卡片換成未連線，不確定的說明收起來
      vi.mocked(getGitHubConnectionStatus)
        .mockResolvedValueOnce(CONNECTED)
        .mockResolvedValue(DISCONNECTED);
      renderCard();
      await connectedLine();

      fireEvent.click(screen.getByRole("button", { name: copy.disconnect }));

      expect(await screen.findByRole("button", { name: copy.connect })).toBeInTheDocument();
      expect(screen.queryByText(copy.errors.disconnectTimedOut)).toBeNull();
    });

    it("keeps saying it is unclear while reading again still shows it connected", async () => {
      vi.mocked(getGitHubConnectionStatus).mockResolvedValue(CONNECTED);
      renderCard();
      await connectedLine();

      fireEvent.click(screen.getByRole("button", { name: copy.disconnect }));

      await waitFor(() => expect(getGitHubConnectionStatus).toHaveBeenCalledTimes(2));
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(screen.getByRole("status")).toHaveTextContent(copy.errors.disconnectTimedOut);
    });

    it("keeps saying it is unclear while the status still cannot be read", async () => {
      // GitHub 一直拒絕檢查時從說明旁的按鈕斷開：一次都沒讀到，不知道是不是斷開了
      vi.mocked(getGitHubConnectionStatus).mockRejectedValue(
        new ApiError(502, "GitHub API error: Unexpected status: 403", "GITHUB_FORBIDDEN")
      );
      renderCard();
      await screen.findByTestId("github-status-forbidden-way-out");

      fireEvent.click(screen.getByRole("button", { name: copy.disconnect }));

      await waitFor(() => expect(getGitHubConnectionStatus).toHaveBeenCalledTimes(2));
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(screen.getByRole("status")).toHaveTextContent(copy.errors.disconnectTimedOut);
    });

    it("does not say it is unclear again when it reads as connected later", async () => {
      // 「不確定有沒有中斷連線」收起來之後又讀到連著（例如在別處又連上了）：不能再冒出來，它講的是早就斷開的那一次
      vi.mocked(getGitHubConnectionStatus)
        .mockResolvedValueOnce(CONNECTED)
        .mockResolvedValueOnce(DISCONNECTED)
        .mockResolvedValue(CONNECTED);
      const client = renderCard();
      await connectedLine();
      fireEvent.click(screen.getByRole("button", { name: copy.disconnect }));
      await screen.findByRole("button", { name: copy.connect });

      await act(async () => {
        await client.refetchQueries({ queryKey: queryKeys.connection.status() });
      });
      expect(await connectedLine()).toBeInTheDocument();
      expect(screen.queryByText(copy.errors.disconnectTimedOut)).toBeNull();
    });
  });

  it("keeps saying disconnecting did not happen until it is dismissed, even once it reads as disconnected", async () => {
    // 讀到未連線時會自己收起來的只有逾時的「不確定」：伺服器回了錯誤的（這裡是 500），說明留給使用者關
    vi.mocked(getGitHubConnectionStatus)
      .mockResolvedValueOnce(CONNECTED)
      .mockResolvedValue({ connected: false });
    vi.mocked(disconnectGitHub).mockRejectedValueOnce(new ApiError(500, "Internal server error"));
    renderCard();
    await connectedLine();

    fireEvent.click(screen.getByRole("button", { name: copy.disconnect }));

    expect(await screen.findByRole("button", { name: copy.connect })).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(copy.errors.disconnectFailed);
  });

  it("says it is starting the connection while the device code is on its way", async () => {
    vi.mocked(getGitHubConnectionStatus).mockResolvedValue({ connected: false });
    vi.mocked(initiateDeviceFlow).mockReturnValueOnce(new Promise(() => {}));
    renderCard();

    fireEvent.click(await screen.findByRole("button", { name: copy.connect }));

    expect(await screen.findByText(copy.initiating)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: copy.connect })).toBeNull();
  });

  it("clears the earlier failure when disconnecting again", async () => {
    vi.mocked(getGitHubConnectionStatus).mockResolvedValue(CONNECTED);
    vi.mocked(disconnectGitHub)
      .mockRejectedValueOnce(new ApiError(500, "boom"))
      .mockReturnValueOnce(new Promise(() => {}));
    renderCard();
    await connectedLine();
    fireEvent.click(screen.getByRole("button", { name: copy.disconnect }));
    await screen.findByRole("alert");
    await connectedLine();

    fireEvent.click(screen.getByRole("button", { name: copy.disconnect }));

    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(disconnectGitHub).toHaveBeenCalledTimes(2);
  });

  it("does not offer disconnect again while disconnecting", async () => {
    vi.mocked(getGitHubConnectionStatus).mockResolvedValue(CONNECTED);
    vi.mocked(disconnectGitHub).mockReturnValueOnce(new Promise(() => {}));
    renderCard();
    await connectedLine();

    fireEvent.click(screen.getByRole("button", { name: copy.disconnect }));

    await waitFor(() => expect(screen.queryByRole("button", { name: copy.disconnect })).toBeNull());
    expect(disconnectGitHub).toHaveBeenCalledTimes(1);
  });

  it("shows the disconnected card once disconnecting succeeds", async () => {
    vi.mocked(getGitHubConnectionStatus).mockResolvedValue(CONNECTED);
    vi.mocked(disconnectGitHub).mockResolvedValueOnce({ success: true, message: "ok" });
    renderCard();
    await connectedLine();

    fireEvent.click(screen.getByRole("button", { name: copy.disconnect }));

    expect(await screen.findByRole("button", { name: copy.connect })).toBeInTheDocument();
    expect(screen.queryByText("@octocat")).toBeNull();
  });
});
