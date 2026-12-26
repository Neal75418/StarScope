/**
 * 新增 repo 到 watchlist 的 dialog。
 */

import { useState, useEffect, useLayoutEffect, useRef } from "react";
import type { SyntheticEvent } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../i18n";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { useEscapeKey } from "../hooks/useEscapeKey";
import { useOverlayDismiss } from "../hooks/useOverlayDismiss";
import type { WatchlistNotice } from "../contexts/watchlistReducer";

interface AddRepoDialogProps {
  isOpen: boolean;
  onClose: () => void;
  onAdd: (input: string) => Promise<void>;
  isLoading?: boolean;
  /** 加入失敗的說明；逾時（不確定有沒有加入）是 warning */
  error?: WatchlistNotice | null;
  /** 加入請求等不到回應之後，讀到的追蹤清單上已經有這次要加的 repo（只在那一次 render 是 true，見 WatchlistState.dialogAddedMeanwhile） */
  addedMeanwhile?: boolean;
  /** addedMeanwhile 而且輸入框仍是那次送出的內容時呼叫：呼叫端關掉對話框並說明結果，跟伺服器有回應時一樣 */
  onAddedMeanwhile?: () => void;
}

export function AddRepoDialog({
  isOpen,
  onClose,
  onAdd,
  isLoading,
  error,
  addedMeanwhile,
  onAddedMeanwhile,
}: AddRepoDialogProps) {
  const { t } = useI18n();
  const [input, setInput] = useState("");
  // 最近一次送出的內容（去掉前後空白）：error 那則說明講的是這一次送出的
  const [submitted, setSubmitted] = useState<string | null>(null);
  const focusTrapRef = useFocusTrap(isOpen, false);
  const inputRef = useRef<HTMLInputElement>(null);

  // 打開時焦點放在輸入框。不用 autoFocus 屬性：React 會搶在 useFocusTrap 記下「先前的焦點」之前聚焦，
  // 關閉時焦點就回不到打開它的按鈕。這個 effect 要排在 useFocusTrap 之後
  useEffect(() => {
    if (isOpen) inputRef.current?.focus();
  }, [isOpen]);

  // dialog 開啟時清空輸入（上次成功關閉後重新進入）
  useEffect(() => {
    if (isOpen) setInput("");
  }, [isOpen]);

  // 加入請求等不到回應、之後讀到清單上已經有了：輸入框仍是那次送出的內容，才通知呼叫端關掉對話框。
  // 使用者已經改成別的 repo 就不通知，對話框與打好的字留著，只清掉那則說明（reducer 的 SETTLE_DIALOG_ERROR）
  useLayoutEffect(() => {
    if (addedMeanwhile && input.trim() === submitted) onAddedMeanwhile?.();
  }, [addedMeanwhile, input, submitted, onAddedMeanwhile]);

  useEscapeKey(isLoading ? null : onClose, isOpen);
  const overlayDismiss = useOverlayDismiss(onClose, !isLoading);

  if (!isOpen) return null;

  const handleSubmit = async (e: SyntheticEvent) => {
    e.preventDefault();
    const trimmed = input.trim();
    // 送出中再按 Enter 或送出鈕不重送：輸入框與送出鈕送出中只標 aria-disabled，表單照樣送得出來
    if (isLoading || !trimmed) return;
    setSubmitted(trimmed);
    await onAdd(trimmed);
    // 不清空 input — 失敗時保留讓使用者可修改重試
    // 成功時 reducer 關閉 dialog，下次開啟由 useEffect 清空
  };

  const handleClose = () => {
    onClose();
  };

  // 同 ConfirmDialog：祖先帶著 transform 時，position:fixed 會相對於它而不是視窗
  return createPortal(
    <div className="dialog-overlay" {...overlayDismiss} role="presentation">
      <div
        ref={focusTrapRef}
        className="dialog"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-labelledby="add-repo-dialog-title"
      >
        <div className="dialog-header">
          <h2 id="add-repo-dialog-title">{t.dialog.addRepo.title}</h2>
          <button
            onClick={handleClose}
            className="btn btn-sm"
            aria-label={t.common.close}
            disabled={isLoading}
          >
            ✕
          </button>
        </div>

        <form onSubmit={handleSubmit}>
          <div className="dialog-body">
            <p className="dialog-hint">{t.dialog.addRepo.hint}</p>
            <ul className="dialog-examples">
              <li>{t.dialog.addRepo.exampleFormat}</li>
              <li>{t.dialog.addRepo.exampleUrl}</li>
            </ul>

            <label htmlFor="add-repo-input" className="sr-only">
              {t.dialog.addRepo.placeholder}
            </label>
            {/* 送出中用 readOnly＋aria-disabled、不用 disabled：按 Enter 送出後焦點在輸入框上，停用它焦點會掉到 body
                （送出鈕同理）；只標 aria-disabled 擋不住打字 */}
            <input
              ref={inputRef}
              id="add-repo-input"
              type="text"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder={t.dialog.addRepo.placeholder}
              className="input"
              readOnly={isLoading}
              aria-disabled={isLoading}
              aria-describedby={error ? "add-repo-error" : undefined}
            />

            {error && (
              <p
                id="add-repo-error"
                className={error.tone === "warning" ? "error-message warning" : "error-message"}
                role={error.tone === "warning" ? "status" : "alert"}
              >
                {error.message}
              </p>
            )}
          </div>

          <div className="dialog-footer">
            <button type="button" onClick={handleClose} className="btn" disabled={isLoading}>
              {t.common.cancel}
            </button>
            {/* 沒填時可以用原生 disabled：送出不會清空輸入框，焦點在這顆按鈕上的時候它不會變成停用 */}
            <button
              type="submit"
              className="btn btn-primary"
              aria-disabled={isLoading}
              disabled={!input.trim()}
            >
              {isLoading ? t.common.loading : t.dialog.addRepo.add}
            </button>
          </div>
        </form>
      </div>
    </div>,
    document.body
  );
}
