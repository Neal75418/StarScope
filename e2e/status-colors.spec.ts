/**
 * 顏色與停用外觀：vitest 的測試沒有載入 CSS，這裡在瀏覽器裡量計算後的樣式。
 *
 * - toast：兩種主題、四種類型的訊息文字對比至少 4.5:1，圖示與關閉鈕至少 3:1（WCAG 的文字與非文字對比），圖示是類型色
 * - 成功、警告色的字（徽章、狀態列、逾時說明…）：兩種主題下，疊在三種頁面底色上、或再加一層成功或警告的淡色底，都至少 4.5:1。
 *   量的是 token 的組合，不是畫面上的每個元素：字的底不是這幾種的，要另外量
 * - 紅框裡的 .error-message 是紅字：外層的 `.dialog p`、`.error-boundary-content p` 優先權比它高，color 沒排除它的話字會變灰
 * - 新增分類失敗、警報規則表單驗證不過的說明是紅字；視窗寬到側欄排在左邊時，分類那一列放得進側欄
 * - 輸入框、下拉選單、多行文字框、選擇檔案停用時看得出來，游標也表示不能用：好幾個明確設了 color／background-color，
 *   蓋掉了瀏覽器預設的灰化，沒有全域的停用規則時停用前後看起來完全一樣。處理中標成 aria-disabled 的（不用 disabled，
 *   焦點才不會掉到 body）也一樣
 * - 標成 aria-disabled 的按鈕看起來跟停用的一樣，滑鼠移上去也一樣；沒滑過時跟可以按的看起來不同
 *
 * 新增儲存庫、新增分類攔下 POST 再讓它失敗，警報表單在送出前就被表單自己的驗證擋下，都不寫資料庫；
 * 其餘只在頁面上插入元素或暫時停用、量完就還原。比較頁的下載失敗要先播種資料，這裡沒有量。
 */

import { test, expect, type Page } from "@playwright/test";
import { SIDECAR } from "./helpers";

async function openPage(page: Page, nav: "watchlist" | "discovery" | "settings") {
  await page.goto("/");
  await page.waitForSelector('[data-testid="page-title"]', { timeout: 15000 });
  await page.locator(`[data-testid="nav-${nav}"]`).click();
  await expect(page.locator('[data-testid="page-title"]')).toBeVisible({ timeout: 10000 });
}

type Rgba = [number, number, number, number];

declare global {
  interface Window {
    colorMath: {
      parse(value: string): Rgba;
      over(top: Rgba, bottom: Rgba): Rgba;
      contrast(a: Rgba, b: Rgba): number;
    };
  }
}

/** 在頁面裡算顏色對比（WCAG 的相對亮度）的小工具，量對比的測試共用：用 addInitScript 在頁面載入前掛到 window.colorMath */
function installColorMath() {
  const parse = (value: string): Rgba => {
    const m = value.match(/^rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)$/);
    if (!m) throw new Error(`看不懂的顏色：${value}`);
    return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
  };
  /** 把半透明的 top 疊到不透明的 bottom 上 */
  const over = (top: Rgba, bottom: Rgba): Rgba =>
    [...top.slice(0, 3).map((c, i) => c * top[3] + bottom[i] * (1 - top[3])), 1] as Rgba;
  const luminance = ([r, g, b]: Rgba) =>
    [r, g, b]
      .map((c) => c / 255)
      .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
      .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
  const contrast = (a: Rgba, b: Rgba) => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };
  window.colorMath = { parse, over, contrast };
}

/** var(--x) 在目前主題下算出來的顏色（rgb() 字串，跟 getComputedStyle 的寫法一樣） */
async function resolvedColor(page: Page, token: string): Promise<string> {
  return page.evaluate((token) => {
    const probe = document.createElement("span");
    probe.style.color = `var(${token})`;
    document.body.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  }, token);
}

test.describe("Status colors", () => {
  for (const theme of ["light", "dark"] as const) {
    test(`toast text, icon and close button are readable in the ${theme} theme`, async ({
      page,
    }) => {
      await page.addInitScript(installColorMath);
      await openPage(page, "watchlist");
      const ratios = await page.evaluate(async (theme) => {
        const { parse, over, contrast } = window.colorMath;

        document.documentElement.setAttribute("data-theme", theme);
        // 照抄 Toast.tsx 的結構（改了那邊的 class，這裡要跟著改），放在自己的容器裡（不碰 React 管的那一個）
        const container = document.createElement("div");
        container.className = "toast-container";
        document.body.append(container);
        const results = [];
        for (const type of ["success", "error", "info", "warning"]) {
          const toast = document.createElement("div");
          toast.className = `toast toast-${type}`;
          toast.innerHTML =
            '<span class="toast-icon">!</span><span class="toast-message">訊息</span>' +
            '<button type="button" class="toast-dismiss">×</button>';
          container.append(toast);
          await Promise.all(toast.getAnimations({ subtree: true }).map((a) => a.finished));

          const style = getComputedStyle(toast);
          if (style.opacity !== "1") throw new Error(`toast 的 opacity 是 ${style.opacity}`);
          const canvas = parse(style.backgroundColor);
          if (canvas[3] !== 1)
            throw new Error(`toast 的底色不是不透明的：${style.backgroundColor}`);
          // 類型的淡色是疊在底色上的單色漸層；換了別的畫法就停下來，不猜
          const layers = style.backgroundImage.match(/rgba?\([^)]*\)/g);
          if (
            !style.backgroundImage.startsWith("linear-gradient(") ||
            layers?.length !== 2 ||
            layers[0] !== layers[1]
          ) {
            throw new Error(`看不懂的 toast 底：${style.backgroundImage}`);
          }
          const background = over(parse(layers[0]), canvas);
          const ratio = (selector: string) => {
            const part = getComputedStyle(toast.querySelector(selector)!);
            const [r, g, b, a] = parse(part.color);
            return contrast(over([r, g, b, a * Number(part.opacity)], background), background);
          };
          // 類型的顏色只留在圖示上
          const token = {
            success: "--success-fg",
            error: "--danger-fg",
            info: "--accent-fg",
            warning: "--warning-fg",
          }[type];
          const probe = document.createElement("span");
          probe.style.color = `var(${token})`;
          document.body.append(probe);
          const iconKeepsTypeColor =
            getComputedStyle(toast.querySelector(".toast-icon")!).color ===
            getComputedStyle(probe).color;
          probe.remove();
          results.push({
            type,
            message: ratio(".toast-message"),
            icon: ratio(".toast-icon"),
            dismiss: ratio(".toast-dismiss"),
            iconKeepsTypeColor,
          });
        }
        container.remove();
        return results;
      }, theme);

      expect(ratios).toHaveLength(4);
      for (const { type, message, icon, dismiss, iconKeepsTypeColor } of ratios) {
        expect.soft(iconKeepsTypeColor, `${type} 的圖示是類型色`).toBe(true);
        expect.soft(message, `${type} 的訊息文字`).toBeGreaterThanOrEqual(4.5);
        expect.soft(icon, `${type} 的圖示`).toBeGreaterThanOrEqual(3);
        expect.soft(dismiss, `${type} 的關閉鈕`).toBeGreaterThanOrEqual(3);
      }
    });

    test(`success and warning text reaches 4.5:1 on the page and tinted backgrounds in the ${theme} theme`, async ({
      page,
    }) => {
      await page.addInitScript(installColorMath);
      await openPage(page, "watchlist");
      const ratios = await page.evaluate((theme) => {
        const { parse, over, contrast } = window.colorMath;

        document.documentElement.setAttribute("data-theme", theme);
        const resolve = (token: string): Rgba => {
          // 沒定義的 token 不會報錯，color 會改成繼承上層的字色：字色 token 改了名的話，量到的是一般文字的顏色、照樣過
          if (getComputedStyle(document.documentElement).getPropertyValue(token).trim() === "") {
            throw new Error(`${token} 沒有定義`);
          }
          const probe = document.createElement("span");
          probe.style.color = `var(${token})`;
          document.body.append(probe);
          const color = parse(getComputedStyle(probe).color);
          probe.remove();
          return color;
        };
        const results = [];
        for (const text of ["--success-fg", "--warning-fg"]) {
          for (const surface of ["--bg-canvas", "--bg-default", "--bg-subtle"]) {
            const base = resolve(surface);
            if (base[3] !== 1) throw new Error(`${surface} 不是不透明的`);
            for (const tint of [null, "--success-subtle", "--warning-subtle"]) {
              const background = tint === null ? base : over(resolve(tint), base);
              results.push({
                label: `${text} on ${surface}${tint === null ? "" : ` + ${tint}`}`,
                ratio: contrast(resolve(text), background),
              });
            }
          }
        }
        return results;
      }, theme);

      expect(ratios).toHaveLength(18);
      for (const { label, ratio } of ratios) {
        expect.soft(ratio, label).toBeGreaterThanOrEqual(4.5);
      }
    });
  }

  test("while a repository is being added its field looks disabled, and a failure is red", async ({
    page,
  }) => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route(`${SIDECAR}/api/repos`, async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      await held;
      await route.abort();
    });
    await openPage(page, "watchlist");
    await page.locator('[data-testid="add-repo-btn"]').click();
    const dialog = page.locator('div[role="dialog"]');
    const input = dialog.locator("#add-repo-input");
    // 假 GitHub 沒錄的名字：測試在 release() 之前結束（失敗、逾時）時，攔住的 POST 可能還是送到 sidecar
    // （WebKit 上會），用這個名字只會得到 404，不會寫進資料庫
    await input.fill("octocat/e2e-probe-not-recorded");

    const look = () =>
      input.evaluate((el) => {
        const s = getComputedStyle(el);
        return [s.opacity, s.color, s.backgroundColor, s.borderTopColor].join(" | ");
      });
    // 打開時焦點在輸入框上：先拿掉焦點，比的才是「不能用」本身的差別，不是有沒有焦點
    await input.evaluate((el) => el.blur());
    const enabled = await look();

    await dialog.locator('button[type="submit"]').click();
    await expect(input).toHaveAttribute("aria-disabled", "true");
    expect(await look()).not.toBe(enabled);

    release();
    const error = dialog.locator("#add-repo-error");
    await expect(error).toBeVisible();
    await expect(error).toHaveCSS("color", await resolvedColor(page, "--danger-fg"));
  });

  test("a category that fails to save says so in red on its own line, and the row fits the sidebar", async ({
    page,
  }) => {
    await page.route(`${SIDECAR}/api/categories`, (route) =>
      route.request().method() === "POST" ? route.abort() : route.fallback()
    );
    await openPage(page, "watchlist");
    await page.locator(".category-sidebar-header button").click();
    const form = page.locator(".category-add-form");
    const overflow = () => form.evaluate((el) => el.scrollWidth - el.clientWidth);
    const rows = () =>
      form
        .locator("input, button")
        .evaluateAll(
          (els) => new Set(els.map((el) => Math.round(el.getBoundingClientRect().top))).size
        );
    // 預設 viewport 1280：側欄排在左邊（視窗 1024 px 以下時排在上面，寬度夠）。
    // 輸入框不縮的話側欄放不下它加兩顆按鈕：不換行時取消鈕超出側欄，換行時取消鈕掉到第二行
    expect(await overflow()).toBe(0);
    expect(await rows()).toBe(1);

    await form.locator("input").fill("e2e-probe-category");
    await form.locator('button[type="submit"]').click();
    const error = form.locator(".category-add-error");
    await expect(error).toBeVisible();
    await expect(error).toHaveCSS("color", await resolvedColor(page, "--danger-fg"));
    const errorTop = (await error.boundingBox())!.y;
    const inputBottom = await form
      .locator("input")
      .evaluate((el) => el.getBoundingClientRect().bottom);
    expect(errorTop).toBeGreaterThanOrEqual(inputBottom);
    expect(await overflow()).toBe(0);
    expect(await rows()).toBe(1);
  });

  test("the alert rule form shows its own validation message in red", async ({ page }) => {
    await openPage(page, "settings");
    await page
      .locator('[data-testid="alerts-section"]')
      .locator('button:has-text("Create Alert"), button:has-text("建立警報")')
      .click();
    const form = page.locator(".alert-rule-form");
    // 名稱與門檻有 required，瀏覽器會先擋；選「選定儲存庫」卻不挑是哪一個，才會走到表單自己的驗證
    await form.locator("input").first().fill("e2e-probe-alert");
    await form.locator('input[type="number"]').fill("1");
    await form.locator('input[type="radio"]').nth(1).check();
    await form.locator('button[type="submit"]').click();
    const error = form.locator(".form-error");
    await expect(error).toBeVisible();
    await expect(error).toHaveCSS("color", await resolvedColor(page, "--danger-fg"));
  });

  test("the crash screen shows its message in red", async ({ page }) => {
    await openPage(page, "watchlist");
    const color = await page.evaluate(() => {
      // 照抄 ErrorBoundary.tsx 的結構（改了那邊的 class，這裡要跟著改）
      const screen = document.createElement("div");
      screen.className = "error-boundary";
      screen.innerHTML =
        '<div class="error-boundary-content"><h2>標題</h2><p class="error-message">訊息</p></div>';
      document.body.append(screen);
      const value = getComputedStyle(screen.querySelector(".error-message")!).color;
      screen.remove();
      return value;
    });
    expect(color).toBe(await resolvedColor(page, "--danger-fg"));
  });

  test("text fields, lists and file pickers look different once disabled", async ({ page }) => {
    // 每個停用得了的欄位所在的畫面：分類新增列、新增儲存庫、探索頁搜尋、設定頁匯入
    const measure = () =>
      page.evaluate(async () => {
        const fields = [
          ...document.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(
            'input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"]), select, textarea'
          ),
        ].filter((el) => !el.disabled);
        // 只比畫面上看得到的：邊框寬度是 0 時（Chromium 的檔案欄位）邊框顏色變了也看不見，不能算。
        // 檔案欄位看得到的主要是「選擇檔案」那顆按鈕，它的樣式另外算
        const look = (el: Element) => {
          const parts = [getComputedStyle(el)];
          if (el instanceof HTMLInputElement && el.type === "file") {
            parts.push(getComputedStyle(el, "::file-selector-button"));
          }
          return parts
            .map((s) => {
              const border =
                s.borderTopStyle === "none" || parseFloat(s.borderTopWidth) === 0
                  ? ""
                  : s.borderTopColor;
              return [s.opacity, s.color, s.backgroundColor, border].join(" | ");
            })
            .join(" || ");
        };
        // 停用時游標也要表示不能用（檔案欄位看按鈕上的）
        const cursor = (el: Element) =>
          el instanceof HTMLInputElement && el.type === "file"
            ? getComputedStyle(el, "::file-selector-button").cursor
            : getComputedStyle(el).cursor;
        const settle = (el: Element) => Promise.all(el.getAnimations().map((a) => a.finished));
        const same: string[] = [];
        const clickable: string[] = [];
        const names: string[] = [];
        // 停用一次、標成 aria-disabled 一次（處理中的欄位這樣標，焦點才不會掉）。選擇檔案沒有標成 aria-disabled 的
        const modes = [
          {
            label: "disabled",
            on: (el: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement) =>
              (el.disabled = true),
            off: (el: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement) =>
              (el.disabled = false),
          },
          {
            label: "aria-disabled",
            on: (el: Element) => el.setAttribute("aria-disabled", "true"),
            off: (el: Element) => el.removeAttribute("aria-disabled"),
          },
        ];
        for (const el of fields) {
          const form = el.closest("form")?.getAttribute("class");
          const name =
            (form ? `${form} > ` : "") +
            el.tagName.toLowerCase() +
            (el.id ? `#${el.id}` : "") +
            (el.dataset.testid ? `[data-testid=${el.dataset.testid}]` : "") +
            (el.getAttribute("class") ? `.${el.getAttribute("class")!.split(" ").join(".")}` : "") +
            `[${el.getAttribute("type") ?? ""}]`;
          names.push(name);
          for (const mode of modes) {
            if (
              mode.label === "aria-disabled" &&
              el instanceof HTMLInputElement &&
              el.type === "file"
            )
              continue;
            (document.activeElement as HTMLElement | null)?.blur();
            await settle(el);
            const before = look(el);
            mode.on(el);
            await settle(el);
            const after = look(el);
            const disabledCursor = cursor(el);
            mode.off(el);
            if (before === after) same.push(`${name} (${mode.label}): ${before}`);
            if (disabledCursor !== "not-allowed")
              clickable.push(`${name} (${mode.label}): ${disabledCursor}`);
          }
        }
        return { names, same, clickable };
      });

    const seen: string[] = [];
    const unchanged: string[] = [];
    const stillClickable: string[] = [];
    const collect = async () => {
      const { names, same, clickable } = await measure();
      seen.push(...names);
      unchanged.push(...same);
      stillClickable.push(...clickable);
    };

    await openPage(page, "watchlist");
    await page.locator(".category-sidebar-header button").click();
    await expect(page.locator(".category-add-form input")).toBeVisible();
    await page.locator('[data-testid="add-repo-btn"]').click();
    await expect(page.locator("#add-repo-input")).toBeVisible();
    await collect();

    await openPage(page, "discovery");
    await expect(page.locator('[data-testid="discovery-search-input"]')).toBeVisible();
    await collect();

    await openPage(page, "settings");
    await expect(page.locator(".import-textarea")).toBeVisible();
    await collect();

    // 掃到的清單要涵蓋 app 裡真的會停用的那幾個，不然全綠可能只是沒掃到
    for (const expected of [
      "category-add-form > input",
      "input#add-repo-input",
      "input[data-testid=discovery-search-input]",
      "textarea#import-text-input.import-textarea",
      "input#import-file-input[file]",
    ]) {
      expect(
        seen.some((name) => name.includes(expected)),
        `${expected}（掃到：${seen.join("、")}）`
      ).toBe(true);
    }
    expect(unchanged).toEqual([]);
    expect(stillClickable).toEqual([]);
  });

  test("buttons marked unavailable with aria-disabled look like disabled ones, also under the pointer", async ({
    page,
  }) => {
    // 處理中的按鈕用 aria-disabled（停用正拿著焦點的按鈕，焦點會掉到 body）：看起來要跟停用的一樣（滑鼠移上去也一樣），
    // 沒滑過時也要跟可以按的看起來不同。探索頁的按鈕是 CSS module 的 class，從樣式表找出實際的名稱
    await openPage(page, "discovery");
    await expect(page.locator('[data-testid="discovery-search-input"]')).toBeVisible();
    const kinds = await page.evaluate(() => {
      const selectors = [...document.styleSheets].flatMap((sheet) => {
        try {
          return [...sheet.cssRules].map((rule) =>
            rule instanceof CSSStyleRule ? rule.selectorText : ""
          );
        } catch {
          return [];
        }
      });
      const moduleClass = (local: string) =>
        selectors
          .map((s) => s.match(new RegExp(`\\.([\\w-]*${local}[\\w-]*):disabled`))?.[1])
          .find(Boolean) ?? `（樣式表裡找不到 ${local}:disabled）`;
      return Object.entries({
        btn: "btn",
        "btn-primary": "btn btn-primary",
        "btn-secondary": "btn btn-secondary",
        "btn-danger": "btn btn-danger",
        "btn-warning": "btn btn-warning",
        "btn-outline": "btn btn-outline",
        "digest-refresh": "digest-refresh",
        searchButton: moduleClass("searchButton"),
        addButton: moduleClass("addButton"),
        loadMoreButton: moduleClass("loadMoreButton"),
        batchAddButton: moduleClass("batchAddButton"),
      });
    });
    expect(kinds.filter(([, cls]) => cls.startsWith("（"))).toEqual([]);

    // 每一種各一顆停用的、一顆標成 aria-disabled 的、一顆可以按的（對照：滑鼠移上去量不量得到、停用的外觀有沒有作用）
    await page.evaluate((list) => {
      const box = document.createElement("div");
      box.id = "e2e-unavailable-buttons";
      box.style.cssText =
        "position:fixed;top:40px;left:40px;z-index:99999;display:flex;flex-wrap:wrap;gap:12px;max-width:900px;padding:12px;background:var(--bg-canvas)";
      const add = (kind: string, cls: string, how: string) => {
        const button = document.createElement("button");
        button.type = "button";
        button.className = cls;
        button.textContent = kind;
        button.dataset.kind = kind;
        button.dataset.how = how;
        if (how === "disabled") button.disabled = true;
        if (how === "aria") button.setAttribute("aria-disabled", "true");
        box.append(button);
      };
      for (const [kind, cls] of list) {
        add(kind, cls, "disabled");
        add(kind, cls, "aria");
        add(kind, cls, "enabled");
      }
      document.body.append(box);
    }, kinds);

    const look = async (kind: string, how: string, hovered: boolean) => {
      const button = page.locator(
        `#e2e-unavailable-buttons [data-kind="${kind}"][data-how="${how}"]`
      );
      if (hovered) {
        const rect = (await button.boundingBox())!;
        await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2);
      } else {
        await page.mouse.move(1, 1);
      }
      // 看得到的樣子跟游標分開：游標要滑鼠在上面才看得到
      return button.evaluate(async (el) => {
        await Promise.all(el.getAnimations().map((a) => a.finished));
        const s = getComputedStyle(el);
        return {
          visible: [
            s.opacity,
            s.color,
            s.backgroundColor,
            s.backgroundImage,
            s.borderTopColor,
            s.boxShadow,
            s.transform,
          ].join(" | "),
          cursor: s.cursor,
        };
      });
    };

    // 對照：每一種可以按的滑鼠移上去都會變，量得到滑鼠移上去的樣子（滑鼠沒移到那一顆的話，下面的比較兩邊都沒滑到、照樣相等）
    const hoverNotSeen: string[] = [];
    for (const [kind] of kinds) {
      if (
        (await look(kind, "enabled", true)).visible === (await look(kind, "enabled", false)).visible
      ) {
        hoverNotSeen.push(kind);
      }
    }
    expect(hoverNotSeen).toEqual([]);

    const differs: string[] = [];
    for (const [kind] of kinds) {
      for (const hovered of [false, true]) {
        const disabled = await look(kind, "disabled", hovered);
        const aria = await look(kind, "aria", hovered);
        if (disabled.visible !== aria.visible || disabled.cursor !== aria.cursor) {
          differs.push(
            `${kind}${hovered ? "（滑鼠在上面）" : ""}：disabled ${JSON.stringify(disabled)}；aria-disabled ${JSON.stringify(aria)}`
          );
        }
      }
    }
    expect(differs).toEqual([]);

    // 停用的外觀要真的有作用：沒滑過時，標成 aria-disabled 的跟可以按的看起來不同（只比看得到的，不算游標）
    const sameAsEnabled: string[] = [];
    for (const [kind] of kinds) {
      if (
        (await look(kind, "aria", false)).visible === (await look(kind, "enabled", false)).visible
      ) {
        sameAsEnabled.push(kind);
      }
    }
    expect(sameAsEnabled).toEqual([]);
  });
});
