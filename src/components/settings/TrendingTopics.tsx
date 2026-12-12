/**
 * 「正在升溫的主題」建議。
 *
 * 為什麼是手動更新而不是自動：主題趨勢以週為單位變動，實測同一天內重複取樣
 * 結果完全相同，所以每日自動重算多半在重算同一份答案，卻要吃掉與 feed 產生、
 * 探索搜尋共用的每分鐘 30 次搜尋配額。顯示「上次查詢時間」讓使用者自己判斷。
 *
 * 為什麼把三個數字都攤開：比值只是排序訊號，不是精確指標——實測 31 vs 30
 * 這種差距在取樣雜訊內，換一種取樣就會翻轉。攤開讓使用者自己判斷，
 * 比給一個看似權威的名次誠實。
 */
import { interpolate, useI18n } from "../../i18n";
import { useTrendingTopics } from "../../hooks/useTrendingTopics";
import { useInFlight } from "../../hooks/useInFlight";
import { formatRelativeTime } from "../../utils/format";
import { describeWriteFailure, failureTone } from "../../utils/writeFailure";
import { LoadError } from "../LoadError";

interface TrendingTopicsProps {
  /** 加入興趣清單；成功與失敗由呼叫端說明 */
  onAdd: (topic: string) => Promise<void>;
}

interface ProgressBarProps {
  progress: { phase: string; done: number; total: number } | null;
  copy: ReturnType<typeof useI18n>["t"]["settings"]["interests"]["trending"];
}

/**
 * 兩階段進度：取樣佔前 25%，查熱度佔後 75%（後者的請求數是前者的數倍，
 * 若平均分配會出現「前四分之一飛快、後面卡住」的錯覺）。
 * 還沒收到第一筆進度時顯示不確定狀態，而不是假裝在 0%。
 */
function TrendingProgressBar({ progress, copy }: ProgressBarProps) {
  const isSampling = progress?.phase === "sampling";
  const ratio = progress && progress.total > 0 ? progress.done / progress.total : 0;
  const percent = progress ? Math.round(isSampling ? ratio * 25 : 25 + ratio * 75) : null;

  return (
    <div className="trending-progress" data-testid="trending-progress">
      <div className="trending-progress-head">
        <span>
          {progress
            ? `${isSampling ? copy.phaseSampling : copy.phaseCounting} ${progress.done}/${progress.total}`
            : copy.refreshing}
        </span>
        {percent !== null && <span className="trending-progress-percent">{percent}%</span>}
      </div>
      <div
        className="trending-progress-track"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent ?? undefined}
        aria-label={copy.refreshing}
      >
        <div
          className={`trending-progress-fill${percent === null ? " is-indeterminate" : ""}`}
          style={percent === null ? undefined : { width: `${percent}%` }}
        />
      </div>
    </div>
  );
}

export function TrendingTopics({ onAdd }: TrendingTopicsProps) {
  const { t } = useI18n();
  const { topics, computedAt, load, isRefreshing, progress, refreshError, refresh } =
    useTrendingTopics();
  const copy = t.settings.interests.trending;
  const adding = useInFlight();
  // 更新中再按不重送：判斷看 useInFlight 的 ref，不看渲染當下的 isRefreshing（React Query 以 setTimeout(0) 才通知畫面，
  // 連按兩下時第二下還看不到第一下）
  const refreshing = useInFlight();
  const handleRefresh = () =>
    void refreshing.run("refresh", async () => {
      await refresh().catch(() => undefined);
    });
  const refreshWarning = refreshError != null && failureTone(refreshError) === "warning";

  return (
    <div className="interest-trending" data-testid="trending-topics">
      <div className="settings-section-header">
        <div>
          <h3>{copy.title}</h3>
          <p className="settings-description">{copy.subtitle}</p>
        </div>
        <div className="settings-section-actions">
          {/* 更新中用 aria-disabled、不用 disabled：按下之後焦點在它上面，停用的話焦點會掉到 body */}
          <button
            className="btn"
            data-testid="trending-refresh-btn"
            aria-disabled={isRefreshing}
            onClick={handleRefresh}
          >
            {isRefreshing ? copy.refreshingShort : copy.refresh}
          </button>
        </div>
      </div>

      {load.failed && (
        <LoadError
          testId="trending-load-error"
          // 讀到過的話「上次查詢」那行（含「尚未查詢過」）留在畫面上：說沒有更新成功，沒讀到過才說讀不到。
          // 重算中那行與清單都換成進度條，畫面上沒有之前讀到的，也說讀不到（剛按的「更新」不要被讀成失敗了）
          message={load.ready && !isRefreshing ? copy.reloadFailed : copy.loadError}
          isRetrying={load.inProgress}
          onRetry={load.retry}
        />
      )}

      {/* 重算期間不顯示這行：下方進度條已經說明狀態，重複只是雜訊。
          還沒讀到上次的結果時也不顯示：那時說「尚未查詢過」是一句錯的話 */}
      {!isRefreshing && load.ready && (
        <p className="interest-trending-stamp">
          {computedAt ? `${copy.lastChecked} ${formatRelativeTime(computedAt)}` : copy.never}
        </p>
      )}

      {/* 重算沒有完成：說明原因（例如配額用完、操作太頻繁）；逾時只是不確定有沒有算完，用警告色、role=status */}
      {refreshError != null && (
        <p
          className={refreshWarning ? "interest-trending-error warning" : "interest-trending-error"}
          role={refreshWarning ? "status" : "alert"}
        >
          {describeWriteFailure(refreshError, t, copy.refreshFailed)}
        </p>
      )}

      {isRefreshing ? (
        // 這是要跑一兩分鐘的操作。期間若只顯示一句靜態文字，使用者無法分辨
        // 「還在跑」與「卡住了」——實際發生過：按下去之後畫面正中央仍寫著
        // 空狀態提示，只有按鈕在轉，使用者傳截圖來問有沒有按到。
        <TrendingProgressBar progress={progress} copy={copy} />
      ) : topics.length === 0 ? (
        load.ready && !load.failed && <p className="interest-empty">{copy.empty}</p>
      ) : (
        <ul className="interest-trending-list">
          {topics.map((item) => (
            <li key={item.topic} className="interest-trending-item">
              <div className="interest-trending-info">
                <span className="interest-term">{item.topic}</span>
                <span className="interest-meta">
                  {item.sample_count} {copy.sampleLabel} ·{" "}
                  {interpolate(copy.totalCount, { count: item.global_count.toLocaleString() })}
                </span>
              </div>
              <button
                className="btn btn-sm"
                data-testid={`trending-add-${item.topic}`}
                // 送出中與加好之後都用 aria-disabled、不用 disabled，焦點留在按鈕上（見 useInFlight）：
                // 加好之後重讀到 already_added，停用的話正拿著焦點的這顆會把焦點丟到 body。送出中再按由 useInFlight 擋
                aria-disabled={item.already_added || adding.isBusy(item.topic)}
                aria-label={`${copy.addThis}: ${item.topic}`}
                onClick={() => {
                  if (item.already_added) return;
                  void adding.run(item.topic, () => onAdd(item.topic));
                }}
              >
                {item.already_added ? copy.added : "+"}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
