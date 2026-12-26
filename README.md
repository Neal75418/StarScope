<div align="center">

# ⭐ StarScope

**GitHub Project Intelligence for Engineers**

_Don't just count stars — catch rising stars early._

![Tauri](https://img.shields.io/badge/Tauri-v2-24C8D8?logo=tauri&logoColor=white)
![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)
![Python](https://img.shields.io/badge/Python-3.14-3776AB?logo=python&logoColor=white)
![FastAPI](https://img.shields.io/badge/FastAPI-0.137.2+-009688?logo=fastapi&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-6.0-3178C6?logo=typescript&logoColor=white)
![SQLite](https://img.shields.io/badge/SQLite-Database-003B57?logo=sqlite&logoColor=white)

</div>

---

StarScope 是一款開源桌面應用，幫助工程師以**動能（velocity）**而非絕對數字追蹤 GitHub 專案趨勢。
透過 star 加速度分析、異常偵測與 Hacker News 情境整合，讓你在眾人之前發現 Rising Star。

**為什麼選擇 StarScope？**

- 📡 **動能追蹤** — 觀察速度與加速度，而非靜態 star 數字
- 🔔 **主動通知** — 自訂警報規則 + OS 層級推播通知
- 🧠 **智慧推薦** — 基於 topics 與語言的相似專案推薦
- 📊 **儀表板總覽** — 一眼掌握所有追蹤專案的關鍵指標

> **核心定位**：StarScope 是工程師的「專案雷達」，不是「專案目錄」。

## 🗺️ 功能一覽

StarScope 分兩層，而且是**單向依賴**——這是它成為「雷達」而不是「目錄」的原因：

```mermaid
graph LR
    subgraph D["發現層 · 找到還沒人注意的專案"]
        direction TB
        Feed["For You 每日推薦<br/>依興趣清單挑選近 7 天新專案"]
        Search["GitHub 搜尋 · 熱門趨勢"]
    end

    subgraph M["監測層 · 追蹤已知專案的動能"]
        direction TB
        Watch["Watchlist<br/>velocity · 相對變化"]
        Trend["趨勢排行 · 多專案對比"]
        Signal["早期訊號 · 自訂警報"]
    end

    Feed -->|"加入追蹤"| Watch
    Search -->|"加入追蹤"| Watch
    Watch --> Trend
    Watch --> Signal

    classDef discover fill:#f59e0b,stroke:#b45309,color:#1f2937,font-weight:bold
    classDef monitor fill:#3b82f6,stroke:#1d4ed8,color:#fff,font-weight:bold
    class Feed,Search discover
    class Watch,Trend,Signal monitor
```

> ⚠️ **監測層沒有自己的資料來源**——watchlist 為空時，趨勢、對比、警報全部沒有東西可算。

**📡 追蹤與分析** — Watchlist 追蹤 · Velocity / Acceleration 分析 · 7/30/90 天趨勢偵測 · Star 歷史回填 · 語言分佈 · For You 每日個人化推薦

**🔔 警報與通知** — 自訂警報規則 · 應用內通知中心 · OS 層級推播通知 · Hacker News 熱門偵測

**🧠 智慧功能** — 相似專案推薦 · 早期訊號偵測 · 異常偵測（Sudden Spike）· Dashboard 儀表板

**📦 資料管理** — 批次匯入 CSV/JSON/TXT · JSON / CSV 匯出 · 樹狀分類管理 · GitHub OAuth 認證

**✨ 使用者體驗** — 中／英雙語 · 淺色／深色主題 · 虛擬滾動 · 頁面過場動畫

> **測試**：前端單元測試（Vitest）、後端測試（pytest）、Rust 單元測試（cargo test）、E2E（Playwright，sidecar 連本機的假 GitHub）。CI 門檻：前端覆蓋率 80%（lines、functions、branches、statements 各自）、後端覆蓋率 85%、前端 JS bundle gzipped 合計 400KB 以內

## 🏗️ 技術架構

```mermaid
graph TB
    subgraph Desktop["🖥️ Desktop Client"]
        direction TB
        subgraph UI["React 19 + TypeScript"]
            direction LR
            Pages["Pages<br/>Dashboard · Watchlist<br/>Trends · Discovery<br/>Compare · Settings"]
            Components["Components<br/>RepoCard · Charts<br/>Badges<br/>NotificationCenter"]
        end
        subgraph Native["Rust Native"]
            direction LR
            Tray["System Tray"]
            Notify["OS Notifications"]
        end
    end

    subgraph Engine["⚙️ Data Engine — Python 3.14"]
        direction TB
        API["FastAPI :8008"]
        Services["Core Services<br/>GitHub Fetcher<br/>Signal Analyzer<br/>Anomaly Detector<br/>Context Fetcher<br/>Recommender<br/>Feed Generator"]
        Sched["APScheduler<br/>抓取 預設每小時 · Feed 每日 07:30 · 備份 02:00"]
        DB[("SQLite")]
        API --> Services
        Sched -.-> Services
        Services --> DB
    end

    Ext["🌐 External APIs<br/>GitHub · Hacker News"]

    Components <-->|HTTP/JSON| API
    UI <-.->|Tauri IPC| Native
    Native -.->|啟動／結束行程| API
    Services --> Ext

    classDef frontend fill:#3b82f6,stroke:#1d4ed8,color:#fff,font-weight:bold
    classDef backend fill:#8b5cf6,stroke:#6d28d9,color:#fff,font-weight:bold
    classDef storage fill:#10b981,stroke:#047857,color:#fff,font-weight:bold
    classDef sched fill:#0ea5e9,stroke:#0369a1,color:#fff,font-weight:bold
    classDef external fill:#334155,stroke:#94a3b8,color:#fff,font-weight:bold

    class Pages,Components,Tray,Notify frontend
    class API,Services backend
    class DB storage
    class Sched sched
    class Ext external
```

> 其他關鍵依賴：React Query v5（server state）· react-window v2（虛擬滾動）· SQLAlchemy（ORM）· CSS @keyframes（動畫）

## 📦 Installation

從 [Releases](https://github.com/Neal75418/StarScope/releases/latest) 下載適合平台的安裝檔。

macOS 版需要 macOS 12.3（Monterey）以上。

### macOS — 首次開啟

StarScope 沒有經過 Apple 公證，第一次打開時 macOS 會說「Apple 無法驗證」。任一方法：

1. 按「完成」，到「系統設定 → 隱私權與安全性」（Monterey 是「系統偏好設定 → 安全性與隱私權 → 一般」），按「強制打開」（可能要往下捲才看得到），輸入密碼後再按「打開」
2. 或在終端機執行：

   ```bash
   xattr -d com.apple.quarantine /Applications/StarScope.app
   ```

每次更新後都要再做一次。1.0.0 的簽章不完整，macOS 會說它「已損毀」，只能用方法 2。

### Windows — 首次開啟

SmartScreen 顯示「Windows 已保護你的電腦」時:

1. 點「**其他資訊**」
2. 點「**仍要執行**」

### Linux

```bash
chmod +x StarScope.AppImage
./StarScope.AppImage
```

連結 GitHub 要有系統的密碼儲存來放 token（例如 GNOME Keyring），沒有的話連結不了。

> 從原始碼建置請見下方 [🚀 快速開始](#-快速開始)。

---

## 🚀 快速開始

### 前置需求

| 工具      | 版本            |
|---------|---------------|
| Node.js | 24（以 `.nvmrc` 為準） |
| Rust    | latest stable |
| Python  | 3.14（以 `.python-version` 為準） |

### 安裝

```bash
git clone https://github.com/Neal75418/StarScope.git
cd StarScope

# 前端依賴
npm install

# Python 依賴（版本以根目錄的 .python-version 為準，uv／pyenv 會自動讀它；
# 一定要用 venv：系統 python3 在 macOS 是 3.9，缺 StrEnum 會直接 ImportError）
cd sidecar && python3.14 -m venv .venv && .venv/bin/pip install -r requirements-dev.txt pyinstaller -c constraints.txt && cd ..

# 環境設定（選用）：提升 GitHub API 配額、回填星數歷史用 app 內的「連結 GitHub」即可，不需要設定；
# 要改用自己的 OAuth App 或 Personal Access Token 時才需要 sidecar/.env
cp sidecar/.env.example sidecar/.env
```

### 開發模式

```bash
./start-dev.sh    # 一鍵啟動：檢查 venv、清掉佔用 8008 的殘留 process、關閉時一併收掉 sidecar
```

或手動兩個終端機：

```bash
cd sidecar && .venv/bin/python main.py   # 終端機 1 — Python sidecar
npm run tauri dev                        # 終端機 2 — Tauri 開發模式
```

### 建置與測試

```bash
npm run tauri build              # 建置桌面應用（src-tauri/sidecar/ 只有 README，包出來的 app 沒有 sidecar；
                                 # 本機要試打包版用 scripts/run-packaged-app.sh，它會先打包 sidecar 放進去）

npx vitest run                                  # 前端單元測試（npm run test 是 watch 模式）
cd sidecar && .venv/bin/python -m pytest tests/ # 後端測試
npm run test:e2e                                # E2E 測試
```

## 📂 專案結構

```
StarScope/
├── src/                           # React 前端（TypeScript）
│   ├── api/                       #   API 客戶端 + 手寫的型別（types.ts）
│   ├── components/                #   UI 元件
│   │   ├── motion/                #     CSS 動畫元件（FadeIn、AnimatedPage）
│   │   ├── settings/              #     設定頁面元件
│   │   └── ...
│   ├── constants/                 #   API、訊號類型、語言色彩
│   ├── contexts/                  #   WatchlistContext + Reducer
│   ├── hooks/                     #   Custom Hooks
│   │   └── selectors/             #     Watchlist selector hooks
│   ├── i18n/                      #   英／繁中翻譯
│   ├── lib/                       #   React Query 設定
│   ├── pages/                     #   6 個頁面
│   │   ├── Dashboard.tsx          #     儀表板總覽
│   │   ├── Watchlist.tsx          #     追蹤清單（虛擬滾動）
│   │   ├── Trends.tsx             #     趨勢排行
│   │   ├── Discovery.tsx          #     探索 GitHub
│   │   ├── Compare.tsx            #     多專案對比
│   │   └── Settings.tsx           #     設定與警報管理
│   ├── theme/                     #   淺色／深色主題
│   ├── types/                     #   共用 TypeScript 型別
│   └── utils/                     #   工具函式
│
├── src-tauri/                     # Tauri 桌面層（Rust）
│   ├── src/
│   │   ├── main.rs                #   進入點
│   │   └── lib.rs                 #   Sidecar、Tray、Notification
│   ├── capabilities/              #   安全權限設定
│   └── tauri.conf.json            #   視窗、CSP、Bundle 設定
│
├── sidecar/                       # Python 資料引擎
│   ├── main.py                    #   FastAPI 入口（port 8008）
│   ├── routers/                   #   FastAPI 路由模組
│   ├── services/                  #   業務邏輯服務
│   ├── schemas/                   #   Pydantic 資料模型
│   ├── db/                        #   SQLite + SQLAlchemy（16 張表）
│   ├── middleware/                #   日誌 + 限速中介層
│   ├── alembic/                   #   歷史 schema 基準（不在啟動路徑上）
│   └── tests/                     #   pytest 後端測試
│
├── e2e/                           # Playwright E2E 測試
└── .github/                       # CI/CD：workflows（test、rust、release、打 tag 前手動跑的 sidecar 驗證）與 Dependabot 設定
```

## 🔌 API 端點

JSON 端點成功時使用統一的 `ApiResponse[T]` 格式 `{success, data, message}`（檔案下載與 204 回應不包這一層）；失敗多半回 HTTP 錯誤狀態，body 是 `{"detail"}`（部分錯誤另帶 `code`），少數業務上的失敗回 200、在 `data` 裡說明（例如超過回填上限）：

| 路由模組              | 前綴                     | 說明 |
|-------------------|------------------------|------|
| `repos`           | `/api`                 | 追蹤清單、加入（含批次）、取消追蹤（封存）與封存清單、重新追蹤、永久刪除（限已封存）、手動抓取（單一／全部）、星標同步 |
| `alerts`          | `/api/alerts`          | 警報規則 CRUD、觸發紀錄、確認與清除（單筆）、立即檢查 |
| `trends`          | `/api/trends`          | 趨勢排行（velocity、7／30 天星數變化、acceleration、7 天 fork／issue 變化） |
| `categories`      | `/api/categories`      | 分類管理、tree 結構、repo 歸類 |
| `early_signals`   | `/api/early-signals`   | 早期訊號清單、單一 repo 的訊號、摘要、確認（單筆）、批次查詢多個 repo 的訊號 |
| `context`         | `/api/context`         | 情境訊號（HN 討論與新版本）、HN 徽章（單一 repo 與批次查詢） |
| `charts`          | `/api/charts`          | Star 歷史圖表資料（7d／30d／90d） |
| `recommendations` | `/api/recommendations` | 相似度全部重算、依追蹤清單的個人化推薦 |
| `discovery`       | `/api/discovery`       | GitHub 搜尋（限速 30/min） |
| `feed`            | `/api/feed`            | For You 每日個人化推薦：產生、回饋、開啟紀錄、統計 |
| `interests`       | `/api/interests`       | 興趣清單 CRUD、排除清單（列出、新增、刪除）、熱門主題（含重新整理與進度） |
| `star_history`    | `/api/star-history`    | 單一 repo 的星數歷史、回填（≤ 5000 stars，需要連結 GitHub）與回填狀態、追蹤清單的總星數歷史 |
| `comparison`      | `/api/comparison`      | 多專案對比圖表資料（2–5 個 repo，7d／30d／90d／全部，可正規化） |
| `weekly_summary`  | `/api/summary`         | 每週摘要報告 |
| `digest`          | `/api/digest`          | 「自上次以來」摘要、標記看過 |
| `export`          | `/api/export`          | 追蹤清單與趨勢的 JSON／CSV 匯出 |
| `github_auth`     | `/api/github-auth`     | OAuth Device Flow、連結狀態、中斷連結 |
| `app_settings`    | `/api/settings`        | 排程間隔、快照保留、偵測門檻等設定；清除快取（後端目前不做事，前端讓快取失效並重新讀取）、重設資料、診斷資訊、最近日誌 |
| `health`          | `/api`                 | 健康檢查 |

> 📖 完整 API 文件可在開發模式下存取：`http://localhost:8008/api/docs`（Swagger）/ `http://localhost:8008/api/redoc`（ReDoc）

---

## 📌 Project Status

**Status:** Personal side project · 持續開發中

StarScope 是我的個人作品集 side project，仍在持續開發，之後會繼續加功能、修問題；每個版本改了什麼見 [CHANGELOG.md](CHANGELOG.md)。

## 📄 授權

本專案採用 [MIT License](LICENSE)。

## 🙏 致謝

[Tauri](https://tauri.app/) ·
[React](https://react.dev/) ·
[FastAPI](https://fastapi.tiangolo.com/) ·
[React Query](https://tanstack.com/query) ·
[Recharts](https://recharts.org/) ·
[SQLAlchemy](https://www.sqlalchemy.org/) ·
[react-window](https://github.com/bvaughn/react-window)

---

<div align="center">

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![CI](https://github.com/Neal75418/StarScope/actions/workflows/test.yml/badge.svg)](https://github.com/Neal75418/StarScope/actions/workflows/test.yml)
[![Release](https://github.com/Neal75418/StarScope/actions/workflows/release.yml/badge.svg)](https://github.com/Neal75418/StarScope/actions/workflows/release.yml)

Made by [Neal](https://github.com/Neal75418) · 2026

</div>
