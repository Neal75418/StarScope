/**
 * 擋掉 Enter／Space 按住不放時的自動重複：判斷「是不是重複」、是重複時擋什麼，以及自訂 handler 怎麼查同一個判斷。
 * 監聽器由 src/test/setup.ts 掛在 document 上（跟 main.tsx 同一個入口），每條之間由它的 afterEach 清掉狀態。
 *
 * 按住的效果用 user-event 送（同一次 keyboard 呼叫裡按住，第二下起帶 repeat）；只看判斷結果、或要控時間的，
 * 直接 dispatch KeyboardEvent：jsdom 的 timeStamp 跟著 Date.now() 走，user-event 在假時間下會卡住。
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { userEvent } from "@testing-library/user-event";
import { installRepeatKeyGuard, isHeldRepeat, protectRescueLanding } from "../repeatKeyGuard";

/** 寫死、不從模組匯入：時限改了，這裡的前後兩條要有一條紅 */
const HELD_WINDOW_MS = 2500;
/** 同上：焦點救援的落點不吃 Enter／Space 的時間 */
const LANDING_GUARD_MS = 500;

const ENTER = { key: "Enter", code: "Enter" };
const SPACE = { key: " ", code: "Space" };

function mount(html: string) {
  document.body.innerHTML = html;
}

function byId(id: string): HTMLElement {
  return document.getElementById(id) as HTMLElement;
}

function dispatchKey(target: EventTarget, type: "keydown" | "keyup", init: KeyboardEventInit) {
  const event = new KeyboardEvent(type, { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

const down = (target: EventTarget, init: KeyboardEventInit) => dispatchKey(target, "keydown", init);
const up = (target: EventTarget, init: KeyboardEventInit) => dispatchKey(target, "keyup", init);

function countClicks(id: string) {
  const onClick = vi.fn();
  byId(id).addEventListener("click", onClick);
  return onClick;
}

afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe("holding a key", () => {
  it("one press of Enter presses the button once", async () => {
    const user = userEvent.setup();
    mount('<button id="a">a</button>');
    const clicks = countClicks("a");
    byId("a").focus();

    await user.keyboard("{Enter}");

    expect(clicks).toHaveBeenCalledTimes(1);
  });

  it("holding Enter on a button presses it once", async () => {
    const user = userEvent.setup();
    mount('<button id="a">a</button>');
    const clicks = countClicks("a");
    byId("a").focus();

    await user.keyboard("{Enter>5/}");

    expect(clicks).toHaveBeenCalledTimes(1);
  });

  it("holding Enter in a form field submits the form once", async () => {
    const user = userEvent.setup();
    mount('<form id="f"><input id="i"></form>');
    const onSubmit = vi.fn((e: Event) => e.preventDefault());
    byId("f").addEventListener("submit", onSubmit);
    byId("i").focus();

    await user.keyboard("{Enter>5/}");

    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it("holding Enter in a textarea keeps adding new lines", async () => {
    // 按住連續換行是使用者要的
    const user = userEvent.setup();
    mount('<textarea id="t"></textarea>');
    const textarea = byId("t") as HTMLTextAreaElement;
    textarea.focus();

    await user.keyboard("{Enter>4/}");

    expect(textarea.value).toBe("\n\n\n\n");
  });

  it("holding Enter does not press the button the focus moves to", async () => {
    // a 的 click 把焦點移到 b，a 會 blur：元素的 blur 不能清掉判斷，否則下一個重複就按到 b
    const user = userEvent.setup();
    mount('<button id="a">a</button><button id="b">b</button>');
    const a = vi.fn(() => byId("b").focus());
    byId("a").addEventListener("click", a);
    const b = countClicks("b");
    byId("a").focus();

    await user.keyboard("{Enter>4/}");

    expect(a).toHaveBeenCalledTimes(1);
    expect(b).not.toHaveBeenCalled();
  });

  it("holding Space does not press the native button the focus moves to", async () => {
    // Space 在原生按鈕上是放開才按下：重複的 keydown 讓它進入按下狀態，放開時就被按到
    const user = userEvent.setup();
    mount(
      '<div><div id="item" role="button" tabindex="0">item</div></div><button id="land">land</button>'
    );
    const item = vi.fn();
    byId("item").addEventListener("keydown", (e) => {
      if (e.key !== " " || isHeldRepeat(e)) return;
      e.preventDefault();
      item();
      byId("item").remove();
      byId("land").focus();
    });
    const land = countClicks("land");
    byId("item").focus();

    await user.keyboard("{ >6/}");

    expect(item).toHaveBeenCalledTimes(1);
    expect(land).not.toHaveBeenCalled();
  });

  it("holding Space in a text field keeps typing spaces", async () => {
    const user = userEvent.setup();
    mount('<input id="i">');
    const input = byId("i") as HTMLInputElement;
    input.focus();

    await user.keyboard("{ >5/}");

    expect(input.value).toBe("     ");
  });

  it("holding Enter inside a container that stops keydown from bubbling presses the button once", async () => {
    // 對話框的形狀：框擋掉 keydown 往上傳，監聽器要在 capture 階段才收得到
    const user = userEvent.setup();
    mount('<div id="dialog"><button id="a">a</button></div>');
    byId("dialog").addEventListener("keydown", (e) => e.stopPropagation());
    const clicks = countClicks("a");
    byId("a").focus();

    await user.keyboard("{Enter>5/}");

    expect(clicks).toHaveBeenCalledTimes(1);
  });
});

describe("what a repeat is kept from doing", () => {
  // Space 在這些元素上是放開才觸發，自訂的 role=button 上不擋的話是捲頁
  it.each([
    ["button", "<button id=x>x</button>"],
    ['input[type="button"]', '<input id=x type="button" value=x>'],
    ['input[type="submit"]', '<form><input id=x type="submit" value=x></form>'],
    ['input[type="reset"]', '<form><input id=x type="reset" value=x></form>'],
    ['input[type="checkbox"]', '<input id=x type="checkbox">'],
    ['input[type="radio"]', '<input id=x type="radio" name=r>'],
    ['input[type="color"]', '<input id=x type="color">'],
    ['input[type="file"]', '<input id=x type="file">'],
    ["summary", "<details><summary id=x>s</summary>body</details>"],
    ['[role="button"]', '<div id=x role="button" tabindex="0">x</div>'],
  ])("a repeated Space on %s is blocked, the first one is not", (_what, html) => {
    mount(html);

    const first = down(byId("x"), SPACE);
    const second = down(byId("x"), { ...SPACE, repeat: true });

    expect(first.defaultPrevented).toBe(false);
    expect(second.defaultPrevented).toBe(true);
  });

  it("a repeated arrow key is not blocked", () => {
    // 按住方向鍵在選項間連續移動是預期的
    mount('<button id="a">a</button>');

    down(byId("a"), { key: "ArrowDown", code: "ArrowDown" });
    const second = down(byId("a"), { key: "ArrowDown", code: "ArrowDown", repeat: true });

    expect(second.defaultPrevented).toBe(false);
  });

  it("a repeated Space on a link is not blocked", () => {
    // 連結不吃 Space，Space 在連結上是捲頁
    mount('<a id="l" href="#x">l</a>');

    down(byId("l"), SPACE);
    const second = down(byId("l"), { ...SPACE, repeat: true });

    expect(second.defaultPrevented).toBe(false);
  });

  it("a repeated Enter from the numeric keypad is blocked", () => {
    // 數字鍵盤的 Enter：key 一樣是 "Enter"，code 是 NumpadEnter
    mount('<button id="a">a</button>');

    down(byId("a"), { key: "Enter", code: "NumpadEnter" });
    const second = down(byId("a"), { key: "Enter", code: "NumpadEnter", repeat: true });

    expect(second.defaultPrevented).toBe(true);
  });
});

describe("what counts as a repeat", () => {
  it("an Enter while an input method is composing is not a repeat", () => {
    // 組字中的 Enter 是選字，交給輸入法
    mount('<input id="i">');

    down(byId("i"), ENTER);
    const e = down(byId("i"), { ...ENTER, repeat: true, isComposing: true });

    expect(isHeldRepeat(e)).toBe(false);
    expect(e.defaultPrevented).toBe(false);
  });

  it("an Enter the input method consumed (keyCode 229) is not a repeat", () => {
    // macOS 的 WebKit 在 compositionend 之後才送結束組字的 keydown，isComposing 已經是 false，只剩 keyCode 認得出來
    mount('<input id="i">');

    down(byId("i"), ENTER);
    const e = down(byId("i"), { ...ENTER, repeat: true, keyCode: 229 });

    expect(isHeldRepeat(e)).toBe(false);
    expect(e.defaultPrevented).toBe(false);
  });

  it("pressing again after letting go is not a repeat", async () => {
    const user = userEvent.setup();
    mount('<button id="a">a</button>');
    const clicks = countClicks("a");
    byId("a").focus();

    down(byId("a"), ENTER);
    up(byId("a"), ENTER);
    const again = down(byId("a"), ENTER);
    up(byId("a"), ENTER);
    expect(isHeldRepeat(again)).toBe(false);

    await user.keyboard("{Enter}{Enter}");
    expect(clicks).toHaveBeenCalledTimes(2);
  });

  it("Enter after another key went down in between is not a repeat", () => {
    mount('<button id="a">a</button>');

    down(byId("a"), ENTER);
    down(byId("a"), { key: "a", code: "KeyA" });
    const e = down(byId("a"), ENTER);

    expect(isHeldRepeat(e)).toBe(false);
    expect(e.defaultPrevented).toBe(false);
  });

  it("a repeat that happened in time is a repeat even when it is handled late", () => {
    // 看的是事件發生的時間：主執行緒卡住、重複晚一點才分派，仍要算重複
    vi.useFakeTimers();
    mount('<button id="a">a</button>');

    down(byId("a"), ENTER);
    vi.advanceTimersByTime(1000);
    const late = new KeyboardEvent("keydown", { ...ENTER, bubbles: true, cancelable: true });
    vi.advanceTimersByTime(2000);
    byId("a").dispatchEvent(late);

    expect(isHeldRepeat(late)).toBe(true);
  });

  it("Enter marked as a repeat stays a repeat after a modifier was tapped while it was held", () => {
    // 按住 Enter 時點一下 Shift：記著的那一下換成已放開的 Shift，之後的 Enter 只剩平台標的 repeat 認得出來
    mount('<button id="a">a</button>');

    down(byId("a"), ENTER);
    down(byId("a"), { key: "Shift", code: "ShiftLeft" });
    up(byId("a"), { key: "Shift", code: "ShiftLeft" });
    const e = down(byId("a"), { ...ENTER, repeat: true });

    expect(isHeldRepeat(e)).toBe(true);
  });

  it("a press that comes longer than the time limit after the last one is not a repeat, even without a keyup", () => {
    // 收不到 keyup 時不會一直擋下去
    vi.useFakeTimers();
    mount('<button id="a">a</button>');

    down(byId("a"), ENTER);
    vi.advanceTimersByTime(HELD_WINDOW_MS + 1);
    const e = down(byId("a"), ENTER);

    expect(isHeldRepeat(e)).toBe(false);
  });

  it("a press within the time limit after a lost keyup is taken as a repeat", () => {
    // 接受的代價：漏收 keyup 之後時限內再按同一個鍵，那一下沒反應
    vi.useFakeTimers();
    mount('<button id="a">a</button>');

    down(byId("a"), ENTER);
    vi.advanceTimersByTime(HELD_WINDOW_MS - 1);
    const e = down(byId("a"), ENTER);

    expect(isHeldRepeat(e)).toBe(true);
    expect(e.defaultPrevented).toBe(true);
  });

  it("holding longer than the time limit stays a repeat on a platform that does not mark repeats", () => {
    // 舊版 WebKitGTK 的 repeat 永遠是 false。按住時每一下都更新時間，所以只看相鄰兩下的間隔，不管按了多久
    vi.useFakeTimers();
    mount('<button id="a">a</button>');

    down(byId("a"), ENTER);
    const held: boolean[] = [];
    for (let i = 0; i < 4; i++) {
      vi.advanceTimersByTime(1000);
      held.push(isHeldRepeat(down(byId("a"), ENTER)));
    }

    expect(held).toEqual([true, true, true, true]);
  });

  it("Enter marked as a repeat stays a repeat after a modifier went down while it was held", () => {
    // 按住 Enter 時按下 Shift，記著的那一下換成 Shift；平台照樣把之後的 Enter 標成 repeat（新版 WebKitGTK 從第二下起）
    mount('<button id="a">a</button>');

    down(byId("a"), ENTER);
    down(byId("a"), { ...ENTER, repeat: true });
    down(byId("a"), { key: "Shift", code: "ShiftLeft", shiftKey: true });
    const e = down(byId("a"), { ...ENTER, repeat: true, shiftKey: true });

    expect(isHeldRepeat(e)).toBe(true);
  });

  it("a press marked as a repeat longer than the time limit after letting go is not a repeat", () => {
    // 新版 WebKitGTK 自己推斷 repeat：漏收一次 keyup 之後接著按同一個鍵，真的按下的那一下也帶 repeat。
    // 所以離上一下超過時限的，帶 repeat 也不算重複（這裡照常送了 keyup，只驗時限）
    vi.useFakeTimers();
    mount('<button id="a">a</button>');

    down(byId("a"), ENTER);
    up(byId("a"), ENTER);
    vi.advanceTimersByTime(HELD_WINDOW_MS + 1);
    const e = down(byId("a"), { ...ENTER, repeat: true });

    expect(isHeldRepeat(e)).toBe(false);
  });

  it("letting go of another key does not let go of Enter", () => {
    mount('<button id="a">a</button>');

    down(byId("a"), { key: "Shift", code: "ShiftLeft" });
    down(byId("a"), ENTER);
    up(byId("a"), { key: "Shift", code: "ShiftLeft" });
    const e = down(byId("a"), ENTER);

    expect(isHeldRepeat(e)).toBe(true);
  });

  it("after the window loses focus, a press marked as a repeat is not a repeat", () => {
    // 切到別的 app、原生對話框時 keyup 可能送到別處，回來時記著的那一下不可信
    mount('<button id="a">a</button>');

    down(byId("a"), ENTER);
    window.dispatchEvent(new FocusEvent("blur"));
    const e = down(byId("a"), { ...ENTER, repeat: true });

    expect(isHeldRepeat(e)).toBe(false);
  });

  it("Enter after an input method keydown is not a repeat", () => {
    // 組字是使用者按了別的鍵，之後的 Enter 是新的一下
    mount('<input id="i">');

    down(byId("i"), ENTER);
    down(byId("i"), { key: "Process", code: "KeyA", keyCode: 229, isComposing: true });
    const e = down(byId("i"), ENTER);

    expect(isHeldRepeat(e)).toBe(false);
  });

  it("letting go is seen even when a container stops the keyup from bubbling", () => {
    mount('<div id="box"><button id="a">a</button></div>');
    byId("box").addEventListener("keyup", (e) => e.stopPropagation());

    down(byId("a"), ENTER);
    up(byId("a"), ENTER);
    const e = down(byId("a"), ENTER);

    expect(isHeldRepeat(e)).toBe(false);
    expect(e.defaultPrevented).toBe(false);
  });

  it("Enter right after an input method commit whose keyup was swallowed is not a repeat", () => {
    // Safari 結束組字的 keydown：key 是 "Enter"、keyCode 229、isComposing 已經是 false；它的 keyup 可能被輸入法吞掉。
    // 選字之後馬上按 Enter 送出，這一下要照常
    mount('<input id="i">');

    down(byId("i"), { key: "Enter", code: "Enter", keyCode: 229 });
    const e = down(byId("i"), ENTER);

    expect(isHeldRepeat(e)).toBe(false);
    expect(e.defaultPrevented).toBe(false);
  });

  it("Enter marked as a repeat right after an input method commit is a repeat", () => {
    // 選字之後 Enter 沒放開、繼續按住
    mount('<input id="i">');

    down(byId("i"), { key: "Enter", code: "Enter", keyCode: 229 });
    const e = down(byId("i"), { ...ENTER, repeat: true });

    expect(isHeldRepeat(e)).toBe(true);
  });
});

describe("asking whether a keydown is a repeat", () => {
  it("a handler that blocks the default action before asking still acts on one press", async () => {
    // 監聽器與 handler 問的是同一個判斷：同一個 keydown 判兩次的話，第二次把第一次記下的自己當成上一下
    const user = userEvent.setup();
    mount('<div id="c" role="button" tabindex="0">c</div>');
    const activate = vi.fn();
    byId("c").addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      e.preventDefault();
      if (isHeldRepeat(e)) return;
      activate();
    });
    byId("c").focus();

    await user.keyboard("{Enter}");

    expect(activate).toHaveBeenCalledTimes(1);
  });

  it("asking about a keydown that was never dispatched does not count it as a press", () => {
    mount('<button id="a">a</button>');
    const notDispatched = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    });

    expect(isHeldRepeat(notDispatched)).toBe(false);
    const e = down(byId("a"), ENTER);

    expect(isHeldRepeat(e)).toBe(false);
    expect(e.defaultPrevented).toBe(false);
  });

  it("asking about a keyup does not count it as a press", async () => {
    // 只有 keydown 會判：keyup 也拿去判的話，放開那一下被記成按住，下一次真的按下被當成重複
    const user = userEvent.setup();
    mount('<button id="a">a</button>');
    const clicks = countClicks("a");
    const answers: boolean[] = [];
    byId("a").addEventListener("keyup", (e) => answers.push(isHeldRepeat(e)));
    byId("a").focus();

    await user.keyboard("{Enter}{Enter}");

    expect(answers).toEqual([false, false]);
    expect(clicks).toHaveBeenCalledTimes(2);
  });

  it("a listener registered before the guard sees the result while the key is held", () => {
    // 監聽器的註冊順序不重要：比擋重複早註冊的監聽器先問，拿到的也是判斷結果。
    // 另一份文件才有乾淨的「先註冊」順序；它沒有 window，只能直接 dispatch（RTL 的 fireEvent 要 window）
    const other = document.implementation.createHTMLDocument("other");
    const seen: boolean[] = [];
    other.addEventListener("keydown", (e) => seen.push(isHeldRepeat(e)), true);
    installRepeatKeyGuard(other);
    const button = other.createElement("button");
    other.body.append(button);

    down(button, ENTER);
    down(button, ENTER);

    expect(seen).toEqual([false, true]);
  });
});

describe("right after the focus rescue put focus on an element", () => {
  // 重試讀本機資料 10–30ms 就成功：連按兩下 Enter 的第二下會按到焦點剛移過去的地方

  /** 在重試鈕上按一下 Enter 再放開，焦點救援把焦點放到 #land，之後過了 ms 毫秒 */
  function pressRetryThenLand(ms: number) {
    vi.useFakeTimers();
    down(byId("retry"), ENTER);
    up(byId("retry"), ENTER);
    byId("land").focus();
    protectRescueLanding(byId("land"));
    vi.advanceTimersByTime(ms);
  }

  it("an Enter on it within the time limit is blocked like a repeat", () => {
    mount('<button id="retry">Retry</button><button id="land">Export</button>');
    pressRetryThenLand(LANDING_GUARD_MS);

    const e = down(byId("land"), ENTER);

    expect(isHeldRepeat(e)).toBe(true);
    expect(e.defaultPrevented).toBe(true);
  });

  it("an Enter on it longer than the time limit after is a press", () => {
    mount('<button id="retry">Retry</button><button id="land">Export</button>');
    pressRetryThenLand(LANDING_GUARD_MS + 1);

    const e = down(byId("land"), ENTER);

    expect(isHeldRepeat(e)).toBe(false);
    expect(e.defaultPrevented).toBe(false);
  });

  it("an Enter pressed before the rescue but handled after it is blocked", () => {
    // 主執行緒忙的時候，救援之前按下的那一下可能在焦點移過去之後才送到落點：那一下要按的是重試鈕
    mount('<button id="retry">Retry</button><button id="land">Export</button>');
    vi.useFakeTimers();
    down(byId("retry"), ENTER);
    up(byId("retry"), ENTER);
    const pressedBefore = new KeyboardEvent("keydown", {
      ...ENTER,
      bubbles: true,
      cancelable: true,
    });
    vi.advanceTimersByTime(LANDING_GUARD_MS * 2);
    byId("land").focus();
    protectRescueLanding(byId("land"));

    byId("land").dispatchEvent(pressedBefore);

    expect(isHeldRepeat(pressedBefore)).toBe(true);
    expect(pressedBefore.defaultPrevented).toBe(true);
  });

  // 輸入事件的時間由平台換算，不一定跟 performance 同一個時鐘：舊版 WebKitGTK 照搬作業系統的事件時間，還可能被夾成 0，
  // 這時每一下看起來都在救援之前。下面兩條用「救援前 60 秒建立的 keydown」模擬這種平台
  it("an Enter that looks long before the rescue is blocked until the hold time limit after the rescue", () => {
    // 接受的代價：這種平台上落點這段時間不吃 Enter／Space
    mount('<button id="retry">Retry</button><button id="land">Export</button>');
    vi.useFakeTimers();
    const skewed = new KeyboardEvent("keydown", { ...ENTER, bubbles: true, cancelable: true });
    vi.advanceTimersByTime(60_000);
    byId("land").focus();
    protectRescueLanding(byId("land"));
    vi.advanceTimersByTime(HELD_WINDOW_MS);

    byId("land").dispatchEvent(skewed);

    expect(isHeldRepeat(skewed)).toBe(true);
  });

  it("an Enter that looks long before the rescue is a press once the hold time limit has passed since the rescue", () => {
    // 只比事件的時間的話，落點上的 Enter／Space 永遠按不下去：另外用處理當下的時間設上限
    mount('<button id="retry">Retry</button><button id="land">Export</button>');
    vi.useFakeTimers();
    const skewed = new KeyboardEvent("keydown", { ...ENTER, bubbles: true, cancelable: true });
    vi.advanceTimersByTime(60_000);
    byId("land").focus();
    protectRescueLanding(byId("land"));
    vi.advanceTimersByTime(HELD_WINDOW_MS + 1);

    byId("land").dispatchEvent(skewed);

    expect(isHeldRepeat(skewed)).toBe(false);
    expect(skewed.defaultPrevented).toBe(false);
  });

  it("holding Enter on it without the repeat flag stays blocked after the time limit", () => {
    // 被落點擋掉的那一下也記成上一下，過了時限之後的重複由按住的規則接手（舊版 WebKitGTK 的重複不帶 repeat）
    mount('<button id="retry">Retry</button><button id="land">Export</button>');
    pressRetryThenLand(100);

    const held = [isHeldRepeat(down(byId("land"), ENTER))];
    // 重複前延遲：這時已經過了落點的時限
    vi.advanceTimersByTime(500);
    for (let i = 0; i < 5; i++) {
      held.push(isHeldRepeat(down(byId("land"), ENTER)));
      vi.advanceTimersByTime(33);
    }

    expect(held).toEqual([true, true, true, true, true, true]);
  });

  it("an Enter on another element is a press", () => {
    mount(
      '<button id="retry">Retry</button><button id="land">Export</button><button id="other">Other</button>'
    );
    pressRetryThenLand(0);

    const e = down(byId("other"), ENTER);

    expect(isHeldRepeat(e)).toBe(false);
    expect(e.defaultPrevented).toBe(false);
  });

  it("Tab on it is not a repeat", () => {
    // 焦點剛移過去就按 Tab 往下走，是正常的連打
    mount('<button id="retry">Retry</button><button id="land">Export</button>');
    pressRetryThenLand(0);

    const e = down(byId("land"), { key: "Tab", code: "Tab" });

    expect(isHeldRepeat(e)).toBe(false);
  });

  it("a Space on a button is blocked", () => {
    mount('<button id="retry">Retry</button><button id="land">Export</button>');
    pressRetryThenLand(0);

    const e = down(byId("land"), SPACE);

    expect(isHeldRepeat(e)).toBe(true);
    expect(e.defaultPrevented).toBe(true);
  });

  it("a Space in a text field still types a space", () => {
    // 跟按住一樣：文字欄位裡的 Space 是打空白
    mount('<button id="retry">Retry</button><input id="land">');
    pressRetryThenLand(0);

    const e = down(byId("land"), SPACE);

    expect(e.defaultPrevented).toBe(false);
  });

  it("an Enter the input method is handling on it is left to the input method", () => {
    // 組字中的 Enter 是選字
    mount('<button id="retry">Retry</button><input id="land">');
    pressRetryThenLand(0);

    const e = down(byId("land"), { ...ENTER, isComposing: true });

    expect(isHeldRepeat(e)).toBe(false);
    expect(e.defaultPrevented).toBe(false);
  });
});

// 相鄰兩條：fireEvent 只送 keydown 不送 keyup，前一條留下的狀態要由 setup.ts 的 afterEach 清掉
describe("between tests", () => {
  it("a test may leave Enter down", () => {
    mount('<button id="a">a</button>');

    const e = down(byId("a"), ENTER);

    expect(isHeldRepeat(e)).toBe(false);
  });

  it("the next test's first Enter is not a repeat", () => {
    mount('<button id="a">a</button>');

    const e = down(byId("a"), ENTER);

    expect(isHeldRepeat(e)).toBe(false);
  });
});
