/**
 * 讀不到資料時的一行說明與重試鈕（這次的原因再試多半也不會好時不給按鈕）。
 *
 * 按鈕裡另一種狀態的文字也在（看不見、aria-hidden，用來保留寬度）：測試找按鈕用 getByRole 帶 name，
 * 不要用 getByText("Retrying…")——平常狀態也找得到那個看不見的文字。
 */

import { useLayoutEffect, useRef } from "react";
import { useI18n } from "../i18n";
import { focusRescueRef } from "../lib/focusRescue";

// 重試成功時這一行被換成內容（或就此消失），焦點若在重試鈕或說明上會掉到 body：把它移到原位置附近可以 Tab 到的元素。
// 先找後面的，同一個容器裡後面沒有（例如換上的只有圖表）才找前面的，不跳到下一張卡片或畫面外；都沒有才移到區塊的標題
const rescueRef = focusRescueRef({ to: ["near", "region"] });

interface LoadErrorProps {
  message: string;
  /** 不給的話不畫重試鈕：這次的原因再試一次多半也不會好（說明會叫使用者改條件，見 retryWontHelp） */
  onRetry?: () => void;
  /** 重試（或輪詢）進行中：按鈕改顯示「重試中」，在有結果之前不再接受點擊 */
  isRetrying: boolean;
  /** 版面和一般的一行字不同時才給（例如通知下拉裡的一列） */
  className?: string;
  testId?: string;
}

export function LoadError({
  message,
  onRetry,
  isRetrying,
  className = "load-error",
  testId,
}: LoadErrorProps) {
  const { t } = useI18n();
  const messageRef = useRef<HTMLSpanElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  // 重試鈕因為重試的結果而消失（原因換成再試多半也不會好的）、焦點掉到 body 時，把焦點移到說明。
  // 只在使用者剛用過這顆按鈕時才移（記在 retryTouched）：焦點在按鈕上（chromium 用滑鼠按也會給按鈕焦點），或按了之後還沒有結果。
  // 焦點已經離開按鈕，或按的那次有了結果、按鈕還在而焦點不在它上面，就不算：之後沒有人按、按鈕自己消失時
  // （例如資料引擎重新連上後自動再產生）不搶焦點。移過去時不捲動頁面：使用者可能已經捲到別處
  const retryTouched = useRef(false);
  const canRetry = onRetry !== undefined;
  useLayoutEffect(() => {
    if (canRetry) {
      // webkit 用滑鼠按的：焦點本來就不在按鈕上，也不會有 blur
      if (!isRetrying && document.activeElement !== buttonRef.current) retryTouched.current = false;
      return;
    }
    if (!retryTouched.current) return;
    // 用過一次就清（焦點已經在別處、沒有移也一樣）：同一個實例之後再出現的按鈕要重新算
    retryTouched.current = false;
    if (document.activeElement === null || document.activeElement === document.body) {
      messageRef.current?.focus({ preventScroll: true });
    }
  }, [canRetry, isRetrying]);

  return (
    <div className={className} data-testid={testId} ref={rescueRef}>
      {/* 一律可以給焦點：焦點移到說明之後同一個實例又能重試時，拿掉的話焦點會掉到 body */}
      <span role="alert" ref={messageRef} tabIndex={-1}>
        {message}
      </span>
      {onRetry !== undefined && (
        <>
          {" "}
          {/* aria-disabled 而不是 disabled：鍵盤按下重試後焦點要留在這顆按鈕上，
              離開它（掉到 body）的話，鍵盤與螢幕閱讀器的使用者就失去位置 */}
          <button
            type="button"
            className="btn btn-sm load-error-retry"
            aria-disabled={isRetrying}
            ref={buttonRef}
            onFocus={() => {
              retryTouched.current = true;
            }}
            onBlur={() => {
              // 焦點還在按鈕上就不清：整個視窗失去焦點不會改變頁面裡哪個元素拿著焦點。按鈕被移除時 chromium
              // 也會發 blur，但那是在 React 更新畫面的途中，React 不會把它送到這裡
              if (document.activeElement !== buttonRef.current) retryTouched.current = false;
            }}
            onClick={() => {
              // webkit 點按鈕不會給它焦點。重試中按的（不會再送一次）也算用過：使用者等的就是這次的結果
              retryTouched.current = true;
              if (!isRetrying) onRetry();
            }}
          >
            <span className="load-error-retry-label">
              {isRetrying ? t.common.retrying : t.common.retry}
            </span>
            {/* 另一個狀態的文字疊在同一格、看不見：按鈕寬度取兩者較寬的那個，按下重試時不會變寬、擠到下一行 */}
            <span className="load-error-retry-label load-error-retry-reserve" aria-hidden="true">
              {isRetrying ? t.common.retry : t.common.retrying}
            </span>
          </button>
        </>
      )}
    </div>
  );
}
