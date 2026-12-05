/**
 * Dashboard 每週摘要元件。
 * 展示一週概覽：新版本與 HN 提及。
 *
 * 漲跌排行已移除——「在動」那一段用相對成長排序，在 1k 到 40 萬星的跨度上
 * 才比較得起來。兩者同頁時對「誰第二」會給出不同答案，而絕對值那個是錯的。
 */

import { memo, useCallback } from "react";
import { useWeeklySummary } from "../../hooks/useWeeklySummary";
import { interpolate, useI18n } from "../../i18n";
import type { DashboardTimeRange, UncheckedRepos } from "../../api/types";
import { formatDelta } from "../../utils/format";
import { safeOpenUrl } from "../../utils/url";
import { Skeleton } from "../Skeleton";
import { LoadError } from "../LoadError";
import { loadStatus } from "../../lib/react-query";
import type { WeeklyHNMention, WeeklyRelease } from "../../api/types";

const MAX_HN_MENTIONS_DISPLAY = 6;

function formatDateRange(start: string, end: string): string {
  const s = new Date(start);
  const e = new Date(end);
  const fmt = (d: Date) => `${d.getUTCMonth() + 1}/${d.getUTCDate()}`;
  return `${fmt(s)} – ${fmt(e)}`;
}

/** 清單空著時說什麼：現在追蹤的每個都檢查過才說「近 7 天沒有」；還不知道有沒有檢查過時只放「—」 */
function emptyText(unchecked: number | null, none: string, notAllChecked: string): string {
  if (unchecked === null) return "—";
  return unchecked > 0 ? interpolate(notAllChecked, { count: unchecked }) : none;
}

// 子元件

const HNMentionsList = memo(function HNMentionsList({
  mentions,
  unchecked,
  t,
}: {
  mentions: WeeklyHNMention[];
  /** 還沒查過 HN 的追蹤中專案數；null＝還不知道 */
  unchecked: number | null;
  t: ReturnType<typeof useI18n>["t"];
}) {
  const handleClick = useCallback((url: string) => {
    void safeOpenUrl(url);
  }, []);

  return (
    <div className="weekly-column weekly-column--wide">
      <h4>{t.dashboard.weekly.hnMentions}</h4>
      {mentions.length === 0 ? (
        <div className="weekly-empty">
          {emptyText(unchecked, t.dashboard.weekly.noHnMentions, t.dashboard.weekly.hnUnchecked)}
        </div>
      ) : (
        <div className="weekly-hn-grid">
          {mentions.slice(0, MAX_HN_MENTIONS_DISPLAY).map((m) => (
            <a
              key={`${m.repo_name}-${m.hn_url}-${m.hn_title}`}
              href={m.hn_url}
              target="_blank"
              rel="noopener noreferrer"
              className="weekly-hn-item"
              onClick={(e) => {
                e.preventDefault();
                handleClick(m.hn_url);
              }}
            >
              <span className="weekly-hn-repo">{m.repo_name}</span>
              <span className="weekly-hn-title">{m.hn_title}</span>
              <span className="weekly-hn-score">
                {(m.hn_score === 1
                  ? t.dashboard.weekly.hnPointsOne
                  : t.dashboard.weekly.hnPoints
                ).replace("{n}", String(m.hn_score))}
              </span>
            </a>
          ))}
        </div>
      )}
    </div>
  );
});

const ReleasesList = memo(function ReleasesList({
  releases,
  unchecked,
  t,
}: {
  releases: WeeklyRelease[];
  /** 還沒檢查過新版本的追蹤中專案數；null＝還不知道 */
  unchecked: number | null;
  t: ReturnType<typeof useI18n>["t"];
}) {
  const handleClick = useCallback((url: string) => {
    void safeOpenUrl(url);
  }, []);

  return (
    <div className="weekly-column weekly-column--wide" data-testid="weekly-releases">
      <h4>{t.dashboard.weekly.releases}</h4>
      {releases.length === 0 ? (
        <div className="weekly-empty">
          {emptyText(
            unchecked,
            t.dashboard.weekly.noReleases,
            t.dashboard.weekly.releasesUnchecked
          )}
        </div>
      ) : (
        <div className="weekly-hn-grid">
          {releases.map((r) => (
            <a
              key={`${r.repo_name}-${r.url}`}
              href={r.url}
              target="_blank"
              rel="noopener noreferrer"
              className="weekly-hn-item"
              onClick={(e) => {
                e.preventDefault();
                handleClick(r.url);
              }}
            >
              <span className="weekly-hn-repo">{r.repo_name}</span>
              <span className="weekly-hn-title">{r.title}</span>
              {/* 標記排在右邊、與版本號同一列：一週十幾個版本裡通常只有一兩個有，
                  它們是唯一需要今天就點進去的，不該混在時間序裡看不出來 */}
              <span className="weekly-release-tags">
                {r.tags.map((tag) => (
                  <span key={tag} className={`weekly-release-tag weekly-release-tag--${tag}`}>
                    {t.dashboard.weekly.releaseTags[
                      tag as keyof typeof t.dashboard.weekly.releaseTags
                    ] ?? tag}
                  </span>
                ))}
              </span>
            </a>
          ))}
        </div>
      )}
    </div>
  );
});

// 主元件

interface WeeklySummaryProps {
  days?: DashboardTimeRange;
  /** 追蹤中的專案有幾個還沒檢查過（同步狀態的 unchecked_repos）；null＝還不知道 */
  unchecked: UncheckedRepos | null;
}

export const WeeklySummary = memo(function WeeklySummary({
  days = 7,
  unchecked,
}: WeeklySummaryProps) {
  const { t } = useI18n();
  const query = useWeeklySummary(days);
  const { data } = query;
  // 跟儀表板主體（useDashboard 的 load）一樣看 loadStatus：已有資料時重讀失敗保留內容、另外說沒有更新成功；
  // 還沒有資料時按重試，查詢回到 pending，用 isLoading 當閘門的話整塊會換成骨架、重試鈕跟著消失
  const load = loadStatus(query);

  if (!load.ready && !load.failed) {
    return (
      <div className="dashboard-section weekly-summary">
        <Skeleton width={200} height={24} style={{ marginBottom: 16 }} />
        <div className="weekly-grid">
          {Array.from({ length: 2 }).map((_, i) => (
            <div key={i} className="weekly-column">
              <Skeleton width={120} height={18} style={{ marginBottom: 12 }} />
              <Skeleton width="100%" height={14} style={{ marginBottom: 8 }} />
              <Skeleton width="80%" height={14} style={{ marginBottom: 8 }} />
              <Skeleton width="60%" height={14} />
            </div>
          ))}
          <div className="weekly-column weekly-column--wide">
            <Skeleton width={120} height={18} style={{ marginBottom: 12 }} />
            <Skeleton width="100%" height={14} style={{ marginBottom: 8 }} />
            <Skeleton width="80%" height={14} />
          </div>
        </div>
      </div>
    );
  }

  if (!load.ready) {
    return (
      <div className="dashboard-section weekly-summary">
        <div className="weekly-header">
          <h3>{t.dashboard.weekly.title}</h3>
        </div>
        <LoadError
          message={t.dashboard.weekly.loadError}
          onRetry={load.retry}
          isRetrying={load.inProgress}
        />
      </div>
    );
  }

  if (!data) return null;

  return (
    <div className="dashboard-section weekly-summary">
      <div className="weekly-header">
        <h3>
          {t.dashboard.weekly.title} ({formatDateRange(data.period_start, data.period_end)})
        </h3>
        {/* 一個 repo 都比對不了時，總和不是 0，是還算不出來 */}
        <span className="weekly-total-stars" data-testid="weekly-total-stars">
          {/* 只有「確定比對過至少一個 repo」才報總和。欄位缺席時（前端比後端新，
              開發時常態）舊行為是走進有把握的那一支，把沒得比講成 0 —— 正是要消掉的東西 */}
          {(data.repos_compared ?? 0) > 0
            ? `${formatDelta(data.total_new_stars)} ${t.dashboard.weekly.starsThisWeek}`
            : t.dashboard.weekly.awaitingBaselineShort}
        </span>
      </div>
      {load.failed && (
        <LoadError
          message={t.dashboard.weekly.refreshFailed}
          onRetry={load.retry}
          isRetrying={load.inProgress}
        />
      )}

      <div className="weekly-grid">
        <ReleasesList
          releases={data.releases ?? []}
          unchecked={unchecked?.releases ?? null}
          t={t}
        />
        <HNMentionsList mentions={data.hn_mentions} unchecked={unchecked?.hn ?? null} t={t} />
      </div>
    </div>
  );
});
