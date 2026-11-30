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
  // 失敗也重讀：409／404 代表清單在別處變了；逾時時伺服器可能晚一點才做完，接下來一陣子定期重讀
  const rereadAfterFailure = (err: unknown) => {
    invalidate();
    if (isRequestTimeout(err)) keepRefetchingAfterTimeout(invalidate);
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
    onSuccess: invalidate,
    onError: rereadAfterFailure,
  });
  const removeMutation = useMutation({
    mutationFn: (id: number) => deleteInterest(id),
    onSuccess: invalidate,
    onError: rereadAfterFailure,
  });
  const addExcludeMutation = useMutation({
    mutationFn: (term: string) => addExclusion(term),
    onSuccess: invalidate,
    onError: rereadAfterFailure,
  });
  const removeExcludeMutation = useMutation({
    mutationFn: (id: number) => removeExclusion(id),
    onSuccess: invalidate,
    onError: rereadAfterFailure,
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
