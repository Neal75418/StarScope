/**
 * 分類側邊欄第一次就讀不到時：說讀不到並給重試。重試中說明與按鈕留著（LoadError），不換成載入中。
 */

import { useI18n } from "../../i18n";
import { LoadError } from "../LoadError";

interface CategorySidebarErrorProps {
  onRetry: () => void;
  isRetrying: boolean;
}

export function CategorySidebarError({ onRetry, isRetrying }: CategorySidebarErrorProps) {
  const { t } = useI18n();

  return (
    <div className="category-sidebar">
      <div className="category-sidebar-header">
        <h3>{t.categories.title}</h3>
      </div>
      <LoadError message={t.categories.loadError} onRetry={onRetry} isRetrying={isRetrying} />
    </div>
  );
}
