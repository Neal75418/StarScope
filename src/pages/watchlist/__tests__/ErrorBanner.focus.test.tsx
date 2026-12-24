/**
 * 追蹤清單頁的錯誤橫幅不見（按 ×、或逾時的寫入稍後確認做完而自己清掉）時焦點在 × 上，鍵盤焦點移到哪裡。
 */
import { useState } from "react";
import { describe, it, expect } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { ErrorBannerSlot } from "../ErrorBanner";
import { PageTitle } from "../../../components/PageTitle";
import type { WatchlistNotice } from "../../../contexts/watchlistReducer";

const notice: WatchlistNotice = { message: "Could not remove o/a", tone: "error" };

let clearFromOutside: () => void = () => {};

function Page() {
  const [shown, setShown] = useState<WatchlistNotice | null>(notice);
  clearFromOutside = () => setShown(null);
  return (
    <main data-focus-region>
      <PageTitle>Watchlist</PageTitle>
      <ErrorBannerSlot notice={shown} onClear={() => setShown(null)} register={() => () => {}} />
      <button type="button">Remove o/a</button>
    </main>
  );
}

describe("Watchlist error banner focus after the banner goes away", () => {
  it("moves to the page title after × is pressed", async () => {
    // 焦點不移到清單裡的按鈕：那是某一張卡的動作
    const user = userEvent.setup();
    render(<Page />);
    screen.getByRole("button", { name: "Close" }).focus();

    await user.keyboard("{Enter}");

    await waitFor(() => expect(screen.getByRole("heading", { name: "Watchlist" })).toHaveFocus());
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("moves to the page title when the notice clears itself while × has focus", async () => {
    // 逾時的寫入稍後確認做完：說明由 context 清掉，不是使用者按的
    render(<Page />);
    screen.getByRole("button", { name: "Close" }).focus();

    act(() => clearFromOutside());

    await waitFor(() => expect(screen.getByRole("heading", { name: "Watchlist" })).toHaveFocus());
  });
});
