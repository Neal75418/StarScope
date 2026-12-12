/**
 * 資料引擎一直沒有回應時整頁是說明與「立即重試」：按了之後連上，說明整個換成頁面。
 * 焦點在按鈕上時落到頁面的標題。這時頁面一定還沒載入過（連上過才會掛頁面）：說明先被 Suspense 藏起來、標題晚一點才掛上。
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
import { render, screen, act, cleanup, fireEvent } from "@testing-library/react";
import { App } from "../App";
import { queryClient } from "../lib/react-query";
import { STARTUP_GRACE_MS } from "../api/sidecarConnection";
import { logger } from "../utils/logger";

vi.mock("../i18n", async (importOriginal) => await importOriginal());
vi.mock("../api/sessionSecret", () => ({ getSessionSecret: async () => null }));

let sidecarUp = false;

beforeAll(async () => {
  // 模組先抓進來，lazy 的頁面在假計時器下也載得完；第一次 render 照樣會先 suspend
  await import("../pages/Dashboard");
}, 30_000);

beforeEach(() => {
  localStorage.clear(); // 預設落在 Dashboard
  sidecarUp = false;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      if (!sidecarUp) throw new TypeError("Load failed");
      const url = String(input);
      const data = url.endsWith("/health")
        ? { status: "ok", service: "starscope-engine", timestamp: "2026-09-26T00:00:00+00:00" }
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
  vi.useRealTimers();
  cleanup();
  queryClient.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("App focus after Retry now", () => {
  it("moves focus to the dashboard title when the dashboard loads for the first time", async () => {
    const warn = vi.spyOn(logger, "warn");
    vi.useFakeTimers();
    render(<App />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(STARTUP_GRACE_MS + 1_000);
    });
    const unavailable = screen.getByTestId("sidecar-unavailable");
    const retry = screen.getByRole("button", { name: /Retry now/i });
    retry.focus();
    expect(retry).toHaveFocus();

    sidecarUp = true;
    fireEvent.click(retry);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });

    expect(screen.queryByTestId("sidecar-unavailable")).toBeNull();
    // 說明先被藏起來、等頁面載完才移除
    expect(unavailable.style.display).toBe("none");
    const title = screen.getByTestId("page-title");
    expect(title).toHaveTextContent("Dashboard");
    expect(title).toHaveFocus();
    // 引擎沒回應的那段時間探測失敗會記 warn：只看焦點救援的
    expect(
      warn.mock.calls.filter(([message]) => String(message).includes("[focusRescue]"))
    ).toEqual([]);
  });
});
