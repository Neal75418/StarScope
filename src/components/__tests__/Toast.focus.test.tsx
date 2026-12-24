/**
 * 一則 toast 關掉（按 ×、自己到時間）時焦點在它裡面，鍵盤焦點移到哪裡；焦點停在 toast 上時整疊停不停倒數。
 * ToastProvider 與容器用真的。
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { ToastProvider, useToast, type ToastApi } from "../Toast";
import { PageTitle } from "../PageTitle";

let api: ToastApi;
function Capture() {
  api = useToast();
  return null;
}

function renderToasts(...messages: [type: "success" | "warning", message: string][]) {
  render(
    <ToastProvider>
      <main data-focus-region>
        <PageTitle>Dashboard</PageTitle>
        <Capture />
      </main>
    </ToastProvider>
  );
  act(() => {
    for (const [type, message] of messages) api[type](message);
  });
}

const toastNamed = (name: string) => screen.getByRole("group", { name });

/** 用鍵盤關掉那一則：聚焦它的 ×、按 Enter，等它消失 */
async function dismissWithKeyboard(name: string) {
  const user = userEvent.setup();
  const toast = toastNamed(name);
  within(toast).getByRole("button", { name: "Dismiss" }).focus();
  await user.keyboard("{Enter}");
  await waitFor(() => expect(toast).not.toBeInTheDocument());
}

describe("Toast focus after a toast goes away", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("moves to the next toast itself", async () => {
    // 焦點不移到下一則的 ×：按 Enter 會再關一則
    renderToasts(["success", "First"], ["success", "Second"], ["success", "Third"]);

    await dismissWithKeyboard("Second");

    await waitFor(() => expect(toastNamed("Third")).toHaveFocus());
  });

  it("moves to the previous toast when the last one goes away", async () => {
    renderToasts(["success", "First"], ["success", "Second"]);

    await dismissWithKeyboard("Second");

    await waitFor(() => expect(toastNamed("First")).toHaveFocus());
  });

  it("moves to the page title when no toast is left", async () => {
    renderToasts(["success", "Only"]);

    await dismissWithKeyboard("Only");

    await waitFor(() => expect(screen.getByRole("heading", { name: "Dashboard" })).toHaveFocus());
  });

  it("moves to the next toast when the focused one dismisses itself", async () => {
    // 看得到的焦點（:focus-visible）在某一則裡時整疊不倒數；視窗失去焦點（還看得到）時元素收到 focusout、恢復倒數，
    // 那一則到時間自己關掉時文件裡的焦點還在它的 × 上
    vi.useFakeTimers();
    renderToasts(["success", "Saved"], ["warning", "Still running"]);
    const dismiss = within(toastNamed("Saved")).getByRole("button", { name: "Dismiss" });
    dismiss.focus();
    fireEvent.focusOut(dismiss);

    act(() => {
      vi.advanceTimersByTime(4000);
    });
    await act(async () => {});

    expect(screen.queryByRole("group", { name: "Saved" })).toBeNull();
    expect(toastNamed("Still running")).toHaveFocus();
  });
});

describe("Toast countdown while focus is on a toast", () => {
  // jsdom 的 :focus-visible 只看有沒有焦點，分不出是滑鼠還是鍵盤帶來的：直接換成指定的結果，看整疊停不停。
  // 結果放在變數裡，測試中途可以改（只 spy 一次：再 spy 一次的話「原本的 matches」會是 spy 自己）
  let focusVisible = false;
  function stubFocusVisible(visible: boolean) {
    focusVisible = visible;
    const matches = Element.prototype.matches;
    vi.spyOn(Element.prototype, "matches").mockImplementation(function (
      this: Element,
      selector: string
    ) {
      return selector === ":focus-visible" ? focusVisible : matches.call(this, selector);
    });
  }

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("keeps counting down when the focus on it came from the mouse", () => {
    // 滑鼠按 × 之後救援把焦點移到鄰則、或點了提示的文字：畫面上看不出焦點在那裡
    vi.useFakeTimers();
    stubFocusVisible(false);
    renderToasts(["success", "Saved"]);
    act(() => toastNamed("Saved").focus());

    act(() => {
      vi.advanceTimersByTime(4000);
    });

    expect(screen.queryByRole("group", { name: "Saved" })).toBeNull();
  });

  it("stops counting down while the keyboard focus is on it", () => {
    vi.useFakeTimers();
    stubFocusVisible(true);
    renderToasts(["success", "Saved"]);
    act(() => toastNamed("Saved").focus());

    act(() => {
      vi.advanceTimersByTime(12_000);
    });

    expect(toastNamed("Saved")).toHaveFocus();
  });

  it("stops counting down once a key press makes the focus from the mouse visible", () => {
    // 焦點由滑鼠帶來、之後按了方向鍵：瀏覽器這時把它算成看得到的焦點、畫出外框，但不會再送 focus 事件
    vi.useFakeTimers();
    stubFocusVisible(false);
    renderToasts(["success", "Saved"]);
    act(() => toastNamed("Saved").focus());

    focusVisible = true;
    fireEvent.keyDown(toastNamed("Saved"), { key: "ArrowDown" });
    act(() => {
      vi.advanceTimersByTime(12_000);
    });

    expect(toastNamed("Saved")).toHaveFocus();
  });

  it("keeps counting down after a key press that leaves the focus from the mouse hidden", () => {
    // 點了提示的文字再按 ⌘C 複製：⌘、Ctrl、Alt 的組合鍵瀏覽器不算鍵盤操作，焦點還是看不到
    vi.useFakeTimers();
    stubFocusVisible(false);
    renderToasts(["success", "Saved"]);
    act(() => toastNamed("Saved").focus());

    fireEvent.keyDown(toastNamed("Saved"), { key: "c", metaKey: true });
    act(() => {
      vi.advanceTimersByTime(4000);
    });

    expect(screen.queryByRole("group", { name: "Saved" })).toBeNull();
  });
});
