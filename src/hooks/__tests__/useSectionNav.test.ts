/**
 * 頁內選單的反白。jsdom 沒有版面也不會捲動：區塊的位置、視窗與捲動距離都由這裡的假版面供給，
 * 捲動動畫由測試一步一步走。真的瀏覽器裡的樣子由 e2e/navigation.spec.ts 量。
 */
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useSectionNav } from "../useSectionNav";

const IDS = ["a", "b", "c", "d", "e"];
const HEADER = 80;
/** 第一個區塊上面還有頁首 */
const PAGE_TOP = 200;

let heights: Record<string, number>;
let viewport: number;
let scrollY: number;
/** 頁面進場的動畫（App.css 的 page-enter）把整頁往下移了多少：不是捲動。頁高多半跟著變，這裡只模擬沒有變的那幾格 */
let shift: number;
let onResize: () => void;
let disconnect: ReturnType<typeof vi.fn<() => void>>;
/** scrollIntoView 被要求捲去哪一區，與最後一次的 behavior。instant 當下就到，其他的動畫還沒走 */
let requested: string[];
let behavior: ScrollBehavior | undefined;

const docTop = (id: string) =>
  IDS.slice(0, IDS.indexOf(id)).reduce((sum, each) => sum + heights[each], PAGE_TOP);
/** 內容放得下視窗時，瀏覽器給的 scrollHeight 是視窗高 */
const docHeight = () => Math.max(viewport, docTop("e") + heights.e);
const maxScroll = () => docHeight() - viewport;
/** 瀏覽器會停在哪裡：上緣離視窗頂端 HEADER，下面沒得捲就停在底 */
const landing = (id: string) => Math.min(maxScroll(), docTop(id) - HEADER);

/** 捲到某個位置（使用者捲的、動畫走的、瀏覽器自己補的都是同一種 scroll 事件） */
function scrollTo(y: number) {
  act(() => {
    scrollY = y;
    window.dispatchEvent(new Event("scroll"));
  });
}

const settle = () => act(() => vi.advanceTimersByTime(300));

/** 動畫走到目的地並停下來 */
function finishScrolling() {
  scrollTo(landing(requested[requested.length - 1]));
  settle();
}

function renderNav() {
  const { result } = renderHook(() => useSectionNav(IDS));
  // ResizeObserver 開始觀察時一定先回報一次
  act(() => onResize());
  return {
    active: () => result.current.active,
    pick: (id: string) => act(() => result.current.goTo(id)),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  heights = { a: 500, b: 120, c: 700, d: 150, e: 100 };
  viewport = 600;
  scrollY = 0;
  shift = 0;
  requested = [];
  disconnect = vi.fn();
  for (const id of IDS) {
    const el = document.createElement("div");
    el.id = id;
    el.getBoundingClientRect = () => ({ top: docTop(id) - scrollY + shift }) as DOMRect;
    el.scrollIntoView = (options) => {
      requested.push(id);
      behavior = typeof options === "object" ? options.behavior : undefined;
      if (behavior === "instant") scrollY = landing(id);
    };
    document.body.append(el);
  }
  vi.spyOn(window, "getComputedStyle").mockReturnValue({
    scrollMarginTop: `${HEADER}px`,
  } as CSSStyleDeclaration);
  vi.spyOn(window, "scrollY", "get").mockImplementation(() => scrollY);
  vi.spyOn(document.documentElement, "clientHeight", "get").mockImplementation(() => viewport);
  vi.spyOn(document.documentElement, "scrollHeight", "get").mockImplementation(docHeight);
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        onResize = callback;
      }
      observe() {}
      disconnect() {
        disconnect();
      }
    }
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe("useSectionNav", () => {
  it("starts on the first item", () => {
    expect(renderNav().active()).toBe("a");
  });

  it("starts on the section in view when the page is already scrolled", () => {
    scrollY = docTop("c");
    expect(renderNav().active()).toBe("c");
  });

  it("follows the scroll, switching as a section reaches the place picking it would scroll to", () => {
    const nav = renderNav();

    scrollTo(docTop("b") - HEADER - 10);
    expect(nav.active()).toBe("a");
    scrollTo(docTop("b") - HEADER);
    expect(nav.active()).toBe("b");
  });

  it("gives every section a turn in order, the last one at the bottom", () => {
    const nav = renderNav();
    const walk = (positions: number[]) => {
      const turns: string[] = [];
      for (const y of positions) {
        scrollTo(y);
        if (nav.active() !== turns[turns.length - 1]) turns.push(nav.active());
      }
      return turns;
    };
    const down = Array.from({ length: Math.floor(maxScroll() / 10) + 1 }, (_, i) => i * 10);
    down.push(maxScroll());

    expect(walk(down)).toEqual(IDS);
    expect(walk(down.reverse())).toEqual([...IDS].reverse());
  });

  it("starts on the first item when the page is barely longer than the window", () => {
    // 下面剩不到一個畫面時閱讀線往下移：一開始就剩不到一個畫面的話，不能一開始就移下去
    heights = { a: 100, b: 100, c: 100, d: 100, e: 100 };
    const nav = renderNav();

    expect(nav.active()).toBe("a");
    scrollTo(maxScroll());
    expect(nav.active()).toBe("e");
  });

  it("starts on the first item when the page fits in the window", () => {
    heights = { a: 50, b: 50, c: 50, d: 50, e: 50 };
    expect(renderNav().active()).toBe("a");
  });

  it.each(IDS)("highlights %s right after it is picked and once it is scrolled to", (id) => {
    const nav = renderNav();

    nav.pick(id);
    expect(nav.active()).toBe(id);
    // 動畫途中經過別的區塊
    scrollTo(landing(id) / 2);
    expect(nav.active()).toBe(id);
    finishScrolling();
    expect(nav.active()).toBe(id);
  });

  /** 讓 d 捲到定位之後，再捲 px 就到底：到了底照捲動位置會算成 e */
  function leaveBelowD(px: number) {
    heights.e = viewport - HEADER - heights.d + px;
  }

  it.each([4, 8])(
    "highlights the picked item when the scroll stops %ipx past it at the bottom of the page",
    (past) => {
      // 頁面進場的動畫（App.css 的 page-enter，從下面 8px 移上來）還沒跑完就點：捲動照當時的位置算，停下來時差幾 px
      leaveBelowD(past);
      const nav = renderNav();
      nav.pick("d");
      scrollTo(landing("d") + past);
      settle();

      expect(nav.active()).toBe("d");
    }
  );

  it("follows the scroll when it stops further away than the entrance animation moves the page", () => {
    leaveBelowD(11);
    const nav = renderNav();
    nav.pick("d");
    scrollTo(landing("d") + 11);
    settle();

    expect(nav.active()).toBe("e");
  });

  it("keeps going to the picked item when the entrance animation moves the page after it got there", () => {
    // 區塊晚載入、重新對準之後動畫還沒跑完：WebKit 在動畫最後一格會先彈回幾 px
    const nav = renderNav();
    nav.pick("c");
    heights.a += 300;
    act(() => onResize());
    shift = 8;
    scrollTo(scrollY);
    shift = 0;
    expect(nav.active()).toBe("c");

    heights.a += 300;
    act(() => onResize());

    expect(scrollY).toBe(docTop("c") - HEADER);
    expect(nav.active()).toBe("c");
  });

  it("keeps the picked item when Tab is pressed after the entrance animation has moved the page", () => {
    // 動畫途中對準的，停的位置跟動畫跑完後差幾 px；按 Tab 之後版面再變，不能當成使用者捲走了
    leaveBelowD(4);
    const nav = renderNav();
    nav.pick("d");
    shift = 8;
    heights.a += 300;
    act(() => onResize());
    shift = 0;
    act(() => void window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab" })));

    heights.e += 4;
    act(() => onResize());
    settle();

    expect(nav.active()).toBe("d");
  });

  it("keeps the picked item when the browser makes up for a section that loads after Tab was pressed", () => {
    // 動畫途中對準的，動畫跑完差幾 px；上面的區塊載入時瀏覽器補捲，scroll 事件比 ResizeObserver 先到
    leaveBelowD(4);
    const nav = renderNav();
    nav.pick("d");
    shift = 8;
    heights.a += 300;
    act(() => onResize());
    shift = 0;
    act(() => void window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab" })));

    heights.a += 300;
    scrollTo(scrollY + 300);
    act(() => onResize());
    settle();

    expect(nav.active()).toBe("d");
  });

  it("follows the scroll when the scroll bar is dragged slowly", () => {
    // 拖捲軸沒有滾輪或按鍵事件，每次只捲一點點：從停下來的地方算起，不是跟上一次比
    const nav = renderNav();
    nav.pick("d");
    finishScrolling();

    for (let i = 0; i < 60; i += 1) scrollTo(scrollY - 5);

    expect(nav.active()).toBe("c");
  });

  it("follows the wheel over the last few pixels of the page", () => {
    leaveBelowD(4);
    const nav = renderNav();
    nav.pick("d");
    finishScrolling();
    expect(nav.active()).toBe("d");

    act(() => void window.dispatchEvent(new Event("wheel")));
    scrollTo(maxScroll());

    expect(nav.active()).toBe("e");
  });

  it("follows the wheel even when a section loads above at the same time", () => {
    // 頁高變了、瀏覽器補捲 300；使用者同時往上捲了 20
    const nav = renderNav();
    nav.pick("d");
    finishScrolling();
    act(() => void window.dispatchEvent(new Event("wheel")));

    heights.a += 300;
    scrollTo(scrollY + 300 - 20);

    expect(nav.active()).toBe("e");
  });

  it("follows the scroll again after the user scrolls away from the picked item", () => {
    const nav = renderNav();
    nav.pick("c");
    finishScrolling();

    scrollTo(0);
    expect(nav.active()).toBe("a");
    scrollTo(docTop("b") - HEADER);
    expect(nav.active()).toBe("b");
  });

  it("follows the scroll again right away when the picked item was already in place", () => {
    // 點的就是現在這一區：沒有東西要捲，不會有 scroll 事件說捲完了
    const nav = renderNav();
    scrollTo(landing("c"));
    nav.pick("c");
    settle();

    scrollTo(0);

    expect(nav.active()).toBe("a");
  });

  it("keeps the picked item while the browser makes up for a section that loaded above it", () => {
    // d、e 都停在頁尾，位置分不出點的是哪一個。上面長高時瀏覽器補捲一段，畫面沒有動
    const nav = renderNav();
    nav.pick("d");
    finishScrolling();

    // 補捲在排版當下就做好了，scroll 事件晚一點才到
    heights.a += 300;
    scrollY += 300;
    act(() => onResize());
    expect(nav.active()).toBe("d");
    scrollTo(scrollY);
    expect(nav.active()).toBe("d");
    expect(requested).toEqual(["d"]);

    scrollTo(scrollY - 11);
    expect(nav.active()).toBe("e");
  });

  it("scrolls on to the picked item when it is pushed away before the scroll gets there", () => {
    const nav = renderNav();
    nav.pick("c");
    scrollTo(100);

    heights.a += 300;
    act(() => onResize());

    expect(requested).toEqual(["c", "c"]);
    // 真的瀏覽器裡版面正在變，平滑捲動可能整個不捲
    expect(behavior).toBe("instant");
    finishScrolling();
    expect(scrollY).toBe(docTop("c") - HEADER);
    expect(nav.active()).toBe("c");
  });

  it("follows the scroll right away after it was sent on to the picked item on the way", () => {
    const nav = renderNav();
    nav.pick("e");
    scrollTo(100);
    heights.a += 300;
    act(() => onResize());
    expect(nav.active()).toBe("e");

    scrollTo(docTop("c") - HEADER);
    expect(nav.active()).toBe("c");
  });

  it("keeps the picked item when the page freezes halfway through the scroll", () => {
    // 停頓時計時照走，卻一格畫面也沒有
    const nav = renderNav();
    nav.pick("c");
    scrollTo(100);
    const frames = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(0);
    act(() => vi.advanceTimersByTime(1000));
    frames.mockRestore();
    expect(nav.active()).toBe("c");
    finishScrolling();
    expect(nav.active()).toBe("c");

    // 沒有忘記點的是哪一項：上面的區塊晚載入時照樣對準
    heights.a += 300;
    act(() => onResize());
    expect(scrollY).toBe(docTop("c") - HEADER);
  });

  it("keeps the picked item when the page freezes on the click and the scroll starts a few frames late", () => {
    const nav = renderNav();
    nav.pick("c");
    // 停頓完計時先響，再過三格才有第一個 scroll 事件
    act(() => {
      vi.advanceTimersByTime(200);
      for (let i = 0; i < 3; i++) vi.advanceTimersToNextFrame();
    });
    scrollTo(100);
    expect(nav.active()).toBe("c");
    finishScrolling();
    expect(nav.active()).toBe("c");
  });

  it("stays on the picked item when a section above it loads just before the scroll counts as settled", () => {
    // 區塊已經長高、ResizeObserver 還沒跑，這時才判定停下來了沒有
    const nav = renderNav();
    nav.pick("c");
    scrollTo(landing("c"));
    heights.a += 300;
    settle();
    expect(nav.active()).toBe("c");
    act(() => onResize());

    expect(nav.active()).toBe("c");
    expect(scrollY).toBe(docTop("c") - HEADER);
  });

  it("stops checking whether the scroll has settled after unmounting", () => {
    const { result, unmount } = renderHook(() => useSectionNav(IDS));
    act(() => onResize());
    act(() => result.current.goTo("c"));
    act(() => vi.advanceTimersByTime(210));
    unmount();

    expect(vi.getTimerCount()).toBe(0);
  });

  it("stays on the picked item when sections above it keep loading", () => {
    // 重新對準時要取消先前那次「等捲動停下來」：它量的是對準之前的位置，不取消的話等完會被當成捲走了
    const nav = renderNav();
    nav.pick("c");
    scrollTo(100);
    heights.a += 300;
    act(() => onResize());

    heights.a += 300;
    settle();
    act(() => onResize());

    expect(nav.active()).toBe("c");
    expect(scrollY).toBe(docTop("c") - HEADER);
  });

  it("goes back to the picked item when a section above it loads after the scroll got there", () => {
    const nav = renderNav();
    nav.pick("c");
    finishScrolling();

    heights.a += 300;
    act(() => onResize());

    expect(requested).toEqual(["c", "c"]);
    expect(behavior).toBe("instant");
    // 跳過去之後瀏覽器照樣送 scroll 事件：不是使用者捲的，也不用再叫一次
    scrollTo(scrollY);
    expect(requested).toEqual(["c", "c"]);
    expect(scrollY).toBe(docTop("c") - HEADER);
    expect(nav.active()).toBe("c");
    // 捲回來也算捲到了：之後使用者自己捲就跟著走
    scrollTo(0);
    expect(nav.active()).toBe("a");
  });

  it("follows the scroll right away after going back to the picked item", () => {
    // 區塊一個接一個載入時，使用者已經開始拖捲軸：一路捲著不停，反白也要跟著走
    const nav = renderNav();
    nav.pick("e");
    finishScrolling();
    heights.a += 300;
    act(() => onResize());
    expect(nav.active()).toBe("e");

    scrollTo(docTop("c") - HEADER);
    expect(nav.active()).toBe("c");
    scrollTo(docTop("b") - HEADER);
    expect(nav.active()).toBe("b");
  });

  it("follows the scroll right away after a section loaded and the browser had kept the page still", () => {
    const nav = renderNav();
    nav.pick("c");
    finishScrolling();
    heights.a += 300;
    scrollY += 300;
    act(() => onResize());

    scrollTo(0);

    expect(nav.active()).toBe("a");
    expect(requested).toEqual(["c"]);
  });

  it("follows the scroll right away after a section below the picked item loaded", () => {
    const nav = renderNav();
    nav.pick("c");
    finishScrolling();
    heights.d += 300;
    act(() => onResize());

    scrollTo(0);

    expect(nav.active()).toBe("a");
    expect(requested).toEqual(["c"]);
  });

  it("stays on the picked item when the window gets taller at the bottom of the page", () => {
    // 頁尾的捲動位置往回退，d 在畫面上往下移，再怎麼捲也回不去原處：沒有 scroll 事件說捲完了
    const nav = renderNav();
    nav.pick("d");
    finishScrolling();
    viewport += 100;
    scrollY = maxScroll();
    act(() => void window.dispatchEvent(new Event("resize")));
    settle();
    expect(nav.active()).toBe("d");

    scrollTo(0);
    expect(nav.active()).toBe("a");
  });

  it("keeps the picked item on screen when the window gets shorter at the bottom of the page", () => {
    // 捲動位置不變，d 離視窗頂端一樣遠，卻掉到畫面外
    const nav = renderNav();
    nav.pick("d");
    finishScrolling();

    viewport -= 250;
    act(() => void window.dispatchEvent(new Event("resize")));

    expect(requested).toEqual(["d", "d"]);
    finishScrolling();
    expect(nav.active()).toBe("d");
  });

  it("leaves the page where it is when the window changes size after the user did something", () => {
    const nav = renderNav();
    nav.pick("d");
    finishScrolling();
    act(() => void window.dispatchEvent(new Event("click")));

    viewport -= 250;
    act(() => void window.dispatchEvent(new Event("resize")));
    settle();

    expect(requested).toEqual(["d"]);
  });

  it("stays on the picked item when a section below it gets shorter at the bottom of the page", () => {
    // 瀏覽器把捲動位置夾回頁尾，比 ResizeObserver 先到
    const nav = renderNav();
    nav.pick("d");
    finishScrolling();

    heights.e -= 60;
    scrollTo(maxScroll());
    act(() => onResize());
    settle();

    expect(nav.active()).toBe("d");
  });

  it("does not take the browser's own catching up for the user scrolling", () => {
    // 瀏覽器補捲得不夠，而且比 ResizeObserver 先到。d 停在頁尾，照捲動位置會算成 e
    const nav = renderNav();
    nav.pick("d");
    finishScrolling();

    heights.a += 300;
    scrollTo(scrollY + 250);

    expect(nav.active()).toBe("d");
    expect(requested).toEqual(["d", "d"]);
    finishScrolling();
    expect(nav.active()).toBe("d");
  });

  describe.each(["click", "keydown", "wheel", "touchmove"])(
    "after the user does something on the page (%s)",
    (type) => {
      /** 捲到 id 之後動過頁面 */
      function reachAndTouch(id: string) {
        const nav = renderNav();
        nav.pick(id);
        finishScrolling();
        act(() => void window.dispatchEvent(new Event(type)));
        return nav;
      }

      it("leaves the page where it is when a section gets taller", () => {
        // 例如在 d 打開表單，把下面的 e 往下推
        reachAndTouch("e");

        heights.d += 300;
        act(() => onResize());
        settle();

        expect(requested).toEqual(["e"]);
      });

      it("leaves the page where it is when the browser's catching up falls short", () => {
        reachAndTouch("c");

        heights.a += 300;
        scrollTo(scrollY + 250);

        expect(requested).toEqual(["c"]);
      });

      it("highlights what is in view when that pushed the picked item away", () => {
        const nav = reachAndTouch("c");

        heights.a += 300;
        act(() => onResize());
        settle();

        expect(nav.active()).toBe("a");
      });

      it("keeps the picked item when the browser keeps the page still", () => {
        // d 停在頁尾，照捲動位置會算成 e
        const nav = reachAndTouch("d");

        heights.a += 300;
        scrollTo(scrollY + 300);
        act(() => onResize());
        settle();

        expect(nav.active()).toBe("d");
      });

      it("keeps the picked item when it stayed where it was", () => {
        // d 停在頁尾、下面的 e 變高：還能往下捲，但 d 沒有動
        const nav = reachAndTouch("d");

        heights.e += 50;
        act(() => onResize());
        settle();

        expect(nav.active()).toBe("d");
      });
    }
  );

  it("counts a click that a dialog keeps to itself", () => {
    const nav = renderNav();
    nav.pick("c");
    finishScrolling();
    const dialog = document.createElement("div");
    dialog.addEventListener("click", (e) => e.stopPropagation());
    document.body.append(dialog);
    act(() => dialog.click());

    heights.a += 300;
    act(() => onResize());

    expect(requested).toEqual(["c"]);
  });

  it("goes by the next item once it is picked, even if the page was touched before", () => {
    const nav = renderNav();
    nav.pick("b");
    finishScrolling();
    act(() => void window.dispatchEvent(new Event("click")));
    nav.pick("c");
    finishScrolling();

    heights.a += 300;
    act(() => onResize());

    expect(requested).toEqual(["b", "c", "c"]);
  });

  it("recomputes when a section loads while nothing is picked", () => {
    const nav = renderNav();
    scrollTo(docTop("b") - HEADER);
    expect(nav.active()).toBe("b");

    // 沒有補捲的瀏覽器：畫面往下推，現在看到的是 a
    heights.a += 300;
    act(() => onResize());

    expect(nav.active()).toBe("a");
  });

  it.each<[string, Event]>([
    ["wheel", new Event("wheel")],
    ["touchmove", new Event("touchmove")],
    ...["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].map(
      (key): [string, Event] => [`key "${key}"`, new KeyboardEvent("keydown", { key })]
    ),
  ])(
    "hands over to the user at once when they start scrolling (%s) on the way",
    (_, userScrolls) => {
      const nav = renderNav();
      nav.pick("e");
      scrollTo(docTop("b") - HEADER);
      expect(nav.active()).toBe("e");

      act(() => void window.dispatchEvent(userScrolls));
      expect(nav.active()).toBe("b");

      scrollTo(docTop("c") - HEADER);
      expect(nav.active()).toBe("c");
    }
  );

  it("stays on the picked item when Tab is pressed on the way", () => {
    // 選好之後接著往下走：捲動照樣會到，反白不用跟著途中的區塊跳；有區塊晚載入也還是要對準
    const nav = renderNav();
    nav.pick("e");
    act(() => void window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab" })));

    scrollTo(docTop("b") - HEADER);
    expect(nav.active()).toBe("e");
    heights.a += 300;
    act(() => onResize());
    expect(requested).toEqual(["e", "e"]);
  });

  it("returns to the picked item when the page got there despite a touch of the wheel", () => {
    // 手指碰到觸控板：捲動照樣走到 d，d 停在頁尾、照捲動位置會算成 e
    const nav = renderNav();
    nav.pick("d");
    scrollTo(docTop("b") - HEADER);
    act(() => void window.dispatchEvent(new Event("wheel")));
    expect(nav.active()).toBe("b");

    finishScrolling();

    expect(nav.active()).toBe("d");
  });

  it.each([new Event("wheel"), new KeyboardEvent("keydown", { key: "End" })])(
    "does not pull the page back on the way after the user scrolled ($type)",
    (userScrolls) => {
      const nav = renderNav();
      nav.pick("e");
      scrollTo(docTop("b") - HEADER);
      act(() => void window.dispatchEvent(userScrolls));

      heights.d += 300;
      act(() => onResize());
      settle();

      expect(requested).toEqual(["e"]);
      expect(nav.active()).toBe("b");
    }
  );

  it("keeps the picked item when a wheel turn at the bottom does not move the page", () => {
    const nav = renderNav();
    nav.pick("d");
    finishScrolling();

    act(() => void window.dispatchEvent(new Event("wheel")));

    expect(nav.active()).toBe("d");
  });

  it("follows the scroll when it stops short of the picked item", () => {
    // 途中拖捲軸：沒有專屬的事件（滾輪、觸控與會捲頁面的鍵才有），停下來才看得出沒有到
    const nav = renderNav();
    nav.pick("e");
    scrollTo(docTop("b") - HEADER);

    settle();

    expect(nav.active()).toBe("b");
  });

  it("follows the scroll when it stops past the picked item at the bottom", () => {
    const nav = renderNav();
    nav.pick("b");
    scrollTo(maxScroll());

    settle();

    expect(nav.active()).toBe("e");
  });

  it("waits for the scroll to stop before deciding whether it got there", () => {
    // 捲到 d 要比停下來的判斷久；d 停在頁尾，放掉的話會算成 e
    const nav = renderNav();
    nav.pick("d");
    for (let i = 1; i <= 5; i++) {
      scrollTo((landing("d") / 5) * i);
      act(() => vi.advanceTimersByTime(100));
    }
    settle();

    expect(nav.active()).toBe("d");
  });

  it("recomputes when only the window height changes", () => {
    // 頁面沒有變高也沒有捲動：在頁尾把視窗拉矮，最後一區就不在畫面上了
    const nav = renderNav();
    scrollTo(maxScroll());
    expect(nav.active()).toBe("e");

    viewport = 300;
    act(() => void window.dispatchEvent(new Event("resize")));

    expect(nav.active()).toBe("c");
  });

  it.each([
    [true, "auto"],
    [false, "smooth"],
  ])("scrolls without animation when motion is reduced (%s)", (matches, expected) => {
    vi.stubGlobal("matchMedia", () => ({ matches }));
    renderNav().pick("c");

    expect(behavior).toBe(expected);
  });

  it("stops listening after it is unmounted", () => {
    const added = vi.spyOn(window, "addEventListener");
    const removed = vi.spyOn(window, "removeEventListener");
    const { result, unmount } = renderHook(() => useSectionNav(IDS));
    act(() => result.current.goTo("c"));
    const listening = added.mock.calls.filter(([type]) => type !== "error");
    expect(listening.map(([type]) => type)).toContain("click");
    unmount();
    expect(disconnect).toHaveBeenCalledOnce();
    for (const [type, handler, options] of listening) {
      // 拿掉時認的是事件、函式與 capture
      const capture = typeof options === "object" && options.capture === true;
      const sameOne = removed.mock.calls.some(
        ([t, h, o]) =>
          t === type && h === handler && (typeof o === "object" && o.capture === true) === capture
      );
      expect(sameOne, type).toBe(true);
    }
    const measure = vi.spyOn(document, "getElementById");
    vi.advanceTimersByTime(1000);

    expect(measure).not.toHaveBeenCalled();
  });
});
