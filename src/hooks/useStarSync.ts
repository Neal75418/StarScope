/**
 * Star 同步：讀狀態 + 手動觸發。
 *
 * 不在這裡自動觸發：sidecar 啟動時已經同步過一次（見 main.py 的 lifespan），
 * 前端再自動打一次只會拿到 already_running。這顆按鈕是給「剛在 github.com 上
 * 改了 star、不想關掉 app」的情況用的。
 */
import { useEffect, useLayoutEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { getSyncStatus, resolveLocalOnly, syncStars } from "../api/client";
import type { ResolveResult } from "../api/client";
import { RESOLVE_LOCAL_ONLY_CHUNK } from "../constants/api";
import { DATA_RESET_EVENT, GITHUB_CONNECTION_CHANGED_EVENT } from "../constants/events";
import {
  invalidateTrackedRepos,
  keepRefetchingAfterTimeout,
  loadStatus,
  queryKeys,
  resetUnlessRunning,
} from "../lib/react-query";
import { isRequestTimeout } from "../utils/writeFailure";
import { useInstanceMutationKey } from "./useInstanceMutationKey";

const SYNC_KEY = ["starSync", "sync"] as const;
const RESOLVE_KEY = ["starSync", "resolve"] as const;

/** 最近一次失敗是哪一個動作：同步，或首次同步待決清單的加星／封存 */
export interface StarSyncFailure {
  kind: "sync" | "star" | "archive";
  error: unknown;
}

export function useStarSync() {
  const queryClient = useQueryClient();

  const statusQuery = useQuery({
    queryKey: queryKeys.repos.syncStatus(),
    queryFn: ({ signal }) => getSyncStatus(signal),
  });

  const syncKey = useInstanceMutationKey(SYNC_KEY);
  const resolveKey = useInstanceMutationKey(RESOLVE_KEY);

  // 失敗也重讀：同步與清單動作都可能做了一部分；逾時時伺服器可能晚一點才做完，接下來一陣子定期重讀
  const rereadAfterFailure = (err: unknown) => {
    invalidateTrackedRepos(queryClient);
    if (isRequestTimeout(err))
      keepRefetchingAfterTimeout(() => invalidateTrackedRepos(queryClient));
  };

  const mutation = useMutation({
    mutationKey: syncKey,
    // 帶著按下去時讀到的上次同步時間（還沒讀到狀態時是 undefined）：逾時之後比對用，見下面的 syncDone
    mutationFn: (_lastSyncAtWhenPressed: string | null | undefined) => syncStars(),
    onSuccess: () => {
      // 同步會新增、封存與復原 repo，追蹤清單與封存清單都要重取（repos.all 前綴一次涵蓋，
      // 避免日後新增查詢時漏掉），綁在封存 repo 上的警報規則也跟著消失或回來
      invalidateTrackedRepos(queryClient);
    },
    onError: rereadAfterFailure,
  });

  // 分批處理時已經做完那幾批的結果。某一批失敗時 mutation 沒有 data：前面幾批回報的「GitHub 上找不到」「改了名」
  // 那幾筆還留在清單上，說明要從這裡拿，不然跟著消失
  const [doneSoFar, setDoneSoFar] = useState<ResolveResult | null>(null);

  // 首次同步列出的待決 repo：清單存在後端、由同步狀態讀，處理完重讀狀態就從清單消失
  const resolve = useMutation({
    mutationKey: resolveKey,
    mutationFn: ({ action, fullNames }: { action: "star" | "archive"; fullNames: string[] }) => {
      setDoneSoFar(null);
      return resolveInChunks(action, fullNames, setDoneSoFar);
    },
    onSuccess: () => {
      // 清單動作做完，上一次同步的計數就過期了（例如封存數）；同步還在跑就不動（見 resetUnlessRunning）
      resetUnlessRunning(queryClient, syncKey, mutation.reset);
      invalidateTrackedRepos(queryClient);
    },
    onError: rereadAfterFailure,
  });

  // 重設資料之後，上一次同步的計數、清單動作的結果講的是已經刪掉的 repo；連結或斷開 GitHub 之後，講的是上一個帳號
  // （例如「請先連結」）：一併清掉。這兩個結果存在 mutation 裡、不在查詢快取，重設時清快取碰不到（清單在同步狀態裡，
  // 由重讀狀態處理）；還在跑的不動（見 resetUnlessRunning）
  const resetSync = mutation.reset;
  const resetResolve = resolve.reset;
  useEffect(() => {
    const handler = () => {
      resetUnlessRunning(queryClient, syncKey, resetSync);
      resetUnlessRunning(queryClient, resolveKey, resetResolve);
    };
    window.addEventListener(DATA_RESET_EVENT, handler);
    window.addEventListener(GITHUB_CONNECTION_CHANGED_EVENT, handler);
    return () => {
      window.removeEventListener(DATA_RESET_EVENT, handler);
      window.removeEventListener(GITHUB_CONNECTION_CHANGED_EVENT, handler);
    };
  }, [queryClient, syncKey, resolveKey, resetSync, resetResolve]);

  // 逾時之後重讀，確認伺服器後來做完了：「不確定有沒有做完」清掉。在畫上去之前清；清掉之後狀態再變也不會又冒出來。
  // 同步：有上次同步時間、而且跟按下去時不一樣（背景同步做完也算，畫面上已經是同步後的樣子）。按下去時還沒讀到狀態、
  // 首次同步列出了待決清單時（清單處理完才寫時間）確認不了，照舊；時間變成沒有是後端刪了同步紀錄（檢查 GitHub 連線拿到 401；
  // 換了帳號、或從舊版升級後的首次同步列出待決清單時也會清掉），不是同步做完。清單動作：記上了首次同步完成。待決清單只在首次同步時有（那時沒有上次同步時間），畫面送出的是整份，
  // 清單處理到空了後端才記上（處理清單時，或之後的同步沒有再列出待決的：沒有了，或 starred 清單被截斷而不列）；
  // 同步紀錄被刪時清單也會變空，但不會記上。
  // GitHub 上找不到、改了名的會留在清單上，分批時後面幾批沒送的也還在，這些都記不上，照舊說不確定
  const status = statusQuery.data;
  const syncDone =
    isRequestTimeout(mutation.error) &&
    mutation.variables !== undefined &&
    status !== undefined &&
    status.last_sync_at !== null &&
    status.last_sync_at !== mutation.variables;
  const resolveDone =
    isRequestTimeout(resolve.error) && status !== undefined && status.last_sync_at !== null;
  useLayoutEffect(() => {
    if (syncDone) resetSync();
  }, [syncDone, resetSync]);
  useLayoutEffect(() => {
    if (!resolveDone) return;
    resetResolve();
    // 跟直接做完一樣（見 onSuccess）：上一次同步的計數過期了。同步的錯誤一定比這次舊：送出同步時會先清掉清單動作的錯誤，
    // 另一個還在跑時兩邊的按鈕按了都不送
    resetUnlessRunning(queryClient, syncKey, resetSync);
  }, [resolveDone, resetResolve, queryClient, syncKey, resetSync]);

  return {
    status: status ?? null,
    statusLoad: loadStatus(statusQuery),
    // 同步或清單動作現在有沒有在跑（同一把鎖，按鈕按了要不要送）：要問 mutation cache，不看渲染當下的
    // isSyncing／isResolving（React Query 以 setTimeout(0) 才通知畫面，連按兩下時第二下還看不到第一下）
    isBusyNow: () =>
      queryClient.isMutating({ mutationKey: [...syncKey] }) +
        queryClient.isMutating({ mutationKey: [...resolveKey] }) >
      0,
    resolve: (action: "star" | "archive", fullNames: string[]) =>
      resolve.mutateAsync({ action, fullNames }),
    isResolving: resolve.isPending,
    // 最近一次清單動作沒處理到的（GitHub 上找不到、名稱變了）：畫面說明為什麼還留在清單上
    // 中途某一批失敗時是已經做完的那幾批
    lastResolve: resolve.data ?? (resolve.isError ? doneSoFar : null),
    sync: () => {
      // 重新同步時丟掉清單動作的舊錯誤（共用同一個錯誤區）
      resetUnlessRunning(queryClient, resolveKey, resolve.reset);
      return mutation.mutateAsync(status?.last_sync_at);
    },
    isSyncing: mutation.isPending,
    lastResult: mutation.data ?? null,
    // 處理「只在本機」清單的動作失敗也要說：畫面上共用同一個錯誤區，否則按了沒反應。帶著是哪個動作，說法才分得開。
    // 兩個都失敗時說較晚送出的那個：同步失敗之後清單照樣在（從同步狀態讀），接著處理清單也失敗時，要說的是清單
    failure: (mutation.error != null &&
    (resolve.error == null || mutation.submittedAt > resolve.submittedAt)
      ? { kind: "sync", error: mutation.error }
      : resolve.error != null
        ? { kind: resolve.variables?.action ?? "star", error: resolve.error }
        : null) satisfies StarSyncFailure | null as StarSyncFailure | null,
  };
}

/**
 * 一批最多 RESOLVE_LOCAL_ONLY_CHUNK 筆、一批做完才送下一批（理由見那個常數），結果合起來。
 * 中途某一批失敗就停：前面幾批已經做完（處理掉的已經從清單拿掉），失敗時重讀狀態就看得到剩下的。
 * 每做完一批就把到目前為止的結果交給 onChunkDone：失敗時呼叫端拿得到前面幾批的結果
 */
async function resolveInChunks(
  action: "star" | "archive",
  fullNames: string[],
  onChunkDone: (soFar: ResolveResult) => void
): Promise<ResolveResult> {
  const total: ResolveResult = { handled: 0, not_found: [], not_on_github: [] };
  for (let start = 0; start < fullNames.length; start += RESOLVE_LOCAL_ONLY_CHUNK) {
    const part = await resolveLocalOnly(
      action,
      fullNames.slice(start, start + RESOLVE_LOCAL_ONLY_CHUNK)
    );
    total.handled += part.handled;
    total.not_found.push(...part.not_found);
    total.not_on_github.push(...part.not_on_github);
    onChunkDone({
      ...total,
      not_found: [...total.not_found],
      not_on_github: [...total.not_on_github],
    });
  }
  return total;
}
