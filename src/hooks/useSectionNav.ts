/**
 * 頁內選單的反白：點了哪一項就是哪一項；之後使用者自己捲，跟著捲到的那一區走。
 * 每次都當場量區塊的位置、不記下來：區塊各自載入，晚到的會把後面的推走。
 */

import { useCallback, useEffect, useRef, useState } from "react";

/** 點選之後捲動停了這麼久才算捲完。WebKit 較舊的版本沒有 scrollend 事件 */
const SETTLE_MS = 200;

/**
 * 而且再過這麼多格畫面都沒有捲。頁面停頓時計時照走，scroll 事件卻要等停頓完、更新畫面時才來；
 * 一點下去就停頓的話，WebKit 還會再晚兩格
 */
const SETTLE_FRAMES = 5;

/** 量到的位置與捲動距離帶小數，差這麼多以內當成同一個位置 */
const TOLERANCE_PX = 2;

/**
 * 差這麼多以內，可能是頁面進場的動畫（App.css 的 page-enter，從下面 8px 移上來）移的，不是使用者捲的。動畫還沒跑完就點選的話，
 * 捲動照當時的位置算，停下來時會差幾 px；捲到之後那一區也還會自己移。只認 TOLERANCE_PX 的話會當成使用者捲走了
 */
const ENTRANCE_TOLERANCE_PX = 8 + TOLERANCE_PX;

/**
 * 會捲動頁面的鍵：按下去就當成使用者自己捲（見 onUserScroll）。焦點在按鈕或欄位上時頁面不一定真的捲：
 * 停下來時點選的那一區在定位的話，反白會改回那一項
 */
const SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]);

/** 還能往下捲多少 */
function scrollLeft(): number {
  const root = document.documentElement;
  return root.scrollHeight - root.clientHeight - window.scrollY;
}

/** 捲到某一區時，區塊上緣離視窗頂端多遠。頂部列的高度由 CSS 的 scroll-margin-top 留，這裡讀同一個值 */
function landingTop(el: Element): number {
  return parseFloat(getComputedStyle(el).scrollMarginTop) || 0;
}

/**
 * 目前捲到哪一區：上緣已經到閱讀線的最後一區。閱讀線平常在捲到定位的高度；最後幾區下面剩不到一個畫面，
 * 再怎麼捲上緣也到不了那裡，所以最後一段路閱讀線跟著往下移，捲到底時在視窗底部，每一區都輪得到
 */
function sectionInView(ids: readonly string[]): string {
  const { clientHeight, scrollHeight } = document.documentElement;
  let current = ids[0];
  for (const id of ids) {
    const el = document.getElementById(id);
    if (!el) continue;
    const top = landingTop(el);
    const lastStretch = Math.min(scrollHeight - clientHeight, clientHeight - top);
    const progress = lastStretch > 0 ? Math.max(0, 1 - scrollLeft() / lastStretch) : 0;
    const line = top + TOLERANCE_PX + progress * (clientHeight - top);
    if (el.getBoundingClientRect().top <= line) current = id;
  }
  return current;
}

/** 停下來時的樣子：區塊上緣離視窗頂端多遠、整頁多高。使用者自己捲的話只有前者會變 */
interface Rest {
  top: number;
  pageHeight: number;
}

function restOf(el: Element): Rest {
  return {
    top: el.getBoundingClientRect().top,
    pageHeight: document.documentElement.scrollHeight,
  };
}

const isSame = (a: number, b: number, tolerance = TOLERANCE_PX) => Math.abs(a - b) <= tolerance;

/** 點選的那一項 */
interface Picked {
  id: string;
  /** 捲到之後停在哪裡，還在捲的時候是 null */
  rest: Rest | null;
  /** 點了之後使用者自己動過頁面：之後版面再變，不替他把畫面捲回來 */
  touched: boolean;
}

/** 已經捲到定位：上緣到了該到的高度，或下面沒得捲了 */
function hasArrived(el: Element): boolean {
  const toGo = Math.min(el.getBoundingClientRect().top - landingTop(el), scrollLeft());
  return Math.abs(toGo) <= ENTRANCE_TOLERANCE_PX;
}

/**
 * @param ids 區塊的 id，照畫面上的順序
 * @returns active：反白哪一項；goTo：點選某一項，捲到那一區
 */
export function useSectionNav(ids: readonly string[]) {
  const [active, setActive] = useState(ids[0]);
  const idsRef = useRef(ids);
  idsRef.current = ids;
  const picked = useRef<Picked | null>(null);
  const settleTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const settleFrame = useRef(0);

  const stopWaiting = useCallback(() => {
    clearTimeout(settleTimer.current);
    cancelAnimationFrame(settleFrame.current);
  }, []);

  const followScroll = useCallback(() => {
    picked.current = null;
    stopWaiting();
    setActive(sectionInView(idsRef.current));
  }, [stopWaiting]);

  const waitUntilSettled = useCallback(() => {
    stopWaiting();
    const item = picked.current;
    const el = item && document.getElementById(item.id);
    if (!el) return followScroll();
    // 現在就量，之後沒有再捲的話停的就是這裡。等完才量的話，剛載入的區塊可能已經把它推走、onLayout 還沒跑，
    // 會被當成使用者捲走了
    const now = restOf(el);
    const inPlace = item.rest
      ? isSame(now.top, item.rest.top, ENTRANCE_TOLERANCE_PX)
      : hasArrived(el);
    const onSettled = () => {
      // 停在別的地方：途中被使用者捲走了，或到了之後被推走了
      if (!inPlace) return followScroll();
      item.rest = now;
      setActive(item.id);
    };
    const waitFrames = (left: number) => {
      if (left === 0) return onSettled();
      settleFrame.current = requestAnimationFrame(() => waitFrames(left - 1));
    };
    settleTimer.current = setTimeout(() => waitFrames(SETTLE_FRAMES), SETTLE_MS);
  }, [followScroll, stopWaiting]);

  useEffect(() => {
    // 目標被推走了（上面的區塊晚載入）：對準新的位置，已經捲到了也一樣。直接跳過去：版面正在變時要 WebKit
    // 平滑捲動，它有時整個不捲，停在半路。跳完當下就在定位，不用等它停：等的話，使用者接著拖捲軸時反白會一直不動
    const aimAgain = (item: Picked, el: Element) => {
      el.scrollIntoView({ behavior: "instant" });
      item.rest = restOf(el);
      // 對準之前開始等的那一次，量的可能是還沒到定位的位置：不取消的話，等完會被當成捲走了
      stopWaiting();
    };
    const onScroll = () => {
      const item = picked.current;
      if (!item) return followScroll();
      if (!item.rest) {
        if (item.touched) setActive(sectionInView(idsRef.current));
        return waitUntilSettled();
      }
      const el = document.getElementById(item.id);
      if (!el) return followScroll();
      const now = restOf(el);
      // 停下來之後使用者動過頁面的話，頁尾附近的最後幾 px 也要跟著他走。頁高變了不算：多半是區塊載入、
      // 瀏覽器自己補捲，也可能是進場動畫還沒跑完時量的
      const byUser = item.touched && isSame(now.pageHeight, item.rest.pageHeight);
      const tolerance = byUser ? TOLERANCE_PX : ENTRANCE_TOLERANCE_PX;
      if (isSame(now.top, item.rest.top, tolerance)) return;
      // 內容變高變矮時瀏覽器自己也會捲（補捲、或夾在頁尾），可能比 onLayout 先到：那不是使用者捲的
      if (!item.touched && !isSame(now.pageHeight, item.rest.pageHeight)) aimAgain(item, el);
      else followScroll();
    };
    // 還沒捲到點選的那一區，使用者就自己捲了：反白當下就跟著走，不等停下來。只是碰了一下觸控板、頁面照樣捲到那一區的話，
    // 停下來後反白會改回點選的那一項
    const onUserScroll = () => {
      const item = picked.current;
      if (!item) return;
      item.touched = true;
      if (!item.rest) setActive(sectionInView(idsRef.current));
    };
    // 還在捲的時候不算動過頁面：選好之後常接著按 Tab，這時區塊晚載入還是要對準
    const onUserInput = () => {
      if (picked.current?.rest) picked.current.touched = true;
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (SCROLL_KEYS.has(event.key)) onUserScroll();
      else onUserInput();
    };
    const onLayout = () => {
      const item = picked.current;
      if (!item) return followScroll();
      // 使用者動過頁面就不捲：版面可能是他操作出來的（例如打開表單），捲了會把他正在看的拉走
      if (item.touched) return waitUntilSettled();
      const el = document.getElementById(item.id);
      if (!el) return followScroll();
      const now = restOf(el);
      // 變的是別的地方，那一區在畫面上沒有動：不用再捲
      if (item.rest && isSame(now.top, item.rest.top)) item.rest = now;
      else aimAgain(item, el);
    };
    // 視窗變矮時，停在頁尾的那一區離視窗頂端的距離不變，卻掉到畫面外：不看位置，一律重新對準
    const onResize = () => {
      const item = picked.current;
      const el = item && !item.touched && document.getElementById(item.id);
      if (el) aimAgain(item, el);
      else onLayout();
    };
    // jsdom 沒有 ResizeObserver
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(onLayout);
    observer?.observe(document.body);
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("wheel", onUserScroll, { passive: true });
    window.addEventListener("touchmove", onUserScroll, { passive: true });
    // capture：確認框裡的點擊與按鍵不會冒泡出來
    window.addEventListener("click", onUserInput, { capture: true });
    window.addEventListener("keydown", onKeyDown, { capture: true });
    window.addEventListener("resize", onResize);
    return () => {
      observer?.disconnect();
      stopWaiting();
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("wheel", onUserScroll);
      window.removeEventListener("touchmove", onUserScroll);
      window.removeEventListener("click", onUserInput, { capture: true });
      window.removeEventListener("keydown", onKeyDown, { capture: true });
      window.removeEventListener("resize", onResize);
    };
  }, [followScroll, stopWaiting, waitUntilSettled]);

  const goTo = useCallback(
    (id: string) => {
      picked.current = { id, rest: null, touched: false };
      setActive(id);
      const prefersReduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      document.getElementById(id)?.scrollIntoView({ behavior: prefersReduced ? "auto" : "smooth" });
      waitUntilSettled();
    },
    [waitUntilSettled]
  );

  return { active, goTo };
}
