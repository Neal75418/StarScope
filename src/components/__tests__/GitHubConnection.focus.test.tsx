/**
 * GitHub 連線區塊的卡片整張換掉（連接、取消、中斷連線、授權完成）或錯誤橫幅關掉時，鍵盤焦點落到哪裡。
 * 輪詢同 GitHubConnection.flow.test.tsx：直接呼叫 useDeviceFlowPolling 交給卡片的 callback。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import { GitHubConnection } from "../GitHubConnection";
import { disconnectGitHub, getGitHubConnectionStatus, initiateDeviceFlow } from "../../api/client";
import type { DeviceCodeResponse, GitHubConnectionStatus } from "../../api/types";
import { ApiError } from "../../api/types";
import { createTestQueryClient } from "../../lib/react-query";

vi.mock("../../api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../api/client")>()),
  getGitHubConnectionStatus: vi.fn(),
  initiateDeviceFlow: vi.fn(),
  disconnectGitHub: vi.fn(),
}));
vi.mock("../../utils/url", () => ({
  safeOpenUrl: vi.fn(() => Promise.resolve()),
  isSafeUrl: () => true,
}));
vi.mock("../../contexts/AppStatusContext", () => ({
  useAppStatus: () => ({ isOnline: true, level: "online", showBanner: false, bannerMessage: null }),
}));

interface PollingCallbacks {
  onSuccess: (status: GitHubConnectionStatus) => void;
  onError: () => void;
  onExpired: () => void;
}
const polling = vi.hoisted(() => ({ callbacks: null as PollingCallbacks | null }));
vi.mock("../../hooks/useDeviceFlowPolling", () => ({
  useDeviceFlowPolling: (options: PollingCallbacks) => {
    polling.callbacks = options;
    return { startPolling: vi.fn(), stopPolling: vi.fn(), resetInterval: vi.fn() };
  },
}));

const DEVICE_CODE: DeviceCodeResponse = {
  device_code: "dc",
  user_code: "ABCD-1234",
  verification_uri: "https://github.com/login/device",
  expires_in: 900,
  interval: 5,
};

type User = ReturnType<typeof userEvent.setup>;

function renderCard() {
  render(
    <QueryClientProvider client={createTestQueryClient()}>
      <GitHubConnection />
    </QueryClientProvider>
  );
}

/** 用鍵盤按一個按鈕：給它焦點再按 Enter */
async function press(user: User, button: HTMLElement) {
  button.focus();
  await user.keyboard("{Enter}");
}

const heading = () => screen.getByRole("heading", { level: 3, name: "GitHub Connection" });

async function renderAwaitingAuth(user: User) {
  vi.mocked(getGitHubConnectionStatus).mockResolvedValue({ connected: false });
  vi.mocked(initiateDeviceFlow).mockResolvedValueOnce(DEVICE_CODE);
  renderCard();
  await press(user, await screen.findByRole("button", { name: "Connect GitHub" }));
  await screen.findByText("ABCD-1234");
}

beforeEach(() => {
  vi.clearAllMocks();
  polling.callbacks = null;
});

describe("GitHubConnection focus when the card or banner goes away", () => {
  it("moves to the section heading once Connect GitHub is pressed", async () => {
    const user = userEvent.setup();
    await renderAwaitingAuth(user);

    await waitFor(() => expect(heading()).toHaveFocus());
    expect(initiateDeviceFlow).toHaveBeenCalledTimes(1);
  });

  it("moves to the section heading once the code is cancelled", async () => {
    const user = userEvent.setup();
    await renderAwaitingAuth(user);

    await press(user, screen.getByRole("button", { name: "Cancel" }));

    await waitFor(() => expect(heading()).toHaveFocus());
    expect(screen.queryByText("ABCD-1234")).not.toBeInTheDocument();
  });

  it("moves to the section heading once authorization succeeds while the code is shown", async () => {
    const user = userEvent.setup();
    await renderAwaitingAuth(user);
    screen.getByRole("button", { name: "Copy" }).focus();
    // 成功之後會再讀一次拿配額：讓它卡住，卡片靠成功時寫進去的狀態顯示已連線
    vi.mocked(getGitHubConnectionStatus).mockReturnValue(new Promise(() => {}));

    await act(async () => {
      polling.callbacks?.onSuccess({ connected: true, username: "octocat" });
    });

    expect(await screen.findByText("@octocat")).toBeInTheDocument();
    await waitFor(() => expect(heading()).toHaveFocus());
  });

  it("moves to the section heading once Disconnect is pressed", async () => {
    const user = userEvent.setup();
    vi.mocked(getGitHubConnectionStatus).mockResolvedValue({
      connected: true,
      username: "octocat",
    });
    vi.mocked(disconnectGitHub).mockImplementation(async () => {
      vi.mocked(getGitHubConnectionStatus).mockResolvedValue({ connected: false });
      return { success: true, message: "ok" };
    });
    renderCard();

    await press(user, await screen.findByRole("button", { name: "Disconnect" }));

    await waitFor(() => expect(heading()).toHaveFocus());
    expect(await screen.findByRole("button", { name: "Connect GitHub" })).toBeInTheDocument();
    expect(heading()).toHaveFocus();
    expect(disconnectGitHub).toHaveBeenCalledTimes(1);
  });

  it("moves to the section heading once Disconnect is pressed while GitHub refuses the check", async () => {
    const user = userEvent.setup();
    vi.mocked(getGitHubConnectionStatus).mockRejectedValue(
      new ApiError(502, "GitHub API error: Unexpected status: 403", "GITHUB_FORBIDDEN")
    );
    vi.mocked(disconnectGitHub).mockImplementation(async () => {
      vi.mocked(getGitHubConnectionStatus).mockResolvedValue({ connected: false });
      return { success: true, message: "ok" };
    });
    renderCard();
    const wayOut = await screen.findByTestId("github-status-forbidden-way-out");

    await press(user, wayOut.querySelector("button") as HTMLElement);

    await waitFor(() => expect(heading()).toHaveFocus());
    expect(await screen.findByRole("button", { name: "Connect GitHub" })).toBeInTheDocument();
    expect(disconnectGitHub).toHaveBeenCalledTimes(1);
  });

  it("moves to the section heading once the error banner is dismissed", async () => {
    const user = userEvent.setup();
    vi.mocked(getGitHubConnectionStatus).mockResolvedValue({ connected: false });
    vi.mocked(initiateDeviceFlow).mockRejectedValueOnce(new ApiError(500, "Internal server error"));
    renderCard();
    await press(user, await screen.findByRole("button", { name: "Connect GitHub" }));
    await screen.findByRole("alert");

    await press(user, screen.getByRole("button", { name: "Dismiss" }));

    await waitFor(() => expect(heading()).toHaveFocus());
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
