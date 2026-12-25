"""有 GitHub token 時，建立 repo 的每一條路徑都必須先 star，且 GitHub 失敗時本機不得改變。

為什麼每一條都要：加進來卻沒在 GitHub 加星的列，首次同步之後的同步（清單沒被截斷時）會把它
判成「使用者取消了 star」而封存——加進去的東西自己消失。沒有 token 時只改本機，
見 test_add_still_works_without_a_token。
"""
from datetime import datetime

import httpx
import pytest

from db.models import AlertRule, Category, Repo, RepoCategory, RepoSnapshot
from services.github import GitHubAPIError, GitHubNotFoundError, GitHubRateLimitError


class FakeGitHub:
    """記錄呼叫順序，好驗證「先寫 GitHub 才改本機」。"""

    can_write = True

    # 讀得到 Keyring（同 GitHubService 的預設）：寫 GitHub 的操作照常進行
    token_unreadable = False

    def __init__(self, fail_star: bool = False):
        self.starred: list[tuple[str, str]] = []
        self.unstarred: list[tuple[str, str]] = []
        self.fail_star = fail_star
        # GitHub 上同一個名稱就是同一個 id。預設只認得 a/one（github_id 1）；本機列是別的名稱、又會被問到時，
        # 測試要自己改 ids：對不上的話，加入時會把那一列當成名稱被佔走的另一個 repo。沒列在 ids 的名稱用雜湊，代表別的 repo
        self.ids: dict[str, int] = {"a/one": 1}

    async def star_repo(self, owner: str, name: str) -> None:
        if self.fail_star:
            # 用真實會發生的例外型別：main.py 有對應的處理器，改用 RuntimeError
            # 測到的會是「未處理例外」而不是真實路徑
            raise GitHubAPIError("star failed", status_code=403)
        self.starred.append((owner, name))

    async def unstar_repo(self, owner: str, name: str) -> None:
        self.unstarred.append((owner, name))

    async def get_repo(self, owner: str, name: str) -> dict:
        full_name = f"{owner}/{name}"
        return {
            "id": self.ids.get(full_name, abs(hash(full_name)) % 100000 + 1000),
            "full_name": f"{owner}/{name}",
            "name": name,
            "owner": {"login": owner},
            "description": None,
            "default_branch": "main",
            "language": "Rust",
            "topics": [],
            "stargazers_count": 1,
            "forks_count": 0,
            "watchers_count": 1,
            "open_issues_count": 0,
            "html_url": f"https://github.com/{owner}/{name}",
            "created_at": "2026-01-01T00:00:00Z",
            "pushed_at": "2026-08-01T00:00:00Z",
        }

    async def get_repo_by_id(self, github_id: int) -> dict:
        for full_name, known_id in self.ids.items():
            if known_id == github_id:
                owner, name = full_name.split("/")
                return await self.get_repo(owner, name)
        raise GitHubNotFoundError(f"repositories/{github_id}", status_code=404)


@pytest.fixture(autouse=True)
def fresh_limiter():
    # 批次加入限流 5/minute，計數是模組層級的記憶體狀態：整個檔累積超過五次就會被 429 擋下
    from middleware.rate_limit import limiter

    limiter.reset()
    yield
    limiter.reset()


@pytest.fixture
def fake_github(monkeypatch):
    gh = FakeGitHub()
    monkeypatch.setattr("routers.repos.get_github_service", lambda: gh)
    return gh


def test_manual_add_stars_on_github(client, test_db, fake_github):
    resp = client.post("/api/repos", json={"owner": "a", "name": "one"})

    assert resp.status_code == 201
    assert fake_github.starred == [("a", "one")]


def test_batch_add_stars_every_repo(client, test_db, fake_github):
    resp = client.post("/api/repos/batch",
                       json={"repos": [{"owner": "a", "name": "one"},
                                       {"owner": "b", "name": "two"}]})

    assert resp.status_code == 200
    assert fake_github.starred == [("a", "one"), ("b", "two")]
    assert resp.json()["data"]["rate_limited"] is False


def test_local_row_is_not_created_when_the_star_fails(client, test_db, monkeypatch):
    """先寫 GitHub、成功才改本機。

    反過來會在 GitHub 寫入失敗時留下本機已改、遠端未改的狀態——鏡像當場破裂，
    而且沒有任何跡象。
    """
    gh = FakeGitHub(fail_star=True)
    monkeypatch.setattr("routers.repos.get_github_service", lambda: gh)

    resp = client.post("/api/repos", json={"owner": "a", "name": "one"})

    assert resp.status_code == 502
    assert test_db.query(Repo).filter(Repo.full_name == "a/one").first() is None


def test_batch_records_the_failure_without_creating_the_row(client, test_db,
                                                            monkeypatch):
    gh = FakeGitHub(fail_star=True)
    monkeypatch.setattr("routers.repos.get_github_service", lambda: gh)

    resp = client.post("/api/repos/batch",
                       json={"repos": [{"owner": "a", "name": "one"}]})

    data = resp.json()["data"]
    assert data["failed"] == 1
    assert test_db.query(Repo).count() == 0


def test_add_still_works_without_a_token(client, test_db, monkeypatch):
    """star 寫入需要認證，讀取不用。沒有 token 時新增仍該成功。

    不會造成漂移：同步在沒有 token 時同樣不執行；日後連結帳號時那一次是首次同步，
    而首次同步不自動封存，會把這些列出來讓使用者決定。
    """
    class NoToken(FakeGitHub):
        can_write = False

        async def star_repo(self, owner: str, name: str) -> None:
            raise AssertionError("沒有 token 時不該嘗試寫入")

    monkeypatch.setattr("routers.repos.get_github_service", lambda: NoToken())

    resp = client.post("/api/repos", json={"owner": "a", "name": "one"})

    assert resp.status_code == 201
    assert test_db.query(Repo).filter(Repo.full_name == "a/one").first() is not None


def test_adding_an_archived_repo_restores_it(client, test_db, fake_github):
    """取消追蹤過的 repo 必須能再次追蹤。

    封存的列還在（快照要保留），存在性檢查也看得到它。看到就回「已經在追蹤清單」（400）的話，
    追蹤清單上沒有它、從加入這邊又加不回來，所以加入時要復原那一列。
    """
    from datetime import datetime

    from db.soft_delete import include_archived

    repo = Repo(owner="a", name="one", full_name="a/one",
                url="https://github.com/a/one", github_id=1,
                unstarred_at=datetime(2026, 8, 16))
    test_db.add(repo)
    test_db.commit()

    resp = client.post("/api/repos", json={"owner": "a", "name": "one"})

    assert resp.status_code == 201
    assert resp.json()["message"] == "Repository a/one restored to watchlist"
    assert fake_github.starred == [("a", "one")], "復原必須也在 GitHub 上重新 star"
    rows = include_archived(test_db.query(Repo)).all()
    assert len(rows) == 1, "不得建立第二列"
    assert rows[0].unstarred_at is None


def test_adding_records_when_we_starred_it(client, test_db, fake_github):
    """app 內加入時就寫下 star 時間。

    拿不到 GitHub 的精確值（PUT 回 204 空 body），但「剛剛」是夠好的近似，
    下次同步會用 GitHub 的值覆蓋。留 NULL 的話，若使用者馬上又取消追蹤，
    那一列就永遠沒有收藏日期——而那是判斷去留的依據。
    """
    resp = client.post("/api/repos", json={"owner": "a", "name": "one"})

    assert resp.status_code == 201
    row = test_db.query(Repo).filter(Repo.full_name == "a/one").one()
    assert row.starred_at is not None


def test_adding_without_a_token_records_no_star_time(client, test_db, monkeypatch):
    """沒有 token 時我們沒有 star 它，就不該假裝有。"""
    class NoToken(FakeGitHub):
        can_write = False

    monkeypatch.setattr("routers.repos.get_github_service", lambda: NoToken())

    client.post("/api/repos", json={"owner": "a", "name": "one"})

    row = test_db.query(Repo).filter(Repo.full_name == "a/one").one()
    assert row.starred_at is None


def _archived_row(test_db, owner: str = "a", name: str = "one") -> int:
    from datetime import datetime

    repo = Repo(owner=owner, name=name, full_name=f"{owner}/{name}",
                url=f"https://github.com/{owner}/{name}", github_id=1,
                unstarred_at=datetime(2026, 8, 16))
    test_db.add(repo)
    test_db.commit()
    return repo.id


def _rows(test_db, full_name: str) -> list[Repo]:
    from db.soft_delete import include_archived

    # 正式環境每個請求一個 session，沒 commit 的寫入在 get_db 收尾時就消失；測試的 client 共用 test_db，
    # 先 rollback 才看得出 endpoint 有沒有真的 commit（只 expire 的話，已 flush 未 commit 的照樣讀得到）
    test_db.rollback()
    # include_archived 回傳 Any，不註記的話 mypy 擋「宣告回 list[Repo] 卻回 Any」
    rows: list[Repo] = include_archived(test_db.query(Repo)).filter(Repo.full_name == full_name).all()
    return rows


def test_batch_adding_an_archived_repo_restores_it(client, test_db, fake_github):
    """探索頁把封存的 repo 當成沒追蹤、可以勾選，批次加入要跟單筆一樣復原它。

    只看「列存不存在」就略過的話，畫面會說它本來就在追蹤清單，那個 repo 卻仍封存、
    看不到，重試也一樣。復原的必須是同一列：舊快照、分類、警報規則都還在。刪掉重建的話
    這些會被 cascade 帶走，而 id 可能被重用，只比 id 看不出來。
    """
    from datetime import date

    repo_id = _archived_row(test_db)
    category = Category(name="Rust")
    test_db.add(category)
    test_db.flush()
    test_db.add_all([
        RepoSnapshot(repo_id=repo_id, stars=900, forks=1, snapshot_date=date(2026, 8, 1)),
        RepoCategory(repo_id=repo_id, category_id=category.id),
        AlertRule(name="fast", signal_type="velocity", operator=">", threshold=1.0,
                  repo_id=repo_id, enabled=True),
    ])
    test_db.commit()

    resp = client.post("/api/repos/batch",
                       json={"repos": [{"owner": "a", "name": "one"},
                                       {"owner": "b", "name": "two"}]})

    data = resp.json()["data"]
    assert (data["success"], data["skipped"], data["failed"]) == (2, 0, 0)
    assert fake_github.starred == [("a", "one"), ("b", "two")], "復原必須也在 GitHub 上重新 star"
    rows = _rows(test_db, "a/one")
    assert len(rows) == 1, "不得建立第二列"
    assert rows[0].unstarred_at is None
    kept = rows[0].id
    old = test_db.query(RepoSnapshot).filter(RepoSnapshot.repo_id == kept,
                                             RepoSnapshot.snapshot_date == date(2026, 8, 1))
    assert old.count() == 1, "歷史快照要還在"
    assert test_db.query(RepoCategory).filter(RepoCategory.repo_id == kept).count() == 1
    assert test_db.query(AlertRule).filter(AlertRule.repo_id == kept).count() == 1


def test_a_later_failure_in_a_batch_does_not_undo_earlier_items(client, test_db, monkeypatch):
    """每一筆各自 commit：後面某一筆失敗時的 rollback，不能撤掉前面已經成功的復原與新建。"""
    class FailSome(FakeGitHub):
        async def star_repo(self, owner: str, name: str) -> None:
            if owner in ("x", "y"):
                raise GitHubAPIError("star failed", status_code=403)
            await super().star_repo(owner, name)

    monkeypatch.setattr("routers.repos.get_github_service", lambda: FailSome())
    _archived_row(test_db)

    resp = client.post("/api/repos/batch",
                       json={"repos": [{"owner": "a", "name": "one"}, {"owner": "x", "name": "bad"},
                                       {"owner": "b", "name": "two"}, {"owner": "y", "name": "bad"}]})

    data = resp.json()["data"]
    assert (data["success"], data["failed"]) == (2, 2)
    assert _rows(test_db, "a/one")[0].unstarred_at is None
    assert len(_rows(test_db, "b/two")) == 1


def test_batch_skips_a_repo_already_tracked_without_touching_github(client, test_db,
                                                                    fake_github):
    test_db.add(Repo(owner="a", name="one", full_name="a/one",
                     url="https://github.com/a/one", github_id=1))
    test_db.commit()

    resp = client.post("/api/repos/batch", json={"repos": [{"owner": "a", "name": "one"}]})

    data = resp.json()["data"]
    assert (data["success"], data["skipped"], data["failed"]) == (0, 1, 0)
    assert fake_github.starred == []


@pytest.mark.parametrize("limited_call", ["get_repo", "star_repo"])
def test_batch_stops_sending_to_github_after_a_rate_limit(client, test_db, monkeypatch, limited_call):
    """GitHub 說限流之後，同一批後面的不再送出：GitHub 文件說限流時繼續送可能讓整合被封鎖。

    後面的列只看本機：已在追蹤清單的照樣算略過，其餘算沒有加入（封存的要復原得先寫 GitHub，也算沒有加入）；
    回應說是被限流停下的。
    """
    class LimitedAtTwo(FakeGitHub):
        def __init__(self):
            super().__init__()
            self.asked: list[str] = []

        async def get_repo(self, owner: str, name: str) -> dict:
            self.asked.append(f"{owner}/{name}")
            if limited_call == "get_repo" and owner == "b":
                raise GitHubRateLimitError("limited", status_code=429)
            return await super().get_repo(owner, name)

        async def star_repo(self, owner: str, name: str) -> None:
            if limited_call == "star_repo" and owner == "b":
                raise GitHubRateLimitError("limited", status_code=429)
            await super().star_repo(owner, name)

    gh = LimitedAtTwo()
    monkeypatch.setattr("routers.repos.get_github_service", lambda: gh)
    test_db.add(Repo(owner="c", name="three", full_name="c/three",
                     url="https://github.com/c/three", github_id=3))
    test_db.add(Repo(owner="e", name="five", full_name="e/five",
                     url="https://github.com/e/five", github_id=5, unstarred_at=datetime(2026, 8, 1)))
    test_db.commit()

    resp = client.post("/api/repos/batch",
                       json={"repos": [{"owner": "a", "name": "one"}, {"owner": "b", "name": "two"},
                                       {"owner": "c", "name": "three"}, {"owner": "e", "name": "five"},
                                       {"owner": "d", "name": "four"}]})

    data = resp.json()["data"]
    assert gh.asked == ["a/one", "b/two"], "限流之後不能再問 GitHub"
    assert gh.starred == [("a", "one")]
    assert (data["success"], data["skipped"], data["failed"]) == (1, 1, 3)
    assert data["rate_limited"] is True
    # 撞上限流的那一個與後面沒送出的都是同一個原因
    assert data["failures"] == [{"full_name": n, "code": "GITHUB_RATE_LIMIT"} for n in ("b/two", "e/five", "d/four")]
    assert _rows(test_db, "b/two") == []
    assert _rows(test_db, "d/four") == []
    assert _rows(test_db, "e/five")[0].unstarred_at is not None, "封存的沒有復原"


@pytest.mark.parametrize("rejected_call", ["get_repo", "star_repo"])
def test_batch_stops_sending_to_github_after_the_token_is_rejected(client, test_db, monkeypatch, rejected_call):
    """GitHub 不接受 token（401）之後，同一批後面的不再送出：帶的是同一個 token，一樣被拒；無效的驗證送多了，
    GitHub 會暫時連正確的 token 也拒絕。後面的列只看本機（同限流）：已在追蹤清單的照樣算略過，其餘算沒有加入、原因是授權失效
    """
    class RejectedAtTwo(FakeGitHub):
        def __init__(self):
            super().__init__()
            self.asked: list[str] = []

        async def get_repo(self, owner: str, name: str) -> dict:
            self.asked.append(f"{owner}/{name}")
            if rejected_call == "get_repo" and owner == "b":
                raise GitHubAPIError("GitHub API authentication failed - check token", status_code=401)
            return await super().get_repo(owner, name)

        async def star_repo(self, owner: str, name: str) -> None:
            if rejected_call == "star_repo" and owner == "b":
                raise GitHubAPIError("GitHub API authentication failed - check token", status_code=401)
            await super().star_repo(owner, name)

    gh = RejectedAtTwo()
    monkeypatch.setattr("routers.repos.get_github_service", lambda: gh)
    test_db.add(Repo(owner="c", name="three", full_name="c/three",
                     url="https://github.com/c/three", github_id=3))
    test_db.add(Repo(owner="e", name="five", full_name="e/five",
                     url="https://github.com/e/five", github_id=5, unstarred_at=datetime(2026, 8, 1)))
    test_db.commit()

    resp = client.post("/api/repos/batch",
                       json={"repos": [{"owner": "a", "name": "one"}, {"owner": "b", "name": "two"},
                                       {"owner": "c", "name": "three"}, {"owner": "e", "name": "five"},
                                       {"owner": "d", "name": "four"}]})

    data = resp.json()["data"]
    assert gh.asked == ["a/one", "b/two"], "token 被拒之後不能再問 GitHub"
    assert gh.starred == [("a", "one")]
    assert (data["success"], data["skipped"], data["failed"]) == (1, 1, 3)
    assert data["rate_limited"] is False
    assert data["failures"] == [{"full_name": n, "code": "GITHUB_AUTH_FAILED"} for n in ("b/two", "e/five", "d/four")]
    assert _rows(test_db, "d/four") == []
    assert _rows(test_db, "e/five")[0].unstarred_at is not None, "封存的沒有復原"


@pytest.mark.parametrize("endpoint", ["single", "batch"])
def test_an_archived_repo_stays_archived_when_the_star_fails(client, test_db, monkeypatch,
                                                              endpoint):
    """復原也是先寫 GitHub、成功才改本機，兩個入口都一樣。"""
    monkeypatch.setattr("routers.repos.get_github_service", lambda: FakeGitHub(fail_star=True))
    _archived_row(test_db)

    if endpoint == "single":
        assert client.post("/api/repos", json={"owner": "a", "name": "one"}).status_code == 502
    else:
        resp = client.post("/api/repos/batch", json={"repos": [{"owner": "a", "name": "one"}]})
        assert resp.json()["data"]["failed"] == 1
        # 失敗的原因是 star（FakeGitHub 的 403）：不是別的原因（例如認不出同一個 repo）剛好也算成失敗
        assert resp.json()["data"]["failures"] == [{"full_name": "a/one", "code": "GITHUB_FORBIDDEN"}]

    assert _rows(test_db, "a/one")[0].unstarred_at is not None


def test_batch_restores_without_a_token(client, test_db, monkeypatch):
    """沒有 token 時復原只改本機，跟單筆加入、新建列的規則一樣（理由見 test_add_still_works_without_a_token）。"""
    class NoToken(FakeGitHub):
        can_write = False

        async def star_repo(self, owner: str, name: str) -> None:
            raise AssertionError("沒有 token 時不該嘗試寫入")

    monkeypatch.setattr("routers.repos.get_github_service", lambda: NoToken())
    _archived_row(test_db)

    resp = client.post("/api/repos/batch", json={"repos": [{"owner": "a", "name": "one"}]})

    assert resp.json()["data"]["success"] == 1
    assert _rows(test_db, "a/one")[0].unstarred_at is None


@pytest.mark.parametrize(
    ("failing_call", "error", "code"),
    [
        ("get_repo", GitHubNotFoundError("gone", status_code=404), "GITHUB_NOT_FOUND"),
        ("star_repo", GitHubAPIError("bad credentials", status_code=401), "GITHUB_AUTH_FAILED"),
        ("star_repo", GitHubAPIError("forbidden", status_code=403), "GITHUB_FORBIDDEN"),
        ("get_repo", GitHubAPIError("HTTP 502", status_code=502), "GITHUB_UNAVAILABLE"),
        ("get_repo", GitHubAPIError("no status"), "GITHUB_UNAVAILABLE"),
        ("get_repo", httpx.ConnectError("unreachable"), "GITHUB_UNAVAILABLE"),
        ("star_repo", RuntimeError("boom"), "UNEXPECTED"),
    ],
)
def test_batch_reports_why_each_repo_was_not_added(client, test_db, monkeypatch, failing_call, error, code):
    """每一筆沒加入的原因用 code 回：前端依原因說要重新連結、檢查權限，還是稍後再試；不回寫死的中文句子"""
    class FailOne(FakeGitHub):
        async def get_repo(self, owner: str, name: str) -> dict:
            if failing_call == "get_repo" and owner == "x":
                raise error
            return await super().get_repo(owner, name)

        async def star_repo(self, owner: str, name: str) -> None:
            if failing_call == "star_repo" and owner == "x":
                raise error
            await super().star_repo(owner, name)

    monkeypatch.setattr("routers.repos.get_github_service", lambda: FailOne())

    resp = client.post("/api/repos/batch",
                       json={"repos": [{"owner": "a", "name": "one"}, {"owner": "x", "name": "bad"}]})

    data = resp.json()["data"]
    assert (data["success"], data["failed"]) == (1, 1)
    assert data["failures"] == [{"full_name": "x/bad", "code": code}]
    assert "errors" not in data


@pytest.mark.parametrize("entry, full_name", [
    ({"url": "https://github.com/bad.owner/b"}, "bad.owner/b"),
    ({"url": "https://github.com/x\n/b"}, "x\n/b"),
    ({"url": "https://github.com/x/b\n?c"}, "x/b\n"),
    ({"owner": "bad.owner", "name": "b"}, "bad.owner/b"),
    ({"owner": "x" * 40, "name": "b"}, f"{'x' * 40}/b"),
    ({"owner": "x", "name": "b c"}, "x/b c"),
    ({"owner": "", "name": "b"}, "b"),
])
def test_batch_reports_an_unusable_entry_as_an_invalid_name(client, test_db, fake_github, entry, full_name):
    """名稱不合法的那一筆算沒加入，原因是名稱不對、不拿去問 GitHub；其餘照常加入，不會整批退回。"""
    resp = client.post("/api/repos/batch", json={"repos": [entry, {"owner": "a", "name": "one"}]})

    data = resp.json()["data"]
    assert (data["success"], data["failed"]) == (1, 1)
    assert data["failures"] == [{"full_name": full_name, "code": "INVALID_NAME"}]
    assert fake_github.starred == [("a", "one")]


def test_batch_adds_an_old_account_alongside_the_others(client, test_db, fake_github):
    """不合 GitHub 現行命名規則的既有帳號照樣加入，不會害同一批的其他專案都沒加到。"""
    resp = client.post("/api/repos/batch",
                       json={"repos": [{"owner": "old_name", "name": "b"}, {"owner": "a", "name": "one"}]})

    assert resp.json()["data"]["failures"] == []
    assert fake_github.starred == [("old_name", "b"), ("a", "one")]
