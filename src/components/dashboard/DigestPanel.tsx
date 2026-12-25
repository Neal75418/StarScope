/**
 * 儀表板的段一：自上次以來（各段的安排見 pages/Dashboard.tsx）。
 *
 * 大多時候應該是空的：每天都有的東西使用者會視而不見，所以一般 release 收在「其他更新」。
 * 空的時候也不能隨便說「沒事」：這句是整頁唯一告訴使用者「可以不看」的地方，
 * 載入中、讀不到、還有專案沒檢查過新版本／HN／訊號時都不能說。
 */
import { memo, useState } from "react";
import type { DigestItem, DigestResponse } from "../../api/client";
import { useI18n, interpolate } from "../../i18n";
import { describeDigestItem } from "../../utils/digestCopy";
import { formatRelativeTime } from "../../utils/format";
import { safeOpenUrl } from "../../utils/url";
import type { LoadStatus } from "../../lib/react-query";
import { LoadError } from "../LoadError";

interface DigestPanelProps {
  digest: DigestResponse | undefined;
  load: LoadStatus;
  appendFailed: boolean;
  totalRepos: number;
  hasAlertRules: boolean;
  /** 追蹤中的專案有幾個還沒檢查過新版本、HN 或訊號（同步狀態的 unchecked_repos.any）；null＝還不知道：沒有亮點時不說沒事、也不說還沒檢查 */
  uncheckedRepos: number | null;
  updatedLabel: string;
  isRefreshing: boolean;
  onRefresh: () => void;
}

function DigestRow({ item }: { item: DigestItem }) {
  const { t } = useI18n();
  const { icon, summary } = describeDigestItem(item, t);
  const target = item.url ?? item.repo.url;
  return (
    <li className="digest-item" data-testid="digest-item">
      <span className="digest-item-icon" aria-hidden="true">
        {icon}
      </span>
      <a
        href={target}
        target="_blank"
        rel="noopener noreferrer"
        onClick={(e) => {
          e.preventDefault();
          void safeOpenUrl(target);
        }}
      >
        {item.repo.full_name}
      </a>
      <span className="digest-item-summary">{summary}</span>
      <span className="digest-item-time">{formatRelativeTime(item.occurred_at)}</span>
    </li>
  );
}

export const DigestPanel = memo(function DigestPanel({
  digest,
  load,
  appendFailed,
  totalRepos,
  hasAlertRules,
  uncheckedRepos,
  updatedLabel,
  isRefreshing,
  onRefresh,
}: DigestPanelProps) {
  const { t } = useI18n();
  const copy = t.dashboard.digest;
  const [othersOpen, setOthersOpen] = useState(false);

  const highlights = digest?.items.filter((i) => i.tier === "highlight") ?? [];
  const others = digest?.items.filter((i) => i.tier === "other") ?? [];
  const since = digest?.last_seen_at
    ? interpolate(copy.lastSeen, { time: formatRelativeTime(digest.last_seen_at) })
    : copy.firstVisit;

  // 照 loadStatus：沒讀到也沒失敗（讀取中、斷線暫停）顯示骨架；第一次就讀不到用 LoadError，重試中（含斷線時暫停）
  // 說明與按鈕留著。讀到之後這個查詢不再重讀（新的由 appendNew 合併，失敗另外說），所以這裡不會出現「沒有更新成功」那一列
  const loadFailed = !load.ready && load.failed;
  let status: string;
  if (!digest) status = "";
  else if (highlights.length > 0) status = interpolate(copy.title, { count: highlights.length });
  // 新版本、HN、早期訊號都是摘要的項目：現在追蹤的每個專案三種都檢查過才說沒事。有之後才加入的專案、
  // 或其中一種檢查從來沒做完過時，沒有項目不代表沒事
  else if (uncheckedRepos === null) status = "";
  else if (uncheckedRepos > 0) status = interpolate(copy.unchecked, { count: uncheckedRepos });
  else status = hasAlertRules ? copy.none : `${copy.none} · ${copy.noAlertRules}`;

  return (
    <section
      className="digest-panel"
      data-testid="digest-panel"
      aria-busy={!load.ready && load.inProgress}
    >
      <div className="digest-status">
        {loadFailed ? (
          <LoadError
            message={copy.loadFailed}
            onRetry={load.retry}
            isRetrying={load.inProgress}
            testId="digest-load-error"
          />
        ) : (
          <span className="digest-status-text">
            {load.ready ? status : <span className="skeleton skeleton-text" />}
          </span>
        )}
        {digest && <span className="digest-status-since">{since}</span>}
        <span className="digest-status-meta">
          {interpolate(t.dashboard.attention.tracking, { count: totalRepos })} ·{" "}
          {isRefreshing ? t.dashboard.attention.fetching : updatedLabel}
        </span>
        {/* 抓取中用 aria-disabled、不用 disabled：按下重新整理之後焦點在它上面，停用的話焦點會掉到 body */}
        <button
          type="button"
          className="digest-refresh"
          onClick={isRefreshing ? undefined : onRefresh}
          aria-disabled={isRefreshing}
          aria-busy={isRefreshing}
          aria-label={t.common.refresh}
        >
          ↻
        </button>
      </div>
      {appendFailed && <p className="digest-append-failed">{copy.appendFailed}</p>}
      {highlights.length > 0 && (
        <ul className="digest-list">
          {highlights.map((item) => (
            <DigestRow key={item.key} item={item} />
          ))}
        </ul>
      )}
      {digest && digest.other_total > 0 && (
        <div className="digest-others">
          <button
            type="button"
            className="digest-others-toggle"
            data-testid="digest-others-toggle"
            aria-expanded={othersOpen}
            onClick={() => setOthersOpen((open) => !open)}
          >
            <span aria-hidden="true">{othersOpen ? "▾" : "▸"}</span>{" "}
            {interpolate(copy.others, { count: digest.other_total })}
          </button>
          {othersOpen && (
            <ul className="digest-list digest-list--others">
              {others.map((item) => (
                <DigestRow key={item.key} item={item} />
              ))}
              {digest.other_total > others.length && (
                <li className="digest-more">
                  {interpolate(copy.moreOthers, { count: digest.other_total - others.length })}
                </li>
              )}
            </ul>
          )}
        </div>
      )}
    </section>
  );
});
