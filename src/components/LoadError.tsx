/**
 * 讀不到資料時的一行說明與重試鈕。
 *
 * 按鈕裡另一種狀態的文字也在（看不見、aria-hidden，用來保留寬度）：測試找按鈕用 getByRole 帶 name，
 * 不要用 getByText("Retrying…")——平常狀態也找得到那個看不見的文字。
 */

import { useI18n } from "../i18n";

interface LoadErrorProps {
  message: string;
  onRetry: () => void;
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

  return (
    <div className={className} data-testid={testId}>
      <span role="alert">{message}</span>{" "}
      {/* aria-disabled 而不是 disabled，也不把按鈕拿掉：鍵盤按下重試後焦點要留在這顆按鈕上，
          離開它（掉到 body）的話，鍵盤與螢幕閱讀器的使用者就失去位置 */}
      <button
        type="button"
        className="btn btn-sm load-error-retry"
        aria-disabled={isRetrying}
        onClick={isRetrying ? undefined : onRetry}
      >
        <span className="load-error-retry-label">
          {isRetrying ? t.common.retrying : t.common.retry}
        </span>
        {/* 另一個狀態的文字疊在同一格、看不見：按鈕寬度取兩者較寬的那個，按下重試時不會變寬、擠到下一行 */}
        <span className="load-error-retry-label load-error-retry-reserve" aria-hidden="true">
          {isRetrying ? t.common.retry : t.common.retrying}
        </span>
      </button>
    </div>
  );
}
