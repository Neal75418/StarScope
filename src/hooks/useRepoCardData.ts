/**
 * Repo 卡片資料取得（badges 與 signals），支援批次預載與個別取得。
 * 使用 React Query 管理快取與請求去重。
 */

import { useEffect } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { QueryClient, QueryKey } from "@tanstack/react-query";
import type { ContextBadge, EarlySignal } from "../api/client";
import { getContextBadges, getRepoSignals } from "../api/client";
import { lastLoadFailed, queryKeys, repoCardsInvalidatedAt } from "../lib/react-query";
import { nextRequestSeq } from "../utils/requestSeq";

interface UseRepoCardDataResult {
  badges: ContextBadge[];
  /**
   * 還沒讀到、也沒讀失敗：等批次、等回應或等連線恢復（停用與暫停時 isLoading 都是 false，不能看它）。
   * 讀不到的由清單上方的說明講（useRepoCardLoadProblems），卡片不另外說
   */
  badgesLoading: boolean;
  signals: EarlySignal[];
  /** signals 裡還沒確認的有幾個 */
  activeSignalCount: number;
}

interface PreloadedData {
  badges?: ContextBadge[];
  signals?: EarlySignal[];
  /** 父層送出這一批的先後（nextRequestSeq）：卡片只採用比快取裡那份晚送出的 */
  requestSeq: number;
}

/** 卡片查詢裡存的資料：連同讀到它的那次請求是第幾個送出的，兩個來源才比得出先後。 */
interface Sequenced<T> {
  items: T;
  requestSeq: number;
}

function pickItems<T>(data: Sequenced<T>): T {
  return data.items;
}

/**
 * 批次資料當初始值或寫進快取時的 dataUpdatedAt。比卡片查詢最後一次失效（invalidateTrackedRepos）還早送出的批次可能是寫入前讀的，
 * 記成 0＝過期，退路期間卡片才會自己重讀（見 repoCardsInvalidatedAt）；其餘照 React Query 預設用現在的時間。
 */
function batchUpdatedAt(client: QueryClient, requestSeq: number): number | undefined {
  return requestSeq < repoCardsInvalidatedAt(client) ? 0 : undefined;
}

/** 快取裡那份是同一次或比較晚送出的請求讀到的，就回傳它：先送出的晚回來不能蓋掉它。 */
function heldByLaterRequest<T>(
  client: QueryClient,
  key: QueryKey,
  requestSeq: number
): Sequenced<T> | undefined {
  const current = client.getQueryData<Sequenced<T>>(key);
  return current !== undefined && current.requestSeq >= requestSeq ? current : undefined;
}

/**
 * 單一 repo 卡片的 context badges 與 early signals。
 *
 * deferToBatch 由擁有批次載入的父層設為 true，批次負責期間卡片不自己發請求：批次有 150ms debounce，
 * 個別請求會搶先跑掉，實測 200 個 repo 的 Grid 檢視因此發出 348 個請求（正確值是 8 個）。
 * 批次端點對沒有資料的 repo 也回空陣列，批次到貨後 preloaded 必有值，用不到個別請求。
 *
 * 批次失敗時父層把它設回 false，卡片改走自己讀。這條退路不看手上有沒有批次資料：父層留著失敗前那批，
 * 有資料就不讀的話，那些卡片會停在失敗前的值，追蹤清單重讀時的失效對它們也沒效。
 *
 * 代價是退路期間每張掛著的卡片各讀一次 badges 與 signals：
 * - 每次 invalidateTrackedRepos（不管資料新不新鮮，包括讓批次恢復的那一次）
 * - 切進退路、重新連上 sidecar、新掛上時，資料已過期的那些
 * 格狀檢視沒有虛擬化，等於清單上的全部卡片；列表檢視只有畫面附近那幾列。這些請求也失敗時，每個還會再重試。
 *
 * 批次與卡片自己的請求都可能先送出的晚回來：寫進快取前比送出的先後，只留晚送出的。
 * initialData 只在快取還沒有資料時才寫，不必比。
 */
export function useRepoCardData(
  repoId: number,
  preloaded?: PreloadedData,
  deferToBatch = false
): UseRepoCardDataResult {
  const queryClient = useQueryClient();
  const badgesKey = queryKeys.repoCard.badges(repoId);
  const signalsKey = queryKeys.repoCard.signals(repoId);

  // 若有預載資料，用 initialData 讓 React Query 立即顯示，但仍可被 refetch 覆蓋
  const badgesQuery = useQuery<Sequenced<ContextBadge[]>, Error, ContextBadge[]>({
    queryKey: badgesKey,
    queryFn: async () => {
      const requestSeq = nextRequestSeq();
      const response = await getContextBadges(repoId);
      return (
        heldByLaterRequest<ContextBadge[]>(queryClient, badgesKey, requestSeq) ?? {
          items: response.badges,
          requestSeq,
        }
      );
    },
    initialData: () =>
      preloaded?.badges === undefined
        ? undefined
        : { items: preloaded.badges, requestSeq: preloaded.requestSeq },
    initialDataUpdatedAt: () =>
      preloaded === undefined ? undefined : batchUpdatedAt(queryClient, preloaded.requestSeq),
    select: pickItems,
    enabled: !deferToBatch,
  });

  const signalsQuery = useQuery<Sequenced<EarlySignal[]>, Error, EarlySignal[]>({
    queryKey: signalsKey,
    queryFn: async () => {
      const requestSeq = nextRequestSeq();
      const response = await getRepoSignals(repoId);
      return (
        heldByLaterRequest<EarlySignal[]>(queryClient, signalsKey, requestSeq) ?? {
          items: response.signals,
          requestSeq,
        }
      );
    },
    initialData: () =>
      preloaded?.signals === undefined
        ? undefined
        : { items: preloaded.signals, requestSeq: preloaded.requestSeq },
    initialDataUpdatedAt: () =>
      preloaded === undefined ? undefined : batchUpdatedAt(queryClient, preloaded.requestSeq),
    select: pickItems,
    enabled: !deferToBatch,
  });

  // initialData 只在查詢還沒有資料時生效：父層之後換來的一批（追蹤清單重讀後重抓的、離開再回來時重抓的）
  // 要自己寫進去，否則卡片一直顯示第一次讀到的。寫入會清掉失效標記，所以跟 initialData 一樣看這批是不是失效前送出的
  const preloadedBadges = preloaded?.badges;
  const preloadedSignals = preloaded?.signals;
  const preloadedSeq = preloaded?.requestSeq;
  useEffect(() => {
    if (preloadedBadges === undefined || preloadedSeq === undefined) return;
    const key = queryKeys.repoCard.badges(repoId);
    if (heldByLaterRequest(queryClient, key, preloadedSeq) !== undefined) return;
    queryClient.setQueryData<Sequenced<ContextBadge[]>>(
      key,
      { items: preloadedBadges, requestSeq: preloadedSeq },
      { updatedAt: batchUpdatedAt(queryClient, preloadedSeq) }
    );
  }, [queryClient, repoId, preloadedBadges, preloadedSeq]);
  useEffect(() => {
    if (preloadedSignals === undefined || preloadedSeq === undefined) return;
    const key = queryKeys.repoCard.signals(repoId);
    if (heldByLaterRequest(queryClient, key, preloadedSeq) !== undefined) return;
    queryClient.setQueryData<Sequenced<EarlySignal[]>>(
      key,
      { items: preloadedSignals, requestSeq: preloadedSeq },
      { updatedAt: batchUpdatedAt(queryClient, preloadedSeq) }
    );
  }, [queryClient, repoId, preloadedSignals, preloadedSeq]);

  const badges = badgesQuery.data ?? [];
  const signals = signalsQuery.data ?? [];

  const activeSignalCount = signals.filter((s) => !s.acknowledged).length;

  return {
    badges,
    badgesLoading: badgesQuery.data === undefined && !lastLoadFailed(badgesQuery),
    signals,
    activeSignalCount,
  };
}
