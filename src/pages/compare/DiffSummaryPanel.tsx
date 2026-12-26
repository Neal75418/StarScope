/**
 * 對比頁的摘要卡：星數最多、成長最快、7 天增加最多的 repo，前兩名差幾顆星，以及第二名正在追近還是被拉開。
 * 算不出來的那張不出現。
 */

import { useMemo, memo } from "react";
import type { ComparisonRepoData } from "../../api/types";
import { useI18n } from "../../i18n";
import { formatNumber, formatDelta } from "../../utils/format";

interface DiffSummaryPanelProps {
  repos: ComparisonRepoData[];
}

interface Insight {
  label: string;
  repoName: string;
  value: string;
  color: string;
}

export const DiffSummaryPanel = memo(function DiffSummaryPanel({ repos }: DiffSummaryPanelProps) {
  const { t } = useI18n();

  const insights = useMemo<Insight[]>(() => {
    if (repos.length < 2) return [];

    const result: Insight[] = [];

    // 還沒有任何快照的不知道有幾顆星，不排進去：當成 0 的話，差距會是另一個的全部星數。只剩一個知道的就沒得比
    const sortedByStars = repos
      .filter((r): r is ComparisonRepoData & { current_stars: number } => r.current_stars !== null)
      .sort((a, b) => b.current_stars - a.current_stars);

    // 領先者 — 當前星數最高
    if (sortedByStars.length >= 2) {
      const leader = sortedByStars[0];
      result.push({
        label: t.compare.diff.leader,
        repoName: leader.repo_name,
        value: formatNumber(leader.current_stars),
        color: leader.color,
      });
    }

    // 成長最快 — 速度最高
    const withVelocity = repos.filter((r) => r.velocity != null);
    if (withVelocity.length > 0) {
      const fastest = withVelocity.reduce((best, r) =>
        (r.velocity ?? 0) > (best.velocity ?? 0) ? r : best
      );
      result.push({
        label: t.compare.diff.fastest,
        repoName: fastest.repo_name,
        value: `${fastest.velocity?.toFixed(1) ?? "—"}${t.compare.perDay}`,
        color: fastest.color,
      });
    }

    // 增長最多 — 7 天星數增量最高
    const withDelta = repos.filter((r) => r.stars_delta_7d != null);
    if (withDelta.length > 0) {
      const mostGained = withDelta.reduce((best, r) =>
        (r.stars_delta_7d ?? 0) > (best.stars_delta_7d ?? 0) ? r : best
      );
      result.push({
        label: t.compare.diff.mostGained,
        repoName: mostGained.repo_name,
        value: formatDelta(mostGained.stars_delta_7d ?? 0),
        color: mostGained.color,
      });
    }

    // 差距 — 第一名與第二名的星數差
    if (sortedByStars.length >= 2) {
      const gap = sortedByStars[0].current_stars - sortedByStars[1].current_stars;
      result.push({
        label: t.compare.diff.gap,
        repoName: `${sortedByStars[0].repo_name.split("/")[1]} ${t.compare.diff.versus} ${sortedByStars[1].repo_name.split("/")[1]}`,
        value: formatNumber(gap),
        color: sortedByStars[0].color,
      });

      // 追趕/拉開 — 領先者與追趕者的速度差。
      // 主詞會換人：「追趕中」講的是第二名（它在逼近），「拉開中」講的是領先者（它在甩開）。
      // 兩種情況都用第二名的話，被甩開的那個會被標成「拉開中」，跟事實相反。
      // 有一邊算不出速度（快照不夠）就不比：那不是每天 0 顆，當成 0 會把另一邊每天漲的全算成追趕或拉開
      const leaderVel = sortedByStars[0].velocity;
      const runnerVel = sortedByStars[1].velocity;
      if (leaderVel != null && runnerVel != null) {
        const isClosing = runnerVel > leaderVel;
        const subject = isClosing ? sortedByStars[1] : sortedByStars[0];
        const rate = Math.abs(runnerVel - leaderVel).toFixed(1);
        result.push({
          label: isClosing ? t.compare.diff.closing : t.compare.diff.widening,
          repoName: subject.repo_name,
          value: `${rate}${t.compare.perDay}`,
          color: subject.color,
        });
      }
    }

    return result;
  }, [repos, t]);

  if (insights.length === 0) return null;

  return (
    <div className="diff-summary-panel" data-testid="diff-summary-panel">
      <h3>{t.compare.diff.title}</h3>
      {/* 摘要與指標表的數字都是星數或星數的訊號（velocity／acceleration／trend／stars_delta_*）。
          切到「Fork 數」或「Issue 數」時圖表會換，這裡不會——
          不標單位的話「10011.4/天」貼在 issue 圖表下面會被讀成每天一萬個 issue。
          與其把九個標籤逐一改成「星數…」，用一句小標一次講完 */}
      <p className="compare-panel-unit">{t.compare.starMetricsOnly}</p>
      <div className="diff-summary-cards">
        {insights.map((insight) => (
          <div key={insight.label} className="diff-summary-card" data-testid="diff-summary-card">
            <div className="diff-summary-label">{insight.label}</div>
            <div className="diff-summary-repo">
              <span className="compare-color-dot" style={{ background: insight.color }} />
              {insight.repoName}
            </div>
            <div className="diff-summary-value">{insight.value}</div>
          </div>
        ))}
      </div>
    </div>
  );
});
