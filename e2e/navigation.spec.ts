import { test, expect, type Page } from "@playwright/test";
import { nextFrame } from "./helpers";

test.describe("App Navigation", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/");
    await page.waitForSelector('[data-testid="page-title"]', { timeout: 15000 });
  });

  test("loads dashboard by default with page title visible", async ({ page }) => {
    const dashboardNav = page.locator('[data-testid="nav-dashboard"]');
    await expect(dashboardNav).toHaveClass(/active/);
    await expect(page.locator('[data-testid="page-title"]')).toBeVisible();
  });

  test("can navigate to all 6 pages", async ({ page }) => {
    const pages = ["discovery", "watchlist", "trends", "compare", "settings", "dashboard"];

    for (const p of pages) {
      await page.locator(`[data-testid="nav-${p}"]`).click();
      await expect(page.locator('[data-testid="page-title"]')).toBeVisible({ timeout: 10000 });
    }
  });

  test("theme toggle switches between light and dark", async ({ page }) => {
    const themeToggle = page.locator('[data-testid="theme-toggle"]');
    const initialTheme = await page.evaluate(() =>
      document.documentElement.getAttribute("data-theme")
    );

    try {
      await themeToggle.click();
      const newTheme = await page.evaluate(() =>
        document.documentElement.getAttribute("data-theme")
      );
      expect(newTheme).not.toBe(initialTheme);
    } finally {
      const current = await page.evaluate(() =>
        document.documentElement.getAttribute("data-theme")
      );
      if (current !== initialTheme) await themeToggle.click();
    }

    const restored = await page.evaluate(() => document.documentElement.getAttribute("data-theme"));
    expect(restored).toBe(initialTheme);
  });

  test("language toggle switches language", async ({ page }) => {
    const langToggle = page.locator('[data-testid="lang-toggle"]');
    const initial = await langToggle.textContent();

    try {
      await langToggle.click();
      const changed = await langToggle.textContent();
      expect(changed).not.toBe(initial);
    } finally {
      if ((await langToggle.textContent()) !== initial) await langToggle.click();
    }

    const restored = await langToggle.textContent();
    expect(restored).toBe(initial);
  });

  test("page remembers last visited page after reload", async ({ page }) => {
    await page.locator('[data-testid="nav-trends"]').click();
    await expect(page.locator('[data-testid="page-title"]')).toBeVisible({ timeout: 10000 });

    await page.reload();
    await page.waitForSelector('[data-testid="page-title"]', { timeout: 15000 });

    // 應仍在 Trends（localStorage 持久化）
    await expect(page.locator('[data-testid="nav-trends"]')).toHaveClass(/active/);
  });
});

/** 頂部列放不放得下：哪些標籤折行了、左右兩群有沒有疊到、右邊有沒有超出視窗 */
function measureHeader(page: Page) {
  return page.evaluate(() => {
    const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
    const labels = [...document.querySelectorAll(".nav-item-label")];
    const lines = (label: Element) => {
      const range = document.createRange();
      range.selectNodeContents(label);
      return new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size;
    };
    return {
      wrapped: labels.filter((label) => lines(label) > 1).map((label) => label.textContent),
      groupsApart: box(".nav-right").left >= box(".nav-items").right,
      insideWindow: box(".nav-right").right <= document.documentElement.clientWidth,
    };
  });
}

test.describe("App header in a narrow window", () => {
  // 桌面版視窗最窄 800px、預設 1000px；其餘是 App.css 換樣式的前後。離線時右邊多一個標示
  const WIDTHS = [1101, 1100, 1000, 999, 941, 940, 901, 900, 800];

  for (const [lang, dashboard, offlineWidthsWithLogoText] of [
    ["en", "Dashboard", [1101, 940, 901, 900, 800]],
    ["zh-TW", "儀表板", [1101, 1100, 1000, 999, 941, 940, 901]],
  ] as const) {
    test(`fits on one line and keeps its names (${lang})`, async ({ page, context }) => {
      await page.addInitScript((l) => localStorage.setItem("starscope-language", l), lang);
      await page.goto("/");
      await page.waitForSelector('[data-testid="page-title"]', { timeout: 15000 });

      for (const offline of [false, true]) {
        await context.setOffline(offline);
        await expect(page.locator(".offline-indicator")).toHaveCount(offline ? 1 : 0);
        const withLogoText: number[] = [];
        for (const width of WIDTHS) {
          await page.setViewportSize({ width, height: 700 });
          // 縮間距有過場動畫：等它到終點
          await expect
            .poll(() => measureHeader(page), { message: `${width}px${offline ? "，離線" : ""}` })
            .toEqual({ wrapped: [], groupsApart: true, insideWindow: true });
          if (await page.locator(".logo-text").isVisible()) withLogoText.push(width);
        }
        // 放得下時 logo 的文字要留著
        expect(withLogoText).toEqual(offline ? offlineWidthsWithLogoText : WIDTHS);
      }

      // 字型比較寬的系統上放不下時，寧可吃掉兩側的留白，也不能折行
      await page.addStyleTag({ content: "nav .nav-item-label { letter-spacing: 1em; }" });
      expect((await measureHeader(page)).wrapped).toEqual([]);

      // 最窄又離線：英文的導覽只剩圖示，中文的 logo 只剩星星
      await expect(page.getByTestId("nav-dashboard")).toHaveAccessibleName(dashboard);
      await expect(page.getByTestId("nav-dashboard")).toHaveAttribute("title", dashboard);
      await expect(page.locator(".nav-logo")).toHaveAccessibleName("StarScope");
    });
  }
});

test.describe("Settings side menu", () => {
  test.beforeEach(async ({ page }) => {
    // 減少動態效果時捲動一步到位，不用等捲動動畫
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto("/");
    await page.getByTestId("nav-settings").click();
    await expect(page.locator(".settings-nav-item").first()).toBeVisible({ timeout: 15000 });
  });

  test("each item brings its section heading into view below the app header", async ({ page }) => {
    const items = page.locator(".settings-nav-item");
    const sections = page.locator(".settings-content > *");
    const count = await items.count();
    expect(count).toBeGreaterThan(1);
    expect(await sections.count()).toBe(count);

    for (let i = 0; i < count; i++) {
      // 選單與區塊的順序相同。有的區塊捲到頁尾了還貼不到頂部列，就停在那裡；其餘的要真的捲到頂部列下面，
      // 標題本來就在畫面中間的不算。每次重量都重新點：這裡只驗點了會捲到，上面的區塊晚載入、
      // 把它推走之後 app 會不會重新對準，由下面 lands on and highlights 那幾條驗
      await expect
        .poll(
          async () => {
            await items.nth(i).click();
            return sections.nth(i).evaluate((section) => {
              const header = document.querySelector(".app-header")?.getBoundingClientRect();
              const heading = section.querySelector("h2, h3")?.getBoundingClientRect();
              if (!header || !heading) return "missing";
              if (heading.top < header.bottom) return "under the header";
              if (heading.bottom > window.innerHeight) return "below the fold";
              const bottom = document.documentElement.scrollHeight - window.innerHeight;
              if (window.scrollY >= bottom - 1) return "clear";
              const gap = section.getBoundingClientRect().top - header.bottom;
              return gap <= 40 ? "clear" : "not scrolled to";
            });
          },
          { message: `menu item ${i}: ${await items.nth(i).textContent()}` }
        )
        .toBe("clear");
    }
  });

  test("stays below the app header while the page is scrolled", async ({ page }) => {
    const scrolled = 1000;
    await nextFrame(page);
    await expect
      .poll(() =>
        page.evaluate((top) => {
          window.scrollTo(0, top);
          return window.scrollY;
        }, scrolled)
      )
      .toBe(scrolled);

    const gap = await page.evaluate(() => {
      const header = document.querySelector(".app-header")?.getBoundingClientRect();
      const item = document.querySelector(".settings-nav-item")?.getBoundingClientRect();
      return header && item ? item.top - header.bottom : null;
    });

    expect(gap).toBeGreaterThanOrEqual(0);
    expect(gap).toBeLessThanOrEqual(40);
  });

  /** 等頁面捲動停下來（連續 300ms 沒有動） */
  const scrollSettled = (page: Page) =>
    page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          let last = window.scrollY;
          let since = performance.now();
          const check = (now: number) => {
            if (window.scrollY !== last) {
              last = window.scrollY;
              since = now;
            }
            if (now - since > 300) resolve();
            else requestAnimationFrame(check);
          };
          requestAnimationFrame(check);
        })
    );

  /** 反白的是第幾項（每一個都列出來：正常只有一個） */
  const highlighted = (page: Page) =>
    page
      .locator(".settings-nav-item")
      .evaluateAll((items) =>
        items.flatMap((item, i) =>
          item.getAttribute("aria-current") === "true" && item.classList.contains("active")
            ? [i]
            : []
        )
      );

  test("highlights the item that was picked", async ({ page }) => {
    // 一般的捲動動畫：途中會經過別的區塊
    await page.emulateMedia({ reducedMotion: "no-preference" });
    const items = page.locator(".settings-nav-item");
    const count = await items.count();
    expect(count).toBeGreaterThan(3);

    // 每一項都點，再從倒數第三項往下點一遍、退回倒數第二項：倒數第二項停的位置離頁尾很近，
    // 照捲動位置會算成最後一項
    const order = Array.from({ length: count }, (_, i) => i);
    for (const i of [...order, count - 3, count - 2, count - 1, count - 2]) {
      await items.nth(i).click();
      await scrollSettled(page);
      expect(await highlighted(page), `menu item ${i}`).toEqual([i]);
    }
  });

  test("highlights the item that was picked when the page freezes halfway through the scroll", async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    const items = page.locator(".settings-nav-item");
    // 倒數第二項：它停的位置離頁尾很近，反白要是改成跟著捲動位置走，會落在最後一項
    const picked = (await items.count()) - 2;
    // 第 5 次 scroll 事件、或捲過全程的四分之一就停頓，看哪個先到：機器忙的時候 WebKit 整段捲動只發幾次，數不到 5
    const freeze = await page.evaluateHandle(() => {
      const state = { armed: false, scrolls: 0, left: 0 };
      window.addEventListener("scroll", () => {
        if (!state.armed) return;
        state.scrolls += 1;
        const whole = document.documentElement.scrollHeight - window.innerHeight;
        if (state.scrolls < 5 && window.scrollY < whole / 4) return;
        state.armed = false;
        state.left = whole - window.scrollY;
        const until = performance.now() + 300;
        while (performance.now() < until);
      });
      return state;
    });

    // 先等頁面靜下來。還在播進場動畫時就點的話，Playwright 會自己先捲一次頁面，分不出是誰捲的
    await items.nth(picked).hover();
    await scrollSettled(page);

    // 機器很忙時一格畫面就捲掉一大段，停頓會落在快捲完的地方、測不到途中：回到第一項再來一次。
    // 只有這種情況重來，點了卻沒捲就是壞了
    let left = 0;
    for (let tries = 0; tries < 3 && left <= 200; tries += 1) {
      if (tries > 0) {
        await items.first().click();
        await scrollSettled(page);
      }
      await freeze.evaluate((state) => Object.assign(state, { armed: true, scrolls: 0, left: 0 }));
      await items.nth(picked).click();
      await expect
        .poll(() => freeze.evaluate((state) => state.scrolls), "點了有捲動")
        .toBeGreaterThan(0);
      await scrollSettled(page);
      left = await freeze.evaluate((state) => state.left);
    }

    expect(left, "停頓時還有多少沒捲").toBeGreaterThan(200);
    expect(await highlighted(page)).toEqual([picked]);
  });

  test("gives every item a turn while the page is scrolled by hand, the last one at the bottom", async ({
    page,
  }) => {
    const items = page.locator(".settings-nav-item");
    const count = await items.count();
    // 先點過一項：之後自己捲，反白要跟著捲動走，不能停在點過的那一項。
    // 點第一項：它上面沒有區塊，不會因為晚載入被推走、剛開始捲就又重新對準
    await items.first().click();
    await scrollSettled(page);

    const seen = await page.evaluate(async () => {
      const frames = () =>
        new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const current = () =>
        [...document.querySelectorAll(".settings-nav-item")].findIndex(
          (item) => item.getAttribute("aria-current") === "true"
        );
      const walk = async (step: number) => {
        const turns = [current()];
        for (let before = NaN; before !== window.scrollY;) {
          before = window.scrollY;
          window.scrollBy(0, step);
          await frames();
          if (current() !== turns[turns.length - 1]) turns.push(current());
        }
        return turns;
      };
      window.scrollTo(0, 0);
      await frames();
      return { down: await walk(40), up: await walk(-40) };
    });

    const order = Array.from({ length: count }, (_, i) => i);
    expect(seen.down).toEqual(order);
    expect(seen.up).toEqual([...order].reverse());
  });

  // 興趣區塊先停在骨架，點了它下面的項目才讀到：區塊長高，把要去的地方推走。
  // 「關於」的前一項停的位置離頁尾很近，照捲動位置會算成「關於」
  for (const [when, index, id] of [
    ["on the way", 7, "import"],
    ["after the scroll got there", 7, "import"],
    ["after the scroll got there", 10, "diagnostics"],
  ] as const) {
    test(`lands on and highlights ${id} when a section above it loads ${when}`, async ({
      page,
    }) => {
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      try {
        await page.route(/\/api\/(interests|alerts\/rules)\/?(\?|$)/, async (route) => {
          await held;
          await route.continue().catch(() => {});
        });
        await page.emulateMedia({ reducedMotion: "no-preference" });
        await page.reload();
        const items = page.locator(".settings-nav-item");
        await expect(items.first()).toBeVisible({ timeout: 15000 });
        const interests = page.locator("#interests");
        await expect(interests.locator(".skeleton").first()).toBeVisible();
        const before = await interests.evaluate((el) => el.getBoundingClientRect().height);

        const section = page.locator(`#${id}`);
        await expect(items.nth(index)).toHaveText(await section.locator("h2").innerText());
        await items.nth(index).click();
        if (when === "after the scroll got there") {
          await scrollSettled(page);
          expect(await highlighted(page), "before the section above loads").toEqual([index]);
        }
        release();
        await expect(page.getByTestId("interest-term-input")).toBeVisible();
        await expect(page.locator(".settings-content .skeleton")).toHaveCount(0);
        await scrollSettled(page);

        const after = await interests.evaluate((el) => el.getBoundingClientRect().height);
        expect(after, "the section above did not grow").toBeGreaterThan(before + 40);
        expect(await highlighted(page)).toEqual([index]);
        const { gap, atBottom } = await section.evaluate((el) => ({
          gap:
            el.getBoundingClientRect().top -
            (document.querySelector(".app-header")?.getBoundingClientRect().bottom ?? NaN),
          atBottom:
            window.scrollY >= document.documentElement.scrollHeight - window.innerHeight - 1,
        }));
        expect(gap).toBeGreaterThanOrEqual(0);
        // 這一區捲到頁尾了還貼不到頂部列時，整區要看得到
        if (atBottom) await expect(section).toBeInViewport({ ratio: 0.99 });
        else expect(gap).toBeLessThanOrEqual(40);
      } finally {
        release();
        await page.unrouteAll({ behavior: "ignoreErrors" });
      }
    });
  }
});
