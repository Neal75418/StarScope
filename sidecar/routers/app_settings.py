"""
應用程式設定 API 端點。
管理排程間隔、快照保留天數、Early Signal 偵測門檻等可設定參數。
"""

from datetime import datetime, timezone
import logging
import os
import time as _time
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, field_validator
from sqlalchemy import func
from sqlalchemy.orm import Session

from db.database import get_db, DATABASE_URL, get_app_data_dir
from db.models import (
    AppSettingKey,
    Repo, RepoSnapshot, Signal, AlertRule, TriggeredAlert,
    EarlySignal, ContextSignal,
    SimilarRepo, RepoCategory, Category,
)
from schemas.response import ApiResponse, success_response
from constants import (
    APP_VERSION,
    DEFAULT_FETCH_INTERVAL_MINUTES,
    DEFAULT_SNAPSHOT_RETENTION_DAYS,
    MAX_SNAPSHOT_RETENTION_DAYS,
    MIN_SNAPSHOT_RETENTION_DAYS,
)
from services.digest import clear_cursor
from services.log_export import read_recent_log
from services.settings import delete_setting, get_setting, set_setting
from services.snapshot import latest_snapshot_written_at
from utils.home_path import mask_home_dir

router = APIRouter(prefix="/api/settings", tags=["settings"])
logger = logging.getLogger(__name__)
_START_TIME = _time.monotonic()

# 允許的排程間隔（分鐘）
ALLOWED_FETCH_INTERVALS = {60, 360, 720, 1440}


# --- Schema 定義 ---

class FetchIntervalResponse(BaseModel):
    interval_minutes: int


class FetchIntervalUpdate(BaseModel):
    interval_minutes: int

    @field_validator("interval_minutes")
    @classmethod
    def validate_interval(cls, v: int) -> int:
        if v not in ALLOWED_FETCH_INTERVALS:
            raise ValueError(f"interval_minutes must be one of {sorted(ALLOWED_FETCH_INTERVALS)}")
        return v


class SnapshotRetentionResponse(BaseModel):
    retention_days: int


class SnapshotRetentionUpdate(BaseModel):
    retention_days: int

    @field_validator("retention_days")
    @classmethod
    def validate_retention(cls, v: int) -> int:
        if not (MIN_SNAPSHOT_RETENTION_DAYS <= v <= MAX_SNAPSHOT_RETENTION_DAYS):
            raise ValueError(
                f"retention_days must be between {MIN_SNAPSHOT_RETENTION_DAYS} and {MAX_SNAPSHOT_RETENTION_DAYS}"
            )
        return v


class SignalThresholdsResponse(BaseModel):
    rising_star_min_velocity: float
    sudden_spike_multiplier: float
    breakout_velocity_threshold: float
    viral_hn_min_score: int


class SignalThresholdsUpdate(BaseModel):
    rising_star_min_velocity: float | None = None
    sudden_spike_multiplier: float | None = None
    breakout_velocity_threshold: float | None = None
    viral_hn_min_score: int | None = None

    @field_validator(
        "rising_star_min_velocity", "sudden_spike_multiplier", "breakout_velocity_threshold", "viral_hn_min_score"
    )
    @classmethod
    def validate_positive(cls, v: float | None) -> float | None:
        if v is not None and v <= 0:
            raise ValueError("must be greater than 0")
        return v


class ResetDataConfirmation(BaseModel):
    confirm: str

    @field_validator("confirm")
    @classmethod
    def validate_confirm(cls, v: str) -> str:
        if v != "RESET":
            raise ValueError("confirm must be 'RESET'")
        return v


class ResetDataResponse(BaseModel):
    status: str
    deleted_repos: int


# --- 排程間隔設定 ---

@router.get("/fetch-interval", response_model=ApiResponse[FetchIntervalResponse])
def get_fetch_interval(db: Annotated[Session, Depends(get_db)]) -> dict:
    """取得目前的資料抓取間隔（分鐘）。"""
    value = get_setting(AppSettingKey.FETCH_INTERVAL_MINUTES, db)
    interval = int(value) if value else DEFAULT_FETCH_INTERVAL_MINUTES
    return success_response(data=FetchIntervalResponse(interval_minutes=interval))


@router.put("/fetch-interval", response_model=ApiResponse[FetchIntervalResponse])
def update_fetch_interval(body: FetchIntervalUpdate, db: Annotated[Session, Depends(get_db)]) -> dict:
    """更新資料抓取間隔，並立即套用至排程器。"""
    set_setting(AppSettingKey.FETCH_INTERVAL_MINUTES, str(body.interval_minutes), db)

    # 立即更新排程器
    try:
        from services.scheduler import get_scheduler
        from apscheduler.triggers.interval import IntervalTrigger
        from utils.time import utc_now
        from datetime import timedelta

        scheduler = get_scheduler()
        if scheduler.running:
            scheduler.reschedule_job(
                "fetch_all_repos",
                trigger=IntervalTrigger(minutes=body.interval_minutes),
            )
            scheduler.reschedule_job(
                "check_alerts",
                trigger=IntervalTrigger(
                    minutes=body.interval_minutes,
                    start_date=utc_now() + timedelta(minutes=1),
                ),
            )
    except Exception as e:
        # 排程器更新失敗不影響設定儲存，但記錄警告
        logger.warning(f"[設定] 排程器更新失敗，將於下次重啟後生效: {e}")

    return success_response(data=FetchIntervalResponse(interval_minutes=body.interval_minutes))


# --- 快照保留設定 ---

@router.get("/snapshot-retention", response_model=ApiResponse[SnapshotRetentionResponse])
def get_snapshot_retention(db: Annotated[Session, Depends(get_db)]) -> dict:
    """取得快照保留天數設定。"""
    value = get_setting(AppSettingKey.SNAPSHOT_RETENTION_DAYS, db)
    days = int(value) if value else DEFAULT_SNAPSHOT_RETENTION_DAYS
    return success_response(data=SnapshotRetentionResponse(retention_days=days))


@router.put("/snapshot-retention", response_model=ApiResponse[SnapshotRetentionResponse])
def update_snapshot_retention(body: SnapshotRetentionUpdate, db: Annotated[Session, Depends(get_db)]) -> dict:
    """更新快照保留天數。"""
    set_setting(AppSettingKey.SNAPSHOT_RETENTION_DAYS, str(body.retention_days), db)
    return success_response(data=SnapshotRetentionResponse(retention_days=body.retention_days))


# --- Early Signal 偵測門檻 ---

@router.get("/signal-thresholds", response_model=ApiResponse[SignalThresholdsResponse])
def get_signal_thresholds(db: Annotated[Session, Depends(get_db)]) -> dict:
    """取得 Early Signal 偵測門檻。"""
    from services.anomaly_detector import get_thresholds
    thresholds = get_thresholds(db)
    return success_response(data=SignalThresholdsResponse(**thresholds))


@router.put("/signal-thresholds", response_model=ApiResponse[SignalThresholdsResponse])
def update_signal_thresholds(body: SignalThresholdsUpdate, db: Annotated[Session, Depends(get_db)]) -> dict:
    """更新 Early Signal 偵測門檻。偵測每一輪開頭從資料庫讀門檻，存進去之後的下一輪就生效（App 與背景收集器都是）。"""
    from services.anomaly_detector import save_thresholds, get_thresholds
    updates = body.model_dump(exclude_none=True)
    if updates:
        save_thresholds(updates, db)
    thresholds = get_thresholds(db)
    return success_response(data=SignalThresholdsResponse(**thresholds))


# --- 快取清除 ---

@router.post("/clear-cache", response_model=ApiResponse[dict])
async def clear_cache() -> dict:
    """
    清除後端快取（目前為 no-op，實際快取清除由前端 React Query invalidation 執行）。
    """
    return success_response(data={"status": "ok"})


# --- 診斷資訊 ---

class AlertCheckProblem(BaseModel):
    """最近一輪沒做完的定時警報檢查：sidecar 的排程與啟動時那一輪。設定頁的立即檢查不記（結果由它自己的回應說），
    背景收集器是另一個行程，記在它自己的心跳。"""
    at: str
    # 沒檢查完的規則數；整輪中斷、數不出幾條時是 None（例如還沒逐條檢查就讀不到資料、規則失敗後連 rollback 也失敗、未預期的例外）
    failed_rule_count: int | None


class DiagnosticsResponse(BaseModel):
    """系統診斷資訊。"""
    version: str
    db_path: str
    db_size_mb: float
    total_repos: int
    total_snapshots: int
    last_snapshot_at: str | None
    uptime_seconds: float
    last_fetch_success: str | None
    last_fetch_failure: str | None
    last_fetch_error: str | None
    last_alert_check: str | None
    # 最近一輪定時警報檢查沒做完時才有值：只有最近做完的時間的話，分不出排程沒跑與每輪都有規則沒檢查完
    last_alert_check_problem: AlertCheckProblem | None
    last_backup: str | None
    # 前端的「抓取中」狀態要讀這個，而不是自己的 promise：手動觸發撞到排程中的
    # 抓取時 POST 會立刻返回，promise 結束了但抓取還在跑，畫面就會謊稱已完成
    fetch_in_progress: bool


@router.get("/diagnostics", response_model=ApiResponse[DiagnosticsResponse])
def get_diagnostics(db: Annotated[Session, Depends(get_db)]) -> dict:
    """取得系統診斷資訊：版本、資料庫狀態、排程健康狀態。"""
    from services.scheduler import get_scheduler_health

    from sqlalchemy.engine import make_url
    db_path_abs = make_url(DATABASE_URL).database or ""
    db_size = os.path.getsize(db_path_abs) / (1024 * 1024) if os.path.exists(db_path_abs) else 0
    # 家目錄換成 ~（隱藏使用者名稱）
    db_path_display = mask_home_dir(db_path_abs)

    total_repos = db.query(func.count(Repo.id)).scalar() or 0
    total_snapshots = db.query(func.count(RepoSnapshot.id)).scalar() or 0
    return success_response(data=DiagnosticsResponse(
        version=APP_VERSION,
        db_path=db_path_display,
        db_size_mb=round(db_size, 2),
        total_repos=total_repos,
        total_snapshots=total_snapshots,
        # 實際寫入時間、帶時區（為什麼見 latest_snapshot_written_at）。與隔壁 _ts_to_iso 產出的欄位是同一個契約
        last_snapshot_at=latest_snapshot_written_at(db),
        uptime_seconds=round(_time.monotonic() - _START_TIME, 1),
        **_format_scheduler_health(get_scheduler_health()),
    ))


def _format_scheduler_health(health: dict) -> dict:
    """將 scheduler 的 Unix timestamp 轉為 ISO 字串。"""

    def _iso(ts: float) -> str:
        return datetime.fromtimestamp(ts, tz=timezone.utc).isoformat()

    def _ts_to_iso(ts: float | None) -> str | None:
        return _iso(ts) if ts else None

    # last_backup 不讀記憶體：備份是每天凌晨兩點的 cron，而 _scheduler_health
    # 重啟就歸零，所以當天重開過 App 這一格就會顯示「—」。2026-08-23 實測：
    # 當天 02:00 明明成功備份了、檔案就在目錄裡，畫面卻說沒有備份。
    # 檔案系統才是這個問題的答案來源。
    #
    # 另外兩個欄位維持讀記憶體：last_fetch_success 由啟動時那一輪收集（services/collection.py）
    # 一分鐘內就填上，last_alert_check 的 interval 也夠密——只有「一天一次」的
    # 備份會長時間停在空值。
    from sqlalchemy.engine import make_url
    from services.backup import find_latest_backup
    # noinspection PyBroadException
    try:
        latest_backup = find_latest_backup(make_url(DATABASE_URL).database or "")
    except Exception:  # 診斷頁不該因為讀不到備份目錄就整個掛掉
        latest_backup = None

    from services.scheduler import fetch_all_lock

    alert_failure = health.get("last_alert_check_failure")
    alert_problem = (
        AlertCheckProblem(
            at=_iso(alert_failure),
            failed_rule_count=health.get("last_alert_check_failed_rules"),
        )
        if alert_failure
        else None
    )

    return {
        "fetch_in_progress": fetch_all_lock.locked(),
        "last_fetch_success": _ts_to_iso(health.get("last_fetch_success")),
        "last_fetch_failure": _ts_to_iso(health.get("last_fetch_failure")),
        "last_fetch_error": health.get("last_fetch_error"),
        "last_alert_check": _ts_to_iso(health.get("last_alert_check")),
        "last_alert_check_problem": alert_problem,
        "last_backup": latest_backup.isoformat() if latest_backup else None,
    }


# --- 日誌匯出 ---

@router.get("/logs", response_model=ApiResponse[dict])
def get_recent_logs() -> dict:
    """取得最近的日誌（範圍與遮掉的內容見 services/log_export.py）。"""
    log_dir = str(get_app_data_dir())
    log_file = os.path.join(log_dir, "starscope.log")

    if not os.path.exists(log_file):
        return success_response(data={"logs": "", "success": False, "reason": "no_file"})

    try:
        return success_response(data={"logs": read_recent_log(log_file), "success": True})
    except OSError as e:
        logger.exception(f"[設定] 日誌讀取失敗: {e}")
        raise HTTPException(status_code=500, detail=f"日誌讀取失敗: {e}")


# --- 重設所有資料 ---

# body 只給 FastAPI 驗證（ResetDataConfirmation 的 validator 要求 confirm == "RESET"），函式本體不用它
# noinspection PyUnusedParameter
@router.post("/reset-data", response_model=ApiResponse[ResetDataResponse])
def reset_all_data(body: ResetDataConfirmation, db: Annotated[Session, Depends(get_db)]) -> dict:
    """
    刪除所有追蹤資料（repos、快照、訊號、警報等）。
    保留 GitHub 憑證與應用程式設定。
    需要 body {"confirm": "RESET"} 以防止意外呼叫。
    """
    # 計算刪除前的 repo 數量
    repo_count = db.query(Repo).count()

    # 依外鍵相依順序刪除（避免外鍵約束衝突）
    db.query(TriggeredAlert).delete(synchronize_session=False)
    db.query(AlertRule).delete(synchronize_session=False)
    db.query(EarlySignal).delete(synchronize_session=False)
    db.query(ContextSignal).delete(synchronize_session=False)
    db.query(Signal).delete(synchronize_session=False)
    db.query(RepoSnapshot).delete(synchronize_session=False)
    db.query(SimilarRepo).delete(synchronize_session=False)
    db.query(RepoCategory).delete(synchronize_session=False)
    db.query(Repo).delete(synchronize_session=False)
    db.query(Category).delete(synchronize_session=False)
    db.commit()
    # 三張來源表清空後 id 從頭算，留著舊游標的話摘要會一直空到 id 追上舊值
    clear_cursor(db)
    # 星標同步留給設定頁的清單講的是剛刪掉的 repo
    delete_setting(AppSettingKey.STAR_SYNC_OUTCOME, db)
    # 之後加入的專案還沒檢查過訊號：留著的話儀表板會說「上次檢查了 N 個、沒有訊號」
    delete_setting(AppSettingKey.LAST_SIGNAL_DETECTION_AT, db)
    delete_setting(AppSettingKey.LAST_SIGNAL_DETECTION_CHECKED, db)
    # 追蹤清單清空後，之前因為已在追蹤而沒推薦的專案可以推了：今天的推薦是空的時要再產生
    delete_setting(AppSettingKey.FEED_GENERATED_FOR, db)

    return success_response(data=ResetDataResponse(status="reset", deleted_repos=repo_count))
