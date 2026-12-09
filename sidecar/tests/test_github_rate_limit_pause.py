"""背景工作在 GitHub 限流期間不送。

被 GitHub 的 core 配額限流時，記下可以再送的時間（存在資料庫：App 與背景收集器是兩個行程，重開 app、
開發模式熱重載也會重起行程）：背景的一輪停下時記，使用者自己按的（加入、重新整理、回填…）碰到限流也記，碰到的是同一份配額。
在那之前，背景的主抓取、抓新版本、開 app 與背景收集器的星標同步都跳過這一輪；使用者自己按的照送。

只認 core 配額（GitHub 回應的 x-ratelimit-resource）：搜尋有自己每分鐘的配額，搜尋被限流不代表 core 也是。
記下的時間超過現在＋1 小時（主要配額一小時重置一次）當成不可信、不擋；剛好到期、讀不懂也不擋。
帶 token 與不帶 token 的請求被限流分開記（GitHub 對前者照帳號算、後者照 IP 算），背景工作只看跟自己同一種的：
App 與背景收集器用的憑證可能不同，一邊不帶 token 被限流不能擋住另一邊。用的 token 換了（連結了新 token、斷開、
被拒的 token 清掉）時清掉帶 token 的那份；不帶 token 的那份照 IP 算，換 token 不換 IP，留著。
"""

import logging
import os
import time
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock, MagicMock, patch

import httpx
import pytest
from sqlalchemy.exc import OperationalError

from db.models import AppSettingKey, Repo, RepoSnapshot
from schemas.time import to_utc_iso
from services.github import (
    GitHubAPIError,
    GitHubRateLimitError,
    core_rate_limited_until,
    handle_github_response,
    note_core_rate_limit,
)
from services.settings import get_setting, set_setting
from services.star_sync import StarredFetch, sync_starred_repos
from utils.time import local_time_text, utc_now

KEYS = {
    True: AppSettingKey.GITHUB_RATE_LIMITED_UNTIL_AUTHENTICATED,
    False: AppSettingKey.GITHUB_RATE_LIMITED_UNTIL_UNAUTHENTICATED,
}
KEY = KEYS[True]
NOW = datetime(2026, 12, 9, 7, 0, 0)


def _core_limit(in_seconds: int = 1800, resource: str | None = "core",
                authenticated: bool | None = True) -> GitHubRateLimitError:
    return GitHubRateLimitError(
        "GitHub API rate limit exceeded (remaining: 0)", 403,
        reset_at=int(time.time()) + in_seconds, resource=resource, authenticated=authenticated,
    )


def _request(with_token: bool = True) -> httpx.Request:
    headers = {"Authorization": "Bearer ghp_x"} if with_token else {}
    return httpx.Request("GET", "https://api.github.com/repos/o/r", headers=headers)


def _nothing_recorded(db) -> bool:
    return all(get_setting(key, db) is None for key in KEYS.values())


def _as_utc(reset_at: int) -> datetime:
    return datetime.fromtimestamp(reset_at, timezone.utc).replace(tzinfo=None)


def _pause(db, seconds: float = 1800, authenticated: bool = True) -> datetime:
    until = utc_now() + timedelta(seconds=seconds)
    set_setting(KEYS[authenticated], to_utc_iso(until), db)
    return until


@pytest.fixture
def service_with_a_token():
    """排程看用的 service 帶不帶 token，只看同一種記下的限流：這裡的 service 帶 token（_pause 預設記的也是帶 token 的）"""
    service = MagicMock(sends_token=True, token_rejected=False)
    with patch("services.scheduler.get_github_service", return_value=service):
        yield service


def _track(db, count: int = 3) -> list[Repo]:
    repos = [
        Repo(owner="o", name=f"r{i}", full_name=f"o/r{i}", url=f"https://github.com/o/r{i}", github_id=i + 1)
        for i in range(count)
    ]
    db.add_all(repos)
    db.commit()
    return repos


def _db_ctx(db):
    @contextmanager
    def _ctx():
        yield db
    return _ctx


@pytest.fixture(autouse=True)
def _isolate_scheduler_state():
    """排程的健康狀態與連續失敗計數是模組全域：不清的話前一條測試留下的值分不出這一條有沒有寫"""
    import services.scheduler as scheduler

    with scheduler._health_lock:
        saved_health = dict(scheduler._scheduler_health)
        for key in scheduler._scheduler_health:
            scheduler._scheduler_health[key] = None
    saved_counts = dict(scheduler._repo_failure_counts)
    yield
    with scheduler._health_lock:
        scheduler._scheduler_health.clear()
        scheduler._scheduler_health.update(saved_health)
    scheduler._repo_failure_counts.clear()
    scheduler._repo_failure_counts.update(saved_counts)


class TestTheLimitSaysWhichQuota:
    """GitHub 的 x-ratelimit-resource：「這次請求算在哪個配額」。core 是搜尋以外的 REST API，search 是搜尋"""

    @pytest.mark.parametrize(("status", "headers"), [
        pytest.param(403, {"X-RateLimit-Remaining": "0", "X-RateLimit-Reset": str(int(time.time()) + 1800),
                           "X-RateLimit-Resource": "core"}, id="403-quota-used-up"),
        pytest.param(429, {"Retry-After": "30", "X-RateLimit-Resource": "core"}, id="429"),
    ])
    def test_the_quota_named_by_github_is_kept(self, status, headers):
        with pytest.raises(GitHubRateLimitError) as exc_info:
            handle_github_response(httpx.Response(status, headers=headers, request=_request()))
        assert exc_info.value.resource == "core"

    def test_a_search_limit_says_search(self):
        with pytest.raises(GitHubRateLimitError) as exc_info:
            handle_github_response(httpx.Response(403, headers={
                "X-RateLimit-Remaining": "0", "X-RateLimit-Reset": str(int(time.time()) + 40),
                "X-RateLimit-Resource": "search",
            }, request=_request()))
        assert exc_info.value.resource == "search"

    def test_without_the_header_the_quota_is_unknown(self):
        with pytest.raises(GitHubRateLimitError) as exc_info:
            handle_github_response(httpx.Response(429, request=_request()))
        assert exc_info.value.resource is None


class TestRecordingTheLimit:
    def test_a_core_limit_is_recorded_until_github_says(self, test_db):
        limit = _core_limit(1800)

        note_core_rate_limit([limit], test_db)

        assert limit.reset_at is not None
        assert core_rate_limited_until(test_db, authenticated=True) == _as_utc(limit.reset_at)

    @pytest.mark.parametrize("resource", [
        pytest.param("search", id="search"),
        pytest.param(None, id="not-said"),
    ])
    def test_a_limit_not_on_the_core_quota_is_not_recorded(self, test_db, resource):
        """搜尋被限流時 core 照樣可以用；GitHub 沒說是哪個配額時也不擋（拿不準的時候寧可照常送）"""
        note_core_rate_limit([_core_limit(1800, resource=resource)], test_db)

        assert _nothing_recorded(test_db)

    def test_a_limit_without_a_reset_time_is_not_recorded(self, test_db):
        note_core_rate_limit(
            [GitHubRateLimitError("limited", 429, reset_at=None, resource="core", authenticated=True)], test_db)

        assert _nothing_recorded(test_db)

    def test_other_failures_are_not_limits(self, test_db):
        note_core_rate_limit([None, GitHubAPIError("Server Error", 500), ValueError("x")], test_db)

        assert _nothing_recorded(test_db)

    def test_the_latest_reset_of_the_round_is_kept(self, test_db):
        """同時送出的幾個請求各自被限流時，等到最晚的那個"""
        earlier, latest, middle = _core_limit(600), _core_limit(1800), _core_limit(900)

        note_core_rate_limit([earlier, None, latest, middle], test_db)

        assert latest.reset_at is not None
        assert core_rate_limited_until(test_db, authenticated=True) == _as_utc(latest.reset_at)

    def test_a_full_hour_rounded_up_is_still_trusted(self, test_db, monkeypatch):
        """reset_at 進位到整秒，等滿一小時的會比「現在＋1 小時」多一點：記的時候截到一小時，讀的時候才不會當成不可信"""
        monkeypatch.setattr("services.github.utc_now", lambda: NOW)
        now_ts = int(NOW.replace(tzinfo=timezone.utc).timestamp())
        limit = GitHubRateLimitError("limited", 429, reset_at=now_ts + 3601, resource="core", authenticated=True)

        note_core_rate_limit([limit], test_db)

        assert core_rate_limited_until(test_db, authenticated=True) == NOW + timedelta(hours=1)

    def test_failing_to_record_is_only_logged(self, test_db, monkeypatch, caplog):
        """記不下來不能讓這一輪變成別的錯誤：限流照樣回報，只是之後的背景工作不知道要等"""
        def locked(*_args, **_kwargs):
            raise OperationalError("UPDATE", {}, Exception("database is locked"))

        monkeypatch.setattr("services.settings.set_setting", locked)

        note_core_rate_limit([_core_limit()], test_db)

        assert any("限流" in r.getMessage() and r.levelname == "WARNING" for r in caplog.records)


@pytest.fixture
def frozen_clock(monkeypatch):
    monkeypatch.setattr("services.github.utc_now", lambda: NOW)


@pytest.mark.usefixtures("frozen_clock")
class TestReadingTheRecord:
    def test_nothing_recorded(self, test_db):
        assert core_rate_limited_until(test_db, authenticated=True) is None

    @pytest.mark.parametrize("seconds", [
        pytest.param(1, id="a-second-left"),
        pytest.param(3600, id="exactly-an-hour"),
    ])
    def test_paused_until_the_recorded_time(self, test_db, seconds):
        set_setting(KEY, to_utc_iso(NOW + timedelta(seconds=seconds)), test_db)

        assert core_rate_limited_until(test_db, authenticated=True) == NOW + timedelta(seconds=seconds)

    @pytest.mark.parametrize("seconds", [
        pytest.param(0, id="due-right-now"),
        pytest.param(-1, id="already-over"),
    ])
    def test_not_paused_once_it_is_due(self, test_db, seconds):
        set_setting(KEY, to_utc_iso(NOW + timedelta(seconds=seconds)), test_db)

        assert core_rate_limited_until(test_db, authenticated=True) is None

    def test_more_than_an_hour_ahead_is_not_trusted(self, test_db):
        """GitHub 的主要配額一小時重置一次：比那還遠的，是記的時候系統時鐘快了、之後校正回來"""
        set_setting(KEY, to_utc_iso(NOW + timedelta(seconds=3601)), test_db)

        assert core_rate_limited_until(test_db, authenticated=True) is None

    @pytest.mark.parametrize("raw", [
        pytest.param("not a time", id="garbage"),
        pytest.param("0001-01-01T00:00:00+14:00", id="out-of-range-in-utc"),
    ])
    def test_an_unreadable_record_does_not_pause(self, test_db, raw):
        set_setting(KEY, raw, test_db)

        assert core_rate_limited_until(test_db, authenticated=True) is None

    @pytest.mark.parametrize("raw", [
        pytest.param("2026-12-09T07:30:00", id="naive-is-utc"),
        pytest.param("2026-12-09T15:30:00+08:00", id="other-offset"),
    ])
    @pytest.mark.usefixtures("taipei_time")
    def test_the_time_is_read_as_utc(self, test_db, raw):
        """在 UTC 以外的時區跑：機器時區是 UTC 時，沒帶時區的值當成本機時間讀也一樣，分不出來"""
        set_setting(KEY, raw, test_db)

        assert core_rate_limited_until(test_db, authenticated=True) == datetime(2026, 12, 9, 7, 30)


@pytest.fixture
def taipei_time():
    saved = os.environ.get("TZ")
    os.environ["TZ"] = "Asia/Taipei"
    time.tzset()
    try:
        yield
    finally:
        if saved is None:
            os.environ.pop("TZ", None)
        else:
            os.environ["TZ"] = saved
        time.tzset()


@pytest.mark.usefixtures("taipei_time")
def test_the_time_is_shown_in_local_time():
    """背景收集器的心跳行開頭是本機時間（%Y-%m-%d %H:%M:%S）：說到什麼時候也用同一個時鐘與格式"""
    assert local_time_text(datetime(2026, 12, 9, 7, 30, 1)) == "2026-12-09 15:30:01"


@pytest.mark.usefixtures("service_with_a_token")
class TestTheMainFetch:
    async def test_a_background_round_sends_nothing_while_paused(self, test_db, caplog):
        caplog.set_level(logging.INFO)
        _track(test_db)
        _pause(test_db)
        until = core_rate_limited_until(test_db, authenticated=True)
        assert until is not None
        from services.scheduler import fetch_all_repos_job, get_scheduler_health

        with patch("services.scheduler.get_db_session", new=_db_ctx(test_db)), \
             patch("services.scheduler.fetch_repo_data", new_callable=AsyncMock) as fetch:
            counts = await fetch_all_repos_job(skip_recent_minutes=0)

        assert fetch.await_count == 0
        assert counts is not None
        assert counts["rate_limited_until"] == local_time_text(until)
        # 沒送出的算沒更新（同被限流停下時沒打的）
        assert (counts["success"], counts["errors"]) == (0, 3)
        # 診斷頁：重開 app 之後這個行程沒有上一輪可看，要說是限流、到什麼時候
        error = str(get_scheduler_health()["last_fetch_error"])
        assert "速率限制" in error
        assert local_time_text(until) in error
        assert any(local_time_text(until) in r.getMessage() for r in caplog.records)

    async def test_refreshing_everything_by_hand_still_sends(self, test_db):
        """使用者自己按的「全部重新整理」照送：碰到限流會馬上停下並說明"""
        _track(test_db)
        _pause(test_db)
        from services.scheduler import fetch_all_lock, fetch_all_repos_holding_lock

        with patch("services.scheduler.get_db_session", new=_db_ctx(test_db)), \
             patch("services.scheduler.fetch_repo_data", new_callable=AsyncMock, return_value=None) as fetch:
            async with fetch_all_lock:
                counts = await fetch_all_repos_holding_lock(0)

        assert fetch.await_count == 3
        assert "rate_limited_until" not in counts

    async def test_a_round_with_nothing_due_is_not_reported_as_held_back(self, test_db):
        """每個 repo 都剛抓過時這一輪本來就不送：心跳與診斷頁不說被限流擋下"""
        for repo in _track(test_db):
            test_db.add(RepoSnapshot(repo_id=repo.id, stars=1, snapshot_date=utc_now().date(), fetched_at=utc_now()))
        test_db.commit()
        _pause(test_db)
        from services.scheduler import fetch_all_repos_job, get_scheduler_health

        with patch("services.scheduler.get_db_session", new=_db_ctx(test_db)), \
             patch("services.scheduler.fetch_repo_data", new_callable=AsyncMock) as fetch:
            counts = await fetch_all_repos_job(skip_recent_minutes=30)

        assert fetch.await_count == 0
        assert counts is not None
        assert "rate_limited_until" not in counts
        assert get_scheduler_health()["last_fetch_error"] is None

    async def test_after_the_pause_a_background_round_sends_again(self, test_db):
        _track(test_db)
        _pause(test_db, seconds=-1)
        from services.scheduler import fetch_all_repos_job

        with patch("services.scheduler.get_db_session", new=_db_ctx(test_db)), \
             patch("services.scheduler.fetch_repo_data", new_callable=AsyncMock, return_value=None) as fetch:
            await fetch_all_repos_job(skip_recent_minutes=0)

        assert fetch.await_count == 3

    @pytest.mark.parametrize("by_hand", [
        pytest.param(False, id="background"),
        pytest.param(True, id="refresh-everything"),
    ])
    async def test_a_round_stopped_by_the_core_quota_records_until_when(self, test_db, by_hand):
        """手動的「全部重新整理」碰到的也是同一份配額：記下來，之後的背景工作才不會接著送"""
        _track(test_db)
        limit = _core_limit(1800)
        from services.scheduler import fetch_all_lock, fetch_all_repos_holding_lock

        with patch("services.scheduler.get_db_session", new=_db_ctx(test_db)), \
             patch("services.scheduler.FETCH_CONCURRENCY", 1), \
             patch("services.scheduler.fetch_repo_data", new_callable=AsyncMock, side_effect=limit):
            async with fetch_all_lock:
                await fetch_all_repos_holding_lock(0, background=not by_hand)

        assert limit.reset_at is not None
        assert core_rate_limited_until(test_db, authenticated=True) == _as_utc(limit.reset_at)


class _ReleaseGitHub:
    """抓新版本用的假 GitHub：sent 記每一個送出的請求（確認身分與抓版本）"""

    token = "t"
    token_rejected = False

    def __init__(self, failure: Exception | None = None) -> None:
        self.failure = failure
        self.sent: list[str] = []

    async def get_repo(self, owner: str, name: str) -> dict:
        self.sent.append(f"repo {name}")
        if self.failure is not None:
            raise self.failure
        return {"id": int(name[1:]) + 1, "full_name": f"{owner}/{name}"}

    async def get_latest_release(self, _owner: str, name: str) -> dict | None:
        self.sent.append(f"release {name}")
        return None


@pytest.mark.usefixtures("service_with_a_token")
class TestTheReleaseFetch:
    async def test_paused_it_sends_nothing_and_says_until_when(self, test_db, monkeypatch, caplog):
        caplog.set_level(logging.INFO)
        _track(test_db)
        _pause(test_db)
        until = core_rate_limited_until(test_db, authenticated=True)
        assert until is not None
        github = _ReleaseGitHub()
        monkeypatch.setattr("services.release_fetcher.get_github_service", lambda: github)
        from services.scheduler import fetch_releases_job

        with patch("services.scheduler.get_db_session", new=_db_ctx(test_db)):
            problem = await fetch_releases_job()

        assert github.sent == []
        assert problem == f"release fetch skipped; GitHub rate limited until {local_time_text(until)}"
        assert any(local_time_text(until) in r.getMessage() for r in caplog.records)

    async def test_a_recent_fetch_is_nothing_to_report_even_while_paused(self, test_db, monkeypatch):
        """剛抓過、本來就不用抓：心跳不說被限流擋下"""
        _track(test_db)
        set_setting(AppSettingKey.LAST_RELEASE_FETCH_AT, utc_now().isoformat(), test_db)
        _pause(test_db)
        github = _ReleaseGitHub()
        monkeypatch.setattr("services.release_fetcher.get_github_service", lambda: github)
        from services.scheduler import fetch_releases_job

        with patch("services.scheduler.get_db_session", new=_db_ctx(test_db)):
            problem = await fetch_releases_job(skip_if_recent=True)

        assert github.sent == []
        assert problem is None

    async def test_after_the_pause_it_sends_again(self, test_db, monkeypatch):
        _track(test_db, 2)
        _pause(test_db, seconds=-1)
        github = _ReleaseGitHub()
        monkeypatch.setattr("services.release_fetcher.get_github_service", lambda: github)
        from services.scheduler import fetch_releases_job

        with patch("services.scheduler.get_db_session", new=_db_ctx(test_db)):
            problem = await fetch_releases_job()

        assert sorted(github.sent) == ["release r0", "release r1", "repo r0", "repo r1"]
        assert problem is None

    async def test_a_release_round_stopped_by_the_core_quota_records_until_when(self, test_db, monkeypatch):
        _track(test_db)
        limit = _core_limit(1800)
        monkeypatch.setattr("services.release_fetcher.RELEASE_FETCH_CONCURRENCY", 1)
        monkeypatch.setattr("services.release_fetcher.get_github_service", lambda: _ReleaseGitHub(failure=limit))
        from services.release_fetcher import fetch_all_releases

        result = await fetch_all_releases(test_db)

        assert result["rate_limited"] == 1
        assert limit.reset_at is not None
        assert core_rate_limited_until(test_db, authenticated=True) == _as_utc(limit.reset_at)


@pytest.mark.usefixtures("service_with_a_token")
class TestTheSameProcessRightAfter:
    """主抓取剛被限流，同一個行程接著跑的抓新版本（App 啟動與背景收集器都是這個順序）"""

    async def _fetch_then_releases(self, test_db, monkeypatch, limit: GitHubRateLimitError) -> tuple[_ReleaseGitHub, str | None]:
        _track(test_db)
        github = _ReleaseGitHub()
        monkeypatch.setattr("services.release_fetcher.get_github_service", lambda: github)
        from services.scheduler import fetch_all_repos_job, fetch_releases_job

        with patch("services.scheduler.get_db_session", new=_db_ctx(test_db)), \
             patch("services.scheduler.FETCH_CONCURRENCY", 1), \
             patch("services.scheduler.fetch_repo_data", new_callable=AsyncMock, side_effect=limit):
            await fetch_all_repos_job(skip_recent_minutes=0)
            problem = await fetch_releases_job(skip_if_recent=True)
        return github, problem

    async def test_the_release_fetch_sends_nothing(self, test_db, monkeypatch):
        github, problem = await self._fetch_then_releases(test_db, monkeypatch, _core_limit(1800))

        assert github.sent == []
        assert problem is not None
        assert "GitHub rate limited until" in problem

    async def test_a_limit_github_did_not_put_on_the_core_quota_does_not_hold_it_back(self, test_db, monkeypatch):
        github, problem = await self._fetch_then_releases(test_db, monkeypatch, _core_limit(1800, resource=None))

        assert len(github.sent) == 6
        assert problem is None


class _StarGitHub:
    can_write = True
    token_unreadable = False
    sends_token = True

    def __init__(self, failure: Exception | None = None) -> None:
        self.get_user_starred_with_dates = AsyncMock(
            side_effect=failure, return_value=StarredFetch(stars=[], truncated=False, account_id=1))


class TestTheStarSync:
    async def test_a_background_sync_sends_nothing_while_paused(self, test_db):
        _pause(test_db)
        github = _StarGitHub()

        result = await sync_starred_repos(test_db, github, background=True)

        github.get_user_starred_with_dates.assert_not_awaited()
        assert result.skipped_reason == "rate_limited"

    async def test_a_sync_asked_for_by_hand_still_sends(self, test_db):
        _pause(test_db)
        github = _StarGitHub()

        await sync_starred_repos(test_db, github)

        github.get_user_starred_with_dates.assert_awaited_once()

    async def test_a_background_sync_sends_when_not_paused(self, test_db):
        github = _StarGitHub()

        await sync_starred_repos(test_db, github, background=True)

        github.get_user_starred_with_dates.assert_awaited_once()

    async def test_a_sync_stopped_by_the_core_quota_records_until_when(self, test_db):
        """拿 starred 被 core 配額限流時記下到什麼時候"""
        limit = _core_limit(1800)

        result = await sync_starred_repos(test_db, _StarGitHub(failure=limit), background=True)

        assert result.skipped_reason == "fetch_failed"
        assert limit.reset_at is not None
        assert core_rate_limited_until(test_db, authenticated=True) == _as_utc(limit.reset_at)


def test_the_startup_sync_is_a_background_one(client, inert_lifespan):
    """開 app 時的同步是背景的：限流期間不送"""
    deadline = time.monotonic() + 5
    while inert_lifespan.sync_starred_repos.await_count == 0 and time.monotonic() < deadline:
        time.sleep(0.01)

    assert inert_lifespan.sync_starred_repos.await_args.kwargs == {"background": True}


def test_the_collector_sync_is_a_background_one():
    import asyncio

    import run_jobs
    from services.star_sync import SyncResult

    sync = AsyncMock(return_value=SyncResult())
    with patch.object(run_jobs, "_online", return_value=True), \
         patch("db.database.init_db"), \
         patch("db.database.SessionLocal", return_value=MagicMock()), \
         patch("services.star_sync.sync_starred_repos", sync), \
         patch("services.github.get_github_service", return_value=MagicMock()), \
         patch("services.github.close_github_service", AsyncMock()), \
         patch("services.hacker_news.close_hn_service", AsyncMock()), \
         patch("services.scheduler.fetch_all_repos_job", AsyncMock(return_value=None)), \
         patch("services.scheduler.check_alerts_job", MagicMock(return_value=None)), \
         patch("services.scheduler.fetch_context_signals_job", AsyncMock(return_value=None)), \
         patch("services.scheduler.fetch_releases_job", AsyncMock(return_value=None)), \
         patch.object(run_jobs, "_backup_if_stale", return_value=None):
        asyncio.run(run_jobs.run_once())

    assert sync.await_args.kwargs == {"background": True}


def test_the_heartbeat_says_the_fetch_waited_for_the_limit():
    import run_jobs

    counts: dict[str, int | str] = {
        "success": 0, "errors": 3, "skipped": 0, "rate_limited_until": "2026-12-09 15:30:01",
    }

    assert run_jobs._describe_fetch(counts) == "degraded (fetch skipped; GitHub rate limited until 2026-12-09 15:30:01)"


@pytest.fixture
def default_session_is_the_test_db(test_session_local):
    """連結、斷開與連線檢查不經 DI、用預設的 session 讀寫設定：換成測試的資料庫"""
    with patch("services.settings.SessionLocal", test_session_local):
        yield


def _forgotten(db) -> bool:
    return get_setting(KEYS[True], db) is None


@pytest.mark.usefixtures("default_session_is_the_test_db")
class TestAnotherCredentialIsAnotherQuota:
    """帶 token 的請求 GitHub 照帳號算額度：用的 token 換了，帶 token 那份記下的是之前那個 token 碰到的，不再擋背景
    （不帶 token 那份照 IP 算、留著，見 test_forgetting_keeps_the_limit_without_a_token）"""

    @staticmethod
    async def _connect(store=None) -> dict:
        from services.github_auth import GitHubAuthService

        token_response = MagicMock(status_code=200)
        token_response.json.return_value = {"access_token": "ghp_new"}
        user_response = MagicMock(status_code=200)
        user_response.json.return_value = {"login": "account-b"}
        with patch.dict(os.environ, {"GITHUB_CLIENT_ID": "test-id"}), \
             patch("httpx.AsyncClient") as client_class, \
             patch("services.github_auth.set_setting", side_effect=store), \
             patch("services.github_auth.delete_setting"), \
             patch("services.github_auth.refresh_github_token"):
            client = AsyncMock()
            client.post.return_value = token_response
            client.get.return_value = user_response
            client_class.return_value.__aenter__.return_value = client
            return await GitHubAuthService().poll_for_token("device_code")

    async def test_connecting_a_token_forgets_the_pause(self, test_db):
        _pause(test_db)

        assert (await self._connect())["status"] == "success"

        assert _forgotten(test_db)

    async def test_a_token_that_could_not_be_stored_keeps_the_pause(self, test_db):
        """存不進去的話，用的還是原本的憑證、原本的額度"""
        _pause(test_db)

        def store(key, value, db=None):
            if key == AppSettingKey.GITHUB_TOKEN:
                raise OperationalError("UPDATE", {}, Exception("database is locked"))

        with pytest.raises(OperationalError):
            await self._connect(store)

        assert not _forgotten(test_db)

    @pytest.mark.parametrize("stored", [
        pytest.param(True, id="the-stored-token-is-gone"),
        # 沒有存著的 token：用的憑證（環境變數的 token，或本來就沒有）沒換，額度也沒換
        pytest.param(False, id="nothing-was-stored"),
    ])
    def test_disconnecting(self, test_db, stored):
        from services.github_auth import GitHubAuthService

        _pause(test_db)
        with patch("services.github_auth.delete_setting",
                   side_effect=lambda key, db=None: stored if key == AppSettingKey.GITHUB_TOKEN else True), \
             patch("services.github_auth.refresh_github_token"):
            assert GitHubAuthService.disconnect() is stored

        assert _forgotten(test_db) is stored

    @staticmethod
    async def _check_connection(stored, delete=None):
        from services.github_auth import GitHubAuthService

        with patch("services.github_auth.resolve_github_token", return_value="ghp_old"), \
             patch("services.github_auth.note_github_token_readable"), \
             patch("services.github_auth.get_setting", return_value=stored), \
             patch("services.github_auth.delete_setting", side_effect=delete), \
             patch("services.github_auth.refresh_github_token"), \
             patch("httpx.AsyncClient") as client_class:
            client = AsyncMock()
            client.get.return_value = MagicMock(status_code=401)
            client_class.return_value.__aenter__.return_value = client
            return await GitHubAuthService.get_connection_status()

    @pytest.mark.parametrize(("stored", "forgotten"), [
        pytest.param("ghp_old", True, id="the-stored-token-was-refused"),
        # 只靠環境變數的 token 被拒：下一個能用的一定是換過的環境變數（重開才生效），可能是另一個帳號
        pytest.param(None, True, id="token-only-in-the-environment"),
        # 等 GitHub 回應的期間連結了新 token：被拒的不是現在用的那個，連結時已經清過，之後記的是新 token 的
        pytest.param("ghp_new", False, id="a-new-token-was-connected-meanwhile"),
    ])
    async def test_a_refused_token(self, test_db, stored, forgotten):
        _pause(test_db)

        status = await self._check_connection(stored)

        assert status.connected is False
        assert _forgotten(test_db) is forgotten

    async def test_a_refused_token_that_cannot_be_deleted_keeps_the_pause(self, test_db):
        """Keyring 裡的刪不掉：token 還在、還在用，什麼都不清（同同步紀錄）"""
        from services.settings import TokenDeleteError

        _pause(test_db)

        def delete(key, db=None):
            if key == AppSettingKey.GITHUB_TOKEN:
                raise TokenDeleteError("keychain refused")
            return True

        with pytest.raises(TokenDeleteError):
            await self._check_connection("ghp_old", delete)

        assert not _forgotten(test_db)

    def test_failing_to_forget_is_only_logged(self, test_db, caplog):
        """刪不掉時只記 warning（同 github_auth 清同步紀錄）：斷開已經做完了，回失敗的話跟實際矛盾"""
        from services.github_auth import GitHubAuthService

        _pause(test_db)
        caplog.set_level(logging.WARNING)
        with patch("services.settings.delete_setting",
                   side_effect=OperationalError("DELETE", {}, Exception("database is locked"))), \
             patch("services.github_auth.delete_setting", return_value=True), \
             patch("services.github_auth.refresh_github_token"):
            assert GitHubAuthService.disconnect() is True

        assert not _forgotten(test_db)
        warnings = [r.getMessage() for r in caplog.records
                    if r.name == "services.github" and r.levelno == logging.WARNING]
        assert len(warnings) == 1, warnings
        assert "OperationalError" in warnings[0]
        assert "database is locked" in warnings[0]


def test_the_collector_says_until_when_the_star_sync_waited(test_db, capsys):
    import asyncio

    import run_jobs
    from services.star_sync import SyncResult

    _pause(test_db)
    until = core_rate_limited_until(test_db, authenticated=True)
    assert until is not None
    with patch.object(run_jobs, "_online", return_value=True), \
         patch("db.database.init_db"), \
         patch("db.database.SessionLocal", return_value=test_db), \
         patch("services.star_sync.sync_starred_repos", AsyncMock(return_value=SyncResult(skipped_reason="rate_limited"))), \
         patch("services.github.get_github_service", return_value=MagicMock(sends_token=True)), \
         patch("services.github.close_github_service", AsyncMock()), \
         patch("services.hacker_news.close_hn_service", AsyncMock()), \
         patch("services.scheduler.fetch_all_repos_job", AsyncMock(return_value=None)), \
         patch("services.scheduler.check_alerts_job", MagicMock(return_value=None)), \
         patch("services.scheduler.fetch_context_signals_job", AsyncMock(return_value=None)), \
         patch("services.scheduler.fetch_releases_job", AsyncMock(return_value=None)), \
         patch.object(run_jobs, "_backup_if_stale", return_value=None):
        asyncio.run(run_jobs.run_once())

    expected = f"[collector] star 同步略過: rate_limited (GitHub rate limited until {local_time_text(until)})"
    assert expected in capsys.readouterr().out


@pytest.mark.parametrize(("reason", "paused", "said"), [
    # 讀的時候已經不擋（剛好到期、token 換了被清掉）：只寫原因
    pytest.param("rate_limited", False, "rate_limited", id="no-longer-paused"),
    pytest.param("no_token", True, "no_token", id="other-reasons-as-they-are"),
])
def test_the_collector_says_only_the_reason_otherwise(test_db, reason, paused, said):
    import run_jobs

    if paused:
        _pause(test_db)

    assert run_jobs._describe_sync_skip(reason, test_db, MagicMock(sends_token=True)) == said


class TestWithAndWithoutATokenAreSeparate:
    """GitHub 對帶 token 的請求照帳號算額度、不帶的照 IP 算：記下的限流分兩種，背景工作只看跟自己同一種的。
    App 與背景收集器用的憑證可能不同（收集器拿不到環境變數的 token；任一邊讀不到 Keyring 時也不帶），一邊不帶 token 被限流，
    不能擋住另一邊帶 token 的"""

    @pytest.mark.parametrize("status", [403, 429])
    @pytest.mark.parametrize("with_token", [
        pytest.param(True, id="with-a-token"),
        pytest.param(False, id="without-a-token"),
    ])
    def test_the_limit_says_whether_the_request_carried_a_token(self, status, with_token):
        headers = {"X-RateLimit-Remaining": "0", "Retry-After": "30", "X-RateLimit-Resource": "core"}
        with pytest.raises(GitHubRateLimitError) as exc_info:
            handle_github_response(httpx.Response(status, headers=headers, request=_request(with_token)))
        assert exc_info.value.authenticated is with_token

    def test_a_response_without_its_request_does_not_say(self):
        """不是 client 送出、直接建的回應沒有請求：不知道帶不帶 token"""
        with pytest.raises(GitHubRateLimitError) as exc_info:
            handle_github_response(httpx.Response(429, headers={"X-RateLimit-Resource": "core"}))
        assert exc_info.value.authenticated is None

    @pytest.mark.parametrize("authenticated", [
        pytest.param(True, id="with-a-token"),
        pytest.param(False, id="without-a-token"),
    ])
    def test_a_limit_pauses_only_its_own_kind(self, test_db, authenticated):
        limit = _core_limit(1800, authenticated=authenticated)

        note_core_rate_limit([limit], test_db)

        assert limit.reset_at is not None
        assert core_rate_limited_until(test_db, authenticated=authenticated) == _as_utc(limit.reset_at)
        assert core_rate_limited_until(test_db, authenticated=not authenticated) is None

    def test_a_limit_not_saying_which_kind_is_not_recorded(self, test_db):
        """拿不準時寧可照常送（同沒說是哪個配額的）"""
        note_core_rate_limit([_core_limit(1800, authenticated=None)], test_db)

        assert _nothing_recorded(test_db)

    def test_one_kind_does_not_overwrite_the_other(self, test_db):
        """App 帶 token、收集器不帶時兩邊各自記：後記的不能蓋掉另一種，否則另一邊會提早恢復、再被限流一次"""
        with_token, without_token = _core_limit(1800), _core_limit(600, authenticated=False)

        note_core_rate_limit([with_token], test_db)
        note_core_rate_limit([without_token], test_db)

        assert with_token.reset_at is not None
        assert without_token.reset_at is not None
        assert core_rate_limited_until(test_db, authenticated=True) == _as_utc(with_token.reset_at)
        assert core_rate_limited_until(test_db, authenticated=False) == _as_utc(without_token.reset_at)

    def test_a_round_with_both_kinds_keeps_the_latest_of_each(self, test_db):
        """一輪中間換了 token（例如剛連結）：兩種各取自己最晚的，不拿另一種的時間"""
        early, late = _core_limit(600), _core_limit(900)
        latest_without = _core_limit(1800, authenticated=False)

        note_core_rate_limit([early, latest_without, late], test_db)

        assert late.reset_at is not None
        assert latest_without.reset_at is not None
        assert core_rate_limited_until(test_db, authenticated=True) == _as_utc(late.reset_at)
        assert core_rate_limited_until(test_db, authenticated=False) == _as_utc(latest_without.reset_at)

    def test_forgetting_keeps_the_limit_without_a_token(self, test_db):
        """換 token 不換 IP：不帶 token 那份照 IP 算，清掉的話讀不到 Keyring 的收集器會在用完額度的 IP 上再送一輪"""
        from services.github import forget_core_rate_limit

        _pause(test_db, authenticated=True)
        without_a_token = _pause(test_db, authenticated=False)

        forget_core_rate_limit(test_db)

        assert get_setting(KEYS[True], test_db) is None
        assert core_rate_limited_until(test_db, authenticated=False) == without_a_token

    @pytest.mark.parametrize(("token", "base", "sends"), [
        pytest.param("ghp_x", None, True, id="a-token"),
        pytest.param(None, None, False, id="no-token"),
        # 改連 e2e 的假 GitHub 時不帶 token（見 GitHubService.set_token）
        pytest.param("ghp_x", "http://127.0.0.1:9", False, id="the-fake-github"),
    ])
    def test_the_service_says_whether_it_sends_a_token(self, token, base, sends):
        import services.github as github_module

        with patch.object(github_module, "GITHUB_API_BASE", base or github_module.DEFAULT_GITHUB_API_BASE):
            service = github_module.GitHubService(token=token)

        assert service.sends_token is sends

    @pytest.mark.parametrize(("limited", "sending"), [
        pytest.param(False, True, id="the-collector-without-a-token-was-limited"),
        pytest.param(True, False, id="a-token-was-limited-the-app-sends-without"),
    ])
    async def test_the_main_fetch_sends_while_only_the_other_kind_is_paused(self, test_db, limited, sending):
        _track(test_db)
        _pause(test_db, authenticated=limited)
        from services.scheduler import fetch_all_repos_job

        with patch("services.scheduler.get_github_service",
                   return_value=MagicMock(sends_token=sending, token_rejected=False)), \
             patch("services.scheduler.get_db_session", new=_db_ctx(test_db)), \
             patch("services.scheduler.fetch_repo_data", new_callable=AsyncMock, return_value=None) as fetch:
            counts = await fetch_all_repos_job(skip_recent_minutes=0)

        assert fetch.await_count == 3
        assert counts is not None
        assert "rate_limited_until" not in counts

    @pytest.mark.parametrize(("limited", "sending"), [
        pytest.param(False, True, id="the-collector-without-a-token-was-limited"),
        pytest.param(True, False, id="a-token-was-limited-the-app-sends-without"),
    ])
    async def test_the_release_fetch_sends_while_only_the_other_kind_is_paused(self, test_db, monkeypatch,
                                                                              limited, sending):
        _track(test_db, 2)
        _pause(test_db, authenticated=limited)
        github = _ReleaseGitHub()
        monkeypatch.setattr("services.release_fetcher.get_github_service", lambda: github)
        from services.scheduler import fetch_releases_job

        with patch("services.scheduler.get_github_service",
                   return_value=MagicMock(sends_token=sending, token_rejected=False)), \
             patch("services.scheduler.get_db_session", new=_db_ctx(test_db)):
            problem = await fetch_releases_job()

        assert len(github.sent) == 4
        assert problem is None

    async def test_the_star_sync_sends_while_only_the_other_kind_is_paused(self, test_db):
        """背景的同步要有 token 才跑：不帶 token 的被限流不擋它"""
        _pause(test_db, authenticated=False)
        github = _StarGitHub()

        await sync_starred_repos(test_db, github, background=True)

        github.get_user_starred_with_dates.assert_awaited_once()

    def test_the_collector_reads_its_own_kind(self, test_db):
        """同步被跳過時說到什麼時候：讀的是收集器用的那一種"""
        import run_jobs

        _pause(test_db, authenticated=False)
        until = _pause(test_db, seconds=600, authenticated=True)

        said = run_jobs._describe_sync_skip("rate_limited", test_db, MagicMock(sends_token=True))

        assert said == f"rate_limited (GitHub rate limited until {local_time_text(until.replace(microsecond=0))})"


def _core_limited(reset_at: int) -> httpx.Response:
    return httpx.Response(403, headers={
        "X-RateLimit-Remaining": "0", "X-RateLimit-Reset": str(reset_at), "X-RateLimit-Resource": "core",
    }, json={"message": "API rate limit exceeded"})


_REPO = {"id": 99, "name": "r", "full_name": "o/r", "owner": {"login": "o"}}


@pytest.fixture
def github_answering():
    """回應由 handler 決定、帶 token 的 GitHubService：請求照樣走過 _check_github_errors，只是不連網路"""
    import asyncio

    from services.github import GitHubService

    made: list[GitHubService] = []

    def make(handler) -> GitHubService:
        service = GitHubService(token="ghp_x")
        service._client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        made.append(service)
        return service

    yield make
    for service in made:
        asyncio.run(service.aclose())


@pytest.fixture
def fresh_endpoint_limits():
    """批次加入限 5/minute：別的檔留下的呼叫數不能把這裡的請求擋成 429"""
    from middleware.rate_limit import limiter

    limiter.reset()


@pytest.mark.usefixtures("fresh_endpoint_limits")
class TestWhatTheUserAskedFor:
    """使用者按的操作照送，碰到 core 配額限流也記下到什麼時候：碰到的是同一份配額，背景接著送也會被限流。
    往外拋的由 main.py 的 handler 記；批次加入自己接住例外，另外記"""

    def test_adding_a_repo(self, client, test_db, github_answering):
        reset_at = int(time.time()) + 1800
        service = github_answering(lambda _request: _core_limited(reset_at))

        with patch("routers.repos.get_github_service", return_value=service):
            response = client.post("/api/repos", json={"owner": "o", "name": "r"})

        assert response.status_code == 429
        assert core_rate_limited_until(test_db, authenticated=True) == _as_utc(reset_at)

    def test_refreshing_one_repo(self, client, test_db, github_answering):
        repo = _track(test_db, count=1)[0]
        reset_at = int(time.time()) + 1800
        service = github_answering(lambda _request: _core_limited(reset_at))

        with patch("routers.repos.get_github_service", return_value=service):
            response = client.post(f"/api/repos/{repo.id}/fetch")

        assert response.status_code == 429
        assert core_rate_limited_until(test_db, authenticated=True) == _as_utc(reset_at)

    def test_backfilling_star_history(self, client, test_db, github_answering):
        repo = _track(test_db, count=1)[0]
        reset_at = int(time.time()) + 1800
        service = github_answering(lambda _request: _core_limited(reset_at))

        with patch("routers.star_history.get_github_service", return_value=service):
            response = client.post(f"/api/star-history/{repo.id}/backfill")

        assert response.status_code == 429
        assert core_rate_limited_until(test_db, authenticated=True) == _as_utc(reset_at)

    def test_adding_in_a_batch(self, client, test_db, github_answering):
        reset_at = int(time.time()) + 1800
        sent: list[str] = []

        def answer(request: httpx.Request) -> httpx.Response:
            sent.append(request.url.path)
            return _core_limited(reset_at)

        service = github_answering(answer)
        with patch("routers.repos.get_github_service", return_value=service):
            response = client.post("/api/repos/batch", json={"repos": [
                {"owner": "o", "name": "a"}, {"owner": "o", "name": "b"},
            ]})

        assert response.status_code == 200
        assert response.json()["data"]["rate_limited"] is True
        assert sent == ["/repos/o/a"]
        assert core_rate_limited_until(test_db, authenticated=True) == _as_utc(reset_at)

    def test_recording_in_a_batch_commits_nothing_else(self, client, test_db, github_answering):
        """記下時間會 commit：被限流的那一筆在記憶體裡做了一半的改動（讓出名稱的改名）先 rollback 掉，不跟著寫進去"""
        from db.soft_delete import include_archived

        holder = Repo(owner="o", name="a", full_name="o/a", url="https://github.com/o/a", github_id=100,
                      unstarred_at=utc_now())
        test_db.add(holder)
        test_db.commit()
        holder_id = holder.id
        reset_at = int(time.time()) + 1800
        sent: list[str] = []

        def answer(request: httpx.Request) -> httpx.Response:
            sent.append(f"{request.method} {request.url.path}")
            if request.method == "PUT":
                return _core_limited(reset_at)
            if request.url.path == "/repositories/100":
                return httpx.Response(200, json={"id": 100, "name": "moved", "full_name": "o/moved",
                                                 "owner": {"login": "o"}})
            return httpx.Response(200, json={"id": 200, "name": "a", "full_name": "o/a", "owner": {"login": "o"}})

        service = github_answering(answer)
        with patch("routers.repos.get_github_service", return_value=service):
            response = client.post("/api/repos/batch", json={"repos": [{"owner": "o", "name": "a"}]})

        assert response.json()["data"]["rate_limited"] is True
        assert sent == ["GET /repos/o/a", "GET /repositories/100", "PUT /user/starred/o/a"]
        assert core_rate_limited_until(test_db, authenticated=True) == _as_utc(reset_at)
        test_db.expire_all()
        assert include_archived(test_db.query(Repo)).filter(Repo.id == holder_id).one().full_name == "o/a"

    def test_a_limited_star_write_pauses_the_background_as_long_as_the_writes(self, client, test_db, github_answering):
        """star 寫入被限流時，記下的（背景工作讀的 core_rate_limited_until）是寫入暫停結束的時間：GitHub 沒說要等多久時
        從一分鐘起、每次加倍（見 GitHubService._write_pause）"""
        def answer(request: httpx.Request) -> httpx.Response:
            if request.method == "PUT":
                return httpx.Response(429, headers={"X-RateLimit-Resource": "core"}, json={"message": "secondary"})
            return httpx.Response(200, json=_REPO)

        service = github_answering(answer)
        service._unstated_write_pause = 60  # 上一次寫入被限流、GitHub 沒說要等多久：這一次加倍成兩分鐘
        before = utc_now()
        with patch("routers.repos.get_github_service", return_value=service):
            response = client.post("/api/repos", json={"owner": "o", "name": "r"})
        after = utc_now()

        assert response.status_code == 429
        until = core_rate_limited_until(test_db, authenticated=True)
        assert until is not None
        assert before + timedelta(seconds=120) <= until <= after + timedelta(seconds=121)

    def test_writes_already_paused_record_nothing(self, client, test_db, github_answering):
        """寫入暫停期間的寫入不送出、回 429：那個例外不是 GitHub 的回應，沒說是哪個配額，不記"""
        methods: list[str] = []

        def answer(request: httpx.Request) -> httpx.Response:
            methods.append(request.method)
            return httpx.Response(200, json=_REPO)

        service = github_answering(answer)
        service._writes_paused_until = (time.monotonic() + 600, time.time() + 600)

        with patch("routers.repos.get_github_service", return_value=service):
            response = client.post("/api/repos", json={"owner": "o", "name": "r"})

        assert response.status_code == 429
        assert methods == ["GET"]
        assert _nothing_recorded(test_db)

    @pytest.mark.parametrize("failure", ["the-database-is-locked", "something-unexpected"])
    def test_failing_to_record_still_answers_429(self, client, test_db, github_answering, caplog, failure):
        reset_at = int(time.time()) + 1800
        service = github_answering(lambda _request: _core_limited(reset_at))
        caplog.set_level(logging.WARNING)
        if failure == "the-database-is-locked":
            broken = patch("services.settings.set_setting",
                           side_effect=OperationalError("UPDATE", {}, Exception("database is locked")))
        else:
            broken = patch("main.note_core_rate_limit", side_effect=RuntimeError("boom"))

        with patch("routers.repos.get_github_service", return_value=service), broken:
            response = client.post("/api/repos", json={"owner": "o", "name": "r"})

        assert response.status_code == 429
        assert response.json()["code"] == "GITHUB_RATE_LIMIT"
        assert 1700 < int(response.headers["Retry-After"]) <= 1800
        warnings = [r.getMessage() for r in caplog.records
                    if r.levelno == logging.WARNING and "記不下限流到什麼時候" in r.getMessage()]
        assert len(warnings) == 1, warnings


async def test_asking_about_stale_names_records_until_when(test_engine, test_session_local):
    """同步問名稱過期的列現在叫什麼時被 core 配額限流：記下到什麼時候，用另一個 session 記。用同步的 session 記的話
    set_setting 的 commit 會讓這一輪載入的列過期（正式的 SessionLocal 是 expire_on_commit），之後讀到時重新查"""
    from sqlalchemy import inspect
    from sqlalchemy.orm import sessionmaker

    from services.star_sync import RemoteStar, _move_stale_holders_aside

    db = sessionmaker(bind=test_engine, autoflush=False)()
    try:
        db.add(Repo(owner="o", name="new", full_name="o/new", url="https://github.com/o/new", github_id=7))
        db.commit()
        local = db.query(Repo).all()
        remote = [RemoteStar(github_id=8, full_name="o/new", owner="o", name="new", starred_at=None, payload={})]
        limit = _core_limit(1800)
        github = MagicMock(get_repo_by_id=AsyncMock(side_effect=limit))

        with patch("services.settings.SessionLocal", test_session_local):
            await _move_stale_holders_aside(local, remote, github, db)

        assert not inspect(local[0]).expired
        assert limit.reset_at is not None
        assert core_rate_limited_until(db, authenticated=True) == _as_utc(limit.reset_at)
    finally:
        db.close()
