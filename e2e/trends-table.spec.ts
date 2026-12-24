/**
 * 趨勢頁表格的樣子：vitest 的測試沒有載入 CSS，顏色在瀏覽器裡量。排行用攔下來的固定資料，不寫資料庫。
 */

import { test, expect } from "@playwright/test";

const trendingRepo = (rank: number) => ({
  id: rank,
  owner: "octo",
  name: `probe-${rank}`,
  full_name: `octo/probe-${rank}`,
  url: `https://github.com/octo/probe-${rank}`,
  description: null,
  language: null,
  stars: 1000 - rank,
  stars_delta_7d: 5,
  stars_delta_30d: 20,
  velocity: 1.5,
  acceleration: 0.1,
  trend: 1,
  forks_delta_7d: 1,
  forks_delta_30d: 2,
  issues_delta_7d: 0,
  issues_delta_30d: 1,
  rank,
});

test("the top three keep their own rank colours while a row is expanded", async ({ page }) => {
  const repos = [1, 2, 3, 4].map(trendingRepo);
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
  await page.goto("/");
  await page.getByTestId("nav-trends").focus();
  await page.keyboard.press("Enter");
  const badges = page.locator(".rank-badge");
  await expect(badges).toHaveCount(repos.length);
  const colours = () =>
    badges.evaluateAll((els) =>
      els.map((el) => {
        const { backgroundColor, color } = getComputedStyle(el);
        return `${backgroundColor} ${color}`;
      })
    );
  const collapsed = await colours();
  // 前三名各有各的顏色，第四名是一般的
  expect(new Set(collapsed).size).toBe(4);

  // 展開的詳細資料自己佔一列，夾在第 1 名與第 2 名中間
  await page.getByTestId("trend-row-1").getByRole("button").press("Enter");
  await expect(page.getByTestId("trend-expanded-1")).toBeVisible();

  expect(await colours()).toEqual(collapsed);
});
