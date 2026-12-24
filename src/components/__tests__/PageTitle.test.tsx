/**
 * PageTitle 是焦點救援的最後一個落點（page）：頁面上的東西被移除、附近又沒有別的落點時，焦點落到頁首標題。
 * 換頁之後新頁的標題掛上時，焦點若掉了就接手（requestPageLanding）。
 */
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import { PageTitle } from "../PageTitle";
import { ConnectionError } from "../../pages/watchlist/ConnectionError";
import { focusRescueRef, requestPageLanding, takePendingPageLanding } from "../../lib/focusRescue";

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));
const toPage = focusRescueRef({ to: ["page"] });

describe("PageTitle", () => {
  it("is the page landing for elements removed from the page", async () => {
    function Page() {
      const [shown, setShown] = useState(true);
      return (
        <main>
          <PageTitle>Settings</PageTitle>
          {shown && (
            <div ref={toPage}>
              <button onClick={() => setShown(false)}>Dismiss</button>
            </div>
          )}
        </main>
      );
    }
    render(<Page />);
    const dismiss = screen.getByRole("button", { name: "Dismiss" });
    dismiss.focus();

    act(() => dismiss.click());
    await settle();

    expect(screen.getByRole("heading", { level: 1, name: "Settings" })).toHaveFocus();
  });

  it("hands focus to the new title when the page switches to another layout", async () => {
    // Dashboard 的載入中、空狀態與內容各有一個 h1，換分支時焦點若在舊的 h1 上，交給新的
    function Page({ ready }: { ready: boolean }) {
      return (
        <main>
          {ready ? (
            <section>
              <PageTitle>Dashboard</PageTitle>
            </section>
          ) : (
            <header>
              <PageTitle>Dashboard</PageTitle>
            </header>
          )}
        </main>
      );
    }
    const { rerender } = render(<Page ready={false} />);
    const loadingTitle = screen.getByRole("heading", { level: 1 });
    loadingTitle.focus();
    expect(loadingTitle).toHaveFocus();

    rerender(<Page ready />);
    await settle();

    const title = screen.getByRole("heading", { level: 1 });
    expect(title).not.toBe(loadingTitle);
    expect(title).toHaveFocus();
  });

  it("keeps the page-title test id", () => {
    render(<PageTitle>Trends</PageTitle>);

    expect(screen.getByTestId("page-title")).toHaveTextContent("Trends");
  });

  describe("after a page switch", () => {
    it("takes focus when it mounts and focus is on nothing", async () => {
      const focus = vi.spyOn(HTMLElement.prototype, "focus");
      requestPageLanding();

      render(<PageTitle>Trends</PageTitle>);
      await act(async () => {});

      const title = screen.getByRole("heading", { level: 1, name: "Trends" });
      expect(title).toHaveFocus();
      expect(focus.mock.contexts).toEqual([title]);
      // 不帶 preventScroll，讓瀏覽器把標題捲進畫面：資料引擎沒起來的那個畫面捲動過的話，
      // 恢復之後標題可能在頂部列底下（見 PageTitle）
      expect(focus.mock.calls).toEqual([[]]);
      focus.mockRestore();
    });

    it("takes focus left on the old page that Suspense hid", async () => {
      // 第一次造訪 lazy 頁：舊頁只是被藏起來，焦點還在被藏的按鈕上
      const oldPage = (hidden: boolean) => (
        <div style={hidden ? { display: "none" } : undefined}>
          <button>Compare</button>
        </div>
      );
      const { rerender } = render(oldPage(false));
      const button = screen.getByRole("button", { name: "Compare" });
      button.focus();
      rerender(oldPage(true));
      expect(button).toHaveFocus();
      requestPageLanding();

      render(<PageTitle>Compare</PageTitle>);
      await act(async () => {});

      expect(screen.getByRole("heading", { level: 1, name: "Compare" })).toHaveFocus();
    });

    it("leaves focus on a control that is still there and drops the request", async () => {
      // 用鍵盤按頂部導覽鈕換頁：鈕還在、焦點沒掉
      render(<button>Watchlist</button>);
      const navButton = screen.getByRole("button", { name: "Watchlist" });
      navButton.focus();
      requestPageLanding();

      render(<PageTitle>Watchlist</PageTitle>);
      await act(async () => {});

      expect(navButton).toHaveFocus();
      expect(takePendingPageLanding()).toBe(false);
    });

    it("does not take focus without a request", async () => {
      render(<PageTitle>Settings</PageTitle>);
      await act(async () => {});

      expect(document.body).toHaveFocus();
    });
  });

  describe("state between tests", () => {
    it("leaves focus on the retry button of a connection error when the test ends", () => {
      // 測試結束時整棵樹卸載，焦點還在重試鈕上：沒有東西可救，不能把「等標題掛上時接手」留給下一條測試。
      // focusRescue 會略過這種卸載，src/test/setup.ts 每條測試之後也會重設：兩邊都壞了，下一條才會紅
      render(<ConnectionError onRetry={() => {}} />);
      const retry = screen.getByRole("button", { name: "Retry Now" });
      retry.focus();

      expect(retry).toHaveFocus();
    });

    it("does not take focus for the connection error unmounted by the previous test", async () => {
      render(<PageTitle>Watchlist</PageTitle>);
      await act(async () => {});

      expect(document.body).toHaveFocus();
    });
  });
});
