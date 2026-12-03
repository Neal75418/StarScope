/**
 * 送出中的動作：同一個 key 還沒回來時再按不重送（連點、按住 Enter 時第二次只會說已經在、已經不在）。
 * 畫面用 isBusy 標成 aria-disabled，不用 disabled：停用正拿著焦點的按鈕，焦點會掉到 body。
 */
import { useCallback, useRef, useState } from "react";

export function useInFlight() {
  // 同一個 tick 內連兩次（畫面還沒更新）也要擋：判斷看 ref，state 只給畫面用
  const running = useRef(new Set<string>());
  const [busy, setBusy] = useState<ReadonlySet<string>>(() => new Set());

  const run = useCallback(async (key: string, action: () => Promise<void>) => {
    if (running.current.has(key)) return;
    running.current.add(key);
    setBusy(new Set(running.current));
    try {
      await action();
    } finally {
      running.current.delete(key);
      setBusy(new Set(running.current));
    }
  }, []);

  const isBusy = useCallback((key: string) => busy.has(key), [busy]);

  return { run, isBusy };
}
