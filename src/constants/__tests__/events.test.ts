/**
 * Rust 送給前端的 Tauri 事件，兩邊的名稱要一致：對不上時 listen 收不到、也不會報錯，畫面就是沒反應。
 * 從兩邊的原始碼推導，不手列清單：
 * - src-tauri/src 的每個 emit，事件名都是 `const …: &str`（不是字面值），值在 TAURI_EVENTS 裡
 * - TAURI_EVENTS 的每一個，Rust 都有 emit
 * - 前端（測試以外）的 listen／once 一律用 TAURI_EVENTS 的名稱，TAURI_EVENTS 的每一個也都有人收
 *
 * Rust 端不分正式碼與 `#[cfg(test)]`：只有測試模組還在 emit 某個名稱時，這裡仍算 Rust 有送。正式碼裡那個 const
 * 沒有別的用處的話，CI 的 clippy（-D warnings）會先因為沒人用它而紅
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import ts from "typescript";
import { describe, it, expect } from "vitest";
import { TAURI_EVENTS } from "../events";

const ROOT = process.cwd();
const RUST_SRC = resolve(ROOT, "src-tauri/src");
const FRONTEND_SRC = resolve(ROOT, "src");
const FRONTEND_EVENTS = new Set<string>(Object.values(TAURI_EVENTS));

function filesUnder(dir: string, keep: (path: string) => boolean): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return filesUnder(path, keep);
    return keep(path) ? [path] : [];
  });
}

const where = (file: string, line: number) => `${relative(ROOT, file)}:${line}`;

// ── Rust 端 ──

type RustToken = { kind: "ident" | "string" | "char" | "punct"; text: string; line: number };

/**
 * 依序試：行註解、區塊註解的開頭、raw string、一般字串（含 b""／c""）、字元字面值、識別字、空白、其他單一字元。
 * 字串與字元字面值整個吃掉，裡面的 //、/*、逗號、引號才不會被當成程式。生命週期（'a）不是字元字面值，落到單一字元
 */
const RUST_LEXEME =
  /\/\/[^\n]*|\/\*|[bc]?r(#*)"[\s\S]*?"\1|[bc]?"(?:[^"\\]|\\[\s\S])*"|'(?:\\(?:u\{[0-9a-fA-F]+\}|x[0-9a-fA-F]{2}|[^\n])|[^\\'\n])'|[A-Za-z_]\w*|\s+|[\s\S]/y;

/** Rust 原始碼切成 token，丟掉註解與空白：註解掉的 const 與 emit 不算數 */
function tokenizeRust(source: string): RustToken[] {
  const tokens: RustToken[] = [];
  let line = 1;
  for (let at = 0; at < source.length;) {
    RUST_LEXEME.lastIndex = at;
    // 最後一個選項是任一字元，一定比對得到
    let text = RUST_LEXEME.exec(source)?.[0] ?? source[at];
    if (text === "/*") {
      // 區塊註解可以巢狀
      let depth = 1;
      let end = at + 2;
      while (depth > 0 && end < source.length) {
        if (source.startsWith("/*", end)) [depth, end] = [depth + 1, end + 2];
        else if (source.startsWith("*/", end)) [depth, end] = [depth - 1, end + 2];
        else end++;
      }
      text = source.slice(at, end);
    } else if (!text.startsWith("//") && text.trim() !== "") {
      const kind = /^(?:[bc]?r#*"|[bc]?")/.test(text)
        ? "string"
        : text.length > 1 && text.startsWith("'")
          ? "char"
          : /^[A-Za-z_]/.test(text)
            ? "ident"
            : "punct";
      tokens.push({ kind, text, line });
    }
    line += text.split("\n").length - 1;
    at += text.length;
  }
  return tokens;
}

function stringValue(literal: string): string {
  const match = /^(?:[bc]?r(#*)"([\s\S]*)"\1|[bc]?"([\s\S]*)")$/.exec(literal);
  return match?.[2] ?? match?.[3] ?? literal;
}

type RustEmit = { where: string; event: string | null; problem: string | null };

function rustSources() {
  return filesUnder(RUST_SRC, (path) => path.endsWith(".rs")).map((file) => ({
    file,
    tokens: tokenizeRust(readFileSync(file, "utf8")),
  }));
}

/** tokens[i] 是 const 的話，讀 `const NAME: &str = "…";`（&'static str 也算）；其他型別或不是字串字面值的回 null */
function strConstAt(tokens: RustToken[], i: number): { name: string; value: string } | null {
  let k = i + 1;
  const name = tokens[k++];
  if (name?.kind !== "ident" || tokens[k++]?.text !== ":" || tokens[k++]?.text !== "&") return null;
  if (tokens[k]?.text === "'" && tokens[k + 1]?.text === "static") k += 2;
  if (tokens[k++]?.text !== "str" || tokens[k++]?.text !== "=") return null;
  const literal = tokens[k++];
  if (literal?.kind !== "string" || tokens[k]?.text !== ";") return null;
  return { name: name.text, value: stringValue(literal.text) };
}

/** 所有檔案裡的 &str const。同名定義兩次時分不出 emit 用的是哪一個，列成問題 */
function rustStrConsts(sources: ReturnType<typeof rustSources>) {
  const consts = new Map<string, string>();
  const duplicated: string[] = [];
  for (const { file, tokens } of sources) {
    tokens.forEach((token, i) => {
      const found = token.text === "const" ? strConstAt(tokens, i) : null;
      if (found === null) return;
      if (consts.has(found.name)) duplicated.push(`${where(file, token.line)} ${found.name}`);
      consts.set(found.name, found.value);
    });
  }
  return { consts, duplicated };
}

/**
 * 送事件只認 `x.emit(CONST, …)`（CONST 是 `&str` const），src-tauri 目前只用這一種寫法。
 * emit_to、emit_filter、Emitter::emit(&x, …)、turbofish 一律列成問題：要用時照 tauri 的 Emitter 簽名（版本查 src-tauri/Cargo.lock）
 * 找出事件名在第幾個參數，再擴充這裡
 */
function rustEmits(): RustEmit[] {
  const sources = rustSources();
  const { consts, duplicated } = rustStrConsts(sources);
  const emits: RustEmit[] = duplicated.map((d) => ({
    where: d,
    event: null,
    problem: "同名的 const 定義了兩次",
  }));
  for (const { file, tokens } of sources) {
    tokens.forEach((token, i) => {
      const prev = tokens[i - 1]?.text;
      if (token.kind !== "ident" || !/^emit(_|$)/.test(token.text)) return;
      if (prev !== "." && prev !== ":") return;
      const [open, name, next] = tokens.slice(i + 1, i + 4);
      const value = name?.kind === "ident" ? consts.get(name.text) : undefined;
      const measured =
        token.text === "emit" && prev === "." && open?.text === "(" && next?.text === ",";
      const at = where(file, token.line);
      emits.push(
        measured && value !== undefined
          ? { where: at, event: value, problem: null }
          : { where: at, event: null, problem: `${token.text} 不是 x.emit(&str const, …) 的寫法` }
      );
    });
  }
  return emits;
}

// ── 前端 ──

const LISTEN_FUNCTIONS = new Set(["listen", "once"]);

type FrontendListen = { where: string; event: string | null; text: string };

/**
 * 一個檔案裡收 Tauri 事件的呼叫：從 @tauri-apps/api/event import 的 listen／once（含改名），名字叫 listen／once 的函式，
 * 以及任何 `.listen(…)`／`.once(…)`（namespace import、視窗與 webview 物件上的同名方法）
 */
function tauriListens(file: string): FrontendListen[] {
  const source = ts.createSourceFile(
    file,
    readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  );
  const imported = new Set<string>();
  for (const statement of source.statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      statement.moduleSpecifier.text !== "@tauri-apps/api/event"
    ) {
      continue;
    }
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) {
      for (const element of bindings.elements) {
        if (LISTEN_FUNCTIONS.has((element.propertyName ?? element.name).text)) {
          imported.add(element.name.text);
        }
      }
    }
  }
  const found: FrontendListen[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      // 名字叫 listen／once 的也算（不管從哪裡 import）：包一層再 re-export 的話，import 的來源看不出是 Tauri
      const isListen =
        (ts.isIdentifier(callee) &&
          (imported.has(callee.text) || LISTEN_FUNCTIONS.has(callee.text))) ||
        (ts.isPropertyAccessExpression(callee) && LISTEN_FUNCTIONS.has(callee.name.text));
      if (isListen) {
        const [arg] = node.arguments;
        const key =
          arg &&
          ts.isPropertyAccessExpression(arg) &&
          ts.isIdentifier(arg.expression) &&
          arg.expression.text === "TAURI_EVENTS"
            ? arg.name.text
            : null;
        const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
        found.push({
          where: where(file, line),
          event:
            key !== null && Object.keys(TAURI_EVENTS).includes(key)
              ? TAURI_EVENTS[key as keyof typeof TAURI_EVENTS]
              : null,
          text: arg ? arg.getText(source) : "（沒有參數）",
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** 前端測試以外的 .ts／.tsx：測試裡的 mock 本來就會用字面值或自己的名稱 */
function frontendSources(): string[] {
  return filesUnder(FRONTEND_SRC, (path) => {
    const parts = relative(FRONTEND_SRC, path).split(sep);
    return (
      /\.tsx?$/.test(path) &&
      !/\.(test|spec)\.tsx?$/.test(path) &&
      !parts.includes("__tests__") &&
      parts[0] !== "test"
    );
  });
}

describe("TAURI_EVENTS", () => {
  it("covers every event Rust emits, and Rust emits each through a const", () => {
    const problems = rustEmits()
      .filter(({ event, problem }) => problem !== null || !FRONTEND_EVENTS.has(event ?? ""))
      .map(
        ({ where: at, event, problem }) =>
          `${at} ${problem ?? `送了 ${event}，前端的 TAURI_EVENTS 沒有這個名稱`}`
      );
    expect(problems).toEqual([]);
  });

  it("holds only events Rust emits", () => {
    const emitted = new Set(rustEmits().map(({ event }) => event));
    expect([...FRONTEND_EVENTS].filter((event) => !emitted.has(event))).toEqual([]);
  });

  it("is what the frontend listens to, for every event", () => {
    const listens = frontendSources().flatMap(tauriListens);
    const problems = listens
      .filter(({ event }) => event === null)
      .map(({ where: at, text }) => `${at} 收的是 ${text}，不是 TAURI_EVENTS 的名稱`);
    expect(problems).toEqual([]);
    const heard = new Set(listens.map(({ event }) => event));
    expect([...FRONTEND_EVENTS].filter((event) => !heard.has(event))).toEqual([]);
  });
});
