import { describe, it, expect, afterEach } from "vitest";
import { forgetRepoInStorage } from "../repoIdStorage";
import { STORAGE_KEYS } from "../../constants/storage";

const KEYS = [STORAGE_KEYS.DISMISSED_RECS, STORAGE_KEYS.COMPARE_REPOS];

describe("forgetRepoInStorage", () => {
  afterEach(() => {
    for (const key of KEYS) localStorage.removeItem(key);
  });

  it("takes the id out of both lists and keeps the others", () => {
    localStorage.setItem(STORAGE_KEYS.DISMISSED_RECS, JSON.stringify([3, 7, 70]));
    localStorage.setItem(STORAGE_KEYS.COMPARE_REPOS, JSON.stringify([7, 9]));

    forgetRepoInStorage(7);

    expect(KEYS.map((key) => JSON.parse(localStorage.getItem(key) ?? "null"))).toEqual([
      [3, 70],
      [9],
    ]);
  });

  it("leaves values it cannot read as they are", () => {
    // 讀不懂的值交給讀取端照舊處理
    localStorage.setItem(STORAGE_KEYS.DISMISSED_RECS, "{not json");
    localStorage.setItem(STORAGE_KEYS.COMPARE_REPOS, JSON.stringify({ 7: true }));

    expect(() => forgetRepoInStorage(7)).not.toThrow();

    expect(localStorage.getItem(STORAGE_KEYS.DISMISSED_RECS)).toBe("{not json");
    expect(localStorage.getItem(STORAGE_KEYS.COMPARE_REPOS)).toBe(JSON.stringify({ 7: true }));
  });

  it("still clears one list when the other cannot be read", () => {
    localStorage.setItem(STORAGE_KEYS.DISMISSED_RECS, "{not json");
    localStorage.setItem(STORAGE_KEYS.COMPARE_REPOS, JSON.stringify([7, 9]));

    forgetRepoInStorage(7);

    expect(localStorage.getItem(STORAGE_KEYS.COMPARE_REPOS)).toBe(JSON.stringify([9]));
  });

  it("does not create a list that was never stored", () => {
    forgetRepoInStorage(7);

    expect(KEYS.map((key) => localStorage.getItem(key))).toEqual([null, null]);
  });
});
