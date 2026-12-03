/**
 * 興趣清單與黑名單管理 Hook。
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  addExclusion,
  createInterest,
  deleteInterest,
  getExclusions,
  getInterests,
  removeExclusion,
} from "../api/client";
import type { FeedResponse, InterestCreate, InterestListResponse } from "../api/types";
import { keepRefetchingAfterTimeout, loadStatus, queryKeys } from "../lib/react-query";
import { isRequestTimeout } from "../utils/writeFailure";

export function useInterests() {
  const queryClient = useQueryClient();
  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.interests.all });
  };
  // 有沒有興趣也決定探索頁要不要產生今日推薦、空的時怎麼說（GET /feed 的 has_interests）。快取 5 分鐘內算新鮮：
  // 不讓它重讀的話，剛加了第一個興趣、回到探索頁還是說去新增興趣，也不產生。排除字詞不影響這件事
  const invalidateWithFeed = () => {
    invalidate();
    void queryClient.invalidateQueries({ queryKey: queryKeys.feed.today() });
  };
  // 有沒有興趣先記在今日推薦的快取裡，回探索頁時重讀回來之前，不會照舊的值先說去新增興趣、或先送一次產生。
  // 要在失效之前記：setQueryData 會把它當成剛讀到的（清掉失效、5 分鐘內算新鮮），反過來就不會重讀
  const rememberHasInterests = (hasInterests: boolean) => {
    queryClient.setQueryData<FeedResponse>(queryKeys.feed.today(), (old) =>
      old ? { ...old, has_interests: hasInterests } : old
    );
  };
  // 失敗也重讀：409／404 代表清單在別處變了；逾時時伺服器可能晚一點才做完，接下來一陣子定期重讀
  const rereadAfterFailure = (reread: () => void) => (err: unknown) => {
    reread();
    if (isRequestTimeout(err)) keepRefetchingAfterTimeout(reread);
  };

  const interestsQuery = useQuery({
    queryKey: queryKeys.interests.list(),
    queryFn: ({ signal }) => getInterests(signal),
  });

  const exclusionsQuery = useQuery({
    queryKey: queryKeys.interests.exclusions(),
    queryFn: ({ signal }) => getExclusions(signal),
  });

  const createMutation = useMutation({
    mutationFn: (input: InterestCreate) => createInterest(input),
    onSuccess: () => {
      rememberHasInterests(true);
      invalidateWithFeed();
    },
    onError: rereadAfterFailure(invalidateWithFeed),
  });
  const removeMutation = useMutation({
    mutationFn: (id: number) => deleteInterest(id),
    onSuccess: (_data, id) => {
      // 清單還沒讀到時不猜，交給重讀
      const remaining = queryClient
        .getQueryData<InterestListResponse>(queryKeys.interests.list())
        ?.interests.filter((interest) => interest.id !== id);
      if (remaining?.length === 0) rememberHasInterests(false);
      invalidateWithFeed();
    },
    onError: rereadAfterFailure(invalidateWithFeed),
  });
  const addExcludeMutation = useMutation({
    mutationFn: (term: string) => addExclusion(term),
    onSuccess: invalidate,
    onError: rereadAfterFailure(invalidate),
  });
  const removeExcludeMutation = useMutation({
    mutationFn: (id: number) => removeExclusion(id),
    onSuccess: invalidate,
    onError: rereadAfterFailure(invalidate),
  });

  return {
    interests: interestsQuery.data?.interests ?? [],
    exclusions: exclusionsQuery.data?.exclusions ?? [],
    interestsLoad: loadStatus(interestsQuery),
    exclusionsLoad: loadStatus(exclusionsQuery),
    // create/remove 回傳 Promise（mutateAsync）：呼叫端可用 try/catch 依實際結果決定 toast，
    // 避免 fire-and-forget 導致失敗時仍顯示成功訊息。
    create: (input: InterestCreate) => createMutation.mutateAsync(input),
    remove: (id: number) => removeMutation.mutateAsync(id),
    addExclude: (term: string) => addExcludeMutation.mutateAsync(term),
    removeExclude: (id: number) => removeExcludeMutation.mutateAsync(id),
  };
}
