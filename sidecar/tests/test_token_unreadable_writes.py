"""讀不到 Keyring 時，要寫 GitHub 的操作怎麼做（見 star_sync.ensure_github_writable）。

沒有 token 時加入與取消追蹤只改本機，理由是同步在沒有 token 時不跑、日後連結那次是首次同步（不自動封存）。
讀不到 Keyring 時不一定是沒連結：帳號還連著的話，讀到之後的同步會把這段期間只在本機取消追蹤的復原，
不是首次同步時還會把只在本機加入的封存。所以可能還連著時先重讀一次 Keyring，還是讀不到就不做；
看得出沒連結（從沒連結過、中斷連結之後）時跟沒連結一樣只改本機。

每種狀態都照它實際的來路做出來：走得了真的流程的就走（跑同步、重置資料、中斷連結），連結與 v1.1.1 留下的照那條路
實際寫進資料庫的紀錄手寫（連結要走 Device Flow；v1.1.1 的程式不在這裡）。各條路留下的紀錄不一樣，憑想像組出來的
可能根本不會出現，也可能漏掉真的會出現的。
"""
from unittest.mock import patch

import pytest

from db.models import AppSettingKey, Repo
from db.soft_delete import include_archived
from services.github import GitHubService
from services.settings import TokenUnreadableError, get_setting, set_setting
from services.star_sync import read_star_sync_outcome, sync_starred_repos
from tests.test_star_sync_service import FakeGitHub, _star, _tracked
from utils.time import utc_now


@pytest.fixture(autouse=True)
def _fresh_rate_limits():
    """同步端點每分鐘限 4 次，計數跨測試累計：每條測試從頭算"""
    from middleware.rate_limit import limiter

    limiter.reset()


async def _sync_once(db, state: str = "first sync done") -> None:
    """本機追蹤 a/one（GitHub 上有 star），帶 token 真的同步一次，留下那個狀態的紀錄"""
    _tracked(db, 1, "a/one")
    if state == "pending list":
        # 只在本機的：首次同步列進待決清單，等使用者決定
        _tracked(db, 9, "x/local")
    result = await sync_starred_repos(db, FakeGitHub(stars=[_star(1, "a/one")], truncated=state == "truncated"))
    assert result.skipped_reason is None
    baseline = get_setting(AppSettingKey.STAR_SYNC_BASELINE_ACCOUNT, db)
    if state == "first sync done":
        assert baseline == "7"
    else:
        # 待決清單還沒處理、清單被截斷：都不記基準帳號，帳號卻還連著
        assert baseline is None
    assert read_star_sync_outcome(db).pending_local_only == (["x/local"] if state == "pending list" else [])


def _connected_as_octo() -> None:
    """連結完成時寫進資料庫的只有 username（poll_for_token 先清同步紀錄、把 token 存進 Keyring，再存 username）"""
    set_setting(AppSettingKey.GITHUB_USERNAME, "octo")


async def _make_state(db, client, state: str) -> None:
    """把本機做成 state 那個樣子：本機都追蹤著 a/one"""
    if state in ("first sync done", "pending list", "truncated"):
        _connected_as_octo()
        await _sync_once(db, state)
    elif state == "pending list, username never fetched":
        # 連結時沒抓到 username（_get_username 回空就不存），首次同步又留下待決清單：只有同步結果
        await _sync_once(db, "pending list")
        assert get_setting(AppSettingKey.LAST_STAR_SYNC_AT, db) is None
    elif state == "connected, not synced yet":
        _connected_as_octo()
        _tracked(db, 1, "a/one")
    elif state == "after resetting data":
        # 重置只清同步結果：基準帳號與上次同步時間留著，下一輪同步不是首次同步
        _connected_as_octo()
        await _sync_once(db)
        assert client.post("/api/settings/reset-data", json={"confirm": "RESET"}).status_code == 200
        assert get_setting(AppSettingKey.STAR_SYNC_OUTCOME, db) is None
        _tracked(db, 1, "a/one")
    elif state == "upgraded from 1.1.1":
        # v1.1.1 只記 username 與上次同步時間，沒有同步結果與基準帳號
        _connected_as_octo()
        set_setting(AppSettingKey.LAST_STAR_SYNC_AT, "2026-08-01T00:00:00Z", db)
        _tracked(db, 1, "a/one")
    elif state == "only a last sync time from 1.1.1":
        # 1.1.1 連結時沒抓到 username，或在 1.1.1 中斷連結（那時不清上次同步時間）：分不出來，當成可能還連著
        set_setting(AppSettingKey.LAST_STAR_SYNC_AT, "2026-08-01T00:00:00Z", db)
        _tracked(db, 1, "a/one")
    elif state == "never connected":
        _tracked(db, 1, "a/one")
    elif state == "after disconnecting":
        _connected_as_octo()
        await _sync_once(db)
        assert client.post("/api/github-auth/disconnect").status_code == 200
    elif state == "archived the old pending list after disconnecting":
        # 斷開之後畫面上還留著舊的待決清單，按了封存：不能因此變成「同步過」
        _connected_as_octo()
        await _sync_once(db, "pending list")
        assert client.post("/api/github-auth/disconnect").status_code == 200
        response = client.post("/api/repos/sync/resolve", json={"action": "archive", "full_names": ["x/local"]})
        assert response.status_code == 200
        assert get_setting(AppSettingKey.STAR_SYNC_OUTCOME, db) is None
    else:
        raise AssertionError(state)


# 讀不到時可能還連著：先重讀，還是讀不到就不做
MAY_BE_CONNECTED = ["first sync done", "pending list", "truncated", "pending list, username never fetched",
                    "connected, not synced yet",
                    "after resetting data", "upgraded from 1.1.1", "only a last sync time from 1.1.1"]
# 看得出沒連結：跟沒連結一樣只改本機
NOT_CONNECTED = ["never connected", "after disconnecting", "archived the old pending list after disconnecting"]


@pytest.fixture
async def synced_before(test_db, client):
    """做完過首次同步、沒有待決清單"""
    await _make_state(test_db, client, "first sync done")


@pytest.fixture(params=MAY_BE_CONNECTED)
async def may_be_connected(request, test_db, client):
    await _make_state(test_db, client, request.param)


@pytest.fixture(params=NOT_CONNECTED)
async def not_connected(request, test_db, client):
    await _make_state(test_db, client, request.param)


@pytest.fixture
async def pending_list(test_db, client):
    await _make_state(test_db, client, "pending list")


def _repo(db, full_name: str) -> Repo:
    repo: Repo = include_archived(db.query(Repo)).filter(Repo.full_name == full_name).one()
    return repo


@pytest.fixture
def keyring():
    """重讀 Keyring 時拿到什麼。預設還是讀不到；測試可以改成解鎖之後的樣子"""
    with patch("services.github.resolve_github_token",
               side_effect=TokenUnreadableError("keyring locked")) as resolve:
        yield resolve


def _unlocked(keyring) -> None:
    """解鎖了、但裡面沒有 token：重讀之後不帶 token，寫入只改本機，不會打到 GitHub"""
    keyring.side_effect = None
    keyring.return_value = None


def _unreadable() -> GitHubService:
    return GitHubService(token=None, keyring_unreadable=True)


def _refused(response) -> bool:
    return bool(response.status_code == 503 and response.json()["code"] == "TOKEN_UNREADABLE")


def test_adding_is_refused(client, test_db, may_be_connected, keyring):
    before = test_db.query(Repo).count()

    with patch("routers.repos.get_github_service", return_value=_unreadable()):
        response = client.post("/api/repos", json={"owner": "c", "name": "three"})

    assert _refused(response)
    assert test_db.query(Repo).count() == before
    keyring.assert_called_once()


def test_adding_a_batch_is_refused(client, test_db, synced_before, keyring):
    with patch("routers.repos.get_github_service", return_value=_unreadable()):
        response = client.post("/api/repos/batch", json={"repos": [{"owner": "c", "name": "three"}]})

    assert _refused(response)
    assert test_db.query(Repo).count() == 1


def test_stopping_tracking_is_refused(client, test_db, may_be_connected, keyring):
    """只改本機的話，讀到之後的同步看到 GitHub 上還有 star，就把它復原（首次同步也一樣）"""
    repo = _repo(test_db, "a/one")

    with patch("routers.repos.get_github_service", return_value=_unreadable()):
        response = client.post(f"/api/repos/{repo.id}/unstar")

    assert _refused(response)
    test_db.refresh(repo)
    assert repo.unstarred_at is None


def test_restoring_is_refused(client, test_db, synced_before, keyring):
    repo = _repo(test_db, "a/one")
    repo.unstarred_at = utc_now()
    test_db.commit()

    with patch("routers.repos.get_github_service", return_value=_unreadable()):
        response = client.post(f"/api/repos/{repo.id}/restar")

    assert _refused(response)
    test_db.refresh(repo)
    assert repo.unstarred_at is not None


def test_starring_the_pending_list_is_refused(client, pending_list, keyring):
    """待決清單還在時沒有同步基準帳號，帳號卻連著：說讀不到，不說要先連結"""
    with patch("routers.repos.get_github_service", return_value=_unreadable()):
        response = client.post("/api/repos/sync/resolve", json={"action": "star", "full_names": ["x/local"]})

    assert _refused(response)
    keyring.assert_called_once()


def test_archiving_the_pending_list_goes_ahead(client, test_db, pending_list, keyring):
    """封存只改本機、不寫 GitHub"""
    with patch("routers.repos.get_github_service", return_value=_unreadable()):
        response = client.post("/api/repos/sync/resolve", json={"action": "archive", "full_names": ["x/local"]})

    assert response.status_code == 200
    repo = _repo(test_db, "x/local")
    test_db.refresh(repo)
    assert repo.unstarred_at is not None


def test_adding_one_already_tracked_says_so(client, synced_before, keyring):
    """已經在追蹤清單：不用寫 GitHub，照常說已經在追蹤"""
    with patch("routers.repos.get_github_service", return_value=_unreadable()):
        response = client.post("/api/repos", json={"owner": "a", "name": "one"})

    assert response.status_code == 400
    assert response.json()["code"] == "ALREADY_TRACKED"


def test_a_batch_of_already_tracked_ones_is_skipped(client, synced_before, keyring):
    with patch("routers.repos.get_github_service", return_value=_unreadable()):
        response = client.post("/api/repos/batch", json={"repos": [{"owner": "a", "name": "one"}]})

    assert response.status_code == 200
    assert response.json()["data"]["skipped"] == 1


def test_a_write_after_unlocking_reads_the_keyring_again(client, test_db, synced_before, keyring):
    """解鎖或允許存取之後再按：重讀一次 Keyring，讀得到就照常做"""
    repo = _repo(test_db, "a/one")
    _unlocked(keyring)

    with patch("routers.repos.get_github_service", return_value=_unreadable()):
        response = client.post(f"/api/repos/{repo.id}/unstar")

    assert response.status_code == 200
    test_db.refresh(repo)
    assert repo.unstarred_at is not None


def test_without_a_connection_stopping_tracking_stays_local(client, test_db, not_connected, keyring):
    """看得出沒連結（從沒連結過，或中斷連結之後）：跟沒連結一樣只改本機。
    不重讀 Keyring：讀得到也是一樣的結果，每讀一次都可能跳一次授權視窗"""
    repo = _repo(test_db, "a/one")
    keyring.reset_mock()

    with patch("routers.repos.get_github_service", return_value=_unreadable()):
        response = client.post(f"/api/repos/{repo.id}/unstar")

    assert response.status_code == 200
    test_db.refresh(repo)
    assert repo.unstarred_at is not None
    keyring.assert_not_called()


def test_backfill_says_the_token_is_unreadable(client, test_db, keyring):
    """回填要登入後的請求：讀不到時說讀不到，不說要先連結（做完過首次同步沒有都一樣）"""
    repo = _tracked(test_db, 1, "a/one")

    with patch("routers.star_history.get_github_service", return_value=_unreadable()):
        response = client.post(f"/api/star-history/{repo.id}/backfill")

    assert _refused(response)


def test_backfill_after_unlocking_reads_the_keyring_again(client, test_db, keyring):
    repo = _tracked(test_db, 1, "a/one")
    _unlocked(keyring)

    with patch("routers.star_history.get_github_service", return_value=_unreadable()):
        response = client.post(f"/api/star-history/{repo.id}/backfill")

    assert response.status_code == 200
    assert response.json()["data"]["code"] == "GITHUB_NOT_CONNECTED"


@pytest.mark.asyncio
async def test_sync_says_the_token_is_unreadable(test_db, keyring):
    """背景的同步不重讀 Keyring：每一輪都可能跳一次授權視窗"""
    result = await sync_starred_repos(test_db, _unreadable())

    assert result.skipped_reason == "token_unreadable"
    keyring.assert_not_called()


@pytest.mark.parametrize("unlocked, reason", [(False, "token_unreadable"), (True, "no_token")])
def test_syncing_from_settings_reads_the_keyring_again(client, keyring, unlocked, reason):
    """設定頁按同步是使用者按的：先重讀一次，解鎖之後按就不再說讀不到"""
    if unlocked:
        _unlocked(keyring)

    with patch("routers.repos.get_github_service", return_value=_unreadable()):
        response = client.post("/api/repos/sync")

    assert response.json()["data"]["skipped_reason"] == reason
    keyring.assert_called_once()


def test_without_a_stored_token_stopping_tracking_stays_local(client, test_db, synced_before):
    """對照：讀得到、只是沒存 token（沒連結）時照舊只改本機"""
    repo = _repo(test_db, "a/one")

    with patch("routers.repos.get_github_service", return_value=GitHubService(token=None)):
        response = client.post(f"/api/repos/{repo.id}/unstar")

    assert response.status_code == 200
    test_db.refresh(repo)
    assert repo.unstarred_at is not None


@pytest.mark.asyncio
async def test_without_a_stored_token_sync_says_to_connect(test_db):
    result = await sync_starred_repos(test_db, GitHubService(token=None))

    assert result.skipped_reason == "no_token"


def test_a_disconnect_the_keychain_refused_leaves_the_account_possibly_connected(client, test_db, synced_before,
                                                                                    keyring):
    """中斷連結時 Keyring 不讓刪（照 keyring 25.7.0 的 macOS backend：刪除被拒絕丟 PasswordDeleteError，再讀還讀得到）：
    說沒有斷開，紀錄都留著。之後讀不到的期間取消追蹤照樣先重讀、還是讀不到就不做；斷開時清掉紀錄的話會只改本機，
    讀得到之後同步把它復原"""
    from keyring.errors import PasswordDeleteError

    kept = {key: get_setting(key, test_db) for key in (AppSettingKey.GITHUB_USERNAME, AppSettingKey.LAST_STAR_SYNC_AT,
                                                       AppSettingKey.STAR_SYNC_OUTCOME,
                                                       AppSettingKey.STAR_SYNC_BASELINE_ACCOUNT)}
    assert all(value is not None for value in kept.values())

    with patch("services.settings.keyring") as stored:
        stored.delete_password.side_effect = PasswordDeleteError(
            "Can't delete password in keychain: (-128, 'Keychain Access Denied')")
        stored.get_password.return_value = "ghp_kept"
        response = client.post("/api/github-auth/disconnect")

    assert response.status_code == 503
    assert response.json()["code"] == "TOKEN_NOT_DELETED"
    test_db.expire_all()
    assert {key: get_setting(key, test_db) for key in kept} == kept

    repo = _repo(test_db, "a/one")
    keyring.reset_mock()
    with patch("routers.repos.get_github_service", return_value=_unreadable()):
        response = client.post(f"/api/repos/{repo.id}/unstar")

    assert _refused(response)
    keyring.assert_called_once()
    test_db.refresh(repo)
    assert repo.unstarred_at is None


def test_a_computer_with_no_credential_store_is_not_connected(client, test_db, no_credential_store):
    """沒有任何密碼儲存的電腦，用環境變數的 token 連過（連線檢查補存了 username、同步存了同步結果），之後拿掉環境變數：
    token 從來存不進去，是沒連結、不是讀不到。設定卡說未連線，取消追蹤跟沒連結一樣只改本機（同 v1.1.1）。
    走真的 get_github_service → resolve_github_token → get_setting，不 patch"""
    from services.github import reset_github_service

    _connected_as_octo()
    _tracked(test_db, 1, "a/one")
    set_setting(AppSettingKey.STAR_SYNC_OUTCOME, "{}", test_db)
    repo = _repo(test_db, "a/one")

    reset_github_service()
    try:
        status = client.get("/api/github-auth/status")
        response = client.post(f"/api/repos/{repo.id}/unstar")
    finally:
        reset_github_service()

    assert status.status_code == 200
    assert status.json()["data"]["connected"] is False
    assert response.status_code == 200
    test_db.refresh(repo)
    assert repo.unstarred_at is not None
