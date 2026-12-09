"""
無頭收集器的編排：順序、離線預檢、容錯、備份兜底。

各 job 本身已有自己的測試，這裡守的是 run_jobs 把它們串起來的方式——
與 test_main_lifecycle 守 App 啟動序列是同一件事的兩個入口。
"""
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

import run_jobs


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
        # 心跳讀抓取計數：預設給「全成功」讓既有的 ok 斷言維持語意
        "fetch": rec("fetch", returns={"success": 94, "errors": 0, "skipped": 0}),
        "alerts": rec("alerts", async_=False),
        "context": rec("context"),
        "releases": rec("releases"),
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
         patch.object(run_jobs, "_backup_if_stale", return_value=backup_result):
        import asyncio
        return asyncio.run(run_jobs.run_once())


class TestRunOnce:
    def test_offline_skips_everything_without_touching_services(self):
        """離線時不該對 94 個 repo 各失敗一次——預檢退出，下一小時重試。"""
        order: list = []
        m = _mocks(order)
        assert _run(m, online=False) == "offline-skip"
        assert order == []
        m["close_gh"].assert_not_called()  # 沒建立過就沒東西可關

    def test_jobs_run_in_the_startup_order(self):
        """star 同步先於抓取：抓取跑的是當下的追蹤清單，反過來會漏掉剛同步進來的。"""
        order: list = []
        m = _mocks(order)

        def _sync_and_record(*_a, **_k):
            order.append("sync")
            return MagicMock(skipped_reason=None)

        # sync 必須進 order——只驗後四個的話，把 sync 移到 fetch 之後照樣綠，
        # 而「sync 先於 fetch」正是這條測試存在的理由
        m["sync"].side_effect = _sync_and_record
        assert _run(m, sync_result="recorded") == "ok"
        assert order == ["sync", "fetch", "alerts", "context", "releases"]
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
        """與 main.py 啟動序列相同的容錯：沒有新 star 時既有清單仍該更新。"""
        order: list = []
        m = _mocks(order)
        m["sync"].side_effect = RuntimeError("github down for stars only")
        assert _run(m) == "ok"
        assert "fetch" in order

    def test_a_star_sync_that_timed_out_says_so(self, capsys):
        """httpx 的逾時 str() 是空字串：同步失敗那一行要寫出例外型別，不能只剩「已忽略」"""
        import httpx

        order: list = []
        m = _mocks(order)
        m["sync"].side_effect = httpx.ReadTimeout("")
        # "recorded"：保留上面設的 side_effect，不讓 _run 換成成功的同步
        assert _run(m, sync_result="recorded") == "ok"
        assert "star 同步失敗（已忽略）: ReadTimeout" in capsys.readouterr().out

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
    """心跳是 launchd 側唯一的診斷面。94/94 抓取失敗還寫 ok 的話，
    「心跳正常、資料黑洞」的盲區就回來了——第三方審查抓到的正是這條。"""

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

    def test_failed_backup_while_the_app_was_fetching_reads_degraded(self):
        """抓取由 App 負責不是失敗，但備份失敗仍要標出來。"""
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

    def test_alert_problem_while_the_app_was_fetching_reads_degraded(self):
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

    def test_every_problem_is_kept_in_order(self):
        order: list = []
        m = _mocks(order)
        m["fetch"] = AsyncMock(return_value={"success": 90, "errors": 4, "skipped": 0})
        m["alerts"] = MagicMock(return_value="alert check failed")
        m["context"] = AsyncMock(return_value="2/94 HN fetch failed")
        m["releases"] = AsyncMock(return_value="3/94 release fetch failed")
        assert _run(m, backup_result=False) == (
            "degraded (4/94 fetch failed; alert check failed; 2/94 HN fetch failed; "
            "3/94 release fetch failed; backup failed)"
        )

    def test_lock_held_by_app_is_ok(self):
        """None＝App 行程正在抓，資料由它負責——這不是失敗。"""
        order: list = []
        m = _mocks(order)
        m["fetch"] = AsyncMock(return_value=None)
        assert _run(m) == "ok (fetch busy elsewhere)"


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
        """cron 02:00 剛跑過的日子不要疊一份——兜底只補缺，不加量。"""
        fresh = datetime.now(timezone.utc) - timedelta(hours=2)
        bk = self._call(fresh)
        assert not bk.called
        assert bk.result is None

    def test_reports_a_successful_catch_up(self):
        assert self._call(None).result is True

    def test_a_backup_that_raises_is_reported_as_failed(self):
        """備份目錄建不起來（例如磁碟滿）時 backup_database 會直接拋錯：不能把整輪 collector 變成 FAILED。"""
        with patch("services.backup.find_latest_backup", return_value=None), \
             patch("services.backup.backup_database", side_effect=OSError(28, "No space left on device")):
            assert run_jobs._backup_if_stale() is False

    def test_reports_a_failed_catch_up(self):
        """backup_database 失敗時回 None：要回報出去，心跳才會標成 degraded。"""
        assert self._call(None, backup_path=None).result is False
