/**
 * 趨勢表格展開列，顯示 Star 歷史圖表與詳細資訊。
 */

import { memo } from "react";
import { StarsChart } from "../../components/StarsChart";
import { TrendArrow } from "../../components/TrendArrow";
import { formatNumber, formatDelta, formatVelocity, deltaClass } from "../../utils/format";
import { useI18n } from "../../i18n";
import { useNavigation } from "../../contexts/NavigationContext";
import { useFocusRescue } from "../../hooks/useFocusRescue";
import type { TrendingRepo } from "../../api/client";

// 跟趨勢表格的表頭（Trends.tsx）一樣多欄：多寫的話整張表會多出一欄
const TREND_TABLE_COLUMNS = 9;

interface TrendExpandedRowProps {
  repo: TrendingRepo;
  onClose: () => void;
}

export const TrendExpandedRow = memo(function TrendExpandedRow({
  repo,
  onClose,
}: TrendExpandedRowProps) {
  const { t } = useI18n();
  const { navigateTo } = useNavigation();
  // 收起來（按 ×）時焦點移到這一列的展開鈕，不移到列裡的連結：按 Enter 會開外部網址。
  // 焦點在星數圖表的「重試」上、整列一起不見時（背景重讀之後不在排行上了）由圖表裡的救援先試，移到最近的控制項（通常是下一列的展開鈕）
  const rowRef = useFocusRescue<HTMLTableRowElement>({ to: [`@trend-row-${repo.id}`, "page"] });

  return (
    <tr
      ref={rowRef}
      id={`trend-detail-${repo.id}`}
      className="trend-expanded-row"
      data-testid={`trend-expanded-${repo.id}`}
    >
      <td colSpan={TREND_TABLE_COLUMNS}>
        <div className="trend-expanded-panel">
          <div className="trend-expanded-header">
            <h3 className="trend-expanded-title">{repo.full_name}</h3>
            <div className="trend-expanded-actions">
              <button
                className="btn btn-sm btn-outline"
                onClick={() => navigateTo("compare", { preselectedIds: [repo.id] })}
                data-testid={`trend-compare-btn-${repo.id}`}
              >
                {t.trends.compareWith}
              </button>
              <button
                className="btn btn-sm btn-ghost trend-expanded-close"
                onClick={onClose}
                aria-label={t.trends.expand.collapse}
              >
                &times;
              </button>
            </div>
          </div>

          {repo.description && <p className="trend-expanded-description">{repo.description}</p>}
          {!repo.description && (
            <p className="trend-expanded-description muted">{t.trends.expand.noDescription}</p>
          )}

          <div className="trend-expanded-metrics">
            <div className="trend-metric-chip">
              <span className="trend-metric-label">{t.trends.columns.stars}</span>
              <span className="trend-metric-value">{formatNumber(repo.stars)}</span>
            </div>
            <div className="trend-metric-chip">
              <span className="trend-metric-label">{t.trends.columns.velocity}</span>
              <span className="trend-metric-value">{formatVelocity(repo.velocity)}</span>
            </div>
            <div className="trend-metric-chip">
              <span className="trend-metric-label">{t.trends.columns.delta7d}</span>
              <span className={`trend-metric-value ${deltaClass(repo.stars_delta_7d)}`}>
                {formatDelta(repo.stars_delta_7d)}
              </span>
            </div>
            <div className="trend-metric-chip">
              <span className="trend-metric-label">{t.trends.columns.delta30d}</span>
              <span className={`trend-metric-value ${deltaClass(repo.stars_delta_30d)}`}>
                {formatDelta(repo.stars_delta_30d)}
              </span>
            </div>
            {repo.language && (
              <div className="trend-metric-chip">
                <span className="trend-metric-label">{t.trends.expand.language}</span>
                <span className="repo-language">{repo.language}</span>
              </div>
            )}
            <div className="trend-metric-chip">
              <span className="trend-metric-label">{t.repo.trend}</span>
              <TrendArrow trend={repo.trend} />
            </div>
          </div>

          <div className="trend-expanded-chart">
            <StarsChart repoId={repo.id} currentStars={repo.stars} />
          </div>
        </div>
      </td>
    </tr>
  );
});
