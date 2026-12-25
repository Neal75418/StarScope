/**
 * For You feed 清單：Discovery 頁預設畫面。
 */
import { useState } from "react";
import { useI18n, interpolate } from "../../i18n";
import { ConfirmDialog } from "../ConfirmDialog";
import { LoadError } from "../LoadError";
import { normalizeRepoName } from "../../utils/format";
import {
  describeWriteFailure,
  failureTone,
  isRequestTimeout,
  retryWontHelp,
} from "../../utils/writeFailure";
import { useFeed } from "../../hooks/useFeed";
import { useToast } from "../Toast";
import { useAppStatus } from "../../contexts/AppStatusContext";
import type { FeedItem } from "../../api/types";
import { FeedItemCard } from "./FeedItemCard";
import { Skeleton } from "../Skeleton";
import styles from "./Discovery.module.css";

interface ForYouFeedProps {
  onAddToWatchlist: (item: FeedItem) => Promise<boolean>;
  /** 取消追蹤（會取消 GitHub 上的 star）。確認框由本元件負責。 */
  onUnstar: (item: FeedItem) => Promise<boolean> | boolean;
  /** 已在追蹤清單的 repo 全名（正規化後）。卡片依它與下面的 GitHub id 決定按鈕是加入還是取消追蹤。
   *  漏判的話會再送一次加入：後端回 400 ALREADY_TRACKED，畫面說已經在追蹤清單。 */
  watchlistFullNames: Set<string>;
  /** 追蹤清單的 GitHub id：卡片停在推薦產生時的名稱，之後改名的話跟本機那一列對不上，只比名稱會把它當成沒追蹤 */
  watchlistGithubIds?: Set<number>;
}

export function ForYouFeed({
  onAddToWatchlist,
  onUnstar,
  watchlistFullNames,
  watchlistGithubIds,
}: ForYouFeedProps) {
  const [pendingUnstar, setPendingUnstar] = useState<FeedItem | null>(null);
  const { t } = useI18n();
  const { level } = useAppStatus();
  const toast = useToast();
  const {
    items,
    feedDate,
    hasInterests,
    load,
    rereadingEmpty,
    generate,
    feedback,
    stats,
    statsLoad,
  } = useFeed();
  const copy = t.discovery.forYou;
  const statsCopy = copy.stats;
  const aboutItem = (item: FeedItem, message: string) =>
    interpolate(t.toast.aboutRepo, { name: item.full_name, message });

  // 沒有項目可顯示時依序看：讀不到、產生失敗、還沒讀到或產生中，都不是才是真的空。
  // 「讀不到」「產生失敗」不能落到空狀態：那會把 API 錯誤說成沒設定興趣，或「今天沒有新的推薦」
  if (items.length === 0) {
    // 讀不到（第一次、或空的 feed 重讀失敗）：畫面上沒有東西能說是之前讀到的，說讀不到並給重試。
    // 原因同趨勢頁：後端的原字不上畫面，連不上資料引擎時重試在等它恢復
    if (load.failed) {
      return (
        <LoadError
          testId="feed-load-error"
          message={interpolate(t.failure.withCause, {
            outcome: copy.loadError,
            cause: level === "sidecar-down" ? t.status.sidecarDown : t.failure.retry,
          })}
          onRetry={load.retry}
          isRetrying={load.inProgress}
        />
      );
    }
    // 產生失敗：說原因（GitHub 配額、操作太頻繁、連不上資料引擎、逾時）並給重試，重試中說明與按鈕留著。
    // 每個興趣都被 GitHub 拒收時不給重試：說明叫使用者到設定頁改興趣，改完回來會再產生
    if (generate.failure !== null) {
      return (
        <LoadError
          testId="feed-generate-error"
          message={describeWriteFailure(generate.failure.error, t, {
            notDone: copy.generateFailed,
            timedOut: copy.generateTimedOut,
          })}
          onRetry={retryWontHelp(generate.failure.error) ? undefined : generate.retry}
          isRetrying={generate.inProgress}
        />
      );
    }
    // 還沒讀到（含斷線暫停）、空的但正在重讀，或正在產生：骨架
    if (!load.ready || rereadingEmpty || generate.inProgress) {
      return (
        <div className={styles.recSection} data-testid="for-you-feed">
          {generate.inProgress && <p className={styles.recSubtitle}>{copy.generating}</p>}
          <Skeleton width="70%" height={16} style={{ marginBottom: 8 }} />
          <Skeleton width="100%" height={12} style={{ marginBottom: 12 }} />
          <Skeleton width="60%" height={14} />
        </div>
      );
    }
    // 真的是空的時不給重試。沒有興趣：產生只會回 0。有興趣卻一筆都沒有（搜到的都推薦過、已追蹤或被排除）：這一天算產生過，
    // 再送也是 0，改了興趣或排除字詞、或明天的排程才再找。例外：某幾個興趣暫時沒搜成（例如 GitHub 出錯；
    // 條件被 GitHub 拒收的不算，當成再搜也一樣）時不算產生過，下次進探索頁會再產生
    return (
      <div className={styles.emptyState} data-testid="feed-empty-state">
        <p>{hasInterests ? copy.nothingNew : copy.empty}</p>
      </div>
    );
  }

  const visible = items.filter((item) => item.feedback !== "dismissed");

  return (
    // 每一則都按了不感興趣時，焦點移到這一區的標題
    <div className={styles.recSection} data-testid="for-you-feed" data-focus-region>
      <div className={styles.recSectionHeader}>
        <div>
          <h3 tabIndex={-1} data-focus-landing>
            {copy.title}
          </h3>
          <p className={styles.recSubtitle}>
            {copy.subtitle}
            {feedDate && <span data-testid="feed-date"> · {feedDate}</span>}
          </p>
          {/* 成效摘要。三個數字一起看才有意義：出現多但點開少＝推的東西不想點，
              點開多但加入少＝點了卻不值得收藏。缺 stats 時整行不顯示，
              不用 0 佔位——「還沒有資料」與「真的是 0」是兩件事。 */}
          {stats && (
            <p className={styles.recSubtitle} data-testid="feed-stats">
              {statsCopy.label} · {statsCopy.shown} {stats.shown} · {statsCopy.opened}{" "}
              {stats.opened} · {statsCopy.starred} {stats.starred}
            </p>
          )}
          {/* 讀不到時說並給重試，不是整行消失（看起來跟還沒讀到一樣）；重讀失敗時數字是之前的，要說 */}
          {statsLoad.failed && (
            <LoadError
              testId={stats ? "feed-stats-refresh-failed" : "feed-stats-load-error"}
              message={stats ? statsCopy.refreshFailed : statsCopy.loadError}
              onRetry={statsLoad.retry}
              isRetrying={statsLoad.inProgress}
            />
          )}
        </div>
      </div>
      {/* 有項目之後重讀失敗（例如按「不感興趣」之後）：保留項目，另外說它們是之前讀到的 */}
      {load.failed && (
        <LoadError
          testId="feed-refresh-failed"
          message={copy.refreshFailed}
          onRetry={load.retry}
          isRetrying={load.inProgress}
        />
      )}
      {visible.length === 0 ? (
        <p className={styles.recSubtitle} data-testid="feed-all-dismissed">
          {copy.allDismissed}
        </p>
      ) : (
        <div className={styles.resultsList}>
          {visible.map((item) => (
            <FeedItemCard
              key={item.id}
              item={item}
              isInWatchlist={
                watchlistFullNames.has(normalizeRepoName(item.full_name)) ||
                (watchlistGithubIds?.has(item.github_id) ?? false)
              }
              onStar={async (it) => {
                // 只有加入 watchlist 成功才送出 starred feedback，避免失敗仍污染回饋訊號。
                // 沒記到時加入本身是成功的，只是「加入」統計少算它、也沒有地方可以重試：用 warning 說，不說失敗
                const success = await onAddToWatchlist(it);
                if (success) {
                  feedback(it.id, "starred", (err) =>
                    toast.warning(
                      aboutItem(
                        it,
                        isRequestTimeout(err) ? copy.starredUnsure : copy.starredNotRecorded
                      )
                    )
                  );
                }
              }}
              onUnstar={(it) => setPendingUnstar(it)}
              onDismiss={(it) =>
                feedback(it.id, "dismissed", (err) =>
                  toast.addToast(
                    failureTone(err),
                    aboutItem(it, describeWriteFailure(err, t, copy.dismissFailed))
                  )
                )
              }
            />
          ))}
        </div>
      )}

      {/* 確認框與追蹤清單那邊用同一組文案：兩處做的是同一件事，講法不該不一樣 */}
      <ConfirmDialog
        isOpen={pendingUnstar !== null}
        title={t.dialog.removeRepo.title}
        message={interpolate(t.dialog.removeRepo.message, {
          name: pendingUnstar?.full_name ?? "",
        })}
        confirmText={t.dialog.removeRepo.confirm}
        variant="danger"
        onConfirm={() => {
          const item = pendingUnstar;
          setPendingUnstar(null);
          if (item) void Promise.resolve(onUnstar(item));
        }}
        onCancel={() => setPendingUnstar(null)}
      />
    </div>
  );
}
