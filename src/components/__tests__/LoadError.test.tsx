/**
 * LoadError 的單元測試
 */

import { describe, it, expect, vi } from "vitest";
import { act, render, screen, fireEvent } from "@testing-library/react";
import { LoadError } from "../LoadError";

function renderLoadError(props: Partial<React.ComponentProps<typeof LoadError>> = {}) {
  const onRetry = vi.fn();
  const ui = (overrides: Partial<React.ComponentProps<typeof LoadError>> = {}) => (
    <LoadError
      message="Couldn't load the list."
      isRetrying={false}
      onRetry={onRetry}
      {...props}
      {...overrides}
    />
  );
  const view = render(ui());
  return {
    ...view,
    onRetry,
    rerenderWith: (overrides: Parameters<typeof ui>[0]) => view.rerender(ui(overrides)),
  };
}

describe("LoadError", () => {
  it("announces the message and offers a retry", () => {
    const { onRetry } = renderLoadError();

    // 只播報說明那句，重試鈕不算在訊息裡
    expect(screen.getByRole("alert")).toHaveTextContent(/^Couldn't load the list\.$/);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("uses its own style unless the place it is used in gives a layout", () => {
    renderLoadError({ testId: "probe" });

    expect(screen.getByTestId("probe")).toHaveClass("load-error");
  });

  it("carries the class and test id of the place it is used in", () => {
    renderLoadError({ className: "notification-load-error", testId: "probe" });

    expect(screen.getByTestId("probe")).toHaveClass("notification-load-error");
  });

  it("keeps the other label in the button, hidden, so the button keeps its width", () => {
    // 「Retrying…」比「Retry」寬：只放一種文字的話按下重試時按鈕變寬，窄的地方擠到下一行
    const { rerenderWith } = renderLoadError();
    const button = screen.getByRole("button", { name: "Retry" });
    const reserve = button.querySelector(".load-error-retry-reserve");

    expect(reserve).toHaveTextContent(/^Retrying…$/);
    expect(reserve).toHaveAttribute("aria-hidden", "true");

    rerenderWith({ isRetrying: true });
    expect(screen.getByRole("button", { name: "Retrying…" })).toBe(button);
    // 精確比對：「Retrying…」本身就含「Retry」
    expect(button.querySelector(".load-error-retry-reserve")).toHaveTextContent(/^Retry$/);
  });

  it("says a retry is running and ignores further presses until it settles", () => {
    const { onRetry } = renderLoadError({ isRetrying: true });
    const button = screen.getByRole("button", { name: "Retrying…" });

    expect(button).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(button);
    expect(onRetry).not.toHaveBeenCalled();
  });

  it("keeps the same button, and keyboard focus on it, while the retry runs", () => {
    // 換成 disabled 或把按鈕拿掉的話，焦點會離開它（掉到 body）
    const { rerenderWith } = renderLoadError();
    const button = screen.getByRole("button", { name: "Retry" });
    button.focus();

    rerenderWith({ isRetrying: true });

    expect(screen.getByRole("button", { name: "Retrying…" })).toBe(button);
    expect(button).toHaveFocus();
    expect(button).not.toBeDisabled();
  });

  describe("when there is no retry (the message asks to change the conditions)", () => {
    it("shows only the message", () => {
      renderLoadError({ onRetry: undefined });

      expect(screen.getByRole("alert")).toHaveTextContent(/^Couldn't load the list\.$/);
      expect(screen.queryByRole("button")).toBeNull();
    });

    it("moves focus to the message when the retry that had focus goes away", () => {
      // 例如重試的結果是搜尋條件不被接受：按鈕消失，焦點不能掉到 body
      const { rerenderWith } = renderLoadError();
      screen.getByRole("button", { name: "Retry" }).focus();

      rerenderWith({ onRetry: undefined });

      expect(screen.getByRole("alert")).toHaveFocus();
    });

    it("moves focus to the message when the retry was pressed without taking focus", () => {
      // webkit 點按鈕不會給它焦點：按下去之後焦點本來就在 body
      const { rerenderWith } = renderLoadError();
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      expect(document.body).toHaveFocus();
      rerenderWith({ isRetrying: true });

      rerenderWith({ onRetry: undefined, isRetrying: false });

      expect(screen.getByRole("alert")).toHaveFocus();
    });

    it("moves focus to the message when a later press on the retry that kept focus makes it go away", () => {
      // 鍵盤按重試，這次是別的原因失敗、按鈕留著，焦點也還在它上面；再按一次，這次的結果讓按鈕消失
      const { rerenderWith } = renderLoadError();
      screen.getByRole("button", { name: "Retry" }).focus();
      rerenderWith({ isRetrying: true });
      rerenderWith({ isRetrying: false });
      rerenderWith({ isRetrying: true });

      rerenderWith({ onRetry: undefined, isRetrying: false });

      expect(screen.getByRole("alert")).toHaveFocus();
    });

    it("does not take focus when the retry goes away later, after a press that already had its answer", () => {
      // webkit 用滑鼠按重試、這次是別的原因失敗、按鈕留著；之後沒有人按，按鈕自己消失
      //（例如資料引擎重新連上後自動再產生）：不把焦點搶到說明上
      const { rerenderWith } = renderLoadError();
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      rerenderWith({ isRetrying: true });
      rerenderWith({ isRetrying: false });

      rerenderWith({ onRetry: undefined });

      expect(document.body).toHaveFocus();
    });

    it("does not take focus when the retry goes away after focus left it for nothing in particular", () => {
      // 按過重試之後焦點移開、又點了空白處（焦點在 body）；之後按鈕自己消失
      const onRetry = vi.fn();
      const ui = (retry?: () => void) => (
        <>
          <input aria-label="Search" />
          <LoadError message="Couldn't load the list." isRetrying={false} onRetry={retry} />
        </>
      );
      const view = render(ui(onRetry));
      screen.getByRole("button", { name: "Retry" }).focus();
      screen.getByRole("textbox", { name: "Search" }).focus();
      screen.getByRole("textbox", { name: "Search" }).blur();
      expect(document.body).toHaveFocus();

      view.rerender(ui(undefined));

      expect(document.body).toHaveFocus();
    });

    it("still moves focus when the retry got a blur but kept focus", () => {
      // 例如整個視窗暫時失去焦點：頁面裡拿著焦點的還是這顆按鈕，重試的結果讓它消失時照樣把焦點移到說明
      const { rerenderWith } = renderLoadError();
      const retry = screen.getByRole("button", { name: "Retry" });
      retry.focus();
      fireEvent.blur(retry);
      expect(retry).toHaveFocus();
      rerenderWith({ isRetrying: true });

      rerenderWith({ onRetry: undefined, isRetrying: false });

      expect(screen.getByRole("alert")).toHaveFocus();
    });

    it("keeps the message focusable when a retry is offered again", () => {
      // 焦點移到說明之後同一個實例又能重試：說明拿不到焦點的話，瀏覽器會把焦點丟回 body
      const { rerenderWith } = renderLoadError();
      screen.getByRole("button", { name: "Retry" }).focus();
      rerenderWith({ onRetry: undefined });
      expect(screen.getByRole("alert")).toHaveFocus();

      rerenderWith({});

      expect(screen.getByRole("alert")).toHaveAttribute("tabindex", "-1");
    });

    it("leaves focus where it went in the meantime", () => {
      const onRetry = vi.fn();
      const ui = (retry?: () => void) => (
        <>
          <input aria-label="Search" />
          <LoadError message="Couldn't load the list." isRetrying={false} onRetry={retry} />
        </>
      );
      const view = render(ui(onRetry));
      screen.getByRole("button", { name: "Retry" }).focus();
      screen.getByRole("textbox", { name: "Search" }).focus();

      view.rerender(ui(undefined));

      expect(screen.getByRole("textbox", { name: "Search" })).toHaveFocus();
    });

    it("leaves focus where it went while a retry pressed without taking focus was running", () => {
      // webkit 用滑鼠按重試（焦點不在按鈕上、之後也不會有 blur），等結果時點進搜尋框；這次的結果讓按鈕消失
      const onRetry = vi.fn();
      const ui = (retry: (() => void) | undefined, isRetrying: boolean) => (
        <>
          <input aria-label="Search" />
          <LoadError message="Couldn't load the list." isRetrying={isRetrying} onRetry={retry} />
        </>
      );
      const view = render(ui(onRetry, false));
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      view.rerender(ui(onRetry, true));
      screen.getByRole("textbox", { name: "Search" }).focus();

      view.rerender(ui(undefined, false));

      expect(screen.getByRole("textbox", { name: "Search" })).toHaveFocus();
    });

    it("does not take focus the next time the retry goes away, once it was used", () => {
      // 按過重試，但按鈕消失時焦點已經在搜尋框，所以沒有移到說明。之後同一個實例又出現重試中的按鈕、再消失：
      // 這一次沒有人按過，不能把焦點移過去
      const onRetry = vi.fn();
      const ui = (retry: (() => void) | undefined, isRetrying: boolean) => (
        <>
          <input aria-label="Search" />
          <LoadError message="Couldn't load the list." isRetrying={isRetrying} onRetry={retry} />
        </>
      );
      const view = render(ui(onRetry, false));
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      view.rerender(ui(onRetry, true));
      screen.getByRole("textbox", { name: "Search" }).focus();
      view.rerender(ui(undefined, false));
      expect(screen.getByRole("textbox", { name: "Search" })).toHaveFocus();
      screen.getByRole("textbox", { name: "Search" }).blur();
      view.rerender(ui(onRetry, true));

      view.rerender(ui(undefined, false));

      expect(document.body).toHaveFocus();
    });

    it("moves focus to the message when the retry pressed while already retrying goes away", () => {
      // 重試中（例如自動再產生）用滑鼠按了按鈕：不會再送一次，但使用者等的就是這次的結果
      const { rerenderWith, onRetry } = renderLoadError({ isRetrying: true });
      fireEvent.click(screen.getByRole("button", { name: "Retrying…" }));
      expect(onRetry).not.toHaveBeenCalled();

      rerenderWith({ onRetry: undefined, isRetrying: false });

      expect(screen.getByRole("alert")).toHaveFocus();
    });

    it("does not scroll the page when it moves focus to the message", () => {
      // 焦點還在按鈕上就算剛用過（chromium 用滑鼠按也給按鈕焦點），使用者可能已經捲到別處
      const { rerenderWith } = renderLoadError();
      const focus = vi.spyOn(screen.getByRole("alert"), "focus");
      screen.getByRole("button", { name: "Retry" }).focus();

      rerenderWith({ onRetry: undefined });

      expect(focus.mock.calls).toEqual([[{ preventScroll: true }]]);
    });

    it("does not take focus when the retry was never used", () => {
      const { rerenderWith } = renderLoadError();

      rerenderWith({ onRetry: undefined });

      expect(document.body).toHaveFocus();
    });
  });

  describe("when it goes away while it has focus (the retry worked)", () => {
    // 被移除的元素拿著焦點時焦點會掉到 body：鍵盤與螢幕閱讀器的使用者失去位置。
    // 救援在 commit 之後的 microtask 才移，斷言前先等一拍
    const flush = () => act(async () => {});

    it("moves focus to the content that took its place", async () => {
      // 區塊的標題是落點時也一樣：先找附近可以 Tab 到的內容，沒有才把焦點移到標題
      const ui = (failed: boolean) => (
        <main data-focus-region>
          <section data-focus-region>
            <h2 tabIndex={-1} data-focus-landing>
              Releases
            </h2>
            {failed ? (
              <LoadError
                message="Couldn't load the releases."
                isRetrying={false}
                onRetry={vi.fn()}
              />
            ) : (
              <a href="#release">v1.0.0</a>
            )}
          </section>
          <button type="button">Next section</button>
        </main>
      );
      const view = render(ui(true));
      screen.getByRole("button", { name: "Retry" }).focus();

      view.rerender(ui(false));
      await flush();

      expect(screen.getByRole("link", { name: "v1.0.0" })).toHaveFocus();
    });

    it("moves focus to the content below once the notice goes away", async () => {
      const ui = (failed: boolean) => (
        <main data-focus-region>
          <section>
            {failed && (
              <LoadError
                message="Couldn't update the rules."
                isRetrying={false}
                onRetry={vi.fn()}
              />
            )}
            <ul>
              <li>
                <button type="button">Edit rule</button>
              </li>
            </ul>
          </section>
          <button type="button">Next section</button>
        </main>
      );
      const view = render(ui(true));
      screen.getByRole("button", { name: "Retry" }).focus();

      view.rerender(ui(false));
      await flush();

      expect(screen.getByRole("button", { name: "Edit rule" })).toHaveFocus();
    });

    it("moves focus the same way when it was on the message", async () => {
      // 重試鈕消失之後焦點移到了說明上：說明連同元件一起被換掉時也一樣
      const ui = (failed: boolean) => (
        <main data-focus-region>
          <section>
            {failed ? (
              <LoadError message="Couldn't load the releases." isRetrying={false} />
            ) : (
              <a href="#release">v1.0.0</a>
            )}
          </section>
        </main>
      );
      const view = render(ui(true));
      screen.getByRole("alert").focus();

      view.rerender(ui(false));
      await flush();

      expect(screen.getByRole("link", { name: "v1.0.0" })).toHaveFocus();
    });

    it("stays in the same card when nothing after it in the card can take focus", async () => {
      // 換上的圖表不當落點：焦點不跳到下一張卡片（可能在畫面外），移到同一張卡片前面的控制項
      const ui = (failed: boolean) => (
        <main data-focus-region>
          <div>
            <button type="button">7d</button>
            {failed ? (
              <LoadError message="Couldn't load the chart." isRetrying={false} onRetry={vi.fn()} />
            ) : (
              <div>Chart</div>
            )}
          </div>
          <div>
            <button type="button">Next card</button>
          </div>
        </main>
      );
      const view = render(ui(true));
      screen.getByRole("button", { name: "Retry" }).focus();

      view.rerender(ui(false));
      await flush();

      expect(screen.getByRole("button", { name: "7d" })).toHaveFocus();
    });

    it("falls back to the section's heading when nothing in the section can take focus", async () => {
      const ui = (failed: boolean) => (
        <main data-focus-region>
          <section data-focus-region>
            <h2 tabIndex={-1} data-focus-landing>
              Archived
            </h2>
            {failed ? (
              <LoadError message="Couldn't load the list." isRetrying={false} onRetry={vi.fn()} />
            ) : (
              <p>Nothing archived.</p>
            )}
          </section>
          <button type="button">Next section</button>
        </main>
      );
      const view = render(ui(true));
      screen.getByRole("button", { name: "Retry" }).focus();

      view.rerender(ui(false));
      await flush();

      expect(screen.getByRole("heading", { name: "Archived" })).toHaveFocus();
    });

    it("does not take focus when the retry was pressed without taking focus", async () => {
      // webkit 用滑鼠按重試時焦點本來就在 body：使用者沒有失去鍵盤位置，不用把焦點移到內容上
      const ui = (failed: boolean) => (
        <main data-focus-region>
          <section>
            {failed ? (
              <LoadError
                message="Couldn't load the releases."
                isRetrying={false}
                onRetry={vi.fn()}
              />
            ) : (
              <a href="#release">v1.0.0</a>
            )}
          </section>
        </main>
      );
      const view = render(ui(true));
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      expect(document.body).toHaveFocus();

      view.rerender(ui(false));
      await flush();

      expect(document.body).toHaveFocus();
    });
  });
});
