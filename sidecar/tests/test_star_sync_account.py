"""首次同步做完時記下是哪個 GitHub 帳號：之後同步的帳號是它，「app 裡有、GitHub 上沒有 star」的才當成取消了 star 而封存。

- 換了帳號、卻沒經過連結或斷開（例如只換了環境變數的 GITHUB_TOKEN）：照上一個帳號的紀錄算的話，新帳號沒加星的整批封存
- 首次同步被分頁上限截斷：截斷時列不出待決清單（分不出沒看到還是本機獨有），記成做完的話，之後沒被截斷的那一輪
  就把從沒讓使用者決定過的封存
- 換到另一個帳號、它的首次同步還沒做完就換回來：那段期間加進本機的（新帳號的 star、在 app 裡加入的）
  不是在原帳號上取消了 star
"""

import pytest

from db.models import AppSettingKey, Repo
from db.soft_delete import include_archived
from services.settings import get_setting, set_setting
from services.star_sync import sync_starred_repos
from tests.test_star_sync_service import FakeGitHub, _star, _tracked

ACCOUNT = 7  # FakeGitHub 預設的帳號 id


def _done_for(db, account: int) -> None:
    """之前的同步做完過：設定頁的上次同步時間，加上首次同步做完時的帳號"""
    set_setting(AppSettingKey.LAST_STAR_SYNC_AT, "2026-08-01T00:00:00Z", db)
    set_setting(AppSettingKey.STAR_SYNC_BASELINE_ACCOUNT, str(account), db)


def _tracked_names(db) -> set[str]:
    return {r.full_name for r in db.query(Repo).all()}


def _archived(db, full_name: str) -> bool:
    row = include_archived(db.query(Repo)).filter(Repo.full_name == full_name).one()
    return row.unstarred_at is not None


async def test_the_same_account_archives_what_was_unstarred(test_db):
    _tracked(test_db, 1, "a/unstarred")
    _done_for(test_db, ACCOUNT)

    result = await sync_starred_repos(test_db, FakeGitHub(stars=[_star(2, "a/remote")]))

    assert result.archived == 1
    assert _archived(test_db, "a/unstarred")


async def test_another_account_lists_what_it_has_not_starred_instead_of_archiving(test_db):
    _tracked(test_db, 1, "a/mine")
    _done_for(test_db, ACCOUNT)

    result = await sync_starred_repos(test_db, FakeGitHub(stars=[_star(2, "b/theirs")], account_id=8))

    assert result.archived == 0
    assert result.pending_local_only == ["a/mine"]
    assert not _archived(test_db, "a/mine")
    # 有待決清單時沒有上次同步時間：前端靠它判斷逾時的清單動作後來做完了沒（useStarSync 的 resolveDone）
    assert get_setting(AppSettingKey.LAST_STAR_SYNC_AT, test_db) is None
    # 清單還沒處理：新帳號還不算做完首次同步，本機也不再只跟原帳號對齊過
    assert get_setting(AppSettingKey.STAR_SYNC_BASELINE_ACCOUNT, test_db) is None


@pytest.mark.parametrize("other_account_sync", [
    pytest.param({"stars": [_star(2, "b/theirs")]}, id="with-a-pending-list"),
    pytest.param({"stars": [_star(2, "b/theirs")], "truncated": True}, id="truncated"),
])
async def test_switching_back_lists_what_came_in_meanwhile_instead_of_archiving(test_db, other_account_sync):
    _tracked(test_db, 1, "a/mine")
    _done_for(test_db, ACCOUNT)
    await sync_starred_repos(test_db, FakeGitHub(account_id=8, **other_account_sync))
    _tracked(test_db, 3, "b/added-in-the-app")

    result = await sync_starred_repos(test_db, FakeGitHub(stars=[_star(1, "a/mine")]))

    assert result.archived == 0
    assert sorted(result.pending_local_only) == ["b/added-in-the-app", "b/theirs"]
    assert not _archived(test_db, "b/theirs")


async def test_another_account_with_nothing_to_decide_is_done_at_once(test_db):
    _tracked(test_db, 1, "a/both")
    _done_for(test_db, ACCOUNT)

    await sync_starred_repos(test_db, FakeGitHub(stars=[_star(1, "a/both")], account_id=8))

    assert get_setting(AppSettingKey.STAR_SYNC_BASELINE_ACCOUNT, test_db) == "8"


async def test_a_record_without_the_account_counts_as_a_first_sync(test_db):
    """升級前的資料庫只有上次同步時間，不知道是哪個帳號：照首次同步列出來（資訊不足時不移除）"""
    _tracked(test_db, 1, "a/mine")
    set_setting(AppSettingKey.LAST_STAR_SYNC_AT, "2026-08-01T00:00:00Z", test_db)

    result = await sync_starred_repos(test_db, FakeGitHub(stars=[_star(2, "a/remote")]))

    assert result.archived == 0
    assert result.pending_local_only == ["a/mine"]
    assert get_setting(AppSettingKey.LAST_STAR_SYNC_AT, test_db) is None


async def test_a_list_without_its_account_counts_as_a_first_sync(test_db):
    """清單沒帶帳號（真的 service 在 /user 回的 id 不是整數時不帶）：同樣不移除"""
    _tracked(test_db, 1, "a/mine")
    _done_for(test_db, ACCOUNT)

    result = await sync_starred_repos(test_db, FakeGitHub(stars=[_star(2, "a/remote")], account_id=None))

    assert result.archived == 0
    assert result.pending_local_only == ["a/mine"]


@pytest.mark.parametrize("before", [
    pytest.param("done", id="nothing-was-pending"),
    pytest.param("pending", id="a-list-was-pending"),
])
async def test_a_first_sync_that_fails_after_writing_leaves_no_record_behind(test_db, monkeypatch, before):
    """這一輪的改動寫進去之後、存清單與紀錄之前失敗（資料庫鎖住、app 被關掉）：留下的要是「沒有紀錄」。
    留著上一個帳號的紀錄，換回去時這一輪加進來的會被封存；留著上一個帳號的清單，處理它會把首次同步記成那個帳號做完的"""
    from sqlalchemy.exc import OperationalError

    from services import star_sync

    _tracked(test_db, 1, "a/mine")
    if before == "done":
        _done_for(test_db, ACCOUNT)
    else:
        await sync_starred_repos(test_db, FakeGitHub(stars=[_star(2, "a/remote")]))
        assert get_setting(AppSettingKey.STAR_SYNC_OUTCOME, test_db) is not None, "前提：存著帳號 7 列出的清單"

    def locked(*_args, **_kwargs):
        raise OperationalError("UPDATE app_settings", {}, Exception("database is locked"))
    monkeypatch.setattr(star_sync, "save_star_sync_outcome", locked)
    with pytest.raises(OperationalError):
        await sync_starred_repos(test_db, FakeGitHub(stars=[_star(1, "a/mine"), _star(3, "b/theirs")], account_id=8))
    monkeypatch.undo()

    assert _tracked_names(test_db) >= {"b/theirs"}, "前提：帳號 8 的 star 已經寫進本機"
    for key in (AppSettingKey.STAR_SYNC_BASELINE_ACCOUNT, AppSettingKey.LAST_STAR_SYNC_AT,
                AppSettingKey.STAR_SYNC_OUTCOME):
        assert get_setting(key, test_db) is None, key
    result = await sync_starred_repos(test_db, FakeGitHub(stars=[_star(1, "a/mine")]))
    assert result.archived == 0
    assert "b/theirs" in result.pending_local_only


async def test_a_list_without_its_account_never_finishes_the_first_sync(test_db):
    """清單沒帶帳號時一律當成首次同步：就算上一輪沒有待決的，這一輪也只列出來、不封存"""
    _tracked(test_db, 1, "a/both")
    await sync_starred_repos(test_db, FakeGitHub(stars=[_star(1, "a/both")], account_id=None))
    assert get_setting(AppSettingKey.STAR_SYNC_BASELINE_ACCOUNT, test_db) is None

    result = await sync_starred_repos(test_db, FakeGitHub(stars=[_star(2, "a/remote")], account_id=None))

    assert result.archived == 0
    assert result.pending_local_only == ["a/both"]


async def test_a_truncated_sync_of_the_same_account_keeps_its_first_sync_done(test_db):
    """做完首次同步之後被截斷（加星數超過上限）：這一輪不移除，但首次同步照樣算做完，之後沒被截斷的同步照常封存"""
    _tracked(test_db, 1, "a/unstarred")
    _done_for(test_db, ACCOUNT)
    await sync_starred_repos(test_db, FakeGitHub(stars=[_star(2, "a/remote")], truncated=True))

    result = await sync_starred_repos(test_db, FakeGitHub(stars=[_star(2, "a/remote")]))

    assert result.archived == 1
    assert _archived(test_db, "a/unstarred")


class TestATruncatedFirstSync:
    async def test_shows_when_it_ran_but_is_not_done(self, test_db):
        """一直超過上限的人：設定頁照樣看得到上次同步時間，首次同步卻還沒做完"""
        _tracked(test_db, 1, "a/local-only")

        result = await sync_starred_repos(test_db, FakeGitHub(stars=[_star(2, "a/remote")], truncated=True))

        assert result.added == 1
        assert get_setting(AppSettingKey.LAST_STAR_SYNC_AT, test_db) is not None
        assert get_setting(AppSettingKey.STAR_SYNC_BASELINE_ACCOUNT, test_db) is None
        assert not _archived(test_db, "a/local-only")

    async def test_lists_the_local_only_ones_once_a_sync_is_not_truncated(self, test_db):
        _tracked(test_db, 1, "a/local-only")
        await sync_starred_repos(test_db, FakeGitHub(stars=[_star(2, "a/remote")], truncated=True))

        result = await sync_starred_repos(test_db, FakeGitHub(stars=[_star(2, "a/remote")]))

        assert result.archived == 0
        assert result.pending_local_only == ["a/local-only"]
        assert not _archived(test_db, "a/local-only")


class TestHandlingTheWholeListFinishesTheFirstSyncForThatAccount:
    @pytest.fixture(autouse=True)
    def _fresh_rate_limits(self):
        """同步端點每分鐘限 4 次，計數跨測試累計：每條測試從頭算"""
        from middleware.rate_limit import limiter

        limiter.reset()

    def test_that_accounts_later_syncs_archive_what_it_unstarred(self, client, test_db):
        from tests.test_star_sync_outcome import _resolve, _sync_via_settings_page

        _tracked(test_db, 1, "a/mine")
        _done_for(test_db, ACCOUNT)
        _sync_via_settings_page(client, FakeGitHub(stars=[_star(2, "b/theirs")], account_id=8))
        _resolve(client, FakeGitHub(), "archive", ["a/mine"])

        later = _sync_via_settings_page(client, FakeGitHub(stars=[_star(3, "b/new")], account_id=8))

        assert later["archived"] == 1
        assert _archived(test_db, "b/theirs")
        assert get_setting(AppSettingKey.STAR_SYNC_BASELINE_ACCOUNT, test_db) == "8"

    @pytest.mark.parametrize("stored", [
        pytest.param('{"pending_local_only": ["a/mine"]}', id="listed-before-accounts-were-recorded"),
        pytest.param('{"pending_local_only": ["a/mine"], "account_id": true}', id="account-not-a-number"),
    ])
    def test_a_list_without_its_account_does_not_record_one(self, client, test_db, stored):
        """不知道清單是哪個帳號列的：上次同步時間照記（畫面靠它說做完了），帳號不記，下一輪照首次同步處理"""
        from tests.test_star_sync_outcome import _resolve

        _tracked(test_db, 1, "a/mine")
        set_setting(AppSettingKey.STAR_SYNC_OUTCOME, stored, test_db)

        _resolve(client, FakeGitHub(), "archive", ["a/mine"])

        assert get_setting(AppSettingKey.LAST_STAR_SYNC_AT, test_db) is not None
        assert get_setting(AppSettingKey.STAR_SYNC_BASELINE_ACCOUNT, test_db) is None
