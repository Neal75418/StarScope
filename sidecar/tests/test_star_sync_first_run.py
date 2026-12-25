"""首次同步的差異是歷史遺留，不是使用者的決定。

之後的差異才代表「使用者取消了 star」。用同一套邏輯處理，會把本來就只在 app 裡、
從沒在 GitHub 加星的 repo 當成使用者剛剛決定不要的。
"""

import pytest

from db.models import AppSettingKey, Repo
from services.star_sync import sync_starred_repos
from tests.test_star_sync_service import FakeGitHub, _star, _tracked


@pytest.fixture(autouse=True)
def _has_token_but_never_synced(monkeypatch):
    """有 token（看 service，FakeGitHub 預設有），但沒有做完過首次同步的帳號紀錄——即首次同步。"""

    store: dict[str, str] = {}

    def _get(key, _db=None):
        return store.get(key)

    def _set(key, value, _db=None):
        store[key] = value

    def _clear_if_equal(key, expected, _db=None):
        if store.get(key) != expected:
            return False
        store[key] = ""
        return True

    monkeypatch.setattr("services.star_sync.get_setting", _get)
    monkeypatch.setattr("services.star_sync.set_setting", _set)
    monkeypatch.setattr("services.star_sync.clear_setting_if_equal", _clear_if_equal)
    monkeypatch.setattr("services.star_sync.hold_setting_if_equal", lambda key, expected, _db=None: store.get(key) == expected)
    return store


async def test_first_sync_lists_local_only_repos_instead_of_archiving_them(test_db):
    _tracked(test_db, 1, "a/local-only")

    result = await sync_starred_repos(test_db, FakeGitHub(stars=[_star(2, "a/remote")]))

    assert result.archived == 0
    assert result.pending_local_only == ["a/local-only"]
    row = test_db.query(Repo).filter(Repo.full_name == "a/local-only").first()
    assert row is not None
    assert row.unstarred_at is None


async def test_first_sync_still_adds_what_is_new(test_db):
    """首次同步照樣加入新的。"""
    result = await sync_starred_repos(test_db, FakeGitHub(stars=[_star(2, "a/remote")]))

    assert result.added == 1
    assert test_db.query(Repo).filter(Repo.full_name == "a/remote").first() is not None


async def test_after_the_first_sync_is_done_a_later_sync_does_archive(test_db):
    """首次同步完成之後，差異就代表使用者的決定了：這裡首次同步沒有待決定的，一次就完成；之後在 GitHub 上取消的才封存"""
    _tracked(test_db, 1, "a/later-unstarred")
    await sync_starred_repos(test_db, FakeGitHub(stars=[_star(1, "a/later-unstarred"), _star(2, "a/remote")]))

    result = await sync_starred_repos(test_db, FakeGitHub(stars=[_star(2, "a/remote")]))

    assert result.archived == 1
    assert result.pending_local_only == []
    row = test_db.query(Repo).filter(Repo.full_name == "a/later-unstarred").first()
    assert row is None, "首次同步完成後，GitHub 上取消的要封存"


def test_resolve_archives_the_named_repos(client, test_db):
    from db.soft_delete import include_archived

    _tracked(test_db, 1, "a/local-only")

    resp = client.post("/api/repos/sync/resolve",
                       json={"action": "archive", "full_names": ["a/local-only"]})

    assert resp.status_code == 200
    assert resp.json()["data"]["handled"] == 1
    row = include_archived(test_db.query(Repo)).filter(
        Repo.full_name == "a/local-only").one()
    assert row.unstarred_at is not None


def test_resolve_rejects_an_unknown_action(client, test_db):
    resp = client.post("/api/repos/sync/resolve",
                       json={"action": "delete", "full_names": ["a/local-only"]})

    assert resp.status_code == 422


def test_resolve_star_pushes_to_github_and_keeps_the_repo(client, test_db, monkeypatch):
    """推上去必須真的在 GitHub 加星：清單處理完就記成首次同步完成，GitHub 上沒有 star 的話，
    下一次同步會把它封存，跟使用者選的相反。"""
    from tests.test_star_push import FakeGitHub

    gh = FakeGitHub()
    gh.ids = {"a/local-only": 1}  # 跟本機那一列同一個 repo：推上去之前會用 github_id 問現在的名稱
    monkeypatch.setattr("routers.repos.get_github_service", lambda: gh)
    _tracked(test_db, 1, "a/local-only")

    resp = client.post("/api/repos/sync/resolve",
                       json={"action": "star", "full_names": ["a/local-only"]})

    assert resp.status_code == 200
    assert gh.starred == [("a", "local-only")]
    assert test_db.query(Repo).filter(Repo.full_name == "a/local-only").first() is not None


async def test_a_first_sync_with_repos_to_decide_is_not_done_yet(test_db, _has_token_but_never_synced):
    """首次同步有「app 裡有、GitHub 上沒有 star」的待決定時不算完成，再同步幾次都一樣（手動、背景都是）：記成完成的話下一輪
    就把它們封存。加入照做；使用者處理完待決清單（resolve 端點）才算完成，見 test_star_sync_outcome"""
    store = _has_token_but_never_synced
    _tracked(test_db, 1, "a/local-only")
    gh = FakeGitHub(stars=[_star(2, "a/remote")])

    first = await sync_starred_repos(test_db, gh)
    assert first.added == 1
    assert first.pending_local_only == ["a/local-only"]
    assert AppSettingKey.LAST_STAR_SYNC_AT not in store
    assert AppSettingKey.STAR_SYNC_BASELINE_ACCOUNT not in store

    for background in (False, True):
        again = await sync_starred_repos(test_db, gh, background=background)
        assert again.archived == 0
        assert again.pending_local_only == ["a/local-only"]
        assert AppSettingKey.LAST_STAR_SYNC_AT not in store
        assert AppSettingKey.STAR_SYNC_BASELINE_ACCOUNT not in store
    row = test_db.query(Repo).filter(Repo.full_name == "a/local-only").one()
    assert row.unstarred_at is None


async def test_a_background_first_sync_with_nothing_to_decide_is_done(test_db, _has_token_but_never_synced):
    store = _has_token_but_never_synced
    _tracked(test_db, 1, "a/one")

    await sync_starred_repos(test_db, FakeGitHub(stars=[_star(1, "a/one"), _star(2, "a/new")]))

    assert AppSettingKey.LAST_STAR_SYNC_AT in store
    # 記下是哪個帳號做完的：之後這個帳號的同步才自動封存
    assert store[AppSettingKey.STAR_SYNC_BASELINE_ACCOUNT] == "7"

