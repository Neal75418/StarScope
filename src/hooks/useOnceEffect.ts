/**
 * 只在掛載時執行的 effect，等同 useEffect(effect, [])：StrictMode 在開發模式卸載再掛載時會再跑一次。
 */

import { useEffect, useRef } from "react";

export function useOnceEffect(effect: () => void | (() => void)): void {
  const hasRunRef = useRef(false);

  useEffect(() => {
    if (hasRunRef.current) return;
    hasRunRef.current = true;
    const cleanup = effect();
    return () => {
      // StrictMode 會 unmount 再 re-mount，重置 flag 讓 re-mount 時能重新執行
      hasRunRef.current = false;
      if (typeof cleanup === "function") cleanup();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}
