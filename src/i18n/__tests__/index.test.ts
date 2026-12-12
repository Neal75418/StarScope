/**
 * i18n 工具函式的單元測試。
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

// 用真的模組，不用 setup.ts 的全域 mock
vi.unmock("../index");

import { getInitialLanguage, saveLanguage, interpolate, getTranslations } from "../index";

describe("i18n utilities", () => {
  const LANGUAGE_STORAGE_KEY = "starscope-language";

  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    localStorage.clear();
  });

  describe("getInitialLanguage", () => {
    it("returns stored language from localStorage", () => {
      localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-TW");
      expect(getInitialLanguage()).toBe("zh-TW");
    });

    it("returns en from localStorage", () => {
      localStorage.setItem(LANGUAGE_STORAGE_KEY, "en");
      expect(getInitialLanguage()).toBe("en");
    });

    it("defaults to zh-TW for Chinese browser language", () => {
      Object.defineProperty(navigator, "language", {
        value: "zh-CN",
        configurable: true,
      });
      localStorage.clear();
      expect(getInitialLanguage()).toBe("zh-TW");
    });

    it("defaults to en for non-Chinese browser language", () => {
      Object.defineProperty(navigator, "language", {
        value: "en-US",
        configurable: true,
      });
      localStorage.clear();
      expect(getInitialLanguage()).toBe("en");
    });
  });

  describe("recommendation section titles on the Discover page", () => {
    // 兩區同時在探索頁上：標題一樣的話，報讀落到其中一區時分不出是哪一區
    it.each(["en", "zh-TW"] as const)("are different in %s", (language) => {
      const { recommendations, forYou } = getTranslations(language).discovery;
      expect(recommendations.title).not.toBe(forYou.title);
    });
  });

  describe("saveLanguage", () => {
    it("saves en to localStorage", () => {
      saveLanguage("en");
      expect(localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBe("en");
    });

    it("saves zh-TW to localStorage", () => {
      saveLanguage("zh-TW");
      expect(localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBe("zh-TW");
    });
  });

  describe("interpolate", () => {
    it("replaces single variable", () => {
      const result = interpolate("Hello {name}", { name: "World" });
      expect(result).toBe("Hello World");
    });

    it("replaces multiple variables", () => {
      const result = interpolate("{greeting} {name}!", { greeting: "Hello", name: "Alice" });
      expect(result).toBe("Hello Alice!");
    });

    it("handles number variables", () => {
      const result = interpolate("Score: {score}", { score: 95 });
      expect(result).toBe("Score: 95");
    });

    it("keeps placeholder if variable not provided", () => {
      const result = interpolate("Hello {name}", {});
      expect(result).toBe("Hello {name}");
    });

    it("handles multiple occurrences of same variable", () => {
      const result = interpolate("{name} says {name}", { name: "Bob" });
      expect(result).toBe("Bob says Bob");
    });
  });

  describe("Traditional Chinese wording", () => {
    it("calls the daily picks the same name in Settings as on the Discover page", () => {
      const zh = getTranslations("zh-TW");
      const { title, subtitle, empty, exclusionsSubtitle } = zh.settings.interests;

      for (const text of [subtitle, empty, exclusionsSubtitle]) {
        expect(text).toContain(`「${zh.discovery.forYou.title}」`);
      }
      for (const text of [title, subtitle, empty, exclusionsSubtitle]) {
        expect(text).not.toMatch(/feed|for you/i);
      }
    });
  });

  describe("getTranslations", () => {
    it("returns English translations", () => {
      const translations = getTranslations("en");
      expect(translations.common).toBeDefined();
      expect(translations.common.cancel).toBe("Cancel");
      expect(translations.common.save).toBe("Save");
    });

    it("returns Traditional Chinese translations", () => {
      const translations = getTranslations("zh-TW");
      expect(translations.common.cancel).toBe("取消");
      expect(translations.common.save).toBe("儲存");
    });
  });
});
