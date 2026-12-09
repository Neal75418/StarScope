/**
 * 前端認得的原因代碼，每一個都要以字串出現在 sidecar 非測試的 Python 原始碼裡。出現不等於一定會送：
 * 這條只擋前端拼錯、或後端改了名稱而前端沒跟上。只比代碼字串，不比型別。
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, it, expect } from "vitest";
import { ERROR_CODES } from "../errorCodes";

/**
 * sidecar 底下 app 的 .py 內容：根目錄的 .py，加上 Python package（有 __init__.py 的目錄）裡的。
 * 不讀 tests（測試裡寫了某個代碼，不代表 app 會送），也不進不是 package 的目錄：.venv／venv 的第三方套件、
 * 打包的輸出與各種快取都不是，裡面剛好有同名字串時，後端沒有的代碼也會過
 */
function engineSources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      const isPackage = existsSync(join(path, "__init__.py"));
      return isPackage && entry.name !== "tests" ? engineSources(path) : [];
    }
    return entry.name.endsWith(".py") ? [readFileSync(path, "utf8")] : [];
  });
}

describe("ERROR_CODES", () => {
  it("names every code after itself", () => {
    // 名稱跟值不同的話，照名稱引用的地方比對的是另一個代碼
    const mismatched = Object.entries(ERROR_CODES).filter(([name, code]) => name !== code);
    expect(mismatched).toEqual([]);
  });

  it("holds only codes that appear as strings in the engine's source", () => {
    const sources = engineSources(resolve(process.cwd(), "sidecar"));
    const missing = Object.values(ERROR_CODES).filter(
      (code) =>
        !sources.some((source) => source.includes(`"${code}"`) || source.includes(`'${code}'`))
    );
    expect(missing).toEqual([]);
  });
});
