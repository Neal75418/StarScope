/**
 * Signal Type 相關的輔助函式。
 */

import type { SignalTypeInfo } from "../api/client";

/**
 * 取得翻譯後的訊號類型名稱。
 * 優先使用 i18n 翻譯，回退到 API 提供的名稱，最後回退到原始 type。
 */
export function getSignalTypeLabel(
  type: string,
  signalTypes: SignalTypeInfo[],
  i18nConditions: Record<string, string>
): string {
  const conditionKey = type as keyof typeof i18nConditions;
  if (i18nConditions[conditionKey]) {
    return i18nConditions[conditionKey];
  }

  const signalType = signalTypes.find((s) => s.type === type);
  return signalType?.name ?? type;
}

/** signal_type → 翻譯表裡的 key */
const SIGNAL_TYPE_KEY_MAP: Record<string, string> = {
  rising_star: "risingStar",
  sudden_spike: "suddenSpike",
  breakout: "breakout",
  viral_hn: "viralHn",
};

/** 從 signal_type 取得翻譯名稱（用於通知、近期活動、「自上次以來」摘要）；沒有翻譯時把底線換成空白。 */
export function getSignalDisplayName(
  signalType: string,
  signalLabels: Record<string, string>
): string {
  const key = SIGNAL_TYPE_KEY_MAP[signalType];
  return (key && signalLabels[key]) || signalType.replace(/_/g, " ");
}
