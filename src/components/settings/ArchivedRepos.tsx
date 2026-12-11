/**
 * 封存清單：已取消 star、但快照與訊號仍保留的 repo。
 *
 * 兩個動作的可逆性天差地遠——重新追蹤只是清掉標記，永久刪除會連快照、訊號與
 * 警示規則一起 cascade 掉。所以只有後者要二次確認，而且文案必須點名警示規則：
 * 快照與訊號使用者猜得到會一起消失，自己設定的警示規則猜不到。
 */
import { useEffect, useId, useLayoutEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useI18n } from "../../i18n";
import { deleteArchivedRepo, getArchivedRepos, restarRepo } from "../../api/client";
import { DATA_RESET_EVENT } from "../../constants/events";
import {
  forgetRepo,
  invalidateTrackedRepos,
  keepRefetchingAfterTimeout,
  loadStatus,
  queryKeys,
  resetUnlessRunning,
} from "../../lib/react-query";
import type { InstanceMutationKey } from "../../lib/react-query";
import { useInstanceMutationKey } from "../../hooks/useInstanceMutationKey";
import { ConfirmDialog } from "../ConfirmDialog";
import { LoadError } from "../LoadError";
import { Skeleton } from "../Skeleton";
import { interpolate } from "../../i18n";
import { ApiError } from "../../api/types";
import {
  describeWriteFailure,
  failureTone,
  isGoneLocally,
  isRequestTimeout,
} from "../../utils/writeFailure";
import { forgetRepoInStorage } from "../../utils/repoIdStorage";
import { focusRescueRef } from "../../lib/focusRescue";

const RESTAR_KEY = ["archivedRepos", "restar"] as const;
const PURGE_KEY = ["archivedRepos", "purge"] as const;

const archivedItemRef = focusRescueRef();

export function ArchivedRepos() {
  const { t } = useI18n();
  const copy = t.settings.archived;
  const queryClient = useQueryClient();
  const [pendingDelete, setPendingDelete] = useState<{ id: number; name: string } | null>(null);
  const restarKey = useInstanceMutationKey(RESTAR_KEY);
  const purgeKey = useInstanceMutationKey(PURGE_KEY);
  const nameIdPrefix = useId();

  const query = useQuery({
    queryKey: queryKeys.repos.archived(),
    queryFn: ({ signal }) => getArchivedRepos(signal),
  });

  const invalidate = () => {
    // 復原會讓 repo 回到追蹤清單，刪除會讓它從封存清單消失——兩者都要重取
    invalidateTrackedRepos(queryClient);
  };

  // 明確包一層：TanStack v5 的 mutationFn 會收到 (variables, context)，裸名傳遞
  // 會把 context 物件當第二個參數餵給 API 函式——現在無害，但那些函式的第二個
  // 參數位置遲早會被用掉（getArchivedRepos 的 signal 就是這種形狀）
  // 失敗也重讀：有些失敗代表清單其實已經變了（在別處刪掉、逾時後伺服器做完了）；逾時的話接下來一陣子定期重讀
  const rereadAfterFailure = (err: unknown) => {
    invalidate();
    if (isRequestTimeout(err)) keepRefetchingAfterTimeout(invalidate);
  };
  const restar = useMutation({
    mutationKey: restarKey,
    mutationFn: (repoId: number) => restarRepo(repoId),
    onSuccess: invalidate,
    onError: rereadAfterFailure,
  });
  const purge = useMutation({
    mutationKey: purgeKey,
    mutationFn: (repoId: number) => deleteArchivedRepo(repoId),
    onSuccess: (_data, repoId) => {
      setPendingDelete(null);
      invalidate();
      forgetRepoInStorage(repoId);
    },
    // 失敗也關掉確認框：錯誤寫在區塊裡，對話框留著會蓋住它
    onError: (err, repoId) => {
      setPendingDelete(null);
      rereadAfterFailure(err);
      // 本機記的略過與選取是使用者自己設的：回 400 是又回到追蹤清單、還是同一個 repo，不清。其他失敗都可能已經刪掉
      // （404 是別處刪了、逾時不知道、伺服器錯誤可能發生在寫入之後），誤清的代價只是復原之後再按一次略過
      if (!(err instanceof ApiError && err.status === 400)) forgetRepoInStorage(repoId);
    },
    // 之後加入的 repo 可能拿到同一個 id（見 forgetRepo）。快取成敗都清：失敗也可能已經刪了（逾時）；
    // 回 400 的話它已經回到追蹤清單，清掉快取也只是下次顯示時多讀一次，不會顯示錯的
    onSettled: (_data, _error, repoId) => forgetRepo(queryClient, repoId),
  });
  // 逾時後重讀，按下去的那一列已經不在封存清單裡＝伺服器後來做完了（重新追蹤的回到追蹤清單、刪掉的就沒了）：
  // 「不確定有沒有做完」清掉。在畫上去之前清；清掉之後那一列又回到封存清單（重新追蹤之後又取消 star）也不會又冒出來。
  // 伺服器明說的失敗（刪除回 400、重新追蹤回 404）重讀後那一列也會離開，照樣說。
  // 刪除的話，離開封存清單也可能是同一段時間在 GitHub 上重新加了星、被同步復原（這次刪除其實會回 400）：
  // 要使用者在逾時前後那幾分鐘裡自己做相反的事，不另外分辨（分辨要等追蹤清單也重讀回來，兩份清單回來的先後不一定）
  const leftArchiveAfterTimeout = (err: unknown, repoId: number | undefined) =>
    isRequestTimeout(err) &&
    query.data !== undefined &&
    !query.data.repos.some((repo) => repo.id === repoId);
  const restarDone = leftArchiveAfterTimeout(restar.error, restar.variables);
  const purgeDone = leftArchiveAfterTimeout(purge.error, purge.variables);
  const resetRestar = restar.reset;
  const resetPurge = purge.reset;
  useLayoutEffect(() => {
    if (restarDone) resetRestar();
  }, [restarDone, resetRestar]);
  useLayoutEffect(() => {
    if (purgeDone) resetPurge();
  }, [purgeDone, resetPurge]);
  // 寫入在 sidecar 連不上時會立刻失敗（lib/react-query.ts 的 mutations.networkMode）：
  // 一定要說出來，否則使用者只看到按鈕轉一下又恢復。只顯示最近一次操作的錯誤；
  // 後端的原始訊息是英文內部用語，不直接給使用者看
  const actionError =
    restar.error != null
      ? restar.error
      : purge.error != null && !isGoneLocally(purge.error)
        ? purge.error
        : null;
  const actionMessage =
    actionError === null
      ? null
      : actionError === restar.error
        ? describeRestarFailure(actionError)
        : describeDeleteFailure(actionError);
  // 逾時只是不確定有沒有做完：用警告色、role=status，不用紅色的 alert
  const actionTone = actionError === null ? null : failureTone(actionError);
  function describeDeleteFailure(err: unknown): string {
    // 刪除只在那一列又回到追蹤清單時回 400（在 GitHub 上重新 star、背景同步把它復原了）：重試永遠不會好
    if (err instanceof ApiError && err.status === 400) return copy.deleteFailed.backOnWatchlist;
    return describeWriteFailure(err, t, copy.deleteFailed);
  }
  function describeRestarFailure(err: unknown): string {
    // 在別處被永久刪除了：重試永遠不會好
    if (isGoneLocally(err)) return copy.restarFailed.gone;
    return describeWriteFailure(err, t, copy.restarFailed);
  }
  // 重設資料之後清單重讀成空，上一次操作的錯誤講的是已經刪掉的 repo：一併清掉。錯誤存在 mutation 裡，
  // 重設時清快取碰不到；還在跑的不動（見 resetUnlessRunning）
  useEffect(() => {
    const handler = () => {
      resetUnlessRunning(queryClient, restarKey, resetRestar);
      resetUnlessRunning(queryClient, purgeKey, resetPurge);
    };
    window.addEventListener(DATA_RESET_EVENT, handler);
    return () => window.removeEventListener(DATA_RESET_EVENT, handler);
  }, [queryClient, restarKey, purgeKey, resetRestar, resetPurge]);

  // 還在跑就不再送：要問 mutation cache，不看渲染當下的 isPending（React Query 以 setTimeout(0) 才通知畫面，
  // 連按兩下時第二下還看不到第一下，見 resetUnlessRunning）
  const isRunning = (key: InstanceMutationKey) =>
    queryClient.isMutating({ mutationKey: [...key] }) > 0;

  const repos = query.data?.repos ?? [];
  const load = loadStatus(query);

  return (
    <div className="settings-section" data-testid="archived-repos" data-focus-region>
      <div className="settings-section-header">
        <div>
          <h2 tabIndex={-1} data-focus-landing>
            {copy.title}
          </h2>
          <p className="settings-description">{copy.description}</p>
        </div>
      </div>

      {actionMessage != null && (
        <p
          className={actionTone === "warning" ? "settings-error warning" : "settings-error"}
          role={actionTone === "warning" ? "status" : "alert"}
        >
          {actionMessage}
        </p>
      )}

      {/* 重讀失敗時清單還留在畫面上（上一次讀到的），所以錯誤另外說，不取代清單。清單不是空的（只可能是讀到的）
          才說沒有更新成功；上次是空的話空的說明也收起來了，畫面上什麼都沒有，照樣說讀不到 */}
      {load.failed && (
        <LoadError
          testId="archived-load-error"
          message={repos.length > 0 ? copy.refreshFailed : copy.loadError}
          isRetrying={load.inProgress}
          onRetry={load.retry}
        />
      )}

      {/* 「沒有封存」只在讀到了、而且是空的時候才說。還沒讀到（載入中，或 sidecar 斷線時查詢暫停）
          與讀不到都是「還不知道」，使用者分辨不出畫面上那句是哪一種 */}
      {!load.ready ? (
        !load.failed && <Skeleton width="40%" height={14} />
      ) : repos.length === 0 ? (
        !load.failed && (
          <p className="settings-hint" data-testid="archived-empty">
            {copy.empty}
          </p>
        )
      ) : (
        <div className="archived-list">
          {repos.map((repo) => (
            // 重新追蹤不經確認框：那一列離開清單後落到下一列本身，Enter／空白鍵在列上不會觸發任何東西。
            // 列要有 role 才能有名稱（div 不能命名），名稱是專案名，報讀才念得出落在哪一列
            <div
              key={repo.id}
              className="archived-item"
              ref={archivedItemRef}
              data-focus-row="archived"
              role="group"
              tabIndex={-1}
              aria-labelledby={`${nameIdPrefix}-${repo.id}`}
            >
              <span className="archived-item-name" id={`${nameIdPrefix}-${repo.id}`}>
                {repo.full_name}
              </span>
              <div className="archived-item-actions">
                {/* 重新追蹤中用 aria-disabled、不用 disabled：按下之後焦點在它上面，停用的話焦點會掉到 body */}
                <button
                  className="btn btn-sm"
                  data-testid={`archived-restar-${repo.id}`}
                  aria-disabled={restar.isPending}
                  onClick={() => {
                    if (isRunning(restarKey)) return;
                    // 開始另一個操作時清掉對方的舊錯誤；對方還在跑就不動
                    resetUnlessRunning(queryClient, purgeKey, purge.reset);
                    void restar.mutateAsync(repo.id).catch(() => undefined);
                  }}
                >
                  {copy.restar}
                </button>
                <button
                  className="btn btn-sm btn-danger"
                  data-testid={`archived-delete-${repo.id}`}
                  data-focus-key="delete"
                  onClick={() => setPendingDelete({ id: repo.id, name: repo.full_name })}
                >
                  {copy.delete}
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      <ConfirmDialog
        isOpen={pendingDelete !== null}
        title={copy.confirmTitle}
        message={interpolate(copy.confirmMessage, { name: pendingDelete?.name ?? "" })}
        confirmText={copy.delete}
        variant="danger"
        isProcessing={purge.isPending}
        onConfirm={() => {
          if (!pendingDelete || isRunning(purgeKey)) return;
          // 開始另一個操作時清掉對方的舊錯誤；對方還在跑就不動
          resetUnlessRunning(queryClient, restarKey, restar.reset);
          void purge.mutateAsync(pendingDelete.id).catch(() => undefined);
        }}
        onCancel={() => setPendingDelete(null)}
      />
    </div>
  );
}
