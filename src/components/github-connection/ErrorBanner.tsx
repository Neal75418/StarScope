/**
 * GitHub 連線的寫入失敗說明（開始連結、中斷連結、授權）。
 */

import { useI18n } from "../../i18n";
import { cardRescueRef } from "./cardRescue";

interface ErrorBannerProps {
  error: string;
  /** warning：逾時、不確定有沒有做完（不用紅色的 alert）；其他失敗是 error */
  tone?: "error" | "warning";
  onDismiss: () => void;
}

export function ErrorBanner({ error, tone = "error", onDismiss }: ErrorBannerProps) {
  const { t } = useI18n();

  return (
    <div
      className={tone === "warning" ? "github-error warning" : "github-error"}
      role={tone === "warning" ? "status" : "alert"}
      ref={cardRescueRef}
    >
      {error}
      <button onClick={onDismiss} className="dismiss-btn">
        {t.githubConnection.dismiss}
      </button>
    </div>
  );
}
