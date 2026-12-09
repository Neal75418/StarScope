"""版本抓取碰到 GitHub 限流或授權失效（401）就停下這一輪；token 已經被拒絕過時整輪不送。
抓取時間只在確實檢查到至少一個 repo 時記（追蹤清單空著時不記）。

限流時繼續送，GitHub 文件說可能讓存取被封鎖；授權失效時剩下的每一個也只會拿到 401，短時間內多次無效驗證，
GitHub 會暫時連正確的 token 也拒絕。抓取時間記下之後 180 分鐘內，App 啟動與背景收集器不再抓；
這一輪開始時已經在追蹤清單上的專案，儀表板與週摘要也算檢查過了。
"""

import asyncio

import pytest
from sqlalchemy.exc import OperationalError

from db.models import Repo
from services.github import GitHubAPIError, GitHubRateLimitError
from services.release_fetcher import fetch_all_releases, fetched_recently

NAMES = ["r0", "r1", "r2", "r3"]


@pytest.fixture(autouse=True)
def one_at_a_time(monkeypatch):
    """一次只送一個：停下之後還沒送的有哪些才固定"""
    monkeypatch.setattr("services.release_fetcher.RELEASE_FETCH_CONCURRENCY", 1)


def _track(db, names: list[str]) -> None:
    for i, name in enumerate(names, start=1):
        db.add(Repo(owner="o", name=name, full_name=f"o/{name}", url=f"https://github.com/o/{name}", github_id=i))
    db.commit()


def _release(name: str) -> dict:
    return {"id": abs(hash(name)) % 100000, "tag_name": "v1", "name": "v1",
            "html_url": f"https://github.com/o/{name}/releases/tag/v1", "published_at": "2026-11-01T00:00:00Z",
            "author": {"login": "someone"}, "body": ""}


class _GitHub:
    """failures：名稱→抓版本時丟的例外；identity_failures：名稱→確認身分（get_repo）時丟的例外；
    never_released：沒有發過版的名稱。sent 記抓版本的請求（確認身分被拒的也記），asked 記每一次確認身分"""

    token = "t"
    token_rejected = False

    def __init__(self, failures: dict[str, Exception] | None = None,
                 identity_failures: dict[str, Exception] | None = None,
                 never_released: set[str] | None = None) -> None:
        self.failures = failures or {}
        self.identity_failures = identity_failures or {}
        self.never_released = never_released or set()
        self.sent: list[str] = []
        self.asked: list[str] = []

    async def get_repo(self, owner: str, name: str) -> dict:
        self.asked.append(name)
        if name in self.identity_failures:
            self.sent.append(name)
            raise self.identity_failures[name]
        return {"id": NAMES.index(name) + 1, "full_name": f"{owner}/{name}"}

    async def get_latest_release(self, _owner: str, name: str) -> dict | None:
        self.sent.append(name)
        if name in self.failures:
            raise self.failures[name]
        return None if name in self.never_released else _release(name)


def _use(monkeypatch, github: _GitHub) -> _GitHub:
    monkeypatch.setattr("services.release_fetcher.get_github_service", lambda: github)
    return github


REFUSALS = [
    pytest.param(GitHubRateLimitError("rate limited", status_code=429), "rate_limited", id="rate-limit"),
    pytest.param(GitHubAPIError("Bad credentials", status_code=401), "auth_rejected", id="token-rejected"),
]


class TestARefusalStopsTheRound:
    @pytest.mark.parametrize(("refusal", "flag"), REFUSALS)
    async def test_the_rest_are_not_sent(self, test_db, monkeypatch, refusal, flag):
        _track(test_db, NAMES)
        github = _use(monkeypatch, _GitHub(failures={"r1": refusal}))

        result = await fetch_all_releases(test_db)

        assert github.sent == ["r0", "r1"]
        assert github.asked == ["r0", "r1"]
        assert (result["new_releases"], result["errors"], result[flag]) == (1, 3, 1)

    async def test_a_token_rejected_before_sends_nothing(self, test_db, monkeypatch):
        """這個 token 之前已經被 GitHub 拒絕過、之後還沒成功過：整輪不送，也不記抓取時間"""
        _track(test_db, NAMES)
        github = _use(monkeypatch, _GitHub())
        github.token_rejected = True

        result = await fetch_all_releases(test_db)

        assert (github.sent, github.asked) == ([], [])
        assert (result["errors"], result["auth_rejected"]) == (4, 1)
        assert fetched_recently(test_db) is False

    async def test_a_refusal_during_an_identity_check_stops_that_repo_too(self, test_db, monkeypatch):
        """確認身分還在等的 repo，回來時別的已經被限流：不再送它的版本請求"""
        monkeypatch.setattr("services.release_fetcher.RELEASE_FETCH_CONCURRENCY", 2)
        _track(test_db, NAMES[:2])
        limited = asyncio.Event()

        class SlowIdentity(_GitHub):
            async def get_repo(self, owner: str, name: str) -> dict:
                if name == "r0":
                    await limited.wait()
                return await super().get_repo(owner, name)

            async def get_latest_release(self, owner: str, name: str) -> dict | None:
                try:
                    return await super().get_latest_release(owner, name)
                finally:
                    limited.set()

        github = _use(monkeypatch, SlowIdentity(failures={"r1": GitHubRateLimitError("rate limited", status_code=429)}))

        result = await fetch_all_releases(test_db)

        assert github.sent == ["r1"]
        assert (result["errors"], result["rate_limited"]) == (2, 1)

    @pytest.mark.parametrize(("refusal", "flag"), REFUSALS)
    async def test_a_refused_identity_check_also_stops(self, test_db, monkeypatch, refusal, flag):
        _track(test_db, NAMES)
        github = _use(monkeypatch, _GitHub(identity_failures={"r1": refusal}))

        result = await fetch_all_releases(test_db)

        assert github.sent == ["r0", "r1"]
        assert (result["errors"], result[flag]) == (3, 1)

    @pytest.mark.parametrize("failure", [
        pytest.param(GitHubAPIError("Repository access blocked", status_code=403), id="forbidden"),
        pytest.param(GitHubAPIError("Server Error", status_code=500), id="server-error"),
    ])
    async def test_other_failures_do_not_stop_the_round(self, test_db, monkeypatch, failure):
        """一個 repo 被封鎖或 GitHub 一時出錯，不代表別的也會：照樣抓完"""
        _track(test_db, NAMES)
        github = _use(monkeypatch, _GitHub(failures={"r1": failure}))

        result = await fetch_all_releases(test_db)

        assert github.sent == NAMES
        assert (result["errors"], result["rate_limited"], result["auth_rejected"]) == (1, 0, 0)


class TestTheFetchTime:
    async def test_not_marked_when_every_repo_failed(self, test_db, monkeypatch):
        _track(test_db, NAMES[:2])
        _use(monkeypatch, _GitHub(failures={n: GitHubAPIError("Server Error", status_code=500) for n in NAMES[:2]}))

        await fetch_all_releases(test_db)

        assert fetched_recently(test_db) is False

    @pytest.mark.parametrize(("refusal", "flag"), REFUSALS)
    async def test_not_marked_when_refused_before_any_repo_was_checked(self, test_db, monkeypatch, refusal, flag):
        _track(test_db, NAMES)
        _use(monkeypatch, _GitHub(failures={"r0": refusal}))

        await fetch_all_releases(test_db)

        assert fetched_recently(test_db) is False

    @pytest.mark.parametrize(("refusal", "flag"), REFUSALS)
    async def test_marked_when_some_were_checked_before_the_refusal(self, test_db, monkeypatch, refusal, flag):
        """沒送出的等下一個間隔：不記的話，每次觸發都會再撞一次限流，檢查到的也一直不算抓過"""
        _track(test_db, NAMES)
        _use(monkeypatch, _GitHub(failures={"r1": refusal}))

        await fetch_all_releases(test_db)

        assert fetched_recently(test_db) is True

    async def test_not_marked_when_no_release_could_be_stored(self, test_db, monkeypatch):
        """抓到了但存不進資料庫，不算檢查到"""
        _track(test_db, NAMES[:2])
        _use(monkeypatch, _GitHub())

        def cannot_store(*_args, **_kwargs):
            raise OperationalError("INSERT", {}, Exception("database is locked"))

        monkeypatch.setattr("services.release_fetcher.store_release", cannot_store)

        result = await fetch_all_releases(test_db)

        assert result["errors"] == 2
        assert fetched_recently(test_db) is False

    async def test_marked_when_some_repos_were_checked(self, test_db, monkeypatch):
        _track(test_db, NAMES[:2])
        _use(monkeypatch, _GitHub(failures={"r0": GitHubAPIError("Server Error", status_code=500)}))

        await fetch_all_releases(test_db)

        assert fetched_recently(test_db) is True

    async def test_marked_when_none_of_the_repos_has_released(self, test_db, monkeypatch):
        """確認沒有發過版也是檢查到了"""
        _track(test_db, NAMES[:2])
        _use(monkeypatch, _GitHub(never_released=set(NAMES[:2])))

        await fetch_all_releases(test_db)

        assert fetched_recently(test_db) is True

    async def test_not_marked_with_an_empty_watchlist(self, test_db, monkeypatch):
        """追蹤清單空著時沒有送出任何請求：記了的話，之後加入的第一批在間隔內重開 app 或背景收集器都不會抓"""
        github = _use(monkeypatch, _GitHub())

        await fetch_all_releases(test_db)

        assert github.sent == []
        assert fetched_recently(test_db) is False
