/**
 * DataManagementSection 元件的回歸測試。
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { DataManagementSection } from "../DataManagementSection";
import { createTestQueryClient, queryClient as appQueryClient } from "../../../lib/react-query";
import { STORAGE_KEYS } from "../../../constants/storage";
import { DATA_RESET_EVENT } from "../../../constants/events";
import * as apiClient from "../../../api/client";

vi.mock("../../../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../api/client")>();
  return {
    ...actual,
    clearCache: vi.fn(),
    resetAllData: vi.fn(),
  };
});

function renderSection(onToast = vi.fn()) {
  const client = createTestQueryClient();
  return {
    onToast,
    ...render(
      <QueryClientProvider client={client}>
        <DataManagementSection onToast={onToast} />
      </QueryClientProvider>
    ),
  };
}

/** 正式版的快取設定（staleTime、gcTime），只關掉重試：測試版 client 的 gcTime 0 會讓沒人看的查詢立刻被回收，驗不到重設怎麼處理它們 */
function createAppLikeQueryClient() {
  const defaults = appQueryClient.getDefaultOptions();
  return new QueryClient({
    defaultOptions: { ...defaults, queries: { ...defaults.queries, retry: false } },
  });
}

/** 不會自己讀的查詢，畫出它現在的資料（repo 卡片的預載值就是這種：有 initialData、enabled false） */
function CachedValue({ initialData }: { initialData?: string }) {
  const { data } = useQuery({
    queryKey: ["cached-value"],
    queryFn: () => Promise.resolve("read"),
    initialData,
    enabled: false,
  });
  return <p data-testid="cached-value">{data ?? "no data"}</p>;
}

/** 畫面上正在用的查詢：每讀一次說一聲 */
function LiveValue({ onRead }: { onRead: () => void }) {
  const { data } = useQuery({
    queryKey: ["live-value"],
    queryFn: () => {
      onRead();
      return Promise.resolve("read");
    },
  });
  return <p>{data}</p>;
}

async function confirmReset(user: ReturnType<typeof userEvent.setup>) {
  const section = screen.getByTestId("data-management-section");
  await user.click(within(section).getByRole("button", { name: /Reset All|重置所有/ }));
  const dialog = await screen.findByRole("alertdialog");
  await user.click(within(dialog).getByRole("button", { name: /Reset All Data|重置所有資料/ }));
  await waitFor(() => {
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });
}

describe("DataManagementSection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("marks Clear Cache unavailable while clearing, and a press does not clear again", async () => {
    const user = userEvent.setup();
    vi.mocked(apiClient.clearCache).mockReturnValue(new Promise(() => {}));
    renderSection();
    const section = screen.getByTestId("data-management-section");
    const button = within(section).getByRole("button", { name: /^(Clear Cache|清除快取)$/ });
    expect(button).toHaveAttribute("aria-disabled", "false");

    await user.click(button);
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).not.toBeDisabled();
    await user.click(button);

    expect(apiClient.clearCache).toHaveBeenCalledTimes(1);
  });

  it("reads what is on screen again after the cache is cleared, then says it was cleared", async () => {
    const user = userEvent.setup();
    const done: string[] = [];
    vi.mocked(apiClient.clearCache).mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      done.push("cleared");
      return { status: "ok" };
    });
    const onToast = vi.fn((message: string) => void done.push(message));
    render(
      <QueryClientProvider client={createTestQueryClient()}>
        <LiveValue onRead={() => done.push("read")} />
        <DataManagementSection onToast={onToast} />
      </QueryClientProvider>
    );
    await waitFor(() => expect(done).toEqual(["read"]));

    const button = screen.getByRole("button", { name: "Clear Cache" });
    await user.click(button);
    await waitFor(() => expect(button).toHaveAttribute("aria-disabled", "false"));

    // 清掉之前就重讀的話，讀到的還是舊的快取
    expect(done).toEqual(["read", "cleared", "read", "Cache cleared"]);
    expect(onToast).toHaveBeenCalledWith("Cache cleared", "success");
  });

  it("says the cache was not cleared when clearing fails, and it can be pressed again", async () => {
    const user = userEvent.setup();
    vi.mocked(apiClient.clearCache).mockRejectedValue(new Error("Server error"));
    const { onToast } = renderSection();
    const button = screen.getByRole("button", { name: "Clear Cache" });

    await user.click(button);
    await waitFor(() => expect(onToast).toHaveBeenCalled());
    expect(onToast.mock.calls).toEqual([["Failed to clear cache", "error"]]);

    await user.click(button);
    await waitFor(() => expect(apiClient.clearCache).toHaveBeenCalledTimes(2));
  });

  it("keeps reset confirm dialog open when reset fails", async () => {
    const user = userEvent.setup();
    vi.mocked(apiClient.resetAllData).mockRejectedValue(new Error("Server error"));
    const { onToast } = renderSection();

    const section = screen.getByTestId("data-management-section");
    await user.click(within(section).getByRole("button", { name: /Reset All|重置所有/ }));

    const dialog = await waitFor(() => screen.getByRole("alertdialog"));
    const confirmBtn = within(dialog).getByRole("button", { name: /Reset All Data|重置所有資料/ });

    await user.click(confirmBtn);

    // 確認框留著，讓人可以重試
    await waitFor(() => {
      expect(onToast).toHaveBeenCalledWith(expect.any(String), "error");
    });
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
  });

  it("closes reset confirm dialog on success", async () => {
    const user = userEvent.setup();
    vi.mocked(apiClient.resetAllData).mockResolvedValue({
      status: "ok",
      deleted_repos: 5,
    });
    const { onToast } = renderSection();

    const section = screen.getByTestId("data-management-section");
    await user.click(within(section).getByRole("button", { name: /Reset All|重置所有/ }));

    const dialog = await waitFor(() => screen.getByRole("alertdialog"));
    const confirmBtn = within(dialog).getByRole("button", { name: /Reset All Data|重置所有資料/ });

    await user.click(confirmBtn);

    await waitFor(() => {
      expect(onToast).toHaveBeenCalledWith(expect.any(String), "success");
    });
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("clears data-derived localStorage keys on reset success", async () => {
    const user = userEvent.setup();
    vi.mocked(apiClient.resetAllData).mockResolvedValue({
      status: "ok",
      deleted_repos: 5,
    });

    // 跟資料一起清掉的；其餘（主題、語言、檢視方式等）是使用者的偏好，要保留
    const dataDerived: string[] = [
      STORAGE_KEYS.COMPARE_REPOS,
      STORAGE_KEYS.NOTIFICATIONS_READ,
      STORAGE_KEYS.DISMISSED_RECS,
      STORAGE_KEYS.SEARCH_HISTORY,
      STORAGE_KEYS.RECENTLY_VIEWED,
      STORAGE_KEYS.SAVED_FILTERS,
      STORAGE_KEYS.WATCHLIST_SORT,
    ];
    const all: string[] = Object.values(STORAGE_KEYS);
    for (const key of all) localStorage.setItem(key, `saved ${key}`);

    renderSection();

    const section = screen.getByTestId("data-management-section");
    await user.click(within(section).getByRole("button", { name: /Reset All|重置所有/ }));
    const dialog = await waitFor(() => screen.getByRole("alertdialog"));
    const confirmBtn = within(dialog).getByRole("button", { name: /Reset All Data|重置所有資料/ });
    await user.click(confirmBtn);

    await waitFor(() => {
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    });

    expect(all.map((key) => [key, localStorage.getItem(key)])).toEqual(
      all.map((key) => [key, dataDerived.includes(key) ? null : `saved ${key}`])
    );
  });

  it("dispatches data-reset event on reset success", async () => {
    const user = userEvent.setup();
    vi.mocked(apiClient.resetAllData).mockResolvedValue({
      status: "ok",
      deleted_repos: 5,
    });

    const eventHandler = vi.fn();
    window.addEventListener(DATA_RESET_EVENT, eventHandler);

    renderSection();

    const section = screen.getByTestId("data-management-section");
    await user.click(within(section).getByRole("button", { name: /Reset All|重置所有/ }));
    const dialog = await waitFor(() => screen.getByRole("alertdialog"));
    const confirmBtn = within(dialog).getByRole("button", { name: /Reset All Data|重置所有資料/ });
    await user.click(confirmBtn);

    await waitFor(() => {
      expect(eventHandler).toHaveBeenCalledTimes(1);
    });

    window.removeEventListener(DATA_RESET_EVENT, eventHandler);
  });

  it("drops cached data nobody is showing, so it does not come back as it was first loaded", async () => {
    // repo id 會重用：重設後新加的 repo 拿到舊 id 時，不能看到舊 repo 的預載值
    const user = userEvent.setup();
    vi.mocked(apiClient.resetAllData).mockResolvedValue({ status: "reset", deleted_repos: 1 });
    const client = createAppLikeQueryClient();
    const before = render(
      <QueryClientProvider client={client}>
        <CachedValue initialData="before reset" />
      </QueryClientProvider>
    );
    expect(screen.getByTestId("cached-value")).toHaveTextContent("before reset");
    before.unmount();

    const section = render(
      <QueryClientProvider client={client}>
        <DataManagementSection onToast={vi.fn()} />
      </QueryClientProvider>
    );
    await confirmReset(user);
    section.unmount();

    render(
      <QueryClientProvider client={client}>
        <CachedValue initialData="after reset" />
      </QueryClientProvider>
    );
    expect(screen.getByTestId("cached-value")).toHaveTextContent("after reset");
    client.clear();
  });

  it("clears data on screen even when that query does not read again by itself", async () => {
    const user = userEvent.setup();
    vi.mocked(apiClient.resetAllData).mockResolvedValue({ status: "reset", deleted_repos: 1 });
    const client = createAppLikeQueryClient();
    render(
      <QueryClientProvider client={client}>
        <CachedValue />
        <DataManagementSection onToast={vi.fn()} />
      </QueryClientProvider>
    );
    act(() => {
      client.setQueryData(["cached-value"], "before reset");
    });
    expect(await screen.findByText("before reset")).toBeInTheDocument();

    await confirmReset(user);

    await waitFor(() => {
      expect(screen.getByTestId("cached-value")).toHaveTextContent("no data");
    });
    client.clear();
  });

  it("keeps counting a write that is still in progress", async () => {
    // useStarSync、ArchivedRepos 用 isMutating 判斷寫入還在不在跑：重設時清掉 mutation 快取的話，進行中的會被當成沒在跑而 reset
    const user = userEvent.setup();
    vi.mocked(apiClient.resetAllData).mockResolvedValue({ status: "reset", deleted_repos: 1 });
    const client = createAppLikeQueryClient();
    render(
      <QueryClientProvider client={client}>
        <DataManagementSection onToast={vi.fn()} />
      </QueryClientProvider>
    );
    void client
      .getMutationCache()
      .build(client, { mutationKey: ["in-progress"], mutationFn: () => new Promise(() => {}) })
      .execute(undefined);
    expect(client.isMutating({ mutationKey: ["in-progress"] })).toBe(1);

    await confirmReset(user);

    expect(client.isMutating({ mutationKey: ["in-progress"] })).toBe(1);
    client.clear();
  });
});
