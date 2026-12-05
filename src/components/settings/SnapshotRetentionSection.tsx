/**
 * 快照保留期限設定區塊。
 * 設定保留多少天的 repo 快照歷史資料。
 */

import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useI18n } from "../../i18n";
import { getSnapshotRetention, updateSnapshotRetention } from "../../api/client";
import { loadStatus, queryKeys, replaceWithWriteResult } from "../../lib/react-query";
import { LoadError } from "../LoadError";
import { Skeleton } from "../Skeleton";
import { useInstanceMutationKey } from "../../hooks/useInstanceMutationKey";

const SAVE_KEY = ["settings", "snapshotRetention", "save"] as const;

interface SnapshotRetentionSectionProps {
  onToast: (message: string, type?: "success" | "error") => void;
}

export function SnapshotRetentionSection({ onToast }: SnapshotRetentionSectionProps) {
  const { t } = useI18n();
  const queryClient = useQueryClient();

  const query = useQuery({
    queryKey: queryKeys.settings.snapshotRetention(),
    queryFn: ({ signal }) => getSnapshotRetention(signal),
  });
  const load = loadStatus(query);

  // 還沒讀到時下面的表單不會畫出來，這裡的 90 只是讓型別成立，不會被當成目前的設定顯示
  const currentDays = query.data?.retention_days ?? 90;
  const [inputDays, setInputDays] = useState<string | null>(null);

  const saveKey = useInstanceMutationKey(SAVE_KEY);
  const mutation = useMutation({
    mutationKey: saveKey,
    mutationFn: (days: number) => updateSnapshotRetention(days),
    onSuccess: async (result) => {
      await replaceWithWriteResult(queryClient, queryKeys.settings.snapshotRetention(), result);
      setInputDays(null);
      onToast(t.settings.snapshotRetention.toast.saved, "success");
    },
    onError: () => {
      onToast(t.settings.snapshotRetention.toast.error, "error");
    },
  });

  const parsedDays = inputDays !== null ? parseInt(inputDays, 10) : NaN;
  const isValid =
    !isNaN(parsedDays) && parsedDays >= 30 && parsedDays <= 730 && parsedDays !== currentDays;

  // 存檔中再按不重送：要問 mutation cache，不看渲染當下的 isPending（React Query 以 setTimeout(0) 才通知畫面，
  // 連按兩下時第二下還看不到第一下，見 resetUnlessRunning）
  const handleSave = () => {
    if (queryClient.isMutating({ mutationKey: [...saveKey] }) > 0) return;
    if (isValid) {
      mutation.mutate(parsedDays);
    }
  };

  return (
    <section className="settings-section" data-testid="snapshot-retention-section">
      <h2>{t.settings.snapshotRetention.title}</h2>
      <p className="settings-description">{t.settings.snapshotRetention.description}</p>

      {load.failed && (
        <LoadError
          // 讀到過的值留在畫面上：重讀失敗時說沒有更新成功，沒讀到過才說讀不到
          message={load.ready ? t.settings.refreshFailed : t.settings.loadError}
          isRetrying={load.inProgress}
          onRetry={load.retry}
        />
      )}

      {!load.ready ? (
        !load.failed && <Skeleton width={200} height={40} variant="rounded" />
      ) : (
        <div className="settings-field">
          <label className="settings-field-label" htmlFor="snapshot-retention-input">
            {t.settings.snapshotRetention.days}
          </label>
          <div className="settings-interval-row">
            <input
              id="snapshot-retention-input"
              type="number"
              className="settings-number-input"
              min={30}
              max={730}
              value={inputDays !== null ? inputDays : currentDays}
              onChange={(e) => setInputDays(e.target.value)}
            />
            {/* 整個條件都用 aria-disabled、不用 disabled：按下存檔之後焦點在它上面，存檔中、存好之後（輸入清掉）都會停用，
                停用的話焦點會掉到 body。按了也不送由 handleSave 擋 */}
            <button
              className="btn btn-primary"
              onClick={handleSave}
              aria-disabled={mutation.isPending || !isValid}
            >
              {mutation.isPending ? `${t.common.save}...` : t.common.save}
            </button>
          </div>
          <div className="settings-field-hint">
            30–730 {t.settings.snapshotRetention.days.toLowerCase()}
          </div>
        </div>
      )}
    </section>
  );
}
