/**
 * 段一：自上次以來。
 *
 * 必須經常是空的——每天都亮的東西等於壁紙，所以一般 release 收在「其他更新」。
 * 而空的時候不能只說「沒事」：這是整頁唯一「你可以不看」的承諾，
 * 載入中、release 從未抓過、API 失敗時都不能宣稱沒事。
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
  /** 早期訊號偵測做完過沒有（訊號摘要的 detection_ran）；null＝還不知道：沒有亮點時不說沒事、也不說還沒檢查 */
  signalsChecked: boolean | null;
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
  signalsChecked,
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
  // 說明與按鈕留著。讀到之後這個查詢不再重讀（新的由 appendNew 合併，失敗另外說），所以沒有「沒更新成功」那一列
  const loadFailed = !load.ready && load.failed;
  let status: string;
  if (!digest) status = "";
  else if (!digest.releases_checked && highlights.length === 0) status = copy.checking;
  // 早期訊號也是摘要的項目：偵測沒做完過時，沒有東西不代表沒事（新安裝時追蹤清單空著，那一輪不偵測，
  // 版本抓取卻照樣記下時間）
  else if (signalsChecked === false && highlights.length === 0) status = copy.signalsNotChecked;
  else if (highlights.length > 0) status = interpolate(copy.title, { count: highlights.length });
  else if (signalsChecked === null) status = "";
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
        <button
          type="button"
          className="digest-refresh"
          onClick={onRefresh}
          disabled={isRefreshing}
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
            {othersOpen ? "▾" : "▸"} {interpolate(copy.others, { count: digest.other_total })}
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
