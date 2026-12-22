/**
 * Error Boundary 元件，捕捉子元件的 JavaScript 錯誤並顯示 fallback UI。
 */

import { Component } from "react";
import type { ErrorInfo, ReactNode } from "react";
import type { TranslationKeys } from "../i18n";
import { I18nContext, getInitialLanguage } from "../i18n";
import { logger } from "../utils/logger";
import { focusRescueRef } from "../lib/focusRescue";
import { pageTitleRef } from "./PageTitle";

// 按「重試」之後錯誤畫面整個換成頁面：焦點若在按鈕上，移到頁面的標題（頁面還在載入就等它掛上）。
// 重試後又出錯時，錯誤畫面是重新建立的、按下去的那顆按鈕不在了，焦點移到新的錯誤畫面的標題。錯誤畫面佔著整頁的位置，
// 標題用跟 PageTitle 一樣的標記：頁面掛上、標題接走焦點之後才又出錯時，焦點也移得到它
const toPageTitle = focusRescueRef({ to: ["page"] });

interface Props {
  children: ReactNode;
  fallback?: ReactNode;
  /** 值換了就收掉錯誤畫面、重新畫 children（App 傳目前的頁面）。不用 key 代替：沒出錯時換頁也會整塊重掛 */
  resetKey?: string | null;
}

interface State {
  hasError: boolean;
  error: Error | null;
}

// 錯誤畫面。翻譯由 props 傳入：render 裡用 I18nContext.Consumer 取得，context 不在時改畫寫死文字的那一份
function ErrorFallbackUI({
  error,
  onRetry,
  t,
}: {
  error: Error | null;
  onRetry: () => void;
  t: TranslationKeys;
}) {
  return (
    <div className="error-boundary" ref={toPageTitle}>
      <div className="error-boundary-content">
        <h2 ref={pageTitleRef} tabIndex={-1} data-focus-landing="page">
          {t.errorBoundary.title}
        </h2>
        <p className="error-message">{t.errorBoundary.message}</p>
        <div className="error-boundary-actions">
          <button onClick={onRetry} className="btn btn-primary">
            {t.errorBoundary.tryAgain}
          </button>
          <button onClick={() => window.location.reload()} className="btn">
            {t.errorBoundary.reloadApp}
          </button>
        </div>
        {import.meta.env.DEV && error && (
          <details className="error-details">
            <summary>{t.errorBoundary.errorDetails}</summary>
            <pre>{error.stack}</pre>
          </details>
        )}
      </div>
    </div>
  );
}

export class ErrorBoundary extends Component<Props, State> {
  constructor(props: Props) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error: Error): State {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    // 開發模式下記錄錯誤
    logger.error("[ErrorBoundary] 捕捉到錯誤:", error);
    logger.error("[ErrorBoundary] 元件堆疊:", errorInfo.componentStack);
  }

  componentDidUpdate(prevProps: Props, prevState: State) {
    // 看 prevState：新頁自己在這次換頁就出錯時，hasError 是剛剛才變成 true 的，那個錯誤畫面要留著
    if (prevState.hasError && prevProps.resetKey !== this.props.resetKey) this.handleRetry();
  }

  handleRetry = () => {
    this.setState({ hasError: false, error: null });
  };

  render() {
    if (this.state.hasError) {
      if (this.props.fallback) {
        return this.props.fallback;
      }

      return (
        <I18nContext.Consumer>
          {(context) => {
            if (!context) {
              // context 不可用時的 fallback（正常使用不會發生）
              const fallbacks = {
                en: {
                  title: "Something went wrong",
                  message: "An unexpected error occurred",
                  tryAgain: "Try Again",
                  reloadApp: "Reload App",
                },
                zh: {
                  title: "發生錯誤",
                  message: "發生了非預期的錯誤",
                  tryAgain: "重試",
                  reloadApp: "重新載入應用",
                },
              };
              const fb = getInitialLanguage().startsWith("zh") ? fallbacks.zh : fallbacks.en;
              return (
                <div className="error-boundary" ref={toPageTitle}>
                  <div className="error-boundary-content">
                    <h2 ref={pageTitleRef} tabIndex={-1} data-focus-landing="page">
                      {fb.title}
                    </h2>
                    <p className="error-message">{fb.message}</p>
                    <div className="error-boundary-actions">
                      <button onClick={this.handleRetry} className="btn btn-primary">
                        {fb.tryAgain}
                      </button>
                      <button onClick={() => window.location.reload()} className="btn">
                        {fb.reloadApp}
                      </button>
                    </div>
                  </div>
                </div>
              );
            }

            return (
              <ErrorFallbackUI error={this.state.error} onRetry={this.handleRetry} t={context.t} />
            );
          }}
        </I18nContext.Consumer>
      );
    }

    return this.props.children;
  }
}
