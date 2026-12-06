/**
 * 元件用的焦點救援 ref（規則見 lib/focusRescue）：選項（落點、when）每次 render 可以不同，ref 的引用不變。
 * 選項固定的元件用模組層級的 focusRescueRef 就好。
 */
import { useCallback, useLayoutEffect, useRef } from "react";
import type { RefCallback } from "react";
import { detachFocusRescue, type FocusRescueOptions } from "../lib/focusRescue";

/** 掛在要救援的元素上（通常是清單的一列）：它被移除時，焦點若在它裡面，就依選項移到落點 */
export function useFocusRescue<T extends HTMLElement>(
  options: FocusRescueOptions = {}
): RefCallback<T> {
  const optionsRef = useRef(options);
  // ref cleanup 在之後某次 commit 的中途跑，要用的是最後一次 render 的選項
  useLayoutEffect(() => {
    optionsRef.current = options;
  });
  // 引用要穩定：換引用時 React 會先跑舊的 cleanup，每次重新 render 都會被當成一次移除
  return useCallback(
    (el: T | null) => (el ? () => detachFocusRescue(el, optionsRef.current) : undefined),
    []
  );
}
