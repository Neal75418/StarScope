/**
 * 前端的情境訊號類型要跟後端的 ContextSignalType（sidecar/constants.py）一模一樣：
 * 前端多出來或值不同的，送去 /context/{id}/signals 會回 400，畫面只看得到讀取失敗；
 * 後端多出來的，回應的 signal_type 可能是 ContextSignal 型別沒列的值。
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it, expect } from "vitest";
import { CONTEXT_SIGNAL_TYPES } from "../contextSignalTypes";

/**
 * sidecar/constants.py 裡 `class ContextSignalType(StrEnum):` 的成員。只認 `NAME = "值"`（後面可以接 # 註解）這一種寫法：
 * class 裡出現別種寫法的行（單行 docstring、整行的註解、空行除外）就丟錯，不當成沒有這個成員
 */
function backendContextSignalTypes(): Record<string, string> {
  // 整行的註解先拿掉：頂格的註解行會被下面的 regex 當成 class 結束，它後面的成員就漏掉
  const source = readFileSync(resolve(process.cwd(), "sidecar/constants.py"), "utf8").replace(
    /^[ \t]*#.*\n/gm,
    ""
  );
  const found = /^class ContextSignalType\(StrEnum\):\n((?:[ \t]+.*\n|\n)*)/m.exec(source);
  if (!found) throw new Error("sidecar/constants.py 找不到 class ContextSignalType(StrEnum)");
  const members: Record<string, string> = {};
  for (const line of found[1].split("\n")) {
    const text = line.trim();
    if (text === "" || /^""".*"""$/.test(text)) continue;
    const member = /^([A-Z][A-Z0-9_]*) = "([^"]+)"(?:\s*#.*)?$/.exec(text);
    if (!member) throw new Error(`ContextSignalType 裡有看不懂的一行：${text}`);
    members[member[1]] = member[2];
  }
  return members;
}

describe("CONTEXT_SIGNAL_TYPES", () => {
  it("has exactly the backend's ContextSignalType members", () => {
    expect(CONTEXT_SIGNAL_TYPES).toEqual(backendContextSignalTypes());
  });
});
