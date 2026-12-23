/**
 * 錯誤文字要有自己的顏色：TSX 裡 className 帶 `*-error`（或單獨一個 `error`）的元素，App.css 要有一條規則替它設紅色
 * （`color: var(--danger-fg)`）；同一個 className 還帶 `warning` 的（逾時，不確定有沒有做完）要設警告色。
 *
 * jsdom 看不到 CSS，這裡直接讀原始碼。className 的值只認寫死的字串：`"a b"`、三元運算子裡的每個字串各算一組，
 * 樣板字串只取 `${}` 以外、前後不黏著 `${}` 的字；由變數組出來的 class 看不到（會漏）。
 * 規則只認 App.css 最上層、不包在 @media 之類裡面的規則，選擇器的最後一段只能是 `.a.b` 或 `tag.a` 這種形狀，
 * 而且它的 class 這個元素都要有；帶 pseudo-class、屬性、`*` 的一律不算（不猜它什麼時候成立）。
 * `error-` 開頭的 class（`error-message`、`error-banner`…）不在這裡：它們有的是外框、不是文字。
 * 只檢查「有這條規則」，不檢查它在 cascade 裡贏不贏：這裡面的新增分類、警報規則表單，加上 `.error-message`
 * （`.dialog p`、`.error-boundary-content p` 的優先權比它高）的兩處，由 e2e/status-colors.spec.ts 在瀏覽器裡量，其餘的沒有量。
 */

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect } from "vitest";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..");

function tsxSources(): { file: string; code: string }[] {
  return readdirSync(SRC, { recursive: true, encoding: "utf8" })
    .filter(
      (name) => name.endsWith(".tsx") && !name.includes("__tests__") && !name.includes(".test.")
    )
    .sort()
    .map((name) => ({ file: name, code: readFileSync(join(SRC, name), "utf8") }));
}

/** `{` 開頭的 JSX 運算式，回傳到對應的 `}` 為止（字串裡的大括號不算） */
function bracedExpression(code: string, start: number): string {
  let depth = 0;
  let quote: string | null = null;
  for (let i = start; i < code.length; i++) {
    const c = code[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return code.slice(start, i + 1);
  }
  throw new Error(`className 的大括號沒有收尾：${code.slice(start, start + 80)}`);
}

/** 一個 className 值裡寫死的每一組 class（三元運算子的兩邊各一組） */
function classSets(value: string): string[][] {
  const sets: string[][] = [];
  for (const m of value.matchAll(/"([^"]*)"|'([^']*)'|`([^`]*)`/g)) {
    const text = m[1] ?? m[2] ?? m[3].replace(/\S*\$\{[^}]*\}\S*/g, " ");
    sets.push(text.split(/\s+/).filter(Boolean));
  }
  return sets;
}

interface ClassUse {
  file: string;
  classes: string[];
}

function classUses(): ClassUse[] {
  const uses: ClassUse[] = [];
  for (const { file, code } of tsxSources()) {
    for (const m of code.matchAll(/\bclassName=/g)) {
      const at = m.index + m[0].length;
      const value =
        code[at] === "{"
          ? bracedExpression(code, at)
          : (code.slice(at).match(/^"[^"]*"/)?.[0] ?? "");
      for (const classes of classSets(value)) uses.push({ file, classes });
    }
  }
  return uses;
}

const isErrorClass = (name: string) => name === "error" || name.endsWith("-error");

interface Rule {
  selectors: string[];
  body: string;
}

/**
 * App.css 最上層的區塊。包在 @media 裡、寫在別的規則裡面（CSS nesting）的規則不在最上層，不會出現在這裡；
 * @media、@keyframes 本身的 prelude 過不了 lastCompoundClasses。宣告區裡的子規則沒有另外處理：它的第一個宣告過不了 setsColor，
 * 排在後面的 color 會被當成外層規則的，那時會漏報
 */
function topLevelRules(css: string): Rule[] {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const rules: Rule[] = [];
  let depth = 0;
  let preludeStart = 0;
  let bodyStart = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "{") {
      if (depth++ === 0) bodyStart = i + 1;
    } else if (text[i] === "}" && --depth === 0) {
      const prelude = text.slice(preludeStart, bodyStart - 1);
      rules.push({
        selectors: prelude.split(",").map((s) => s.trim()),
        body: text.slice(bodyStart, i),
      });
      preludeStart = i + 1;
    }
  }
  return rules;
}

/** 選擇器最後一段的 class；最後一段不是 `.a.b`、`tag.a` 這種形狀就回傳 null（不認） */
function lastCompoundClasses(selector: string): string[] | null {
  const last = selector.split(/\s*[\s>+~]\s*/).pop() ?? "";
  if (!/^[a-z]*(\.[\w-]+)+$/i.test(last)) return null;
  return [...last.matchAll(/\.([\w-]+)/g)].map((m) => m[1]);
}

function setsColor(body: string, token: string): boolean {
  return body
    .split(";")
    .some(
      (d) =>
        /^\s*color\s*:\s*/i.test(d) && d.replace(/^\s*color\s*:\s*/i, "").trim() === `var(${token})`
    );
}

function colorRuleFor(
  rules: Rule[],
  classes: string[],
  errorClass: string,
  token: string
): boolean {
  return rules.some(
    (rule) =>
      setsColor(rule.body, token) &&
      rule.selectors.some((selector) => {
        const compound = lastCompoundClasses(selector);
        return (
          compound !== null &&
          compound.includes(errorClass) &&
          compound.every((c) => classes.includes(c))
        );
      })
  );
}

function missingErrorColors(uses: ClassUse[], css: string): string[] {
  const rules = topLevelRules(css);
  const missing: string[] = [];
  for (const { file, classes } of uses) {
    const token = classes.includes("warning") ? "--warning-fg" : "--danger-fg";
    for (const errorClass of classes.filter(isErrorClass)) {
      if (!colorRuleFor(rules, classes, errorClass, token)) {
        missing.push(`${file}: "${classes.join(" ")}" 沒有設 color: var(${token}) 的規則`);
      }
    }
  }
  return [...new Set(missing)];
}

describe("error text styles", () => {
  const appCss = readFileSync(join(SRC, "App.css"), "utf8");

  it("every class named *-error has a rule that makes its text red, or amber when it also has warning", () => {
    expect(missingErrorColors(classUses(), appCss)).toEqual([]);
  });

  // 守門本身的形狀：上面那條全綠也可能是什麼都沒掃到
  it("finds the error classes the app actually renders", () => {
    const found = new Set(classUses().flatMap((use) => use.classes.filter(isErrorClass)));
    for (const name of [
      "settings-error",
      "import-error",
      "category-add-error",
      "form-error",
      "compare-download-error",
    ]) {
      expect(found).toContain(name);
    }
  });

  it("reads each branch of a ternary as its own set of classes", () => {
    expect(classSets('{warning ? "settings-error warning" : "settings-error"}')).toEqual([
      ["settings-error", "warning"],
      ["settings-error"],
    ]);
    expect(classSets("{`toast toast-${type} x-error`}")).toEqual([["toast", "x-error"]]);
  });

  it("does not count a rule that is nested, inside @media, behind a pseudo-class, or for another color", () => {
    const uses = [{ file: "X.tsx", classes: ["x-error"] }];
    const red = "color: var(--danger-fg);";
    expect(missingErrorColors(uses, `.x-error { ${red} }`)).toEqual([]);
    expect(missingErrorColors(uses, `.panel .x-error { font-size: 13px; ${red} }`)).toEqual([]);
    for (const css of [
      `@media (min-width: 1px) { .x-error { ${red} } }`,
      `.panel { .x-error { ${red} } }`,
      `.x-error:hover { ${red} }`,
      `.x-error.warning { ${red} }`,
      `.x-error { color: var(--fg-muted); }`,
      `.x-error { background-color: var(--danger-fg); }`,
      `/* .x-error { ${red} } */`,
    ]) {
      expect(missingErrorColors(uses, css), css).toHaveLength(1);
    }
  });

  it("expects amber when the same className also says warning", () => {
    const uses = [{ file: "X.tsx", classes: ["x-error", "warning"] }];
    expect(missingErrorColors(uses, ".x-error { color: var(--danger-fg); }")).toHaveLength(1);
    expect(
      missingErrorColors(
        uses,
        ".x-error { color: var(--danger-fg); } .x-error.warning { color: var(--warning-fg); }"
      )
    ).toEqual([]);
  });
});
