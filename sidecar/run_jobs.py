"""
無頭收集器：不開 GUI 也能收資料。

launchd 每小時執行一次（睡眠期間跳過）。跑的是跟 App 啟動時同一輪收集
（services/collection.py 的 run_collection_cycle：星標同步 → 抓取 → 警報 → HN → 新版本 → 快照清理），
另外補跑超過 24 小時的備份（App 的 02:00 排程備份只在 App 恰好開著時跑）。

與開著的 App 併發是安全的：抓取的 skip 依據是 DB 裡的 fetched_at（不是行程內
狀態），兩邊會透過 DB 自然互讓；HN 與版本看上次整批抓取的時間戳，App 剛查過就不重查。
GitHub 限流到什麼時候也記在 DB：任一邊碰到 core 配額限流時記下（背景的一輪停下、使用者按的操作都算），兩邊的背景工作
在那之前都不送；帶 token 與不帶 token 的分開記，只擋同一種（見 services/github.py 的 note_core_rate_limit、
core_rate_limited_until）。
fetch_all_lock 只擋行程內同時，跨行程極端同時的最壞情況是重複抓一輪相同的
值，寫入冪等。

離線時不收集（exit 0）：不讓每個 repo 各失敗一次，下一個小時 launchd 自然重試——節奏本身就是重試機制。
備份不用網路，離線時照樣補跑。

日誌：INFO 以上只寫 stdout（setup_logging 不帶 log_dir），不寫 App 的 starscope.log——兩個行程各自輪替同一個檔會
互相干擾。launchd 把 stdout 與 stderr 都寫進 ~/.starscope/jobs.log（見 scripts/launchd/ 的 plist），這個檔沒有輪替：
一輪寫的 INFO 行數要跟追蹤幾個 repo 無關，逐 repo 的只記發生時才有的事（抓取失敗、觸發警報、改名）。
一般情況下每輪最後一行是心跳，用 print 寫、格式固定：`[collector] <開始時間> <結果> in <秒數>s`，丟出例外時是
`[collector] <開始時間> FAILED after <秒數>s: <例外>`。整輪逾時當下警報檢查或快照清理還在執行緒裡跑、又過了 asyncio.run
收尾等執行緒的上限（300 秒）還沒做完的話，它做完時寫的日誌會落在 FAILED 之後。
"""
import asyncio
import logging
import socket
import sys
import time
from datetime import datetime, timedelta, timezone

from logging_config import setup_logging

# 單次執行的總時限。實測全量抓取 45 秒上下，15 分鐘是約 20 倍餘裕；
# 超過代表卡死（例如 DNS 黑洞），讓 launchd 下一輪重來比掛著好。
RUN_TIMEOUT_SECONDS = 900

# 備份補跑門檻：cron 02:00 只在 App 恰好開著時觸發，漏掉的由收集器補跑。
BACKUP_STALE_HOURS = 24

# launchd 以腳本執行，__name__ 是 "__main__"：寫死名稱，日誌裡才看得出是這個檔
logger = logging.getLogger("run_jobs")


def _online(host: str = "api.github.com", port: int = 443, timeout: float = 3.0) -> bool:
    """能不能碰到 GitHub。DNS 失敗與連線失敗都視為離線。"""
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


async def run_once() -> str:
    """跑一輪收集。回傳結果字串（給心跳與測試用）。"""
    from db.database import init_db

    init_db()

    if not _online():
        return _with_problem("offline-skip", "backup failed") if _backup_if_stale() is False else "offline-skip"

    from services.collection import run_collection_cycle
    from services.github import close_github_service
    from services.hacker_news import close_hn_service

    try:
        result = await run_collection_cycle(caller="collector")

        # 超過 24 小時沒備份就補跑一次
        backup_ok = _backup_if_stale()

        # 心跳不能對抓取失敗說「ok」：job 把可恢復錯誤吞掉是為了不讓排程中斷，
        # 但 launchd 這邊每輪的結果摘要只有這一行——全部失敗還寫 ok 的話，
        # 看心跳會以為一切正常，其實一個 repo 都沒更新。警報有規則沒檢查完、HN 與版本沒抓完、快照沒清成、補跑的備份失敗也一樣：
        # 同目錄的備份是本機資料唯一的保護
        outcome = _describe_fetch(result.fetch_counts)
        for problem in (result.alert_problem, result.context_problem, result.release_problem, result.cleanup_problem):
            if problem is not None:
                outcome = _with_problem(outcome, problem)
        return _with_problem(outcome, "backup failed") if backup_ok is False else outcome
    finally:
        await close_github_service()
        await close_hn_service()


def _describe_fetch(counts: "dict[str, int | str] | None") -> str:
    """把抓取結果翻成心跳字串。

    None＝同一個行程裡已有一輪抓取在跑（`fetch_all_lock` 是 asyncio.Lock，只擋同一個行程）。
    App 的排程會碰到；collector 自己一個行程跑時走不到這個分支。
    """
    if counts is None:
        return "ok (fetch busy elsewhere)"
    if "job_error" in counts:
        return f"degraded (fetch job error: {counts['job_error']})"
    if "rate_limited_until" in counts:
        return f"degraded (fetch skipped; GitHub rate limited until {counts['rate_limited_until']})"
    errors = int(counts.get("errors", 0))
    if errors > 0:
        total = errors + int(counts.get("success", 0))
        # 限流或 token 被拒而停下時，沒打的 repo 也算在 errors 裡：不說明的話看起來像斷網
        cause = (
            "; GitHub rate limited" if counts.get("rate_limited")
            else "; GitHub token rejected" if counts.get("auth_rejected")
            else ""
        )
        return f"degraded ({errors}/{total} fetch failed{cause})"
    return "ok"


def _with_problem(outcome: str, problem: str) -> str:
    """把一項沒做成的事（警報沒檢查完、HN 或版本沒抓完、快照沒清成、補跑的備份失敗）併進心跳字串，保留前面的結果。"""
    if outcome == "ok":
        return f"degraded ({problem})"
    if outcome.startswith("degraded (") and outcome.endswith(")"):
        return f"{outcome[:-1]}; {problem})"
    # 「ok (fetch busy elsewhere)」：同一個行程裡已經有一輪在抓、這一輪沒抓不算失敗，後面沒做成的仍要標出來
    detail = outcome[outcome.find("(") + 1:-1] if outcome.endswith(")") and "(" in outcome else outcome
    return f"degraded ({problem}; {detail})"


def _backup_if_stale() -> bool | None:
    """超過 BACKUP_STALE_HOURS 沒有備份就補一次。回傳 None＝不需要補，True／False＝補跑成功／失敗。"""
    from db.database import DATABASE_PATH
    from services.backup import backup_database, find_latest_backup
    from utils.time import as_naive_utc, local_time_text

    latest = find_latest_backup(str(DATABASE_PATH))
    if latest is None:
        logger.info("[collector] 找不到之前的備份，補跑")
    elif datetime.now(timezone.utc) - latest < timedelta(hours=BACKUP_STALE_HOURS):
        return None
    else:
        logger.info(
            f"[collector] 上次備份是 {local_time_text(as_naive_utc(latest))}，超過 {BACKUP_STALE_HOURS} 小時，補跑")
    try:
        return backup_database(str(DATABASE_PATH)) is not None
    except OSError as e:
        # 備份目錄建不起來（例如磁碟滿）時 backup_database 會在 create_backup 之外拋錯：
        # 收在這裡，否則整輪 collector 會變成 FAILED，連已經成功的抓取結果都看不到
        logger.warning(f"[collector] 備份補跑失敗: {e!r}")
        return False


def main() -> int:
    # 只寫 stdout（見模組說明的「日誌」）
    setup_logging(level="INFO", log_dir=None)
    started = time.monotonic()
    stamp = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    try:
        outcome = asyncio.run(asyncio.wait_for(run_once(), RUN_TIMEOUT_SECONDS))
    except Exception as e:  # noqa: BLE001 — 心跳行必須寫出來，launchd 靠它可診斷
        # 心跳與 FAILED 這兩行用 print、不走 logger：格式固定（不帶日誌的時間與等級欄），人跟測試
        # （test_run_jobs 的 TestCollectorLog）都比對它
        print(f"[collector] {stamp} FAILED after {time.monotonic()-started:.0f}s: {e!r}")
        return 1
    print(f"[collector] {stamp} {outcome} in {time.monotonic()-started:.0f}s")
    return 0


if __name__ == "__main__":
    sys.exit(main())
