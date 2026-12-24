/**
 * 拿著焦點的元素被移除時，焦點移到哪裡。不經 React，照 React 刪除元素的順序呼叫：
 * 先跑 ref cleanup（元素還在文件裡），再移除元素，最後等排程的 microtask 跑完。
 *
 * jsdom 對 hidden、display:none 與 disabled 的元素呼叫 focus() 不會生效，跟瀏覽器一樣。下面兩種由程式排除：
 * inert 裡的元素，瀏覽器不讓它聚焦、jsdom 會；帶 tabindex 的 SVG 兩邊都能聚焦，但圖表不是操作的地方。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  detachFocusRescue,
  focusRescueRef,
  getTopLiveTrap,
  pushTrap,
  registerReturnTarget,
  removeTrap,
  requestPageLanding,
  runReturnPlan,
  takePendingPageLanding,
  unregisterReturnTarget,
  type FocusRescueOptions,
} from "../focusRescue";
import { logger } from "../../utils/logger";
import { isHeldRepeat } from "../repeatKeyGuard";

function mount(html: string) {
  document.body.innerHTML = html.replace(/>\s+</g, "><").trim();
}

function byId(id: string): HTMLElement {
  const el = document.getElementById(id);
  if (!el) throw new Error(`#${id} is not in the document`);
  return el;
}

/** React 刪除元素的順序：ref cleanup 時元素還在，之後才移除 */
function removeWithRescue(id: string, options: FocusRescueOptions = {}) {
  const el = byId(id);
  focusRescueRef(options)(el)?.();
  el.remove();
}

/** 等一個 macrotask：排程的 microtask 一定已經跑完 */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const openedTraps: HTMLElement[] = [];
function openTrap(el: HTMLElement) {
  pushTrap(el);
  openedTraps.push(el);
}

afterEach(() => {
  for (const trap of openedTraps.splice(0)) removeTrap(trap);
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

const ROWS = `
  <section data-focus-region>
    <h2 id="heading" tabindex="-1" data-focus-landing>Rules</h2>
    <div id="r1" data-focus-row="rule"><button id="e1">Edit</button><button id="d1" data-focus-key="delete">Delete</button></div>
    <div id="r2" data-focus-row="rule"><button id="e2">Edit</button><button id="d2" data-focus-key="delete">Delete</button></div>
    <div id="r3" data-focus-row="rule"><button id="e3">Edit</button><button id="d3" data-focus-key="delete">Delete</button></div>
  </section>`;

describe("row", () => {
  it("lands on the same control in the next row", async () => {
    mount(ROWS);
    byId("d1").focus();

    removeWithRescue("r1");
    await settle();

    expect(byId("d2")).toHaveFocus();
  });

  it("lands on the same control in the previous row when there is no next row", async () => {
    mount(ROWS);
    byId("d3").focus();

    removeWithRescue("r3");
    await settle();

    expect(byId("d2")).toHaveFocus();
  });

  it("lands on the region heading after the last row is removed", async () => {
    mount(`
      <section data-focus-region>
        <h2 id="heading" tabindex="-1" data-focus-landing>Rules</h2>
        <div id="r1" data-focus-row="rule"><button id="d1" data-focus-key="delete">Delete</button></div>
      </section>`);
    byId("d1").focus();

    removeWithRescue("r1");
    await settle();

    expect(byId("heading")).toHaveFocus();
  });

  it("lands on the next row's container when the control has no key", async () => {
    mount(`
      <section data-focus-region>
        <div id="r1" data-focus-row="tag" tabindex="-1"><button id="x1">Remove</button></div>
        <div id="r2" data-focus-row="tag" tabindex="-1"><button id="x2">Remove</button></div>
      </section>`);
    byId("x1").focus();

    removeWithRescue("r1");
    await settle();

    expect(byId("r2")).toHaveFocus();
  });

  it("falls back to the next row's container when its same-key control is disabled", async () => {
    mount(`
      <section data-focus-region>
        <div id="r1" data-focus-row="repo" tabindex="-1"><button id="d1" data-focus-key="remove">Remove</button></div>
        <div id="r2" data-focus-row="repo" tabindex="-1"><button id="d2" data-focus-key="remove" disabled>Remove</button></div>
      </section>`);
    byId("d1").focus();

    removeWithRescue("r1");
    await settle();

    expect(byId("r2")).toHaveFocus();
  });

  it("moves on to the previous row when the next row's control cannot take focus", async () => {
    mount(`
      <section data-focus-region>
        <div id="r1" data-focus-row="rule"><button id="d1" data-focus-key="delete">Delete</button></div>
        <div id="r2" data-focus-row="rule"><button id="d2" data-focus-key="delete">Delete</button></div>
        <div id="r3" data-focus-row="rule"><button id="d3" data-focus-key="delete" disabled>Delete</button></div>
      </section>`);
    byId("d2").focus();

    removeWithRescue("r2");
    await settle();

    expect(byId("d1")).toHaveFocus();
  });

  it("only tries the row's first same-key control, not its children's", async () => {
    // 樹的下一個節點自己的 × 停用：它子節點的 × 是另一個項目，焦點不移過去
    mount(`
      <div data-focus-region>
        <div id="n0" data-focus-row="node"><button id="d0" data-focus-key="delete">Delete</button></div>
        <div id="n1" data-focus-row="node"><button id="d1" data-focus-key="delete">Delete</button></div>
        <div id="n2" data-focus-row="node">
          <button id="d2" data-focus-key="delete" disabled>Delete</button>
          <div><div id="n2a" data-focus-row="node"><button id="d2a" data-focus-key="delete">Delete</button></div></div>
        </div>
      </div>`);
    byId("d1").focus();

    removeWithRescue("n1");
    await settle();

    expect(byId("d0")).toHaveFocus();
  });

  it("only looks at rows of the same group", async () => {
    mount(`
      <section data-focus-region>
        <div id="a1" data-focus-row="a"><button id="da1" data-focus-key="delete">Delete</button></div>
        <div id="b1" data-focus-row="b"><button id="db1" data-focus-key="delete">Delete</button></div>
        <div id="a2" data-focus-row="a"><button id="da2" data-focus-key="delete">Delete</button></div>
      </section>`);
    byId("da1").focus();

    removeWithRescue("a1");
    await settle();

    expect(byId("da2")).toHaveFocus();
  });

  it("only matches the exact key", async () => {
    mount(`
      <section data-focus-region>
        <div id="r1" data-focus-row="rule"><button id="d1" data-focus-key="delete">Delete</button></div>
        <div id="r2" data-focus-row="rule">
          <button id="x2" data-focus-key="delete-all">Delete all</button>
          <button id="d2" data-focus-key="delete">Delete</button>
        </div>
      </section>`);
    byId("d1").focus();

    removeWithRescue("r1");
    await settle();

    expect(byId("d2")).toHaveFocus();
  });

  it("does not borrow a key from outside the removed element", async () => {
    // 焦點所在的按鈕沒有 key，外層剛好有：那不是這一列的控制項，鄰列不該找同 key 的
    mount(`
      <section data-focus-region data-focus-key="delete">
        <div id="r1" data-focus-row="tag" tabindex="-1"><button id="x1">Remove</button></div>
        <div id="r2" data-focus-row="tag" tabindex="-1"><button id="d2" data-focus-key="delete">Delete</button></div>
      </section>`);
    byId("x1").focus();

    removeWithRescue("r1");
    await settle();

    expect(byId("r2")).toHaveFocus();
  });

  it("skips rows removed together with it (descendants)", async () => {
    // 樹：刪展開中的父節點，子節點一起被移除，鄰列是父節點之後的兄弟
    mount(`
      <div data-focus-region>
        <h3 id="heading" tabindex="-1" data-focus-landing>Categories</h3>
        <div id="n0" data-focus-row="node"><button id="d0" data-focus-key="delete">Delete</button></div>
        <div id="n1" data-focus-row="node">
          <button id="d1" data-focus-key="delete">Delete</button>
          <div><div id="n1a" data-focus-row="node"><button id="d1a" data-focus-key="delete">Delete</button></div></div>
        </div>
        <div id="n2" data-focus-row="node"><button id="d2" data-focus-key="delete">Delete</button></div>
      </div>`);
    byId("d1").focus();

    removeWithRescue("n1");
    await settle();

    expect(byId("d2")).toHaveFocus();
  });

  it("does not land on the parent node (ancestors are not neighbours)", async () => {
    mount(`
      <div data-focus-region>
        <h3 id="heading" tabindex="-1" data-focus-landing>Categories</h3>
        <div id="n1" data-focus-row="node">
          <button id="d1" data-focus-key="delete">Delete</button>
          <div><div id="n1a" data-focus-row="node"><button id="d1a" data-focus-key="delete">Delete</button></div></div>
        </div>
      </div>`);
    byId("d1a").focus();

    removeWithRescue("n1a");
    await settle();

    expect(byId("heading")).toHaveFocus();
  });

  it("searches neighbours across the whole region", async () => {
    mount(`
      <div data-focus-region>
        <ul><li id="a1" data-focus-row="item"><button id="da1" data-focus-key="delete">Delete</button></li>
            <li id="a2" data-focus-row="item"><button id="da2" data-focus-key="delete">Delete</button></li></ul>
        <ul><li id="b1" data-focus-row="item"><button id="db1" data-focus-key="delete">Delete</button></li></ul>
      </div>`);
    byId("da2").focus();

    removeWithRescue("a2");
    await settle();

    expect(byId("db1")).toHaveFocus();
  });

  it("searches neighbours only under the same parent when there is no region", async () => {
    mount(`
      <ul><li id="a1" data-focus-row="item"><button id="da1" data-focus-key="delete">Delete</button></li>
          <li id="a2" data-focus-row="item"><button id="da2" data-focus-key="delete">Delete</button></li></ul>
      <ul><li id="b1" data-focus-row="item"><button id="db1" data-focus-key="delete">Delete</button></li></ul>`);
    byId("da2").focus();

    removeWithRescue("a2");
    await settle();

    expect(byId("da1")).toHaveFocus();
  });
});

describe("next / prev", () => {
  const FLAT = `
    <section data-focus-region>
      <button id="b1">One</button>
      <button id="b2">Two</button>
      <div id="el"><button id="inside">Retry</button></div>
      <button id="b3">Three</button>
      <button id="b4">Four</button>
    </section>`;

  it("next lands on the first tabbable element after the removed one", async () => {
    mount(FLAT);
    byId("inside").focus();

    removeWithRescue("el", { to: ["next"] });
    await settle();

    expect(byId("b3")).toHaveFocus();
  });

  it("prev lands on the nearest tabbable element before the removed one", async () => {
    mount(FLAT);
    byId("inside").focus();

    removeWithRescue("el", { to: ["prev"] });
    await settle();

    expect(byId("b2")).toHaveFocus();
  });

  it("skips elements inside the previous sibling when looking for next", async () => {
    mount(`
      <section data-focus-region>
        <div><button id="before">Before</button></div>
        <div id="el"><button id="inside">Retry</button></div>
        <button id="after">After</button>
      </section>`);
    byId("inside").focus();

    removeWithRescue("el", { to: ["next"] });
    await settle();

    expect(byId("after")).toHaveFocus();
  });

  it("does not leave the region", async () => {
    mount(`
      <section data-focus-region>
        <h2 id="heading" tabindex="-1" data-focus-landing>Section</h2>
        <div id="el"><button id="inside">Retry</button></div>
      </section>
      <button id="outside">Outside</button>`);
    byId("inside").focus();

    removeWithRescue("el", { to: ["next", "region"] });
    await settle();

    expect(byId("heading")).toHaveFocus();
  });

  it("uses the next region out when the inner region went away too", async () => {
    mount(`
      <section data-focus-region>
        <div id="inner" data-focus-region><div id="el"><button id="inside">Retry</button></div></div>
        <button id="after">After</button>
      </section>
      <button id="outside">Outside</button>`);
    byId("inside").focus();

    focusRescueRef({ to: ["next"] })(byId("el"))?.();
    byId("inner").remove();
    await settle();

    expect(byId("after")).toHaveFocus();
  });

  it.each([
    ["a link", '<a id="target" href="#x">Link</a>'],
    ["a button", '<button id="target">Button</button>'],
    ["an input", '<input id="target" />'],
    ["a select", '<select id="target"><option>One</option></select>'],
    ["a textarea", '<textarea id="target"></textarea>'],
    ["a summary", '<details><summary id="target">More</summary>Body</details>'],
    ["an editable element", '<div id="target" contenteditable="true">Text</div>'],
    ["an element with tabindex 0", '<div id="target" tabindex="0">Card</div>'],
  ])("next can land on %s", async (_, html) => {
    mount(`
      <section data-focus-region>
        <div id="el"><button id="inside">Retry</button></div>
        ${html}
        <button id="fallback">Fallback</button>
      </section>`);
    byId("inside").focus();

    removeWithRescue("el", { to: ["next"] });
    await settle();

    expect(byId("target")).toHaveFocus();
  });

  it("skips elements that cannot be tabbed to", async () => {
    mount(`
      <section data-focus-region>
        <div id="el"><button id="inside">Retry</button></div>
        <span id="programmatic" tabindex="-1">Status</span>
        <button id="disabled" disabled>Disabled</button>
        <button id="hidden" hidden>Hidden</button>
        <div style="display: none"><button id="undisplayed">Undisplayed</button></div>
        <div inert><button id="inert">Inert</button></div>
        <svg tabindex="0" id="chart"></svg>
        <a id="anchor-without-href">No href</a>
        <input type="hidden" id="hidden-input" />
        <button id="target">Target</button>
      </section>`);
    byId("inside").focus();

    removeWithRescue("el", { to: ["next"] });
    await settle();

    expect(byId("target")).toHaveFocus();
  });

  describe("when siblings were removed in the same commit", () => {
    it("uses the nearest previous sibling that is still there", async () => {
      mount(`
        <section data-focus-region>
          <button id="b1">One</button>
          <button id="banner">Banner</button>
          <div id="el"><button id="inside">Retry</button></div>
          <button id="b3">Three</button>
        </section>`);
      byId("inside").focus();

      focusRescueRef({ to: ["prev"] })(byId("el"))?.();
      byId("banner").remove();
      byId("el").remove();
      await settle();

      expect(byId("b1")).toHaveFocus();
    });

    it("uses the start of the parent when all previous siblings are gone", async () => {
      mount(`
        <section data-focus-region>
          <button id="before">Before</button>
          <div id="parent" tabindex="0">
            <button id="s1">One</button>
            <div id="el"><button id="inside">Retry</button></div>
            <button id="s2">Two</button>
          </div>
        </section>`);
      byId("inside").focus();

      focusRescueRef({ to: ["prev"] })(byId("el"))?.();
      byId("s1").remove();
      byId("el").remove();
      await settle();

      // 原位置在 parent 的開頭：往前第一個是 parent 自己
      expect(byId("parent")).toHaveFocus();
    });

    it("climbs to the first level whose parent is still there", async () => {
      mount(`
        <section data-focus-region>
          <button id="b0">Zero</button>
          <div id="wrapper"><button id="s1">One</button><div id="el"><button id="inside">Retry</button></div></div>
          <button id="b2">Two</button>
        </section>`);
      byId("inside").focus();

      focusRescueRef({ to: ["next"] })(byId("el"))?.();
      byId("wrapper").remove();
      await settle();

      expect(byId("b2")).toHaveFocus();
    });
  });
});

describe("near", () => {
  it("takes what comes after it in the same container first", async () => {
    mount(`
      <section data-focus-region>
        <div id="box">
          <button id="before">Before</button>
          <div id="el"><button id="inside">Retry</button></div>
          <button id="after">After</button>
        </div>
        <button id="outer-after">Outer after</button>
      </section>`);
    byId("inside").focus();

    removeWithRescue("el", { to: ["near"] });
    await settle();

    expect(byId("after")).toHaveFocus();
  });

  it("takes the nearest element before it in the same container when nothing there comes after", async () => {
    // 例如換上的內容沒有控制項：同一張卡片前面的控制項，比下一張卡片近
    mount(`
      <section data-focus-region>
        <div id="box">
          <button id="far">Far</button>
          <button id="nearest">Nearest</button>
          <div id="el"><button id="inside">Retry</button></div>
          <p>Chart</p>
        </div>
        <button id="outer-after">Outer after</button>
      </section>`);
    byId("inside").focus();

    removeWithRescue("el", { to: ["near"] });
    await settle();

    expect(byId("nearest")).toHaveFocus();
  });

  it("moves out a level only when the container has nothing to take focus", async () => {
    mount(`
      <section data-focus-region>
        <div id="card">
          <button id="card-before">Card before</button>
          <div id="box"><span>Text</span><div id="el"><button id="inside">Retry</button></div></div>
          <button id="card-after">Card after</button>
        </div>
        <button id="outer-after">Outer after</button>
      </section>`);
    byId("inside").focus();

    removeWithRescue("el", { to: ["near"] });
    await settle();

    expect(byId("card-after")).toHaveFocus();
  });

  it("does not try the inner container's elements again on the way out", async () => {
    // 內層試過、落不了的元素，往外一層時不再試一次
    mount(`
      <section data-focus-region>
        <button id="target">Target</button>
        <div id="box">
          <div id="el"><button id="inside">Retry</button></div>
          <button id="stuck" disabled>Stuck</button>
        </div>
      </section>`);
    byId("inside").focus();
    const stuck = vi.spyOn(byId("stuck"), "focus");

    removeWithRescue("el", { to: ["near"] });
    await settle();

    expect(byId("target")).toHaveFocus();
    expect(stuck).toHaveBeenCalledTimes(1);
  });

  it("does not leave the region", async () => {
    mount(`
      <section data-focus-region>
        <h2 id="heading" tabindex="-1" data-focus-landing>Section</h2>
        <div><div id="el"><button id="inside">Retry</button></div></div>
      </section>
      <button id="outside">Outside</button>`);
    byId("inside").focus();

    removeWithRescue("el", { to: ["near", "region"] });
    await settle();

    expect(byId("heading")).toHaveFocus();
  });

  it.each([
    [
      "something after it",
      `<button id="b1">One</button>
       <div><div><div id="el"><button id="inside">Retry</button></div></div></div>
       <button id="b2">Two</button>`,
      "b2",
    ],
    [
      "nothing after it",
      `<button id="b1">One</button>
       <button id="b2">Two</button>
       <div><div><div id="el"><button id="inside">Retry</button></div></div></div>`,
      "b2",
    ],
  ])("lands where next then prev would when only the region has %s", async (_, html, expected) => {
    const landing = async (to: FocusRescueOptions["to"]) => {
      mount(`<section data-focus-region>${html}</section>`);
      byId("inside").focus();
      removeWithRescue("el", { to });
      await settle();
      return document.activeElement?.id;
    };

    expect(await landing(["near"])).toBe(expected);
    expect(await landing(["next", "prev"])).toBe(expected);
  });

  it("skips charts and elements that cannot be tabbed to", async () => {
    mount(`
      <section data-focus-region>
        <div id="box">
          <button id="before">Before</button>
          <div id="el"><button id="inside">Retry</button></div>
          <svg tabindex="0" id="chart"></svg>
          <span id="status" tabindex="-1">Status</span>
        </div>
        <button id="outer-after">Outer after</button>
      </section>`);
    byId("inside").focus();

    removeWithRescue("el", { to: ["near"] });
    await settle();

    expect(byId("before")).toHaveFocus();
  });
});

describe("region", () => {
  it("uses the innermost region that is still there", async () => {
    mount(`
      <main data-focus-region>
        <h1 id="outer" tabindex="-1" data-focus-landing>Page</h1>
        <section id="inner" data-focus-region>
          <h2 id="inner-heading" tabindex="-1" data-focus-landing>Section</h2>
          <div id="el"><button id="inside">Remove</button></div>
        </section>
      </main>`);
    byId("inside").focus();

    removeWithRescue("el", { to: ["region"] });
    await settle();

    expect(byId("inner-heading")).toHaveFocus();
  });

  it("falls back to the outer region when the inner one was removed too", async () => {
    mount(`
      <main data-focus-region>
        <h1 id="outer" tabindex="-1" data-focus-landing>Page</h1>
        <section id="inner" data-focus-region>
          <h2 id="inner-heading" tabindex="-1" data-focus-landing>Section</h2>
          <div id="el"><button id="inside">Remove</button></div>
        </section>
      </main>`);
    byId("inside").focus();

    focusRescueRef({ to: ["region"] })(byId("el"))?.();
    byId("inner").remove();
    await settle();

    expect(byId("outer")).toHaveFocus();
  });

  it("does not take the landing of a nested region", async () => {
    mount(`
      <section data-focus-region>
        <div data-focus-region><h3 id="nested-heading" tabindex="-1" data-focus-landing>Exclusions</h3></div>
        <div id="el"><button id="inside">Remove</button></div>
        <h2 id="own-heading" tabindex="-1" data-focus-landing>Interests</h2>
      </section>`);
    byId("inside").focus();

    removeWithRescue("el", { to: ["region"] });
    await settle();

    expect(byId("own-heading")).toHaveFocus();
  });
});

describe("page", () => {
  it("lands on the page title, not on other landings", async () => {
    mount(`
      <h3 id="section-heading" tabindex="-1" data-focus-landing>Section</h3>
      <h1 id="title" tabindex="-1" data-focus-landing="page">Page</h1>
      <div><div id="el"><button id="inside">Remove</button></div></div>`);
    byId("inside").focus();

    removeWithRescue("el", { to: ["page"] });
    await settle();

    expect(byId("title")).toHaveFocus();
  });

  it("skips a page title that is hidden", async () => {
    mount(`
      <div style="display: none"><h1 id="old" tabindex="-1" data-focus-landing="page">Old</h1></div>
      <h1 id="new" tabindex="-1" data-focus-landing="page">New</h1>
      <div><div id="el"><button id="inside">Remove</button></div></div>`);
    byId("inside").focus();

    removeWithRescue("el", { to: ["page"] });
    await settle();

    expect(byId("new")).toHaveFocus();
  });
});

describe("@name", () => {
  it("prefers the named element inside the region", async () => {
    mount(`
      <span id="outside" tabindex="-1" data-focus-name="count">Outside</span>
      <section data-focus-region>
        <div id="el"><button id="inside">Remove</button></div>
        <span id="in-region" tabindex="-1" data-focus-name="count">Inside</span>
      </section>`);
    byId("inside").focus();

    removeWithRescue("el", { to: ["@count"] });
    await settle();

    expect(byId("in-region")).toHaveFocus();
  });

  it("looks in the whole document when the region has none", async () => {
    mount(`
      <span id="other" tabindex="-1" data-focus-name="count-all">Other</span>
      <span id="outside" tabindex="-1" data-focus-name="count">Outside</span>
      <section data-focus-region>
        <div id="el"><button id="inside">Remove</button></div>
      </section>`);
    byId("inside").focus();

    removeWithRescue("el", { to: ["@count"] });
    await settle();

    expect(byId("outside")).toHaveFocus();
  });

  it("tries the targets in order", async () => {
    mount(`
      <button id="enter" data-focus-name="enter" disabled>Select</button>
      <span id="count" tabindex="-1" data-focus-name="count">0 selected</span>
      <div><div id="el"><button id="inside">Remove</button></div></div>`);
    byId("inside").focus();

    removeWithRescue("el", { to: ["@enter", "@count"] });
    await settle();

    expect(byId("count")).toHaveFocus();
  });
});

describe("defaults", () => {
  it("a row without options tries the neighbouring rows, then the region", async () => {
    mount(ROWS);
    byId("d1").focus();

    removeWithRescue("r1");
    await settle();
    expect(byId("d2")).toHaveFocus();

    // r2、r3 在同一次 commit 移除：記下的下一列 r3 已不在，r1 更早就不在，退到區塊標題
    removeWithRescue("r2");
    removeWithRescue("r3");
    await settle();
    expect(byId("heading")).toHaveFocus();
  });

  it("an element that is not a row goes to the region", async () => {
    mount(`
      <section data-focus-region>
        <h2 id="heading" tabindex="-1" data-focus-landing>Section</h2>
        <div id="el"><button id="inside">Remove</button></div>
        <button id="after">After</button>
      </section>`);
    byId("inside").focus();

    removeWithRescue("el");
    await settle();

    expect(byId("heading")).toHaveFocus();
  });
});

describe("when focus was not lost", () => {
  it("does nothing when someone else already placed the focus", async () => {
    mount(ROWS + '<button id="elsewhere">Elsewhere</button>');
    byId("d1").focus();

    removeWithRescue("r1");
    byId("elsewhere").focus();
    await settle();

    expect(byId("elsewhere")).toHaveFocus();
  });

  it("does nothing when focus was outside the removed element", async () => {
    mount(ROWS + '<button id="elsewhere">Elsewhere</button>');
    byId("elsewhere").focus();

    focusRescueRef()(byId("r1"))?.();
    byId("elsewhere").blur();
    byId("r1").remove();
    await settle();

    expect(document.body).toHaveFocus();
  });

  it("rescues focus left on an element that was hidden", async () => {
    // Suspense 把舊內容藏起來時：ref cleanup 照跑，焦點留在被藏的元素上
    mount(`
      <section data-focus-region>
        <h2 id="heading" tabindex="-1" data-focus-landing>Section</h2>
        <div id="wrapper"><div id="el"><button id="inside">Remove</button></div></div>
      </section>`);
    byId("inside").focus();

    focusRescueRef()(byId("el"))?.();
    byId("wrapper").style.display = "none";
    await settle();

    expect(byId("heading")).toHaveFocus();
  });

  it("rescues focus when the focused element itself was hidden", async () => {
    mount(`
      <section data-focus-region>
        <h2 id="heading" tabindex="-1" data-focus-landing>Section</h2>
        <button id="el">Remove</button>
      </section>`);
    byId("el").focus();

    focusRescueRef()(byId("el"))?.();
    byId("el").style.display = "none";
    await settle();

    expect(byId("heading")).toHaveFocus();
  });

  it("does not count the hidden element that still holds focus as a landing", async () => {
    // 被藏起來、還拿著焦點的元素：再 focus 它不會生效，activeElement 卻還是它
    mount(`
      <div id="hidden-part"><div id="el"><button id="inside" data-focus-name="retry">Retry</button></div></div>
      <span id="fallback" tabindex="-1" data-focus-name="status">Status</span>`);
    byId("inside").focus();

    focusRescueRef({ to: ["@retry", "@status"] })(byId("el"))?.();
    byId("hidden-part").style.display = "none";
    await settle();

    expect(byId("fallback")).toHaveFocus();
  });
});

describe("when", () => {
  it("does nothing when it returns false", async () => {
    mount(ROWS);
    byId("d1").focus();

    removeWithRescue("r1", { when: () => false });
    await settle();

    expect(document.body).toHaveFocus();
  });

  it("is evaluated when the plan runs, not when the element is removed", async () => {
    mount(ROWS);
    byId("d1").focus();
    let removedFromData = false;

    removeWithRescue("r1", { when: () => removedFromData });
    removedFromData = true;
    await settle();

    expect(byId("d2")).toHaveFocus();
  });
});

describe("nested elements removed together", () => {
  it("tries the inner one first", async () => {
    // React 先跑外層的 ref cleanup
    mount(`
      <span id="outer-landing" tabindex="-1" data-focus-name="outer">Outer</span>
      <span id="inner-landing" tabindex="-1" data-focus-name="inner">Inner</span>
      <div><div id="outer"><div id="inner"><button id="inside">Remove</button></div></div></div>`);
    byId("inside").focus();

    focusRescueRef({ to: ["@outer"] })(byId("outer"))?.();
    focusRescueRef({ to: ["@inner"] })(byId("inner"))?.();
    byId("outer").remove();
    await settle();

    expect(byId("inner-landing")).toHaveFocus();
  });

  it("falls back to the outer one when the inner one finds nothing", async () => {
    mount(`
      <span id="outer-landing" tabindex="-1" data-focus-name="outer">Outer</span>
      <div><div id="outer"><div id="inner"><button id="inside">Remove</button></div></div></div>`);
    byId("inside").focus();

    focusRescueRef({ to: ["@outer"] })(byId("outer"))?.();
    focusRescueRef({ to: ["@missing"] })(byId("inner"))?.();
    byId("outer").remove();
    await settle();

    expect(byId("outer-landing")).toHaveFocus();
  });

  it("leaves focus alone when the outer one says not to rescue", async () => {
    // 例如虛擬清單把卡片捲出畫面、資料還在：卡片裡一起卸載的東西也不救
    const warn = vi.spyOn(logger, "warn");
    mount(`
      <span id="inner-landing" tabindex="-1" data-focus-name="inner">Inner</span>
      <div><div id="outer"><div id="inner"><button id="inside">Retry</button></div></div></div>`);
    byId("inside").focus();

    focusRescueRef({ when: () => false })(byId("outer"))?.();
    focusRescueRef({ to: ["@inner"] })(byId("inner"))?.();
    byId("outer").remove();
    await settle();

    expect(document.body).toHaveFocus();
    expect(warn).not.toHaveBeenCalled();
  });

  it("still uses the outer one when only the inner one says not to rescue", async () => {
    mount(`
      <span id="outer-landing" tabindex="-1" data-focus-name="outer">Outer</span>
      <div><div id="outer"><div id="inner"><button id="inside">Remove</button></div></div></div>`);
    byId("inside").focus();

    focusRescueRef({ to: ["@outer"] })(byId("outer"))?.();
    focusRescueRef({ when: () => false })(byId("inner"))?.();
    byId("outer").remove();
    await settle();

    expect(byId("outer-landing")).toHaveFocus();
  });
});

describe("dialogs", () => {
  it("only lands inside the topmost open dialog", async () => {
    mount(`
      <div id="dialog"><button id="in-dialog">Cancel</button></div>
      <span id="landing" tabindex="-1" data-focus-name="landing">Landing</span>
      <div><div id="el"><button id="inside">Remove</button></div></div>`);
    openTrap(byId("dialog"));
    byId("inside").focus();

    removeWithRescue("el", { to: ["@landing"] });
    await settle();

    expect(document.body).toHaveFocus();
  });

  it("lands inside the topmost dialog", async () => {
    mount(`
      <div id="lower"><span id="lower-landing" tabindex="-1" data-focus-name="lower">Lower</span></div>
      <div id="upper">
        <span id="upper-landing" tabindex="-1" data-focus-name="upper">Upper</span>
        <div id="el"><button id="inside">Remove</button></div>
      </div>`);
    openTrap(byId("lower"));
    openTrap(byId("upper"));
    byId("inside").focus();

    removeWithRescue("el", { to: ["@lower", "@upper"] });
    await settle();

    expect(byId("upper-landing")).toHaveFocus();
  });

  it("ignores a dialog that is no longer in the document", async () => {
    mount(`
      <div id="dialog"><button id="in-dialog">Cancel</button></div>
      <span id="landing" tabindex="-1" data-focus-name="landing">Landing</span>
      <div><div id="el"><button id="inside">Remove</button></div></div>`);
    openTrap(byId("dialog"));
    byId("dialog").remove();
    byId("inside").focus();

    removeWithRescue("el", { to: ["@landing"] });
    await settle();

    expect(byId("landing")).toHaveFocus();
  });

  it("reports the topmost dialog that is still in the document", () => {
    mount('<div id="lower"></div><div id="upper"></div>');
    openTrap(byId("lower"));
    openTrap(byId("upper"));
    expect(getTopLiveTrap()).toBe(byId("upper"));

    byId("upper").remove();
    expect(getTopLiveTrap()).toBe(byId("lower"));
  });
});

describe("dev warning", () => {
  it("warns when no landing is found", async () => {
    const warn = vi.spyOn(logger, "warn");
    mount('<div><div id="el"><button id="inside">Remove</button></div></div>');
    byId("inside").focus();

    removeWithRescue("el", { to: ["@missing"] });
    await settle();

    expect(warn).toHaveBeenCalledTimes(1);
    expect(document.body).toHaveFocus();
  });

  it("stays quiet when the whole tree was unmounted", async () => {
    const warn = vi.spyOn(logger, "warn");
    mount('<div id="root"><div><div id="el"><button id="inside">Remove</button></div></div></div>');
    byId("inside").focus();

    focusRescueRef()(byId("el"))?.();
    byId("root").remove();
    await settle();

    expect(warn).not.toHaveBeenCalled();
  });

  it("stays quiet when the plan was skipped on purpose", async () => {
    const warn = vi.spyOn(logger, "warn");
    mount('<div><div id="el"><button id="inside">Remove</button></div></div>');
    byId("inside").focus();

    removeWithRescue("el", { when: () => false });
    await settle();

    expect(warn).not.toHaveBeenCalled();
  });
});

it("does not scroll the landing into view", async () => {
  mount(ROWS);
  byId("d1").focus();
  const focus = vi.spyOn(byId("d2"), "focus");

  removeWithRescue("r1");
  await settle();

  expect(focus).toHaveBeenCalledWith({ preventScroll: true });
});

describe("the landing right after a rescue", () => {
  // 落點常常可以觸發，焦點又可能在使用者看清楚之前就到了：連按兩下的第二下不能按到它（擋法見 repeatKeyGuard）
  const pressEnter = (el: HTMLElement) => {
    const e = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    el.dispatchEvent(e);
    return e;
  };

  it("does not take an Enter right away", async () => {
    mount(ROWS);
    byId("d1").focus();

    removeWithRescue("r1");
    await settle();
    const e = pressEnter(byId("d2"));

    expect(byId("d2")).toHaveFocus();
    expect(isHeldRepeat(e)).toBe(true);
    expect(e.defaultPrevented).toBe(true);
  });

  it("does not take an Enter right away when a closing dialog could not give focus back", () => {
    mount(ROWS);
    const dialog = document.createElement("div");
    document.body.append(dialog);
    registerReturnTarget(byId("d1"));
    const d1 = byId("d1");
    detachFocusRescue(byId("r1"), {});
    byId("r1").remove();
    dialog.remove();

    expect(runReturnPlan(d1)).toBe(true);
    const e = pressEnter(byId("d2"));

    expect(byId("d2")).toHaveFocus();
    expect(e.defaultPrevented).toBe(true);
  });

  it("leaves an Enter alone when a closing dialog gave focus back itself", () => {
    // 對話框平常的還焦點不經救援：還回去的是使用者剛按的那顆鈕，不是突然換到的地方
    mount(ROWS);
    registerReturnTarget(byId("d1"));
    byId("d1").focus();

    expect(runReturnPlan(byId("d1"))).toBe(false);
    const e = pressEnter(byId("d1"));

    expect(e.defaultPrevented).toBe(false);
  });
});

describe("return targets (dialogs closing)", () => {
  /** 確認框開著：焦點在框裡，框關掉時陷阱要把焦點還給 d1 */
  function openDialogFrom(id: string) {
    const dialog = document.createElement("div");
    dialog.innerHTML = '<button id="cancel">Cancel</button>';
    document.body.append(dialog);
    registerReturnTarget(byId(id));
    byId("cancel").focus();
    return dialog;
  }

  it("follows the plan when the return target was removed while the dialog was open", () => {
    mount(ROWS);
    const dialog = openDialogFrom("d1");
    const d1 = byId("d1");

    detachFocusRescue(byId("r1"), {});
    byId("r1").remove();
    dialog.remove();
    d1.focus({ preventScroll: true });

    expect(runReturnPlan(d1)).toBe(true);
    expect(byId("d2")).toHaveFocus();
  });

  it("does nothing when the return target took focus back", () => {
    mount(ROWS);
    const dialog = openDialogFrom("d1");
    const d1 = byId("d1");

    detachFocusRescue(byId("r1"), {});
    dialog.remove();
    d1.focus({ preventScroll: true });

    expect(runReturnPlan(d1)).toBe(false);
    expect(d1).toHaveFocus();
  });

  it("does nothing for a target outside the removed element", () => {
    mount(ROWS);
    const dialog = openDialogFrom("d1");
    const d1 = byId("d1");

    detachFocusRescue(byId("r2"), {});
    byId("r2").remove();
    byId("r1").remove();
    dialog.remove();

    expect(runReturnPlan(d1)).toBe(false);
    expect(document.body).toHaveFocus();
  });

  it("does nothing once the target is unregistered", () => {
    mount(ROWS);
    const dialog = openDialogFrom("d1");
    const d1 = byId("d1");

    detachFocusRescue(byId("r1"), {});
    byId("r1").remove();
    dialog.remove();
    unregisterReturnTarget(d1);

    expect(runReturnPlan(d1)).toBe(false);
    expect(document.body).toHaveFocus();
  });

  it("stops recording plans for an unregistered target", () => {
    mount(ROWS);
    const dialog = openDialogFrom("d1");
    const d1 = byId("d1");

    unregisterReturnTarget(d1);
    detachFocusRescue(byId("r1"), {});
    byId("r1").remove();
    dialog.remove();

    expect(runReturnPlan(d1)).toBe(false);
  });

  it("respects when", () => {
    mount(ROWS);
    const dialog = openDialogFrom("d1");
    const d1 = byId("d1");

    detachFocusRescue(byId("r1"), { when: () => false });
    byId("r1").remove();
    dialog.remove();

    expect(runReturnPlan(d1)).toBe(false);
    expect(document.body).toHaveFocus();
  });

  it("does not schedule a rescue for the focus inside the dialog", async () => {
    mount(ROWS);
    const dialog = openDialogFrom("d1");

    detachFocusRescue(byId("r1"), {});
    byId("r1").remove();
    dialog.remove();
    await settle();

    expect(document.body).toHaveFocus();
  });
});

describe("waiting for the page title", () => {
  // 換頁時新頁的標題可能晚很多才掛上：PageTitle 掛上時呼叫 takePendingPageLanding()，拿到 true 才接手焦點
  const ENTER = { key: "Enter", code: "Enter" };
  const dispatchKey = (target: EventTarget, type: "keydown" | "keyup", init: KeyboardEventInit) => {
    const event = new KeyboardEvent(type, { bubbles: true, cancelable: true, ...init });
    target.dispatchEvent(event);
    return event;
  };

  it("is taken once after it was requested", () => {
    requestPageLanding();

    expect(takePendingPageLanding()).toBe(true);
    expect(takePendingPageLanding()).toBe(false);
  });

  it("is not there unless requested", () => {
    expect(takePendingPageLanding()).toBe(false);
  });

  it("is dropped when focus moves somewhere", () => {
    mount('<button id="a">a</button>');
    requestPageLanding();

    byId("a").focus();

    expect(takePendingPageLanding()).toBe(false);
  });

  it("is dropped when the pointer goes down", () => {
    mount('<button id="a">a</button>');
    requestPageLanding();

    byId("a").dispatchEvent(new Event("pointerdown", { bubbles: true }));

    expect(takePendingPageLanding()).toBe(false);
  });

  it("is dropped when a key is pressed", () => {
    mount('<button id="a">a</button>');
    requestPageLanding();

    dispatchKey(byId("a"), "keydown", { key: "Tab", code: "Tab" });

    expect(takePendingPageLanding()).toBe(false);
  });

  it("survives the repeats of the held Enter that switched the page", () => {
    // 換頁發生在這一下觸發的 click 裡；之後的重複不帶 repeat、沒有 keyup（舊版 WebKitGTK 的按住）
    mount('<button id="a">a</button>');
    byId("a").focus();
    dispatchKey(byId("a"), "keydown", ENTER);
    requestPageLanding();

    dispatchKey(byId("a"), "keydown", ENTER);
    dispatchKey(byId("a"), "keydown", ENTER);

    expect(takePendingPageLanding()).toBe(true);
  });

  it("survives a held Enter whose own keydown handler switched the page", () => {
    // 通知的本體：在自己的 keydown handler 裡換頁，同一個 keydown 之後還會走到 document
    mount('<div id="item" role="button" tabindex="0">Notification</div>');
    byId("item").addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !isHeldRepeat(e)) requestPageLanding();
    });
    byId("item").focus();

    for (let i = 0; i < 3; i++) dispatchKey(byId("item"), "keydown", ENTER);

    expect(takePendingPageLanding()).toBe(true);
  });

  it("is dropped by a new press after the key was let go", () => {
    mount('<button id="a">a</button>');
    byId("a").focus();
    dispatchKey(byId("a"), "keydown", ENTER);
    requestPageLanding();
    dispatchKey(byId("a"), "keyup", ENTER);

    dispatchKey(byId("a"), "keydown", ENTER);

    expect(takePendingPageLanding()).toBe(false);
  });

  it.each<[string, FocusRescueOptions["to"]]>([
    ["its only target", ["page"]],
    ["after its other targets", ["row", "page"]],
  ])(
    "is requested by a rescue that should land on the page title when there is none yet (%s)",
    async (_name, to) => {
      const warn = vi.spyOn(logger, "warn");
      mount('<div><div id="el"><button id="inside">Retry</button></div></div>');
      byId("inside").focus();

      removeWithRescue("el", { to });
      await settle();

      expect(takePendingPageLanding()).toBe(true);
      expect(warn).not.toHaveBeenCalled();
      expect(document.body).toHaveFocus();
    }
  );

  it("is not requested by a rescue that found the page title", async () => {
    mount(`
      <h1 id="title" tabindex="-1" data-focus-landing="page">Page</h1>
      <div><div id="el"><button id="inside">Retry</button></div></div>`);
    byId("inside").focus();

    removeWithRescue("el", { to: ["page"] });
    await settle();

    expect(byId("title")).toHaveFocus();
    expect(takePendingPageLanding()).toBe(false);
  });

  it("is not requested by a rescue whose targets do not include the page title", async () => {
    vi.spyOn(logger, "warn").mockImplementation(() => {});
    mount('<div><div id="el"><button id="inside">Remove</button></div></div>');
    byId("inside").focus();

    removeWithRescue("el", { to: ["@missing"] });
    await settle();

    expect(takePendingPageLanding()).toBe(false);
  });

  it("is not requested by a rescue that was skipped on purpose", async () => {
    mount('<div><div id="el"><button id="inside">Remove</button></div></div>');
    byId("inside").focus();

    removeWithRescue("el", { to: ["page"], when: () => false });
    await settle();

    expect(takePendingPageLanding()).toBe(false);
  });

  it("is not requested when the whole tree was unmounted", async () => {
    const warn = vi.spyOn(logger, "warn");
    mount('<div id="root"><div><div id="el"><button id="inside">Retry</button></div></div></div>');
    byId("inside").focus();

    focusRescueRef({ to: ["page"] })(byId("el"))?.();
    byId("root").remove();
    await settle();

    expect(takePendingPageLanding()).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  it("keeps a rescue that finds nothing quiet while the page title is awaited", async () => {
    // 換頁時舊頁裡的落點都跟著不在了：等標題接手，不算找不到
    const warn = vi.spyOn(logger, "warn");
    mount('<div><div id="el"><button id="inside">Remove</button></div></div>');
    byId("inside").focus();
    requestPageLanding();

    removeWithRescue("el", { to: ["@missing"] });
    await settle();

    expect(warn).not.toHaveBeenCalled();
    expect(takePendingPageLanding()).toBe(true);
  });
});

describe("state between tests", () => {
  // 前面的測試登記的還焦點目標、留下的計畫與等著的頁首標題落點，都要由 src/test/setup.ts 的 afterEach 清掉。
  // 還焦點的三條共用同一個元素
  const shared = document.createElement("button");

  it("leaves a return plan behind", () => {
    mount(
      '<span id="landing" tabindex="-1" data-focus-name="landing">Landing</span><div><div id="row"></div></div>'
    );
    byId("row").append(shared);
    registerReturnTarget(shared);
    detachFocusRescue(byId("row"), { to: ["@landing"] });

    // 計畫與目標真的留下了，後面兩條的「看不到」才有意義
    expect(runReturnPlan(shared)).toBe(true);
  });

  it("does not see the plan left by the previous test", () => {
    mount('<span id="landing" tabindex="-1" data-focus-name="landing">Landing</span>');

    expect(runReturnPlan(shared)).toBe(false);
    expect(document.body).toHaveFocus();
  });

  it("does not record a plan for a return target registered by an earlier test", () => {
    mount(
      '<span id="landing" tabindex="-1" data-focus-name="landing">Landing</span><div><div id="row"></div></div>'
    );
    byId("row").append(shared);

    detachFocusRescue(byId("row"), { to: ["@landing"] });

    expect(runReturnPlan(shared)).toBe(false);
    expect(document.body).toHaveFocus();
  });

  it("leaves a page title landing waiting", () => {
    requestPageLanding();
    // 真的留下了，下一條的「沒有」才有意義（取走一次再要一次）
    expect(takePendingPageLanding()).toBe(true);
    requestPageLanding();
  });

  it("does not see the page title landing left by the previous test", () => {
    expect(takePendingPageLanding()).toBe(false);
  });
});
