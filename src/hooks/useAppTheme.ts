/**
 * 主題狀態管理、持久化與 DOM 更新。
 */

import { useState, useEffect, useCallback, useMemo } from "react";
import type { Theme } from "../theme";
import { getInitialTheme, saveTheme, applyTheme } from "../theme";

interface UseAppThemeReturn {
  theme: Theme;
  setTheme: (theme: Theme) => void;
  toggleTheme: () => void;
}

export function useAppTheme(): UseAppThemeReturn {
  const [theme, setThemeState] = useState<Theme>(getInitialTheme);

  const setTheme = useCallback((newTheme: Theme) => {
    setThemeState(newTheme);
    saveTheme(newTheme);
    applyTheme(newTheme);
  }, []);

  const toggleTheme = useCallback(() => {
    setThemeState((current) => {
      const newTheme = current === "dark" ? "light" : "dark";
      saveTheme(newTheme);
      applyTheme(newTheme);
      return newTheme;
    });
  }, []);

  // 掛載時把初始主題套到畫面。之後換主題也會跑，結果一樣（setTheme、toggleTheme 已經套過）
  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

  return useMemo(() => ({ theme, setTheme, toggleTheme }), [theme, setTheme, toggleTheme]);
}
