/**
 * 定時更新設定區塊。
 * 讓使用者設定 StarScope 從 GitHub 抓取資料的頻率。
 */

import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useI18n } from "../../i18n";
import { getFetchInterval, updateFetchInterval } from "../../api/client";
import { loadStatus, queryKeys, replaceWithWriteResult } from "../../lib/react-query";
import { LoadError } from "../LoadError";
import { Skeleton } from "../Skeleton";
import { useInstanceMutationKey } from "../../hooks/useInstanceMutationKey";

const SAVE_KEY = ["settings", "fetchInterval", "save"] as const;
const ALLOWED_INTERVALS = [60, 360, 720, 1440] as const;
type FetchInterval = (typeof ALLOWED_INTERVALS)[number];

interface ScheduledRefreshSectionProps {
  onToast: (message: string, type?: "success" | "error") => void;
}

export function ScheduledRefreshSection({ onToast }: ScheduledRefreshSectionProps) {
  const { t } = useI18n();
  const queryClient = useQueryClient();

  const query = useQuery({
    queryKey: queryKeys.settings.fetchInterval(),
    queryFn: ({ signal }) => getFetchInterval(signal),
  });
  const load = loadStatus(query);

  // 還沒讀到時下面的表單不會畫出來，這裡的 60 只是讓型別成立，不會被當成目前的設定顯示
  const currentInterval = (query.data?.interval_minutes ?? 60) as FetchInterval;
  const [selected, setSelected] = useState<FetchInterval | null>(null);
  const effectiveInterval = selected ?? currentInterval;

  const saveKey = useInstanceMutationKey(SAVE_KEY);
  const mutation = useMutation({
    mutationKey: saveKey,
    mutationFn: (interval: FetchInterval) => updateFetchInterval(interval),
    onSuccess: async (result) => {
      await replaceWithWriteResult(queryClient, queryKeys.settings.fetchInterval(), result);
      setSelected(null);
      onToast(t.settings.scheduledRefresh.toast.saved, "success");
    },
    onError: () => {
      onToast(t.settings.scheduledRefresh.toast.error, "error");
    },
  });

  // 存檔中再按不重送：要問 mutation cache，不看渲染當下的 isPending（React Query 以 setTimeout(0) 才通知畫面，
  // 連按兩下時第二下還看不到第一下，見 resetUnlessRunning）
  const handleSave = () => {
    if (queryClient.isMutating({ mutationKey: [...saveKey] }) > 0) return;
    if (selected !== null && selected !== currentInterval) {
      mutation.mutate(selected);
    }
  };

  const intervalKey = String(
    effectiveInterval
  ) as keyof typeof t.settings.scheduledRefresh.intervals;
  const intervalLabel =
    t.settings.scheduledRefresh.intervals[intervalKey] ?? `${effectiveInterval} min`;

  return (
    <section className="settings-section" data-testid="scheduled-refresh-section">
      <h2>{t.settings.scheduledRefresh.title}</h2>
      <p className="settings-description">{t.settings.scheduledRefresh.description}</p>

      {load.failed && (
        <LoadError
          // 讀到過的值留在畫面上：重讀失敗時說沒有更新成功，沒讀到過才說讀不到
          message={load.ready ? t.settings.refreshFailed : t.settings.loadError}
          isRetrying={load.inProgress}
          onRetry={load.retry}
        />
      )}

      {!load.ready ? (
        !load.failed && <Skeleton width={300} height={40} variant="rounded" />
      ) : (
        <div className="settings-field">
          <label className="settings-field-label" htmlFor="scheduled-refresh-interval">
            {t.settings.scheduledRefresh.interval}
          </label>
          <div className="settings-interval-row">
            <select
              id="scheduled-refresh-interval"
              className="settings-select"
              value={effectiveInterval}
              onChange={(e) => setSelected(parseInt(e.target.value) as FetchInterval)}
            >
              {ALLOWED_INTERVALS.map((interval) => {
                const key = String(interval) as keyof typeof t.settings.scheduledRefresh.intervals;
                return (
                  <option key={interval} value={interval}>
                    {t.settings.scheduledRefresh.intervals[key]}
                  </option>
                );
              })}
            </select>
            {/* 整個條件都用 aria-disabled、不用 disabled：按下存檔之後焦點在它上面，存檔中、存好之後（選擇清掉）都會停用，
                停用的話焦點會掉到 body。按了也不送由 handleSave 擋 */}
            <button
              className="btn btn-primary"
              onClick={handleSave}
              aria-disabled={
                mutation.isPending || selected === null || selected === currentInterval
              }
            >
              {mutation.isPending ? `${t.common.save}...` : t.common.save}
            </button>
          </div>
          {selected !== null && selected !== currentInterval && (
            <div className="settings-field-hint">
              <span aria-hidden="true">→</span> {intervalLabel}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
