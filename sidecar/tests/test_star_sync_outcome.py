"""星標同步的結果清單存在後端，設定頁從同步狀態讀。

- 首次同步的待決清單（app 裡有、GitHub 上沒有 star）與名稱被擋住沒加入的清單，只活在手動同步那次的回應裡的話：
  背景同步列出的沒有地方看，按了同步還沒回來就離開設定頁，清單也就不見了。
- 首次同步要等使用者處理完待決清單才算完成。只憑「手動同步跑完」就算完成的話，清單沒看到就離開，
  下一輪同步會把它們當成「在 GitHub 上取消了」整批封存。
"""

from datetime import datetime
from unittest.mock import patch

import httpx
import pytest

from db.models import AppSettingKey, Repo
from services.github import GitHubAPIError, GitHubRateLimitError
from services.settings import get_setting, set_setting
from services.star_sync import sync_starred_repos
from tests.test_star_sync_service import FakeGitHub, _not_first_sync, _star, _tracked


@pytest.fixture(autouse=True)
def _fresh_rate_limits():
    """同步端點每分鐘限 4 次，計數跨測試累計：每條測試從頭算"""
    from middleware.rate_limit import limiter

    limiter.reset()


def _status(client) -> dict:
    response = client.get("/api/repos/sync/status")
    assert response.status_code == 200
    data: dict = response.json()["data"]
    return data


def _lock_released(db) -> bool:
    return not get_setting(AppSettingKey.STAR_SYNC_RUNNING, db)


def _sync_via_settings_page(client, github: FakeGitHub) -> dict:
    with patch("routers.repos.get_github_service", return_value=github):
        response = client.post("/api/repos/sync")
    assert response.status_code == 200
    data: dict = response.json()["data"]
    return data


def _resolve(client, github: FakeGitHub, action: str, full_names: list[str]) -> None:
    with patch("routers.repos.get_github_service", return_value=github):
        response = client.post("/api/repos/sync/resolve", json={"action": action, "full_names": full_names})
    assert response.status_code == 200


async def test_a_background_first_sync_shows_its_pending_list_on_the_settings_page(client, test_db):
    _tracked(test_db, 1, "a/local-only")

    await sync_starred_repos(test_db, FakeGitHub(stars=[_star(2, "a/remote")]))

    status = _status(client)
    assert status["pending_local_only"] == ["a/local-only"]
    assert status["last_sync_at"] is None


def test_a_manual_first_sync_is_not_done_until_the_pending_list_is_handled(client, test_db):
    _tracked(test_db, 1, "a/local-only")
    github = FakeGitHub(stars=[_star(2, "a/remote")])

    first = _sync_via_settings_page(client, github)
    again = _sync_via_settings_page(client, github)

    assert first["pending_local_only"] == ["a/local-only"]
    # 清單還沒處理：不算完成，第二次同步也不封存
    assert again["archived"] == 0
    assert _status(client)["last_sync_at"] is None
    row = test_db.query(Repo).filter(Repo.full_name == "a/local-only").one()
    assert row.unstarred_at is None

    _resolve(client, github, "archive", ["a/local-only"])

    status = _status(client)
    assert status["pending_local_only"] == []
    assert status["last_sync_at"] is not None


def test_handling_part_of_the_list_keeps_the_rest_pending(client, test_db):
    _tracked(test_db, 1, "a/one")
    _tracked(test_db, 2, "a/two")
    github = FakeGitHub(stars=[_star(3, "a/remote")])
    _sync_via_settings_page(client, github)

    _resolve(client, github, "archive", ["a/one"])

    status = _status(client)
    assert status["pending_local_only"] == ["a/two"]
    assert status["last_sync_at"] is None


async def test_names_held_in_a_background_sync_show_on_the_settings_page(client, test_db):
    """GitHub 上新加星、名稱被本機另一列佔著而沒加入的：背景同步不能只寫 log，設定頁要看得到"""
    from services.github import GitHubRateLimitError

    test_db.add(Repo(owner="a", name="one", full_name="a/one", url="https://github.com/a/one",
                     github_id=5, unstarred_at=datetime(2026, 1, 1)))
    test_db.commit()
    _not_first_sync(test_db)
    gh = FakeGitHub(stars=[_star(2, "a/one")], current_names={5: GitHubRateLimitError("limited", status_code=429)})

    await sync_starred_repos(test_db, gh)

    assert _status(client)["name_held"] == ["a/one"]


def test_handling_the_pending_list_keeps_the_held_names(client, test_db):
    """處理完待決清單，名稱被擋的清單照樣留著，不跟著待決清單一起清掉"""
    from services.github import GitHubRateLimitError

    _tracked(test_db, 1, "a/local-only")
    test_db.add(Repo(owner="a", name="old", full_name="a/old", url="https://github.com/a/old",
                     github_id=5, unstarred_at=datetime(2026, 1, 1)))
    test_db.commit()
    github = FakeGitHub(stars=[_star(2, "a/old")], current_names={5: GitHubRateLimitError("limited", status_code=429)})
    _sync_via_settings_page(client, github)

    _resolve(client, github, "archive", ["a/local-only"])

    status = _status(client)
    assert status["pending_local_only"] == []
    assert status["name_held"] == ["a/old"]


def test_resetting_the_data_drops_the_stored_lists(client, test_db):
    """重設資料刪掉所有 repo、保留設定：清單講的是已經刪掉的 repo"""
    _tracked(test_db, 1, "a/local-only")
    _sync_via_settings_page(client, FakeGitHub(stars=[_star(2, "a/remote")]))

    response = client.post("/api/settings/reset-data", json={"confirm": "RESET"})

    assert response.status_code == 200
    assert _status(client)["pending_local_only"] == []


@pytest.mark.parametrize(
    ("stored", "pending"),
    [
        pytest.param("not json", [], id="not-json"),
        pytest.param('["a list"]', [], id="not-an-object"),
        pytest.param('{"pending_local_only": "not a list"}', [], id="not-a-list"),
        pytest.param('{"pending_local_only": [1, "a/ok", null]}', ["a/ok"], id="only-the-names"),
    ],
)
def test_an_unreadable_stored_outcome_reads_as_empty(client, test_db, stored, pending):
    """讀不懂的部分當成沒有，同步狀態照樣讀得到（處理待決清單的端點也讀它：空的就不記首次同步完成）"""
    set_setting(AppSettingKey.STAR_SYNC_OUTCOME, stored, test_db)

    status = _status(client)

    assert status["pending_local_only"] == pending
    assert status["name_held"] == []
    assert status["name_held_by_deleted"] == []
    assert get_setting(AppSettingKey.STAR_SYNC_OUTCOME, test_db) == stored


@pytest.mark.parametrize(
    "stored",
    [
        pytest.param(None, id="nothing-stored"),  # 剛連結／斷開／401 清掉，或從沒同步過
        pytest.param("not json", id="unreadable"),
    ],
)
def test_handling_a_list_the_backend_does_not_have_does_not_finish_the_first_sync(client, test_db, stored):
    """畫面上留著的舊清單（例如在同一頁重新連結了另一個帳號）被按下去：後端沒有存待決清單（或讀不懂），
    不能因此記上次同步時間——新帳號還沒同步過"""
    _tracked(test_db, 1, "a/one")
    if stored is not None:
        set_setting(AppSettingKey.STAR_SYNC_OUTCOME, stored, test_db)

    _resolve(client, FakeGitHub(), "archive", ["a/one"])

    assert _status(client)["last_sync_at"] is None


def test_a_name_that_is_not_found_stays_pending_until_the_next_sync(client, test_db):
    """清單列出之後那一列被抓取改了名：用舊名找不到、什麼都沒做，不能當成處理過。下一輪同步用新名稱重新列出"""
    repo = _tracked(test_db, 1, "a/one")
    github = FakeGitHub(stars=[_star(3, "a/remote")])
    _sync_via_settings_page(client, github)
    repo.full_name, repo.name = "a/one-renamed", "one-renamed"
    test_db.commit()

    _resolve(client, github, "archive", ["a/one"])

    status = _status(client)
    assert status["pending_local_only"] == ["a/one"]
    assert status["last_sync_at"] is None
    assert _sync_via_settings_page(client, github)["pending_local_only"] == ["a/one-renamed"]


def test_starring_the_whole_list_finishes_the_first_sync(client, test_db):
    from tests.test_star_push import FakeGitHub as StarringGitHub

    _tracked(test_db, 1, "a/one")
    _sync_via_settings_page(client, FakeGitHub(stars=[_star(3, "a/remote")]))
    starring = StarringGitHub()

    _resolve(client, starring, "star", ["a/one"])  # type: ignore[arg-type]

    assert starring.starred == [("a", "one")]
    status = _status(client)
    assert status["pending_local_only"] == []
    assert status["last_sync_at"] is not None


@pytest.mark.parametrize(
    "skipping",
    [
        pytest.param(FakeGitHub(error=RuntimeError("network down")), id="fetch-failed"),
        pytest.param(FakeGitHub(stars=[]), id="empty-response"),
    ],
)
async def test_a_skipped_sync_keeps_the_stored_lists(client, test_db, skipping):
    """這一輪沒比對（取得失敗、回傳 0 筆）：上一次的清單照樣有效，不能被清掉"""
    _tracked(test_db, 1, "a/one")
    await sync_starred_repos(test_db, FakeGitHub(stars=[_star(3, "a/remote")]))

    result = await sync_starred_repos(test_db, skipping)

    assert result.skipped_reason is not None
    assert _status(client)["pending_local_only"] == ["a/one"]


async def test_a_sync_that_lost_a_race_keeps_the_stored_lists(client, test_db, monkeypatch):
    """同步途中別處先加入了同一個 repo、撞唯一鍵而放棄的這一輪：什麼都不寫，清單維持上一輪存的"""
    from tests.test_star_sync_service import _commit_raises_after_fetch

    set_setting(AppSettingKey.STAR_SYNC_OUTCOME, '{"pending_local_only": ["a/winner"]}', test_db)
    gh = FakeGitHub(stars=[_star(9, "a/new")])
    _commit_raises_after_fetch(test_db, gh, monkeypatch)

    result = await sync_starred_repos(test_db, gh)

    assert result.skipped_reason == "race_lost"
    assert get_setting(AppSettingKey.STAR_SYNC_OUTCOME, test_db) == '{"pending_local_only": ["a/winner"]}'


def _resolve_response(client, github, action: str, full_names: list[str]):
    with patch("routers.repos.get_github_service", return_value=github):
        return client.post("/api/repos/sync/resolve", json={"action": action, "full_names": full_names})


def test_starring_without_a_github_connection_is_refused(client, test_db):
    """沒有 token 時加不了 star：照樣當成處理過的話，首次同步記成完成，下一輪反而把它們封存（跟使用者選的相反）。
    清單存在後端、跨重啟都在，這次啟動拿不到 token（例如沒帶到環境變數）時就碰得到"""
    from tests.test_star_push import FakeGitHub as StarringGitHub

    _tracked(test_db, 1, "a/one")
    _sync_via_settings_page(client, FakeGitHub(stars=[_star(3, "a/remote")]))
    not_connected = StarringGitHub()
    not_connected.can_write = False

    response = _resolve_response(client, not_connected, "star", ["a/one"])

    assert response.status_code == 409
    assert response.json()["code"] == "GITHUB_NOT_CONNECTED"
    assert not_connected.starred == []
    status = _status(client)
    assert status["pending_local_only"] == ["a/one"]
    assert status["last_sync_at"] is None


def test_a_repo_gone_from_github_does_not_block_starring_the_rest(client, test_db):
    """GitHub 上已經刪掉的 repo 本來就會落在「app 裡有、GitHub 上沒有 star」的清單裡：整批加星不能因為它一筆 404 就全部失敗、
    清單永遠處理不完。它留在清單（只能封存），其他照樣加上去，回應說是哪幾個"""
    from tests.test_star_push import FakeGitHub as StarringGitHub

    _tracked(test_db, 1, "a/one")
    _tracked(test_db, 7, "a/gone")  # GitHub 上用 id 7 查不到
    _sync_via_settings_page(client, FakeGitHub(stars=[_star(3, "a/remote")]))
    starring = StarringGitHub()

    response = _resolve_response(client, starring, "star", ["a/one", "a/gone"])

    assert response.status_code == 200
    data = response.json()["data"]
    assert data["handled"] == 1
    assert data["not_on_github"] == ["a/gone"]
    assert starring.starred == [("a", "one")]
    status = _status(client)
    assert status["pending_local_only"] == ["a/gone"]
    assert status["last_sync_at"] is None


def test_names_not_found_locally_are_reported(client, test_db):
    """列出之後被改名的：回應說是哪幾個，畫面才說得出它們改了名、要按「立即同步」重新列出，不是按了沒反應"""
    repo = _tracked(test_db, 1, "a/one")
    github = FakeGitHub(stars=[_star(3, "a/remote")])
    _sync_via_settings_page(client, github)
    repo.full_name, repo.name = "a/one-renamed", "one-renamed"
    test_db.commit()

    data = _resolve_response(client, github, "archive", ["a/one"]).json()["data"]

    assert data["handled"] == 0
    assert data["not_found"] == ["a/one"]


def test_handling_the_list_while_a_sync_runs_is_refused(client, test_db):
    """同步拿到 starred 之後、讀「是不是首次同步」之前，處理清單先記成完成的話，這輪同步會把剛加星的封存（跟使用者選的相反）：
    處理清單跟同步拿同一把鎖。背景收集器是另一個行程，畫面停用按鈕擋不到它"""
    from utils.time import utc_now

    _tracked(test_db, 1, "a/one")
    _sync_via_settings_page(client, FakeGitHub(stars=[_star(3, "a/remote")]))
    running_since = utc_now().isoformat()
    set_setting(AppSettingKey.STAR_SYNC_RUNNING, running_since, test_db)

    response = _resolve_response(client, FakeGitHub(), "archive", ["a/one"])

    assert response.status_code == 409
    assert response.json()["code"] == "STAR_SYNC_RUNNING"
    # 被拒絕的不能放鎖：那是正在跑的同步的
    assert get_setting(AppSettingKey.STAR_SYNC_RUNNING, test_db) == running_since
    row = test_db.query(Repo).filter(Repo.full_name == "a/one").one()
    assert row.unstarred_at is None
    assert _status(client)["pending_local_only"] == ["a/one"]


def test_a_resolve_request_fits_in_the_sync_lock():
    """處理清單時拿著同步的鎖，鎖 STALE_LOCK_MINUTES 就算過期：一個請求做太久、鎖被接手時本機什麼都不寫、回 409
    （見 test_handling_that_outlived_its_lock_writes_nothing_and_leaves_the_next_holder_alone）。

    加星一筆最多兩次 GitHub 請求：用 github_id 問現在的名稱、加星。寫入間隔從上一筆寫入結束算起，問名稱那次跟它重疊，
    所以一筆約是「寫入間隔＋一次請求」。這裡假設網路慢時一次請求 1 秒，滿額的一批要在鎖期限的一半之內做完。
    沒涵蓋：請求平均超過約 2 秒（每筆 4 秒時 150 筆正好用完整個期限）、同一個行程裡其他加星流程跟它搶寫入間隔、
    SQLite 等鎖（每次 commit 最多 30 秒）、中途系統睡眠（鎖用牆上時間算，睡著時照樣過期）。
    """
    from services.github import STAR_WRITE_MIN_INTERVAL_SECONDS
    from services.star_sync import RESOLVE_MAX_NAMES_PER_REQUEST, STALE_LOCK_MINUTES

    assumed_seconds_per_item = STAR_WRITE_MIN_INTERVAL_SECONDS + 1.0
    assert RESOLVE_MAX_NAMES_PER_REQUEST * assumed_seconds_per_item <= STALE_LOCK_MINUTES * 60 / 2


def test_a_longer_list_in_one_request_is_refused(client, test_db):
    """一個請求超過上限就整個拒絕、什麼都不動（鎖也沒留著）：長清單由前端分批送"""
    from services.star_sync import RESOLVE_MAX_NAMES_PER_REQUEST

    _tracked(test_db, 1, "a/one")
    _sync_via_settings_page(client, FakeGitHub(stars=[_star(3, "a/remote")]))

    too_many = ["a/one"] + [f"o/r{i}" for i in range(RESOLVE_MAX_NAMES_PER_REQUEST)]
    response = _resolve_response(client, FakeGitHub(), "archive", too_many)

    assert response.status_code == 422
    row = test_db.query(Repo).filter(Repo.full_name == "a/one").one()
    assert row.unstarred_at is None
    status = _status(client)
    assert status["pending_local_only"] == ["a/one"]
    assert _lock_released(test_db)
    # 剛好上限是收的
    assert _resolve_response(client, FakeGitHub(), "archive", too_many[:RESOLVE_MAX_NAMES_PER_REQUEST]).status_code == 200


def test_a_sync_started_while_the_list_is_handled_waits_its_turn(client, test_db):
    from tests.test_star_push import FakeGitHub as StarringGitHub

    _tracked(test_db, 1, "a/one")
    _sync_via_settings_page(client, FakeGitHub(stars=[_star(3, "a/remote")]))
    during: list[str | None] = []

    class SyncsWhileStarring(StarringGitHub):
        async def star_repo(self, owner: str, name: str) -> None:
            await super().star_repo(owner, name)
            result = await sync_starred_repos(test_db, FakeGitHub(stars=[_star(3, "a/remote")]))
            during.append(result.skipped_reason)

    _resolve(client, SyncsWhileStarring(), "star", ["a/one"])  # type: ignore[arg-type]

    assert during == ["already_running"]
    status = _status(client)
    assert status["pending_local_only"] == []
    assert _lock_released(test_db)


def test_handling_that_outlived_its_lock_writes_nothing_and_leaves_the_next_holder_alone(client, test_db, test_session_local):
    """處理清單的請求做太久（例如中途系統睡眠）鎖過期、被同步拿走：那輪同步可能在加星做完之前就拿了 starred，
    這時記下首次同步完成的話，它讀到「不是首次同步」，把剛加星的封存。所以什麼都不寫、回 409；
    做完也不能替同步放鎖，放掉的話又有下一個拿得到"""
    from tests.test_star_push import FakeGitHub as StarringGitHub
    from utils.time import utc_now

    _tracked(test_db, 1, "a/one")
    _tracked(test_db, 2, "a/two")
    _sync_via_settings_page(client, FakeGitHub(stars=[_star(3, "a/remote")]))
    taken_over = utc_now().isoformat()

    class LockTakenOverWhileStarring(StarringGitHub):
        async def star_repo(self, owner: str, name: str) -> None:
            await super().star_repo(owner, name)
            # 接手的是另一個連線：用端點的 session（test_db）寫的話，它的 commit 會把做到一半的改名一起寫進去
            with test_session_local() as other:
                set_setting(AppSettingKey.STAR_SYNC_RUNNING, taken_over, other)

    starring = LockTakenOverWhileStarring()
    # a/one 在 GitHub 上已經改名成 a/one-new：加星時這一列會跟著改名，放棄時不能被放鎖的 commit 一起寫進去
    starring.ids = {"a/one-new": 1, "a/two": 2}

    # 兩筆都處理完、清單會清空：沒擋的話就是這一次記下首次同步完成
    response = _resolve_response(client, starring, "star", ["a/one", "a/two"])

    assert response.status_code == 409
    assert response.json()["code"] == "STAR_SYNC_RUNNING"
    assert get_setting(AppSettingKey.STAR_SYNC_RUNNING, test_db) == taken_over
    test_db.expire_all()
    assert test_db.query(Repo).filter(Repo.github_id == 1).one().full_name == "a/one"
    status = _status(client)
    assert status["last_sync_at"] is None
    assert status["pending_local_only"] == ["a/one", "a/two"]
    # 下一個處理清單的請求等那輪同步跑完
    assert _resolve_response(client, FakeGitHub(), "archive", ["a/two"]).status_code == 409


async def test_handling_cancelled_partway_writes_nothing(test_db):
    """處理到一半被取消（例如 uvicorn 被強制結束）：asyncio.CancelledError 不是 Exception 的子類，沒先 rollback 的話，
    放鎖的 commit 會把前面幾筆做到一半的改動（改名、復原）一起寫進去。鎖照樣要放掉"""
    import asyncio
    from routers.repos import ResolvePayload, resolve_local_only
    from db.soft_delete import include_archived
    from tests.test_star_push import FakeGitHub as StarringGitHub
    from utils.time import utc_now

    first = _tracked(test_db, 1, "a/one")
    _tracked(test_db, 2, "a/two")
    await sync_starred_repos(test_db, FakeGitHub(stars=[_star(3, "a/remote")]))
    # 列進清單之後被封存了：加星時會跟著復原（只在記憶體）
    first.unstarred_at = utc_now()
    test_db.commit()

    class CancelledOnTheSecond(StarringGitHub):
        async def star_repo(self, owner: str, name: str) -> None:
            if self.starred:
                raise asyncio.CancelledError()
            await super().star_repo(owner, name)

    starring = CancelledOnTheSecond()
    # a/one 在 GitHub 上已經改名成 a/one-new：加星之後這一列會跟著改名（只在記憶體）
    starring.ids = {"a/one-new": 1, "a/two": 2}

    with patch("routers.repos.get_github_service", return_value=starring), pytest.raises(asyncio.CancelledError):
        await resolve_local_only(ResolvePayload(action="star", full_names=["a/one", "a/two"]), test_db)

    assert starring.starred == [("a", "one-new")], "前提：第一筆做完、第二筆被取消"
    test_db.rollback()
    test_db.expire_all()
    stored = include_archived(test_db.query(Repo)).filter(Repo.github_id == 1).one()
    assert stored.full_name == "a/one"
    assert stored.unstarred_at is not None
    assert not get_setting(AppSettingKey.STAR_SYNC_RUNNING, test_db)


async def test_a_sync_that_outlived_its_lock_writes_nothing_and_leaves_the_next_holder_alone(test_db, caplog):
    """同一把鎖、同一個理由：同步做太久、處理清單的請求接手並記下首次同步完成時，這輪拿到的 starred 是它加星之前的，
    照自己的判斷寫下去會把剛加星的封存。所以什麼都不寫，也不替拿走鎖的人放掉；兩邊重疊過要留下紀錄"""
    import logging

    from db.soft_delete import include_archived
    from utils.time import utc_now

    with caplog.at_level(logging.WARNING, logger="services.star_sync"):
        await sync_starred_repos(test_db, FakeGitHub(stars=[_star(2, "a/remote")]))
    assert "鎖在放掉之前已經不是自己的" not in caplog.text, "鎖是自己的就不說"
    assert get_setting(AppSettingKey.LAST_STAR_SYNC_AT, test_db) is not None

    _tracked(test_db, 5, "a/old")  # GitHub 上改名成 a/renamed：改名在確認鎖之前就 flush 了
    _tracked(test_db, 6, "a/unstarred")  # 不是首次同步，照常會被封存
    taken_over = utc_now().isoformat()

    class LockTakenOverWhileFetching(FakeGitHub):
        async def get_user_starred_with_dates(self):
            fetched = await super().get_user_starred_with_dates()
            set_setting(AppSettingKey.STAR_SYNC_RUNNING, taken_over, test_db)
            return fetched

    with caplog.at_level(logging.WARNING, logger="services.star_sync"):
        result = await sync_starred_repos(test_db, LockTakenOverWhileFetching(
            stars=[_star(2, "a/remote"), _star(5, "a/renamed"), _star(7, "a/new")]))

    assert result.skipped_reason == "already_running"
    assert get_setting(AppSettingKey.STAR_SYNC_RUNNING, test_db) == taken_over
    test_db.expire_all()
    repos = {r.full_name: r for r in include_archived(test_db.query(Repo)).all()}
    assert sorted(repos) == ["a/old", "a/remote", "a/unstarred"]
    assert repos["a/unstarred"].unstarred_at is None
    assert "鎖在放掉之前已經不是自己的" in caplog.text


@pytest.mark.parametrize(("failure", "status_code"), [
    pytest.param(lambda: GitHubRateLimitError("limited", status_code=429), 429, id="rate-limited"),
    pytest.param(lambda: GitHubAPIError("bad gateway", status_code=502), 502, id="github-failed"),
    pytest.param(lambda: httpx.ConnectError("unreachable"), 502, id="unreachable"),
])
def test_a_github_failure_partway_keeps_what_was_starred(client, test_db, failure, status_code):
    """加星途中 GitHub 出錯（限流、上游失敗、連不上）：停在那一筆，前面已經在 GitHub 加了 star 的照樣寫進去（改名、
    從清單拿掉），錯誤照樣回給畫面、鎖照樣放掉。整批丟掉的話，限流時每按一次都從頭重加、永遠停在同一個地方"""
    from tests.test_star_push import FakeGitHub as StarringGitHub

    _tracked(test_db, 1, "a/one")
    _tracked(test_db, 2, "a/two")
    _tracked(test_db, 3, "a/three")
    _sync_via_settings_page(client, FakeGitHub(stars=[_star(9, "a/remote")]))

    class FailsOnTheSecond(StarringGitHub):
        async def star_repo(self, owner: str, name: str) -> None:
            if name == "two":
                raise failure()
            await super().star_repo(owner, name)

    starring = FailsOnTheSecond()
    # a/one 在 GitHub 上已經改名成 a/one-new：加星時這一列跟著改名
    starring.ids = {"a/one-new": 1, "a/two": 2, "a/three": 3}

    response = _resolve_response(client, starring, "star", ["a/one", "a/two", "a/three"])

    assert response.status_code == status_code
    assert starring.starred == [("a", "one-new")], "停在出錯的那一筆，後面的不再送"
    test_db.expire_all()
    assert test_db.query(Repo).filter(Repo.github_id == 1).one().full_name == "a/one-new"
    status = _status(client)
    assert _lock_released(test_db)
    assert status["pending_local_only"] == ["a/two", "a/three"]
    assert status["last_sync_at"] is None


def test_a_failure_that_is_not_from_github_keeps_nothing_half_done(client, test_db):
    """不是 GitHub 回的錯（程式或資料的問題）：前面做到一半的照舊整批丟掉，鎖照樣放掉"""
    from tests.test_star_push import FakeGitHub as StarringGitHub

    _tracked(test_db, 1, "a/one")
    _tracked(test_db, 2, "a/two")
    _sync_via_settings_page(client, FakeGitHub(stars=[_star(3, "a/remote")]))

    class BrokenOnTheSecond(StarringGitHub):
        async def star_repo(self, owner: str, name: str) -> None:
            if name == "two":
                raise KeyError("id")
            await super().star_repo(owner, name)

    starring = BrokenOnTheSecond()
    starring.ids = {"a/one-new": 1, "a/two": 2}

    response = _resolve_response(client, starring, "star", ["a/one", "a/two"])

    assert response.status_code == 500
    assert starring.starred == [("a", "one-new")], "前提：第一筆做完、第二筆出錯"
    test_db.expire_all()
    assert test_db.query(Repo).filter(Repo.github_id == 1).one().full_name == "a/one"
    status = _status(client)
    assert _lock_released(test_db)
    assert status["pending_local_only"] == ["a/one", "a/two"]
