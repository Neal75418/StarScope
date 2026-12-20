import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { visualizer } from "rollup-plugin-visualizer";

const host = process.env.TAURI_DEV_HOST;

// https://vite.dev/config/
export default defineConfig(async () => ({
  plugins: [
    react(),
    // Bundle 分析器（僅在 build 時生成）
    process.env.ANALYZE &&
      visualizer({
        filename: "dist/stats.html",
        open: true,
        gzipSize: true,
        brotliSize: true,
        template: "treemap", // sunburst, treemap, network
      }),
  ].filter(Boolean),

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,

  // Build optimizations
  build: {
    // Safari 照 src-tauri/tauri.conf.json 宣告的最低 macOS：12.3 內建的是 15.4，兩個要一起改。其餘是 Vite 7 的預設目標。
    // 不能用 Vite 8 的預設（safari16.4／chrome111）：CSS 的 media query 會被改寫成 range 語法 (width<=768px)，
    // WebKitGTK 2.40 以前（沒更新的 Linux 發行版）認不得，斷點會靜默失效
    target: ["chrome107", "edge107", "firefox104", "safari15.4"],
    rolldownOptions: {
      output: {
        // 把 recharts 分成獨立的一塊（Rolldown 不支援 Rollup 的 manualChunks 物件寫法）。
        // 它跟主程式共用的依賴也會被收進這一塊，所以 index.html 會在啟動時預載它
        codeSplitting: {
          groups: [{ name: "recharts", test: /node_modules[\\/]recharts[\\/]/ }],
        },
      },
    },
  },
  // e2e 的 vite（playwright.config.ts 與 CI 帶 STARSCOPE_E2E=1）用自己的快取目錄。vite 會擋下同一個專案的第二個 dev server，
  // 但只查 cacheDir/lock 底下的紀錄，分開之後開著 app 也能跑 e2e；依賴快取也各用各的，e2e 重打依賴時不會刪掉 app
  // 正在用的那份。不用 --bypass-lock：加在 dev script 會連 app 被開兩次的檢查一起拿掉；只加在 e2e 的指令上，
  // 兩邊仍共用 node_modules/.vite/deps，會互相刪掉重打
  cacheDir: process.env.STARSCOPE_E2E ? "node_modules/.vite-e2e" : undefined,

  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      // 另外排除測試產物：npm run test:coverage 會在 coverage/ 寫出約 400 個
      // HTML 檔，vite 預設會監看它們，於是跑完覆蓋率之後 npm run dev 會被
      // 幾百次 page reload 洗版，每次都重掛整個 app 並重抓所有 API。
      // 這些目錄都在 .gitignore 裡，但 vite 的 watcher 不看 .gitignore。
      ignored: ["**/src-tauri/**", "**/coverage/**", "**/.venv/**", "**/htmlcov/**"],
    },
  },
}));
