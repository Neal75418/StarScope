/**
 * 設定頁的 GitHub 連結卡片：Device Flow 輪詢的結果（授權失敗、過期、成功）怎麼上畫面。
 * 輪詢本身由 useDeviceFlowPolling 的測試守；這裡直接呼叫它交給卡片的 callback。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { GitHubConnection } from "../GitHubConnection";
import { getGitHubConnectionStatus, initiateDeviceFlow } from "../../api/client";
import type { DeviceCodeResponse, GitHubConnectionStatus } from "../../api/types";
import { createTestQueryClient } from "../../lib/react-query";
import { translations } from "../../i18n/translations";

vi.mock("../../api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../api/client")>()),
  getGitHubConnectionStatus: vi.fn(),
  initiateDeviceFlow: vi.fn(),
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

const copy = translations.en.githubConnection;
const DEVICE_CODE: DeviceCodeResponse = {
  device_code: "dc",
  user_code: "ABCD-1234",
  verification_uri: "https://github.com/login/device",
  expires_in: 900,
  interval: 5,
};

async function renderAwaitingAuth() {
  vi.mocked(getGitHubConnectionStatus).mockResolvedValue({ connected: false });
  vi.mocked(initiateDeviceFlow).mockResolvedValueOnce(DEVICE_CODE);
  render(
    <QueryClientProvider client={createTestQueryClient()}>
      <GitHubConnection />
    </QueryClientProvider>
  );
  fireEvent.click(await screen.findByRole("button", { name: copy.connect }));
  expect(await screen.findByText("ABCD-1234")).toBeInTheDocument();
}

beforeEach(() => {
  vi.resetAllMocks();
  polling.callbacks = null;
});

describe("GitHubConnection device flow results", () => {
  it.each([
    ["authorization failed", "onError", copy.errors.failed],
    ["the code expired", "onExpired", copy.errors.expired],
  ] as const)("says %s and shows the connect button again", async (_what, callback, message) => {
    await renderAwaitingAuth();

    act(() => polling.callbacks?.[callback]());

    expect(screen.getByRole("alert")).toHaveTextContent(message);
    expect(screen.getByRole("button", { name: copy.connect })).toBeInTheDocument();
    expect(screen.queryByText("ABCD-1234")).toBeNull();
  });

  it("shows the connect button again after cancelling", async () => {
    await renderAwaitingAuth();

    fireEvent.click(screen.getByRole("button", { name: copy.cancel }));

    expect(screen.getByRole("button", { name: copy.connect })).toBeInTheDocument();
    expect(screen.queryByText("ABCD-1234")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows the connected card once authorization succeeds", async () => {
    await renderAwaitingAuth();
    // 成功之後會再讀一次拿配額：讓它卡住，卡片要靠成功時寫進去的狀態顯示已連線
    vi.mocked(getGitHubConnectionStatus).mockReturnValue(new Promise(() => {}));

    await act(async () => {
      polling.callbacks?.onSuccess({ connected: true, username: "octocat" });
    });

    expect(await screen.findByText("@octocat")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: copy.connect })).toBeNull();
    expect(screen.queryByText("ABCD-1234")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
