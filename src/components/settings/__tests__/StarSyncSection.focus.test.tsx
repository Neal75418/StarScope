/**
 * Star 同步區塊裡「app 裡有、GitHub 上沒有 star」那一塊處理完被拿掉時，鍵盤焦點移到哪裡。API 換成假的後端
 * （同 StarSyncSection.test.tsx：存著最近一次同步留下的清單，畫面上的清單從同步狀態讀）。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StarSyncSection } from "../StarSyncSection";
import * as client from "../../../api/client";
import { queryKeys } from "../../../lib/react-query";

vi.mock("../../../api/client");

let server: client.SyncStatus;

function renderWithClient() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <StarSyncSection />
    </QueryClientProvider>
  );
  return qc;
}

const heading = () => screen.getByRole("heading", { level: 2, name: "GitHub Stars" });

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
    pending_local_only: ["a/one", "b/two"],
    name_held: [],
    name_held_by_deleted: [],
  };
  vi.mocked(client.getSyncStatus).mockImplementation(() => Promise.resolve({ ...server }));
  // 處理成功：後端把處理過的從清單拿掉
  vi.mocked(client.resolveLocalOnly).mockImplementation((_action, fullNames) => {
    server = {
      ...server,
      pending_local_only: server.pending_local_only.filter((n) => !fullNames.includes(n)),
    };
    return Promise.resolve({ handled: fullNames.length, not_found: [], not_on_github: [] });
  });
});

describe("StarSyncSection focus when the pending list goes away", () => {
  it.each([
    ["Star all on GitHub", "star-sync-pending-star"],
    ["Archive all", "star-sync-pending-archive"],
  ])("moves to the section heading once %s clears the list", async (_label, testId) => {
    const user = userEvent.setup();
    renderWithClient();

    (await screen.findByTestId(testId)).focus();
    await user.keyboard("{Enter}");

    await waitFor(() => expect(screen.queryByTestId("star-sync-pending")).not.toBeInTheDocument());
    await waitFor(() => expect(heading()).toHaveFocus());
    expect(client.resolveLocalOnly).toHaveBeenCalledTimes(1);
  });

  it("moves to the section heading when a background sync clears the list", async () => {
    const qc = renderWithClient();
    (await screen.findByTestId("star-sync-pending-star")).focus();

    server = { ...server, pending_local_only: [] };
    await act(() => qc.invalidateQueries({ queryKey: queryKeys.repos.syncStatus() }));

    await waitFor(() => expect(screen.queryByTestId("star-sync-pending")).not.toBeInTheDocument());
    await waitFor(() => expect(heading()).toHaveFocus());
  });
});
