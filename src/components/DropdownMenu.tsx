/**
 * 通用下拉選單容器。
 * 完整 ARIA menu pattern：ESC 關閉、focus return、arrow key 導航、auto-focus。
 */

import { useCallback, useEffect, useRef, useState } from "react";
import type { KeyboardEvent, ReactNode } from "react";
import { useClickOutside } from "../hooks/useClickOutside";
import { useEscapeKey } from "../hooks/useEscapeKey";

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

  // 開啟時自動 focus 第一個 menuitem
  useEffect(() => {
    if (!open || !menuRef.current) return;
    const first = menuRef.current.querySelector<HTMLElement>('[role="menuitem"]');
    first?.focus();
  }, [open]);

  // Arrow key 導航
  const handleMenuKeyDown = useCallback((e: KeyboardEvent) => {
    if (!menuRef.current) return;
    const items = Array.from(menuRef.current.querySelectorAll<HTMLElement>('[role="menuitem"]'));
    if (items.length === 0) return;

    const current = document.activeElement as HTMLElement;
    const index = items.indexOf(current);

    switch (e.key) {
      case "ArrowDown":
        e.preventDefault();
        items[index === -1 ? 0 : (index + 1) % items.length]?.focus();
        break;
      case "ArrowUp":
        e.preventDefault();
        items[index === -1 ? items.length - 1 : (index - 1 + items.length) % items.length]?.focus();
        break;
      case "Home":
        e.preventDefault();
        items[0]?.focus();
        break;
      case "End":
        e.preventDefault();
        items[items.length - 1]?.focus();
        break;
    }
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
      {/* 同時看 disabled：只綁按鈕的話，展開中途變成 disabled（例如結果被篩成 0 筆）
          選單仍留在畫面上且可點，等於繞過了 disabled 的意圖 */}
      {open && !disabled && (
        <div
          ref={menuRef}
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
