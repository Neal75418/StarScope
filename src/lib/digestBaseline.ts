/**
 * 「自上次以來」的基準：讀到畫面上這份摘要時的同步狀態。Dashboard 的 useDigest 與啟動頁的預抓
 * （useStartupPage）都經由 readDigest 讀摘要。跟 hook 分開放：啟動頁在主程式裡，Dashboard 是另外載入的，
 * 只為了讀摘要 import useDigest 的話，整個 hook 會被打包進主程式。
 */
import type { QueryClient } from "@tanstack/react-query";
import { getDigest } from "../api/client";
import type { DigestResponse, SyncStatus } from "../api/client";
import { queryKeys } from "./react-query";

const SYNC_STATUS_KEY = queryKeys.repos.syncStatus();

/** 同步狀態裡跟摘要項目有關的寫入時間：快照（抓取）、情境訊號（HN、新版本）、早期訊號偵測、警報 */
export interface WrittenAt {
  snapshotAt: string | null;
  contextAt: string | null;
  detectionAt: string | null;
  alertAt: string | null;
}

/** 從同步狀態取出跟摘要項目有關的那幾個寫入時間 */
export function writtenAt(status: SyncStatus): WrittenAt {
  return {
    snapshotAt: status.last_snapshot_at,
    contextAt: status.last_context_signal_at,
    detectionAt: status.last_signal_detection_at,
    alertAt: status.last_triggered_alert_at,
  };
}

// 以 QueryClient 為 key 放模組層級：Dashboard 卸載再掛上不歸零，啟動頁的預抓也記得到
const baselines = new WeakMap<QueryClient, WrittenAt>();

/** 讀到畫面上這份摘要時的同步狀態（沒有就是還不知道），之後跟它比才知道有沒有新的寫入 */
export function digestBaseline(qc: QueryClient): WrittenAt | undefined {
  return baselines.get(qc);
}

/**
 * 讀摘要並記下基準。送出請求之前先取快取裡的同步狀態（背景偵測定期讀的那份）：它只會比摘要舊，
 * 之後有寫入的話值一定不同，最多多補一次；讀完才取的話，輪詢可能剛好換成比摘要新的值，那次寫入就漏了。
 * 快取還沒有同步狀態時不記：沒有基準的話，第一次讀到同步狀態時補一次；已經有舊的基準就沿用（只會更舊）。
 */
export async function readDigest(qc: QueryClient, signal?: AbortSignal): Promise<DigestResponse> {
  const known = qc.getQueryData<SyncStatus>(SYNC_STATUS_KEY);
  const digest = await getDigest(signal);
  if (known) baselines.set(qc, writtenAt(known));
  return digest;
}
