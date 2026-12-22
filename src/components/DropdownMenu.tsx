/**
 * 通用下拉選單容器。
 * 完整 ARIA menu pattern：ESC 關閉、focus return、arrow key 導航、auto-focus。
 */

import { useCallback, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useClickOutside } from "../hooks/useClickOutside";
import { useEscapeKey } from "../hooks/useEscapeKey";
import { useMenuNavigation } from "../hooks/useMenuNavigation";
import { detachFocusRescue } from "../lib/focusRescue";

interface DropdownMenuProps {
  label: string;
  buttonTestId?: string;
  disabled?: boolean;
  menuTestId?: string;
  menuClassName?: string;
  onClose?: () => void;
  children: (close: () => void) => ReactNode;
}

export function DropdownMenu({
  label,
  buttonTestId,
  menuTestId,
  menuClassName,
  onClose,
  children,
  disabled,
}: DropdownMenuProps) {
  const [open, setOpen] = useState(false);
  // 開著時變成停用就收起來：只在畫面上藏起來的話，重新可用時會自己彈出來
  // （記住上一次 render 的 disabled：在 render 中比對、setState，不放 effect）
  const [wasDisabled, setWasDisabled] = useState(disabled);
  if (disabled !== wasDisabled) {
    setWasDisabled(disabled);
    if (disabled) setOpen(false);
  }
  const containerRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  // 在外面按下滑鼠、或 Tab 出去時只收起來，不把焦點拉回按鈕：Tab 出去是要往下走；
  // 按下滑鼠時拉回也留不住，瀏覽器接著會照按到的地方重新決定焦點
  const dismiss = useCallback(() => {
    setOpen(false);
    onClose?.();
  }, [onClose]);

  const close = useCallback(() => {
    dismiss();
    buttonRef.current?.focus();
  }, [dismiss]);

  useClickOutside(containerRef, dismiss, open);
  useEscapeKey(close, open);

  const handleMenuKeyDown = useMenuNavigation(menuRef, open && !disabled);
  // 選單本體同時要給 useMenuNavigation 用（menuRef）與掛救援。引用要穩定：換引用的話每次 render 都會先跑舊的 cleanup
  // 再重掛一次
  const menuBodyRef = useCallback((el: HTMLDivElement | null) => {
    menuRef.current = el;
    if (!el) return undefined;
    return () => {
      menuRef.current = null;
      // 開著時被呼叫端停用而收起（例如趨勢頁的結果被篩成 0 筆）：焦點若在選項上，移到頁首標題。不還給觸發鈕
      // （同一次 render 被停用、不能聚焦），也不移到它前面的控制項（檢視切換之類可以按的按鈕）。只在觸發鈕停用時才移：
      // 在外面按下滑鼠而收起時，焦點救援會跑在瀏覽器照按到的地方移焦點之前，頁首標題會先拿到一下焦點
      detachFocusRescue(el, { to: ["page"], when: () => buttonRef.current?.disabled === true });
    };
  }, []);

  return (
    <div className="export-dropdown" ref={containerRef}>
      <button
        ref={buttonRef}
        type="button"
        className="btn btn-sm"
        disabled={disabled}
        onClick={() => setOpen((prev) => !prev)}
        aria-expanded={open}
        aria-haspopup="menu"
        data-testid={buttonTestId}
      >
        {label}
      </button>
      {/* 變成停用的那次 render 上面已經把 open 收掉，停用期間觸發鈕也按不了；這裡的 !disabled 只是保險 */}
      {open && !disabled && (
        <div
          ref={menuBodyRef}
          className={`export-dropdown-menu${menuClassName ? ` ${menuClassName}` : ""}`}
          role="menu"
          data-testid={menuTestId}
          onKeyDown={handleMenuKeyDown}
        >
          {children(close)}
        </div>
      )}
    </div>
  );
}
