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
import type { InterestCreate } from "../api/types";
import { keepRefetchingAfterTimeout, loadStatus, queryKeys } from "../lib/react-query";
import { isRequestTimeout } from "../utils/writeFailure";

export function useInterests() {
  const queryClient = useQueryClient();
  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.interests.all });
  };
  // 有沒有興趣、這一天用目前的興趣與排除字詞產生過沒、是不是每個都被 GitHub 拒收，決定探索頁要不要產生今日推薦、
  // 空的時怎麼說（GET /feed 的 has_interests、generated、interests_rejected）。快取 5 分鐘內算新鮮：不讓它重讀的話，
  // 剛加了第一個興趣、回到探索頁還是說去新增興趣，也不產生。重讀回來之前探索頁不照快取裡的舊值下結論（見 useFeed）
  const invalidateWithFeed = () => {
    invalidate();
    void queryClient.invalidateQueries({ queryKey: queryKeys.feed.today() });
  };
  // 失敗也重讀：409／404 時清單可能在別處變了；逾時時伺服器可能晚一點才做完，接下來一陣子定期重讀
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
    onSuccess: invalidateWithFeed,
    onError: rereadAfterFailure(invalidateWithFeed),
  });
  const removeMutation = useMutation({
    mutationFn: (id: number) => deleteInterest(id),
    onSuccess: invalidateWithFeed,
    onError: rereadAfterFailure(invalidateWithFeed),
  });
  const addExcludeMutation = useMutation({
    mutationFn: (term: string) => addExclusion(term),
    onSuccess: invalidateWithFeed,
    onError: rereadAfterFailure(invalidateWithFeed),
  });
  const removeExcludeMutation = useMutation({
    mutationFn: (id: number) => removeExclusion(id),
    onSuccess: invalidateWithFeed,
    onError: rereadAfterFailure(invalidateWithFeed),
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
