/**
 * 情境訊號的類型。名稱與值跟後端的 ContextSignalType（sidecar/constants.py）一致，由
 * `__tests__/contextSignalTypes.test.ts` 比對。/context/{id}/signals 的 signal_type 只收這幾個，其他回 400。
 * 徽章的 type（"hn"）是另一組值，不能拿來當 signal_type。
 */
export const CONTEXT_SIGNAL_TYPES = {
  HACKER_NEWS: "hacker_news",
  RELEASE: "release",
} as const;

export type ContextSignalType = (typeof CONTEXT_SIGNAL_TYPES)[keyof typeof CONTEXT_SIGNAL_TYPES];
