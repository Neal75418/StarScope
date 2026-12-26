"""
無頭收集器：離線預檢、跑共用的那一輪、心跳、補跑備份、日誌。

那一輪本身（順序、容錯、取消）在 test_collection 守；這裡的 _run 讓真的那一輪跑在換掉的 job 上，
守的是 run_jobs 怎麼叫它、怎麼把結果寫成心跳。App 啟動怎麼叫它在 test_main_lifecycle。
"""
import asyncio
import logging
import os
import re
import subprocess
import sys
from contextlib import contextmanager, nullcontext
from datetime import datetime, time, timedelta, timezone
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

import run_jobs

SIDECAR_DIR = Path(__file__).resolve().parents[1]


def _mocks(order: list) -> dict:
    def rec(name, async_=True, returns=None):
        m = AsyncMock() if async_ else MagicMock()
        def _side(*_a, **_k):
            order.append(name)
            return returns
        m.side_effect = _side
        return m
    return {
        "sync": rec("sync"),
        # 心跳讀抓取計數：預設給全成功，心跳才會是 ok
        "fetch": rec("fetch", returns={"success": 94, "errors": 0, "skipped": 0}),
        "alerts": rec("alerts", async_=False),
        "context": rec("context"),
        "releases": rec("releases"),
        # 快照清理預設換掉：真的清理要讀寫資料庫，用到的在 TestSnapshotCleanupInTheRound
        "cleanup": rec("cleanup", async_=False),
        "close_gh": AsyncMock(),
        "close_hn": AsyncMock(),
    }


def _run(m, online=True, sync_result=None, backup_result=None):
    if sync_result is None:  # "recorded" 之類的哨兵值表示呼叫端已自行設定 sync mock
        sync_result = MagicMock(skipped_reason=None)
        m["sync"].side_effect = None
        m["sync"].return_value = sync_result
    with patch.object(run_jobs, "_online", return_value=online), \
         patch("db.database.init_db"), \
         patch("db.database.SessionLocal", return_value=MagicMock()), \
         patch("services.star_sync.sync_starred_repos", m["sync"]), \
         patch("services.github.get_github_service", return_value=MagicMock()), \
         patch("services.github.close_github_service", m["close_gh"]), \
         patch("services.hacker_news.close_hn_service", m["close_hn"]), \
         patch("services.scheduler.fetch_all_repos_job", m["fetch"]), \
         patch("services.scheduler.check_alerts_job", m["alerts"]), \
         patch("services.scheduler.fetch_context_signals_job", m["context"]), \
         patch("services.scheduler.fetch_releases_job", m["releases"]), \
         patch("services.scheduler.cleanup_snapshots_for_collection", m["cleanup"]), \
         patch.object(run_jobs, "_backup_if_stale", return_value=backup_result):
        return asyncio.run(run_jobs.run_once())


class TestRunOnce:
    def test_offline_collects_nothing(self):
        """離線時不該對 94 個 repo 各失敗一次——預檢退出，下一小時重試。"""
        order: list = []
        m = _mocks(order)
        assert _run(m, online=False) == "offline-skip"
        assert order == []
        m["close_gh"].assert_not_called()  # 沒建立過就沒東西可關

    @pytest.mark.parametrize("backed_up, outcome", [
        (None, "offline-skip"),
        (True, "offline-skip"),
        (False, "degraded (backup failed; offline-skip)"),
    ])
    def test_offline_still_catches_up_the_backup(self, backed_up, outcome):
        """備份是本機的事，不用網路：離線時也補跑，補不起來要寫進心跳"""
        order: list = []
        assert _run(_mocks(order), online=False, backup_result=backed_up) == outcome
        assert order == []

    def test_jobs_run_in_the_startup_order(self):
        """star 同步先於抓取：抓取跑的是當下的追蹤清單，反過來會漏掉剛同步進來的。"""
        order: list = []
        m = _mocks(order)

        def _sync_and_record(*_a, **_k):
            order.append("sync")
            return MagicMock(skipped_reason=None)

        # sync 也要記進 order：只比後面五個的話，把 sync 移到 fetch 之後這條照樣綠
        m["sync"].side_effect = _sync_and_record
        assert _run(m, sync_result="recorded") == "ok"
        assert order == ["sync", "fetch", "alerts", "context", "releases", "cleanup"]
        m["sync"].assert_awaited_once()
        m["close_gh"].assert_awaited_once()
        m["close_hn"].assert_awaited_once()

    def test_hn_and_release_fetches_are_asked_to_skip_a_recent_fetch(self):
        """App 開著時排程每個間隔就抓一次 HN 與新版本：收集器每小時再整批抓一次是重複的，所以兩支都要看上次抓取的時間。
        跳過本身在排程那邊測（排程登記時不帶，每個間隔照抓）"""
        order: list = []
        m = _mocks(order)
        _run(m)
        m["context"].assert_awaited_once_with(skip_if_recent=True)
        m["releases"].assert_awaited_once_with(skip_if_recent=True)

    def test_star_sync_failure_does_not_block_the_fetch(self):
        """與 App 啟動相同的容錯：沒有新 star 時既有清單仍該更新。"""
        order: list = []
        m = _mocks(order)
        m["sync"].side_effect = RuntimeError("github down for stars only")
        # "recorded"：保留上面設的 side_effect，不讓 _run 換成成功的同步
        assert _run(m, sync_result="recorded") == "ok"
        m["sync"].assert_awaited_once()
        assert order == ["fetch", "alerts", "context", "releases", "cleanup"]

    def test_a_star_sync_that_timed_out_says_so(self, caplog):
        """httpx 的逾時 str() 是空字串：同步失敗那一行要寫出例外型別，不能只剩「已忽略」"""
        import httpx

        order: list = []
        m = _mocks(order)
        m["sync"].side_effect = httpx.ReadTimeout("")
        with caplog.at_level(logging.WARNING, logger="services.collection"):
            assert _run(m, sync_result="recorded") == "ok"
        assert "[收集] [collector] star 同步失敗（已忽略）: ReadTimeout" in [r.getMessage() for r in caplog.records]

    def test_the_round_is_the_shared_collection_cycle(self):
        """跑的是跟 App 啟動同一輪（services/collection.py），呼叫端標記是 collector；心跳讀它回傳的每一步結果"""
        from services.collection import CollectionResult

        cycle = AsyncMock(return_value=CollectionResult(
            fetch_counts={"success": 90, "errors": 4, "skipped": 0},
            alert_problem="alert check failed",
            context_problem="2/94 HN fetch failed",
            release_problem="3/94 release fetch failed",
            cleanup_problem="snapshot cleanup failed",
        ))
        with patch.object(run_jobs, "_online", return_value=True), \
             patch("db.database.init_db"), \
             patch("services.collection.run_collection_cycle", cycle), \
             patch("services.github.close_github_service", AsyncMock()), \
             patch("services.hacker_news.close_hn_service", AsyncMock()), \
             patch.object(run_jobs, "_backup_if_stale", return_value=None):
            outcome = asyncio.run(run_jobs.run_once())

        cycle.assert_awaited_once_with(caller="collector")
        assert outcome == (
            "degraded (4/94 fetch failed; alert check failed; 2/94 HN fetch failed; 3/94 release fetch failed; "
            "snapshot cleanup failed)"
        )

    def test_services_are_closed_even_when_a_job_raises(self):
        order: list = []
        m = _mocks(order)
        m["sync"].side_effect = None
        m["sync"].return_value = MagicMock(skipped_reason=None)
        m["fetch"].side_effect = RuntimeError("boom")
        with pytest.raises(RuntimeError):
            _run(m)
        m["close_gh"].assert_awaited_once()
        m["close_hn"].assert_awaited_once()


class TestHeartbeatHonesty:
    """心跳是每輪唯一的結果摘要：94/94 抓取失敗還寫 ok 的話，看起來一切正常，其實一個 repo 都沒更新。"""

    def test_partial_fetch_failure_reads_degraded(self):
        order: list = []
        m = _mocks(order)
        m["fetch"] = AsyncMock(return_value={"success": 90, "errors": 4, "skipped": 0})
        assert _run(m) == "degraded (4/94 fetch failed)"

    def test_total_fetch_failure_reads_degraded_not_ok(self):
        order: list = []
        m = _mocks(order)
        m["fetch"] = AsyncMock(return_value={"success": 0, "errors": 94, "skipped": 0})
        out = _run(m)
        assert out.startswith("degraded"), out

    def test_job_level_error_reads_degraded_with_reason(self):
        order: list = []
        m = _mocks(order)
        m["fetch"] = AsyncMock(return_value={
            "success": 0, "errors": 0, "skipped": 0, "job_error": "database is locked",
        })
        out = _run(m)
        assert "degraded" in out
        assert "database is locked" in out

    def test_failed_catch_up_backup_reads_degraded(self):
        """補跑的備份失敗也要看得出來：同目錄的備份是本機資料唯一的保護。"""
        order: list = []
        m = _mocks(order)
        assert _run(m, backup_result=False) == "degraded (backup failed)"

    def test_failed_backup_keeps_the_fetch_result(self):
        order: list = []
        m = _mocks(order)
        m["fetch"] = AsyncMock(return_value={"success": 90, "errors": 4, "skipped": 0})
        assert _run(m, backup_result=False) == "degraded (4/94 fetch failed; backup failed)"

    def test_failed_backup_while_another_round_was_fetching_reads_degraded(self):
        """抓取這一輪沒做（同一個行程裡已經有一輪在抓）不算失敗，但備份失敗仍要標出來。"""
        order: list = []
        m = _mocks(order)
        m["fetch"] = AsyncMock(return_value=None)
        assert _run(m, backup_result=False) == "degraded (backup failed; fetch busy elsewhere)"

    def test_alert_rules_not_checked_read_degraded(self):
        """警報有規則沒檢查完（或整輪失敗）也要看得出來：job 把錯誤吞掉，心跳是每輪唯一的結果摘要。"""
        order: list = []
        m = _mocks(order)
        m["alerts"] = MagicMock(return_value="alert rules not checked: 2")
        assert _run(m) == "degraded (alert rules not checked: 2)"

    def test_alert_problem_keeps_the_fetch_and_backup_results(self):
        order: list = []
        m = _mocks(order)
        m["fetch"] = AsyncMock(return_value={"success": 90, "errors": 4, "skipped": 0})
        m["alerts"] = MagicMock(return_value="alert check failed")
        assert _run(m, backup_result=False) == "degraded (4/94 fetch failed; alert check failed; backup failed)"

    def test_alert_problem_while_another_round_was_fetching_reads_degraded(self):
        order: list = []
        m = _mocks(order)
        m["fetch"] = AsyncMock(return_value=None)
        m["alerts"] = MagicMock(return_value="alert rules not checked: 1")
        assert _run(m) == "degraded (alert rules not checked: 1; fetch busy elsewhere)"

    def test_rate_limited_round_says_so(self):
        """被限流時沒打的 repo 也算失敗：不說明是限流的話，94/94 看起來像 token 失效或斷網。"""
        order: list = []
        m = _mocks(order)
        m["fetch"] = AsyncMock(return_value={"success": 3, "errors": 91, "skipped": 0, "rate_limited": 1})
        assert _run(m) == "degraded (91/94 fetch failed; GitHub rate limited)"

    def test_round_stopped_by_a_rejected_token_says_so(self):
        m = _mocks([])
        m["fetch"] = AsyncMock(return_value={"success": 0, "errors": 94, "skipped": 0, "auth_rejected": 1})
        assert _run(m) == "degraded (94/94 fetch failed; GitHub token rejected)"

    def test_hn_and_release_problems_read_degraded(self):
        """HN 與版本沒抓完也要看得出來：兩個 job 把錯誤吞掉，心跳是每輪唯一的結果摘要"""
        order: list = []
        m = _mocks(order)
        m["context"] = AsyncMock(return_value="94/94 HN fetch failed")
        assert _run(m) == "degraded (94/94 HN fetch failed)"

        m = _mocks([])
        m["releases"] = AsyncMock(return_value="release fetch failed")
        assert _run(m) == "degraded (release fetch failed)"

    def test_a_failed_snapshot_cleanup_reads_degraded(self):
        """快照沒清成也要看得出來：清理把資料庫錯誤吞掉、回一句說明，心跳是每輪唯一的結果摘要"""
        m = _mocks([])
        m["cleanup"] = MagicMock(return_value="snapshot cleanup failed")
        assert _run(m) == "degraded (snapshot cleanup failed)"

    def test_every_problem_is_kept_in_order(self):
        order: list = []
        m = _mocks(order)
        m["fetch"] = AsyncMock(return_value={"success": 90, "errors": 4, "skipped": 0})
        m["alerts"] = MagicMock(return_value="alert check failed")
        m["context"] = AsyncMock(return_value="2/94 HN fetch failed")
        m["releases"] = AsyncMock(return_value="3/94 release fetch failed")
        m["cleanup"] = MagicMock(return_value="snapshot cleanup failed")
        assert _run(m, backup_result=False) == (
            "degraded (4/94 fetch failed; alert check failed; 2/94 HN fetch failed; "
            "3/94 release fetch failed; snapshot cleanup failed; backup failed)"
        )

    def test_another_round_already_fetching_is_ok(self):
        """None＝同一個行程裡已經有一輪在抓（fetch_all_lock 只擋行程內），這一輪沒做不算失敗。"""
        order: list = []
        m = _mocks(order)
        m["fetch"] = AsyncMock(return_value=None)
        assert _run(m) == "ok (fetch busy elsewhere)"


class TestSnapshotCleanupInTheRound:
    """背景收集器的每一輪最後清快照（照設定的保留天數，services/scheduler.py 的 cleanup_snapshots_for_collection）。
    App 的 24 小時排程每次啟動都重新計時，常關的 App 輪不到它：沒有這一步的話，保留天數對這種使用方式不生效。
    這裡讓真的清理跑在測試資料庫上，其他五步照樣換掉"""

    @staticmethod
    def _rows(db, repo, *days_ago):
        from db.models import RepoSnapshot
        from utils.time import utc_now

        today = utc_now().date()
        for days in days_ago:
            day = today - timedelta(days=days)
            db.add(RepoSnapshot(repo_id=repo.id, snapshot_date=day, fetched_at=datetime.combine(day, time(12)),
                                stars=100 - days, forks=0, watchers=0, open_issues=0))
        db.commit()

    @staticmethod
    def _days_left(db, repo):
        from db.models import RepoSnapshot
        from utils.time import utc_now

        today = utc_now().date()
        rows = db.query(RepoSnapshot).filter(RepoSnapshot.repo_id == repo.id).order_by(RepoSnapshot.snapshot_date.desc())
        return [(today - row.snapshot_date).days for row in rows]

    @staticmethod
    def _run_with(db, m, cleanup, **run_kwargs):
        """清理換成 cleanup 跑一輪；清理用的資料庫 session 是 db"""
        @contextmanager
        def session():
            yield db

        m["cleanup"] = cleanup
        with patch("services.scheduler.get_db_session", new=session):
            return _run(m, **run_kwargs)

    def test_old_snapshots_are_deleted_and_the_cleanup_is_recorded(self, test_db, mock_repo, caplog):
        """刪到東西時記下清理時間：最新快照的寫入時間不會因為刪了舊的而變，App 的前端靠同步狀態裡的這個時間重讀圖表。
        收集器是另一個行程，記在同一個資料庫裡 App 才讀得到。jobs.log 多兩行：寫設定時 set_setting 記的那一行、說刪了幾筆的那一行
        （其他五步換掉了，這一輪自己只寫「收集開始」）"""
        from db.models import AppSettingKey
        from services.scheduler import cleanup_snapshots_for_collection
        from services.settings import get_setting

        self._rows(test_db, mock_repo, 0, 100, 120)

        with caplog.at_level(logging.INFO):
            assert self._run_with(test_db, _mocks([]), cleanup_snapshots_for_collection) == "ok"

        assert self._days_left(test_db, mock_repo) == [0]
        recorded = get_setting(AppSettingKey.LAST_SNAPSHOT_CLEANUP_AT, test_db)
        assert recorded is not None
        assert datetime.fromisoformat(recorded).tzinfo is not None
        assert [(r.name, r.levelno, r.getMessage()) for r in caplog.records if r.name != "services.collection"] == [
            ("services.settings", logging.INFO, "[設定] 設定 'last_snapshot_cleanup_at' 已成功儲存"),
            ("services.scheduler", logging.INFO, "[排程] 快照清理: 刪除 2 筆超過 90 天的快照"),
        ]

    def test_a_round_with_nothing_to_delete_writes_no_extra_line(self, test_db, mock_repo, mock_multiple_repos,
                                                                  caplog, capsys):
        """jobs.log 沒有輪替、一輪 20 幾行，收集器每小時一輪、幾乎每輪都沒得刪：沒得刪時清理一行都不能多寫。
        跟清理換成什麼都不做的同一輪比：日誌（INFO 以上，jobs.log 收的等級）與直接寫到 stdout、stderr 的都一樣。
        另一個 repo 只剩一列超過保留天數的（日期最新的那一列，要留著）"""
        from db.models import RepoSnapshot
        from services.scheduler import cleanup_snapshots_for_collection

        self._rows(test_db, mock_repo, 0, 10)
        self._rows(test_db, mock_multiple_repos[0], 200)

        def one_round(cleanup):
            caplog.clear()
            with caplog.at_level(logging.INFO):
                assert self._run_with(test_db, _mocks([]), cleanup) == "ok"
            return [(r.name, r.levelno, r.getMessage()) for r in caplog.records], capsys.readouterr()

        real = MagicMock(wraps=cleanup_snapshots_for_collection)
        with_cleanup = one_round(real)
        without_cleanup = one_round(MagicMock(return_value=None))

        real.assert_called_once_with()
        assert test_db.query(RepoSnapshot).count() == 3
        assert with_cleanup == without_cleanup

    def test_a_failed_cleanup_reads_degraded_and_the_round_still_finishes(self, test_db, mock_repo):
        """清理碰到資料庫錯誤時連刪除一起退回、回一句說明：心跳標成 degraded，前面的抓取、警報、HN、新版本
        與後面的備份補跑都照樣做"""
        from sqlalchemy.exc import SQLAlchemyError

        from services.scheduler import cleanup_snapshots_for_collection

        self._rows(test_db, mock_repo, 0, 100)
        order: list = []
        m = _mocks(order)

        with patch("services.scheduler.set_setting", side_effect=SQLAlchemyError("database is locked")):
            outcome = self._run_with(test_db, m, cleanup_snapshots_for_collection, backup_result=False)

        assert outcome == "degraded (snapshot cleanup failed; backup failed)"
        assert order == ["fetch", "alerts", "context", "releases"]
        assert self._days_left(test_db, mock_repo) == [0, 100]

    @pytest.mark.parametrize("stored, read_fails", [
        pytest.param("730", True, id="setting-unreadable"),
        pytest.param("7", False, id="setting-out-of-range"),
    ])
    def test_a_retention_it_cannot_use_deletes_nothing_and_reads_degraded(self, test_db, mock_repo, stored,
                                                                           read_fails):
        """保留天數讀不到、或存的值不是設定頁能設的 30–730 天：這一輪一列都不刪、心跳標成 degraded，下一輪再讀。
        不照預設的 90 天刪：設了 730 天的人，一次讀失敗就會永久少掉 90～730 天前的快照"""
        from sqlalchemy.exc import SQLAlchemyError

        from db.models import AppSettingKey
        from services.scheduler import cleanup_snapshots_for_collection
        from services.settings import set_setting

        set_setting(AppSettingKey.SNAPSHOT_RETENTION_DAYS, stored, test_db)
        self._rows(test_db, mock_repo, 0, 100)
        order: list = []
        read_error = patch("services.scheduler.get_setting", side_effect=SQLAlchemyError("database is locked"))

        with read_error if read_fails else nullcontext():
            outcome = self._run_with(test_db, _mocks(order), cleanup_snapshots_for_collection)

        assert outcome == "degraded (snapshot cleanup failed)"
        assert order == ["fetch", "alerts", "context", "releases"]
        assert self._days_left(test_db, mock_repo) == [0, 100]


class TestBackupCatchUp:
    @staticmethod
    def _call(latest, backup_path="backups/starscope_20261107_000000.db"):
        with patch("services.backup.find_latest_backup", return_value=latest), \
             patch("services.backup.backup_database", return_value=backup_path) as bk:
            result = run_jobs._backup_if_stale()
            bk.result = result
            return bk

    def test_runs_when_no_backup_exists(self):
        assert self._call(None).called

    def test_runs_when_stale_beyond_threshold(self):
        old = datetime.now(timezone.utc) - timedelta(hours=25)
        assert self._call(old).called

    def test_skips_when_fresh(self):
        """cron 02:00 剛跑過的日子不要疊一份——收集器只補漏掉的，不多做。"""
        fresh = datetime.now(timezone.utc) - timedelta(hours=2)
        bk = self._call(fresh)
        assert not bk.called
        assert bk.result is None

    def test_reports_a_successful_catch_up(self):
        assert self._call(None).result is True

    @pytest.mark.parametrize("latest, said", [
        pytest.param(
            datetime(2026, 11, 7, 18, 0, tzinfo=timezone.utc),
            "[collector] 上次備份是 2026-11-08 02:00:00，超過 24 小時，補跑", id="stale"),
        pytest.param(None, "[collector] 找不到之前的備份，補跑", id="none-found"),
    ])
    @pytest.mark.usefixtures("taipei_time")
    def test_the_log_says_when_the_last_backup_was_in_local_time(self, caplog, latest, said):
        """同一行開頭的時間是本機時間，備份的時間讀出來是 UTC：直接印會差一個時區"""
        with caplog.at_level(logging.INFO, logger="run_jobs"):
            self._call(latest)

        assert [r.getMessage() for r in caplog.records] == [said]

    def test_a_backup_that_raises_is_reported_as_failed(self, caplog):
        """備份目錄建不起來（例如磁碟滿）時 backup_database 會直接拋錯：不能把整輪 collector 變成 FAILED。
        那一行是 WARNING：同目錄的備份是本機資料唯一的保護，補不起來要跟一般訊息分得開"""
        with patch("services.backup.find_latest_backup", return_value=None), \
             patch("services.backup.backup_database", side_effect=OSError(28, "No space left on device")), \
             caplog.at_level(logging.INFO, logger="run_jobs"):
            assert run_jobs._backup_if_stale() is False
        assert (
            "run_jobs", logging.WARNING, "[collector] 備份補跑失敗: OSError(28, 'No space left on device')",
        ) in [(r.name, r.levelno, r.getMessage()) for r in caplog.records]

    def test_reports_a_failed_catch_up(self):
        """backup_database 失敗時回 None：要回報出去，心跳才會標成 degraded。"""
        assert self._call(None, backup_path=None).result is False


class TestCollectorLog:
    """launchd 把 collector 的 stdout 與 stderr 寫進 jobs.log：job 的 INFO 要寫得出去；心跳與 FAILED 那一行格式固定、
    在最後一行；不寫 App 的 starscope.log（兩個行程各自輪替同一個檔會互相干擾）。

    在子行程裡把 run_jobs.py 當腳本跑（跟 launchd 一樣，__name__ 是 "__main__"）：pytest 已經在 root logger 掛了
    handler，同一個行程裡 setup_logging 不會再掛 stdout 的（見 logging_config）。資料目錄是空的暫存目錄、沒有 token：
    星標同步因為沒有 token 而略過、追蹤清單是空的，不會送任何請求；子行程裡 httpx 的真 transport 照樣換成丟錯的，
    連線探測用的 socket.create_connection 換成不連線的假連線（當成在線）
    """

    PREAMBLE = (
        "import contextlib\n"
        "import runpy\n"
        "import socket\n"
        "import httpx\n"
        "def _refuse(_self, request, *_args, **_kwargs):\n"
        "    raise RuntimeError(f'測試不能連外網：{request.method} {request.url}')\n"
        "async def _refuse_async(_self, request, *_args, **_kwargs):\n"
        "    _refuse(_self, request)\n"
        "httpx.HTTPTransport.handle_request = _refuse\n"
        "httpx.AsyncHTTPTransport.handle_async_request = _refuse_async\n"
        "socket.create_connection = lambda *_a, **_k: contextlib.nullcontext()\n"
    )
    RUN = "runpy.run_path('run_jobs.py', run_name='__main__')\n"
    # run_path 會重新執行整個 run_jobs.py，換掉它模組裡的名稱沒用；run_once 在函式裡才 import init_db，
    # 所以換 db.database 上的：這一輪第一個碰到的就丟例外
    RAISE_IN_THE_ROUND = (
        "import db.database\n"
        "def _boom():\n"
        "    raise RuntimeError('boom')\n"
        "db.database.init_db = _boom\n"
    )
    LOG_LINE = re.compile(r"\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \| (\w+) +\| (\S+) \| (.*)")

    @staticmethod
    def _run(driver: str, data_dir: Path) -> subprocess.CompletedProcess[str]:
        env = {k: v for k, v in os.environ.items() if k != "STARSCOPE_GITHUB_API_BASE"}
        # 子行程沒有 conftest：資料目錄、token、Keyring、.env 都要自己隔離（Keyring 換成 null backend，碰不到開發者的）
        env.update(
            STARSCOPE_DATA_DIR=str(data_dir),
            GITHUB_TOKEN="",
            PYTHON_KEYRING_BACKEND="keyring.backends.null.Keyring",
            PYTHON_DOTENV_DISABLED="1",
        )
        return subprocess.run(
            [sys.executable, "-c", driver], cwd=SIDECAR_DIR, env=env, capture_output=True, text=True, timeout=25,
        )

    def test_job_info_reaches_stdout_and_the_heartbeat_keeps_its_format(self, tmp_path):
        done = self._run(self.PREAMBLE + self.RUN, tmp_path)
        assert done.returncode == 0, done.stdout + done.stderr

        *logged, heartbeat = done.stdout.splitlines()
        assert re.fullmatch(r"\[collector\] \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} ok in \d+s", heartbeat), heartbeat
        # 心跳以外的每一行都是日誌的格式：沒有別的 print
        parsed = [self.LOG_LINE.fullmatch(line) for line in logged]
        assert all(parsed), logged
        records = [(m[1], m[2], m[3]) for m in parsed if m]
        assert (
            "INFO", "services.collection", "[收集] [collector] 收集開始：星標同步 → 抓取 → 警報 → HN → 新版本 → 快照清理",
        ) in records
        assert ("INFO", "services.collection", "[收集] [collector] star 同步略過: no_token") in records
        assert any(
            level == "INFO" and name == "services.scheduler" and re.fullmatch(r"\[排程\] \[[0-9a-f]{8}\] 開始排程抓取所有 repo\.\.\.", text)
            for level, name, text in records
        ), records
        assert any(
            level == "INFO" and name == "run_jobs" and text == "[collector] 找不到之前的備份，補跑"
            for level, name, text in records
        ), records
        # STARSCOPE_DATA_DIR 也是 App 的資料目錄（db.database.get_app_data_dir），App 的 starscope.log 寫在這裡；
        # 先確認子行程真的用了這個目錄（資料庫建在這裡），下一句才有意義
        assert (tmp_path / "starscope.db").exists()
        assert not (tmp_path / "starscope.log").exists()

    def test_a_round_that_raises_ends_with_the_failed_line(self, tmp_path):
        """整輪丟出例外：exit 1，最後一行是格式固定的 FAILED，前面的都是日誌的格式（沒有別的 print）"""
        done = self._run(self.PREAMBLE + self.RAISE_IN_THE_ROUND + self.RUN, tmp_path)
        assert done.returncode == 1, done.stdout + done.stderr

        *logged, last = done.stdout.splitlines()
        assert re.fullmatch(
            r"\[collector\] \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} FAILED after \d+s: RuntimeError\('boom'\)", last,
        ), last
        assert all(self.LOG_LINE.fullmatch(line) for line in logged), logged
