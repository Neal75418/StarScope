/**
 * 早期訊號標記，用在趨勢頁（列表與格狀）與對比頁的指標表。
 * 同一種訊號只顯示一個，最多 2 種，其餘收成一個「+N」。
 */

import { memo, useId } from "react";
import type { EarlySignal } from "../../api/types";
import { useI18n } from "../../i18n";
import { formatSignalDescription } from "../../utils/signalCopy";

interface BreakoutBadgeProps {
  signals: EarlySignal[];
}

export const BreakoutBadge = memo(function BreakoutBadge({ signals }: BreakoutBadgeProps) {
  const { t } = useI18n();
  const baseId = useId();
  const labels = t.trends.breakouts.types;

  const active = signals.filter((s) => !s.acknowledged);
  if (active.length === 0) return null;

  const uniqueTypes = [...new Set(active.map((s) => s.signal_type))];
  const shown = uniqueTypes.slice(0, 2);
  const moreCount = uniqueTypes.length - shown.length;

  return (
    <span className="breakout-badges" data-testid="breakout-badges">
      {shown.map((type, i) => {
        const label = labels[type] ?? type;
        const match = active.find((s) => s.signal_type === type);
        const description = match ? formatSignalDescription(match, t) : "";
        const descId = `${baseId}-desc-${i}`;
        return (
          <span
            key={type}
            className={`breakout-badge breakout-badge-${type}`}
            title={description}
            role="img"
            aria-label={label}
            aria-describedby={description ? descId : undefined}
          >
            {label}
            {description && (
              <span id={descId} className="sr-only">
                {description}
              </span>
            )}
          </span>
        );
      })}
      {moreCount > 0 && (
        <span className="breakout-badge breakout-badge-more">
          {t.trends.breakouts.more.replace("{count}", String(moreCount))}
        </span>
      )}
    </span>
  );
});
