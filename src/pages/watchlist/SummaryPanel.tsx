/**
 * Watchlist 摘要面板：Top Velocity、Signal 數、Stale 數。
 *
 * 「有訊號」讀後端的訊號摘要，不從卡片的批次資料數：批次資料只載入可見範圍附近的卡，
 * 訊號落在畫面外的 repo 會被算成沒有。自己讀（查詢靠 key 共用），props 只有 repos，memo 才有用。
 */

import { useMemo, memo } from "react";
import type { RepoWithSignals } from "../../api/client";
import { useCollapsible } from "../../hooks/useCollapsible";
import { isHotRepo, isStaleRepo } from "../../utils/repoStatus";
import { STORAGE_KEYS } from "../../constants/storage";
import { useI18n } from "../../i18n";
import { useSignalSummary } from "../../hooks/useSignalSummary";
import { useUncheckedRepos } from "../../hooks/useUncheckedRepos";
import { loadStatus } from "../../lib/react-query";
import { LoadError } from "../../components/LoadError";

interface SummaryPanelProps {
  repos: RepoWithSignals[];
}

export const SummaryPanel = memo(function SummaryPanel({ repos }: SummaryPanelProps) {
  const { t } = useI18n();
  const signalSummary = useSignalSummary();
  const signalLoad = loadStatus(signalSummary);
  // 有活躍訊號的 repo 數；null 表示還不知道（載入中或讀不到），顯示成「—」而不是 0
  const signalRepoCount = signalSummary.data?.repos_with_signals ?? null;
  // 現在追蹤的一個都還沒檢查過訊號時（新安裝後第一次偵測之前、全部移除後再加回來），0 跟「檢查過、沒有」分不出來。
  // 這一塊只在清單有專案時出現：同步狀態還沒算到剛加入的（tracked 是 0）時，那些也確實還沒檢查
  const unchecked = useUncheckedRepos();
  const signalsNotChecked =
    !signalRepoCount && unchecked !== null && unchecked.signals === unchecked.tracked;
  const { collapsed, toggle } = useCollapsible(STORAGE_KEYS.WATCHLIST_SUMMARY_COLLAPSED);

  const stats = useMemo(() => {
    const topVelocity = [...repos]
      .filter((r) => r.velocity != null)
      .sort((a, b) => (b.velocity ?? 0) - (a.velocity ?? 0))
      .slice(0, 3);

    const staleCount = repos.filter(isStaleRepo).length;
    const hotCount = repos.filter(isHotRepo).length;

    return { topVelocity, staleCount, hotCount };
  }, [repos]);

  return (
    <div className="summary-panel" data-testid="summary-panel">
      <button
        className="summary-panel-toggle"
        onClick={toggle}
        aria-expanded={!collapsed}
        aria-controls="summary-panel-content"
        data-testid="summary-toggle"
      >
        {t.watchlist.summary.title}
        <span className="summary-panel-arrow" aria-hidden="true">
          {collapsed ? "▸" : "▾"}
        </span>
      </button>

      <div
        className="summary-panel-content"
        id="summary-panel-content"
        hidden={collapsed || undefined}
      >
        <div className="summary-stat-group">
          <div className="summary-stat" data-testid="summary-top-velocity">
            <span className="summary-stat-label">{t.watchlist.summary.topVelocity}</span>
            <div className="summary-stat-value">
              {stats.topVelocity.length > 0 ? (
                stats.topVelocity.map((r) => (
                  <span key={r.id} className="summary-repo-chip" title={r.full_name}>
                    {r.name}
                    <span className="summary-velocity">{r.velocity?.toFixed(1)}</span>
                  </span>
                ))
              ) : (
                <span className="summary-empty">—</span>
              )}
            </div>
          </div>

          <div className="summary-stat" data-testid="summary-hot-count">
            <span className="summary-stat-label">{t.watchlist.summary.hotRepos}</span>
            <span className="summary-stat-number">{stats.hotCount}</span>
          </div>

          <div className="summary-stat" data-testid="summary-signal-count">
            <span className="summary-stat-label">{t.watchlist.summary.signalRepos}</span>
            {signalsNotChecked ? (
              <span className="summary-empty">{t.watchlist.summary.signalsNotChecked}</span>
            ) : (
              <span className="summary-stat-number">{signalRepoCount ?? "—"}</span>
            )}
          </div>

          <div className="summary-stat" data-testid="summary-stale-count">
            <span className="summary-stat-label">{t.watchlist.summary.staleRepos}</span>
            <span className="summary-stat-number">{stats.staleCount}</span>
          </div>
        </div>

        {/* 「—」在載入中也是這樣：讀不到時另外說並給重試；讀到過之後重讀失敗，數字是之前讀到的 */}
        {signalLoad.failed && (
          <LoadError
            testId="summary-signal-load-error"
            message={
              signalLoad.ready
                ? t.watchlist.summary.signalRefreshFailed
                : t.watchlist.summary.signalLoadFailed
            }
            onRetry={signalLoad.retry}
            isRetrying={signalLoad.inProgress}
          />
        )}
      </div>
    </div>
  );
});
