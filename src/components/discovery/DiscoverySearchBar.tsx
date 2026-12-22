/**
 * Discovery 頁面的搜尋列元件。
 */

import { memo, useState, useCallback, useEffect } from "react";
import type { RefObject, SyntheticEvent } from "react";
import { SearchIcon } from "../Icons";
import { useI18n } from "../../i18n";
import styles from "./Discovery.module.css";

interface DiscoverySearchBarProps {
  onSearch: (query: string) => void;
  loading?: boolean;
  initialQuery?: string;
  inputRef?: RefObject<HTMLInputElement | null>;
}

export const DiscoverySearchBar = memo(function DiscoverySearchBar({
  onSearch,
  loading = false,
  initialQuery = "",
  inputRef,
}: DiscoverySearchBarProps) {
  const { t } = useI18n();
  const [query, setQuery] = useState(initialQuery);

  // 當父層重置 keyword 時同步內部狀態（例如 "Clear All"）
  useEffect(() => {
    setQuery(initialQuery);
  }, [initialQuery]);

  const handleSubmit = useCallback(
    (e: SyntheticEvent) => {
      e.preventDefault();
      // 搜尋中再按 Enter 或搜尋鈕不重送：搜尋中兩者只標 aria-disabled，表單照樣送得出來
      if (!loading && query.trim()) {
        onSearch(query.trim());
      }
    },
    [query, onSearch, loading]
  );

  return (
    <form
      className={styles.searchBar}
      onSubmit={handleSubmit}
      data-testid="discovery-search-bar"
      role="search"
    >
      <div className={styles.searchInputWrapper}>
        <SearchIcon size={18} className={styles.searchInputIcon} />
        {/* 搜尋中輸入框用 readOnly＋aria-disabled、搜尋鈕用 aria-disabled，不用 disabled：按 Enter 或搜尋鈕之後焦點在它們上面，
            停用的話焦點會掉到 body，結果回來後也不會回來。只標 aria-disabled 擋不住打字 */}
        <input
          ref={inputRef}
          type="text"
          className={styles.searchInput}
          placeholder={t.discovery.searchPlaceholder}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          readOnly={loading}
          aria-disabled={loading}
          data-testid="discovery-search-input"
        />
      </div>
      {/* 沒填時可以用原生 disabled：按下搜尋不會清空關鍵字，焦點在這顆按鈕上的時候它不會變成停用 */}
      <button
        type="submit"
        className={styles.searchButton}
        aria-disabled={loading}
        disabled={!query.trim()}
        data-testid="discovery-search-submit"
      >
        {loading ? t.discovery.searching : t.common.search}
      </button>
    </form>
  );
});
