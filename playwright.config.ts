import { defineConfig, devices } from "@playwright/test";

/**
 * StarScope 的 Playwright e2e 設定
 * @see https://playwright.dev/docs/test-configuration
 */
/**
 * e2e 專屬 port：刻意不同於開發用的 8008/1420，測試才不會接管開發者正在跑的
 * server 與真實資料庫。CI 手動起 server 時必須用同一組（見 .github/workflows/test.yml）。
 */
const E2E_SIDECAR_PORT = 8009;
/** e2e 的假 GitHub（e2e/fake_github/server.py）；CI 的 test.yml 寫死同一個值 */
const E2E_FAKE_GITHUB_PORT = 8010;
const E2E_WEB_PORT = 1421;

/** 不能跟別的測試同時跑、要單獨依序跑的 spec；怎麼判斷要不要加進來見下方 projects 的說明 */
const DB_MUTATING_SPECS = [
  "**/compare-flow.spec.ts",
  "**/watchlist-add.spec.ts",
  "**/settings-persistence.spec.ts",
  "**/focus-rescue-delete.spec.ts",
  "**/for-you-feed.spec.ts",
];

// noinspection JSUnusedGlobalSymbols — Playwright 依檔名慣例載入本檔，不經由 import。
// 證據：CI 跑 `playwright test --project=db-mutating`，而該 project 名稱定義在下方，
// 設定檔若沒被載入這道指令會直接失敗。
export default defineConfig({
  testDir: "./e2e",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 1 : undefined,
  reporter: process.env.CI ? "github" : "html",

  use: {
    baseURL: `http://localhost:${E2E_WEB_PORT}`,
    trace: "on-first-retry",
    screenshot: "only-on-failure",
  },

  // 所有 spec 寫同一個資料庫。同時跑時一支寫的資料會影響另一支（不同瀏覽器跑的同一支也算）、又沒辦法用專屬名稱隔開的，
  // 把其中一邊收進 db-mutating：它排在其他瀏覽器 project 之後、串行單 worker 執行，兩邊就不會同時跑。收了這些：
  //   - 播種 repo（compare-flow、watchlist-add）：dashboard-widgets（引導卡）、watchlist-flow（重新整理鈕停用）的斷言
  //     要追蹤清單是空的
  //   - 改伺服器端的全域設定（settings-persistence）：三個瀏覽器同時改會互相覆寫、各自把過期的原值寫回去，
  //     這一輪剩下的時間可能停在錯的值
  //   - 刪分類、看焦點移到哪一列（focus-rescue-delete）：它會連續建三個分類，別的 spec 剛好同時建的插進中間，
  //     落點就不一樣
  //   - 加興趣（for-you-feed）：資料庫裡一有興趣，別的 spec 開探索頁時前端就自己送「產生推薦」，去打假 GitHub 沒有的搜尋端點
  // 代價：這些 spec 只在 chromium 跑，且前面任一 project 失敗時不會執行。
  // 只新增自己專屬名稱的資料、跑完就清掉，跟它同時跑的 spec 不受影響的（category-management）不用收，
  // 規則見 e2e/helpers.ts 開頭
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
      testIgnore: DB_MUTATING_SPECS,
    },
    {
      name: "firefox",
      use: { ...devices["Desktop Firefox"] },
      testIgnore: DB_MUTATING_SPECS,
    },
    {
      name: "webkit",
      use: { ...devices["Desktop Safari"] },
      testIgnore: DB_MUTATING_SPECS,
    },
    {
      name: "db-mutating",
      use: { ...devices["Desktop Chrome"] },
      testMatch: DB_MUTATING_SPECS,
      // CI 只安裝 chromium，列上 firefox/webkit 會讓它嘗試啟動未安裝的瀏覽器
      dependencies: process.env.CI ? ["chromium"] : ["chromium", "firefox", "webkit"],
      // 單 worker：fullyParallel 會把同 spec 的測試分散到多個 worker，
      // 每個 worker 各跑一次 beforeAll/afterAll → 併發播種 UNIQUE 互撞、
      // 先結束的 worker 清理時會刪掉另一個 worker 正在用的資料。
      fullyParallel: false,
      workers: 1,
    },
  ],

  // e2e 跑自己的 sidecar（port 8009、/tmp 的資料目錄）與 vite（1421），不重用既有的 server：接管開發者正在跑的 sidecar
  // 就是動真實資料庫，測試進探索頁會用真實的興趣清單產生當天的 feed，把它提前用掉（seen_repos 是永久的）。
  // sidecar 只連本機的假 GitHub、不帶 token：不受 GitHub 匿名配額影響，也不會真的在 GitHub 上按 star。
  // 不讀開發者的 .env（PYTHON_DOTENV_DISABLED），GITHUB_TOKEN 給空字串蓋掉 shell 裡設的：同一個 spec 在每台機器上結果才會一樣
  webServer: process.env.CI
    ? undefined // CI 的 server 由 test.yml 的步驟起
    : [
        {
          command: `sidecar/.venv/bin/python e2e/fake_github/server.py --port ${E2E_FAKE_GITHUB_PORT}`,
          url: `http://127.0.0.1:${E2E_FAKE_GITHUB_PORT}/__fake_github/health`,
          reuseExistingServer: false,
          // 正常不到一秒就起來；上限跟 sidecar 一樣，機器忙的時候才不會整輪沒跑
          timeout: 60000,
        },
        {
          // 每輪從空的資料目錄開始：留著追蹤中的 repo 的話，sidecar 啟動時的收集會去查真的 Hacker News
          // （假 GitHub 只管 GitHub）。刪的路徑寫死，跟後面的 STARSCOPE_DATA_DIR 是同一個。
          // 判斷 port 有沒有人在用要用 port、不能用 url：url 只認 2xx 到 403 的回應，占著 port 的行程回別的
          // 狀態碼時照樣執行指令，會刪掉別人正在用的目錄；port 只要連得上就直接失敗、不執行指令。
          // sidecar 啟動完才開始聽 port，所以連得上就是起好了
          command:
            `rm -rf /tmp/starscope-e2e && ` +
            `cd sidecar && PORT=${E2E_SIDECAR_PORT} STARSCOPE_DATA_DIR=/tmp/starscope-e2e DEBUG=false ` +
            `PYTHON_DOTENV_DISABLED=1 PYTHON_KEYRING_BACKEND=keyring.backends.null.Keyring GITHUB_TOKEN= ` +
            `STARSCOPE_GITHUB_API_BASE=http://127.0.0.1:${E2E_FAKE_GITHUB_PORT} .venv/bin/python main.py`,
          port: E2E_SIDECAR_PORT,
          reuseExistingServer: false,
          timeout: 60000,
        },
        {
          // STARSCOPE_E2E 讓這個 vite 用自己的快取目錄，開著 app 也起得來（原因見 vite.config.ts 的 cacheDir）
          command: `STARSCOPE_E2E=1 VITE_API_URL=http://127.0.0.1:${E2E_SIDECAR_PORT} npm run dev -- --port ${E2E_WEB_PORT} --strictPort`,
          url: `http://localhost:${E2E_WEB_PORT}`,
          reuseExistingServer: false,
          timeout: 30000,
        },
      ],
});
