/**
 * e2e 資料清理 helpers。
 *
 * e2e 一律起自己的 sidecar（port 8009、資料目錄 /tmp/starscope-e2e；本機見 playwright.config 的 webServer，
 * CI 由 test.yml 用同一組值起），不重用開發者正在跑的 server，碰不到真實資料庫。每一輪都從空的資料目錄開始
 * （本機由 playwright.config 在啟動 sidecar 前清掉，CI 的 runner 每次都是新的），跑完留著，失敗時看得到日誌。
 * 但同一輪的所有 project（各瀏覽器與 db-mutating）都寫同一個資料庫。
 * 任何會新增資料的測試都必須遵守三條紀律：
 *
 * 1. 用專屬的 sentinel 名稱（例如 e2e-probe-*：清理只刪得到自己的資料，也不會跟別的 spec 撞名）
 * 2. 開跑前先清一次殘留（同一輪裡中斷過的測試留下的，會讓重試或別的瀏覽器的「新增」變成重複而失敗）
 * 3. 清理放在 finally（斷言失敗也不能把資料留給同一輪的其他 spec）
 */

import type { APIRequestContext, Page } from "@playwright/test";

/**
 * e2e 專屬的 sidecar（見 playwright.config 的 webServer）。
 * 刻意不是開發用的 8008：測試永遠跑在自己的 port + 自己的資料目錄上，
 * 不會接管開發者正在跑的 sidecar、也就碰不到真實資料庫。
 */
export const SIDECAR = "http://127.0.0.1:8009";

/**
 * 測試用 repo 一律取自 GitHub 官方 fixture 帳號 octocat。
 * e2e 的 sidecar 連的是本機的假 GitHub（e2e/fake_github），它只認 repos/ 裡錄下來的這幾個：
 * 新增 fixture 要先錄那個 repo 的真實回應（sidecar/tests/test_e2e_fake_github.py 會檢查）。
 * fullyParallel 之下各 spec 平行跑，fixture 不得跨 spec 共用，撞名會互刪。
 */
export const FIXTURES = {
  watchlistFlow: "octocat/Hello-World",
  compare: ["octocat/Spoon-Knife", "octocat/octocat.github.io"],
} as const;

export async function isRepoTracked(request: APIRequestContext, fullName: string) {
  const res = await request.get(`${SIDECAR}/api/repos`);
  if (!res.ok()) return false;
  const body = await res.json();
  return Boolean(body?.data?.repos?.some((r: { full_name: string }) => r.full_name === fullName));
}

/**
 * 透過 API 新增 repo（會觸發 sidecar 向 GitHub 抓 metadata）。冪等：
 * 「已存在」也算成功——平行 worker 同時播種同一 fixture 時後到者拿 400。
 */
export async function addRepoViaApi(request: APIRequestContext, fullName: string) {
  const [owner, name] = fullName.split("/");
  const res = await request.post(`${SIDECAR}/api/repos`, { data: { owner, name } });
  if (res.ok()) return true;
  return isRepoTracked(request, fullName);
}

export async function removeRepoByFullName(request: APIRequestContext, fullName: string) {
  const res = await request.get(`${SIDECAR}/api/repos`);
  if (!res.ok()) return;
  const body = await res.json();
  const hit = body?.data?.repos?.find(
    (r: { id: number; full_name: string }) => r.full_name === fullName
  );
  if (!hit) return;
  // 永久刪除只接受已封存的 repo（追蹤中的會回 400），所以要先取消追蹤再刪。
  // 少了第一步，清理會靜默失敗並把狀態留給下一個測試。
  await request.post(`${SIDECAR}/api/repos/${hit.id}/unstar`);
  await request.delete(`${SIDECAR}/api/repos/${hit.id}`);
}

export async function removeInterestByTerm(request: APIRequestContext, term: string) {
  const res = await request.get(`${SIDECAR}/api/interests`);
  if (!res.ok()) return;
  const body = await res.json();
  const hit = body?.data?.interests?.find((i: { id: number; term: string }) => i.term === term);
  if (hit) await request.delete(`${SIDECAR}/api/interests/${hit.id}`);
}

export async function removeCategoryByName(request: APIRequestContext, name: string) {
  const res = await request.get(`${SIDECAR}/api/categories/tree`);
  if (!res.ok()) return;
  const body = await res.json();
  if (!body?.success || !Array.isArray(body?.data?.tree)) return;
  for (const cat of body.data.tree) {
    if (cat.name === name) await request.delete(`${SIDECAR}/api/categories/${cat.id}`);
  }
}

/**
 * 等下一格畫面過去。換頁之後要自己捲之前先等：App 在新頁第一次畫出來的那一格會再捲回頂端一次，
 * 機器忙的時候測試可能搶在那之前捲，捲到的位置就被蓋掉
 */
export async function nextFrame(page: Page) {
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
}
