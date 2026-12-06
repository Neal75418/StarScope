/**
 * 換到已經載入過的別頁時，舊頁連同拿著焦點的列一起被移除：main 是最外層的焦點區塊，區塊落點是新頁的頁首標題。
 * fireEvent.click 不移動焦點，焦點還在舊頁的列上（點擊時焦點沒有移動的換頁）。真的滑鼠點導覽時，
 * 焦點會先移到導覽鈕（Chromium）或 body（macOS 的 WebKit），不會走到這條路。
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { App } from "../App";
import { queryClient } from "../lib/react-query";
import type { CategoryTreeNode } from "../api/client";

vi.mock("../i18n", async (importOriginal) => await importOriginal());
vi.mock("../api/sessionSecret", () => ({ getSessionSecret: async () => null }));

const CATEGORY: CategoryTreeNode = {
  id: 1,
  name: "Frontend",
  description: null,
  icon: null,
  color: null,
  sort_order: 1,
  repo_count: 0,
  children: [],
};

beforeAll(async () => {
  // 載入整頁可能超過 vitest 預設 10 秒的 hook 時限
  await import("../pages/Dashboard");
  await import("../pages/Watchlist");
}, 30_000);

beforeEach(() => {
  localStorage.clear(); // 預設落在 Dashboard
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const data = url.endsWith("/health")
        ? { status: "ok", service: "starscope-engine", timestamp: "2026-09-26T00:00:00+00:00" }
        : url.includes("/categories/tree")
          ? { tree: [CATEGORY], total: 1 }
          : url.includes("/repos")
            ? { repos: [], total: 0 }
            : url.includes("/early-signals/?")
              ? { signals: [], total: 0 }
              : [];
      return {
        ok: true,
        status: 200,
        json: async () => ({ success: true, data, message: "" }),
      } as Response;
    })
  );
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.unstubAllGlobals();
});

describe("App focus when switching to another page", () => {
  it("moves focus from a row on the old page to the new page's title", async () => {
    render(<App />);
    await screen.findByText("Overview of your tracked repositories", {}, { timeout: 5_000 });
    // 兩頁都先掛過一次：第一次造訪時 lazy 的頁面還要等，那是另一條路
    fireEvent.click(screen.getByTestId("nav-watchlist"));
    await screen.findByTestId("category-delete-btn", {}, { timeout: 5_000 });
    fireEvent.click(screen.getByTestId("nav-dashboard"));
    await screen.findByText("Overview of your tracked repositories", {}, { timeout: 5_000 });
    fireEvent.click(screen.getByTestId("nav-watchlist"));
    const deleteButton = await screen.findByTestId("category-delete-btn", {}, { timeout: 5_000 });
    deleteButton.focus();
    expect(deleteButton).toHaveFocus();

    fireEvent.click(screen.getByTestId("nav-dashboard"));

    await waitFor(() => {
      const title = screen.getByTestId("page-title");
      expect(title).toHaveTextContent("Dashboard");
      expect(title).toHaveFocus();
    });
  }, 20_000);
});
