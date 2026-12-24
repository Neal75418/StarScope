/**
 * StarScope — GitHub 專案情報分析。
 * 應用程式主入口，含主題與 i18n 支援。
 */

import { useState, useCallback, useLayoutEffect, lazy, Suspense, useMemo } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { AppHeader } from "./components/AppHeader";
import { I18nContext, interpolate, useI18n } from "./i18n";
import { ThemeContext } from "./theme";
import { useAppTheme } from "./hooks/useAppTheme";
import { useAppLanguage } from "./hooks/useAppLanguage";
import { useStartupPage } from "./hooks/useStartupPage";
import { WatchlistProvider } from "./contexts/WatchlistContext";
import { ToastProvider } from "./components/Toast";
import { NavigationProvider } from "./contexts/NavigationContext";
import { AppStatusProvider } from "./contexts/AppStatusContext";
import { StatusBanner } from "./components/StatusBanner";
import {
  probeSidecarNow,
  useSidecarBlock,
  useSidecarEverUp,
  useSidecarPhase,
} from "./api/sidecarConnection";
import type { SidecarBlock } from "./api/sidecarConnection";
import { queryClient } from "./lib/react-query";
import { focusRescueRef, requestPageLanding } from "./lib/focusRescue";
import type { Page } from "./types/navigation";
import { STORAGE_KEYS } from "./constants/storage";
import "./App.css";

// 延遲載入頁面以進行 code splitting
const Dashboard = lazy(() => import("./pages/Dashboard").then((m) => ({ default: m.Dashboard })));
const Discovery = lazy(() => import("./pages/Discovery").then((m) => ({ default: m.Discovery })));
const Watchlist = lazy(() => import("./pages/Watchlist").then((m) => ({ default: m.Watchlist })));
const Trends = lazy(() => import("./pages/Trends").then((m) => ({ default: m.Trends })));
const Compare = lazy(() => import("./pages/Compare").then((m) => ({ default: m.Compare })));
const Settings = lazy(() => import("./pages/Settings").then((m) => ({ default: m.Settings })));

/** 載入中的 fallback 元件 */
function PageLoader({ text }: { text?: string }) {
  return (
    <div className="page-loader">
      <div className="loader-spinner" />
      <p>{text || "Loading..."}</p>
    </div>
  );
}

// 重試成功時整個說明換成頁面：焦點若在「立即重試」上，等新頁的標題掛上時接手（中間會先經過載入畫面）
const toPageTitle = focusRescueRef({ to: ["page"] });
// 先顯示「沒有回應」、之後 Rust 才回報原因時，說明留著、只有「立即重試」按鈕消失：焦點若在按鈕上，移到說明的標題
const toUnavailableTitle = focusRescueRef({ to: ["@sidecar-unavailable-title"] });

/**
 * 資料引擎用不了時取代頁面的說明。留著頁面的話：查詢暫停，讀不到新資料；寫入卻不暫停，
 * port 被另一個 StarScope 佔著時會送到它的 sidecar。
 * block 是 Rust 回報的原因：不會自己好，已經掛上的頁面也換掉，要照說明處理（例如重新開啟或重新安裝 app）。
 * null 是這次開 app 一直沒有回應：只有這種情況重試有用（探測仍在背景重試，按鈕只是不必等下一輪）。
 */
function SidecarUnavailable({ block }: { block: SidecarBlock | null }) {
  const { t } = useI18n();
  const copy = t.status.card;
  const { title, hint } =
    block === null
      ? copy.notResponding
      : block.kind === "port_in_use"
        ? block.holder === "starscope"
          ? copy.portStarscope
          : copy.portOther
        : block.kind === "spawn_failed"
          ? copy.spawnFailed
          : copy.stopped;
  return (
    <div className="page" data-testid="sidecar-unavailable" ref={toPageTitle}>
      {/* 不設 role="alert"：StatusBanner 同時宣讀同一件事，兩個 alert 會念兩次 */}
      <div className="error-container">
        <h2 tabIndex={-1} data-focus-name="sidecar-unavailable-title">
          {title}
        </h2>
        <p className="hint">{hint}</p>
        {block?.kind === "exited" && block.code !== null && (
          <p className="hint">{interpolate(copy.stopped.code, { code: String(block.code) })}</p>
        )}
        {block === null && (
          <button ref={toUnavailableTitle} onClick={probeSidecarNow} className="btn btn-primary">
            {copy.retry}
          </button>
        )}
      </div>
    </div>
  );
}

/** 頁面路由元件 */
function PageContent({ page }: { page: Page }) {
  switch (page) {
    case "dashboard":
      return <Dashboard />;
    case "discovery":
      return <Discovery />;
    case "watchlist":
      return <Watchlist />;
    case "trends":
      return <Trends />;
    case "compare":
      return <Compare />;
    case "settings":
      return <Settings />;
  }
}

function readSavedPage(): Page {
  const saved = localStorage.getItem(STORAGE_KEYS.PAGE);
  const validPages: Page[] = [
    "dashboard",
    "discovery",
    "watchlist",
    "trends",
    "compare",
    "settings",
  ];
  return saved && validPages.includes(saved as Page) ? (saved as Page) : "dashboard";
}

export function App() {
  const [savedPage] = useState(readSavedPage);
  // 有「自上次以來」的重點時啟動落在 Dashboard；決定之前是 null（見 useStartupPage）
  const startupPage = useStartupPage(savedPage);
  const [chosenPage, setChosenPage] = useState<Page | null>(null);
  const currentPage = chosenPage ?? startupPage;
  // 這次開 app 還沒連上過 sidecar 就先不渲染頁面：查詢暫停著（見 api/sidecarConnection.ts），
  // 頁面沒有資料可以畫。
  // 啟動中顯示載入；過了啟動時間仍連不上，說「資料引擎沒有回應」。連上過之後才中途斷線的話照常顯示頁面
  const sidecarPhase = useSidecarPhase();
  const sidecarEverUp = useSidecarEverUp();
  // Rust 回報的原因（port 被佔用、沒能啟動、已結束）：探測不會好，頁面也不能掛
  const sidecarBlock = useSidecarBlock();

  // 換到不同的頁時回到頂端：捲動的是整個文件，不管的話新頁會停在舊頁捲到的地方。
  // 用 layout effect：跟換頁同一次更新、畫出來之前就捲好；新頁還在載入時，載入中的畫面也已經在頂端
  useLayoutEffect(() => {
    // instant：不管頁面有沒有設 scroll-behavior 都一步到位
    const toTop = () => window.scrollTo({ top: 0, behavior: "instant" });
    toTop();
    // 換頁時平滑捲動還沒停的話（設定頁左側選單），Chromium 會在這之後才補上最後一格的位移：下一格再捲一次
    const frame = requestAnimationFrame(toTop);
    return () => cancelAnimationFrame(frame);
  }, [currentPage]);

  const handlePageChange = useCallback((page: Page) => {
    // 焦點不在 body 就先登記，接不接由新頁的標題決定（見 PageTitle）：在舊頁控制項上的跟著舊頁消失，標題接手；
    // 在導覽鈕上的還在，不搶。焦點在 body 時不登記：WebKit 用滑鼠點按鈕不給焦點，接手的話滑鼠點完標題可能冒出外框
    const active = document.activeElement;
    if (active !== null && active !== document.body) requestPageLanding();
    setChosenPage(page);
    try {
      localStorage.setItem(STORAGE_KEYS.PAGE, page);
    } catch {
      // QuotaExceededError — 靜默忽略，不影響導航功能
    }
  }, []);
  const { theme, setTheme, toggleTheme } = useAppTheme();
  const { language, setLanguage, toggleLanguage, t } = useAppLanguage();

  // 記憶化 context 值以避免不必要的重新渲染
  const themeContextValue = useMemo(
    () => ({ theme, setTheme, toggleTheme }),
    [theme, setTheme, toggleTheme]
  );

  const i18nContextValue = useMemo(
    () => ({ language, setLanguage, t }),
    [language, setLanguage, t]
  );

  return (
    <QueryClientProvider client={queryClient}>
      <ThemeContext.Provider value={themeContextValue}>
        <I18nContext.Provider value={i18nContextValue}>
          <AppStatusProvider>
            {/* 要在 I18nContext 內：toast 的關閉鈕用 useI18n，而容器在 ErrorBoundary 外，放錯時第一個
                toast 跳出就整個視窗白屏（src/__tests__/AppToast.test.tsx 守住）。WatchlistProvider 用
                useToast，所以在它裡面 */}
            <ToastProvider>
              <WatchlistProvider>
                <NavigationProvider onPageChange={handlePageChange}>
                  <div className="app">
                    <AppHeader
                      currentPage={currentPage ?? savedPage}
                      onPageChange={handlePageChange}
                      theme={theme}
                      onThemeToggle={toggleTheme}
                      language={language}
                      onLanguageToggle={toggleLanguage}
                      t={t}
                    />

                    <StatusBanner />
                    {/* 焦點救援最外層的區塊：區塊落點是當頁的 PageTitle */}
                    <main className="app-main" id="main-content" data-focus-region>
                      <ErrorBoundary resetKey={currentPage}>
                        <Suspense fallback={<PageLoader text={t.common.loading} />}>
                          {sidecarBlock !== null ? (
                            <SidecarUnavailable block={sidecarBlock} />
                          ) : !sidecarEverUp && sidecarPhase === "down" ? (
                            <SidecarUnavailable block={null} />
                          ) : currentPage && sidecarEverUp ? (
                            <PageContent page={currentPage} />
                          ) : (
                            <PageLoader text={t.common.loading} />
                          )}
                        </Suspense>
                      </ErrorBoundary>
                    </main>
                  </div>
                </NavigationProvider>
              </WatchlistProvider>
            </ToastProvider>
          </AppStatusProvider>
        </I18nContext.Provider>
      </ThemeContext.Provider>
    </QueryClientProvider>
  );
}
