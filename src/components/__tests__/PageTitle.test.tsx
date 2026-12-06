/**
 * PageTitle 是焦點救援的最後一個落點（page）：頁面上的東西被移除、附近又沒有別的落點時，焦點落到頁首標題。
 */
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { act, render, screen } from "@testing-library/react";
import { PageTitle } from "../PageTitle";
import { focusRescueRef } from "../../lib/focusRescue";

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
});
