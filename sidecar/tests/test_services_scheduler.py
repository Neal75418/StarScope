"""
services/scheduler.py（背景排程服務）的測試。
"""

import uuid
from contextlib import asynccontextmanager, contextmanager
from datetime import datetime, timedelta, timezone

import httpx

import pytest
from sqlalchemy.exc import SQLAlchemyError
from unittest.mock import MagicMock, patch, AsyncMock

from routers.app_settings import ALLOWED_FETCH_INTERVALS
from services.github import GitHubAPIError
from services.alerts import AlertCheckResult
from services.feed_generator import InterestsRejectedError
# noinspection PyProtectedMember
from services.scheduler import (
    get_scheduler,
    fetch_all_repos_job,
    check_alerts_job,
    fetch_context_signals_job,
    fetch_releases_job,
    cleanup_old_snapshots,
    backup_job,
    _track_repo_failure,
    FAILURE_ALERT_THRESHOLD,
    get_scheduler_health,
    _scheduler_health,
    _health_lock,
    _update_health,
)


def _mock_db_ctx(db):
    """建一個 context manager factory，yield 傳進來的 db session。

    回傳 factory（不是實例）：每次呼叫都產生一個新的 context manager，
    所以被測程式要開幾次都可以。用法：``patch(..., new=_mock_db_ctx(db))``。
    """
    @contextmanager
    def _ctx():
        yield db
    return _ctx


@pytest.fixture
def clean_health():
    """把 _scheduler_health 清空再還原。

    它是模組級全域字典，不重設的話前一個測試留下的值會讓「有沒有寫入」
    這件事無法區分，測試就測不到東西。
    """
    with _health_lock:
        saved = dict(_scheduler_health)
        for k in _scheduler_health:
            _scheduler_health[k] = None
    yield
    with _health_lock:
        _scheduler_health.update(saved)


class TestGetScheduler:
    """get_scheduler 函式的測試。"""

    def test_returns_singleton(self):
        """排程器是 singleton。"""
        import services.scheduler as scheduler_module

        # 存還原全域 singleton，且 jobstore 指向 in-memory 避免碰真實 DB 檔
        original = scheduler_module._scheduler
        try:
            scheduler_module._scheduler = None
            with patch('services.scheduler.DATABASE_URL', 'sqlite:///:memory:'):
                s1 = get_scheduler()
                s2 = get_scheduler()
                assert s1 is s2
        finally:
            scheduler_module._scheduler = original


# noinspection PyProtectedMember
@pytest.fixture(autouse=True)
def _isolate_failure_counts():
    """模組級隔離：失敗計數與健康狀態這兩個模組全域不得跨測試洩漏。"""
    import services.scheduler as scheduler_module

    original_counts = dict(scheduler_module._repo_failure_counts)
    original_health = dict(scheduler_module._scheduler_health)
    scheduler_module._repo_failure_counts.clear()
    yield
    scheduler_module._repo_failure_counts.clear()
    scheduler_module._repo_failure_counts.update(original_counts)
    with scheduler_module._health_lock:
        scheduler_module._scheduler_health.clear()
        scheduler_module._scheduler_health.update(original_health)


class TestFetchAllReposJob:
    """fetch_all_repos_job 函式的測試。"""

    @pytest.mark.asyncio
    async def test_empty_watchlist(self, test_db, clean_health):
        """空清單提早返回，而且不得留下「抓取成功」的紀錄。

        儀表板的新鮮度標籤直接讀 last_fetch_success。空清單時宣稱剛抓過，
        畫面就會說資料是新的，而實際上什麼都沒抓。
        """
        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)):
            await fetch_all_repos_job()

        health = get_scheduler_health()
        assert health["last_fetch_success"] is None
        assert health["last_fetch_failure"] is None

    @pytest.mark.asyncio
    async def test_fetches_repos(self, test_db, mock_repo, clean_health):
        """抓取追蹤清單裡的 repo。"""
        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)), \
             patch('services.scheduler.fetch_repo_data', new_callable=AsyncMock) as mock_fetch, \
             patch('services.scheduler.update_repo_from_github') as mock_update:

            mock_fetch.return_value = {
                "stargazers_count": 1000,
                "forks_count": 100,
                "subscribers_count": 50,
                "open_issues_count": 10,
                "description": "Test",
                "language": "Python",
            }

            await fetch_all_repos_job()

            # 帶 github_id：名稱查到別人或查不到時才能用 id 再問（名稱會過期，id 不會）
            mock_fetch.assert_called_once_with(mock_repo.owner, mock_repo.name, github_id=mock_repo.github_id)
            mock_update.assert_called_once()
            call_args = mock_update.call_args
            assert call_args[0][0] == mock_repo
            assert call_args[0][1] == mock_fetch.return_value
            assert call_args[0][2] is test_db

        # 儀表板的新鮮度標籤與設定頁的診斷區塊都讀 last_fetch_success：沒記的話，儀表板會一直顯示「尚未抓取」
        health = get_scheduler_health()
        assert health["last_fetch_success"] is not None
        assert health["last_fetch_error"] is None
        assert health["last_fetch_failure"] is None

    @pytest.mark.asyncio
    async def test_one_failure_does_not_stop_the_rest(self, test_db, mock_multiple_repos):
        """核心語意：3 個 repo 中間一個炸，其餘照抓、簿記正確、健康狀態記到失敗。"""
        import services.scheduler as scheduler_module
        from services.github import GitHubAPIError
        from services.scheduler import get_scheduler_health

        failing_repo = mock_multiple_repos[1]

        async def fetch_side_effect(owner, name, github_id=None):
            if owner == failing_repo.owner and name == failing_repo.name:
                raise GitHubAPIError("boom")
            return {"stargazers_count": 1, "forks_count": 1, "open_issues_count": 0}

        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)), \
             patch('services.scheduler.fetch_repo_data', new=AsyncMock(side_effect=fetch_side_effect)), \
             patch('services.scheduler.update_repo_from_github') as mock_update:
            await fetch_all_repos_job()

        # 其餘兩個 repo 照樣被更新
        updated_ids = {call.args[0].id for call in mock_update.call_args_list}
        assert updated_ids == {mock_multiple_repos[0].id, mock_multiple_repos[2].id}
        # 只有失敗的那個累加計數
        assert scheduler_module._repo_failure_counts == {failing_repo.id: 1}
        # 健康狀態記錄到失敗
        health = get_scheduler_health()
        assert health["last_fetch_error"] == "1 repos 抓取失敗"
        assert health["last_fetch_failure"] is not None

    @pytest.mark.asyncio
    async def test_fetches_repos_concurrently_not_serially(self, test_db, mock_multiple_repos):
        """抓取必須併發：一個一個抓的話，整輪耗時 = repo 數 × 單次往返。

        量的是「同時在飛的抓取數」，不是總耗時：耗時變長時，分不出是一個一個抓、還是機器很慢。
        """
        import asyncio

        in_flight = 0
        max_in_flight = 0

        async def tracked_fetch(_owner, _name, github_id=None):
            nonlocal in_flight, max_in_flight
            in_flight += 1
            max_in_flight = max(max_in_flight, in_flight)
            # 讓出控制權，其他抓取才有機會開始——沒有這個 await，即使是併發實作
            # 也會因為沒有暫停點而一個接一個跑完
            await asyncio.sleep(0.01)
            in_flight -= 1
            return {"stargazers_count": 1, "forks_count": 1, "open_issues_count": 0}

        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)), \
             patch('services.scheduler.fetch_repo_data', new=AsyncMock(side_effect=tracked_fetch)), \
             patch('services.scheduler.update_repo_from_github'):
            await fetch_all_repos_job()

        assert max_in_flight > 1, (
            f"同時最多只有 {max_in_flight} 個抓取在飛，仍是序列抓取")

    @pytest.mark.asyncio
    async def test_skip_recent_minutes_skips_freshly_fetched(self, test_db, mock_multiple_repos):
        """近期已抓取的 repo 必須被跳過（skip_recent_minutes 子查詢）。"""
        from db.models import RepoSnapshot
        from utils.time import utc_now

        fresh, stale = mock_multiple_repos[0], mock_multiple_repos[1]
        for repo, age in ((fresh, timedelta(minutes=5)), (stale, timedelta(hours=2))):
            # 日期跟著抓取時間走：UTC 剛過午夜時 5 分鐘前是昨天，寫成今天的話這筆不算抓取寫下的（RepoSnapshot.observed）
            fetched_at = utc_now() - age
            test_db.add(RepoSnapshot(repo_id=repo.id, snapshot_date=fetched_at.date(), fetched_at=fetched_at, stars=1))
        test_db.commit()

        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)), \
             patch('services.scheduler.fetch_repo_data', new_callable=AsyncMock) as mock_fetch, \
             patch('services.scheduler.update_repo_from_github'):
            mock_fetch.return_value = {"stargazers_count": 1}
            await fetch_all_repos_job(skip_recent_minutes=30)

        fetched = {(call.args[0], call.args[1]) for call in mock_fetch.call_args_list}
        assert (fresh.owner, fresh.name) not in fetched     # 5 分鐘前抓過 → 跳過
        assert (stale.owner, stale.name) in fetched          # 2 小時前 → 要抓
        assert (mock_multiple_repos[2].owner, mock_multiple_repos[2].name) in fetched  # 無快照 → 要抓

    @pytest.mark.asyncio
    async def test_handles_fetch_error(self, test_db, mock_repo, clean_health):
        """抓不到資料要記成失敗，不能只是「沒有爆炸」。

        只驗到不拋例外的話，_update_health 那幾行被刪掉，這條也照樣過——
        而診斷頁與儀表板都在讀那些值。
        """
        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)), \
             patch('services.scheduler.fetch_repo_data', new_callable=AsyncMock) as mock_fetch:

            # 真的 fetch_repo_data 失敗時是拋例外、不回 None；這裡回 None，走的是排程器把空資料記成失敗的那條分支
            mock_fetch.return_value = None

            await fetch_all_repos_job()

        health = get_scheduler_health()
        assert health["last_fetch_failure"] is not None
        assert "1" in str(health["last_fetch_error"])
        # 失敗那輪不能同時蓋上成功的時間戳
        assert health["last_fetch_success"] is None

    @pytest.mark.asyncio
    async def test_handles_github_exception(self, test_db, mock_repo, clean_health):
        """GitHub API 例外在單一 repo 這層接住，job 不會拋出。"""
        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)), \
             patch('services.scheduler.fetch_repo_data', new_callable=AsyncMock) as mock_fetch:

            mock_fetch.side_effect = GitHubAPIError("API Error")

            await fetch_all_repos_job()

        health = get_scheduler_health()
        assert health["last_fetch_failure"] is not None
        assert health["last_fetch_success"] is None

    @pytest.mark.asyncio
    async def test_handles_unexpected_exception(self, test_db, mock_repo, clean_health):
        """非預期的例外也在單一 repo 這層接住，job 不會拋出。"""
        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)), \
             patch('services.scheduler.fetch_repo_data', new_callable=AsyncMock) as mock_fetch:

            mock_fetch.side_effect = ValueError("Unexpected error")

            await fetch_all_repos_job()

        health = get_scheduler_health()
        assert health["last_fetch_failure"] is not None
        assert health["last_fetch_success"] is None


    @pytest.mark.asyncio
    async def test_job_level_failure_is_recorded_with_the_reason(self, test_db, clean_health):
        """整輪失敗（不是單一 repo 失敗）要把原因記進 health。

        設定頁的診斷區塊把 last_fetch_error 顯示成「最近錯誤」：沒記的話，那裡不會說這一輪失敗了。
        """
        from sqlalchemy.exc import SQLAlchemyError

        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)), \
             patch('services.scheduler._build_need_fetch_query',
                   side_effect=SQLAlchemyError("database is locked")):

            await fetch_all_repos_job()  # 可恢復的錯誤，不該讓排程中斷

        health = get_scheduler_health()
        assert health["last_fetch_failure"] is not None
        # 記的必須是原因本身，不能只記「失敗了」——診斷頁要靠它判斷該做什麼
        assert "database is locked" in str(health["last_fetch_error"])
        assert health["last_fetch_success"] is None


class TestFetchRoundFailureHandling:
    """一輪抓取裡的失敗：限流或 token 被拒時停下來，其他失敗留下原因。"""

    @pytest.mark.asyncio
    async def test_stops_asking_github_after_a_rate_limit(self, test_db, mock_multiple_repos, clean_health):
        """配額用完時剩下的 repo 只會拿到同一個錯誤，限流期間繼續送請求還可能讓 GitHub 封鎖這個整合：碰到就停。"""
        from services.github import GitHubRateLimitError

        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)), \
             patch('services.scheduler.FETCH_CONCURRENCY', 1), \
             patch('services.scheduler.fetch_repo_data', new_callable=AsyncMock) as mock_fetch:
            mock_fetch.side_effect = GitHubRateLimitError(
                "GitHub API rate limit exceeded (remaining: 0)", 403, reset_at=4102444800,
            )
            counts = await fetch_all_repos_job(skip_recent_minutes=0)

        assert mock_fetch.await_count == 1
        assert counts is not None
        assert (counts["success"], counts["errors"]) == (0, 3)
        # 診斷頁顯示的原因要說是限流，不是籠統的「N repos 抓取失敗」
        assert "速率限制" in str(get_scheduler_health()["last_fetch_error"])
        # collector 的心跳只看得到 counts：要帶出「是限流」，否則 3/3 失敗看起來像 token 失效或斷網
        assert counts.get("rate_limited")

    @pytest.mark.asyncio
    async def test_stops_asking_github_after_the_token_is_rejected(self, test_db, mock_multiple_repos, clean_health):
        """token 失效（401）時剩下的 repo 只會拿到同一個 401：短時間內多次無效驗證，GitHub 會暫時連正確的 token 也拒絕"""
        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)), \
             patch('services.scheduler.FETCH_CONCURRENCY', 1), \
             patch('services.scheduler.fetch_repo_data', new_callable=AsyncMock) as mock_fetch, \
             patch('services.scheduler._track_repo_failure') as track:
            mock_fetch.side_effect = GitHubAPIError("GitHub API authentication failed", 401)
            counts = await fetch_all_repos_job(skip_recent_minutes=0)

        assert mock_fetch.await_count == 1
        assert counts is not None
        assert (counts["success"], counts["errors"]) == (0, 3)
        assert "token" in str(get_scheduler_health()["last_fetch_error"])
        assert counts.get("auth_rejected")
        # 沒送的不累計各自的連續失敗
        assert track.call_count == 1

    @pytest.mark.asyncio
    async def test_a_token_rejected_before_sends_nothing_in_the_background(
            self, test_db, mock_multiple_repos, clean_health):
        """這個 token 之前已經被 GitHub 拒絕過、之後還沒成功過：背景整輪不送"""
        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)), \
             patch('services.scheduler.get_github_service', return_value=MagicMock(token_rejected=True)), \
             patch('services.scheduler.fetch_repo_data', new_callable=AsyncMock) as mock_fetch:
            counts = await fetch_all_repos_job(skip_recent_minutes=0)

        assert mock_fetch.await_count == 0
        assert counts is not None
        assert (counts["success"], counts["errors"], counts.get("auth_rejected")) == (0, 3, 1)
        assert "token" in str(get_scheduler_health()["last_fetch_error"])

    @pytest.mark.asyncio
    async def test_other_github_errors_do_not_stop_the_round(self, test_db, mock_multiple_repos, clean_health):
        """一個 repo 被封鎖或權限不足（不是限流的 403），不代表別的也會"""
        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)), \
             patch('services.scheduler.FETCH_CONCURRENCY', 1), \
             patch('services.scheduler.fetch_repo_data', new_callable=AsyncMock) as mock_fetch:
            mock_fetch.side_effect = GitHubAPIError("GitHub API forbidden (remaining: 4990)", 403)
            counts = await fetch_all_repos_job(skip_recent_minutes=0)

        assert mock_fetch.await_count == 3
        assert counts is not None
        assert not counts.get("rate_limited")
        assert not counts.get("auth_rejected")

    @pytest.mark.asyncio
    async def test_repos_not_tried_do_not_count_as_their_own_failures(
        self, test_db, mock_multiple_repos, clean_health,
    ):
        """沒打的 repo 不能累計「連續失敗」：限流幾輪之後，每個 repo 都會被誤報成持續失敗。"""
        from services.github import GitHubRateLimitError

        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)), \
             patch('services.scheduler.FETCH_CONCURRENCY', 1), \
             patch('services.scheduler.fetch_repo_data', new_callable=AsyncMock) as mock_fetch, \
             patch('services.scheduler._track_repo_failure') as track:
            mock_fetch.side_effect = GitHubRateLimitError("GitHub API rate limit exceeded (remaining: 0)", 403)
            await fetch_all_repos_job(skip_recent_minutes=0)

        assert track.call_count == 1

    @pytest.mark.asyncio
    async def test_the_github_error_reaches_the_failure_tracker(self, test_db, mock_repo, clean_health):
        """連續失敗的 WARNING 要說得出原因：被刪、被限流、token 失效、GitHub 出錯的處理方式都不同。"""
        from services.github import GitHubService, reset_github_service

        reset_github_service()
        try:
            with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)), \
                 patch.object(GitHubService, 'get_repo', new_callable=AsyncMock) as get_repo, \
                 patch('services.scheduler._track_repo_failure') as track:
                get_repo.side_effect = GitHubAPIError("GitHub API error (HTTP 502)", 502)
                await fetch_all_repos_job(skip_recent_minutes=0)
        finally:
            reset_github_service()

        reason = track.call_args.args[2]
        assert "502" in reason

    @pytest.mark.asyncio
    @pytest.mark.parametrize("failure", [
        GitHubAPIError("GitHub API error (HTTP 502)", 502),
        httpx.ConnectError("connection refused"),
        # httpx 的逾時 str() 是空字串：只印訊息的話這一行什麼都看不出來
        httpx.ReadTimeout(""),
    ], ids=["github_error", "network_error", "timeout_without_message"])
    async def test_expected_github_failures_are_logged_without_a_traceback(
        self, test_db, mock_repo, clean_health, caplog, failure,
    ):
        """GitHub 端或網路的失敗是預期中的狀況：每筆印一段 traceback 只會把真正的錯誤淹掉。"""
        import logging

        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)), \
             patch('services.scheduler.fetch_repo_data', new_callable=AsyncMock) as mock_fetch, \
             caplog.at_level(logging.WARNING, logger="services.scheduler"):
            mock_fetch.side_effect = failure
            await fetch_all_repos_job(skip_recent_minutes=0)

        records = [r for r in caplog.records if mock_repo.full_name in r.getMessage()]
        assert records, "抓取失敗要留下紀錄"
        assert all(r.levelno == logging.WARNING and r.exc_info is None for r in records)
        assert all(type(failure).__name__ in r.getMessage() for r in records)

    @pytest.mark.asyncio
    async def test_a_timeout_still_has_a_reason(self, test_db, mock_repo, clean_health):
        """連續失敗的「最近原因」不能是空白：httpx 的逾時 str() 是空字串，要靠例外型別說明。"""
        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)), \
             patch('services.scheduler.fetch_repo_data', new_callable=AsyncMock) as mock_fetch, \
             patch('services.scheduler._track_repo_failure') as track:
            mock_fetch.side_effect = httpx.ReadTimeout("")
            await fetch_all_repos_job(skip_recent_minutes=0)

        assert "ReadTimeout" in track.call_args.args[2]


class TestCheckAlertsJob:
    """check_alerts_job 函式的測試。"""

    def test_checks_alerts(self, test_db):
        """用有效的 DB session 呼叫 check_all_alerts。"""
        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)), \
             patch('services.scheduler.check_all_alerts') as mock_check:

            mock_check.return_value = AlertCheckResult(triggered=[], failed_rule_ids=[])
            check_alerts_job()

            mock_check.assert_called_once()
            call_args = mock_check.call_args
            assert call_args[0][0] is test_db

    def test_handles_triggered_alerts(self, test_db):
        """有觸發的警報時照樣處理完，不拋例外。"""
        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)), \
             patch('services.scheduler.check_all_alerts') as mock_check:

            mock_check.return_value = AlertCheckResult(
                triggered=[MagicMock(), MagicMock()], failed_rule_ids=[]
            )
            check_alerts_job()

            mock_check.assert_called_once()
            call_args = mock_check.call_args
            assert call_args[0][0] is test_db

    def test_records_the_check_when_every_rule_was_checked(self, test_db, clean_health):
        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)), \
             patch('services.scheduler.check_all_alerts') as mock_check:
            mock_check.return_value = AlertCheckResult(triggered=[], failed_rule_ids=[])
            problem = check_alerts_job()

        assert get_scheduler_health()["last_alert_check"] is not None
        assert problem is None

    def test_does_not_record_the_check_when_a_rule_was_not_checked(self, test_db, clean_health, caplog):
        """有規則沒檢查完時不留下「已檢查過」：診斷頁會說警報剛檢查過。要記一則 error 總結。"""
        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)), \
             patch('services.scheduler.check_all_alerts') as mock_check:
            mock_check.return_value = AlertCheckResult(triggered=[MagicMock()], failed_rule_ids=[7, 9])
            problem = check_alerts_job()

        assert get_scheduler_health()["last_alert_check"] is None
        # 背景收集器把它併進心跳：每輪唯一的結果摘要
        assert problem == "alert rules not checked: 2"
        summary = [r.getMessage() for r in caplog.records if r.levelname == "ERROR"]
        assert summary
        # 說出幾條、哪幾條：查 log 時才找得到是哪條規則
        assert "2 條規則沒有檢查完" in summary[-1]
        assert "[7, 9]" in summary[-1]

    def test_remembers_how_many_rules_the_last_round_missed(self, test_db, clean_health):
        """診斷頁要分得出「排程沒跑」與「跑了、但有規則沒檢查完」：記下沒做完的時間與條數"""
        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)), \
             patch('services.scheduler.check_all_alerts') as mock_check:
            mock_check.return_value = AlertCheckResult(triggered=[], failed_rule_ids=[7, 9])
            check_alerts_job()

        health = get_scheduler_health()
        assert health["last_alert_check_failure"] is not None
        assert health["last_alert_check_failed_rules"] == 2

    def test_a_complete_round_clears_the_last_problem(self, test_db, clean_health):
        """之後有一輪全部檢查完，就不再說最近一次沒做完"""
        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)), \
             patch('services.scheduler.check_all_alerts') as mock_check:
            mock_check.return_value = AlertCheckResult(triggered=[], failed_rule_ids=[7])
            check_alerts_job()
            mock_check.return_value = AlertCheckResult(triggered=[], failed_rule_ids=[])
            check_alerts_job()

        health = get_scheduler_health()
        assert health["last_alert_check"] is not None
        assert health["last_alert_check_failure"] is None
        assert health["last_alert_check_failed_rules"] is None

    def test_handles_exception(self, test_db, clean_health, caplog):
        """檢查失敗時不得留下「已檢查過」的紀錄，而且要以 critical 記錄。

        診斷頁顯示 last_alert_check。失敗卻更新它，畫面會說警報剛檢查過。
        """
        # 上一輪是部分失敗：這一輪整輪中斷時，條數要清掉，不能還說「2 條規則沒有檢查完」
        _update_health(last_alert_check_failure=1.0, last_alert_check_failed_rules=2)
        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)), \
             patch('services.scheduler.check_all_alerts') as mock_check:

            mock_check.side_effect = Exception("DB Error")
            problem = check_alerts_job()  # 可恢復，不該讓排程中斷

        assert get_scheduler_health()["last_alert_check"] is None
        assert problem == "alert check failed"
        failure = get_scheduler_health()["last_alert_check_failure"]
        assert isinstance(failure, float)
        assert failure > 1.0
        assert get_scheduler_health()["last_alert_check_failed_rules"] is None
        # 未預期的例外用 critical，與下方 SQLAlchemyError 的 error 刻意分級
        assert any(r.levelname == "CRITICAL" for r in caplog.records)


class TestAlertCheckSchedule:
    """警報檢查排程：登記後 1 分鐘跑第一次，之後每個抓取間隔一次。"""

    @staticmethod
    def _registered_job(interval_minutes: int):
        from apscheduler.schedulers.asyncio import AsyncIOScheduler
        # noinspection PyProtectedMember
        from services.scheduler import _register_alert_job

        scheduler = AsyncIOScheduler()
        _register_alert_job(scheduler, interval_minutes)
        return scheduler.get_job("check_alerts")

    def _registered_trigger(self, interval_minutes: int):
        return self._registered_job(interval_minutes).trigger

    def test_the_registered_job_checks_alerts(self):
        assert self._registered_job(60).func is check_alerts_job

    def test_startup_gives_fetch_and_alert_check_the_stored_interval(self, test_db):
        from apscheduler.schedulers.asyncio import AsyncIOScheduler
        from db.models import AppSettingKey
        from services.scheduler import start_scheduler
        from services.settings import set_setting

        set_setting(AppSettingKey.FETCH_INTERVAL_MINUTES, "360", test_db)
        scheduler = AsyncIOScheduler()

        # start 換掉：真的啟動要有跑著的 event loop，這裡只看登記了什麼
        with patch("services.scheduler.get_db_session", new=_mock_db_ctx(test_db)), \
             patch("services.scheduler.get_scheduler", return_value=scheduler), \
             patch.object(scheduler, "start"):
            start_scheduler(60)

        assert {
            job_id: scheduler.get_job(job_id).trigger.interval for job_id in ("fetch_all_repos", "check_alerts")
        } == {"fetch_all_repos": timedelta(minutes=360), "check_alerts": timedelta(minutes=360)}

    @pytest.mark.parametrize("utc_offset_hours", [-5, 8])
    @pytest.mark.parametrize("interval_minutes", sorted(ALLOWED_FETCH_INTERVALS))
    def test_first_run_is_one_minute_after_registering_in_any_timezone(
        self, machine_utc_offset, utc_offset_hours, interval_minutes
    ):
        machine_utc_offset(utc_offset_hours)

        before = datetime.now(timezone.utc)
        trigger = self._registered_trigger(interval_minutes)
        after = datetime.now(timezone.utc)

        first_run = trigger.get_next_fire_time(None, after)
        assert before + timedelta(minutes=1) <= first_run <= after + timedelta(minutes=1)

    def test_runs_again_every_fetch_interval(self):
        trigger = self._registered_trigger(360)

        first_run = trigger.get_next_fire_time(None, datetime.now(timezone.utc))
        assert trigger.get_next_fire_time(first_run, first_run) - first_run == timedelta(minutes=360)

    def test_each_later_run_is_one_minute_after_a_fetch_starts(self, machine_utc_offset):
        from apscheduler.schedulers.asyncio import AsyncIOScheduler
        # noinspection PyProtectedMember
        from services.scheduler import _register_alert_job, _register_fetch_job

        machine_utc_offset(-5)
        scheduler = AsyncIOScheduler()

        before = datetime.now(timezone.utc)
        _register_fetch_job(scheduler, 360)
        _register_alert_job(scheduler, 360)
        after = datetime.now(timezone.utc)

        first_fetch = scheduler.get_job("fetch_all_repos").trigger.get_next_fire_time(None, after)
        alert_trigger = scheduler.get_job("check_alerts").trigger
        first_check = alert_trigger.get_next_fire_time(None, after)
        second_check = alert_trigger.get_next_fire_time(first_check, first_check)
        # 兩個排程各自在登記當下起算，所以差距是 1 分鐘再加上兩次登記之間的那一點時間
        assert timedelta(minutes=1) <= second_check - first_fetch <= timedelta(minutes=1) + (after - before)


class TestFetchContextSignalsJob:
    """fetch_context_signals_job 函式的測試。"""

    @pytest.mark.asyncio
    async def test_fetches_context_signals(self, test_db):
        """抓取情境訊號。"""
        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)), \
             patch('services.scheduler.fetch_all_context_signals', new_callable=AsyncMock) as mock_fetch:

            # 與 fetch_all_context_signals 的真實回傳形狀一致：少了 repos_processed 會走進例外那條路
            mock_fetch.return_value = {
                "repos_processed": 3,
                "new_hn_signals": 5,
                "errors": 0,
            }

            assert await fetch_context_signals_job() is None

            mock_fetch.assert_called_once()

    @pytest.mark.asyncio
    async def test_handles_exception(self, test_db, caplog):
        """例外被接住，不會拋出。"""
        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)), \
             patch('services.scheduler.fetch_all_context_signals', new_callable=AsyncMock) as mock_fetch:

            mock_fetch.side_effect = Exception("Network Error")

            await fetch_context_signals_job()  # 可恢復，不該讓排程中斷

        assert any(r.levelname == "CRITICAL" for r in caplog.records)
        assert any("Network Error" in r.getMessage() for r in caplog.records)


class TestHnScanSkipsWhenScannedRecently:
    """App 啟動與背景收集器觸發的整批 HN 查詢，距上次整批查完不到排程間隔就不再查；排程自己那一輪照查。"""

    @staticmethod
    def _last_scan(db, minutes_ago: float) -> None:
        from db.models import AppSettingKey
        from schemas.time import to_utc_iso
        from services.settings import set_setting
        from utils.time import utc_now

        set_setting(AppSettingKey.LAST_HN_FETCH_AT, to_utc_iso(utc_now() - timedelta(minutes=minutes_ago)), db)

    @staticmethod
    async def _run(db, **kwargs) -> tuple[str | None, AsyncMock]:
        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(db)), \
             patch('services.scheduler.fetch_all_context_signals', new_callable=AsyncMock,
                   return_value={"repos_processed": 1, "new_hn_signals": 0, "errors": 0}) as fetch, \
             patch('services.context_fetcher.cleanup_old_context_signals',
                   return_value={"deleted_by_age": 0, "deleted_by_limit": 0}):
            outcome = await fetch_context_signals_job(**kwargs)
        return outcome, fetch

    @pytest.mark.asyncio
    async def test_skips_when_the_last_scan_is_within_the_interval(self, test_db):
        from constants import CONTEXT_FETCH_INTERVAL_MINUTES

        self._last_scan(test_db, CONTEXT_FETCH_INTERVAL_MINUTES - 1)

        outcome, fetch = await self._run(test_db, skip_if_recent=True)

        fetch.assert_not_called()
        # 跳過不是沒做完：背景收集器的心跳照樣是 ok
        assert outcome is None

    @pytest.mark.asyncio
    async def test_scans_once_the_interval_has_passed(self, test_db):
        from constants import CONTEXT_FETCH_INTERVAL_MINUTES

        self._last_scan(test_db, CONTEXT_FETCH_INTERVAL_MINUTES + 1)

        _, fetch = await self._run(test_db, skip_if_recent=True)

        fetch.assert_awaited_once()

    @pytest.mark.asyncio
    async def test_scans_when_there_was_no_scan_yet(self, test_db):
        _, fetch = await self._run(test_db, skip_if_recent=True)

        fetch.assert_awaited_once()

    @pytest.mark.asyncio
    async def test_the_scheduled_run_scans_even_right_after_a_scan(self, test_db):
        """排程登記時不帶參數。記的是開始的時間：下一輪觸發時常常只差幾毫秒不到一個間隔，排程也看它的話會隔一輪才查一次"""
        self._last_scan(test_db, 0)

        _, fetch = await self._run(test_db)

        fetch.assert_awaited_once()

    def test_the_schedule_registers_the_job_without_arguments(self):
        from apscheduler.schedulers.asyncio import AsyncIOScheduler
        # noinspection PyProtectedMember
        from services.scheduler import _register_context_job

        scheduler = AsyncIOScheduler()
        _register_context_job(scheduler)
        job = scheduler.get_job("fetch_context_signals")

        assert job is not None
        assert job.func is fetch_context_signals_job
        assert (tuple(job.args), dict(job.kwargs)) == ((), {})


class TestReleaseFetchSkipsWhenFetchedRecently:
    """App 啟動與背景收集器觸發的版本抓取，距上次抓取不到排程間隔就不再抓；排程自己那一輪照抓。"""

    @staticmethod
    def _last_fetch(db, minutes_ago: float) -> None:
        """照版本抓取真正的寫法記：naive 的 UTC isoformat"""

        from db.models import AppSettingKey
        from services.settings import set_setting
        from utils.time import utc_now

        set_setting(AppSettingKey.LAST_RELEASE_FETCH_AT, (utc_now() - timedelta(minutes=minutes_ago)).isoformat(), db)

    @staticmethod
    async def _run(db, **kwargs) -> tuple[str | None, AsyncMock]:
        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(db)), \
             patch('services.scheduler.fetch_all_releases', new_callable=AsyncMock,
                   return_value={"repos_processed": 1, "new_releases": 0, "repos_without_releases": 1,
                                 "errors": 0}) as fetch:
            outcome = await fetch_releases_job(**kwargs)
        return outcome, fetch

    @pytest.mark.asyncio
    async def test_skips_when_the_last_fetch_is_within_the_interval(self, test_db):
        from constants import RELEASE_FETCH_INTERVAL_MINUTES

        self._last_fetch(test_db, RELEASE_FETCH_INTERVAL_MINUTES - 1)

        outcome, fetch = await self._run(test_db, skip_if_recent=True)

        fetch.assert_not_called()
        # 跳過不是沒做完：背景收集器的心跳照樣是 ok
        assert outcome is None

    @pytest.mark.asyncio
    async def test_fetches_once_the_interval_has_passed(self, test_db):
        from constants import RELEASE_FETCH_INTERVAL_MINUTES

        self._last_fetch(test_db, RELEASE_FETCH_INTERVAL_MINUTES + 1)

        _, fetch = await self._run(test_db, skip_if_recent=True)

        fetch.assert_awaited_once()

    @pytest.mark.asyncio
    async def test_fetches_when_there_was_no_fetch_yet(self, test_db):
        _, fetch = await self._run(test_db, skip_if_recent=True)

        fetch.assert_awaited_once()

    @pytest.mark.asyncio
    async def test_fetches_when_the_last_fetch_is_in_the_future(self, test_db):
        """寫下時系統時鐘快了一天、之後校正回來：App 啟動與背景收集器照抓，不是一直當成剛抓過"""
        self._last_fetch(test_db, -24 * 60)

        _, fetch = await self._run(test_db, skip_if_recent=True)

        fetch.assert_awaited_once()

    @pytest.mark.asyncio
    async def test_the_scheduled_run_fetches_even_right_after_a_fetch(self, test_db):
        """排程登記時不帶參數。記的是開始的時間：下一輪觸發時常常只差幾毫秒不到一個間隔，排程也看它的話會隔一輪才抓一次"""
        self._last_fetch(test_db, 0)

        _, fetch = await self._run(test_db)

        fetch.assert_awaited_once()

    def test_the_schedule_registers_the_job_without_arguments(self):
        from apscheduler.schedulers.asyncio import AsyncIOScheduler
        # noinspection PyProtectedMember
        from services.scheduler import _register_release_job

        scheduler = AsyncIOScheduler()
        _register_release_job(scheduler)
        job = scheduler.get_job("fetch_releases")

        assert job is not None
        assert job.func is fetch_releases_job
        assert (tuple(job.args), dict(job.kwargs)) == ((), {})

    @pytest.mark.asyncio
    async def test_an_empty_watchlist_does_not_hold_back_the_first_batch(self, test_db, monkeypatch):
        """追蹤清單空著的那一輪沒有送出任何請求，不算抓過：之後加入的第一批，下一次開 app 或背景收集器執行就抓，
        不用等排程那一輪"""
        from db.models import Repo

        asked: list[str] = []

        class _GitHub:
            token = None
            token_rejected = False

            @staticmethod
            async def get_latest_release(_owner, name):
                asked.append(name)
                return None

        monkeypatch.setattr("services.release_fetcher.get_github_service", lambda: _GitHub())
        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)):
            assert await fetch_releases_job(skip_if_recent=True) is None
            test_db.add(Repo(owner="o", name="first", full_name="o/first", url="https://github.com/o/first"))
            test_db.commit()

            assert await fetch_releases_job(skip_if_recent=True) is None

        assert asked == ["first"]


class TestTrackRepoFailure:
    """_track_repo_failure 函式的測試（計數隔離由模組級 autouse fixture 保證）。"""

    def test_increments_count(self):
        """每失敗一次加 1，每個 repo 分開算。"""
        import services.scheduler as scheduler_module
        for repo_id in (1, 2, 1):
            _track_repo_failure(repo_id, "owner/repo", "API error")
        assert scheduler_module._repo_failure_counts == {1: 2, 2: 1}

    def test_warns_at_threshold(self):
        """剛好達到 FAILURE_ALERT_THRESHOLD 時記 warning。"""
        import services.scheduler as scheduler_module
        scheduler_module._repo_failure_counts[1] = FAILURE_ALERT_THRESHOLD - 1

        with patch('services.scheduler.logger') as mock_logger:
            _track_repo_failure(1, "owner/repo", "API error")
            mock_logger.warning.assert_called_once()
            assert "連續失敗" in mock_logger.warning.call_args[0][0]

    def test_warns_at_multiples_of_threshold(self):
        """達到門檻的倍數（例如 10、15）時記 warning。"""
        import services.scheduler as scheduler_module
        scheduler_module._repo_failure_counts[1] = FAILURE_ALERT_THRESHOLD * 2 - 1

        with patch('services.scheduler.logger') as mock_logger:
            _track_repo_failure(1, "owner/repo", "Still failing")
            mock_logger.warning.assert_called_once()
            assert "持續失敗" in mock_logger.warning.call_args[0][0]

    def test_no_warn_below_threshold(self):
        """未達門檻時不記 warning。"""
        with patch('services.scheduler.logger') as mock_logger:
            _track_repo_failure(1, "owner/repo", "API error")
            mock_logger.warning.assert_not_called()

    def test_truncates_long_reason(self):
        """log 裡的原因截到 200 字元。"""
        import services.scheduler as scheduler_module
        scheduler_module._repo_failure_counts[1] = FAILURE_ALERT_THRESHOLD - 1

        long_reason = "x" * 500
        with patch('services.scheduler.logger') as mock_logger:
            _track_repo_failure(1, "owner/repo", long_reason)
            logged_msg = mock_logger.warning.call_args[0][0]
            assert "x" * 200 in logged_msg
            assert "x" * 201 not in logged_msg


class TestCleanupOldSnapshots:
    """cleanup_old_snapshots 函式的測試。"""

    def test_cleanup_no_old_snapshots(self, test_db):
        """沒有快照超過保留期限時一筆都不刪。"""
        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)):
            deleted = cleanup_old_snapshots(retention_days=90)
            assert deleted == 0

    def test_cleanup_with_old_snapshots(self, test_db, mock_repo):
        """超過保留天數的快照會刪掉，今天的留著。"""
        from db.models import RepoSnapshot

        now = datetime.now(timezone.utc)

        # 超過保留期限（90 天）的舊快照
        old_snapshot = RepoSnapshot(
            repo_id=mock_repo.id,
            snapshot_date=(now - timedelta(days=100)).date(),
            fetched_at=now - timedelta(days=100),
            stars=100,
            forks=10,
            watchers=5,
            open_issues=1,
        )
        test_db.add(old_snapshot)

        # 今天的快照，沒超過保留天數
        recent_snapshot = RepoSnapshot(
            repo_id=mock_repo.id,
            snapshot_date=now.date(),
            fetched_at=now,
            stars=200,
            forks=20,
            watchers=10,
            open_issues=2,
        )
        test_db.add(recent_snapshot)
        test_db.commit()

        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)):
            deleted = cleanup_old_snapshots(retention_days=90)
            assert deleted == 1

        # 留下的是新快照，不是舊的
        remaining = test_db.query(RepoSnapshot).filter(
            RepoSnapshot.repo_id == mock_repo.id
        ).all()
        assert len(remaining) == 1
        assert remaining[0].stars == 200

    @staticmethod
    def _old_and_new_snapshot(db, repo):
        from db.models import RepoSnapshot

        now = datetime.now(timezone.utc)
        for days_ago in (100, 0):
            db.add(RepoSnapshot(
                repo_id=repo.id, snapshot_date=(now - timedelta(days=days_ago)).date(),
                fetched_at=now - timedelta(days=days_ago), stars=1, forks=0, watchers=0, open_issues=0,
            ))
        db.commit()

    def test_a_cleanup_that_deleted_snapshots_is_recorded(self, test_db, mock_repo):
        """最新快照的寫入時間不會因為刪了舊快照而變：前端靠同步狀態的清理時間，重讀涵蓋到被刪日子的圖表與回填狀態。"""
        from db.models import AppSettingKey
        from services.settings import get_setting

        self._old_and_new_snapshot(test_db, mock_repo)

        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)):
            assert cleanup_old_snapshots(retention_days=90) == 1

        recorded = get_setting(AppSettingKey.LAST_SNAPSHOT_CLEANUP_AT, test_db)
        assert recorded is not None
        assert datetime.fromisoformat(recorded).tzinfo is not None

    def test_old_snapshots_stay_when_the_cleanup_time_cannot_be_recorded(self, test_db, mock_repo):
        """刪了卻沒記下時間的話，前端要等下一次抓取寫入快照才會重讀，這段期間圖表留著被刪的日子：寫不進去就連刪除一起退回，
        下一輪再清。回 None（沒清成），不是 0（沒得刪）"""
        from db.models import RepoSnapshot

        self._old_and_new_snapshot(test_db, mock_repo)

        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)), \
             patch('services.scheduler.set_setting', side_effect=SQLAlchemyError("database is locked")):
            assert cleanup_old_snapshots(retention_days=90) is None

        assert test_db.query(RepoSnapshot).filter(RepoSnapshot.repo_id == mock_repo.id).count() == 2

    def test_a_cleanup_that_deleted_nothing_is_not_recorded(self, test_db, mock_repo):
        """沒刪到東西時畫面上的不用重讀：每一輪收集都會清（背景收集器每小時一輪），沒刪也記的話，前端每一輪都多重讀一次
        追蹤清單、圖表與儀表板。"""
        from db.models import AppSettingKey
        from services.settings import get_setting

        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)):
            assert cleanup_old_snapshots(retention_days=90) == 0

        assert get_setting(AppSettingKey.LAST_SNAPSHOT_CLEANUP_AT, test_db) is None

    def test_a_database_error_is_not_reported_as_nothing_to_delete(self, test_db):
        """資料庫出錯回 None、不回 0：0 是「沒得刪」，背景收集器的心跳要分得出這一輪沒清成"""
        from sqlalchemy.exc import SQLAlchemyError

        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)), \
             patch.object(test_db, 'query', side_effect=SQLAlchemyError("DB error")):
            assert cleanup_old_snapshots() is None

    @staticmethod
    def _rows(db, repo, observed_days_ago, backfilled_days_ago, pressed_days_ago=0):
        """先寫抓取的觀測列，再寫回填的舊日期列：回填新建的列 id 比較大，fetched_at 是按下回填的時間（不是觀測列）"""
        from datetime import time
        from db.models import RepoSnapshot
        from utils.time import utc_now

        now = utc_now()
        for days_ago in observed_days_ago:
            day = (now - timedelta(days=days_ago)).date()
            db.add(RepoSnapshot(repo_id=repo.id, snapshot_date=day, fetched_at=datetime.combine(day, time(12)),
                                stars=500 - days_ago, forks=7, watchers=3, open_issues=2))
            db.commit()
        for days_ago in backfilled_days_ago:
            db.add(RepoSnapshot(repo_id=repo.id, snapshot_date=(now - timedelta(days=days_ago)).date(),
                                fetched_at=now - timedelta(days=pressed_days_ago),
                                stars=500 - days_ago, forks=0, watchers=0, open_issues=0))
            db.commit()

    @staticmethod
    def _left(db, repo):
        """留下的列：(幾天前, 是不是觀測列)，由新到舊"""
        from db.models import RepoSnapshot
        from utils.time import utc_now

        today = utc_now().date()
        rows = db.query(RepoSnapshot).filter(RepoSnapshot.repo_id == repo.id).order_by(RepoSnapshot.snapshot_date.desc())
        return [((today - row.snapshot_date).days, row.observed) for row in rows]

    def test_backfilled_history_stays_however_old_it_is(self, test_db, mock_repo):
        """回填（routers/star_history.py）補進來的是使用者按「回填歷史」要的舊日子：照保留天數刪的話，按完下一輪收集就沒了。
        剛按完的、很久以前按的都留著，抓取寫下的列照樣只留保留天數內的"""
        self._rows(test_db, mock_repo, observed_days_ago=(0, 10, 120), backfilled_days_ago=(2000, 200, 91))
        self._rows(test_db, mock_repo, observed_days_ago=(), backfilled_days_ago=(400,), pressed_days_ago=100)

        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)):
            assert cleanup_old_snapshots(retention_days=90) == 1

        assert self._left(test_db, mock_repo) == [
            (0, True), (10, True), (91, False), (200, False), (400, False), (2000, False)]

    def test_the_newest_date_stays_when_every_row_is_past_retention(self, test_db, mock_repo, mock_multiple_repos):
        """這個 repo 每一列都超過保留天數（例如封存了、或一直抓不到）時留下日期最新的那一列：目前的星數讀的是它。
        看 id 挑「最新」的話，回填的舊日期列 id 比較大，抓取寫下的兩列都會被刪。另一個 repo 有今天的列，「最新」是每個 repo
        各自算的"""
        other = mock_multiple_repos[0]
        self._rows(test_db, mock_repo, observed_days_ago=(120, 100), backfilled_days_ago=(300, 200))
        self._rows(test_db, other, observed_days_ago=(0,), backfilled_days_ago=())

        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)):
            assert cleanup_old_snapshots(retention_days=90) == 1

        assert self._left(test_db, mock_repo) == [(100, True), (200, False), (300, False)]
        assert self._left(test_db, other) == [(0, True)]

    def test_a_row_exactly_retention_days_old_stays(self, test_db, mock_repo):
        """刪的是日期早於「今天（UTC）減保留天數」的列：剛好是那一天的列留著，早一天的才刪"""
        self._rows(test_db, mock_repo, observed_days_ago=(91, 90, 0), backfilled_days_ago=())

        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)):
            assert cleanup_old_snapshots(retention_days=90) == 1

        assert self._left(test_db, mock_repo) == [(0, True), (90, True)]

    def test_an_observed_row_older_than_a_backfilled_one_still_goes(self, test_db, mock_repo):
        """日期最新的那一列是回填列時（回填補到最後一次抓到之後、之後一直沒抓成功），目前的星數讀的是它：
        抓取寫下的列比它舊、又超過保留天數，照刪"""
        self._rows(test_db, mock_repo, observed_days_ago=(120,), backfilled_days_ago=(110, 100))

        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)):
            assert cleanup_old_snapshots(retention_days=90) == 1

        assert self._left(test_db, mock_repo) == [(100, False), (110, False)]


class TestBothCleanupPathsReadTheSameRetention:
    """排程的快照清理（App 連續開著時每 24 小時）與每一輪收集的清理（App 啟動、背景收集器）都照設定頁的保留天數刪，
    沒設定過用預設值。兩條路各讀各的話，同一份設定會被照兩個天數刪。

    讀設定丟例外、或存的值不是設定頁能設的 30–730 天時，記一行 WARNING（帶這一步的 job_id）、這一輪不清，收集那條回報
    沒清成。不退回預設值：設了 730 天的人，一次讀失敗就會照 90 天永久刪掉 90～730 天前的快照"""

    @staticmethod
    def _scheduled():
        from services.scheduler import _cleanup_snapshots_job
        _cleanup_snapshots_job()
        return None

    @staticmethod
    def _in_collection():
        from services.scheduler import cleanup_snapshots_for_collection
        return cleanup_snapshots_for_collection()

    PATHS = [pytest.param("_scheduled", id="scheduled"), pytest.param("_in_collection", id="collection")]

    def _run(self, path, test_db, **get_setting_patch):
        """跑一條路，清理本身換掉：回傳（換掉的清理, 這一步回報的問題）。排程那條不回報，問題一律是 None"""
        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)), \
             patch('services.scheduler.cleanup_old_snapshots', return_value=0) as cleanup:
            if get_setting_patch:
                with patch('services.scheduler.get_setting', **get_setting_patch):
                    problem = getattr(self, path)()
            else:
                problem = getattr(self, path)()
        return cleanup, problem

    def _retention_used(self, path, test_db, **get_setting_patch):
        cleanup, problem = self._run(path, test_db, **get_setting_patch)
        assert problem is None
        cleanup.assert_called_once()
        return cleanup.call_args.args[0]

    def _skipped(self, path, test_db, caplog, **get_setting_patch):
        """這一輪沒清：清理沒被叫到；收集那條回報沒清成。回傳 WARNING 的訊息"""
        import logging

        with caplog.at_level(logging.INFO, logger="services.scheduler"):
            cleanup, problem = self._run(path, test_db, **get_setting_patch)

        cleanup.assert_not_called()
        assert problem == (None if path == "_scheduled" else "snapshot cleanup failed")
        return [r.getMessage() for r in caplog.records if r.levelno == logging.WARNING]

    @staticmethod
    def _store(test_db, value):
        from db.models import AppSettingKey
        from services.settings import set_setting

        set_setting(AppSettingKey.SNAPSHOT_RETENTION_DAYS, value, test_db)

    @pytest.mark.parametrize("path", PATHS)
    @pytest.mark.parametrize("days", [30, 45, 730])
    def test_the_setting_is_used(self, test_db, path, days):
        """設定頁能設的頭尾兩個值也照用"""
        self._store(test_db, str(days))

        assert self._retention_used(path, test_db) == days

    @pytest.mark.parametrize("path", PATHS)
    def test_the_default_when_never_set(self, test_db, path):
        from constants import DEFAULT_SNAPSHOT_RETENTION_DAYS

        assert self._retention_used(path, test_db) == DEFAULT_SNAPSHOT_RETENTION_DAYS

    @pytest.mark.parametrize("path", PATHS)
    def test_nothing_is_cleaned_when_the_setting_cannot_be_read(self, test_db, path, caplog):
        import re

        self._store(test_db, "730")
        warnings = self._skipped(path, test_db, caplog, side_effect=SQLAlchemyError("database is locked"))

        assert len(warnings) == 1, warnings
        assert re.fullmatch(
            r"\[排程\] \[[0-9a-f]{8}\] 讀取快照保留天數失敗，這一輪不清理快照: database is locked", warnings[0]
        ), warnings[0]

    @pytest.mark.parametrize("path", PATHS)
    @pytest.mark.parametrize("value", [
        pytest.param("29", id="below-the-range"),
        pytest.param("731", id="above-the-range"),
        pytest.param("ninety", id="not-a-number"),
        pytest.param("", id="empty"),
        pytest.param("90.0", id="not-an-integer"),
    ])
    def test_nothing_is_cleaned_when_the_stored_value_is_not_a_retention(self, test_db, path, value, caplog):
        """API 只收 30–730，範圍外的值要有人直接改資料庫才會出現。空字串不是沒設定過（沒設定過讀到的是 None）"""
        import re

        self._store(test_db, value)
        warnings = self._skipped(path, test_db, caplog)

        assert len(warnings) == 1, warnings
        assert re.fullmatch(
            rf"\[排程\] \[[0-9a-f]{{8}}\] 快照保留天數的設定值 {re.escape(repr(value))} 不是 30–730 之間的整數，"
            r"這一輪不清理快照",
            warnings[0],
        ), warnings[0]


class TestBackupJob:
    """backup_job 函式的測試。"""

    def test_skips_memory_database(self):
        """資料庫是 :memory: 時跳過備份。"""
        with patch('services.scheduler.DATABASE_URL', 'sqlite:///:memory:'), \
             patch('services.scheduler.backup_database') as mock_backup:
            backup_job()

            mock_backup.assert_not_called()

    def test_skips_test_environment(self):
        """ENV=test 時跳過備份。"""
        with patch('services.scheduler.DATABASE_URL', 'sqlite:///test.db'), \
             patch.dict('os.environ', {'ENV': 'test'}), \
             patch('services.scheduler.backup_database') as mock_backup:
            backup_job()

            mock_backup.assert_not_called()

    def test_backup_success(self):
        """備份成功。"""
        with patch('services.scheduler.DATABASE_URL', 'sqlite:///app.db'), \
             patch.dict('os.environ', {}, clear=True), \
             patch('services.scheduler.backup_database') as mock_backup:
            mock_backup.return_value = "/backups/app_20240101.db"

            backup_job()

            mock_backup.assert_called_once_with("app.db", retention_days=7)

    def test_backup_returns_none(self):
        """處理備份失敗（回傳 None）。"""
        with patch('services.scheduler.DATABASE_URL', 'sqlite:///app.db'), \
             patch.dict('os.environ', {}, clear=True), \
             patch('services.scheduler.backup_database') as mock_backup:
            mock_backup.return_value = None

            backup_job()  # 失敗不得外洩例外（APScheduler job 不該炸）

            mock_backup.assert_called_once()

    def test_backup_os_error(self):
        """處理備份時的 OSError。"""
        with patch('services.scheduler.DATABASE_URL', 'sqlite:///app.db'), \
             patch.dict('os.environ', {}, clear=True), \
             patch('services.scheduler.backup_database') as mock_backup:
            mock_backup.side_effect = OSError("Disk full")

            backup_job()  # 失敗不得外洩例外（APScheduler job 不該炸）

            mock_backup.assert_called_once()


class TestCheckAlertsJobErrors:
    """check_alerts_job 邊界情況的測試。"""

    def test_handles_sqlalchemy_error(self, test_db, clean_health, caplog):
        """處理警報檢查時的 SQLAlchemyError。"""
        from sqlalchemy.exc import SQLAlchemyError

        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)), \
             patch('services.scheduler.check_all_alerts') as mock_check:
            mock_check.side_effect = SQLAlchemyError("Connection lost")

            # 上一輪是部分失敗：這一輪整輪中斷時，條數要清掉
            _update_health(last_alert_check_failure=1.0, last_alert_check_failed_rules=2)
            problem = check_alerts_job()  # 可恢復，不該讓排程中斷

        assert get_scheduler_health()["last_alert_check"] is None
        assert problem == "alert check failed"
        failure = get_scheduler_health()["last_alert_check_failure"]
        assert isinstance(failure, float)
        assert failure > 1.0
        assert get_scheduler_health()["last_alert_check_failed_rules"] is None
        # DB 錯誤是預期得到的，用 error 不用 critical
        assert any(r.levelname == "ERROR" for r in caplog.records)
        assert not any(r.levelname == "CRITICAL" for r in caplog.records)


class TestBackgroundJobsReportWhatTheyMissed:
    """HN 與版本兩個 job 把錯誤吞掉（排程不能中斷），回傳沒做完的一句說明給背景收集器的心跳；都做完回 None"""

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        ("result", "expected"),
        [
            pytest.param({"repos_processed": 3, "new_hn_signals": 1, "errors": 0}, None, id="all-fetched"),
            pytest.param({"repos_processed": 3, "new_hn_signals": 0, "errors": 2}, "2/3 HN fetch failed", id="some-failed"),
        ],
    )
    async def test_hn_job_reports_failed_repos(self, test_db, result, expected):
        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)), \
             patch('services.scheduler.fetch_all_context_signals', new_callable=AsyncMock, return_value=result), \
             patch('services.context_fetcher.cleanup_old_context_signals',
                   return_value={"deleted_by_age": 0, "deleted_by_limit": 0}) as cleanup:
            assert await fetch_context_signals_job() == expected
        # 有 repo 沒抓到時照樣清理：有失敗就不清的話，每輪都有幾個查不到時會一直清不到
        cleanup.assert_called_once()

    @pytest.mark.asyncio
    @pytest.mark.parametrize("error", [SQLAlchemyError("DB error"), RuntimeError("boom")])
    async def test_hn_job_reports_a_failed_round(self, test_db, error):
        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)), \
             patch('services.scheduler.fetch_all_context_signals', new_callable=AsyncMock, side_effect=error):
            assert await fetch_context_signals_job() == "HN fetch failed"

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        ("result", "expected"),
        [
            pytest.param({"repos_processed": 5, "new_releases": 1, "repos_without_releases": 2, "errors": 0},
                         None, id="all-fetched"),
            pytest.param({"repos_processed": 5, "new_releases": 0, "repos_without_releases": 0, "errors": 4},
                         "4/5 release fetch failed", id="some-failed"),
            # 停下來的那一輪，沒送出的也算失敗：不說明的話看起來像斷網
            pytest.param({"repos_processed": 5, "new_releases": 1, "repos_without_releases": 0, "errors": 4,
                          "rate_limited": 1, "auth_rejected": 0},
                         "4/5 release fetch failed; GitHub rate limited", id="rate-limited"),
            pytest.param({"repos_processed": 5, "new_releases": 1, "repos_without_releases": 0, "errors": 4,
                          "rate_limited": 0, "auth_rejected": 1},
                         "4/5 release fetch failed; GitHub token rejected", id="token-rejected"),
        ],
    )
    async def test_release_job_reports_failed_repos(self, test_db, result, expected):
        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)), \
             patch('services.scheduler.fetched_recently', return_value=False), \
             patch('services.scheduler.fetch_all_releases', new_callable=AsyncMock, return_value=result):
            assert await fetch_releases_job() == expected

    @pytest.mark.asyncio
    @pytest.mark.parametrize("error", [SQLAlchemyError("DB error"), RuntimeError("boom")])
    async def test_release_job_reports_a_failed_round(self, test_db, error):
        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)), \
             patch('services.scheduler.fetched_recently', return_value=False), \
             patch('services.scheduler.fetch_all_releases', new_callable=AsyncMock, side_effect=error):
            assert await fetch_releases_job() == "release fetch failed"

    @pytest.mark.asyncio
    async def test_release_job_skipped_within_its_interval_is_not_a_problem(self, test_db):
        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)), \
             patch('services.scheduler.fetched_recently', return_value=True), \
             patch('services.scheduler.fetch_all_releases', new_callable=AsyncMock) as fetch:
            assert await fetch_releases_job(skip_if_recent=True) is None
        fetch.assert_not_called()


class TestFetchContextSignalsJobCleanup:
    """fetch_context_signals_job 清理路徑的測試。"""

    @pytest.mark.asyncio
    async def test_runs_cleanup_after_fetch(self, test_db):
        """抓取成功後執行 cleanup_old_context_signals。"""
        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)), \
             patch('services.scheduler.fetch_all_context_signals', new_callable=AsyncMock) as mock_fetch, \
             patch('services.context_fetcher.cleanup_old_context_signals') as mock_cleanup:

            # 與 fetch_all_context_signals 的真實回傳形狀一致
            mock_fetch.return_value = {"repos_processed": 2, "new_hn_signals": 3, "errors": 0}
            mock_cleanup.return_value = {"deleted_by_age": 5, "deleted_by_limit": 0}

            await fetch_context_signals_job()

            mock_cleanup.assert_called_once()

    @pytest.mark.asyncio
    async def test_handles_sqlalchemy_error(self, test_db, caplog):
        """處理抓取情境訊號時的 SQLAlchemyError。"""
        from sqlalchemy.exc import SQLAlchemyError

        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)), \
             patch('services.scheduler.fetch_all_context_signals', new_callable=AsyncMock) as mock_fetch:

            mock_fetch.side_effect = SQLAlchemyError("DB error")

            await fetch_context_signals_job()  # 可恢復，不該讓排程中斷

        assert any(r.levelname == "ERROR" for r in caplog.records)
        assert not any(r.levelname == "CRITICAL" for r in caplog.records)


class TestFeedJob:
    """每日 feed 產生任務。"""

    @pytest.mark.asyncio
    async def test_generate_feed_job_invokes_pipeline(self, test_db):
        """generate_feed_job 會呼叫 feed 產生流程。"""
        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)), \
             patch('services.scheduler.get_github_service'), \
             patch('services.scheduler.generate_feed',
                   new=AsyncMock(return_value=5)) as mock_gen:
            from services.scheduler import generate_feed_job
            await generate_feed_job()
        mock_gen.assert_awaited_once()

    @pytest.mark.asyncio
    async def test_generate_feed_job_keys_by_local_date_not_utc(self, test_db):
        """feed_date 要用 local_today()，不能用 utc_now().date()：排程照本機時區在 07:30 觸發，
        在台灣那時 UTC 還是前一天，批次會記到錯的日期。
        """
        from datetime import date
        sentinel_local_date = date(2099, 1, 1)
        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)), \
             patch('services.scheduler.get_github_service'), \
             patch('services.scheduler.local_today', return_value=sentinel_local_date), \
             patch('services.scheduler.generate_feed',
                   new=AsyncMock(return_value=1)) as mock_gen:
            from services.scheduler import generate_feed_job
            await generate_feed_job()
        _db_arg, _github_arg, feed_date_arg = mock_gen.call_args.args
        assert feed_date_arg == sentinel_local_date

    @pytest.mark.asyncio
    @pytest.mark.parametrize("error_factory", [
        lambda: httpx.ConnectError("connection refused"),
        lambda: GitHubAPIError("Bad credentials", status_code=401),
        lambda: InterestsRejectedError(),
    ], ids=["github-unreachable", "github-error", "interests-rejected"])
    async def test_generate_feed_job_logs_github_failure_as_error_not_critical(
            self, test_db, caplog, error_factory):
        """每個興趣都沒搜到時 generate_feed 會照原樣拋出：連不上 GitHub 是預期中的失敗，記 ERROR，不記成「未預期」的 CRITICAL。"""
        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)), \
             patch('services.scheduler.get_github_service'), \
             patch('services.scheduler.generate_feed', new=AsyncMock(side_effect=error_factory())):
            from services.scheduler import generate_feed_job
            await generate_feed_job()

        assert any(r.levelname == "ERROR" for r in caplog.records)
        assert not any(r.levelname == "CRITICAL" for r in caplog.records)

    def test_feed_job_runs_every_day_at_0730_local_time(self, monkeypatch):
        """_register_feed_job 註冊 id 是 "daily_feed" 的工作，本機時間每天 07:30 執行。"""
        from apscheduler.schedulers.asyncio import AsyncIOScheduler
        from services.scheduler import _register_feed_job

        # 本機時區固定成 UTC−5：用真的時區時，CI 是 UTC，分不出照本機還是照 UTC
        local = timezone(timedelta(hours=-5))
        monkeypatch.setattr("apscheduler.triggers.cron.get_localzone", lambda: local)
        scheduler = AsyncIOScheduler()
        _register_feed_job(scheduler)
        job = scheduler.get_job("daily_feed")
        assert job is not None

        # 從 8/28 午夜起連續算 8 次：一個禮拜的每一天都有，也跨過月底
        midnight = datetime(2026, 8, 28, tzinfo=local)
        fires: list[datetime] = []
        for _ in range(8):
            previous = fires[-1] if fires else None
            fires.append(job.trigger.get_next_fire_time(previous, previous or midnight))
        assert fires == [midnight + timedelta(days=day, hours=7, minutes=30) for day in range(8)]


class TestEarlySignalDetectionRunsAfterFetch:
    """
    早期訊號偵測必須真的被呼叫。

    正式程式裡只有 fetch_all_repos_holding_lock 的尾端會呼叫 run_detection。沒有呼叫的話不會再有新的訊號，設定頁那四個門檻
    調了也沒作用；既有的訊號過期之後，儀表板只會說目前沒有訊號、或還沒檢查過，看不出偵測停了。
    直接呼叫 run_detection 的測試照樣會綠。

    掛在抓取的尾端而不是自己一個排程任務，理由是：
    偵測吃的正是抓取剛寫進去的資料；而且抓取在 App 啟動時那一輪收集
    （services/collection.py）裡就會跑，IntervalTrigger 要等第一個間隔過完。
    """

    @pytest.mark.asyncio
    async def test_fetch_job_triggers_detection(self, monkeypatch):
        from services import scheduler as sched
        import services.anomaly_detector as det

        calls: list[str] = []

        def fake_run_detection(_db):
            calls.append("ran")
            return {"repos_scanned": 0, "signals_detected": 0, "by_type": {}}

        monkeypatch.setattr(det, "run_detection", fake_run_detection)
        monkeypatch.setattr(sched, "_build_need_fetch_query",
                            lambda db, m, log: (_FakeQuery(), 0, None))

        async with sched.fetch_all_lock:
            await sched.fetch_all_repos_holding_lock(skip_recent_minutes=0)

        assert calls == ["ran"], "抓取完成後沒有觸發早期訊號偵測"

    @pytest.mark.asyncio
    async def test_detection_failure_does_not_fail_the_fetch(self, monkeypatch):
        """偵測炸掉不該讓整輪抓取算失敗——抓到的資料已經寫進去了。"""
        from services import scheduler as sched
        import services.anomaly_detector as det

        def boom(_db):
            raise RuntimeError("偵測爆炸")

        monkeypatch.setattr(det, "run_detection", boom)
        monkeypatch.setattr(sched, "_build_need_fetch_query",
                            lambda db, m, log: (_FakeQuery(), 0, None))

        # 不該拋出
        async with sched.fetch_all_lock:
            await sched.fetch_all_repos_holding_lock(skip_recent_minutes=0)


class _FakeQuery:
    @staticmethod
    def all():
        return []


class TestDetectionSaveFailureSurfacesInJobLog:
    @pytest.mark.asyncio
    async def test_summary_line_is_error_not_calm_zero(self, test_db, mock_repo, clean_health, caplog):
        """儲存失敗的摘要行必須是 ERROR 且寫明失敗，不能是 INFO 的「寫入 0 個」。"""
        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)), \
             patch('services.scheduler.fetch_repo_data', new_callable=AsyncMock) as mock_fetch, \
             patch('services.scheduler.update_repo_from_github'), \
             patch('services.anomaly_detector.run_detection',
                   return_value={"repos_scanned": 1, "signals_detected": 0,
                                 "by_type": {"sudden_spike": 2}, "save_failed": True}):
            mock_fetch.return_value = {"stargazers_count": 1}

            await fetch_all_repos_job()

        errors = [r for r in caplog.records if r.levelname == "ERROR" and "儲存失敗" in r.getMessage()]
        assert errors, "save_failed 必須以 ERROR 現形"
        calm = [r for r in caplog.records if "寫入 0 個訊號" in r.getMessage()]
        assert not calm, "不得同時輸出『今天很平靜』的假象行"

    @pytest.mark.asyncio
    async def test_fetch_job_returns_counts_for_the_heartbeat(self, test_db, mock_repo, clean_health):
        """無頭收集器的心跳讀這個回傳值——沒有它，全滅也會寫 ok。"""
        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)), \
             patch('services.scheduler.fetch_repo_data', new_callable=AsyncMock) as mock_fetch, \
             patch('services.scheduler.update_repo_from_github'):
            mock_fetch.return_value = {"stargazers_count": 1}

            counts = await fetch_all_repos_job()

        assert counts is not None
        assert counts["success"] == 1
        assert counts["errors"] == 0


class TestFetchAllHoldingLock:
    """fetch_all_repos_holding_lock 只在持有 fetch_all_lock 時跑：不持鎖的話，手動與排程的全量抓取可能同時跑。"""

    @pytest.mark.asyncio
    async def test_calling_it_without_the_lock_raises(self, test_db, mock_repo):
        from services.scheduler import fetch_all_lock, fetch_all_repos_holding_lock

        assert not fetch_all_lock.locked()
        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)), \
             patch('services.scheduler.fetch_repo_data', new_callable=AsyncMock) as mock_fetch, \
             pytest.raises(RuntimeError, match="fetch_all_lock"):
            await fetch_all_repos_holding_lock(skip_recent_minutes=0)

        mock_fetch.assert_not_awaited()

    @pytest.mark.asyncio
    @pytest.mark.parametrize(("background", "kind", "other"), [
        pytest.param(False, "手動", "排程", id="refresh-everything"),
        pytest.param(True, "排程", "手動", id="background"),
    ])
    async def test_the_log_says_whether_it_was_started_by_hand(
        self, test_db, mock_repo, clean_health, caplog, background, kind, other,
    ):
        """手動的「全部重新整理」與排程走同一份實作：開始與完成那兩行要分得出是哪一種"""
        import logging

        from services.scheduler import fetch_all_lock, fetch_all_repos_holding_lock

        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)), \
             patch('services.scheduler.fetch_repo_data', new_callable=AsyncMock, return_value=None), \
             caplog.at_level(logging.INFO, logger="services.scheduler"):
            async with fetch_all_lock:
                await fetch_all_repos_holding_lock(skip_recent_minutes=0, background=background)

        messages = [r.getMessage() for r in caplog.records if r.name == "services.scheduler"]
        assert any(f"開始{kind}抓取" in m for m in messages)
        assert any(f"{kind}抓取完成" in m for m in messages)
        assert not any(f"{other}抓取" in m for m in messages)


# 固定 correlation ID：斷言才寫得出它應該出現在哪幾行、出現幾次
_JOB_ID = "abcdef12"
_FIXED_UUID = uuid.UUID(_JOB_ID + "0" * 24)


async def _cleanup_with_an_unreadable_setting(test_db):
    from services.scheduler import _cleanup_snapshots_job

    with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)), \
         patch('services.scheduler.get_setting', side_effect=SQLAlchemyError("database is locked")), \
         patch('services.scheduler.cleanup_old_snapshots', return_value=0):
        _cleanup_snapshots_job()


def _alert_check(result=None, error=None):
    async def run(test_db):
        with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)), \
             patch('services.scheduler.check_all_alerts', return_value=result, side_effect=error):
            check_alerts_job()
    return run


async def _fetch_round(test_db):
    """兩個 repo：一個逾時、一個抓到並寫入；也走到 _apply_fetched_repo_data 與早期訊號偵測那幾行"""
    from db.models import Repo

    for github_id, name in enumerate(("ok", "slow"), start=1):
        test_db.add(Repo(owner="o", name=name, full_name=f"o/{name}", url=f"https://github.com/o/{name}",
                         github_id=github_id))
    test_db.commit()

    async def fetch(_owner, name, **_kwargs):
        if name == "slow":
            raise httpx.ReadTimeout("")
        return {"stargazers_count": 1}

    with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)), \
         patch('services.scheduler.fetch_repo_data', side_effect=fetch), \
         patch('services.scheduler.update_repo_from_github'), \
         patch('services.anomaly_detector.run_detection',
               return_value={"repos_scanned": 2, "signals_detected": 0, "by_type": {}}):
        await fetch_all_repos_job(skip_recent_minutes=0)


async def _fetch_round_with_nothing_tracked(test_db):
    with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)):
        await fetch_all_repos_job(skip_recent_minutes=0)


async def _hn_round(test_db):
    with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)), \
         patch('services.scheduler.fetch_all_context_signals', new_callable=AsyncMock,
               return_value={"repos_processed": 1, "new_hn_signals": 0, "errors": 0}), \
         patch('services.context_fetcher.cleanup_old_context_signals',
               return_value={"deleted_by_age": 1, "deleted_by_limit": 0}):
        await fetch_context_signals_job()


async def _release_round(test_db):
    with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)), \
         patch('services.scheduler.fetch_all_releases', new_callable=AsyncMock,
               return_value={"repos_processed": 1, "new_releases": 0, "repos_without_releases": 0, "errors": 0}):
        await fetch_releases_job()


async def _feed_round(test_db):
    from services.scheduler import generate_feed_job

    with patch('services.scheduler.get_db_session', new=_mock_db_ctx(test_db)), \
         patch('services.scheduler.get_github_service'), \
         patch('services.scheduler.generate_feed', new_callable=AsyncMock, return_value=3):
        await generate_feed_job()


class TestJobLogLinesCarryTheJobId:
    """排程工作用自己的 job logger 寫的每一行都帶 job_id、而且只出現一次：查 log 時靠它把同一輪的訊息串起來。
    工作裡呼叫的其他函式用模組 logger 寫的不帶（例如 cleanup_old_snapshots、_track_repo_failure），這裡的情境不涵蓋它們。

    全域的日誌格式沒有 %(job_id)s，LoggerAdapter 的 extra 不會出現在訊息裡，要寫進訊息本身。
    """

    @pytest.mark.asyncio
    async def test_the_cleanup_job_says_which_round_could_not_read_the_setting(self, test_db, caplog):
        import logging

        with patch('services.scheduler.uuid.uuid4', return_value=_FIXED_UUID), \
             caplog.at_level(logging.DEBUG, logger="services.scheduler"):
            await _cleanup_with_an_unreadable_setting(test_db)

        failed = [r.getMessage() for r in caplog.records if "讀取快照保留天數失敗" in r.getMessage()]
        assert failed
        assert f"[{_JOB_ID}]" in failed[0]

    @pytest.mark.asyncio
    @pytest.mark.parametrize("run_job", [
        pytest.param(_cleanup_with_an_unreadable_setting, id="cleanup-setting-unreadable"),
        pytest.param(_alert_check(result=AlertCheckResult(triggered=[MagicMock()], failed_rule_ids=[7, 9])),
                     id="alerts-rules-not-checked"),
        pytest.param(_alert_check(result=AlertCheckResult(triggered=[], failed_rule_ids=[])),
                     id="alerts-nothing-triggered"),
        pytest.param(_alert_check(error=SQLAlchemyError("database is locked")), id="alerts-db-error"),
        pytest.param(_alert_check(error=RuntimeError("boom")), id="alerts-unexpected-error"),
        pytest.param(_fetch_round, id="fetch-round"),
        pytest.param(_fetch_round_with_nothing_tracked, id="fetch-nothing-tracked"),
        pytest.param(_hn_round, id="hn-round"),
        pytest.param(_release_round, id="release-round"),
        pytest.param(_feed_round, id="feed-round"),
    ])
    async def test_every_line_of_a_job_has_the_job_id_exactly_once(self, test_db, clean_health, caplog, run_job):
        import logging

        with patch('services.scheduler.uuid.uuid4', return_value=_FIXED_UUID), \
             caplog.at_level(logging.DEBUG, logger="services.scheduler"):
            await run_job(test_db)

        lines = [r.getMessage() for r in caplog.records if r.name == "services.scheduler"]
        # 至少有開始那一行與這個情境要看的那一行
        assert len(lines) >= 2, lines
        for line in lines:
            assert line.count(_JOB_ID) == 1, line


class TestJobLoggerKeepsTheLoggingArguments:
    """_JobLogger 只在訊息前加標記：exc_info、stack_info 要原樣交給 logging，record 上帶著這一輪的 job_id。
    各種 job 的未預期錯誤都靠 exception() 或 exc_info 留下 traceback，漏帶的話只剩一行訊息"""

    def test_the_exception_and_its_traceback_reach_the_record(self, caplog):
        import logging

        from services.scheduler import _JobLogger

        log = _JobLogger()
        error = RuntimeError("boom")
        with caplog.at_level(logging.DEBUG, logger="services.scheduler"):
            try:
                raise error
            except RuntimeError:
                log.exception("未預期錯誤")
            log.error("抓取失敗", exc_info=error)
            log.info("目前位置", stack_info=True)

        by_message = {r.getMessage().split("] ", 2)[-1]: r for r in caplog.records}
        assert by_message["未預期錯誤"].exc_info[1] is error
        assert by_message["抓取失敗"].exc_info[1] is error
        assert by_message["目前位置"].stack_info is not None
        assert all(r.job_id == log.job_id for r in caplog.records)


@asynccontextmanager
async def _own_scheduler():
    """換上一個只給這條測試用的 AsyncIOScheduler（預設的 MemoryJobStore：不碰資料庫，job 也不必能序列化），結束時還原"""
    import asyncio

    import services.scheduler as scheduler_module
    from apscheduler.schedulers.asyncio import AsyncIOScheduler

    scheduler = AsyncIOScheduler()
    original = scheduler_module._scheduler
    scheduler_module._scheduler = scheduler
    scheduler.start()
    try:
        yield scheduler
    finally:
        # 已經排進 loop 的關閉先跑完，還在跑的才自己關：重複關閉會在 loop 的 callback 裡丟 SchedulerNotRunningError
        for _ in range(10):
            await asyncio.sleep(0)
        if scheduler.running:
            scheduler.shutdown(wait=False)
            await asyncio.sleep(0)
        scheduler_module._scheduler = original


class TestStopScheduler:
    """stop_scheduler 不等進行中的工作做完；返回時關閉已經做完。"""

    @pytest.mark.asyncio
    async def test_a_running_async_job_is_cancelled_not_awaited(self):
        """描述現況的釘子：apscheduler 3.x 的 AsyncIOExecutor 關閉時對還沒做完的 async 工作一律 cancel()，不看 wait。
        apscheduler 改成等工作做完（或不再取消）時這條會紅，stop_scheduler 的 docstring 與 main.py lifespan 的註解要跟著改"""
        import asyncio

        from services.scheduler import stop_scheduler

        started = asyncio.Event()
        release = asyncio.Event()
        outcome: list[str] = []
        job_tasks: list[asyncio.Task] = []

        async def stuck_job():
            job_tasks.append(asyncio.current_task())
            started.set()
            try:
                await release.wait()
                outcome.append("finished")
            except asyncio.CancelledError:
                outcome.append("cancelled")
                raise

        async with _own_scheduler() as scheduler:
            scheduler.add_job(stuck_job)
            await asyncio.wait_for(started.wait(), timeout=5)
            try:
                await stop_scheduler()
                # 返回時已經被要求取消（CancelledError 在下一次輪到它時才丟進去）
                assert job_tasks[0].cancelling() == 1
                for _ in range(10):
                    await asyncio.sleep(0)
                assert outcome == ["cancelled"]
            finally:
                # 沒被取消的話讓它做完，不留下沒結束的 task
                release.set()

    @pytest.mark.asyncio
    async def test_the_shutdown_is_done_when_it_returns(self):
        """AsyncIOScheduler.shutdown 只把關閉排進 loop 就返回：stop_scheduler 返回時要已經做完，
        「排程器已停止」那一行才是真的（返回時進行中的工作已被要求取消，見 test_a_running_async_job_is_cancelled_not_awaited）"""
        from services.scheduler import stop_scheduler

        async with _own_scheduler() as scheduler:
            await stop_scheduler()
            assert not scheduler.running

    @pytest.mark.asyncio
    async def test_a_scheduler_that_never_started_is_left_alone(self):
        """排程器沒在跑時呼叫 stop_scheduler（例如沒呼叫過 start_scheduler）：不能再 shutdown，沒在跑的排程器 shutdown 會丟
        SchedulerNotRunningError"""
        import services.scheduler as scheduler_module
        from apscheduler.schedulers.asyncio import AsyncIOScheduler
        from services.scheduler import stop_scheduler

        original = scheduler_module._scheduler
        scheduler_module._scheduler = AsyncIOScheduler()
        try:
            await stop_scheduler()
        finally:
            scheduler_module._scheduler = original
