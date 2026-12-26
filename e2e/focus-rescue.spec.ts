/**
 * 焦點救援與還焦點在真的瀏覽器裡的行為：jsdom 量不到的 Tab 順序、按住不放的按鍵、:focus-visible 外框。
 * 不需要進 DB_MUTATING_SPECS：每一組都攔下會寫入的請求、不送到 sidecar（blockWrites；要驗按了幾次的另外計數）；
 * 斷言要看的資料用 route 回固定的，其他照常讀。
 * 除了只在 chromium 跑的滑鼠情境，一律用鍵盤操作：螢幕鎖定時 WebKit 收不到滑鼠事件。
 */

import { test, expect, type Locator, type Page, type Route } from "@playwright/test";
import { nextFrame, SIDECAR } from "./helpers";
import { holdKey, holdKeyUntil, tabKey } from "./keyboard";

/** 用鍵盤按導覽列的按鈕換頁 */
async function openPage(page: Page, navTestId: string) {
  await page.goto("/");
  await page.waitForSelector('[data-testid="page-title"]', { timeout: 15000 });
  await page.getByTestId(navTestId).focus();
  await page.keyboard.press("Enter");
}

/** 現在拿著焦點的元素，用來比對「Tab 之後到了哪裡」 */
function describeActive(page: Page) {
  return page.evaluate(() => {
    const el = document.activeElement;
    if (!el || el === document.body) return "body";
    return el.getAttribute("data-testid") ?? el.outerHTML.slice(0, 160);
  });
}

/**
 * 一支讀取的回應分三種：fail() 之後回 400（4xx 不重送，失敗馬上出現）、hold() 之後攔住等 release()、其餘回 succeed。
 * 測試結束前一定要 dispose()：攔著不回的請求在 WebKit 關頁時會被送到後端
 */
async function controlRead(
  page: Page,
  url: string | ((url: URL) => boolean),
  succeed: (route: Route) => Promise<void>
) {
  let mode: "pass" | "fail" | "hold" = "pass";
  const held: Route[] = [];
  await page.route(url, (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    if (mode === "fail") return route.fulfill({ status: 400, json: { detail: "Bad request" } });
    if (mode === "hold") {
      held.push(route);
      return;
    }
    return succeed(route);
  });
  return {
    fail: () => void (mode = "fail"),
    pass: () => void (mode = "pass"),
    hold: () => void (mode = "hold"),
    /** 攔到了就放行（之後直接回成功），還沒攔到就立刻回來：按住按鍵的迴圈每一輪都會呼叫 */
    release: async () => {
      if (held.length === 0) return;
      mode = "pass";
      for (const route of held.splice(0)) await succeed(route);
    },
    dispose: async () => {
      for (const route of held.splice(0)) await route.abort();
    },
  };
}

/** 現在拿著焦點的是不是 selector 找到的第一個元素：只查一次就回來，按住按鍵的迴圈裡用 */
function focusIsOn(page: Page, selector: string) {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    return el !== null && el === document.activeElement;
  }, selector);
}

const searchRepo = (id: number) => ({
  id,
  full_name: `octo/probe-${id}`,
  owner: "octo",
  name: `probe-${id}`,
  description: "Sample repository",
  language: "TypeScript",
  stars: 1000 + id,
  forks: 10,
  url: `https://github.com/octo/probe-${id}`,
  topics: [],
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-08-01T00:00:00Z",
  owner_avatar_url: null,
  open_issues_count: 1,
  license_spdx: "MIT",
  license_name: "MIT License",
});

const searchPage = (ids: number[], page: number, total: number) => ({
  json: {
    success: true,
    data: {
      repos: ids.map(searchRepo),
      total_count: total,
      page,
      per_page: 30,
      has_more: page * 2 < total,
    },
    message: null,
  },
});

/** 這一個的卡片比別張高：描述佔滿兩行（再長也只顯示兩行），還有一個徽章（見 mockWatchlist） */
const TALL_REPO_ID = 2;

const watchlistRepos = [1, 2, 3].map((id) => ({
  id,
  owner: "octo",
  name: `repo-${id}`,
  full_name: `octo/repo-${id}`,
  url: `https://github.com/octo/repo-${id}`,
  description: id === TALL_REPO_ID ? "Sample repository. ".repeat(40) : "Sample repository",
  language: "TypeScript",
  added_at: "2026-11-01T00:00:00Z",
  updated_at: "2026-11-10T00:00:00Z",
  stars: 1200 + id,
  forks: 30,
  stars_delta_1d: 3,
  stars_delta_7d: 20,
  stars_delta_30d: 80,
  velocity: 2.5,
  acceleration: 0.1,
  trend: 1,
  forks_delta_7d: 1,
  forks_delta_30d: 2,
  issues_delta_7d: 0,
  issues_delta_30d: 1,
  last_fetched: "2026-11-14T00:00:00Z",
  category_ids: [],
}));

const trendingRepo = (id: number) => ({
  id,
  owner: "octo",
  name: `probe-${id}`,
  full_name: `octo/probe-${id}`,
  url: `https://github.com/octo/probe-${id}`,
  description: "Sample repository",
  language: "TypeScript",
  stars: 1000 + id,
  stars_delta_7d: 5,
  stars_delta_30d: 20,
  velocity: 1.5,
  acceleration: 0.1,
  trend: 1,
  forks_delta_7d: 1,
  forks_delta_30d: 2,
  issues_delta_7d: 0,
  issues_delta_30d: 1,
  rank: id,
});

const categoryTree = ["Frontend", "Backend", "Tools"].map((name, index) => ({
  id: index + 1,
  name,
  description: null,
  icon: null,
  color: null,
  sort_order: index,
  repo_count: 0,
  children: [],
}));

/** 追蹤清單、徽章與分類都用假資料（不寫進共用的 DB）；分類的讀取由回傳值控制 */
async function mockWatchlist(page: Page) {
  await page.route(`${SIDECAR}/api/repos`, (route) =>
    route.request().method() === "GET"
      ? route.fulfill({
          json: { success: true, data: { repos: watchlistRepos, total: watchlistRepos.length } },
        })
      : route.abort()
  );
  // 兩個批次讀取用 POST，不在這裡回的話會被 blockWrites 攔掉，卡片就改成各自讀、沒有徽章
  const byRepo = <T>(data: (id: number) => T) => ({
    json: {
      success: true,
      data: { results: Object.fromEntries(watchlistRepos.map(({ id }) => [id, data(id)])) },
    },
  });
  const badge = {
    type: "hn",
    label: "HN: 528 pts",
    url: "https://news.ycombinator.com/item?id=1",
    score: 528,
    is_recent: true,
  };
  await page.route(`${SIDECAR}/api/context/badges/batch`, (route) =>
    route.fulfill(byRepo((id) => ({ repo_id: id, badges: id === TALL_REPO_ID ? [badge] : [] })))
  );
  await page.route(`${SIDECAR}/api/early-signals/batch`, (route) =>
    route.fulfill(byRepo(() => ({ signals: [], total: 0 })))
  );
  return controlRead(page, `${SIDECAR}/api/categories/tree`, (route) =>
    route.fulfill({
      json: { success: true, data: { tree: categoryTree, total: categoryTree.length } },
    })
  );
}

test.describe("Focus rescue", () => {
  test.beforeEach(async ({ page }) => blockWrites(page));

  test("closing a dialog with Enter and pressing Tab before letting go moves on from the button that opened it", async ({
    page,
    browserName,
  }) => {
    // 還焦點若等到放開 Enter 才做，按 Tab 的當下焦點在 body，Tab 會從別的地方開始走
    await openPage(page, "nav-watchlist");
    const trigger = page.getByTestId("add-repo-btn");
    await expect(trigger).toBeVisible({ timeout: 10000 });
    await trigger.focus();
    await page.keyboard.press(tabKey(browserName));
    const afterTrigger = await describeActive(page);

    await trigger.focus();
    await page.keyboard.press("Enter");
    const dialog = page.locator('div[role="dialog"]');
    await expect(dialog).toBeVisible({ timeout: 5000 });
    await dialog.getByRole("button", { name: /^(Cancel|取消)$/ }).focus();

    await page.keyboard.down("Enter");
    await expect(dialog).toBeHidden();
    await expect(trigger).toBeFocused();
    await page.keyboard.press(tabKey(browserName));
    await page.keyboard.up("Enter");

    expect(await describeActive(page)).toBe(afterTrigger);
  });

  test("holding Enter on a filter tag's remove button removes only that filter and moves to the next tag", async ({
    page,
    browserName,
  }) => {
    // 標籤被移除後焦點移到下一個標籤本身：按住的 Enter 之後的重複落在它上面，不會再移除別的標籤
    await page.route("**/api/discovery/search*", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          success: true,
          data: { repos: [], total_count: 0, page: 1, per_page: 30, has_more: false },
          message: null,
        }),
      })
    );
    await openPage(page, "nav-discovery");
    const filters = page.getByTestId("discovery-filters");
    await expect(filters).toBeVisible({ timeout: 10000 });
    await page.getByTestId("filter-language").selectOption({ index: 1 });
    await filters.getByRole("combobox", { name: /^(All Licenses|所有授權)$/ }).selectOption({
      index: 1,
    });
    await filters.getByRole("combobox", { name: /^(Min Stars|最低星數)$/ }).selectOption({
      index: 1,
    });
    const removeButtons = page.getByRole("button", { name: /^(Remove .+ filter|移除.+篩選)$/ });
    await expect(removeButtons).toHaveCount(3);
    // 第二個標籤：拿掉第一個之後位置會變，用它的名稱來源認
    const nextLabelId = await removeButtons
      .nth(1)
      .locator("xpath=..")
      .getAttribute("aria-labelledby");
    const nextTag = page.locator(`[aria-labelledby="${nextLabelId}"]`);

    // 拿掉語言之後的那一次搜尋
    const lastSearch = page.waitForResponse(
      (res) => res.url().includes("/api/discovery/search") && !res.url().includes("language")
    );
    await removeButtons.first().focus();
    const maxGap = await holdKey(page, "Enter", 5);

    await expect(
      removeButtons,
      `只少一個標籤（相鄰兩次 keyboard.down 最長間隔 ${maxGap} ms）`
    ).toHaveCount(2);
    await expect(nextTag, `相鄰兩次 keyboard.down 最長間隔 ${maxGap} ms`).toBeFocused();
    await expect(nextTag).toHaveRole("group");
    await expect(nextTag).toHaveAccessibleName(/\S/);
    // 從標籤本身往下走，下一個是它自己的 ×
    await page.keyboard.press(tabKey(browserName));
    await expect(nextTag.getByRole("button")).toBeFocused();
    // 等它回完才結束：還沒回的請求在 WebKit 關頁時會被送到後端
    await lastSearch;
  });

  test("the page title shows a focus ring when focus is moved there after using the keyboard", async ({
    page,
  }) => {
    // 程式把焦點移到標題（救援的落點）時，用鍵盤的人要看得到焦點到了哪裡
    await openPage(page, "nav-watchlist");
    const title = page.getByTestId("page-title");
    await expect(title).toBeVisible({ timeout: 10000 });

    await title.evaluate((el) => (el as HTMLElement).focus());

    await expect(title).toBeFocused();
    const outline = await title.evaluate((el) => {
      const style = getComputedStyle(el);
      return `${style.outlineStyle} ${style.outlineWidth}`;
    });
    expect(outline).toBe("solid 2px");
  });
});

/** 會寫入的請求一律攔下、不送到 sidecar；讀取交給之後登記的 route，沒有的照常讀 */
async function blockWrites(page: Page) {
  await page.route(`${SIDECAR}/api/**`, (route) =>
    route.request().method() === "GET" ? route.fallback() : route.abort()
  );
}

const triggeredAlert = (id: number) => ({
  id,
  rule_id: 7,
  rule_name: `Rule ${id}`,
  repo_id: 1,
  repo_name: "octo/repo-1",
  signal_type: "velocity",
  signal_value: 31,
  threshold: 30,
  operator: ">",
  triggered_at: `2026-12-0${id}T00:00:00+00:00`,
  acknowledged: false,
  acknowledged_at: null,
});

/** 通知中心有一則警報：按了帶去追蹤清單 */
async function routeOneAlert(page: Page) {
  await page.route(
    (url) => url.pathname === "/api/alerts/triggered",
    (route) =>
      route.request().method() === "GET"
        ? route.fulfill({ json: { success: true, data: [triggeredAlert(1)], message: null } })
        : route.fallback()
  );
}

/** 用鍵盤打開通知中心，把焦點放在第一則通知上 */
async function focusFirstNotification(page: Page) {
  await page.locator(".notification-trigger").focus();
  await page.keyboard.press("Enter");
  const notification = page.locator(".notification-body").first();
  await expect(notification).toBeVisible({ timeout: 10000 });
  await notification.focus();
  return notification;
}

/** 追蹤 40 個 repo。預設用格狀檢視：追蹤清單與儀表板整頁都比視窗長很多（清單檢視是在自己的框裡捲） */
async function routeLongWatchlist(page: Page, view: "grid" | "list" = "grid") {
  await page.addInitScript((v) => localStorage.setItem("starscope_watchlist_view_mode", v), view);
  const repos = Array.from({ length: 40 }, (_, i) => ({
    ...watchlistRepos[0],
    id: i + 1,
    name: `repo-${i + 1}`,
    full_name: `octo/repo-${i + 1}`,
  }));
  await page.route(
    (url) => url.pathname === "/api/repos",
    (route) =>
      route.request().method() === "GET"
        ? route.fulfill({
            json: { success: true, data: { repos, total: repos.length }, message: null },
          })
        : route.fallback()
  );
}

/**
 * 等頁面的進場動畫（.animated-page，往上移 8px）結束：途中量到的標題位置還會變，
 * WebKit 上途中捲到的位置也會再差 1–3px
 */
function pageEntered(page: Page) {
  return page.evaluate(async () => {
    const animations = document.querySelector(".animated-page")?.getAnimations() ?? [];
    await Promise.all(animations.map((a) => a.finished));
  });
}

/** 往下捲到 y。一定要捲得到：頁面不夠長的話後面的檢查沒有意義 */
async function scrollDownTo(page: Page, y: number) {
  await nextFrame(page);
  await expect
    .poll(() =>
      page.evaluate((top) => {
        window.scrollTo(0, top);
        return window.scrollY;
      }, y)
    )
    .toBe(y);
}

/** 標題整個露在固定的頂部列下面、沒有超出視窗（toBeInViewport 不管有沒有被頂部列蓋住） */
function titleIsClear(page: Page) {
  return page.evaluate(() => {
    const title = document.querySelector('[data-testid="page-title"]')?.getBoundingClientRect();
    const header = document.querySelector(".app-header")?.getBoundingClientRect();
    if (!title || !header) return false;
    return title.top >= header.bottom && title.bottom <= window.innerHeight;
  });
}

/**
 * 像焦點救援那樣用程式把焦點移過去（不捲動），再看外框畫出來了沒有、被哪些祖先裁掉。
 * 先捲到畫面中間：貼著捲動區邊緣時外框會被捲動區裁掉，那是捲動的位置，不是要量的。
 * 裁切只看 overflow 不是 visible 的那一軸，外框的範圍是寬＋offset，跟祖先的 padding box 比（clientLeft、clientTop 起算，
 * clientWidth、clientHeight 不含捲軸）：overflow 從那裡開始裁
 */
async function focusAndMeasureRing(target: Locator) {
  await target.evaluate((el) => {
    el.scrollIntoView({ block: "center" });
    (el as HTMLElement).focus({ preventScroll: true });
  });
  return target.evaluate((el) => {
    const style = getComputedStyle(el);
    const extent = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
    const box = el.getBoundingClientRect();
    const clipped: string[] = [];
    for (let a = el.parentElement; a; a = a.parentElement) {
      const s = getComputedStyle(a);
      const clipsX = s.overflowX !== "visible";
      const clipsY = s.overflowY !== "visible";
      if (!clipsX && !clipsY) continue;
      const outer = a.getBoundingClientRect();
      const left = outer.left + a.clientLeft;
      const top = outer.top + a.clientTop;
      const edges = [
        clipsX && box.left - extent < left - 0.5 && "left",
        clipsX && box.right + extent > left + a.clientWidth + 0.5 && "right",
        clipsY && box.top - extent < top - 0.5 && "top",
        clipsY && box.bottom + extent > top + a.clientHeight + 0.5 && "bottom",
      ].filter(Boolean);
      if (edges.length > 0)
        clipped.push(`${a.tagName.toLowerCase()}.${a.className}: ${edges.join(" ")}`);
    }
    return {
      focusVisible: el === document.activeElement && el.matches(":focus-visible"),
      drawn: style.outlineStyle !== "none" && parseFloat(style.outlineWidth) > 0,
      clipped,
    };
  });
}

async function expectWholeRing(rows: Locator, count: number) {
  await expect(rows).toHaveCount(count, { timeout: 10000 });
  for (const [index, row] of (await rows.all()).entries()) {
    const ring = await focusAndMeasureRing(row);
    expect(ring.focusVisible, `第 ${index + 1} 列拿到焦點、:focus-visible 成立`).toBe(true);
    expect(ring.drawn, `第 ${index + 1} 列畫了外框`).toBe(true);
    expect(ring.clipped, `第 ${index + 1} 列的外框沒有被裁掉`).toEqual([]);
  }
}

/** 等 TALL_REPO_ID 的徽章出現。沒有徽章的話，清單估計的列高就放得下它，看不出列高有沒有照內容量 */
async function badgeShown(page: Page) {
  await expect(page.locator(".context-badge")).toHaveCount(1, { timeout: 10000 });
}

test.describe("Focus ring on list rows inside clipping containers", () => {
  // 列貼著會捲動或裁切的容器，外框畫在框外會被裁掉：救援把焦點移到的列、用 Tab 走到的選取模式卡片，用鍵盤的人都要看得到整圈外框
  test.beforeEach(async ({ page }) => blockWrites(page));

  test("notification rows show their whole focus ring inside the scrolling list", async ({
    page,
  }) => {
    await page.route(
      (url) => url.pathname === "/api/alerts/triggered",
      (route) =>
        route.request().method() === "GET"
          ? route.fulfill({
              json: { success: true, data: [triggeredAlert(1), triggeredAlert(2)], message: null },
            })
          : route.fallback()
    );
    await openPage(page, "nav-dashboard");
    await page.locator(".notification-trigger").focus();
    await page.keyboard.press("Enter");

    // 第一則的上緣、最後一則的下緣貼著清單的邊
    await expectWholeRing(page.locator('[data-focus-row="notification"]'), 2);
  });

  test("watchlist cards show their whole focus ring inside the virtual list rows", async ({
    page,
  }) => {
    const tree = await mockWatchlist(page);
    try {
      await openPage(page, "nav-watchlist");
      await badgeShown(page);

      await expectWholeRing(page.locator('.repo-card[tabindex="-1"]'), watchlistRepos.length);
    } finally {
      await tree.dispose();
    }
  });

  test("watchlist cards in selection mode show their whole focus ring inside the virtual list rows", async ({
    page,
  }) => {
    // 選取模式的卡片本身可以 Tab 到（切換選取）
    const tree = await mockWatchlist(page);
    try {
      await openPage(page, "nav-watchlist");
      const enter = page.getByTestId("enter-selection-btn");
      await expect(enter).toBeVisible({ timeout: 10000 });
      await badgeShown(page);
      await enter.focus();
      await page.keyboard.press("Enter");

      await expectWholeRing(page.locator('.repo-card[tabindex="0"]'), watchlistRepos.length);
    } finally {
      await tree.dispose();
    }
  });

  test("selected and focused watchlist cards look different, also when both at once", async ({
    page,
    browserName,
  }) => {
    const tree = await mockWatchlist(page);
    try {
      await openPage(page, "nav-watchlist");
      const enter = page.getByTestId("enter-selection-btn");
      await expect(enter).toBeVisible({ timeout: 10000 });
      await enter.focus();
      await page.keyboard.press("Enter");
      const cards = page.locator('.repo-card[tabindex="0"]');
      await expect(cards).toHaveCount(watchlistRepos.length);

      // gap：卡片邊框（選取時是強調色）與焦點外框之間的縫有多寬。沒有縫的話兩圈黏成一條，看不出是兩圈
      const look = (card: Locator) =>
        card.evaluate((el) => {
          const accent = document.createElement("i");
          accent.style.color = "var(--accent-fg)";
          el.append(accent);
          const accentColor = getComputedStyle(accent).color;
          accent.remove();
          const s = getComputedStyle(el);
          const ring = s.outlineStyle !== "none" && parseFloat(s.outlineWidth) > 0;
          const outerEdge = -parseFloat(s.outlineOffset) - parseFloat(s.outlineWidth);
          return {
            selected: s.borderTopColor === accentColor && s.backgroundImage.includes(accentColor),
            focused: ring && s.outlineColor === accentColor,
            gap: ring ? outerEdge - parseFloat(s.borderTopWidth) : null,
          };
        });
      const gap = 2;
      // 邊框變色有過場動畫：等它到終點
      const expectLook = async (card: Locator, selected: boolean, focused: boolean) =>
        expect.poll(() => look(card)).toEqual({ selected, focused, gap: focused ? gap : null });

      await cards.nth(0).focus();
      await expectLook(cards.nth(0), false, true);
      await page.keyboard.press("Enter");
      await expectLook(cards.nth(0), true, true);
      await cards.nth(1).focus();
      await expectLook(cards.nth(0), true, false);
      await expectLook(cards.nth(1), false, true);
      await expectLook(cards.nth(2), false, false);

      // 滑鼠移上去時卡片會換邊框的顏色，選取的外緣不能跟著不見
      if (browserName === "chromium") {
        await cards.nth(0).hover();
        await expect
          .poll(() => cards.nth(0).evaluate((el) => getComputedStyle(el).transform))
          .toBe("matrix(1, 0, 0, 1, 0, -2)");
        await expectLook(cards.nth(0), true, false);
      }
    } finally {
      await tree.dispose();
    }
  });

  test("a watchlist card that lifts up under the mouse stays whole inside its virtual list row", async ({
    page,
    browserName,
  }) => {
    test.skip(browserName !== "chromium", "螢幕鎖定時 WebKit 收不到滑鼠事件");
    const tree = await mockWatchlist(page);
    try {
      await openPage(page, "nav-watchlist");
      const rows = page.locator(".virtual-repo-item");
      await expect(rows).toHaveCount(watchlistRepos.length, { timeout: 10000 });
      const card = rows.first().locator(".repo-card");
      /** 卡片上緣比列的上緣低多少：負的就是被裁掉 */
      const room = () =>
        card.evaluate(
          (el) =>
            el.getBoundingClientRect().top -
            el.closest(".virtual-repo-item")!.getBoundingClientRect().top
        );
      const resting = await room();

      await card.hover();

      await expect.poll(room).toBe(resting - 2);
      expect(await room()).toBeGreaterThanOrEqual(0);
    } finally {
      await tree.dispose();
    }
  });

  test("trend rows' expand buttons are big enough to hit and show their whole focus ring", async ({
    page,
  }) => {
    // 表格外層可以左右捲動，按鈕又比它佔的位置大：外框不能被裁、也不能蓋到旁邊的名次
    const repos = [1, 2, 3].map(trendingRepo);
    await page.route(
      (url) => url.pathname === "/api/trends/",
      (route) =>
        route.fulfill({
          json: {
            success: true,
            data: { repos, total: repos.length, sort_by: "velocity", empty_sorts: [] },
            message: null,
          },
        })
    );
    await openPage(page, "nav-trends");

    const buttons = page.locator(".trend-row-expandable .rank-col button");
    await expectWholeRing(buttons, repos.length);
    for (const button of await buttons.all()) {
      const { width, height, toBadge } = await button.evaluate((el) => {
        const box = el.getBoundingClientRect();
        const badge = el.parentElement!.querySelector(".rank-badge")!.getBoundingClientRect();
        return { width: box.width, height: box.height, toBadge: badge.left - box.right };
      });
      expect(Math.min(width, height)).toBeGreaterThanOrEqual(24);
      expect(toBadge).toBeGreaterThanOrEqual(0);
    }
  });
});

test.describe("Focus stays clear of the fixed app header", () => {
  test.beforeEach(async ({ page }) => blockWrites(page));

  /**
   * 用 Shift+Tab 回到 target，要露在頂部列下面。按之前先捲到它的上緣離視窗上緣約 top：
   * 瀏覽器不知道有固定的頂部列，沒有 App.css 的 scroll-margin-top 時會當它已經看得到，不再捲
   */
  async function stepBackOnto(page: Page, browserName: string, target: Locator, top: number) {
    /** 上緣比頂部列的下緣低多少：負的就是被蓋住 */
    const clearance = () =>
      target.evaluate(
        (el) =>
          el.getBoundingClientRect().top -
          document.querySelector(".app-header")!.getBoundingClientRect().bottom
      );
    await target.focus();
    await page.keyboard.press(tabKey(browserName));
    await expect(target).not.toBeFocused();
    await target.evaluate((el, y) => {
      window.scrollBy({ top: el.getBoundingClientRect().top - y, behavior: "instant" });
    }, top);
    expect(await clearance(), "按之前在頂部列底下").toBeLessThan(0);

    await page.keyboard.press(browserName === "webkit" ? "Alt+Shift+Tab" : "Shift+Tab");

    await expect(target).toBeFocused();
    // WebKit 移了焦點、下一次更新畫面時才捲
    await expect.poll(clearance).toBeGreaterThanOrEqual(0);
  }

  test("going back to a card, its link or its button brings it out from under the header", async ({
    page,
    browserName,
  }) => {
    await routeLongWatchlist(page);
    await openPage(page, "nav-watchlist");
    const card = page.locator(".repo-card").nth(20);
    await expect(card).toBeVisible({ timeout: 15000 });
    await pageEntered(page);

    for (const target of [card.getByRole("link").first(), card.getByRole("button").first()]) {
      // 整顆在頂部列底下、只露出一截
      for (const top of [10, 50]) {
        await stepBackOnto(page, browserName, target, top);
      }
    }

    // 選取模式的卡片本身也能拿到焦點
    await page.getByTestId("enter-selection-btn").focus();
    await page.keyboard.press("Enter");
    await expect(card).toHaveAttribute("tabindex", "0");
    await stepBackOnto(page, browserName, card, 10);
  });

  test("going back to a drop-down or a file picker in settings brings it out from under the header", async ({
    page,
    browserName,
  }) => {
    await openPage(page, "nav-settings");
    const fields = [
      page.getByTestId("interests-section").locator("select").first(),
      page.getByTestId("import-section").locator('input[type="file"]'),
    ];
    for (const field of fields) await expect(field).toBeVisible({ timeout: 15000 });
    await pageEntered(page);

    for (const field of fields) await stepBackOnto(page, browserName, field, 10);
  });

  test("does not scroll a list that scrolls by itself further than needed", async ({ page }) => {
    // 留給頂部列的距離是照整頁的捲動算的：清單自己的捲動框上方沒有頂部列
    await routeLongWatchlist(page, "list");
    await openPage(page, "nav-watchlist");
    const row = page.locator(".virtual-repo-item").nth(2);
    await expect(row).toBeVisible({ timeout: 15000 });
    await pageEntered(page);

    const moved = await row.evaluate(async (el) => {
      const list = el.parentElement!;
      const button = el.querySelector("button")!;
      // 按鈕離捲動框的上緣 10px：已經看得到，不用捲
      list.scrollTop += button.getBoundingClientRect().top - list.getBoundingClientRect().top - 10;
      const before = list.scrollTop;
      button.focus();
      // WebKit 到下一次更新畫面時才捲
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return { before, after: list.scrollTop };
    });

    expect(moved.before).toBeGreaterThan(0);
    expect(moved.after).toBe(moved.before);
  });

  test("leaves the add-to-category menu's own scrolling alone", async ({ page }) => {
    const tree = await mockWatchlist(page);
    try {
      await openPage(page, "nav-watchlist");
      for (const testId of ["enter-selection-btn", "select-all-btn", "batch-add-to-category"]) {
        const control = page.getByTestId(testId);
        await expect(control).toBeVisible({ timeout: 10000 });
        await control.focus();
        await page.keyboard.press("Enter");
      }
      const item = page.getByRole("menuitem", { name: "Frontend" });
      await expect(item).toBeFocused();

      expect(await item.evaluate((el) => getComputedStyle(el).scrollMarginTop)).toBe("0px");
    } finally {
      await tree.dispose();
    }
  });
});

test.describe("Focus after a retry works", () => {
  test.beforeEach(async ({ page }) => blockWrites(page));

  test("holding Enter on retry until the diagnostics come back does not press the button focus lands on", async ({
    page,
  }) => {
    // 重試成功後焦點移到同一區塊裡接下來的控制項（匯出日誌）；按住的 Enter 之後的重複不能把它按下去
    const diagnostics = await controlRead(page, `${SIDECAR}/api/settings/diagnostics`, (route) =>
      route.continue()
    );
    let exports = 0;
    await page.route(`${SIDECAR}/api/settings/logs*`, (route) => {
      exports += 1;
      return route.fulfill({ json: { success: true, data: { logs: "" }, message: null } });
    });
    try {
      diagnostics.fail();
      await openPage(page, "nav-settings");
      const retry = page
        .getByTestId("diagnostics-load-error")
        .getByRole("button", { name: /^(Retry|重試)$/ });
      await expect(retry).toBeVisible({ timeout: 15000 });
      await retry.focus();

      diagnostics.hold();
      const { reached, maxGap } = await holdKeyUntil(page, "Enter", {
        between: diagnostics.release,
        reached: () => focusIsOn(page, "#diagnostics > button.btn-outline"),
      });

      const note = `（相鄰兩次 keyboard.down 最長間隔 ${maxGap} ms）`;
      expect(reached, `按住期間焦點到了匯出日誌${note}`).toBe(true);
      expect(exports, `匯出日誌沒有被按下去${note}`).toBe(0);
      await expect(page.getByRole("button", { name: /^(Export Logs|匯出日誌)$/ })).toBeFocused();
    } finally {
      await diagnostics.dispose();
    }
  });

  test("holding Enter on retry in the add-to-category menu until the categories come back adds nothing", async ({
    page,
  }) => {
    // 分類讀到之後選單打開、焦點到第一個分類；按住的 Enter 之後的重複不能把選取的 repo 加進去
    const tree = await mockWatchlist(page);
    let adds = 0;
    await page.route(
      (url) => /^\/api\/categories\/\d+\/repos\/\d+$/.test(url.pathname),
      (route) => {
        adds += 1;
        return route.fulfill({ json: { success: true, data: { status: "ok", message: "" } } });
      }
    );
    try {
      tree.fail();
      await openPage(page, "nav-watchlist");
      for (const testId of ["enter-selection-btn", "select-all-btn", "batch-add-to-category"]) {
        const control = page.getByTestId(testId);
        await expect(control).toBeVisible({ timeout: 10000 });
        await control.focus();
        await page.keyboard.press("Enter");
      }
      const retry = page
        .getByTestId("batch-category-picker")
        .getByRole("button", { name: /^(Retry|重試)$/ });
      await expect(retry).toBeVisible({ timeout: 10000 });
      await retry.focus();

      tree.hold();
      const { reached, maxGap } = await holdKeyUntil(page, "Enter", {
        between: tree.release,
        reached: () => focusIsOn(page, '[data-testid="batch-category-picker"] [role="menuitem"]'),
      });

      const note = `（相鄰兩次 keyboard.down 最長間隔 ${maxGap} ms）`;
      expect(reached, `按住期間焦點到了第一個分類${note}`).toBe(true);
      expect(adds, `沒有加入任何分類${note}`).toBe(0);
      await expect(page.getByRole("menuitem", { name: "Frontend" })).toBeFocused();
    } finally {
      await tree.dispose();
    }
  });

  /** 頁面裡記下的時間（都是頁面的事件時間）：匯出日誌拿到焦點、每一下 keydown，以及匯出日誌被按了幾次 */
  interface RetryProbe {
    landedAt: number | null;
    downs: { t: number; onExport: boolean }[];
    clicks: number;
  }

  /**
   * 設定頁的診斷區塊讀不到，在重試鈕上按一下 Enter（這次讀到）；等焦點落到匯出日誌，過 afterLanding 毫秒再按一下。
   * 從焦點落下起算、不從第一下起算：重試的回應有快有慢，從第一下起算的話，慢的時候第二下會在焦點落下之前就送到
   * 重試鈕，或離落下不到 500ms，量到的不是要量的情況。時間都在頁面裡記（事件的 timeStamp），斷言前先確認前提，
   * 不成立時訊息照實說
   */
  async function pressAgainAfterLanding(page: Page, afterLanding: number) {
    const diagnostics = await controlRead(page, `${SIDECAR}/api/settings/diagnostics`, (route) =>
      route.continue()
    );
    let exports = 0;
    await page.route(`${SIDECAR}/api/settings/logs*`, (route) => {
      exports += 1;
      return route.fulfill({ json: { success: true, data: { logs: "" }, message: null } });
    });
    try {
      diagnostics.fail();
      await openPage(page, "nav-settings");
      const retry = page
        .getByTestId("diagnostics-load-error")
        .getByRole("button", { name: /^(Retry|重試)$/ });
      await expect(retry).toBeVisible({ timeout: 15000 });
      await retry.focus();
      await page.evaluate(() => {
        const isExport = (t: EventTarget | null) =>
          t instanceof Element && t.matches("#diagnostics > button.btn-outline");
        const probe: RetryProbe = { landedAt: null, downs: [], clicks: 0 };
        (window as unknown as { retryProbe: RetryProbe }).retryProbe = probe;
        document.addEventListener(
          "focusin",
          (e) => {
            if (probe.landedAt === null && isExport(e.target)) probe.landedAt = e.timeStamp;
          },
          true
        );
        document.addEventListener(
          "keydown",
          (e) => probe.downs.push({ t: e.timeStamp, onExport: isExport(e.target) }),
          true
        );
        // Enter 按下按鈕時，click 跟著 keydown 同步發生：按完就數得到，不用等匯出的請求
        document.addEventListener(
          "click",
          (e) => {
            if (isExport(e.target)) probe.clicks += 1;
          },
          true
        );
      });
      const readProbe = () =>
        page.evaluate(() => (window as unknown as { retryProbe: RetryProbe }).retryProbe);

      diagnostics.pass();
      await page.keyboard.press("Enter");
      await expect
        .poll(async () => (await readProbe()).landedAt !== null, {
          message: "前提：重試讀到之後焦點落到匯出日誌",
          intervals: [20],
          timeout: 10000,
        })
        .toBe(true);
      await page.waitForTimeout(afterLanding);
      await page.keyboard.press("Enter");

      const probe = await readProbe();
      const [first, second] = probe.downs;
      const landedAt = probe.landedAt ?? NaN;
      const sinceLanding = Math.round((second?.t ?? NaN) - landedAt);
      const note =
        `（第一下 ${Math.round(first?.t ?? NaN)}、焦點落下 ${Math.round(landedAt)}、` +
        `第二下 ${Math.round(second?.t ?? NaN)} ms，第二下離落下 ${sinceLanding} ms）`;
      expect(second?.onExport, `前提：第二下送到匯出日誌${note}`).toBe(true);
      return { clicks: probe.clicks, sinceLanding, note, exports: () => exports };
    } finally {
      await diagnostics.dispose();
    }
  }

  test("pressing Enter again right after a retry moved focus does not press the button focus landed on", async ({
    page,
  }) => {
    // 讀本機資料的重試 10–30ms 就成功，焦點在使用者看清楚之前就移到匯出日誌：連按兩下的第二下不能按到它
    const { clicks, sinceLanding, note, exports } = await pressAgainAfterLanding(page, 80);

    expect(sinceLanding, `前提：第二下在焦點落下後 500ms 內${note}`).toBeLessThan(500);
    expect(clicks, `匯出日誌沒有被按下去${note}`).toBe(0);
    expect(exports(), `（輔助）沒有送出匯出的請求${note}`).toBe(0);
  });

  test("pressing Enter again a while after a retry moved focus presses the button focus landed on", async ({
    page,
  }) => {
    const { clicks, sinceLanding, note, exports } = await pressAgainAfterLanding(page, 700);

    expect(sinceLanding, `前提：第二下在焦點落下 500ms 之後${note}`).toBeGreaterThan(500);
    expect(clicks, `匯出日誌被按下去一次${note}`).toBe(1);
    await expect.poll(exports, { message: `（輔助）送出匯出的請求${note}` }).toBe(1);
  });

  test("a search that works on retry puts focus on the results' first control", async ({
    page,
    browserName,
  }) => {
    const search = await controlRead(page, `**/api/discovery/search*`, (route) =>
      route.fulfill(searchPage([1, 2], 1, 2))
    );
    try {
      search.fail();
      await openPage(page, "nav-discovery");
      const input = page.getByTestId("discovery-search-input");
      await expect(input).toBeVisible({ timeout: 10000 });
      await input.fill("e2e-probe-retry");
      await input.press("Enter");
      const retry = page.getByTestId("discovery-search-failed").getByRole("button");
      await expect(retry).toBeVisible({ timeout: 15000 });

      search.pass();
      await retry.focus();
      await page.keyboard.press("Enter");

      await expect(page.getByRole("button", { name: /^(List view|列表檢視)$/ })).toBeFocused();
      await page.keyboard.press(tabKey(browserName));
      await expect(page.getByRole("button", { name: /^(Grid view|格狀檢視)$/ })).toBeFocused();
    } finally {
      await search.dispose();
    }
  });

  test("categories that update on retry put focus on the list below the notice", async ({
    page,
    browserName,
  }) => {
    // 讀到過之後重讀失敗：說明在分類上面，成功後說明消失、分類留著
    const tree = await mockWatchlist(page);
    try {
      await openPage(page, "nav-watchlist");
      const all = page.getByRole("button", { name: /^(All Repositories|全部儲存庫)$/ });
      await expect(all).toBeVisible({ timeout: 10000 });

      // 換頁再回來會重讀分類（refetchOnMount: "always"）
      tree.fail();
      await page.getByTestId("nav-dashboard").focus();
      await page.keyboard.press("Enter");
      await expect(all).toHaveCount(0);
      await page.getByTestId("nav-watchlist").focus();
      await page.keyboard.press("Enter");
      const retry = page
        .locator(".category-sidebar")
        .getByRole("button", { name: /^(Retry|重試)$/ });
      await expect(retry).toBeVisible({ timeout: 10000 });

      tree.pass();
      await retry.focus();
      await page.keyboard.press("Enter");

      await expect(all).toBeFocused();
      await page.keyboard.press(tabKey(browserName));
      await expect(
        page.locator('.category-list [aria-roledescription="sortable"]').first()
      ).toBeFocused();
    } finally {
      await tree.dispose();
    }
  });

  test("loading more that works on retry puts focus on the first new result", async ({
    page,
    browserName,
  }) => {
    // 下一頁接在清單最後，說明與重試鈕跟著消失：焦點移到新的第一筆（接在舊的最後一筆下面），不是新的最後一筆
    await page.route(`**/api/discovery/search*`, (route) =>
      route.fulfill(searchPage([1, 2], 1, 4))
    );
    const nextPage = await controlRead(
      page,
      (url) => url.pathname === "/api/discovery/search" && url.searchParams.get("page") === "2",
      (route) => route.fulfill(searchPage([3, 4], 2, 4))
    );
    try {
      nextPage.fail();
      await openPage(page, "nav-discovery");
      const input = page.getByTestId("discovery-search-input");
      await expect(input).toBeVisible({ timeout: 10000 });
      await input.fill("e2e-probe-load-more");
      await input.press("Enter");
      // 捲到清單最後，自動載入下一頁
      await page.getByTestId("discovery-result-2").getByRole("button").focus();
      const retry = page.getByTestId("discovery-load-more-failed").getByRole("button");
      await expect(retry).toBeVisible({ timeout: 15000 });

      nextPage.pass();
      await retry.focus();
      await page.keyboard.press("Enter");

      const firstNew = page.getByTestId("discovery-result-3");
      await expect(firstNew.getByRole("link")).toBeFocused();
      await page.keyboard.press(tabKey(browserName));
      await expect(firstNew.getByRole("button")).toBeFocused();
    } finally {
      await nextPage.dispose();
    }
  });
});

test.describe("Focus after a settings card is replaced", () => {
  test.beforeEach(async ({ page }) => blockWrites(page));

  test("connecting GitHub and cancelling the code both put focus on the section heading", async ({
    page,
    browserName,
  }) => {
    // 卡片整張換掉時焦點移到區塊標題，不移到換上的卡片的按鈕（按下去就會開始連結或中斷連結）；從標題按 Tab 接著走到新卡片的按鈕。
    // 連結狀態與代碼都用假資料，不送到 sidecar；輪詢間隔拉長，測試期間不會去問
    await page.route(`${SIDECAR}/api/github-auth/status`, (route) =>
      route.fulfill({ json: { success: true, data: { connected: false }, message: null } })
    );
    await page.route(`${SIDECAR}/api/github-auth/device-code`, (route) =>
      route.fulfill({
        json: {
          success: true,
          data: {
            device_code: "e2e-device-code",
            user_code: "E2E0-0000",
            verification_uri: "https://github.com/login/device",
            expires_in: 900,
            interval: 600,
          },
          message: null,
        },
      })
    );
    await openPage(page, "nav-settings");
    const card = page.locator(".github-connection");
    const heading = card.getByRole("heading", { level: 3 });
    const connect = card.getByRole("button", { name: /^(Connect GitHub|連結 GitHub)$/ });
    await expect(connect).toBeVisible({ timeout: 15000 });

    await connect.focus();
    await page.keyboard.press("Enter");

    await expect(card.getByText("E2E0-0000")).toBeVisible();
    await expect(heading).toBeFocused();
    await page.keyboard.press(tabKey(browserName));
    await expect(card.getByRole("button", { name: /^(Copy|複製)$/ })).toBeFocused();

    await card.getByRole("button", { name: /^(Cancel|取消)$/ }).focus();
    await page.keyboard.press("Enter");

    await expect(connect).toBeVisible();
    await expect(heading).toBeFocused();
    await page.keyboard.press(tabKey(browserName));
    await expect(connect).toBeFocused();
  });
});

test.describe("Focus after the watchlist toolbar switches modes", () => {
  test.beforeEach(async ({ page }) => blockWrites(page));

  test("entering and leaving selection mode with the keyboard keeps focus in the toolbar", async ({
    page,
    browserName,
  }) => {
    // 按下的按鈕會換成另一組控制項：進入時焦點移到「已選 0 項」（從那裡按 Tab 接著走到「取消」），離開時移回「多選」
    const tree = await mockWatchlist(page);
    try {
      await openPage(page, "nav-watchlist");
      const enter = page.getByTestId("enter-selection-btn");
      await expect(enter).toBeVisible({ timeout: 10000 });

      await enter.focus();
      await page.keyboard.press("Enter");

      await expect(page.locator(".selection-count")).toBeFocused();
      const cancel = page.getByTestId("cancel-selection-btn");
      await page.keyboard.press(tabKey(browserName));
      await expect(cancel).toBeFocused();

      await page.keyboard.press("Enter");

      await expect(enter).toBeFocused();
    } finally {
      await tree.dispose();
    }
  });
});

test.describe("Toasts after one of them is dismissed", () => {
  test.beforeEach(async ({ page }) => blockWrites(page));

  /** 趨勢頁匯出：CSV 回 400 → 錯誤提示（10 秒）在前，JSON 成功 → 成功提示（4 秒）在後 */
  async function raiseErrorThenSuccess(page: Page) {
    const repos = [1, 2, 3].map(trendingRepo);
    await page.route(
      (url) => url.pathname === "/api/trends/",
      (route) =>
        route.fulfill({
          json: {
            success: true,
            data: { repos, total: repos.length, sort_by: "velocity", empty_sorts: [] },
            message: null,
          },
        })
    );
    await page.route(
      (url) => url.pathname === "/api/export/trends.csv",
      (route) => route.fulfill({ status: 400, json: { detail: "Bad request" } })
    );
    await page.route(
      (url) => url.pathname === "/api/export/trends.json",
      (route) => route.fulfill({ json: { repos: [] } })
    );
    await openPage(page, "nav-trends");
    const trigger = page.getByTestId("trends-export-btn");
    await expect(trigger).toBeEnabled({ timeout: 15000 });
    await trigger.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("menuitem").first()).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await expect(page.locator(".toast-error")).toHaveCount(1, { timeout: 15000 });
    await trigger.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("menuitem").first()).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.locator(".toast-success")).toHaveCount(1, { timeout: 15000 });
  }

  test("closing a toast with the keyboard puts focus on the next one, which waits while focus is there", async ({
    page,
  }) => {
    // 看得到的焦點（:focus-visible）停在提示上時整疊不倒數：成功提示的 4 秒過了還在
    await raiseErrorThenSuccess(page);
    const success = page.locator(".toast-success");

    await page.locator(".toast-error .toast-dismiss").focus();
    await page.keyboard.press("Enter");

    await expect(page.locator(".toast-error")).toHaveCount(0);
    await expect(success).toBeFocused();
    await page.waitForTimeout(4500);
    await expect(success).toHaveCount(1);
    await expect(success).toBeFocused();
  });

  test("closing a toast with the mouse leaves the rest counting down", async ({
    page,
    browserName,
  }) => {
    // 滑鼠按 × 之後焦點救援把焦點移到鄰則，但那不是看得到的焦點（:focus-visible）：滑鼠移開之後成功提示照樣到時間消失。
    // 螢幕鎖定時 WebKit 收不到滑鼠事件，只在 chromium 跑
    test.skip(browserName !== "chromium", "WebKit 的滑鼠結果在螢幕鎖定時不可信");
    await raiseErrorThenSuccess(page);
    const success = page.locator(".toast-success");

    await page.locator(".toast-error .toast-dismiss").click();
    await page.mouse.move(5, 5);

    await expect(page.locator(".toast-error")).toHaveCount(0);
    await expect(success).toBeFocused();
    await expect(success).toHaveCount(0, { timeout: 8000 });
  });

  test("a key press after closing a toast with the mouse holds the rest once focus shows", async ({
    page,
    browserName,
  }) => {
    // 滑鼠按 × 之後焦點在鄰則上、看不到；按了方向鍵之後瀏覽器畫出外框，成功提示的 4 秒過了還在。
    // 螢幕鎖定時 WebKit 收不到滑鼠事件，只在 chromium 跑
    test.skip(browserName !== "chromium", "WebKit 的滑鼠結果在螢幕鎖定時不可信");
    await raiseErrorThenSuccess(page);
    const success = page.locator(".toast-success");

    await page.locator(".toast-error .toast-dismiss").click();
    await page.mouse.move(5, 5);
    await expect(page.locator(".toast-error")).toHaveCount(0);
    await expect(success).toBeFocused();

    await page.keyboard.press("ArrowDown");
    expect(await success.evaluate((el) => el.matches(":focus-visible"))).toBe(true);
    await page.waitForTimeout(4500);
    await expect(success).toHaveCount(1);
    await expect(success).toBeFocused();
  });
});

test.describe("Focus after a control on the page goes to another page", () => {
  // 舊頁連同按下去的控制項一起不在了：焦點移到新頁的標題，用鍵盤的人知道到了哪一頁。
  // 新頁第一次造訪時要先載入程式碼（舊頁先被藏起來、標題晚一點才出現），造訪過的同一次就換好
  test.beforeEach(async ({ page }) => {
    await blockWrites(page);
    await page.addInitScript(() => localStorage.setItem("starscope_trends_view_mode", "grid"));
    const repos = [1, 2, 3].map(trendingRepo);
    await page.route(
      (url) => url.pathname === "/api/trends/",
      (route) =>
        route.fulfill({
          json: {
            success: true,
            data: { repos, total: repos.length, sort_by: "velocity", empty_sorts: [] },
            message: null,
          },
        })
    );
  });

  /** 用鍵盤按趨勢卡片上的「對比」 */
  async function compareFromTrendCard(page: Page) {
    const compare = page.getByTestId("trend-compare-btn-1");
    await expect(compare).toBeVisible({ timeout: 15000 });
    await compare.focus();
    await page.keyboard.press("Enter");
  }

  test("a trend card's compare button puts focus on the Compare title the first time", async ({
    page,
  }) => {
    await openPage(page, "nav-trends");

    await compareFromTrendCard(page);

    const title = page.getByTestId("page-title");
    await expect(title).toHaveText("Compare", { timeout: 15000 });
    await expect(title).toBeFocused();
  });

  test("a trend card's compare button puts focus on the Compare title visited before", async ({
    page,
  }) => {
    await openPage(page, "nav-compare");
    await expect(page.getByTestId("page-title")).toHaveText("Compare", { timeout: 15000 });
    await page.getByTestId("nav-trends").focus();
    await page.keyboard.press("Enter");

    await compareFromTrendCard(page);

    const title = page.getByTestId("page-title");
    await expect(title).toHaveText("Compare", { timeout: 15000 });
    await expect(title).toBeFocused();
  });

  test("Enter on a notification puts focus on the Watchlist title", async ({ page }) => {
    await routeOneAlert(page);
    await openPage(page, "nav-dashboard");
    await focusFirstNotification(page);

    await page.keyboard.press("Enter");

    const title = page.getByTestId("page-title");
    await expect(title).toHaveText("Watchlist", { timeout: 15000 });
    await expect(title).toBeFocused();
  });

  // 120 是滾輪一格：標題還在視窗裡，但整個在固定的頂部列底下
  for (const scrolled of [300, 120]) {
    test(`the title scrolls into view when the page before was scrolled down ${scrolled}px`, async ({
      page,
    }) => {
      // 標題拿到焦點時要看得到：換到造訪過的長頁，沒有捲回去的話會停在舊頁捲到的位置
      await routeOneAlert(page);
      await routeLongWatchlist(page);
      await openPage(page, "nav-watchlist");
      await expect(page.getByTestId("repo-grid")).toBeVisible({ timeout: 15000 });
      // 兩頁都要長到捲得到那裡，而且停在那裡時標題看不到
      await scrollDownTo(page, scrolled);
      expect(await titleIsClear(page)).toBe(false);
      await page.getByTestId("nav-dashboard").focus();
      await page.keyboard.press("Enter");
      const title = page.getByTestId("page-title");
      await expect(title).toHaveText("Dashboard", { timeout: 15000 });
      await scrollDownTo(page, scrolled);
      await focusFirstNotification(page);

      await page.keyboard.press("Enter");

      await expect(title).toHaveText("Watchlist", { timeout: 15000 });
      await expect(title).toBeFocused();
      await pageEntered(page);
      expect(await titleIsClear(page)).toBe(true);
    });
  }
});

test.describe("Focus after a notification leads to the page already shown", () => {
  test("goes back to the bell without scrolling the page", async ({ page }) => {
    // 頁面沒有換、沒有新的標題：只是收起下拉，跟按 Esc 一樣。空白鍵放開時也不能按到鈴鐺、把下拉又打開
    await blockWrites(page);
    await routeOneAlert(page);
    await routeLongWatchlist(page);
    await openPage(page, "nav-watchlist");
    await expect(page.getByTestId("page-title")).toHaveText("Watchlist", { timeout: 15000 });
    await pageEntered(page);
    await scrollDownTo(page, 300);
    const notification = await focusFirstNotification(page);

    await page.keyboard.press("Space");

    await expect(notification).toHaveCount(0);
    const bell = page.locator(".notification-trigger");
    await expect(bell).toBeFocused();
    await expect(bell).toBeInViewport();
    expect(await page.evaluate(() => window.scrollY)).toBe(300);
  });
});
