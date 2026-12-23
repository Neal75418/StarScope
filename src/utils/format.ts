/**
 * 數字與時間的共用格式化工具。
 */

export const MS_PER_MINUTE = 60_000;
export const MS_PER_HOUR = 3_600_000;
export const MS_PER_DAY = 86_400_000;

/**
 * 格式化數字以供顯示（例如 1234 -> "1.2K"、1234567 -> "1.2M"）。
 */
export function formatNumber(num: number | null): string {
  if (num === null) return "—";
  if (Math.abs(num) >= 1_000_000) {
    return (num / 1_000_000).toFixed(1) + "M";
  }
  if (Math.abs(num) >= 1000) {
    return (num / 1000).toFixed(1) + "K";
  }
  return num % 1 === 0 ? num.toFixed(0) : num.toFixed(1);
}

/**
 * 格式化差值並加上正負號前綴（例如 100 -> "+100"、-50 -> "-50"）。
 */
export function formatDelta(num: number | null): string {
  if (num === null) return "—";
  // 正號只給非零：零沒有方向，「+0」是誤導
  const sign = num > 0 ? "+" : "";
  if (Math.abs(num) >= 1_000_000) {
    return sign + (num / 1_000_000).toFixed(1) + "M";
  }
  if (Math.abs(num) >= 1000) {
    return sign + (num / 1000).toFixed(1) + "K";
  }
  return sign + num.toFixed(0);
}

/**
 * 格式化時間戳為緊湊的相對時間（例如 "3h"、"2d"）；不到一小時回 justNowText，滿 7 天改顯示日期。
 * 用於 Dashboard 的訊號。
 */
export function formatCompactRelativeTime(timestamp: string, justNowText: string): string {
  const date = new Date(timestamp);
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffHours = Math.floor(diffMs / MS_PER_HOUR);
  const diffDays = Math.floor(diffMs / MS_PER_DAY);

  if (diffHours < 1) return justNowText;
  if (diffHours < 24) return `${diffHours}h`;
  if (diffDays < 7) return `${diffDays}d`;
  return date.toLocaleDateString();
}

interface RelativeTimeOptions {
  justNowText?: string;
  suffix?: string;
}

/**
 * 格式化日期為緊湊的相對時間（例如 "3h"、"5d"、"2mo"）。
 * 使用語言無關的數字+單位格式，適用於多語系。
 *
 * @param input - 日期字串、Date 物件或 null
 * @param options - 顯示選項
 * @param options.justNowText - 不到 1 分鐘時顯示的文字（預設 "<1m"）
 * @param options.suffix - 附加後綴（例如 " ago"）
 */
export function formatRelativeTime(
  input: string | Date | null,
  options?: RelativeTimeOptions
): string {
  if (input === null) return "";
  const date = input instanceof Date ? input : new Date(input);
  if (isNaN(date.getTime())) return "—";
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const justNow = options?.justNowText ?? "<1m";
  const sfx = options?.suffix ?? "";

  if (diffMs < 0) return justNow;
  const diffMins = Math.floor(diffMs / MS_PER_MINUTE);
  const diffHours = Math.floor(diffMs / MS_PER_HOUR);
  const diffDays = Math.floor(diffMs / MS_PER_DAY);

  if (diffMins < 1) return justNow;
  if (diffMins < 60) return `${diffMins}m${sfx}`;
  if (diffHours < 24) return `${diffHours}h${sfx}`;
  if (diffDays < 30) return `${diffDays}d${sfx}`;
  if (diffDays < 365) return `${Math.floor(diffDays / 30)}mo${sfx}`;
  return `${Math.floor(diffDays / 365)}y${sfx}`;
}

/**
 * 把「幾天前」的天數轉成與 formatRelativeTime 相同的縮寫（7 -> "7d"、45 -> "1mo"）。
 *
 * 推薦卡只拿得到 age_days（沒有建立日期），但它就顯示在「最近更新 4h」旁邊，
 * 兩者要用同一套單位才不會一列裡出現兩種寫法。
 */
export function formatDayCount(days: number): string {
  if (days < 30) return `${days}d`;
  if (days < 365) return `${Math.floor(days / 30)}mo`;
  return `${Math.floor(days / 365)}y`;
}

/**
 * 回傳 delta 值對應的 CSS class（正=positive、負=negative、零=空字串）。
 * `invert` 為 true 時語意反轉（例如 issue 增多視為 negative）。
 */
export function deltaClass(
  value: number | null | undefined,
  invert = false
): "positive" | "negative" | "" {
  const v = value ?? 0;
  if (v === 0) return "";
  const isPositive = invert ? v < 0 : v > 0;
  return isPositive ? "positive" : "negative";
}

/**
 * 回傳 delta 值對應的趨勢 CSS class（正=trend-up、負=trend-down、零=空字串）。
 */
export function trendClass(value: number | null | undefined): "trend-up" | "trend-down" | "" {
  const v = value ?? 0;
  if (v === 0) return "";
  return v > 0 ? "trend-up" : "trend-down";
}

/**
 * 格式化相對變化（0.603 -> "+60.3%"）。
 *
 * 小數位數取到「非零的值不會顯示成零」為止：eugenp/tutorials 這週 +1 顆星，
 * 期初 37,324，相對變化是 0.003%——固定兩位小數會印成 "+0.00%"，
 * 而旁邊的絕對值欄位明明寫著 +1。
 */
export function formatRelativeDelta(ratio: number | null): string {
  if (ratio === null) return "—";
  const pct = ratio * 100;
  let digits = Math.abs(pct) >= 10 ? 1 : 2;
  while (digits < 6 && pct !== 0 && Number(pct.toFixed(digits)) === 0) digits++;
  // 正號只給非零：零沒有方向，「+0%」是誤導（與 formatDelta 同一條規則）
  return (pct > 0 ? "+" : "") + pct.toFixed(digits) + "%";
}

/**
 * 格式化增長速度（每日星數）。
 */
export function formatVelocity(num: number | null): string {
  if (num === null) return "—";
  return num.toFixed(1) + "/day";
}

/**
 * 格式化 acceleration 為百分比（0.15 -> "+15%"、-0.2 -> "-20%"）。
 *
 * 後端的 acceleration 是「本週每日成長率相對上週的變化比例」
 * （analyzer.calculate_acceleration），不是 stars/day²。裸小數（1.5、-0.2）
 * 沒有任何線索指向這件事——實際造成過誤判——所以顯示時一律帶 % 與正負號。
 *
 * 注意：上週速度趨近 0 時「週對週比例」沒有定義，後端回 null，這裡顯示「—」。
 * 後端回 ±1 當哨兵值、這裡顯示成 ±100% 的話，跟真實的 +100%（每天 5 顆變 10 顆）
 * 撞在同一個值上，永遠分不出來。兩週都沒動仍是 0%，那是誠實的「沒變」。
 */
export function formatAcceleration(num: number | null): string {
  if (num === null) return "—";
  const pct = Math.round(num * 100);
  return `${pct > 0 ? "+" : ""}${pct}%`;
}

/**
 * 格式化日期字串供圖表座標軸標籤使用（例如 "2024-01-15" -> "1/15"）。
 */
export function formatChartDate(dateStr: string): string {
  const date = new Date(dateStr);
  if (isNaN(date.getTime())) return "—";
  return `${date.getUTCMonth() + 1}/${date.getUTCDate()}`;
}

/**
 * 只有日期的值（"2026-09-25"）以日曆日期顯示。
 * new Date("2026-09-25") 是 UTC 午夜；用本地時區格式化，UTC 以西（美洲）會變成前一天。
 */
export function formatCalendarDate(dateStr: string, locale?: string): string {
  const date = new Date(dateStr);
  if (isNaN(date.getTime())) return "—";
  return date.toLocaleDateString(locale, { timeZone: "UTC" });
}

/**
 * 精確到分鐘的本地日期時間（通知的觸發時間，給報讀用）。timestamp 要帶時區：沒帶的話會被當成本地時間。
 * 解析失敗回空字串：念的名稱少這一段，不念出「Invalid Date」
 */
export function formatDateTimeToMinute(timestamp: string, locale?: string): string {
  const date = new Date(timestamp);
  if (isNaN(date.getTime())) return "";
  return date.toLocaleString(locale, {
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

/** 本地日期的 YYYY-MM-DD（給使用者看的「今天」，例如檔名）；toISOString() 給的是 UTC 日期 */
export function localDateStamp(date: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * 正規化 repo full_name 以進行大小寫不敏感的比對。
 */
export function normalizeRepoName(fullName: string): string {
  return fullName.toLowerCase();
}
