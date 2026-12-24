/**
 * 只在滑鼠滑過時才出現的控制項，鍵盤焦點進來時也要出現。
 *
 * 測試沒有載入 CSS，這裡直接讀 src 底下所有 .css：Y 平常藏著（opacity 0、display none、visibility hidden），
 * 祖先的 `:hover` 又讓它出現的話（`X:hover Y`、`X:hover > Y`、`X.a:hover .b Y`…），同一條規則也要列出
 * 把那個 `:hover` 換成 `:focus-within` 的選擇器。不然用 Tab 移到 Y 上時它是隱形的。
 *
 * 看得懂的選擇器：不帶括號、方括號、引號、跳脫字元，最後一段不是 `*`，也沒有寫在別的規則裡面（CSS nesting）。
 * 藏東西的規則、帶 `:hover` 又不只一段而讓東西出現的規則，有看不懂的就直接報出來，不猜；巢狀規則一律報。
 * 會漏的例子：大寫的 `:HOVER`；藏與出現用不同的選擇器選到同一個元素（`.btn` 與 `button`）；藏起來那側用 `var()`
 * 給值，或讓東西出現那側的 opacity／visibility 用 `var()`；出現那側寫 `visibility: inherit`；只有出現那側寫單冒號的
 * `:after`（被當成 pseudo-class）；字串裡帶 `}` 或 `/*`（解析錯位）。
 * 會多報的例子：藏的是單冒號的 `.btn:after`、滑過時變的是 `.btn` 自己（被當成同一個元素）；字串裡帶 `{`。
 * 實際在瀏覽器裡的行為由 e2e/category-management.spec.ts 的刪除鈕那條驗。
 */

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect } from "vitest";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..");

// 不用 `?raw` 匯入：vitest 預設把 CSS 匯入換成空字串
function cssSources(): { file: string; css: string }[] {
  return readdirSync(SRC, { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".css"))
    .sort()
    .map((name) => ({ file: name, css: readFileSync(join(SRC, name), "utf8") }));
}

interface Rule {
  selectors: string[];
  declarations: Map<string, string>;
}

/** 組合子前後的空白統一成一格：`a>b`、`a > b` 視為同一個選擇器 */
function normalizeSelector(selector: string): string {
  return selector
    .trim()
    .replace(/\s*([>+~])\s*/g, " $1 ")
    .replace(/\s+/g, " ");
}

function withoutComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

function parseRules(css: string): Rule[] {
  // 只取最內層的「選擇器 { 宣告 }」：@media 這類包在外面的區塊不影響
  return [...withoutComments(css).matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
    selectors: m[1].split(",").map(normalizeSelector),
    declarations: new Map(
      m[2]
        .split(";")
        .map((d) => d.split(":"))
        .filter((parts) => parts.length >= 2)
        .map(([prop, ...value]) => [
          prop.trim().toLowerCase(),
          value
            .join(":")
            .replace(/!important/i, "")
            .trim(),
        ])
    ),
  }));
}

function hides(d: Map<string, string>): boolean {
  const opacity = d.get("opacity");
  return (
    (opacity !== undefined && parseFloat(opacity) === 0) ||
    d.get("visibility") === "hidden" ||
    d.get("display") === "none"
  );
}

function reveals(d: Map<string, string>): boolean {
  const opacity = d.get("opacity");
  const display = d.get("display");
  return (
    (opacity !== undefined && parseFloat(opacity) > 0) ||
    d.get("visibility") === "visible" ||
    (display !== undefined && display !== "none")
  );
}

/** 選擇器拆成一段段（去掉組合子），最後一段就是被選到的元素 */
function compounds(selector: string): string[] {
  return selector.split(" ").filter((part) => !/^[>+~]$/.test(part));
}

/**
 * 被選到的元素（最後一段）的類型、class、id、pseudo-element；pseudo-class 不算：
 * `.btn.primary:first-child::after` → [".btn", ".primary", "::after"]
 */
function targetParts(selector: string): string[] {
  const parts = compounds(selector);
  return (parts[parts.length - 1].match(/::?[\w-]+|[.#]?[\w-]+/g) ?? []).filter(
    (part) => !/^:[\w-]/.test(part)
  );
}

/** 不帶括號、方括號、引號、跳脫字元（用空白切段才不會切錯），最後一段也看得出是哪個元素（不是 `*`） */
function readable(selector: string): boolean {
  return !/[()[\]"'\\]/.test(selector) && targetParts(selector).length > 0;
}

/**
 * 寫在一般規則裡面的規則（CSS nesting）的選擇器。parseRules 只取最內層，外層的選擇器（可能就是那個 `:hover`）會被丟掉；
 * 包在 `@media`、`@keyframes` 這類 at-rule 裡的不算
 */
function nestedSelectors(css: string): string[] {
  const text = withoutComments(css);
  const open: string[] = [];
  const nested: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "{") {
      // 巢狀規則前面可能還有外層自己的宣告：`color: red; & .btn {` 取最後一個分號之後
      const pieces = text.slice(start, i).split(";");
      const prelude = pieces[pieces.length - 1].trim();
      if (open.some((p) => !p.startsWith("@"))) nested.push(prelude);
      open.push(prelude);
      start = i + 1;
    } else if (text[i] === "}") {
      open.pop();
      start = i + 1;
    }
  }
  return nested;
}

/**
 * 讀不懂、要直接報出來的選擇器。寫在一般規則裡面的規則（nestedSelectors）一律算；其他規則只挑兩種：藏東西的，
 * 以及讓東西出現、選擇器帶 `:hover` 又不只一段的。只有一段的（`.btn:hover:not(:disabled)`）是元素自己被滑過，不是滑過別處才出現
 */
function unreadableSelectors(css: string): string[] {
  return [
    ...nestedSelectors(css),
    ...parseRules(css).flatMap((rule) =>
      rule.selectors.filter(
        (selector) =>
          !readable(selector) &&
          (hides(rule.declarations) ||
            (reveals(rule.declarations) && selector.includes(":hover") && selector.includes(" ")))
      )
    ),
  ];
}

/** 祖先帶 `:hover`：回傳換成 `:focus-within` 的選擇器；`:hover` 在最後一段（元素自己）或沒有的話回 null */
function focusWithinCounterpart(selector: string): string | null {
  const parts = selector.split(" ");
  const index = parts.findIndex((part) => part.includes(":hover"));
  if (index === -1 || compounds(parts.slice(index).join(" ")).length < 2) return null;
  parts[index] = parts[index].replace(":hover", ":focus-within");
  return parts.join(" ");
}

/**
 * 平常藏著、祖先被滑過才出現的選擇器，和它缺不缺 `:focus-within` 那一個。
 * 藏起來那條最後一段的類型、class、id、pseudo-element 都出現在目標上，就當成同一個元素（`.btn` 藏起來，
 * `.btn.primary` 也算藏著）。pseudo-class 不看，所以有條件的藏（`.btn:first-child`）也當成藏：寧可多報
 */
function hoverReveals(css: string): { selector: string; missing: boolean }[] {
  const rules = parseRules(css);
  const hidden = rules
    .filter((r) => hides(r.declarations))
    .flatMap((r) => r.selectors.map(targetParts));
  const isHidden = (selector: string) => {
    const parts = targetParts(selector);
    return hidden.some((h) => h.every((part) => parts.includes(part)));
  };
  return rules
    .filter((rule) => reveals(rule.declarations))
    .flatMap((rule) =>
      rule.selectors.flatMap((selector) => {
        const counterpart = focusWithinCounterpart(selector);
        if (counterpart === null || !isHidden(selector)) return [];
        return [{ selector, missing: !rule.selectors.includes(counterpart) }];
      })
    );
}

function hoverOnlyReveals(css: string): string[] {
  return hoverReveals(css)
    .filter((r) => r.missing)
    .map((r) => r.selector);
}

describe("hover-revealed controls", () => {
  it("reads every stylesheet and finds the controls it is meant to check", () => {
    // 守門本身：讀錯檔、或解析壞掉，都會變成「什麼都沒找到」而空過
    const sources = cssSources();
    expect(sources.map((s) => s.file)).toEqual(
      expect.arrayContaining(["App.css", join("components", "discovery", "Discovery.module.css")])
    );
    const revealed = sources.flatMap(({ css }) => hoverReveals(css).map((r) => r.selector));
    expect(revealed).toEqual(
      expect.arrayContaining([
        ".category-item:hover .category-delete-btn",
        ".notification-item:hover .notification-clear",
        ".category-drag-wrapper:hover .category-drag-handle",
        ".recCard:hover .recDismissBtn",
      ])
    );
  });

  it("also shows them when keyboard focus is inside", () => {
    const missing = cssSources().flatMap(({ file, css }) =>
      hoverOnlyReveals(css).map((selector) => `${file}: ${selector}`)
    );
    expect(missing).toEqual([]);
  });

  it("can read every selector that hides something or reveals it on hover", () => {
    // 讀不懂的要嘛改寫成上面看得懂的形狀，要嘛擴充這個守門
    const unreadable = cssSources().flatMap(({ file, css }) =>
      unreadableSelectors(css).map((selector) => `${file}: ${selector}`)
    );
    expect(unreadable).toEqual([]);
  });

  it("flags a control that only appears on hover", () => {
    const cases = [
      ".row .btn { opacity: 0; }\n.row:hover .btn { opacity: 1; }",
      ".btn {\n  display: none;\n}\n.row:hover .btn {\n  display: flex;\n}",
      ".row .btn { visibility: hidden }\n.row:hover .btn { visibility: visible }",
      ".btn { opacity: 0 !important; }\n.row:hover .btn { opacity: 1; }",
      ".btn { display: none !important; }\n.row:hover .btn { display: flex; }",
      ".btn { opacity: 0.0; }\n.row:hover .btn { opacity: 1; }",
    ];
    for (const css of cases) expect(hoverOnlyReveals(css)).toEqual([".row:hover .btn"]);

    expect(hoverOnlyReveals(".btn { opacity: 0 }\n.row:hover > .btn { opacity: 1 }")).toEqual([
      ".row:hover > .btn",
    ]);
    expect(hoverOnlyReveals(".btn { opacity: 0 }\n.row:hover>.btn { opacity: 1 }")).toEqual([
      ".row:hover > .btn",
    ]);
    expect(
      hoverOnlyReveals(".btn { opacity: 0 }\n.row:hover .actions .btn { opacity: 1 }")
    ).toEqual([".row:hover .actions .btn"]);
    expect(hoverOnlyReveals(".row .btn { opacity: 0 }\n.row.x:hover .btn { opacity: 1 }")).toEqual([
      ".row.x:hover .btn",
    ]);
    expect(hoverOnlyReveals(".btn { opacity: 0 }\n.row:hover .btn.primary { opacity: 1 }")).toEqual(
      [".row:hover .btn.primary"]
    );
    // 有條件的藏也算藏著
    expect(
      hoverOnlyReveals(".btn:first-child { opacity: 0 }\n.row:hover .btn { opacity: 1 }")
    ).toEqual([".row:hover .btn"]);
    expect(
      hoverOnlyReveals(".btn::after { opacity: 0 }\n.row:hover .btn::after { opacity: 1 }")
    ).toEqual([".row:hover .btn::after"]);
  });

  it("accepts one that also appears on focus-within, and ignores hover styles that reveal nothing", () => {
    expect(
      hoverOnlyReveals(
        ".btn { opacity: 0; }\n.row:hover .btn,\n.row:focus-within .btn {\n  opacity: 1;\n}"
      )
    ).toEqual([]);
    expect(
      hoverOnlyReveals(
        ".btn { opacity: 0 }\n.row:hover > .btn,\n.row:focus-within>.btn { opacity: 1 }"
      )
    ).toEqual([]);
    // 平常就看得到、滑過只是變明顯（例如半透明變不透明）的不算
    expect(
      hoverOnlyReveals(".row .icon { opacity: 0.5; }\n.row:hover .icon { opacity: 1; }")
    ).toEqual([]);
    expect(
      hoverOnlyReveals(".btn { opacity: 0; }\n.row:hover .btn { transform: scale(1.1); }")
    ).toEqual([]);
    expect(hoverOnlyReveals(".btn { opacity: 0; }\n.row:hover .btn { display: none; }")).toEqual(
      []
    );
    // 元素自己的 :hover 不是「滑過別處才出現」
    expect(hoverOnlyReveals(".btn { opacity: 0; }\n.btn:hover { opacity: 1; }")).toEqual([]);
    expect(hoverOnlyReveals(".btn { opacity: 0; }\n.x .btn:hover { opacity: 1; }")).toEqual([]);
    // 藏起來那條的 class 目標上沒有，就不是同一個元素；藏的是 ::after，按鈕本身沒藏
    expect(hoverOnlyReveals(".btn.primary { opacity: 0 }\n.row:hover .btn { opacity: 1 }")).toEqual(
      []
    );
    expect(hoverOnlyReveals(".btn::after { opacity: 0 }\n.row:hover .btn { opacity: 1 }")).toEqual(
      []
    );
  });

  it("reports selectors it cannot read instead of guessing", () => {
    const reveal = [
      ".row:hover :is(.btn)",
      ".row:hover :where(.btn)",
      ".row:hover .btn:has(> svg)",
      ".row:hover .btn:not(.a .b)",
      ".row:hover:not(.x) .btn",
      '.row:hover [data-x="a b"]',
    ];
    for (const selector of reveal) {
      expect(unreadableSelectors(`.btn { opacity: 0 }\n${selector} { opacity: 1 }`)).toEqual([
        normalizeSelector(selector),
      ]);
    }
    for (const selector of [":where(.btn)", ".btn:not(:focus-visible)", "*"]) {
      expect(unreadableSelectors(`${selector} { opacity: 0 }`)).toEqual([selector]);
    }
    // 不藏東西、沒帶 :hover、或只是元素自己被滑過的規則，讀不懂也沒關係
    expect(unreadableSelectors(".row:hover:not(.x) .btn { color: red }")).toEqual([]);
    expect(unreadableSelectors(".row:not(.x) .btn { opacity: 1 }")).toEqual([]);
    expect(unreadableSelectors(".btn:hover:not(:disabled) { opacity: 0.9 }")).toEqual([]);
  });

  it("reports rules nested inside other rules, whose outer :hover it would lose", () => {
    expect(
      unreadableSelectors(
        ".btn { opacity: 0 }\n.row:hover {\n  color: red;\n  & .btn { opacity: 1 }\n}"
      )
    ).toEqual(["& .btn"]);
    expect(unreadableSelectors(".row:hover { .btn { opacity: 1 } }")).toEqual([".btn"]);
    // @media 這類 at-rule 不是巢狀規則，前面有別的規則也一樣
    expect(
      unreadableSelectors(
        ".x { color: red }\n@media (min-width: 1px) {\n  .row:hover .btn,\n  .row:focus-within .btn { opacity: 1 }\n}"
      )
    ).toEqual([]);
  });
});
