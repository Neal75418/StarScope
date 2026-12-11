/**
 * Dashboard 的早期信號聚光燈 Widget，顯示活躍的異常偵測訊號摘要。
 */

import { memo, useId, useMemo } from "react";
import { useI18n, interpolate } from "../../i18n";
import type { EarlySignal, SignalSummary } from "../../api/client";
import { formatCompactRelativeTime } from "../../utils/format";
import { formatSignalDescription } from "../../utils/signalCopy";
import { getSignalTypeConfig } from "../../constants/signalTypes";
import { focusRescueRef } from "../../lib/focusRescue";

const SEVERITY_CLASS: Record<string, string> = {
  high: "severity-high",
  medium: "severity-medium",
  low: "severity-low",
};

// 按了確認、重讀回來那一則消失：落到下一則（沒有就上一則）本身；都確認完了落到區塊標題。
// 有訊號與沒有訊號兩個分支的根元素與標題在同一個位置、同一個型別，React 沿用同一個節點，兩邊都要掛標記
const signalItemRef = focusRescueRef();

// Signal Spotlight — 早期訊號焦點
export const SignalSpotlight = memo(function SignalSpotlight({
  signals,
  summary,
  onAcknowledge,
}: {
  signals: EarlySignal[];
  summary: SignalSummary | null;
  /** 帶著清單上看到的偵測時間：id 會重用，後端靠它分出是不是同一則 */
  onAcknowledge: (id: number, detectedAt: string) => void;
}) {
  const { t } = useI18n();
  const idPrefix = useId();

  const signalTypeLabels = useMemo<Record<string, string>>(
    () => ({
      rising_star: t.dashboard.signals.types.risingStar,
      sudden_spike: t.dashboard.signals.types.suddenSpike,
      breakout: t.dashboard.signals.types.breakout,
      viral_hn: t.dashboard.signals.types.viralHn,
    }),
    [t]
  );

  // 還沒拿到摘要＝不知道有沒有訊號，這時什麼都不說才對
  if (!summary) {
    return null;
  }

  // 沒有訊號時仍然渲染，並說明上次偵測檢查了幾個 repo：直接 return null 的話，
  // 使用者分不出是沒有訊號，還是這個區塊壞了、不見了。數字用上次偵測的檢查數，不用現在的追蹤數：
  // 偵測之後才加入的還沒檢查過。偵測還沒做完過（detection_ran）時不能說檢查過：改說還沒檢查過、什麼時候會檢查。
  //
  // snapshot_days_covered 是第二句話的依據：breakout 需要 stars_delta_30d，
  // 而那需要 30 天前的快照。少了這句，使用者無法分辨「這個功能對我沒用」
  // 與「還沒到能判斷的時候」。
  if (summary.total_active === 0) {
    const warmingUp = summary.snapshot_days_covered < 30;
    return (
      <div
        className="dashboard-section signal-spotlight"
        data-testid="signal-spotlight-empty"
        data-focus-region
      >
        <div className="signal-spotlight-header">
          <h3 tabIndex={-1} data-focus-landing>
            {t.dashboard.signals.title}
          </h3>
        </div>
        <p className="signal-spotlight-empty-text">
          {summary.detection_ran
            ? interpolate(
                summary.repos_checked === 1
                  ? t.dashboard.signals.emptyCheckedOne
                  : t.dashboard.signals.emptyChecked,
                { count: summary.repos_checked }
              )
            : t.dashboard.signals.emptyNotChecked}
        </p>
        {warmingUp && (
          <p className="signal-spotlight-empty-hint">
            {interpolate(t.dashboard.signals.emptyWarmingUp, {
              days: summary.snapshot_days_covered,
            })}
          </p>
        )}
      </div>
    );
  }

  return (
    <div className="dashboard-section signal-spotlight" data-focus-region>
      <div className="signal-spotlight-header">
        <h3 tabIndex={-1} data-focus-landing>
          {t.dashboard.signals.title}
        </h3>
        <span className="signal-spotlight-count">{summary.total_active}</span>
      </div>

      {/* 訊號類型摘要 */}
      <div className="signal-type-summary">
        {Object.entries(summary.by_type).map(([type, count]) => {
          const config = getSignalTypeConfig(type);
          return (
            <div key={type} className={`signal-type-chip ${config.className}`}>
              <span className="signal-type-icon" aria-hidden="true">
                {config.icon}
              </span>
              <span className="signal-type-label">{signalTypeLabels[type] || type}</span>
              <span className="signal-type-count">{count}</span>
            </div>
          );
        })}
      </div>

      {/* 最新訊號列表 */}
      {signals.length > 0 && (
        <div className="signal-list">
          {signals.map((signal) => {
            const config = getSignalTypeConfig(signal.signal_type);
            const severityClass = SEVERITY_CLASS[signal.severity] || "";
            // 落點：div 要有 role 才能有名稱。同一個 repo 的兩則訊號只念 repo 分不出來，連描述一起念
            return (
              <div
                key={signal.id}
                className={`signal-item ${config.className}`}
                ref={signalItemRef}
                data-focus-row="signal"
                role="group"
                tabIndex={-1}
                aria-labelledby={`${idPrefix}-repo-${signal.id} ${idPrefix}-desc-${signal.id}`}
              >
                <span className="signal-item-icon" aria-hidden="true">
                  {config.icon}
                </span>
                <div className="signal-item-content">
                  <div className="signal-item-header">
                    <span className="signal-item-repo" id={`${idPrefix}-repo-${signal.id}`}>
                      {signal.repo_name}
                    </span>
                    <span className={`signal-severity-badge ${severityClass}`}>
                      {signal.severity}
                    </span>
                  </div>
                  <div className="signal-item-desc" id={`${idPrefix}-desc-${signal.id}`}>
                    {formatSignalDescription(signal, t)}
                  </div>
                </div>
                <div className="signal-item-actions">
                  <span className="signal-item-time">
                    {formatCompactRelativeTime(signal.detected_at, t.dashboard.activity.justNow)}
                  </span>
                  <button
                    className="btn btn-sm signal-ack-btn"
                    onClick={() => onAcknowledge(signal.id, signal.detected_at)}
                    title={t.dashboard.signals.acknowledge}
                    aria-label={t.dashboard.signals.acknowledge}
                  >
                    ✓
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
});
