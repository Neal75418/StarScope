/**
 * Early Signal 偵測門檻設定區塊。
 * 讓使用者調整偵測靈敏度，並可重置為預設值。
 */

import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useI18n } from "../../i18n";
import { getSignalThresholds, updateSignalThresholds } from "../../api/client";
import type { SignalThresholdsResponse } from "../../api/types";
import { loadStatus, queryKeys, replaceWithWriteResult } from "../../lib/react-query";
import { LoadError } from "../LoadError";
import { Skeleton } from "../Skeleton";
import { useInstanceMutationKey } from "../../hooks/useInstanceMutationKey";

const SAVE_KEY = ["settings", "signalThresholds", "save"] as const;

const DEFAULTS: SignalThresholdsResponse = {
  rising_star_min_velocity: 10,
  sudden_spike_multiplier: 3,
  breakout_velocity_threshold: 2,
  viral_hn_min_score: 100,
};

interface SignalThresholdsSectionProps {
  onToast: (message: string, type?: "success" | "error") => void;
}

type ThresholdKey = keyof SignalThresholdsResponse;

export function SignalThresholdsSection({ onToast }: SignalThresholdsSectionProps) {
  const { t } = useI18n();
  const queryClient = useQueryClient();

  const query = useQuery({
    queryKey: queryKeys.settings.signalThresholds(),
    queryFn: ({ signal }) => getSignalThresholds(signal),
  });
  const load = loadStatus(query);

  // 還沒讀到時下面的表單不會畫出來，這裡的 DEFAULTS 只是讓型別成立，不會被當成目前的設定顯示
  const current = query.data ?? DEFAULTS;
  const [draft, setDraft] = useState<Partial<Record<ThresholdKey, string>>>({});

  const saveKey = useInstanceMutationKey(SAVE_KEY);
  const mutation = useMutation({
    mutationKey: saveKey,
    mutationFn: (updates: Partial<SignalThresholdsResponse>) => updateSignalThresholds(updates),
    // 存檔與恢復預設都回完整的門檻：在 hook 這層寫進快取，畫面已經換頁也照樣寫（呼叫時帶的 onSuccess 只在畫面還在時跑）
    onSuccess: (result) =>
      replaceWithWriteResult(queryClient, queryKeys.settings.signalThresholds(), result),
    onError: () => {
      onToast(t.settings.signalThresholds.toast.error, "error");
    },
  });

  // 存檔或恢復預設中再按不重送：要問 mutation cache，不看渲染當下的 isPending（React Query 以 setTimeout(0) 才通知畫面，
  // 連按兩下時第二下還看不到第一下，見 resetUnlessRunning）
  const isSaving = () => queryClient.isMutating({ mutationKey: [...saveKey] }) > 0;

  const handleReset = () => {
    if (isSaving()) return;
    mutation.mutate(DEFAULTS, {
      onSuccess: () => {
        setDraft({});
        onToast(t.settings.signalThresholds.toast.reset, "success");
      },
    });
  };

  const handleSave = () => {
    if (isSaving()) return;
    const updates: Partial<SignalThresholdsResponse> = {};
    for (const [key, val] of Object.entries(draft)) {
      const parsed = parseFloat(val);
      if (isNaN(parsed)) {
        // 有無效值 — 拒絕送出，避免部分欄位被默默丟掉
        onToast(t.settings.signalThresholds.toast.error, "error");
        return;
      }
      (updates as Record<string, number>)[key] = parsed;
    }
    if (Object.keys(updates).length > 0) {
      mutation.mutate(updates, {
        onSuccess: () => {
          setDraft({});
          onToast(t.settings.signalThresholds.toast.saved, "success");
        },
      });
    }
  };

  const getValue = (key: ThresholdKey): string => {
    if (draft[key] !== undefined) return draft[key] ?? "";
    return String(current[key]);
  };

  const setDraftKey = (key: ThresholdKey, val: string) => {
    setDraft((prev) => ({ ...prev, [key]: val }));
  };

  const hasDraft = Object.keys(draft).length > 0;

  // hint：只有部分門檻在這裡調得到全部條件。Rising Star 還有一個後端寫死的
  // stars <= 5000 上限（新星的定義），調 velocity 不會讓大專案觸發——
  // 2026-08-23 的追蹤清單裡 velocity >= 10 的有 50 個，但同時 stars <= 5000 的是 0 個，
  // 使用者看得到前者、看不到後者，於是合理地預期會有訊號
  const fields: { key: ThresholdKey; label: string; step: string; hint?: string }[] = [
    {
      key: "rising_star_min_velocity",
      label: t.settings.signalThresholds.risingStar,
      step: "1",
      hint: t.settings.signalThresholds.risingStarHint,
    },
    { key: "sudden_spike_multiplier", label: t.settings.signalThresholds.suddenSpike, step: "0.5" },
    {
      key: "breakout_velocity_threshold",
      label: t.settings.signalThresholds.breakout,
      step: "0.5",
    },
    { key: "viral_hn_min_score", label: t.settings.signalThresholds.viralHn, step: "10" },
  ];

  return (
    <section className="settings-section" data-testid="signal-thresholds-section">
      <h2>{t.settings.signalThresholds.title}</h2>
      <p className="settings-description">{t.settings.signalThresholds.description}</p>

      {load.failed && (
        <LoadError
          // 讀到過的值留在畫面上：重讀失敗時說沒有更新成功，沒讀到過才說讀不到
          message={load.ready ? t.settings.refreshFailed : t.settings.loadError}
          isRetrying={load.inProgress}
          onRetry={load.retry}
        />
      )}

      {!load.ready ? (
        !load.failed && (
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            {[1, 2, 3, 4].map((i) => (
              <Skeleton key={i} width="100%" height={40} variant="rounded" />
            ))}
          </div>
        )
      ) : (
        <>
          <div className="signal-thresholds-grid">
            {fields.map(({ key, label, step, hint }) => (
              <div key={key} className="settings-field">
                <label className="settings-field-label" htmlFor={`threshold-${key}`}>
                  {label}
                </label>
                <input
                  id={`threshold-${key}`}
                  type="number"
                  className="settings-number-input"
                  step={step}
                  min={0}
                  value={getValue(key)}
                  onChange={(e) => setDraftKey(key, e.target.value)}
                />
                {hint && <p className="settings-field-hint">{hint}</p>}
              </div>
            ))}
          </div>

          <div className="settings-actions-row">
            {/* 兩顆都用 aria-disabled、不用 disabled：按下之後焦點在它上面，停用的話焦點會掉到 body。
                儲存在處理中與存好之後（草稿清掉）、恢復預設在處理中標成不能按，按了也不送由 handleSave、handleReset 擋 */}
            <button
              className="btn btn-primary"
              onClick={handleSave}
              aria-disabled={mutation.isPending || !hasDraft}
            >
              {mutation.isPending ? `${t.common.save}...` : t.common.save}
            </button>
            <button className="btn" onClick={handleReset} aria-disabled={mutation.isPending}>
              {t.settings.signalThresholds.reset}
            </button>
          </div>
        </>
      )}
    </section>
  );
}
