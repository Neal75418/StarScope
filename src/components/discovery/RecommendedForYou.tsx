/**
 * 個人化推薦區塊，顯示在 Discovery 頁面頂部。
 * 支援 View More / Show Less、Dismiss、Add to Watchlist。
 */

import { memo, useState, useCallback, useId, useMemo } from "react";
import type { MouseEvent } from "react";
import { interpolate, useI18n } from "../../i18n";
import { usePersonalizedRecs } from "../../hooks/usePersonalizedRecs";
import { useDismissedRecs } from "../../hooks/useDismissedRecs";
import { useAppStatus } from "../../contexts/AppStatusContext";
import { loadStatus } from "../../lib/react-query";
import { Skeleton } from "../Skeleton";
import { LoadError } from "../LoadError";
import { formatNumber, formatDelta, normalizeRepoName } from "../../utils/format";
import { safeOpenUrl } from "../../utils/url";
import { TrendSymbol } from "../TrendSymbol";
import { focusRescueRef } from "../../lib/focusRescue";
import type { PersonalizedRecommendation } from "../../api/types";
import styles from "./Discovery.module.css";

const INITIAL_DISPLAY_COUNT = 6;
// 多 fetch 一些推薦，以便 dismiss 後仍有足夠項目可顯示
const FETCH_LIMIT = 20;

// 按了不感興趣、那一張消失：落到下一張（沒有就上一張）卡片本身。最後一張也拿掉時整區不畫，沒有區塊標題可退，落到頁首
const recCardRef = focusRescueRef({ to: ["row", "page"] });

function buildReason(rec: PersonalizedRecommendation, t: ReturnType<typeof useI18n>["t"]): string {
  const r = t.discovery.recommendations;
  const parts: string[] = [r.similarTo.replace("{repo}", rec.source_repo_name)];
  if (rec.shared_topics.length > 0) {
    parts.push(r.topics.replace("{topics}", rec.shared_topics.join(", ")));
  }
  if (rec.same_language) {
    parts.push(r.sameLanguage);
  }
  return parts.join(" · ");
}

const RecCard = memo(function RecCard({
  rec,
  t,
  onDismiss,
  isInWatchlist,
  onAddToWatchlist,
  isAdding,
}: {
  rec: PersonalizedRecommendation;
  t: ReturnType<typeof useI18n>["t"];
  onDismiss: (repoId: number) => void;
  isInWatchlist?: boolean;
  onAddToWatchlist?: (rec: PersonalizedRecommendation) => void;
  isAdding?: boolean;
}) {
  const handleClick = useCallback(() => {
    void safeOpenUrl(rec.url);
  }, [rec.url]);

  const handleDismiss = useCallback(
    (e: MouseEvent) => {
      e.stopPropagation();
      onDismiss(rec.repo_id);
    },
    [rec.repo_id, onDismiss]
  );

  const addUnavailable = Boolean(isInWatchlist || isAdding);
  // 同一個 repo 可能也出現在同一頁的 For You 裡：id 加上這張卡片自己的前綴
  const nameId = `${useId()}-${rec.repo_id}`;

  const handleAddToWatchlist = useCallback(
    (e: MouseEvent) => {
      e.stopPropagation();
      if (addUnavailable) return;
      onAddToWatchlist?.(rec);
    },
    [rec, onAddToWatchlist, addUnavailable]
  );

  return (
    // 落點：div 要有 role 才能有名稱，名稱是專案名
    <div
      className={styles.recCard}
      ref={recCardRef}
      data-focus-row="recommendation"
      role="group"
      tabIndex={-1}
      aria-labelledby={nameId}
    >
      <button
        className={styles.recDismissBtn}
        onClick={handleDismiss}
        aria-label={t.discovery.recommendations.dismiss}
        title={t.discovery.recommendations.dismiss}
      >
        ×
      </button>
      <div className={styles.recCardHeader}>
        <a
          id={nameId}
          href={rec.url}
          target="_blank"
          rel="noopener noreferrer"
          className={styles.recCardName}
          onClick={(e) => {
            e.preventDefault();
            handleClick();
          }}
        >
          {rec.full_name}
        </a>
        {rec.language && <span className={styles.recCardLang}>{rec.language}</span>}
      </div>
      {rec.description && <div className={styles.recCardDesc}>{rec.description}</div>}
      <div className={styles.recCardMetrics}>
        {rec.stars != null && (
          <span className={styles.recMetric}>
            <span aria-hidden="true">★</span>
            <span className="sr-only">{t.repo.stars}</span> {formatNumber(rec.stars)}
          </span>
        )}
        {rec.velocity != null && (
          <span className={styles.recMetric}>
            {t.discovery.recommendations.velocity}: {formatDelta(rec.velocity)}
          </span>
        )}
        {rec.trend != null && (
          <span className={styles.recMetric}>
            <TrendSymbol trend={rec.trend} />
          </span>
        )}
        <span className={`${styles.recMetric} ${styles.recSimilarity}`}>
          {t.discovery.recommendations.matchScore} {Math.round(rec.similarity_score * 100)}%
        </span>
      </div>
      <div className={styles.recCardReason}>{buildReason(rec, t)}</div>
      {onAddToWatchlist && (
        <div className={styles.recCardActions}>
          {/* 加入中與加入之後用 aria-disabled、不用 disabled：按下之後焦點在它上面，停用的話焦點會掉到 body，
              加入成功後它一直停用，焦點就再也回不來 */}
          <button
            className={`${styles.addButton} ${isInWatchlist ? styles.inWatchlist : ""}`}
            onClick={handleAddToWatchlist}
            aria-disabled={addUnavailable}
          >
            {isInWatchlist ? t.discovery.inWatchlist : t.discovery.addToWatchlist}
          </button>
        </div>
      )}
    </div>
  );
});

interface RecommendedForYouProps {
  watchlistFullNames?: Set<string>;
  onAddToWatchlist?: (rec: PersonalizedRecommendation) => void;
  addingRepoIds?: Set<number>;
}

export const RecommendedForYou = memo(function RecommendedForYou({
  watchlistFullNames,
  onAddToWatchlist,
  addingRepoIds,
}: RecommendedForYouProps) {
  const { t } = useI18n();
  const { level } = useAppStatus();
  const recsQuery = usePersonalizedRecs(FETCH_LIMIT);
  const { data } = recsQuery;
  const load = loadStatus(recsQuery);
  const { dismissedIds, dismiss } = useDismissedRecs();
  const [collapsed, setCollapsed] = useState(false);
  const [showAll, setShowAll] = useState(false);

  // 過濾掉已 dismiss 的推薦
  const filteredRecs = useMemo(() => {
    if (!data) return [];
    return data.recommendations.filter((rec) => !dismissedIds.has(rec.repo_id));
  }, [data, dismissedIds]);

  const displayedRecs = showAll ? filteredRecs : filteredRecs.slice(0, INITIAL_DISPLAY_COUNT);

  const hasMore = filteredRecs.length > INITIAL_DISPLAY_COUNT;

  // 還沒讀到（含斷線暫停）：骨架。不能只看 isLoading：斷線時讀取是暫停的（isLoading 為 false），整區會直接消失
  if (!load.ready && !load.failed) {
    return (
      <div className={styles.recSection}>
        <div className={styles.recSectionHeader}>
          <Skeleton width={200} height={24} />
        </div>
        <div className={styles.recGrid}>
          {Array.from({ length: 3 }).map((_, i) => (
            <div key={i} className={styles.recCard}>
              <Skeleton width="70%" height={16} style={{ marginBottom: 8 }} />
              <Skeleton width="100%" height={12} style={{ marginBottom: 12 }} />
              <Skeleton width="60%" height={14} />
            </div>
          ))}
        </div>
      </div>
    );
  }

  if (filteredRecs.length === 0) {
    // 沒有可顯示的推薦時整區不出現；但最近一次讀取失敗的話（第一次、或重讀時），說讀不到並給重試，
    // 重試中說明與按鈕留著。原因同趨勢頁：後端的原字不上畫面，連不上資料引擎時重試在等它恢復
    if (!load.failed) return null;
    return (
      <div className={styles.recSection}>
        <div className={styles.recSectionHeader}>
          <h3>{t.discovery.recommendations.title}</h3>
        </div>
        <LoadError
          testId="recs-load-error"
          message={interpolate(t.failure.withCause, {
            outcome: t.discovery.recommendations.loadError,
            cause: level === "sidecar-down" ? t.status.sidecarDown : t.failure.retry,
          })}
          onRetry={load.retry}
          isRetrying={load.inProgress}
        />
      </div>
    );
  }

  return (
    <div className={styles.recSection}>
      <div className={styles.recSectionHeader}>
        <div>
          <h3>{t.discovery.recommendations.title}</h3>
          <p className={styles.recSubtitle}>{t.discovery.recommendations.subtitle}</p>
        </div>
        <button
          className={`btn btn-sm ${styles.recToggle}`}
          onClick={() => setCollapsed((prev) => !prev)}
          aria-expanded={!collapsed}
          aria-label={collapsed ? t.categories.expand : t.categories.collapse}
        >
          {collapsed ? "▼" : "▲"}
        </button>
      </div>
      {!collapsed && (
        <>
          {/* 有推薦之後重讀失敗（追蹤清單或快照一變就重讀，見 invalidateTrackedRepos）：保留這批，另外說它們是之前讀到的 */}
          {load.failed && (
            <LoadError
              testId="recs-refresh-failed"
              message={t.discovery.recommendations.refreshFailed}
              onRetry={load.retry}
              isRetrying={load.inProgress}
            />
          )}
          <div className={styles.recGrid}>
            {displayedRecs.map((rec) => (
              <RecCard
                key={rec.repo_id}
                rec={rec}
                t={t}
                onDismiss={dismiss}
                isInWatchlist={watchlistFullNames?.has(normalizeRepoName(rec.full_name))}
                onAddToWatchlist={onAddToWatchlist}
                isAdding={addingRepoIds?.has(rec.repo_id)}
              />
            ))}
          </div>
          {hasMore && (
            <div className={styles.recShowMoreWrapper}>
              <button
                className={`btn btn-sm ${styles.recShowMore}`}
                onClick={() => setShowAll((prev) => !prev)}
              >
                {showAll
                  ? t.discovery.recommendations.showLess
                  : t.discovery.recommendations.showMore}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
});
