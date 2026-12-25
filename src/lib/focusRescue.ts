/**
 * 焦點救援：拿著焦點的元素被移除（或被 Suspense 藏起來）時，焦點會掉到 body：畫面上看不出焦點在哪，報讀軟體失去位置，
 * WebKit 的下一次 Tab 還會從被移除元素的前一個兄弟（通常是前一列）開始。
 * 標記元素在 ref cleanup 時（元素還在文件裡）記下原位置與鄰列，等同一輪 commit 結束後的 microtask 看最終的 DOM，
 * 焦點真的掉了才依序嘗試落點。對話框陷阱還焦點的目標被移除時，也由這裡依同樣的規則接手。
 * 放好焦點之後的一小段時間，落點上的 Enter／Space 由擋重複當成重複（protectRescueLanding）。
 * 換頁與整頁換掉時落點是新頁的標題，它可能晚很多才掛上（頁面要先載入）：先記下「等標題接手」，由 PageTitle 掛上時取走
 * （requestPageLanding）。
 *
 * 標記：
 * - `data-focus-region`：區塊。限定鄰列與 next／prev／near 的範圍；區塊裡自己的 `data-focus-landing` 是 region 落點
 * - `data-focus-landing`（值為 `page` 的是頁首標題；app 發生錯誤的畫面是它自己的標題）：落點，要加 `tabIndex={-1}`
 * - `data-focus-row="群組"`：清單的一列。只找同群組的鄰列
 * - `data-focus-key`：列裡的控制項。落到鄰列時找同一個 key 的控制項
 * - `data-focus-name`：被 `@名稱` 指名的落點
 *
 * 純 DOM，不依賴 React。
 */
import { logger } from "../utils/logger";
import { isHeldRepeat, protectRescueLanding } from "./repeatKeyGuard";

export type FocusTarget =
  /** 相鄰列（先下一列、再上一列）：同 key 的控制項；列本身是 tabindex=-1 時落在列上 */
  | "row"
  /** 原位置之後第一個可 Tab 的元素，不出區塊 */
  | "next"
  /** 原位置之前最後一個可 Tab 的元素，不出區塊 */
  | "prev"
  /**
   * 離原位置最近的可 Tab 元素：從原位置所在的容器一層一層往外，每一層先找原位置之後的、再找之前的（由近到遠），
   * 不出區塊。最外層等於 next 再 prev
   */
  | "near"
  /** 區塊自己的落點：由內往外一層層試，第一個落得上去的 */
  | "region"
  /** 頁首標題 */
  | "page"
  /** `data-focus-name` 相同的元素：先找原本所在的區塊，再找整份文件 */
  | `@${string}`;

export interface FocusRescueOptions {
  /** 依序嘗試的落點。預設 ["row", "region"]（不是列的元素沒有鄰列，等於只試區塊） */
  to?: readonly FocusTarget[];
  /** 執行時才評估；回傳 false 就不救（例如虛擬清單捲出畫面而卸載的列，資料其實還在） */
  when?: () => boolean;
}

// 沒有 href 的 a、type=hidden 的 input 不必排除：對它們呼叫 focus() 不會生效，tryFocus 會換下一個
const TABBABLE =
  'a, button, input, select, textarea, summary, [contenteditable="true"], [tabindex]';

interface Level {
  parent: ParentNode;
  /** 這一層的元素前面所有的兄弟，由近到遠 */
  prevSibs: Node[];
}

interface Plan {
  /** 標記的元素 */
  el: HTMLElement;
  /** 元素的祖先數：同一輪有多份計畫（巢狀的標記元素一起卸載）時，內層先試 */
  depth: number;
  /** 焦點所在控制項的 data-focus-key */
  key: string | null;
  rows: { next?: HTMLElement; prev?: HTMLElement };
  /** 元素與各層祖先在父層裡的位置，直到 body */
  chain: Level[];
  /** 由內到外 */
  regions: HTMLElement[];
  to: readonly FocusTarget[];
  when?: () => boolean;
}

interface Position {
  parent: ParentNode;
  /** 原位置前面最近一個還在的兄弟；null 表示原位置在 parent 的開頭 */
  anchor: Node | null;
}

let queue: Plan[] = [];
const returnTargets = new Set<Element>();
const returnPlans = new Map<Element, Plan>();
/** 作用中的對話框陷阱，由下到上 */
const traps: HTMLElement[] = [];
/** 等新頁的標題掛上時接手焦點（見 requestPageLanding） */
let pendingPageLanding = false;

/**
 * 使用者在標題掛上之前自己動了焦點、按了滑鼠或按了鍵，標題掛上時就不再搶。按住不放的重複不算：
 * 觸發換頁的那一下若還按著，之後送來的都是重複。
 * 用 capture：通知在自己的 keydown handler 裡換頁，同一個 keydown 之後才走到 document，掛 bubble 的話剛記下的就被清掉
 */
function expirePendingPageLanding(e: Event) {
  if (isHeldRepeat(e)) return;
  pendingPageLanding = false;
}
for (const type of ["focusin", "pointerdown", "keydown"]) {
  document.addEventListener(type, expirePendingPageLanding, true);
}

function hiddenByAncestor(node: Element): boolean {
  // 不用 checkVisibility：jsdom 與較舊的 WKWebView 沒有
  for (let e: Element | null = node; e; e = e.parentElement) {
    if (getComputedStyle(e).display === "none") return true;
  }
  return false;
}

/** 焦點掉了：在 body 上，或留在被藏起來（祖先 display:none）的元素上 */
export function lost(): boolean {
  const active = document.activeElement;
  return active === null || active === document.body || hiddenByAncestor(active);
}

const following = (from: Node, node: Node) =>
  (from.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

/** 包住元素的區塊，由內到外 */
function ancestorRegions(el: HTMLElement): HTMLElement[] {
  const regions: HTMLElement[] = [];
  let region = el.parentElement?.closest<HTMLElement>("[data-focus-region]");
  while (region) {
    regions.push(region);
    region = region.parentElement?.closest<HTMLElement>("[data-focus-region]");
  }
  return regions;
}

/** 文件順序上的相鄰列：同一群組，不算一起被移除的子孫與包住它的祖先（樹的父節點） */
function neighbours(scope: ParentNode | null, row: HTMLElement): Plan["rows"] {
  const group = row.getAttribute("data-focus-row");
  const others = Array.from(scope?.querySelectorAll<HTMLElement>("[data-focus-row]") ?? []).filter(
    (r) => r.getAttribute("data-focus-row") === group && !row.contains(r) && !r.contains(row)
  );
  let prev: HTMLElement | undefined;
  for (const r of others) {
    if (following(row, r)) return { next: r, prev };
    prev = r;
  }
  return { prev };
}

function capture(el: HTMLElement, focused: Element, options: FocusRescueOptions): Plan {
  const keyEl = focused.closest("[data-focus-key]");
  // 鄰列的範圍：所在的區塊；沒有區塊時只看同一個父元素底下（同一頁可能有好幾份沒標區塊的清單）
  const scope = el.parentElement?.closest("[data-focus-region]") ?? el.parentElement;
  const chain: Level[] = [];
  for (let n: Node = el; n.parentNode && n !== document.body; n = n.parentNode) {
    const prevSibs: Node[] = [];
    for (let s = n.previousSibling; s; s = s.previousSibling) prevSibs.push(s);
    chain.push({ parent: n.parentNode, prevSibs });
  }
  return {
    el,
    depth: chain.length,
    // 外層剛好帶 key 的不算：那不是這一列的控制項
    key: keyEl && el.contains(keyEl) ? keyEl.getAttribute("data-focus-key") : null,
    rows: neighbours(scope, el),
    chain,
    regions: ancestorRegions(el),
    to: options.to ?? ["row", "region"],
    when: options.when,
  };
}

/** 給 ref cleanup 呼叫（useFocusRescue 用）。這時元素還在文件裡，但不一定是要被移除（Suspense 隱藏、StrictMode） */
export function detachFocusRescue(el: HTMLElement, options: FocusRescueOptions): void {
  // 對話框開著時被移除的還焦點目標：陷阱關閉、還不回去時照這份計畫走
  for (const target of returnTargets) {
    if (el.contains(target)) returnPlans.set(target, capture(el, target, options));
  }
  const active = document.activeElement;
  if (active && el.contains(active)) schedule(capture(el, active, options));
}

function schedule(plan: Plan) {
  // 同一輪 commit 的計畫合併成一個 microtask：那時 DOM 已是最終狀態，新插入的節點也能當落點
  if (queue.push(plan) === 1) queueMicrotask(flush);
}

const shouldRun = (plan: Plan) => plan.when?.() ?? true;

function flush() {
  const plans = queue.sort((a, b) => b.depth - a.depth);
  queue = [];
  // 陷阱、autoFocus 或別的程式已經放好焦點；StrictMode 多跑的那一輪 ref cleanup 也停在這裡
  if (!lost()) return;
  // 整棵樹都卸載了（測試 cleanup、整個 root unmount）：沒有東西可救，也不必警告
  const live = plans.filter((p) =>
    p.chain.some((l) => l.parent !== document.body && l.parent.isConnected)
  );
  // 外層說不救（例如虛擬清單捲出畫面、資料還在）時，跟著一起卸載的內層也不救：內層先試，不擋的話會照它自己的規則移走焦點。
  // contains 也算自己：說不救的那份本身也略過
  const vetoed = live.filter((p) => !shouldRun(p));
  let attempted = false;
  for (const plan of live) {
    if (vetoed.some((v) => v.el.contains(plan.el))) continue;
    attempted = true;
    if (execute(plan)) return;
    // 頁首標題還沒掛上（新頁還在載入、整頁換成了載入中）：等它掛上時接手
    if (plan.to.includes("page")) pendingPageLanding = true;
  }
  // 等著標題接手時不算找不到：換頁時舊頁裡的落點本來就都不在了
  if (attempted && !pendingPageLanding) logger.warn("[focusRescue] 找不到落點", live);
}

function execute(plan: Plan): boolean {
  for (const target of plan.to) {
    for (const candidate of candidates(target, plan)) {
      if (!tryFocus(candidate)) continue;
      // 落點常常可以觸發，焦點又可能在使用者看清楚之前就到了：連按兩下的第二下不能按到它
      protectRescueLanding(candidate);
      return true;
    }
  }
  return false;
}

function tryFocus(c: Element): boolean {
  // c 已經拿著焦點，只會是被藏起來的那個：再 focus 不會生效，activeElement 卻等於 c，會被當成成功。
  // SVG 不當落點（recharts 的圖表可以聚焦，但不是操作的地方）；inert 裡的元素瀏覽器不讓它聚焦，jsdom 會，這裡自己排除
  if (c === document.activeElement || !(c instanceof HTMLElement) || c.closest("[inert]")) {
    return false;
  }
  const trap = getTopLiveTrap();
  // 對話框開著：只能落在最上層的框裡，框外的焦點由陷阱的 Tab 處理拉回框內
  if (trap && !trap.contains(c)) return false;
  // 使用者可能已經捲到別處，不把落點捲進視野
  c.focus({ preventScroll: true });
  // hidden、display:none、停用的元素 focus 不會生效：沒變就換下一個
  return document.activeElement === c;
}

/** 原位置：由內往外第一層父節點還在的，用前面最近一個還在的兄弟；兄弟都不在了就是父節點的開頭 */
function position(plan: Plan): Position | null {
  for (const level of plan.chain) {
    if (!level.parent.isConnected) continue;
    const anchor = level.prevSibs.find((s) => s.parentNode === level.parent);
    return { parent: level.parent, anchor: anchor ?? null };
  }
  return null;
}

function isAfter(node: Node, { parent, anchor }: Position): boolean {
  // anchor 的子孫在原位置之前
  if (anchor) return following(anchor, node) && !anchor.contains(node);
  return following(parent, node);
}

/** next／prev／near 的範圍：由內往外第一個還在的區塊，沒有就整頁 */
const boundOf = (plan: Plan): HTMLElement =>
  plan.regions.find((r) => r.isConnected) ?? document.body;

const tabbablesIn = (root: ParentNode) =>
  Array.from(root.querySelectorAll(TABBABLE)).filter((c) => c.getAttribute("tabindex") !== "-1");

const withAttr = (root: ParentNode, attr: string, value: string | null) =>
  Array.from(root.querySelectorAll(`[${attr}]`)).filter((e) => e.getAttribute(attr) === value);

/** 區塊自己的落點：不拿巢狀區塊的 */
const ownLanding = (region: HTMLElement) =>
  Array.from(region.querySelectorAll("[data-focus-landing]")).find(
    (l) => l.closest("[data-focus-region]") === region
  );

function* candidates(target: FocusTarget, plan: Plan): Generator<Element> {
  switch (target) {
    case "row":
      for (const r of [plan.rows.next, plan.rows.prev]) {
        if (!r) continue;
        yield* withAttr(r, "data-focus-key", plan.key).slice(0, 1);
        // 列本身是落點；同 key 的控制項不能聚焦（例如停用）時也退到它
        if (r.getAttribute("tabindex") === "-1") yield r;
      }
      return;
    case "next":
    case "prev": {
      const pos = position(plan);
      if (!pos) return;
      const list = tabbablesIn(boundOf(plan)).filter(
        (c) => isAfter(c, pos) === (target === "next")
      );
      yield* target === "next" ? list : list.reverse();
      return;
    }
    case "near": {
      const pos = position(plan);
      if (!pos) return;
      // 只在區塊裡找：走出區塊之後的每一層都沒有還沒給過的
      const all = tabbablesIn(boundOf(plan));
      // 一層一層往外：換上的內容沒有可 Tab 的元素時（圖表不當落點），同一個容器裡前面的控制項比容器外的近；
      // 直接在整個區塊裡找下一個的話會跳到下一張卡片，可能在畫面外。內層試過的不再試：落不了的還是落不了
      let searched: Node | null = null;
      for (let level: Node | null = pos.parent; level; level = level.parentNode) {
        const container: Node = level;
        const inner: Node | null = searched;
        const here = all.filter((c) => container.contains(c) && !inner?.contains(c));
        yield* here.filter((c) => isAfter(c, pos));
        yield* here.filter((c) => !isAfter(c, pos)).reverse();
        searched = level;
      }
      return;
    }
    case "region":
      for (const r of plan.regions) {
        const landing = ownLanding(r);
        if (landing) yield landing;
      }
      return;
    case "page":
      yield* document.querySelectorAll('[data-focus-landing="page"]');
      return;
    default: {
      const name = target.slice(1);
      for (const r of plan.regions) yield* withAttr(r, "data-focus-name", name);
      yield* withAttr(document, "data-focus-name", name);
    }
  }
}

/**
 * 換頁時呼叫（App 的 handlePageChange）：新頁的標題掛上時，焦點若掉了（舊頁連同拿著焦點的控制項一起不在、
 * 或被 Suspense 藏起來）就落到標題。第一次造訪的頁面要先載入、中間還可能經過載入畫面，等不到同一輪的 microtask；
 * 造訪過的頁也靠它（例如在儀表板的警報卡片上按 Enter 換到設定頁）
 */
export function requestPageLanding(): void {
  pendingPageLanding = true;
}

/** PageTitle 掛上時呼叫：有等著接手的就取走（只有一個標題拿得到） */
export function takePendingPageLanding(): boolean {
  const pending = pendingPageLanding;
  pendingPageLanding = false;
  return pending;
}

/** 模組層級的 ref（選項不會變時用）。回傳的函式引用穩定，重新 render 不會觸發 ref cleanup */
export function focusRescueRef(options: FocusRescueOptions = {}) {
  return (el: HTMLElement | null) => (el ? () => detachFocusRescue(el, options) : undefined);
}

/** useFocusTrap 打開時登記還焦點的目標 */
export function registerReturnTarget(el: Element): void {
  returnTargets.add(el);
}

/** useFocusTrap 關閉時取消登記，連同這段期間記下的計畫 */
export function unregisterReturnTarget(el: Element): void {
  returnTargets.delete(el);
  returnPlans.delete(el);
}

/** useFocusTrap 還焦點之後呼叫：目標在框開著時被移除、焦點沒還回去，就照移除時記下的計畫走。回傳有沒有落到 */
export function runReturnPlan(el: Element): boolean {
  const plan = returnPlans.get(el);
  return plan !== undefined && lost() && shouldRun(plan) && execute(plan);
}

/** useFocusTrap 打開時把對話框疊到最上層 */
export function pushTrap(el: HTMLElement): void {
  traps.push(el);
}

/** useFocusTrap 關閉時把這個對話框從疊著的裡面拿掉，不在最上層也可以 */
export function removeTrap(el: HTMLElement): void {
  const index = traps.lastIndexOf(el);
  if (index !== -1) traps.splice(index, 1);
}

/** 由上往下第一個還在文件裡的陷阱：呼叫端另有條件控制渲染時，容器可能已經被移走 */
export function getTopLiveTrap(): HTMLElement | undefined {
  for (let i = traps.length - 1; i >= 0; i--) if (traps[i].isConnected) return traps[i];
  return undefined;
}

/** 只有最上層的陷阱處理 Tab：疊著兩個對話框時，底下那個會把上層的焦點當成「在框外」搶回去 */
export function isTopTrap(el: HTMLElement): boolean {
  return traps[traps.length - 1] === el;
}

/** src/test/setup.ts 的 afterEach 用：還焦點的目標與計畫、等標題接手都是模組層級的，不清會留給下一條測試 */
export function resetFocusRescueForTests(): void {
  returnTargets.clear();
  returnPlans.clear();
  pendingPageLanding = false;
}
