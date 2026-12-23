/**
 * 「自上次以來」摘要：整個 app session 抓一次，顯示後推進游標，重整只附加。
 *
 * 這個 hook 掛在 Dashboard 上，面板真的顯示時（canMarkSeen）才送 seen。啟動頁的預抓
 * （useStartupPage）只讀同一個 query key（也用 readDigest，見 lib/digestBaseline），不送 seen。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { getSyncStatus, markDigestSeen } from "../api/client";
import type { DigestResponse } from "../api/client";
import { loadStatus, queryKeys } from "../lib/react-query";
import { digestBaseline, readDigest, writtenAt } from "../lib/digestBaseline";
import { mergeDigest } from "../utils/digest";
import { logger } from "../utils/logger";

// 模組常數：每次 render 新建的陣列放進 useCallback 依賴會讓 appendNew 每次都換一個
const DIGEST_KEY = queryKeys.digest.session();
const SYNC_STATUS_KEY = queryKeys.repos.syncStatus();

// 送過 seen 的那幾批（以快取裡的物件為 key）。放模組層級才撐得過 Dashboard 重新掛載：
// 換頁回來時快取給的是同一個物件，若再送一次，會把刪除後被壓低的游標抬回去
const sentBatches = new WeakSet<DigestResponse>();

interface UseDigestOptions {
  /**
   * 上一次讀到的 diagnostics 的 fetch_in_progress；由 true 轉 false＝抓取完成，附加新項目。讀不到時要維持上一次的值：
   * 那時變 false 會附加一次（抓取可能還沒完），恢復之後讀到 true 再變 false 又附加一次
   */
  isFetchInProgress: boolean;
  /**
   * 面板真的在畫面上。Dashboard 的載入骨架、錯誤畫面、引導卡都不渲染面板，
   * 但 hook 必須無條件呼叫——這時送 seen 等於把使用者沒看到的東西標成看過
   */
  canMarkSeen: boolean;
}

export function useDigest({ isFetchInProgress, canMarkSeen }: UseDigestOptions) {
  const qc = useQueryClient();
  const [appendFailed, setAppendFailed] = useState(false);

  const query = useQuery<DigestResponse>({
    queryKey: DIGEST_KEY,
    queryFn: ({ signal }) => readDigest(qc, signal),
    staleTime: Infinity,
    gcTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchOnMount: false,
  });

  // 面板顯示中、而且這一批還沒送過才送；appendNew／重試會產生新的物件，那時再送
  useEffect(() => {
    if (!query.data || !canMarkSeen || sentBatches.has(query.data)) return;
    sentBatches.add(query.data);
    markDigestSeen(query.data.cursor).catch((err: unknown) => {
      // 送不出去只代表下次會再看到同一批，不影響這次的畫面
      logger.warn("[Digest] 推進游標失敗:", err);
    });
  }, [query.data, canMarkSeen]);

  const appendNew = useCallback(async () => {
    // 快取裡還沒有摘要時先讀到它，再讀新的合併：
    // - 第一次讀還在跑（儀表板的 ↻ 比它先完成）：fetchQuery 併進進行中的那次。直接寫進快取的話，第一次讀的結果
    //   回來會蓋掉這一批，而這一批的 seen 已經把伺服器游標推過去，那些項目從此看不到
    // - 第一次讀已經失敗：fetchQuery 再讀一次
    // 已經有摘要就不重讀（被標成過期也一樣）：重讀只會回新項目，畫面上這批會被換掉
    if (qc.getQueryData<DigestResponse>(DIGEST_KEY) === undefined) {
      try {
        await qc.fetchQuery({
          queryKey: DIGEST_KEY,
          queryFn: ({ signal }) => readDigest(qc, signal),
        });
      } catch {
        // 讀不到（或 Dashboard 卸載、讀取被取消）：面板自己顯示讀不到與重試，這裡不另外說附加失敗
        return;
      }
    }
    try {
      const next = await readDigest(qc);
      qc.setQueryData<DigestResponse>(DIGEST_KEY, (prev) =>
        prev ? mergeDigest(prev, next) : next
      );
      setAppendFailed(false);
    } catch (err) {
      logger.warn("[Digest] 附加新項目失敗:", err);
      setAppendFailed(true);
    }
  }, [qc]);

  const wasFetchingRef = useRef(isFetchInProgress);
  useEffect(() => {
    const was = wasFetchingRef.current;
    wasFetchingRef.current = isFetchInProgress;
    if (was && !isFetchInProgress && query.data) void appendNew();
  }, [isFetchInProgress, appendNew, query.data]);

  // 讀背景偵測（useBackgroundStarSync）輪詢的同一份同步狀態（停用的觀察者，不另外發請求），跟基準比：
  // - HN 與新版本由另外的排程寫、不持有抓取的鎖：抓取結束那一刻它們還沒寫進去，上面的轉換接不到，
  //   情境訊號的寫入時間跟基準不同就附加。警報檢查也不持有抓取的鎖（抓取之後才跑），看最晚觸發的時間
  // - 收集器在另一個行程抓取、偵測，不會讓 fetch_in_progress 變 true：偵測出的早期訊號看偵測完成的時間
  // - 快照時間只在剛掛上時比，比到掛上之後第一次讀成功的同步狀態為止（含那一次）。在別頁時開始又結束的抓取，
  //   上面的轉換看不到（它只看得到掛著時的變化），要靠快照時間發現；而掛上當下快取裡的同步狀態可能還是離開前讀的，
  //   所以要比到掛上之後讀的那一份。之後不比：抓取逐筆寫快照，每次輪詢都會變；抓取的結果由抓取結束的轉換
  //   與偵測完成的時間接手
  const status = useQuery({
    queryKey: SYNC_STATUS_KEY,
    queryFn: ({ signal }) => getSyncStatus(signal),
    enabled: false,
    select: writtenAt,
  });
  const snapshotAt = status.data?.snapshotAt;
  const contextAt = status.data?.contextAt;
  const detectionAt = status.data?.detectionAt;
  const alertAt = status.data?.alertAt;
  // 失敗的讀取也會讓 isFetchedAfterMount 變 true，所以再看 isSuccess：不然掛上後第一次輪詢失敗時，比的還是離開前讀到的
  // 舊值，之後就不再比快照時間了
  const statusReadAfterMount = status.isFetchedAfterMount && status.isSuccess;
  const comparedRef = useRef(false);
  useEffect(() => {
    if (snapshotAt === undefined || !query.data) return;
    const base = digestBaseline(qc);
    const firstLook = !comparedRef.current;
    if (statusReadAfterMount) comparedRef.current = true;
    // 沒有基準（讀摘要時還不知道同步狀態）時都算不同：補一次
    const written =
      base?.contextAt !== contextAt ||
      base?.detectionAt !== detectionAt ||
      base?.alertAt !== alertAt;
    const fetchedWhileAway = firstLook && base?.snapshotAt !== snapshotAt;
    if (written || fetchedWhileAway) void appendNew();
  }, [
    snapshotAt,
    contextAt,
    detectionAt,
    alertAt,
    statusReadAfterMount,
    appendNew,
    query.data,
    qc,
  ]);

  return {
    digest: query.data,
    // 面板照 loadStatus 顯示：只看 isError 的話一重試 React Query 就把 error 清掉，說明與重試鈕在重試期間消失
    load: loadStatus(query),
    appendNew,
    appendFailed,
  };
}
