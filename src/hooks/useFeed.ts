/**
 * For You feed 資料 Hook。
 * 有興趣、今日 feed 卻是空的、這一天還沒產生過（也不是每個興趣都被 GitHub 拒收）時自動觸發一次產生
 * （處理「app 在排程時間未開機」的情境）。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { generateFeed, getFeed, getFeedStats, sendFeedFeedback } from "../api/client";
import { useSidecarPhase } from "../api/sidecarConnection";
import { ApiError } from "../api/types";
import type { FeedFeedbackAction } from "../api/types";
import { ERROR_CODES } from "../constants/errorCodes";
import { keepRefetchingAfterTimeout, loadStatus, queryKeys } from "../lib/react-query";
import { isEngineUnreachable, isRequestTimeout } from "../utils/writeFailure";

/** 產生今日推薦的 mutation：固定 key，重新掛載也看得到前一次掛載送出、還在跑的那一個 */
const GENERATE_FEED_KEY = ["feed", "generate"] as const;

/**
 * 後端記下今天每個興趣都被 GitHub 拒收時給畫面的原因：跟產生被拒收時後端回的同一種，說明與不給重試鈕走同一條路
 */
const REJECTED_TODAY = {
  error: new ApiError(
    400,
    "every interest was already rejected today",
    ERROR_CODES.INTERESTS_REJECTED
  ),
};

export function useFeed() {
  const queryClient = useQueryClient();
  // 最近一次產生失敗的原因，成功才清掉：重試一開始 mutation 的 error 就被清掉，重試中說明與按鈕要留著
  const [generateFailure, setGenerateFailure] = useState<{ error: unknown } | null>(null);

  const query = useQuery({
    queryKey: queryKeys.feed.today(),
    queryFn: ({ signal }) => getFeed(signal),
  });

  const generateMutation = useMutation({
    mutationKey: GENERATE_FEED_KEY,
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
    onError: (error) => {
      setGenerateFailure({ error });
      // 每個興趣都被 GitHub 拒收：後端記下了，重讀今日推薦才會知道（快取 5 分鐘內算新鮮），切走再回來時才不會又送一次
      if (error instanceof ApiError && error.code === ERROR_CODES.INTERESTS_REJECTED) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.feed.today() });
      }
    },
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
  // 後端記下這一天用目前的興趣與排除字詞產生過、每個興趣都搜過（一筆都沒寫也算）：今天不再產生，
  // 明天的排程、或改了興趣與排除字詞才再找
  const generated = query.data?.generated ?? false;
  // 後端記下這一天用目前的興趣與排除字詞搜過、每個興趣都被 GitHub 拒收：再產生也是同一個結果，直接說到設定頁改興趣
  const interestsRejected = query.data?.interests_rejected ?? false;
  const isEmpty = query.data !== undefined && query.data.items.length === 0;
  // 正在重讀（例如在設定頁改了興趣之後回來，快取裡是舊的）：有沒有興趣、今天產生過沒都可能已經變了，空的時等讀回來
  // 再決定要不要產生、怎麼說。含斷線暫停的重讀（fetchStatus 是 paused）
  const rereading = query.fetchStatus !== "idle";
  // 也要這次掛載裡這一天還沒產生過：同一次掛載裡每一天各產生一次——探索頁開著跨過午夜時，讀到的是新一天空的 feed。
  // 「產生過」看 mutation 最近一次的參數（失敗、成功都留著），不另外記：同一天失敗之後靠重試鈕，
  // 或下面「資料引擎重新連上」時再產生。也看後端回的日期：快取裡是前一天的空推薦時，送出時記的是前一天，
  // 後端產生的是今天，重讀回來的今天也是空的話不能再產生一次（那一次失敗的話沒有日期可看，會再送一次今天的）
  const needsGenerate =
    isEmpty &&
    !rereading &&
    hasInterests &&
    !generated &&
    !interestsRejected &&
    feedDate !== null &&
    generateMutation.variables !== feedDate &&
    generateMutation.data?.feed_date !== feedDate;

  // 不管是哪一次掛載送出的，產生還在跑就算進行中、不再送：產生中切到別頁再回來，新的掛載看到今日推薦還是空的
  const generatingAnywhere = useIsMutating({ mutationKey: GENERATE_FEED_KEY }) > 0;
  const { mutate: sendGenerate } = generateMutation;
  const triggerGenerate = useCallback(() => {
    // 送出前同步問 mutation cache：StrictMode 把 effect 連跑兩次、重試連按兩下時，畫面上的狀態還是送出前的，
    // useIsMutating 也要等通知才更新
    if (feedDate === null || queryClient.isMutating({ mutationKey: GENERATE_FEED_KEY }) > 0) return;
    sendGenerate(feedDate);
  }, [feedDate, sendGenerate, queryClient]);

  // 依賴 generatingAnywhere：別的掛載送的那一個做完時要重新判斷（失敗的話這次掛載還沒產生過，照樣產生一次；
  // 成功的話它重讀回來的今日推薦已經不需要）。還在跑的由 triggerGenerate 擋
  useEffect(() => {
    if (needsGenerate) triggerGenerate();
  }, [needsGenerate, generatingAnywhere, triggerGenerate]);

  // 產生因為連不上資料引擎而失敗時，資料引擎重新連上就再產生一次（查詢會自己暫停、接著讀，產生是 mutation，不會）。
  // 只認「從不是 up 變成 up」：請求連不上之後要再探測落空才判成 down，失敗當下多半還是 up，認狀態的話那段時間會一直重送。
  // 重試還在跑時不再送：失敗的原因要等它回來才更新。已經知道今天每個興趣都被拒收時也不送
  const phase = useSidecarPhase();
  const lastPhase = useRef(phase);
  useEffect(() => {
    const cameBack = phase === "up" && lastPhase.current !== "up";
    lastPhase.current = phase;
    if (
      cameBack &&
      !generateMutation.isPending &&
      !interestsRejected &&
      generateFailure !== null &&
      isEngineUnreachable(generateFailure.error)
    ) {
      triggerGenerate();
    }
  }, [phase, generateFailure, generateMutation.isPending, interestsRejected, triggerGenerate]);

  return {
    items: query.data?.items ?? [],
    feedDate,
    /** 有沒有設定興趣：今日 feed 是空的時，決定要說去新增興趣，還是今天沒有新的推薦 */
    hasInterests,
    /** 今日 feed 的讀取狀態（見 loadStatus） */
    load: loadStatus(query),
    /** 今日 feed 是空的、正在重讀：先不說空，有沒有興趣、今天產生過沒要等讀回來才知道 */
    rereadingEmpty: isEmpty && rereading,
    /**
     * 今日 feed 是空的時自動產生：進行中、最近一次失敗的原因、重試。
     * 產生失敗時讀取本身是成功的（空清單），只看讀取的話會把 API 失敗誤報成「還沒設定興趣」
     */
    generate: {
      // 進行中也包含：讀到空清單、這一天還沒產生過（上面的 effect 馬上會產生）、產生完在等今日 feed 重讀回來、
      // 別的掛載送的還在跑。這幾段算進來，畫面才不會先閃一下空的說明
      inProgress: generateMutation.isPending || generatingAnywhere || needsGenerate,
      // 今天每個興趣都被拒收時說這個，不說這次掛載裡別的失敗：它才說得出怎麼處理。正在重讀時不照快取說
      // （可能剛在設定頁改了興趣）
      failure: interestsRejected && !rereading ? REJECTED_TODAY : generateFailure,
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
