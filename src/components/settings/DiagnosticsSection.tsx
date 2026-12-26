/**
 * 系統診斷區塊：sidecar 與資料庫的資訊，最近的快照、抓取、警報檢查與備份時間，GitHub API 配額，以及匯出日誌。
 */

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { getDiagnostics, getGitHubConnectionStatus, getRecentLogs } from "../../api/client";
import type { DiagnosticsResponse } from "../../api/client";
import { logger } from "../../utils/logger";
import { useSmartInterval } from "../../hooks/useSmartInterval";
import { useI18n, interpolate } from "../../i18n";
import { loadStatus, queryKeys } from "../../lib/react-query";
import { useAppStatus } from "../../contexts/AppStatusContext";
import { LoadError } from "../LoadError";
import { formatRelativeTime, localDateStamp } from "../../utils/format";
import { saveFile } from "../../utils/saveFile";

/** 格式化秒數為可讀的時間。 */
function formatUptime(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m`;
  return `${Math.floor(seconds)}s`;
}

export function DiagnosticsSection() {
  const { t } = useI18n();
  const { level } = useAppStatus();
  const [exporting, setExporting] = useState(false);
  const [exportStatus, setExportStatus] = useState<"idle" | "success" | "empty" | "error">("idle");
  const diagnosticsInterval = useSmartInterval(60_000);

  const diagnosticsQuery = useQuery<DiagnosticsResponse>({
    queryKey: queryKeys.connection.diagnostics(),
    queryFn: ({ signal }) => getDiagnostics(signal),
    staleTime: 30_000,
    refetchInterval: diagnosticsInterval,
  });
  const { data } = diagnosticsQuery;
  const load = loadStatus(diagnosticsQuery);

  // 與 useConnectionStatus 共用同一把 key：這支端點每次都實際打一趟 GitHub 驗證
  // token（實測 414ms 與 766ms），兩把 key 就是同一份資料抓兩次，而這裡還每分鐘
  // 輪詢。共用之後，輪詢也順便更新 GitHub 連結卡片。
  const ghQuery = useQuery({
    queryKey: queryKeys.connection.status(),
    queryFn: ({ signal }) => getGitHubConnectionStatus(signal),
    staleTime: 60_000,
    refetchInterval: diagnosticsInterval,
  });
  const ghLoad = loadStatus(ghQuery);

  const handleExportLogs = async () => {
    if (exporting) return;
    setExporting(true);
    setExportStatus("idle");
    try {
      const result = await getRecentLogs();
      if (!result.logs) {
        setExportStatus("empty");
        return;
      }
      // 取消對話框回到 idle：沒有存檔就不是「匯出成功」
      const saved = await saveFile(`starscope-logs-${localDateStamp()}.txt`, result.logs);
      setExportStatus(saved === "saved" ? "success" : "idle");
    } catch (err) {
      logger.error("[DiagnosticsSection] 日誌匯出失敗:", err);
      setExportStatus("error");
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="settings-section" id="diagnostics" data-testid="diagnostics-section">
      <h2>{t.settings.diagnostics.title}</h2>
      <p className="section-description">{t.settings.diagnostics.description}</p>

      {/* 還沒讀到（含斷線暫停）：讀取中。第一次就讀不到：說讀不到並給重試，重試中與定期重讀時說明與按鈕留著；
          原因同趨勢頁：後端的原字不上畫面，連不上資料引擎時重試在等它恢復 */}
      {!load.ready &&
        (load.failed ? (
          <LoadError
            testId="diagnostics-load-error"
            message={interpolate(t.failure.withCause, {
              outcome: t.settings.diagnostics.loadFailed,
              cause: level === "sidecar-down" ? t.status.sidecarDown : t.failure.retry,
            })}
            onRetry={load.retry}
            isRetrying={load.inProgress}
          />
        ) : (
          <p>{t.common.loading}</p>
        ))}

      {data && (
        <>
          {/* 讀到之後重讀失敗（每分鐘定期重讀）：保留讀到的，另外說沒有更新成功 */}
          {load.failed && (
            <LoadError
              testId="diagnostics-refresh-failed"
              message={t.settings.diagnostics.refreshFailed}
              onRetry={load.retry}
              isRetrying={load.inProgress}
            />
          )}
          <div className="diagnostics-grid">
            <div className="diagnostics-item">
              <span className="diagnostics-label">{t.settings.diagnostics.version}</span>
              <span className="diagnostics-value">{data.version}</span>
            </div>
            <div className="diagnostics-item">
              <span className="diagnostics-label">{t.settings.diagnostics.uptime}</span>
              <span className="diagnostics-value">{formatUptime(data.uptime_seconds)}</span>
            </div>
            <div className="diagnostics-item">
              <span className="diagnostics-label">{t.settings.diagnostics.dbSize}</span>
              <span className="diagnostics-value">{data.db_size_mb} MB</span>
            </div>
            <div className="diagnostics-item">
              <span className="diagnostics-label">{t.settings.diagnostics.totalRepos}</span>
              <span className="diagnostics-value">{data.total_repos}</span>
            </div>
            <div className="diagnostics-item">
              <span className="diagnostics-label">{t.settings.diagnostics.totalSnapshots}</span>
              <span className="diagnostics-value">{data.total_snapshots}</span>
            </div>
            <div className="diagnostics-item">
              <span className="diagnostics-label">{t.settings.diagnostics.lastSync}</span>
              <span className="diagnostics-value">
                {data.last_snapshot_at ? formatRelativeTime(new Date(data.last_snapshot_at)) : "—"}
              </span>
            </div>
            <div className="diagnostics-item">
              <span className="diagnostics-label">{t.settings.diagnostics.dbPath}</span>
              <span className="diagnostics-value diagnostics-path">{data.db_path}</span>
            </div>
            <div className="diagnostics-item">
              <span className="diagnostics-label">{t.settings.diagnostics.lastFetchSuccess}</span>
              <span className="diagnostics-value">
                {data.last_fetch_success
                  ? formatRelativeTime(new Date(data.last_fetch_success))
                  : "—"}
              </span>
            </div>
            {data.last_fetch_error && (
              <div className="diagnostics-item" style={{ gridColumn: "1 / -1" }}>
                <span className="diagnostics-label">{t.settings.diagnostics.lastFetchError}</span>
                <span className="diagnostics-value" style={{ color: "var(--danger-fg)" }}>
                  {data.last_fetch_error}
                </span>
              </div>
            )}
            <div className="diagnostics-item">
              <span className="diagnostics-label">{t.settings.diagnostics.lastAlertCheck}</span>
              <span className="diagnostics-value">
                {data.last_alert_check ? formatRelativeTime(new Date(data.last_alert_check)) : "—"}
              </span>
            </div>
            {/* 只有時間的話分不出排程沒跑與每輪都有規則沒檢查完：最近一輪沒做完就說出來 */}
            {data.last_alert_check_problem && (
              <div className="diagnostics-item" style={{ gridColumn: "1 / -1" }}>
                <span className="diagnostics-label">
                  {t.settings.diagnostics.lastAlertCheckProblem}
                </span>
                <span className="diagnostics-value" style={{ color: "var(--danger-fg)" }}>
                  {data.last_alert_check_problem.failed_rule_count === null
                    ? interpolate(t.settings.diagnostics.alertCheckFailed, {
                        time: formatRelativeTime(new Date(data.last_alert_check_problem.at)),
                      })
                    : interpolate(t.settings.diagnostics.alertRulesNotChecked, {
                        count: data.last_alert_check_problem.failed_rule_count,
                        time: formatRelativeTime(new Date(data.last_alert_check_problem.at)),
                      })}
                </span>
              </div>
            )}
            <div className="diagnostics-item">
              <span className="diagnostics-label">{t.settings.diagnostics.lastBackup}</span>
              <span className="diagnostics-value">
                {data.last_backup ? formatRelativeTime(new Date(data.last_backup)) : "—"}
              </span>
            </div>
            {/* GitHub API 配額：讀到過就顯示讀到的值，之後重讀失敗也照舊（上面的 GitHub 連結卡片會說沒有更新成功）；
                還沒讀到而且失敗（重讀中也是）說讀不到，不要跟未連結一樣整列不見；未連結與第一次讀取中不顯示。
                重試交給卡片（同一個查詢） */}
            {ghQuery.data?.rate_limit_remaining != null ? (
              <div className="diagnostics-item">
                <span className="diagnostics-label">{t.settings.diagnostics.rateLimit}</span>
                <span className="diagnostics-value">
                  {ghQuery.data.rate_limit_remaining} / {ghQuery.data.rate_limit_total}
                </span>
              </div>
            ) : (
              !ghLoad.ready &&
              ghLoad.failed && (
                <div className="diagnostics-item">
                  <span className="diagnostics-label">{t.settings.diagnostics.rateLimit}</span>
                  <span className="diagnostics-value">
                    {t.settings.diagnostics.rateLimitUnavailable}
                  </span>
                </div>
              )
            )}
          </div>

          {/* 匯出中用 aria-disabled、不用 disabled（理由見 useInFlight）：焦點掉了，存檔對話框關掉之後也回不來。
              再按由 handleExportLogs 擋 */}
          <button
            type="button"
            className="btn btn-outline"
            onClick={handleExportLogs}
            aria-disabled={exporting}
            style={{ marginTop: 16 }}
          >
            {exporting ? t.common.loading : t.settings.diagnostics.exportLogs}
          </button>
          {exportStatus === "success" && (
            <span className="diagnostics-feedback success" role="status">
              <span aria-hidden="true">✓</span> {t.settings.diagnostics.exportSuccess}
            </span>
          )}
          {exportStatus === "empty" && (
            <span className="diagnostics-feedback" role="status">
              {t.settings.diagnostics.exportEmpty}
            </span>
          )}
          {exportStatus === "error" && (
            <span className="diagnostics-feedback error" role="alert">
              {t.settings.diagnostics.exportError}
            </span>
          )}
        </>
      )}
    </div>
  );
}
