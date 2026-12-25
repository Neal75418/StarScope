"""
背景排程服務，用於定期資料抓取。
使用 APScheduler 按設定間隔執行工作。
"""

from __future__ import annotations

import asyncio
import logging
import os
import threading
import time as _time
import uuid
from collections.abc import MutableMapping
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from typing import Any

import httpx
from apscheduler.jobstores.sqlalchemy import SQLAlchemyJobStore
from apscheduler.schedulers.asyncio import AsyncIOScheduler
from apscheduler.triggers.cron import CronTrigger
from apscheduler.triggers.interval import IntervalTrigger
from sqlalchemy import create_engine, event, func, select as sa_select
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Query, Session, aliased

from constants import (
    CONTEXT_FETCH_INTERVAL_MINUTES,
    RELEASE_FETCH_INTERVAL_MINUTES,
    MAX_SNAPSHOT_RETENTION_DAYS,
    MIN_SNAPSHOT_RETENTION_DAYS,
)
from db.database import DATABASE_URL, get_db_session
from db.models import AppSettingKey, Repo, RepoSnapshot
from services.context_fetcher import fetch_all_context_signals, hn_fetched_recently
from services.feed_generator import generate_feed
from services.release_fetcher import fetch_all_releases, fetched_recently
from services.github import (
    GitHubAPIError,
    GitHubRateLimitError,
    core_rate_limited_until,
    fetch_repo_data,
    get_github_service,
    note_core_rate_limit,
)
from services.alerts import check_all_alerts
from services.snapshot import parse_snapshot_retention_days, update_repo_from_github
from services.backup import backup_database
from services.settings import get_setting, set_setting
from schemas.time import to_utc_iso
from utils.errors import describe_failure
from utils.time import local_time_text, local_today, utc_now

logger = logging.getLogger(__name__)


class _JobLogger(logging.LoggerAdapter):
    """一輪排程工作的 logger：建立時產生 correlation ID（job_id），每則訊息前面自動加上「[排程] [job_id]」。

    LoggerAdapter 預設只把 extra 掛在 LogRecord 上，全域的日誌格式沒有 %(job_id)s，所以在 process() 直接寫進訊息。
    用它寫的訊息不要再自己寫這兩個標記，否則會出現兩次
    """

    def __init__(self) -> None:
        job_id = uuid.uuid4().hex[:8]
        super().__init__(logger, {"job_id": job_id})
        self.job_id = job_id

    def process(self, msg: Any, kwargs: MutableMapping[str, Any]) -> tuple[Any, MutableMapping[str, Any]]:
        msg, kwargs = super().process(msg, kwargs)
        return f"[排程] [{self.job_id}] {msg}", kwargs


@contextmanager
def _job_context(job_name: str):
    """
    為排程工作建立 _JobLogger，記下開始、完成或異常結束。
    用 yield 出來的 logger 寫的訊息都帶 job_id；工作裡呼叫的其他函式用自己的 logger 寫的不帶。
    """
    job_logger = _JobLogger()
    job_logger.info(f"{job_name} 開始")
    try:
        yield job_logger
    except Exception:
        job_logger.exception(f"{job_name} 異常結束")
        raise
    else:
        job_logger.info(f"{job_name} 完成")


# 全域排程器實例
_scheduler: AsyncIOScheduler | None = None
_scheduler_lock = threading.Lock()

# Single-flight guard：防止 router / scheduler / startup 同時跑全量抓取
fetch_all_lock = asyncio.Lock()

# Repo 連續失敗計數器（記憶體內，重啟後歸零）
_repo_failure_counts: dict[int, int] = {}
_failure_counts_lock = threading.Lock()

# 排程健康狀態追蹤（記憶體內，只有這個行程的；背景收集器是另一個行程，它跑的工作記在自己的心跳）
_scheduler_health: dict[str, float | int | str | None] = {
    # 只記失敗：最近一次抓到的時間從快照算（snapshot.tracked_repos_fetched_at）。沒有失敗的一輪會清掉 last_fetch_error
    "last_fetch_failure": None,
    "last_fetch_error": None,
    "last_alert_check": None,
    # 最近一輪沒做完的時間與沒檢查完的規則數（整輪失敗時條數是 None）；之後有一輪全部檢查完就清掉
    "last_alert_check_failure": None,
    "last_alert_check_failed_rules": None,
    "last_backup": None,
}
_health_lock = threading.Lock()


def _update_health(**kwargs: float | int | str | None) -> None:
    """更新排程健康狀態（執行緒安全）。"""
    with _health_lock:
        _scheduler_health.update(kwargs)


def get_scheduler_health() -> dict[str, float | int | str | None]:
    """取得排程器健康狀態。"""
    with _health_lock:
        return dict(_scheduler_health)


FAILURE_ALERT_THRESHOLD = 5  # 連續失敗 N 次後記錄 WARNING

# 同時對 GitHub 發出的抓取請求數。保守值：主要配額（5000/hr）與併發無關，
# 但 GitHub 對「短時間大量並行請求」有 secondary rate limit，官方建議不要過度並行。
FETCH_CONCURRENCY = 5


def get_scheduler() -> AsyncIOScheduler:
    """取得全域排程器實例（使用 SQLAlchemy jobstore 持久化）。"""
    global _scheduler
    # 走區域變數：模組全域是 Optional，型別檢查看不到 with 區塊裡的收窄
    scheduler = _scheduler
    if scheduler is None:
        with _scheduler_lock:
            scheduler = _scheduler
            if scheduler is None:
                jobstore_engine = create_engine(
                    DATABASE_URL,
                    connect_args={"check_same_thread": False, "timeout": 30},
                    # 錯誤訊息不附 SQL 參數的值，理由見 db/database.py 的 create_app_engine
                    hide_parameters=True,
                )
                # journal_mode 與 foreign_keys 跟主 engine 設成一樣（主 engine 另外設了 cache_size），
                # 避免 journal mode 不一致導致鎖衝突
                @event.listens_for(jobstore_engine, "connect")
                def _set_jobstore_pragma(dbapi_conn, _conn_record):
                    cursor = dbapi_conn.cursor()
                    cursor.execute("PRAGMA journal_mode=WAL")
                    cursor.execute("PRAGMA foreign_keys=ON")
                    cursor.close()
                jobstores = {
                    "default": SQLAlchemyJobStore(engine=jobstore_engine),
                }
                scheduler = _scheduler = AsyncIOScheduler(jobstores=jobstores)
    return scheduler


def _track_repo_failure(repo_id: int, full_name: str, reason: str) -> None:
    """累計 repo 連續失敗的次數，每滿 FAILURE_ALERT_THRESHOLD 次記一次 WARNING。"""
    with _failure_counts_lock:
        count = _repo_failure_counts.get(repo_id, 0) + 1
        _repo_failure_counts[repo_id] = count

    if count == FAILURE_ALERT_THRESHOLD:
        logger.warning(
            f"[排程] {full_name} 已連續失敗 {count} 次，"
            f"最近原因: {reason[:200]}"
        )
    elif count > FAILURE_ALERT_THRESHOLD and count % FAILURE_ALERT_THRESHOLD == 0:
        logger.warning(
            f"[排程] {full_name} 持續失敗中（共 {count} 次），"
            f"最近原因: {reason[:200]}"
        )


def _build_need_fetch_query(
    db: Session,
    skip_recent_minutes: int,
    log: logging.LoggerAdapter,
) -> tuple[Query[Repo], int, int] | None:
    """建立需要抓取的 repo 查詢，跳過近期已抓取的項目。

    Returns:
        ``(need_fetch_query, total_count, skipped_count)`` tuple，或
        ``None``（當監控清單為空時）。

        - ``need_fetch_query``: 需要抓取的 repo 查詢
        - ``total_count``: 監控清單中的 repo 總數
        - ``skipped_count``: 固定是 0；跳過幾個由呼叫端從抓取結果反推（少一次 COUNT 查詢）
    """
    recent_threshold = utc_now() - timedelta(minutes=skip_recent_minutes)

    # 子查詢：近期已抓取的 repo ID（將被跳過）。只看抓取寫下的列：回填新建的列 fetched_at 是回填當下（RepoSnapshot.observed）
    recently_fetched_ids = (
        db.query(RepoSnapshot.repo_id)
        .filter(RepoSnapshot.observed)
        .group_by(RepoSnapshot.repo_id)
        .having(func.max(RepoSnapshot.fetched_at) > recent_threshold)
        .subquery()
    )

    need_fetch_query = (
        db.query(Repo)
        .filter(Repo.id.notin_(db.query(recently_fetched_ids.c.repo_id)))
    )

    total_count = db.query(func.count(Repo.id)).scalar() or 0

    if total_count == 0:
        log.info("監控清單無 repo，跳過抓取")
        return None

    # skipped_count 在 job 完成後從結果反推，避免額外的 COUNT 查詢
    return need_fetch_query, total_count, 0


def _apply_fetched_repo_data(
    repo: Repo,
    github_data: dict | None,
    db: Session,
    log: logging.LoggerAdapter,
) -> bool:
    """把抓回來的資料寫入 DB。**必須序列呼叫**——Session 不是 coroutine-safe。"""
    repo_id = int(repo.id)
    try:
        if github_data:
            # 原子性地更新中繼資料 + 快照 + 訊號
            update_repo_from_github(repo, github_data, db)

            # 成功時重置失敗計數
            with _failure_counts_lock:
                _repo_failure_counts.pop(repo_id, None)
            log.debug(f"已抓取 {repo.full_name}")
            return True
        else:
            _track_repo_failure(repo_id, repo.full_name, "資料為空")
            return False

    except (GitHubAPIError, SQLAlchemyError) as e:
        db.rollback()
        _track_repo_failure(repo_id, repo.full_name, str(e))
        log.exception(f"抓取 {repo.full_name} 失敗: {e}")
        return False
    except Exception as e:
        # 未預期的錯誤：記錄為 critical 但繼續處理其他 repos
        db.rollback()
        _track_repo_failure(repo_id, repo.full_name, str(e))
        log.critical(f"抓取 {repo.full_name} 未預期錯誤: {e}", exc_info=True)
        return False


def _snapshot_retention_days(log: logging.LoggerAdapter) -> int | None:
    """設定頁的快照保留天數，沒設定過用預設值。

    讀設定丟例外、或存的值不是設定頁能設的範圍內的整數時，用 log 記一行 WARNING、回 None：呼叫端這一輪不清，下一輪再讀。
    不退回預設值：設的天數比預設長時，照預設刪會永久刪掉使用者要留的快照。
    排程的快照清理與每一輪收集的清理（cleanup_snapshots_for_collection）都從這裡讀，兩條路照同一個天數刪、讀不到時都不刪
    """
    try:
        with get_db_session() as db:
            value = get_setting(AppSettingKey.SNAPSHOT_RETENTION_DAYS, db)
    except Exception as e:
        log.warning(f"讀取快照保留天數失敗，這一輪不清理快照: {e}")
        return None
    days = parse_snapshot_retention_days(value)
    if days is None:
        log.warning(
            f"快照保留天數的設定值 {value!r} 不是 {MIN_SNAPSHOT_RETENTION_DAYS}–{MAX_SNAPSHOT_RETENTION_DAYS} "
            f"之間的整數，這一輪不清理快照"
        )
        return None
    return days


def _cleanup_snapshots_job() -> None:
    """排程的快照清理，每 24 小時一次：給連續開著的 App。

    APScheduler 每次啟動都從「現在＋24 小時」重新計時，App 沒連續開滿 24 小時就輪不到它；App 啟動與背景收集器的每一輪
    收集都會清（cleanup_snapshots_for_collection），不靠這一條。清理失敗時 cleanup_old_snapshots 自己記了 traceback；
    保留天數讀不到或存的值不合法時 _snapshot_retention_days 記了 WARNING，這一次不清
    """
    with _job_context("快照清理") as log:
        retention_days = _snapshot_retention_days(log)
        if retention_days is not None:
            cleanup_old_snapshots(retention_days)


def cleanup_snapshots_for_collection() -> str | None:
    """每一輪收集（App 啟動、背景收集器）的最後一步：照設定的保留天數清理快照。

    回傳沒清成時的一句說明（背景收集器併進心跳；App 啟動不看），清完或沒得刪時回 None。保留天數讀不到或存的值不合法時
    這一輪不清，也算沒清成。
    不看距上次清理多久：刪的是日期早於「今天減保留天數」的列，同一天裡清過一次之後，下一輪通常沒得刪，只花讀設定與一次
    走索引的 DELETE（150 個 repo × 730 天實測約 3 ms；舊日期的回填列每一輪都會掃過，有十萬列時約 30 ms）。
    不用 _job_context：背景收集器每小時一輪、幾乎每輪都沒得刪，開始與完成那兩行會讓沒有輪替的 jobs.log 每輪多兩行。
    沒得刪時不寫日誌；刪到東西時 cleanup_old_snapshots 記刪了幾筆（寫清理時間的 set_setting 另記一行），失敗時記 traceback；
    保留天數讀不到或不合法時記的那一行帶這一步的 job_id
    """
    retention_days = _snapshot_retention_days(_JobLogger())
    if retention_days is None or cleanup_old_snapshots(retention_days) is None:
        return "snapshot cleanup failed"
    return None


async def fetch_all_repos_job(skip_recent_minutes: int = 30) -> dict[str, int | str] | None:
    """
    背景工作：抓取追蹤清單中所有 repo。
    根據設定的間隔定期執行。
    使用 fetch_all_lock 防止與手動觸發的全量抓取（router）同時跑。

    Args:
        skip_recent_minutes: 跳過此分鐘數內已抓取的 repo（預設 30）。
                           避免重啟後重複抓取。
    """
    if fetch_all_lock.locked():
        logger.info("[排程] 全量抓取已在執行中，跳過此次排程")
        return None

    async with fetch_all_lock:
        return await fetch_all_repos_holding_lock(skip_recent_minutes, background=True)


class _NotSent(Exception):
    """這一輪已經被 GitHub 限流或拒絕了 token，這個 repo 沒有打。"""


async def fetch_all_repos_holding_lock(
    skip_recent_minutes: int = 30, *, background: bool = False
) -> dict[str, int | str]:
    """全量抓取的實作。呼叫端必須已持有 fetch_all_lock：沒有人持有時丟 RuntimeError（不用 assert，python -O 會拿掉）。
    asyncio.Lock 的 locked() 只看有沒有人拿著、不看是誰：別的呼叫端持有鎖時這裡照樣放行，誰持有仍靠呼叫端自己守。

    排程走 fetch_all_repos_job（撞到進行中的就跳過）；手動「全部重新整理」在 router 裡，撞到進行中的回 409、
    沒撞到就拿鎖呼叫這裡——兩條路共用同一份實作，診斷頁的抓取時間、早期訊號偵測與失敗處理才會一致。
    background：token 已經被 GitHub 拒絕過（GitHubService.token_rejected）、或還在 GitHub 限流的期間
    （core_rate_limited_until）時整輪不送。手動的照送：使用者自己按的不該默默不做。token 被拒之後手動的成功了，
    背景也跟著恢復；限流的期間不會因為手動的成功而提早結束。
    被 core 配額限流而停下時，手動的也記下到什麼時候：碰到的是同一份配額
    """
    if not fetch_all_lock.locked():
        raise RuntimeError("fetch_all_repos_holding_lock 要在持有 fetch_all_lock 時呼叫")
    log = _JobLogger()
    kind = "排程" if background else "手動"
    log.info(f"開始{kind}抓取所有 repo...")

    with get_db_session() as db:
        try:
            result = _build_need_fetch_query(db, skip_recent_minutes, log)
            if result is None:
                return {"success": 0, "errors": 0, "skipped": 0}
            need_fetch_query, total_count, _ = result

            success_count = 0
            error_count = 0

            # 先載入完整清單再迭代，避免 yield_per streaming cursor 在
            # 單一 repo rollback 後失效導致後續 repo 全被跳過
            repos_to_fetch = need_fetch_query.all()

            # 背景的這一輪在 GitHub 限流期間不送。每個 repo 都剛抓過時本來就不送，不算被擋
            paused_until = (
                core_rate_limited_until(db, authenticated=get_github_service().sends_token)
                if background and repos_to_fetch else None
            )
            if paused_until is not None:
                shown = local_time_text(paused_until)
                log.info(f"GitHub 限流中，{shown} 之前不在背景抓取，這一輪 {len(repos_to_fetch)} 個 repo 沒有抓")
                # 重開 app 之後這個行程沒有被限流的那一輪可看：診斷頁要說是限流、到什麼時候
                _update_health(last_fetch_failure=_time.time(), last_fetch_error=f"GitHub 速率限制，{shown} 之前不在背景抓取")
                # 沒送出的算在 errors 裡（同停下時沒打的）；collector 的心跳看 rate_limited_until 說到什麼時候
                return {
                    "success": 0, "errors": len(repos_to_fetch), "skipped": total_count - len(repos_to_fetch),
                    "rate_limited_until": shown,
                }

            # 網路併發、DB 寫入序列。
            # 序列抓取時整輪的時間 = repo 數 × 單次往返（100 個 repo 約 25 秒）。GitHub 的 5000/hr 配額
            # 不受併發影響（請求總數不變），真正要避開的是 secondary rate limit，
            # 所以用小的 Semaphore 而不是無限併發。
            # 寫入不能一起併發：Session 既非 thread-safe 也非 coroutine-safe。
            sem = asyncio.Semaphore(FETCH_CONCURRENCY)
            # 一碰到限流或 token 被拒（401）就停：剩下的 repo 只會拿到同一個錯誤。GitHub 文件明講限流期間繼續送請求
            # 可能讓這個整合被封鎖；無效的驗證送多了，GitHub 會暫時連正確的 token 也拒絕。沒打的 repo 留給下一輪
            rate_limited = asyncio.Event()
            auth_rejected = asyncio.Event()
            if background and get_github_service().token_rejected:
                auth_rejected.set()

            async def _fetch_one(r: Repo) -> tuple[Repo, dict | None, Exception | None]:
                async with sem:
                    if rate_limited.is_set() or auth_rejected.is_set():
                        return r, None, _NotSent()
                    try:
                        return r, await fetch_repo_data(r.owner, r.name, github_id=r.github_id), None
                    except GitHubRateLimitError as exc:
                        rate_limited.set()
                        return r, None, exc
                    except GitHubAPIError as exc:
                        if exc.status_code == 401:
                            auth_rejected.set()
                        return r, None, exc
                    except Exception as exc:  # 單一 repo 失敗不影響其他人
                        return r, None, exc

            fetched = await asyncio.gather(*(_fetch_one(r) for r in repos_to_fetch))

            not_attempted = 0
            for repo, github_data, fetch_error in fetched:
                if isinstance(fetch_error, _NotSent):
                    # 沒打的 repo 不累計連續失敗：限流幾輪之後，每個 repo 都會被誤報成持續失敗
                    not_attempted += 1
                    error_count += 1
                elif fetch_error is not None:
                    reason = describe_failure(fetch_error)
                    _track_repo_failure(int(repo.id), repo.full_name, reason)
                    if isinstance(fetch_error, (GitHubAPIError, httpx.HTTPError)):
                        # GitHub 端或網路的失敗是預期中的狀況：留下原因就夠，不必每筆印 traceback
                        log.warning(f"抓取 {repo.full_name} 失敗: {reason}")
                    else:
                        log.error(
                            f"抓取 {repo.full_name} 失敗: {reason}",
                            exc_info=fetch_error,
                        )
                    error_count += 1
                elif _apply_fetched_repo_data(repo, github_data, db, log):
                    success_count += 1
                else:
                    error_count += 1

            # 被 core 配額限流時記下到什麼時候：之後的背景工作（同一個行程接著跑的抓新版本、重開 app、背景收集器）
            # 在那之前不送
            note_core_rate_limit((fetch_error for _, _, fetch_error in fetched), db)
            if not_attempted:
                reason = "速率限制" if rate_limited.is_set() else "拒絕了 token（401）"
                log.warning(f"GitHub {reason}，這一輪還有 {not_attempted} 個 repo 沒有抓")

            # skipped_count 從結果反推，避免額外 COUNT 查詢
            skipped_count = total_count - success_count - error_count

            log.info(
                f"{kind}抓取完成: {success_count} 成功、"
                f"{error_count} 失敗、{skipped_count} 跳過 (近期已抓取)"
            )
            if error_count == 0:
                _update_health(last_fetch_error=None)
            elif rate_limited.is_set():
                _update_health(
                    last_fetch_failure=_time.time(),
                    last_fetch_error=f"GitHub 速率限制，{error_count} repos 未更新",
                )
            elif auth_rejected.is_set():
                _update_health(
                    last_fetch_failure=_time.time(),
                    last_fetch_error=f"GitHub 拒絕了 token（授權失效），{error_count} repos 未更新",
                )
            else:
                _update_health(last_fetch_failure=_time.time(), last_fetch_error=f"{error_count} repos 抓取失敗")
            counts: dict[str, int | str] = {
                "success": success_count, "errors": error_count, "skipped": skipped_count,
            }
            # collector 的心跳只看得到 counts：不標出來的話，停下造成的「全部失敗」看起來像斷網
            if rate_limited.is_set():
                counts["rate_limited"] = 1
            if auth_rejected.is_set():
                counts["auth_rejected"] = 1

            # 早期訊號偵測掛在這裡，而不是自己一個排程任務，理由有兩個：
            #
            # 1. **輸入新鮮度**：偵測吃的正是上面剛寫進去的快照與訊號。獨立排程
            #    可能在舊資料上跑。
            # 2. **啟動時就會跑**：APScheduler 的 IntervalTrigger 不會在啟動當下
            #    觸發，要等第一個間隔過完。而這個 job 在 App 啟動時那一輪收集
            #    （services/collection.py）裡就會跑，掛在這裡等於同時拿到
            #    「啟動」與「定期」兩條路徑（背景收集器跑的也是那一輪）。
            #
            # 這裡是 run_detection 唯一的呼叫端：拿掉的話不會再有新的訊號，既有的過期（3 或 7 天）後，記過偵測完成時間的
            # 資料庫一直顯示「上次檢查了 N 個專案，目前沒有訊號」，看不出偵測停了。成本：94 個 repo 實測 22 ms。
            try:
                from services.anomaly_detector import run_detection
                detection = run_detection(db)
                if detection.get("save_failed"):
                    # 「偵測到但存不進去」不能報成「寫入 0 個」：early_signals 是空的時候
                    # 畫面上看不出任何異常，報成 0 個的話它會在沒人發現的情況下一直空著
                    log.error(
                        f"早期訊號偵測: 偵測到訊號但儲存失敗 {detection['by_type']}"
                    )
                else:
                    log.info(
                        f"早期訊號偵測: 掃描 {detection['repos_scanned']} 個 repo、"
                        f"寫入 {detection['signals_detected']} 個訊號 {detection['by_type']}"
                    )
            except Exception as e:
                # 偵測失敗不該讓整輪抓取算失敗——抓到的資料已經寫進去了
                log.warning(f"早期訊號偵測失敗: {e}", exc_info=True)

            return counts

        except SQLAlchemyError as e:
            # 整輪層級的資料庫錯誤：多半發生在讀追蹤清單時；迴圈中途重新載入 repo 時也會走到這裡，
            # 那時前面的 repo 可能已經寫入。個別 repo 的 GitHub 錯誤都在上面接住了
            log.exception(f"資料庫錯誤: {e}")
            _update_health(last_fetch_failure=_time.time(), last_fetch_error=str(e)[:200])
            # 可恢復的錯誤，不中斷排程；但呼叫端（無頭收集器的心跳）需要知道這輪沒成
            return {"success": 0, "errors": 0, "skipped": 0, "job_error": str(e)[:120]}
        except KeyboardInterrupt:
            log.info("收到中斷信號")
            raise
        except Exception as e:
            log.critical(f"未預期的嚴重錯誤: {e}", exc_info=True)
            raise


def check_alerts_job() -> str | None:
    """
    背景工作：檢查警報規則並觸發通知。
    在資料抓取後執行。回傳沒有全部完成時的一句說明（背景收集器併進心跳；排程不看回傳值），全部檢查完回 None
    """
    with _job_context("檢查警報規則") as log:
        with get_db_session() as db:
            try:
                result = check_all_alerts(db)
                triggered = result.triggered

                problem: str | None = None
                if result.failed_rule_ids:
                    # 不記為已檢查：診斷頁的「最近做完的定時警報檢查」會說剛檢查過
                    log.error(
                        f"{len(result.failed_rule_ids)} 條規則沒有檢查完"
                        f"（rule id: {result.failed_rule_ids}），這輪不記為已檢查"
                    )
                    problem = f"alert rules not checked: {len(result.failed_rule_ids)}"
                    _update_health(
                        last_alert_check_failure=_time.time(),
                        last_alert_check_failed_rules=len(result.failed_rule_ids),
                    )
                else:
                    _update_health(
                        last_alert_check=_time.time(),
                        last_alert_check_failure=None,
                        last_alert_check_failed_rules=None,
                    )
                if triggered:
                    log.info(f"已觸發 {len(triggered)} 個警報")
                else:
                    log.debug("無警報觸發")
                return problem

            except SQLAlchemyError as e:
                log.exception(f"檢查警報資料庫錯誤: {e}")
                _update_health(last_alert_check_failure=_time.time(), last_alert_check_failed_rules=None)
                return "alert check failed"
            except Exception as e:
                log.critical(f"檢查警報未預期錯誤: {e}", exc_info=True)
                _update_health(last_alert_check_failure=_time.time(), last_alert_check_failed_rules=None)
                return "alert check failed"


async def fetch_context_signals_job(*, skip_if_recent: bool = False) -> str | None:
    """
    背景工作：為所有 repo 抓取情境訊號。
    從 Hacker News 抓取並執行清理。回傳沒有全部做完時的一句說明（背景收集器併進心跳；排程不看回傳值），都做完、
    或因為剛查過而跳過時回 None

    skip_if_recent：距上次整批查詢還不到排程間隔就跳過（見 hn_fetched_recently）。App 啟動與背景收集器帶 True；
    排程登記時不帶，每個間隔照查
    """
    log = _JobLogger()
    log.info("開始排程抓取上下文訊號...")

    with get_db_session() as db:
        try:
            if skip_if_recent and hn_fetched_recently(db):
                log.info(f"距上次 HN 抓取未滿 {CONTEXT_FETCH_INTERVAL_MINUTES} 分鐘，這次跳過")
                return None
            result = await fetch_all_context_signals(db)
            # 明講「新增」：這個數字是本輪新存下的訊號數，穩定運轉時本來就會是 0
            # （故事早就存過了）。只寫「HN=0」會讓一個健康的系統看起來像什麼都沒抓到。
            log.info(
                "上下文訊號抓取完成: "
                f"掃描 {result['repos_processed']} 個 repo、"
                f"新增 HN 訊號 {result['new_hn_signals']} 筆、"
                f"錯誤={result['errors']}"
            )

            from services.context_fetcher import cleanup_old_context_signals
            cleanup_stats = cleanup_old_context_signals(db)
            if cleanup_stats["deleted_by_age"] > 0 or cleanup_stats["deleted_by_limit"] > 0:
                log.info(f"上下文訊號清理: {cleanup_stats}")
            if result["errors"]:
                return f"{result['errors']}/{result['repos_processed']} HN fetch failed"
            return None
        except SQLAlchemyError as e:
            log.exception(f"上下文訊號資料庫錯誤: {e}")
            return "HN fetch failed"
        except Exception as e:
            log.critical(f"上下文訊號未預期錯誤: {e}", exc_info=True)
            return "HN fetch failed"


async def fetch_releases_job(*, skip_if_recent: bool = False) -> str | None:
    """背景工作：抓取所有 repo 的最新版本。

    回傳沒有全部抓到時的一句說明（背景收集器併進心跳；排程不看回傳值）；都抓到、或因為剛抓過而跳過時回 None

    skip_if_recent：距上次抓取還不到排程間隔就跳過（見 fetched_recently）。App 啟動與背景收集器帶 True；
    排程登記時不帶，每個間隔照抓。
    叫它的都是背景（排程、App 啟動、背景收集器）：GitHub 限流期間（core_rate_limited_until）一律跳過，回的說明說到什麼時候
    """
    log = _JobLogger()
    log.info("開始抓取新版本...")

    with get_db_session() as db:
        try:
            if skip_if_recent and fetched_recently(db):
                log.debug("距上次抓取未滿間隔，跳過")
                return None
            paused_until = core_rate_limited_until(db, authenticated=get_github_service().sends_token)
            if paused_until is not None:
                shown = local_time_text(paused_until)
                log.info(f"GitHub 限流中，{shown} 之前不抓新版本，這次跳過")
                return f"release fetch skipped; GitHub rate limited until {shown}"
            result = await fetch_all_releases(db)
            # 明講「新增」：穩定運轉時本來就會是 0（版本早就存過了）。
            # 沒發過版的 repo 單獨算一欄，那是常態不是失敗——94 個裡有 34 個
            log.info(
                "新版本抓取完成: "
                f"掃描 {result['repos_processed']} 個 repo、"
                f"新增 {result['new_releases']} 個版本、"
                f"未發過版 {result['repos_without_releases']} 個、"
                f"錯誤={result['errors']}"
            )
            if result["errors"]:
                # 停下來的那一輪，沒送出的也算在 errors 裡：不說明的話看起來像斷網
                cause = (
                    "; GitHub rate limited" if result.get("rate_limited")
                    else "; GitHub token rejected" if result.get("auth_rejected")
                    else ""
                )
                return f"{result['errors']}/{result['repos_processed']} release fetch failed{cause}"
            return None
        except SQLAlchemyError as e:
            log.exception(f"新版本資料庫錯誤: {e}")
            return "release fetch failed"
        except Exception as e:
            log.critical(f"新版本未預期錯誤: {e}", exc_info=True)
            return "release fetch failed"


async def generate_feed_job() -> None:
    """
    背景工作：每日產生 For You feed。
    當日已存在 feed、或已經用同一組興趣與排除字詞產生過時，generate_feed 內部直接跳過（不重打 GitHub API）；
    當日每個興趣都已經被 GitHub 拒收時也不重打，照樣拋出、記成下面的 ERROR。
    """
    log = _JobLogger()
    log.info("開始產生每日 feed...")

    with get_db_session() as db:
        try:
            github = get_github_service()
            # feed_date 用本機日期（cron 觸發時區）而非 UTC 日期，
            # 才能與使用者查詢 /api/feed 時用的日期鍵一致（見 utils/time.local_today）
            count = await generate_feed(db, github, local_today())
            log.info(f"每日 feed 產生完成: 寫入 {count} 條")
        # 每個興趣都沒搜到，或搜到一部分之後授權失效、一筆都沒寫入時，generate_feed 會拋出搜尋的錯誤（見 generate_feed
        # 的 unsearched_error、token_rejected）：連不上 GitHub 也是預期中的失敗，不記成未預期
        except (GitHubAPIError, httpx.HTTPError, SQLAlchemyError) as e:
            log.exception(f"資料庫/API 錯誤: {e}")
        except Exception as e:
            log.critical(f"未預期錯誤: {e}", exc_info=True)


def cleanup_old_snapshots(retention_days: int = 90) -> int | None:
    """
    刪掉日期早於「今天（UTC）減保留天數」的快照，防止資料庫無限增長。只刪抓取寫下的列（RepoSnapshot.observed）。

    回填（routers/star_history.py）新建的列不刪：那是使用者按「回填歷史」要的舊日子，照保留天數刪的話，按完下一輪收集就沒了。
    只有按回填才會多，不會自己一直長（超過 5000 顆星的 repo 不給回填）。回填時本來就有的抓取列照樣會過期，
    之後曲線中間會空一段，再按一次回填就補回來。

    每個 repo 日期最新的那一列一律留著，不管多舊：目前的星數讀的是最新日期那一列（services/queries.py），
    封存或一直抓不到的 repo 才不會整個沒有資料。看日期、不看 id：回填新建的舊日期列 id 比抓取寫下的大。
    (repo_id, snapshot_date) 唯一，最新日期只有一列。

    Args:
        retention_days: 快照保留天數（預設 90 天）

    Returns:
        刪掉幾列，沒得刪是 0；資料庫出錯時 None（已 rollback、記了 traceback）：呼叫端要分得出「沒得刪」與「沒清成」
    """
    with get_db_session() as db:
        try:
            cutoff = (utc_now() - timedelta(days=retention_days)).date()

            # 同一個 repo 最新的快照日期：日期比它早的才刪得到
            newer = aliased(RepoSnapshot)
            latest_date = (
                sa_select(func.max(newer.snapshot_date))
                .where(newer.repo_id == RepoSnapshot.repo_id)
                .scalar_subquery()
            )
            deleted = (
                db.query(RepoSnapshot)
                .filter(
                    RepoSnapshot.observed,
                    RepoSnapshot.snapshot_date < cutoff,
                    RepoSnapshot.snapshot_date < latest_date,
                )
                .delete(synchronize_session=False)
            )

            if deleted > 0:
                # 刪掉舊快照不會改變最新快照的寫入時間，所以另外記下清理時間，前端從同步狀態讀它（跟刪除一起 commit）
                set_setting(AppSettingKey.LAST_SNAPSHOT_CLEANUP_AT, to_utc_iso(utc_now()), db)
            db.commit()

            if deleted > 0:
                logger.info(f"[排程] 快照清理: 刪除 {deleted} 筆超過 {retention_days} 天的快照")

            return int(deleted)
        except SQLAlchemyError as e:
            db.rollback()
            logger.exception(f"[排程] 快照清理失敗: {e}")
            return None


def backup_job() -> None:
    """資料庫備份工作（模組層級，供 APScheduler 序列化引用）。"""
    try:
        from sqlalchemy.engine import make_url
        db_file = make_url(DATABASE_URL).database or ""

        # 如果是記憶體資料庫或測試環境則跳過
        if db_file == ":memory:" or os.getenv("ENV") == "test":
            logger.debug("[排程] 跳過備份（記憶體資料庫或測試環境）")
            return

        logger.info(f"[排程] 開始資料庫備份: {db_file}")
        backup_path = backup_database(db_file, retention_days=7)

        if backup_path:
            logger.info(f"[排程] 資料庫備份成功: {backup_path}")
            _update_health(last_backup=_time.time())
        else:
            logger.error("[排程] 資料庫備份失敗")

    except (OSError, IOError) as e:
        logger.exception(f"[排程] 資料庫備份檔案操作錯誤: {e}")
    except Exception as e:
        logger.critical(f"[排程] 資料庫備份未預期錯誤: {e}", exc_info=True)


def _register_fetch_job(scheduler, interval_minutes: int) -> None:
    """註冊資料抓取工作。"""
    scheduler.add_job(
        fetch_all_repos_job,
        trigger=IntervalTrigger(minutes=interval_minutes),
        id="fetch_all_repos",
        name="Fetch all repos from GitHub",
        replace_existing=True,
        max_instances=1,  # 防止重複執行
    )


def alert_check_trigger(interval_minutes: int) -> IntervalTrigger:
    """警報檢查的觸發器：1 分鐘後跑第一次，之後每 interval_minutes 分鐘一次。

    start_date 要帶時區：不帶的話 APScheduler 把它當成本機時間，拿 utc_now() 來用就會差一個時區
    """
    return IntervalTrigger(
        minutes=interval_minutes,
        start_date=datetime.now(timezone.utc) + timedelta(minutes=1),
    )


def _register_alert_job(scheduler, interval_minutes: int) -> None:
    """註冊警報檢查工作，間隔跟抓取相同：登記後 1 分鐘跑第一次，之後每輪排在定時抓取開始後 1 分鐘，不等抓取做完。

    啟動時那一輪收集（run_collection_cycle）自己會檢查一次，不靠這個排程。
    """
    scheduler.add_job(
        check_alerts_job,
        trigger=alert_check_trigger(interval_minutes),
        id="check_alerts",
        name="Check alert rules",
        replace_existing=True,
        max_instances=1,
    )


def _register_context_job(scheduler) -> None:
    """註冊情境訊號工作（每 30 分鐘執行）。

    不帶 skip_if_recent：排程自己就是那個間隔，看上次的時間常常會隔一輪才查一次（見 hn_fetched_recently）
    """
    scheduler.add_job(
        fetch_context_signals_job,
        trigger=IntervalTrigger(minutes=CONTEXT_FETCH_INTERVAL_MINUTES),
        id="fetch_context_signals",
        name="Fetch context signals (HN)",
        replace_existing=True,
        max_instances=1,
    )


def _register_release_job(scheduler) -> None:
    """註冊新版本抓取工作。

    間隔比情境訊號長很多：發版不像 star 數持續變動，30 分鐘一次只是白燒配額。
    不帶 skip_if_recent：排程自己就是那個間隔，看上次的時間常常會隔一輪才抓一次（見 fetched_recently）
    """
    scheduler.add_job(
        fetch_releases_job,
        trigger=IntervalTrigger(minutes=RELEASE_FETCH_INTERVAL_MINUTES),
        id="fetch_releases",
        name="Fetch latest releases",
        replace_existing=True,
        max_instances=1,
    )


def _register_cleanup_jobs(scheduler) -> None:
    """註冊清理工作（快照清理 + 資料庫備份）。"""
    from apscheduler.triggers.cron import CronTrigger

    # 每日清理過期快照（保留天數從 DB 設定讀取，預設 90 天）
    scheduler.add_job(
        _cleanup_snapshots_job,
        trigger=IntervalTrigger(hours=24),
        id="cleanup_old_snapshots",
        name="Cleanup old snapshots (retention from DB)",
        replace_existing=True,
        max_instances=1,
    )

    # 每日資料庫備份（凌晨 2 點，保留 7 天）
    scheduler.add_job(
        backup_job,
        trigger=CronTrigger(hour=2, minute=0),
        id="database_backup",
        name="Daily database backup (7d retention)",
        replace_existing=True,
        max_instances=1,
    )


def _register_feed_job(scheduler) -> None:
    """註冊每日 For You feed 產生工作（每日 07:30 執行）。"""
    scheduler.add_job(
        generate_feed_job,
        trigger=CronTrigger(hour=7, minute=30),
        id="daily_feed",
        name="Generate daily For You feed",
        replace_existing=True,
        misfire_grace_time=3600,
        max_instances=1,
    )


def start_scheduler(fetch_interval_minutes: int) -> None:
    """
    啟動背景排程器。
    若 DB 中有儲存的排程間隔設定，優先使用 DB 值。

    Args:
        fetch_interval_minutes: 資料抓取頻率預設值（DB 設定優先）
    """
    # 從 DB 讀取排程間隔（若已設定則覆蓋參數）
    try:
        from db.models import AppSettingKey
        from services.settings import get_setting
        with get_db_session() as db:
            stored = get_setting(AppSettingKey.FETCH_INTERVAL_MINUTES, db)
            if stored:
                fetch_interval_minutes = int(stored)
    except Exception as e:
        logger.warning(f"[排程] 讀取排程間隔失敗，使用預設值 {fetch_interval_minutes} 分鐘: {e}")

    scheduler = get_scheduler()

    if scheduler.running:
        logger.warning("[排程] 排程器已在執行中")
        return

    _register_fetch_job(scheduler, fetch_interval_minutes)
    _register_alert_job(scheduler, fetch_interval_minutes)
    _register_context_job(scheduler)
    _register_release_job(scheduler)
    _register_cleanup_jobs(scheduler)
    _register_feed_job(scheduler)

    scheduler.start()
    logger.info(
        f"[排程] 排程器已啟動: 資料抓取每 {fetch_interval_minutes} 分鐘、"
        f"上下文訊號每 {CONTEXT_FETCH_INTERVAL_MINUTES} 分鐘、"
        f"快照清理每 24 小時、資料庫備份每日 02:00、"
        f"每日 feed 產生 07:30"
    )


async def stop_scheduler() -> None:
    """停止背景排程器，不等進行中的工作做完。

    AsyncIOScheduler.shutdown 只把關閉排進 event loop 就返回。這裡讓出一次（sleep(0)），排進去的關閉在返回前就跑完：
    「排程器已停止」那一行與 lifespan 接著關 HTTP client 才都在關閉之後。
    關閉時 executor（AsyncIOExecutor）對還沒做完的工作一律 cancel()，不看 wait：
    - async 的工作（fetch_all_repos_job、fetch_context_signals_job、fetch_releases_job、generate_feed_job）停在
      await 的地方收到 CancelledError，不會等它做完
    - 同步的工作（check_alerts_job、_cleanup_snapshots_job、backup_job）由 run_in_executor 放在執行緒裡跑：
      cancel() 只取消等它的 future，執行緒停不下來，會繼續跑到做完或行程結束
    """
    scheduler = get_scheduler()

    if scheduler.running:
        scheduler.shutdown(wait=False)
        await asyncio.sleep(0)
        logger.info("[排程] 排程器已停止")

