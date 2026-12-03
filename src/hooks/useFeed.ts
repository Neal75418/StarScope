/**
 * For You feed 資料 Hook。
 * 有興趣、今日 feed 卻是空的時自動觸發一次產生（處理「app 在排程時間未開機」的情境）。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { generateFeed, getFeed, getFeedStats, sendFeedFeedback } from "../api/client";
import { useSidecarPhase } from "../api/sidecarConnection";
import type { FeedFeedbackAction } from "../api/types";
import { keepRefetchingAfterTimeout, loadStatus, queryKeys } from "../lib/react-query";
import { isEngineUnreachable, isRequestTimeout } from "../utils/writeFailure";

export function useFeed() {
  const queryClient = useQueryClient();
  // 最近一次產生失敗的原因，成功才清掉：重試一開始 mutation 的 error 就被清掉，重試中說明與按鈕要留著
  const [generateFailure, setGenerateFailure] = useState<{ error: unknown } | null>(null);

  const query = useQuery({
    queryKey: queryKeys.feed.today(),
    queryFn: ({ signal }) => getFeed(signal),
  });

  const generateMutation = useMutation({
    // 參數是要產生的那一天（後端自己用當天），只用來記「這一天產生過了」：見下面的 needsGenerate
    mutationFn: (_forDate: string) => generateFeed(),
    onSuccess: () => {
      setGenerateFailure(null);
      // stats 也要失效：這個操作同時改動 shown（它的重讀不等）。等今日 feed 重讀回來才算產生完，中間不會先顯示
      // 空的說明。用 refetch 不用 invalidate：斷線時 invalidate 碰到暫停的查詢會直接 resolve，refetch 會等到
      // 連上讀完；重讀失敗時照樣 resolve，由讀取狀態說讀不到
      void queryClient.invalidateQueries({ queryKey: queryKeys.feed.stats() });
      return query.refetch();
    },
    onError: (error) => setGenerateFailure({ error }),
  });

  const rereadFeed = useCallback(() => {
    // feed.all 而非 today：這個操作同時改動 stats（shown/opened/starred）
    void queryClient.invalidateQueries({ queryKey: queryKeys.feed.all });
  }, [queryClient]);

  const feedbackMutation = useMutation({
    mutationFn: ({ itemId, action }: { itemId: number; action: FeedFeedbackAction }) =>
      sendFeedFeedback(itemId, action),
    onSuccess: rereadFeed,
    // 失敗也重讀：卡片照伺服器的樣子（沒標上「不感興趣」就還在）；逾時時伺服器可能晚一點才做完，接下來一陣子定期重讀
    onError: (error) => {
      rereadFeed();
      if (isRequestTimeout(error)) keepRefetchingAfterTimeout(rereadFeed);
    },
  });

  // 成效摘要。獨立查詢而非併進 /feed：它涵蓋 30 天，而 feed 只是今天一批；
  // 綁在一起會讓「今天沒有 feed」連帶讓歷史統計消失，那正是最該看到它的時候。
  const statsQuery = useQuery({
    queryKey: queryKeys.feed.stats(),
    queryFn: ({ signal }) => getFeedStats(30, signal),
  });

  const feedDate = query.data?.feed_date ?? null;
  // 沒有興趣時不產生：只會回 0，還會計入本機的限流（一分鐘切換幾次就變成「操作太頻繁」），空的時說去新增興趣
  const hasInterests = query.data?.has_interests ?? false;
  const isEmpty = query.data !== undefined && query.data.items.length === 0;
  // 這次掛載裡這一天還沒產生過：同一次掛載裡每一天各產生一次——探索頁開著跨過午夜時，讀到的是新一天空的 feed。
  // 「產生過」看 mutation 最近一次的參數（失敗、成功都留著），不另外記：同一天失敗之後靠重試鈕，
  // 或下面「資料引擎重新連上」時再產生。也看後端回的日期：快取裡是前一天的空推薦時，送出時記的是前一天，
  // 後端產生的是今天，重讀回來的今天也是空的話不能再產生一次（那一次失敗的話沒有日期可看，會再送一次今天的）
  const needsGenerate =
    isEmpty &&
    hasInterests &&
    feedDate !== null &&
    generateMutation.variables !== feedDate &&
    generateMutation.data?.feed_date !== feedDate;

  // 送出當下就記下這一天：StrictMode 會把 effect 連跑兩次，那時第二次看到的 needsGenerate 還是送出前的值
  const requestedFor = useRef<string | null>(null);
  const triggerGenerate = useCallback(() => {
    if (feedDate === null) return;
    requestedFor.current = feedDate;
    generateMutation.mutate(feedDate);
  }, [feedDate, generateMutation]);

  useEffect(() => {
    if (needsGenerate && requestedFor.current !== feedDate && !generateMutation.isPending) {
      triggerGenerate();
    }
  }, [needsGenerate, feedDate, generateMutation.isPending, triggerGenerate]);

  // 產生因為連不上資料引擎而失敗時，資料引擎重新連上就再產生一次（查詢會自己暫停、接著讀，產生是 mutation，不會）。
  // 只認「從不是 up 變成 up」：請求連不上之後要再探測落空才判成 down，失敗當下多半還是 up，認狀態的話那段時間會一直重送。
  // 重試還在跑時不再送：失敗的原因要等它回來才更新
  const phase = useSidecarPhase();
  const lastPhase = useRef(phase);
  useEffect(() => {
    const cameBack = phase === "up" && lastPhase.current !== "up";
    lastPhase.current = phase;
    if (
      cameBack &&
      !generateMutation.isPending &&
      generateFailure !== null &&
      isEngineUnreachable(generateFailure.error)
    ) {
      triggerGenerate();
    }
  }, [phase, generateFailure, generateMutation.isPending, triggerGenerate]);

  return {
    items: query.data?.items ?? [],
    feedDate,
    /** 有沒有設定興趣：今日 feed 是空的時，決定要說去新增興趣，還是今天沒有新的推薦 */
    hasInterests,
    /** 今日 feed 的讀取狀態（見 loadStatus） */
    load: loadStatus(query),
    /**
     * 今日 feed 是空的時自動產生：進行中、最近一次失敗的原因、重試。
     * 產生失敗時讀取本身是成功的（空清單），只看讀取的話會把 API 失敗誤報成「還沒設定興趣」
     */
    generate: {
      // 進行中也包含：讀到空清單、這一天還沒產生過（上面的 effect 馬上會產生）、產生完在等今日 feed 重讀回來。
      // 這兩段算進來，畫面才不會先閃一下空的說明
      inProgress: generateMutation.isPending || needsGenerate,
      failure: generateFailure,
      retry: triggerGenerate,
    },
    /** 近 30 天成效；還沒載到時為 null（不要用 0 佔位，那會被讀成真的是 0）*/
    stats: statsQuery.data ?? null,
    /** 近 30 天成效的讀取狀態：讀不到時說並給重試，重讀失敗時數字留著、另外說沒有更新成功 */
    statsLoad: loadStatus(statsQuery),
    /**
     * 送出回饋；沒送成時呼叫 onError（說明由畫面決定：不感興趣與加入的後果不同）。
     * 用 mutateAsync 而不是 mutate 的 onError：後者只通知最近一次送出、且畫面還在時，前一筆還沒回來就按下一筆，前一筆的失敗就沒人說
     */
    feedback: (itemId: number, action: FeedFeedbackAction, onError?: (error: unknown) => void) => {
      feedbackMutation.mutateAsync({ itemId, action }).catch((error: unknown) => onError?.(error));
    },
  };
}
