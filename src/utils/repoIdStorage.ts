/**
 * 以本機 repo id 記在 localStorage 的清單：略過的推薦（useDismissedRecs）與比較頁的選取（Compare）。
 * 兩個頁面都在掛上時才讀，所以呼叫時兩頁都沒掛著的話，直接改寫存的值就會生效（永久刪除只在設定頁）。
 */

import { STORAGE_KEYS } from "../constants/storage";
import { logger } from "./logger";

const REPO_ID_LISTS = [STORAGE_KEYS.DISMISSED_RECS, STORAGE_KEYS.COMPARE_REPOS] as const;

/**
 * 永久刪除之後把這個 id 從清單裡拿掉：repos 表沒有 AUTOINCREMENT，之後加入的 repo 可能拿到同一個 id，
 * 留著的話它會被當成略過的推薦藏起來、在比較頁被預先選取（見 forgetRepo）。
 */
export function forgetRepoInStorage(repoId: number): void {
  for (const key of REPO_ID_LISTS) {
    try {
      const stored = localStorage.getItem(key);
      if (!stored) continue;
      const ids: unknown = JSON.parse(stored);
      if (!Array.isArray(ids) || !ids.includes(repoId)) continue;
      localStorage.setItem(key, JSON.stringify(ids.filter((id) => id !== repoId)));
    } catch (err) {
      // 讀不懂的值不動，照舊交給讀取端；另一份照樣清
      logger.warn("[repoIdStorage] 清掉刪除的 repo id 失敗:", err);
    }
  }
}
