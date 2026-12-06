"""取消追蹤保留資料；永久刪除是另一個明確的動作。

兩者分開的理由：取消追蹤會頻繁發生（年度清理一次可能十幾個），永久刪除會 cascade
掉快照、訊號與警示規則且不可復原。把不可逆的操作放在一個需要刻意前往的位置。
"""
from datetime import date

import pytest

from db.models import Repo, RepoSnapshot
from db.soft_delete import include_archived
from tests.test_star_push import FakeGitHub


@pytest.fixture
def fake_github(monkeypatch):
    gh = FakeGitHub()
    monkeypatch.setattr("routers.repos.get_github_service", lambda: gh)
    return gh


def _tracked(db) -> Repo:
    repo = Repo(owner="a", name="one", full_name="a/one",
                url="https://github.com/a/one", github_id=1)
    db.add(repo)
    db.flush()
    db.add(RepoSnapshot(repo_id=repo.id, stars=10, forks=1,
                        snapshot_date=date(2026, 8, 16)))
    db.commit()
    return repo


def test_unstar_archives_and_keeps_snapshots(client, test_db, fake_github):
    repo = _tracked(test_db)

    resp = client.post(f"/api/repos/{repo.id}/unstar")

    assert resp.status_code == 200
    assert fake_github.unstarred == [("a", "one")]
    assert test_db.query(RepoSnapshot).count() == 1, "取消追蹤不得刪除任何快照"
    assert test_db.query(Repo).count() == 0, "封存後不該出現在一般清單"



def test_unstar_uses_the_name_the_repo_has_on_github_now(client, test_db, monkeypatch):
    """本機名稱可能過期（改名被本機另一列擋著時先保留舊名），舊名又可能已經是別人的：用舊名取消 star，
    取消到的是現在叫那個名稱的別人的 repo（例如使用者剛在 GitHub 加星、被這一列擋著加不進來的那個）"""
    repo = _tracked(test_db)
    gh = FakeGitHub()
    gh.ids = {"a/renamed": 1}  # GitHub 上 id 1 現在叫 a/renamed；a/one 是別人的
    monkeypatch.setattr("routers.repos.get_github_service", lambda: gh)

    resp = client.post(f"/api/repos/{repo.id}/unstar")

    assert resp.status_code == 200
    assert gh.unstarred == [("a", "renamed")]
    # 本機名稱也改成現在的（名稱沒被別列佔著時）
    assert include_archived(test_db.query(Repo)).one().full_name == "a/renamed"


def test_unstar_when_asking_github_is_rate_limited_changes_nothing(client, test_db, monkeypatch):
    """問現在的名稱被限流不是「GitHub 上沒有」：只封存本機的話 GitHub 上的 star 還在、下一次同步把它復原，
    使用者的取消追蹤無聲地被撤銷；批次取消追蹤也要看得到 429 才會停"""
    from services.github import GitHubRateLimitError

    repo = _tracked(test_db)

    class Limited(FakeGitHub):
        async def get_repo_by_id(self, github_id: int) -> dict:
            raise GitHubRateLimitError("limited", status_code=429)

    gh = Limited()
    monkeypatch.setattr("routers.repos.get_github_service", lambda: gh)

    resp = client.post(f"/api/repos/{repo.id}/unstar")

    assert resp.status_code == 429
    assert resp.json()["code"] == "GITHUB_RATE_LIMIT"
    assert gh.unstarred == []
    assert include_archived(test_db.query(Repo)).one().unstarred_at is None


def test_unstar_of_a_repo_gone_from_github_only_archives_it(client, test_db, monkeypatch):
    """GitHub 上已經沒有這個 repo：沒有 star 可取消，用本機的舊名取消只會碰到別人的。只封存本機"""
    repo = _tracked(test_db)
    gh = FakeGitHub()
    gh.ids = {}
    monkeypatch.setattr("routers.repos.get_github_service", lambda: gh)

    resp = client.post(f"/api/repos/{repo.id}/unstar")

    assert resp.status_code == 200
    assert gh.unstarred == []
    assert include_archived(test_db.query(Repo)).one().unstarred_at is not None


def test_unstar_of_a_row_without_a_github_id_uses_its_stored_name(client, test_db, fake_github):
    """沒有 github_id 的舊資料問不了，照舊用本機的名稱"""
    repo = Repo(owner="a", name="legacy", full_name="a/legacy", url="https://github.com/a/legacy")
    test_db.add(repo)
    test_db.commit()

    resp = client.post(f"/api/repos/{repo.id}/unstar")

    assert resp.status_code == 200
    assert fake_github.unstarred == [("a", "legacy")]

def test_unstar_leaves_local_untouched_when_github_fails(client, test_db, monkeypatch):
    """與新增同一個原則：先寫 GitHub，成功才改本機。"""
    from services.github import GitHubAPIError

    repo = _tracked(test_db)

    class Failing(FakeGitHub):
        async def unstar_repo(self, owner: str, name: str) -> None:
            raise GitHubAPIError("unstar failed", status_code=403)

    monkeypatch.setattr("routers.repos.get_github_service", lambda: Failing())

    resp = client.post(f"/api/repos/{repo.id}/unstar")

    assert resp.status_code == 502
    assert include_archived(test_db.query(Repo)).one().unstarred_at is None


def test_unstarring_twice_reports_a_local_not_found(client, test_db, fake_github):
    """第二次時那一列已經封存：404 不帶 GITHUB_NOT_FOUND，前端據此說「已經不在追蹤清單」。"""
    repo = _tracked(test_db)
    assert client.post(f"/api/repos/{repo.id}/unstar").status_code == 200

    resp = client.post(f"/api/repos/{repo.id}/unstar")

    assert resp.status_code == 404
    assert "code" not in resp.json()


def test_archived_list_shows_it_and_restar_brings_it_back(client, test_db, fake_github):
    repo = _tracked(test_db)
    client.post(f"/api/repos/{repo.id}/unstar")

    listed = client.get("/api/repos/archived").json()["data"]["repos"]
    assert [r["full_name"] for r in listed] == ["a/one"]

    assert client.post(f"/api/repos/{repo.id}/restar").status_code == 200
    assert fake_github.starred == [("a", "one")]
    assert test_db.query(Repo).count() == 1


def test_archived_list_reads_every_row_in_the_same_number_of_queries(client, test_db, count_queries):
    """封存清單的快照、訊號、分類整批讀，不是每列各查一次；每列拿到的是自己的資料，順序照封存時間由新到舊。"""
    from datetime import datetime, timedelta

    from constants import SignalType
    from db.models import Category, RepoCategory, Signal

    category = Category(name="tools")
    test_db.add(category)
    test_db.flush()

    def archive(gid: int) -> None:
        repo = Repo(owner="a", name=f"r{gid}", full_name=f"a/r{gid}", url=f"https://github.com/a/r{gid}",
                    github_id=gid, unstarred_at=datetime(2026, 8, 1) + timedelta(minutes=gid))
        test_db.add(repo)
        test_db.flush()
        # 觀測列（fetched_at 跟 snapshot_date 同一天）：forks 與上次抓取時間從它讀
        test_db.add(RepoSnapshot(repo_id=repo.id, stars=gid * 100, forks=gid, snapshot_date=date(2026, 8, 16),
                                 fetched_at=datetime(2026, 8, 16, 3)))
        test_db.add(Signal(repo_id=repo.id, signal_type=SignalType.VELOCITY, value=float(gid)))
        if gid % 2 == 0:
            test_db.add(RepoCategory(repo_id=repo.id, category_id=category.id))
        test_db.commit()

    def read() -> tuple[int, list[tuple]]:
        test_db.expunge_all()
        with count_queries() as statements:
            listed = client.get("/api/repos/archived").json()["data"]["repos"]
        return len(statements), [(r["full_name"], r["stars"], r["forks"], r["velocity"], r["category_ids"])
                                 for r in listed]

    archive(1)
    one_row, rows = read()
    assert rows == [("a/r1", 100, 1, 1.0, [])]

    for gid in range(2, 6):
        archive(gid)
    five_rows, rows = read()
    assert rows == [(f"a/r{gid}", gid * 100, gid, float(gid), [category.id] if gid % 2 == 0 else [])
                    for gid in range(5, 0, -1)]

    assert five_rows == one_row


def test_permanent_delete_refuses_a_repo_that_is_still_tracked(client, test_db):
    """不可逆的操作只能從封存清單發動，不能是追蹤清單上的一次誤點。"""
    repo = _tracked(test_db)

    assert client.delete(f"/api/repos/{repo.id}").status_code == 400
    assert test_db.query(Repo).count() == 1


def test_permanent_delete_removes_an_archived_repo_and_its_snapshots(client, test_db,
                                                                     fake_github):
    repo = _tracked(test_db)
    client.post(f"/api/repos/{repo.id}/unstar")

    assert client.delete(f"/api/repos/{repo.id}").status_code == 204
    assert include_archived(test_db.query(Repo)).count() == 0
    assert test_db.query(RepoSnapshot).count() == 0
