"""同步流程的守則。網路以 fake GitHub 取代。

這些守則的共同點：它們保護的是「不要在資訊不足時執行移除」。封存雖然可復原，
但一次誤封存整份追蹤清單仍是這個功能最貴的誤動作。
"""
from datetime import datetime

import pytest

from db.models import AppSettingKey, Repo
from services.settings import set_setting
from services.star_sync import RemoteStar, StarredFetch, sync_starred_repos, try_hold_sync_lock


class FakeGitHub:
    def __init__(self, stars: list[RemoteStar] | None = None,
                 error: Exception | None = None, truncated: bool = False,
                 current_names: dict[int, str | BaseException] | None = None,
                 can_write: bool = True, account_id: int | None = 7):
        # 有沒有 token 看 service 本身（同 GitHubService.can_write），預設有
        self.can_write = can_write
        # 背景同步用它挑要看哪一份限流紀錄
        self.sends_token = can_write
        # 沒有 token 時是沒連結，不是讀不到 Keyring
        self.token_unreadable = False
        # starred 清單是哪個 GitHub 帳號的（真的 service 用同一個 token 問 GET /user）
        self.account_id = account_id
        self.stars = stars or []
        self.error = error
        self.truncated = truncated
        self.calls = 0
        # 用 id 問「現在叫什麼」的答案；沒列到的 id 當成 GitHub 上已經不在（404）
        self.current_names = current_names or {}
        self.asked_by_id: list[int] = []

    async def get_user_starred_with_dates(self) -> "StarredFetch":
        self.calls += 1
        if self.error:
            raise self.error
        return StarredFetch(stars=self.stars, truncated=self.truncated, account_id=self.account_id)

    async def get_repo_by_id(self, github_id: int) -> dict:
        from services.github import GitHubNotFoundError

        self.asked_by_id.append(github_id)
        answer = self.current_names.get(github_id)
        if answer is None:
            raise GitHubNotFoundError(f"repositories/{github_id}", status_code=404)
        if isinstance(answer, BaseException):
            raise answer
        owner, name = answer.split("/")
        return {"id": github_id, "full_name": answer, "name": name, "owner": {"login": owner},
                "html_url": f"https://github.com/{answer}"}


def _star(github_id: int, full_name: str) -> RemoteStar:
    owner, name = full_name.split("/")
    return RemoteStar(github_id=github_id, full_name=full_name, owner=owner,
                      name=name, starred_at=datetime(2026, 8, 10),
                      payload={"id": github_id, "full_name": full_name,
                               "html_url": f"https://github.com/{full_name}",
                               "owner": {"login": owner}, "name": name})


def _tracked(db, github_id: int, full_name: str) -> Repo:
    owner, name = full_name.split("/")
    repo = Repo(owner=owner, name=name, full_name=full_name,
                url=f"https://github.com/{full_name}", github_id=github_id)
    db.add(repo)
    db.commit()
    return repo


# 不是首次同步：之前做完過首次同步，記下的帳號跟 FakeGitHub 預設的帳號同一個
NOT_FIRST_SYNC = {
    AppSettingKey.LAST_STAR_SYNC_AT: "2026-08-01T00:00:00Z",
    AppSettingKey.STAR_SYNC_BASELINE_ACCOUNT: "7",
}


def _not_first_sync(db) -> None:
    for key, value in NOT_FIRST_SYNC.items():
        set_setting(key, value, db)


@pytest.fixture(autouse=True)
def _has_token_and_not_first_sync(test_db, monkeypatch):
    """預設情境：不是首次同步（首次同步見 test_star_sync_first_run.py）。token 看傳進去的 service（FakeGitHub 預設有），
    設定裡刻意不放：同步要是只看 keyring／資料庫，就會當成沒有 token"""
    monkeypatch.setattr("services.star_sync.get_setting", _fake_settings({
        **NOT_FIRST_SYNC,
    }))


@pytest.fixture
def real_settings(monkeypatch):
    """要看真的設定（讀 test_db）的測試用：把上面換掉的 get_setting 換回來"""
    from services import settings

    monkeypatch.setattr("services.star_sync.get_setting", settings.get_setting)


def _fake_settings(values: dict) -> object:
    store = dict(values)

    def _get(key, _db=None):
        return store.get(key)

    return _get


async def test_empty_response_never_archives_anything(test_db):
    """0 筆等於清空整個追蹤清單。這不該依賴「應該不會發生」。"""
    _tracked(test_db, 1, "a/one")

    result = await sync_starred_repos(test_db, FakeGitHub(stars=[]))

    assert result.archived == 0
    assert result.skipped_reason == "empty_response"
    assert test_db.query(Repo).count() == 1


async def test_fetch_failure_never_archives_anything(test_db):
    _tracked(test_db, 1, "a/one")

    result = await sync_starred_repos(
        test_db, FakeGitHub(error=RuntimeError("offline")))

    assert result.archived == 0
    assert result.skipped_reason == "fetch_failed"
    assert test_db.query(Repo).count() == 1


async def test_a_starred_list_that_timed_out_says_so_in_the_log(test_db, caplog):
    """httpx 的逾時 str() 是空字串：取得 starred 失敗那一行要寫出例外型別，不能只剩「失敗」兩個字"""
    import logging

    import httpx

    _tracked(test_db, 1, "a/one")

    with caplog.at_level(logging.WARNING, logger="services.star_sync"):
        result = await sync_starred_repos(test_db, FakeGitHub(error=httpx.ReadTimeout("")))

    assert result.skipped_reason == "fetch_failed"
    failed = [r.getMessage() for r in caplog.records if "取得 starred 失敗" in r.getMessage()]
    assert failed
    assert "ReadTimeout" in failed[0]


async def test_missing_token_makes_no_request_at_all(test_db, monkeypatch):
    """不能靠「回傳 0 筆」那道閘來擋——根本不該送出請求。設定裡有 token 也一樣：看的是 service 能不能寫
    （改連假 GitHub 時 service 不帶 token、加入時也不寫 GitHub）"""
    monkeypatch.setattr("services.star_sync.get_setting", _fake_settings({
        AppSettingKey.GITHUB_TOKEN: "gho_fake",
        **NOT_FIRST_SYNC,
    }))
    gh = FakeGitHub(stars=[_star(1, "a/one")], can_write=False)
    result = await sync_starred_repos(test_db, gh)

    assert gh.calls == 0
    assert result.skipped_reason == "no_token"


async def test_the_services_token_counts_even_when_settings_have_none(test_db, monkeypatch):
    """設定（keyring／資料庫）裡沒有 token、service 有（例如來自環境變數）：照常同步。
    加星與同步要看同一個條件，否則加了星卻不同步（star-sync 設計：沒有 token 時兩者都不做，所以不會漂移）"""
    monkeypatch.setattr("services.star_sync.get_setting", _fake_settings({
        **NOT_FIRST_SYNC,
    }))
    gh = FakeGitHub(stars=[_star(1, "a/one")], can_write=True)

    result = await sync_starred_repos(test_db, gh)

    assert gh.calls == 1
    assert result.skipped_reason is None
    assert result.added == 1


async def test_a_normal_sync_adds_and_archives(test_db):
    _tracked(test_db, 1, "a/keep")
    _tracked(test_db, 2, "a/drop")

    result = await sync_starred_repos(
        test_db, FakeGitHub(stars=[_star(1, "a/keep"), _star(3, "a/new")]))

    assert (result.added, result.archived) == (1, 1)
    assert {r.full_name for r in test_db.query(Repo).all()} == {"a/keep", "a/new"}


async def test_added_repo_carries_the_star_date(test_db):
    """新增的列帶著 GitHub 給的加星日期，不是同步當下的時間。"""
    await sync_starred_repos(test_db, FakeGitHub(stars=[_star(1, "a/new")]))

    row = test_db.query(Repo).filter(Repo.full_name == "a/new").one()
    assert row.starred_at == datetime(2026, 8, 10)


async def test_a_second_sync_is_refused_while_one_is_running(test_db, monkeypatch):
    """自動同步與手動同步並行會算出同樣的新增集合，重複 insert 撞 full_name 唯一鍵。"""
    from utils.time import utc_now

    monkeypatch.setattr("services.star_sync.get_setting", _fake_settings({
        **NOT_FIRST_SYNC,
        # 鎖記的是開始時間；剛開始的鎖才算有效（陳舊的鎖見 test_a_killed_sync_does_not_wedge_every_future_sync）
        AppSettingKey.STAR_SYNC_RUNNING: utc_now().isoformat(),
    }))

    gh = FakeGitHub(stars=[_star(1, "a/one")])
    result = await sync_starred_repos(test_db, gh)

    assert gh.calls == 0
    assert result.skipped_reason == "already_running"


async def test_rename_updates_the_row_instead_of_creating_one(test_db):
    _tracked(test_db, 1, "a/old")

    result = await sync_starred_repos(test_db, FakeGitHub(stars=[_star(1, "a/new")]))

    assert (result.added, result.archived, result.renamed) == (0, 0, 1)
    rows = test_db.query(Repo).all()
    assert len(rows) == 1
    assert (rows[0].full_name, rows[0].name) == ("a/new", "new")


async def test_restarring_an_archived_repo_restores_it_instead_of_inserting(test_db):
    """取本機集合時必須含封存的列。

    不含的話，取消 star 之後又加回來的 repo 會被判成「新增」而 INSERT，撞上 full_name 唯一鍵，
    這一輪整個放棄（race_lost）；再同步也一樣。
    """
    repo = _tracked(test_db, 1, "a/one")
    repo.unstarred_at = datetime(2026, 8, 1)
    test_db.commit()

    result = await sync_starred_repos(test_db, FakeGitHub(stars=[_star(1, "a/one")]))

    assert (result.added, result.restored) == (0, 1)
    from db.soft_delete import include_archived
    rows = include_archived(test_db.query(Repo)).all()
    assert len(rows) == 1, "不得建立第二列"
    assert rows[0].unstarred_at is None
    # 封存期間的檢查看不到它：記下放回的時間，畫面才會說還沒檢查（見 check_coverage）
    assert rows[0].restored_at is not None


async def test_a_killed_sync_does_not_wedge_every_future_sync(test_db, monkeypatch):
    """行程被殺掉時，鎖不能永久留在 DB 裡。

    sidecar 是 Tauri 的子行程，app 關閉時會被殺。首次同步要跑一段時間，使用者在
    那期間關掉 app 是完全正常的操作——若鎖留著，之後每一次同步都回 already_running，
    而且沒有任何介面能解除。
    """
    from utils.time import utc_now
    from datetime import timedelta

    store = {
        **NOT_FIRST_SYNC,
        # 上一輪在一小時前開始，之後行程被殺，finally 從未執行
        AppSettingKey.STAR_SYNC_RUNNING: (utc_now() - timedelta(hours=1)).isoformat(),
    }
    monkeypatch.setattr("services.star_sync.get_setting", lambda key, db=None: store.get(key))
    monkeypatch.setattr("services.star_sync.set_setting",
                        lambda key, value, db=None: store.__setitem__(key, value))

    def clear_if_equal(key, expected, db=None):
        if store.get(key) != expected:
            return False
        store[key] = ""
        return True

    monkeypatch.setattr("services.star_sync.clear_setting_if_equal", clear_if_equal)
    monkeypatch.setattr("services.star_sync.hold_setting_if_equal", lambda key, expected, db=None: store.get(key) == expected)

    result = await sync_starred_repos(test_db, FakeGitHub(stars=[_star(1, "a/one")]))

    assert result.skipped_reason != "already_running", "陳舊的鎖必須被視為未上鎖"
    assert result.added == 1


@pytest.mark.parametrize(
    ("offset_hours", "minutes_ago", "held"),
    [
        # None：naive 的 UTC，程式寫的就是這種
        pytest.param(None, 9, True, id="fresh"),
        pytest.param(None, 11, False, id="stale"),
        # 照字面的時分比的話，下面第一筆會變成八小時前、被當成過期；第二筆會落在未來、被當成還沒過期
        pytest.param(-8, 1, True, id="fresh-wall-clock-hours-behind"),
        pytest.param(8, 11, False, id="stale-wall-clock-hours-ahead"),
    ],
)
def test_a_lock_expires_after_ten_minutes_whatever_its_offset(test_db, real_settings, offset_hours, minutes_ago, held):
    """帶時區的鎖照那個時刻比：直接跟 naive 的 UTC 相減會丟 TypeError，每一輪同步都失敗"""
    from datetime import timedelta, timezone
    from utils.time import utc_now

    now = utc_now() if offset_hours is None else datetime.now(timezone(timedelta(hours=offset_hours)))
    set_setting(AppSettingKey.STAR_SYNC_RUNNING, (now - timedelta(minutes=minutes_ago)).isoformat(), test_db)

    assert (try_hold_sync_lock(test_db) is None) is held


@pytest.mark.parametrize("raw", [
    pytest.param("not a timestamp", id="garbage"),
    pytest.param("0001-01-01T00:00:00+14:00", id="out-of-range-in-utc"),
])
def test_an_unreadable_lock_does_not_block_the_sync(test_db, real_settings, raw):
    """寧可多跑一輪，也不要永久卡死"""
    set_setting(AppSettingKey.STAR_SYNC_RUNNING, raw, test_db)

    assert try_hold_sync_lock(test_db) is not None


async def test_a_rename_that_frees_a_name_someone_else_took(test_db):
    """改名與新增撞在同一個名字上時，順序決定會不會整輪失敗。

    真實情境：你追蹤的 repo 改名了，而它原本的名字被另一個你也 star 的 repo 佔走。
    先做新增就會在舊列還持有那個 full_name 時 INSERT，撞上唯一鍵，整輪同步 rollback。
    """
    _tracked(test_db, 1, "a/old")

    result = await sync_starred_repos(test_db, FakeGitHub(stars=[
        _star(1, "a/new"),   # 原本那個改名了
        _star(2, "a/old"),   # 另一個 repo 佔走了舊名字
    ]))

    assert result.skipped_reason is None
    names = {r.full_name for r in test_db.query(Repo).all()}
    assert names == {"a/new", "a/old"}


@pytest.mark.asyncio
async def test_a_rename_into_a_name_an_unrelated_row_holds_does_not_fail_the_sync(test_db):
    """改名的目標名稱被本機另一列佔著，而那一列這一輪不改名（例如已封存、名稱過期的另一個 repo）：
    flush 撞唯一鍵會讓整輪同步失敗、之後每一輪都一樣。先跳過這一筆改名，其他照常"""
    from utils.time import utc_now

    test_db.add(Repo(owner="a", name="new", full_name="a/new", url="https://github.com/a/new",
                     github_id=5, unstarred_at=utc_now()))
    test_db.commit()
    kept = _tracked(test_db, 1, "a/old")

    result = await sync_starred_repos(test_db, FakeGitHub(stars=[_star(1, "a/new"), _star(3, "b/added")]))

    assert result.skipped_reason is None
    test_db.expire_all()
    assert kept.full_name == "a/old"
    assert {r.full_name for r in test_db.query(Repo).all()} == {"a/old", "b/added"}
    assert result.renamed == 0


@pytest.mark.asyncio
async def test_a_skipped_rename_still_points_the_link_at_the_current_name(test_db):
    """名稱被佔著先不改（唯一鍵），連結卻要跟著 GitHub 走（同抓取時的 rename_to_github）：url 不是唯一鍵、
    只拿來開頁面，留著舊名的話舊名可能已經被別的 repo 拿去用，卡片上點名稱開的會是那個 repo"""
    _archived(test_db, 5, "a/new")
    kept = _tracked(test_db, 1, "a/old")

    await sync_starred_repos(test_db, FakeGitHub(stars=[_star(1, "a/new")]))

    test_db.expire_all()
    assert (kept.full_name, kept.url) == ("a/old", "https://github.com/a/new")


@pytest.mark.asyncio
async def test_a_skipped_rename_keeps_its_old_name_and_can_block_another(test_db):
    """b 要改成 a/z，但 a/z 被已封存的另一列佔著 → 跳過，b 就不會讓出 a/y；
    a 要改成 a/y 也只能跟著跳過，否則 flush 撞鍵。不相干的改名照做，連結也跟著改"""
    from utils.time import utc_now

    test_db.add(Repo(owner="a", name="z", full_name="a/z", url="https://github.com/a/z",
                     github_id=9, unstarred_at=utc_now()))
    test_db.commit()
    first = _tracked(test_db, 1, "a/x")
    second = _tracked(test_db, 2, "a/y")
    other = _tracked(test_db, 4, "d/old")

    result = await sync_starred_repos(test_db, FakeGitHub(stars=[
        _star(1, "a/y"), _star(2, "a/z"), _star(4, "d/new"),
    ]))

    assert result.skipped_reason is None
    test_db.expire_all()
    assert (first.full_name, second.full_name) == ("a/x", "a/y")
    assert (first.url, second.url) == ("https://github.com/a/y", "https://github.com/a/z")
    assert (other.full_name, other.url) == ("d/new", "https://github.com/d/new")
    assert result.renamed == 1


@pytest.mark.asyncio
async def test_a_chain_of_renames_lands_whatever_the_row_order(test_db):
    """主 repo 改名成 legacy、新版改名回主 repo：o/lib-next → o/lib、o/lib → o/lib-legacy。
    UPDATE 照主鍵順序送，主鍵小的那列先改就會撞上另一列還沒讓出的名稱，每一輪同步都失敗"""
    first = _tracked(test_db, 10, "o/lib-next")   # 主鍵較小、接手 o/lib
    second = _tracked(test_db, 20, "o/lib")

    result = await sync_starred_repos(test_db, FakeGitHub(stars=[
        _star(10, "o/lib"), _star(20, "o/lib-legacy"),
    ]))

    assert result.skipped_reason is None
    test_db.expire_all()
    assert (first.full_name, second.full_name) == ("o/lib", "o/lib-legacy")
    assert result.renamed == 2


@pytest.mark.asyncio
async def test_two_rows_can_swap_names(test_db):
    first = _tracked(test_db, 1, "x/a")
    second = _tracked(test_db, 2, "x/b")

    result = await sync_starred_repos(test_db, FakeGitHub(stars=[_star(1, "x/b"), _star(2, "x/a")]))

    assert result.skipped_reason is None
    test_db.expire_all()
    assert (first.full_name, second.full_name) == ("x/b", "x/a")


@pytest.mark.asyncio
async def test_a_case_only_twin_that_stays_still_blocks_the_name(test_db):
    """full_name 的唯一鍵分大小寫，a/new 與 A/New 可以同時存在：a/new 這一輪改走，不代表 A/New 也讓出來了"""
    from utils.time import utc_now

    leaving = _tracked(test_db, 1, "a/new")
    test_db.add(Repo(owner="A", name="New", full_name="A/New", url="https://github.com/A/New",
                     github_id=5, unstarred_at=utc_now()))
    test_db.commit()
    mover = _tracked(test_db, 3, "b/old")

    result = await sync_starred_repos(test_db, FakeGitHub(stars=[_star(1, "a/elsewhere"), _star(3, "A/New")]))

    assert result.skipped_reason is None
    test_db.expire_all()
    assert mover.full_name == "b/old"
    assert leaving.full_name == "a/elsewhere"
    assert result.renamed == 1


@pytest.mark.asyncio
async def test_truncated_fetch_never_archives(test_db):
    """清單被分頁上限截斷時，缺的那截是「沒看到」不是「已取消 star」。

    starred 超過上限時照常比對的話，較舊的 star 會全數落進 diff.archived
    並被非首次同步靜默批次封存。模組守則「資訊不足時不執行移除」必須涵蓋截斷。
    """
    _tracked(test_db, github_id=1, full_name="a/kept")      # 在回傳清單裡
    _tracked(test_db, github_id=2, full_name="a/cut-off")   # 被截斷的那截
    _not_first_sync(test_db)

    result = await sync_starred_repos(
        test_db, FakeGitHub(stars=[_star(1, "a/kept")], truncated=True))

    assert result.archived == 0
    row = test_db.query(Repo).filter(Repo.full_name == "a/cut-off").one()
    assert row.unstarred_at is None, "截斷不得觸發封存"


@pytest.mark.asyncio
async def test_truncated_fetch_still_adds_new_stars(test_db):
    """清單被截斷（加星數達到抓取上限）時只跳過移除，新增照常：這種帳號每一輪都被截斷，新增也跳過的話，等不到沒被截斷的那一輪來補。"""
    _not_first_sync(test_db)

    result = await sync_starred_repos(
        test_db, FakeGitHub(stars=[_star(9, "a/new")], truncated=True))

    assert result.added == 1


# ── IntegrityError 分流：race 與資料損壞不能同罪 ──────────────


def _commit_raises_after_fetch(db, gh, monkeypatch):
    """讓「fetch 之後的第一次 commit」（即主寫入）拋 IntegrityError。
    鎖的 set_setting commit 發生在 fetch 前（gh.calls == 0），不受影響；
    finally 解鎖的 commit 在 raised 之後，也照常通過。"""
    from sqlalchemy.exc import IntegrityError
    real_commit = db.commit
    state = {"raised": False}

    def failing_commit():
        if gh.calls > 0 and not state["raised"]:
            state["raised"] = True
            raise IntegrityError(
                "INSERT INTO repos", {},
                Exception("UNIQUE constraint failed: repos.full_name"))
        real_commit()

    monkeypatch.setattr(db, "commit", failing_commit)


@pytest.mark.asyncio
async def test_integrity_error_with_added_is_race_lost(test_db, monkeypatch):
    """有新增時撞唯一鍵＝同步途中別處先加入了同一個 repo：回報 race_lost 而非炸掉。"""
    gh = FakeGitHub(stars=[_star(9, "a/new")])
    _commit_raises_after_fetch(test_db, gh, monkeypatch)

    result = await sync_starred_repos(test_db, gh)

    assert result.skipped_reason == "race_lost"


@pytest.mark.asyncio
async def test_integrity_error_without_added_propagates(test_db, monkeypatch):
    """沒有新增卻撞 IntegrityError＝資料本身違反約束。吞成 race_lost 會讓
    同步從此每輪謊報「在 app 裡加入了同一個儲存庫」且 LAST_STAR_SYNC_AT 永不更新——必須冒出來。"""
    from sqlalchemy.exc import IntegrityError
    _tracked(test_db, 1, "a/one")
    gh = FakeGitHub(stars=[_star(1, "a/one")])  # 與本機一致：diff.added 為空
    _commit_raises_after_fetch(test_db, gh, monkeypatch)

    with pytest.raises(IntegrityError):
        await sync_starred_repos(test_db, gh)


@pytest.mark.parametrize(("local_name", "remote", "failing"), [
    # 沒有改名：第一次寫入是確認鎖的那條 UPDATE（見 confirm_sync_lock），平常碰到 database is locked 的是這裡
    ("a/one", [(1, "a/one"), (2, "b/added")], "UPDATE app_settings SET value=app_settings.value"),
    # 確認之後的 commit（新增、復原、封存都在裡面）
    ("a/one", [(1, "a/one"), (2, "b/added")], "INSERT INTO repos"),
    # 改名：確認之前先 flush 一次
    ("a/old", [(1, "a/new")], "UPDATE repos"),
], ids=["confirm", "commit", "rename-flush"])
async def test_a_failed_write_releases_the_lock_and_keeps_the_error(test_db, local_name, remote, failing):
    """確認鎖、flush 或 commit 失敗（例如另一個行程正在寫，SQLite 回 database is locked）：原本的錯誤要冒出來，鎖要放掉。

    失敗之後 session 要先 rollback 才能再用；沒有的話 finally 解鎖時撞上 PendingRollbackError，
    蓋掉真正的錯誤，鎖也留在資料庫：手動同步回 500，之後 10 分鐘內每次都說已經在同步。
    用 engine 的事件讓真的 SQL 失敗（不是 mock 掉 flush），session 才會跟真實情況一樣卡在失敗的交易裡。
    """
    from sqlalchemy import event
    from sqlalchemy.exc import OperationalError
    from services.settings import get_setting as stored_setting

    _tracked(test_db, 1, local_name)
    gh = FakeGitHub(stars=[_star(gid, name) for gid, name in remote])
    engine = test_db.get_bind()

    def database_is_locked(_conn, _cursor, statement, params, _context, _executemany):
        if statement.startswith(failing):
            raise OperationalError(statement, params, Exception("database is locked"))

    event.listen(engine, "before_cursor_execute", database_is_locked)
    try:
        with pytest.raises(OperationalError):
            await sync_starred_repos(test_db, gh)
    finally:
        event.remove(engine, "before_cursor_execute", database_is_locked)

    test_db.rollback()
    assert not stored_setting(AppSettingKey.STAR_SYNC_RUNNING, test_db), "鎖要放掉"


async def test_a_failure_after_the_rename_is_flushed_writes_nothing(test_db, monkeypatch):
    """改名先 flush 了、後面才出錯：這一輪的改動都不能留下（rollback 之後才解鎖，解鎖的 commit 不會把它帶進去）"""
    from services.settings import get_setting as stored_setting

    from sqlalchemy import text

    repo_id = _tracked(test_db, 1, "a/old").id
    gh = FakeGitHub(stars=[_star(1, "a/new"), _star(2, "b/added")])

    def broken(_star):
        # 前提：出錯的時候改名已經 flush（同一個交易裡讀得到）；順序換了的話這條測試就測不到寫一半
        flushed = test_db.execute(text("SELECT full_name FROM repos WHERE id = :id"), {"id": repo_id})
        assert flushed.scalar_one() == "a/new", "前提：改名已經 flush"
        raise KeyError("html_url")

    monkeypatch.setattr("services.star_sync._repo_from_star", broken)

    with pytest.raises(KeyError):
        await sync_starred_repos(test_db, gh)

    test_db.rollback()
    assert test_db.query(Repo).one().full_name == "a/old"
    assert not stored_setting(AppSettingKey.STAR_SYNC_RUNNING, test_db)


def _all_names(db) -> set[str]:
    """含封存的全部名稱（Repo 的預設查詢不含封存的列）"""
    from db.soft_delete import include_archived

    return {r.full_name for r in include_archived(db.query(Repo)).all()}


def _archived(db, github_id: int, full_name: str) -> Repo:
    from utils.time import utc_now

    owner, name = full_name.split("/")
    repo = Repo(owner=owner, name=name, full_name=full_name, url=f"https://github.com/{full_name}",
                github_id=github_id, unstarred_at=utc_now())
    db.add(repo)
    db.commit()
    return repo


async def test_a_stale_row_holding_a_new_stars_name_moves_aside(test_db):
    """封存的列名稱過期、佔著一個新加星的 repo 的名稱：問 GitHub 它現在叫什麼、改過去讓位，新的照常加入。

    沒有讓位的話新的 star 每一輪都加不進來"""
    holder = _archived(test_db, 5, "a/new")
    gh = FakeGitHub(stars=[_star(2, "a/new")], current_names={5: "a/renamed"})

    result = await sync_starred_repos(test_db, gh)

    assert result.skipped_reason is None
    assert result.added == 1
    assert result.name_held == []
    test_db.expire_all()
    assert holder.full_name == "a/renamed"
    assert _all_names(test_db) == {"a/renamed", "a/new"}


async def test_a_new_star_whose_name_stays_held_is_reported_and_the_rest_still_syncs(test_db):
    """佔名的列讓不開（GitHub 上已經不在）：這一筆先不加、說出來，其他照常寫入、同步時間照常更新"""
    from services.settings import get_setting as stored_setting

    _archived(test_db, 5, "a/new")
    gh = FakeGitHub(stars=[_star(2, "a/new"), _star(3, "b/other")])

    result = await sync_starred_repos(test_db, gh)

    assert result.skipped_reason is None
    # 佔名的列用 id 問是 404：GitHub 上已經刪掉，畫面叫使用者把它永久刪除（不是「下次再試」）
    assert result.name_held_by_deleted == ["a/new"]
    assert result.name_held == []
    assert result.added == 1
    assert gh.asked_by_id == [5]
    assert _all_names(test_db) == {"a/new", "b/other"}
    assert stored_setting(AppSettingKey.LAST_STAR_SYNC_AT, test_db)


async def test_a_name_held_case_insensitively_is_also_held(test_db):
    """GitHub 的名稱不分大小寫：a/new 佔著 A/New 也算佔著（唯一鍵分大小寫，不先擋的話兩列會同時存在）"""
    _archived(test_db, 5, "a/new")

    result = await sync_starred_repos(test_db, FakeGitHub(stars=[_star(2, "A/New")]))

    assert result.name_held_by_deleted == ["A/New"]
    assert _all_names(test_db) == {"a/new"}



async def test_a_name_also_held_by_a_live_row_is_not_reported_as_deleted(test_db):
    """只差大小寫的兩列都佔著這個名稱：一列 GitHub 上找不到、另一列活著（只是讓不開）。叫人永久刪除的話，
    使用者可能連活著的那列一起刪掉——同名的每一列都找不到才算「已刪除」"""
    _archived(test_db, 5, "a/new")
    _archived(test_db, 6, "A/New")
    _archived(test_db, 7, "a/other")  # 活著的那列在 GitHub 上現在叫 a/other，但這個名稱也被佔著，讓不開
    gh = FakeGitHub(stars=[_star(2, "a/new")], current_names={6: "a/other"})

    result = await sync_starred_repos(test_db, gh)

    assert result.name_held == ["a/new"]
    assert result.name_held_by_deleted == []

async def test_a_held_rename_goes_through_once_the_holder_moves_aside(test_db):
    """改名的目標被名稱過期的封存列佔著：那一列讓位之後，改名照做。

    要改名的那列主鍵比較小：讓位與改名在同一次 flush 的話 UPDATE 照主鍵順序送，改名先送就撞上還沒讓出的名稱"""
    kept = _tracked(test_db, 1, "a/old")
    holder = _archived(test_db, 5, "a/new")
    gh = FakeGitHub(stars=[_star(1, "a/new")], current_names={5: "a/elsewhere"})

    result = await sync_starred_repos(test_db, gh)

    assert result.skipped_reason is None
    test_db.expire_all()
    assert (kept.full_name, holder.full_name) == ("a/new", "a/elsewhere")
    assert result.renamed == 1


async def test_asks_github_before_taking_the_write_lock(test_db):
    """問 GitHub（名稱過期的列現在叫什麼）的時候還沒確認鎖：確認（confirm_sync_lock）拿著 SQLite 的寫入鎖，
    帶著它等網路的話，別處的寫入都要等 GitHub 回應；在 event loop 上等鎖的寫入還會卡住整個 loop，等滿 30 秒報
    database is locked"""
    _tracked(test_db, 1, "a/old")
    _archived(test_db, 5, "a/new")
    gh = FakeGitHub(stars=[_star(1, "a/new")], current_names={5: "a/elsewhere"})
    in_transaction: list[bool] = []
    answer = gh.get_repo_by_id

    async def asking(github_id: int) -> dict:
        # pysqlite 在第一句寫入時才 BEGIN：這時有交易就是拿著寫入鎖
        in_transaction.append(test_db.connection().connection.driver_connection.in_transaction)
        return await answer(github_id)

    gh.get_repo_by_id = asking  # type: ignore[method-assign]

    result = await sync_starred_repos(test_db, gh)

    assert result.renamed == 1, "前提：有問到 GitHub、改名照做"
    assert in_transaction == [False]


async def test_a_rate_limit_while_asking_stops_asking(test_db):
    """問「現在叫什麼」被限流：不再問下一個（GitHub 文件：限流時繼續送可能被封鎖），讓不開的照樣回報"""
    from services.github import GitHubRateLimitError

    _archived(test_db, 5, "a/one")
    _archived(test_db, 6, "a/two")
    gh = FakeGitHub(stars=[_star(2, "a/one"), _star(3, "a/two")],
                    current_names={5: GitHubRateLimitError("limited", status_code=429), 6: "a/moved"})

    result = await sync_starred_repos(test_db, gh)

    assert result.skipped_reason is None
    assert gh.asked_by_id == [5]
    # 沒問到不代表已經刪掉：下次再試
    assert sorted(result.name_held) == ["a/one", "a/two"]
    assert result.name_held_by_deleted == []



async def test_a_rejected_token_while_asking_stops_asking(test_db):
    """問「現在叫什麼」時 GitHub 不接受 token（401）：下一個帶的是同一個 token，一樣被拒，不再問（無效的驗證送多了，
    GitHub 會暫時連正確的 token 也拒絕）。讓不開的照樣回報"""
    from services.github import GitHubAPIError

    _archived(test_db, 5, "a/one")
    _archived(test_db, 6, "a/two")
    gh = FakeGitHub(stars=[_star(2, "a/one"), _star(3, "a/two")],
                    current_names={5: GitHubAPIError("bad credentials", status_code=401), 6: "a/moved"})

    result = await sync_starred_repos(test_db, gh)

    assert result.skipped_reason is None
    assert gh.asked_by_id == [5]
    assert sorted(result.name_held) == ["a/one", "a/two"]
    assert result.name_held_by_deleted == []


async def test_another_error_while_asking_moves_on_to_the_next(test_db):
    """GitHub 回 502 這類錯誤（不是限流、也不是 401）只代表問不到這一個：下一個照樣問"""
    from services.github import GitHubAPIError

    _archived(test_db, 5, "a/one")
    _archived(test_db, 6, "a/two")
    gh = FakeGitHub(stars=[_star(2, "a/one"), _star(3, "a/two")],
                    current_names={5: GitHubAPIError("HTTP 502", status_code=502), 6: "a/moved"})

    result = await sync_starred_repos(test_db, gh)

    assert gh.asked_by_id == [5, 6]
    assert result.name_held == ["a/one"]
    assert result.name_held_by_deleted == []
    names = _all_names(test_db)
    assert "a/two" in names
    assert "a/moved" in names


async def test_a_holder_is_not_moved_onto_a_name_another_star_wants(test_db):
    """GitHub 說佔名的列現在叫的名稱，剛好是這次另一個加星 repo 的（資料對不起來）：不動它，免得換成擋住另一個"""
    holder = _archived(test_db, 5, "a/new")
    gh = FakeGitHub(stars=[_star(2, "a/new"), _star(3, "a/other")], current_names={5: "a/other"})

    result = await sync_starred_repos(test_db, gh)

    test_db.expire_all()
    assert holder.full_name == "a/new"
    assert result.name_held == ["a/new"]
    assert result.name_held_by_deleted == []



@pytest.mark.parametrize("error", [
    pytest.param("network", id="network"),
    pytest.param("unexpected", id="unexpected"),
])
async def test_any_failure_while_asking_one_holder_moves_on_to_the_next(test_db, error):
    """斷網、或回應不是預期的形狀：只代表問不到這一個，不能讓整輪同步失敗"""
    import httpx

    failure = httpx.ConnectError("connection refused") if error == "network" else ValueError("not JSON")
    _archived(test_db, 5, "a/one")
    _archived(test_db, 6, "a/two")
    gh = FakeGitHub(stars=[_star(2, "a/one"), _star(3, "a/two")],
                    current_names={5: failure, 6: "a/moved"})

    result = await sync_starred_repos(test_db, gh)

    assert result.skipped_reason is None
    assert gh.asked_by_id == [5, 6]
    assert result.name_held == ["a/one"]
    assert result.name_held_by_deleted == []


async def test_asking_a_holder_that_timed_out_says_so_in_the_log(test_db, caplog):
    """httpx 的逾時 str() 是空字串：問不到的那一行要寫出例外型別"""
    import logging

    import httpx

    _archived(test_db, 5, "a/one")
    gh = FakeGitHub(stars=[_star(2, "a/one")], current_names={5: httpx.ReadTimeout("")})

    with caplog.at_level(logging.WARNING, logger="services.star_sync"):
        await sync_starred_repos(test_db, gh)

    failed = [r.getMessage() for r in caplog.records if "現在叫什麼失敗" in r.getMessage()]
    assert failed
    assert "ReadTimeout" in failed[0]


async def test_being_cancelled_while_asking_writes_nothing(test_db):
    """問到一半被取消（關 App）：前面問到的也不能改，解鎖的 commit 會把改到一半的一起寫進去"""
    import asyncio
    from services.settings import get_setting as stored_setting

    first = _archived(test_db, 5, "a/one")
    _archived(test_db, 6, "a/two")
    gh = FakeGitHub(stars=[_star(2, "a/one"), _star(3, "a/two")],
                    current_names={5: "a/moved", 6: asyncio.CancelledError()})

    with pytest.raises(asyncio.CancelledError):
        await sync_starred_repos(test_db, gh)

    test_db.rollback()
    test_db.expire_all()
    assert first.full_name == "a/one"
    assert not stored_setting(AppSettingKey.STAR_SYNC_RUNNING, test_db)


async def test_an_integrity_error_when_every_new_star_was_held_is_not_a_lost_race(test_db, monkeypatch):
    """被擋的都沒加、實際沒有新增時撞唯一鍵：不是別處先加入了同一個 repo，不能吞成 race_lost（同 integrity_error_without_added）"""
    from sqlalchemy.exc import IntegrityError

    _archived(test_db, 5, "a/new")
    gh = FakeGitHub(stars=[_star(2, "a/new")])
    _commit_raises_after_fetch(test_db, gh, monkeypatch)

    with pytest.raises(IntegrityError):
        await sync_starred_repos(test_db, gh)

async def test_a_holder_without_a_github_id_is_not_asked(test_db):
    """沒有 github_id 的舊列問不了：不動它、這一筆先不加"""
    test_db.add(Repo(owner="a", name="new", full_name="a/new", url="https://github.com/a/new"))
    test_db.commit()
    gh = FakeGitHub(stars=[_star(2, "a/new")])

    result = await sync_starred_repos(test_db, gh)

    assert gh.asked_by_id == []
    assert result.name_held == ["a/new"]
    assert result.name_held_by_deleted == []


async def test_a_starred_repo_is_never_asked_to_move_aside(test_db):
    """佔名的列自己也有加星（這一輪會照 GitHub 改名）：不是名稱過期的舊列，不用另外問"""
    first = _tracked(test_db, 1, "a/old")
    gh = FakeGitHub(stars=[_star(1, "a/new"), _star(2, "a/old")])

    result = await sync_starred_repos(test_db, gh)

    assert gh.asked_by_id == []
    assert result.name_held == []
    test_db.expire_all()
    assert first.full_name == "a/new"



def test_the_sync_endpoint_returns_every_field_of_the_result(client):
    """回應的 model 漏宣告一個欄位時 pydantic 不報錯、直接丟掉：畫面就永遠看不到它"""
    from dataclasses import asdict, fields
    from unittest.mock import AsyncMock, patch
    from services.star_sync import SyncResult

    result = SyncResult(added=1, restored=2, renamed=3, archived=4,
                        pending_local_only=["a/one"], name_held=["a/new"], name_held_by_deleted=["b/gone"])
    sync = AsyncMock(return_value=result)
    with patch("routers.repos.sync_starred_repos", new=sync):
        response = client.post("/api/repos/sync")

    assert response.status_code == 200
    data = response.json()["data"]
    assert {f.name for f in fields(SyncResult)} <= set(data)
    assert data == asdict(result)


async def test_a_token_only_in_the_environment_syncs_end_to_end(test_db, monkeypatch):
    """真的走 get_github_service：GITHUB_TOKEN 環境變數 → resolve_github_token → service 帶 Bearer 去拿 starred"""
    import httpx
    from services.github import get_github_service, reset_github_service

    monkeypatch.setenv("GITHUB_TOKEN", "env_tok")
    reset_github_service()
    auth: list[str | None] = []

    def handler(request: httpx.Request) -> httpx.Response:
        auth.append(request.headers.get("Authorization"))
        if request.url.path == "/user":
            return httpx.Response(200, json={"id": 7, "login": "a"})
        if request.url.path == "/user/starred":
            return httpx.Response(200, json=[{"starred_at": "2026-08-10T00:00:00Z", "repo": {
                "id": 1, "full_name": "a/one", "name": "one", "owner": {"login": "a"},
                "html_url": "https://github.com/a/one"}}])
        return httpx.Response(404, json={"message": "Not Found"})

    try:
        service = get_github_service()
        service._client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        result = await sync_starred_repos(test_db, service)
    finally:
        reset_github_service()

    assert result.skipped_reason is None
    assert result.added == 1
    assert auth == ["Bearer env_tok", "Bearer env_tok"]



class TestANewConnectionStartsWithAFirstSync:
    """連結、斷開、token 失效被清掉時清掉同步紀錄：同一個帳號斷開期間只在本機加入的（那時沒有 token，不會在 GitHub 加星），
    下一次同步也要當成首次同步，把「app 裡有、GitHub 上沒有 star」的列出來讓使用者決定。沿用同步紀錄的話，這些會被當成
    「在 GitHub 上取消了」而整批封存。換成另一個帳號由帳號紀錄擋（見 test_star_sync_account）"""

    @pytest.fixture(autouse=True)
    def _uses_real_settings(self, real_settings):
        """這裡要看真的設定有沒有被清掉"""

    @staticmethod
    def _local_repos_and_an_old_sync(test_db) -> None:
        _tracked(test_db, github_id=1, full_name="a/one")
        _tracked(test_db, github_id=2, full_name="a/two")
        # 同一個帳號（FakeGitHub 預設的）做完過首次同步：要靠連結、斷開清掉紀錄，才會再當成首次同步
        _not_first_sync(test_db)
        # 之前的同步留給設定頁的清單：連結、斷開之後不能還顯示
        set_setting(AppSettingKey.STAR_SYNC_OUTCOME, '{"pending_local_only": ["old/account"]}', test_db)

    @staticmethod
    def _assert_the_old_outcome_is_gone(test_db) -> None:
        from services import settings

        assert settings.get_setting(AppSettingKey.STAR_SYNC_OUTCOME, test_db) is None

    @staticmethod
    async def _sync_with_the_same_account(test_db):
        return await sync_starred_repos(test_db, FakeGitHub(stars=[_star(3, "b/three")]))

    @staticmethod
    def _assert_nothing_archived(test_db, result) -> None:
        assert result.archived == 0
        assert sorted(result.pending_local_only) == ["a/one", "a/two"]
        assert all(r.unstarred_at is None for r in test_db.query(Repo).filter(Repo.full_name.like("a/%")))

    @pytest.mark.asyncio
    async def test_after_disconnecting(self, test_db, monkeypatch):
        from services import github_auth, settings
        from services.github_auth import GitHubAuthService

        self._local_repos_and_an_old_sync(test_db)
        monkeypatch.setattr(github_auth, "delete_setting", lambda key, db=None: settings.delete_setting(key, test_db))
        monkeypatch.setattr(github_auth, "refresh_github_token", lambda: None)

        GitHubAuthService.disconnect()
        self._assert_the_old_outcome_is_gone(test_db)
        result = await self._sync_with_the_same_account(test_db)

        self._assert_nothing_archived(test_db, result)

    @pytest.mark.asyncio
    async def test_after_connecting(self, test_db, monkeypatch):
        """沒有先斷開（例如 token 失效被清掉之後重新連結）也一樣"""
        import os
        from unittest.mock import AsyncMock, MagicMock, patch

        from services import github_auth, settings
        from services.github_auth import GitHubAuthService

        self._local_repos_and_an_old_sync(test_db)
        monkeypatch.setattr(github_auth, "delete_setting", lambda key, db=None: settings.delete_setting(key, test_db))
        monkeypatch.setattr(github_auth, "set_setting", lambda key, value, db=None: None)
        monkeypatch.setattr(github_auth, "refresh_github_token", lambda: None)
        token_response = MagicMock(status_code=200)
        token_response.json.return_value = {"access_token": "ghp_new"}
        user_response = MagicMock(status_code=200)
        user_response.json.return_value = {"login": "account-b"}

        with patch.dict(os.environ, {"GITHUB_CLIENT_ID": "test-id"}), patch("httpx.AsyncClient") as client_class:
            client = AsyncMock()
            client.post.return_value = token_response
            client.get.return_value = user_response
            client_class.return_value.__aenter__.return_value = client
            connected = await GitHubAuthService().poll_for_token("device_code")
        self._assert_the_old_outcome_is_gone(test_db)
        result = await self._sync_with_the_same_account(test_db)

        assert connected["status"] == "success"
        self._assert_nothing_archived(test_db, result)

    @pytest.mark.asyncio
    async def test_the_sync_record_and_the_token_change_in_a_safe_order(self, monkeypatch):
        """連結先清同步紀錄與 username 再存 token：存 token 失敗時留下的是「沒有紀錄」（安全的方向），不是「新 token、舊紀錄」。
        斷開先刪 token 再清紀錄與 username：Keyring 裡的 token 刪不掉時都不清，紀錄跟著還在的 token 留著；
        先清的話留下「token 還在、沒有紀錄」，讀不到的期間要寫 GitHub 的操作會當成沒連結、只改本機"""
        import os
        from unittest.mock import AsyncMock, MagicMock, patch

        from services import github_auth
        from services.github_auth import GitHubAuthService

        writes: list[tuple[str, str]] = []
        monkeypatch.setattr(github_auth, "delete_setting", lambda key, db=None: writes.append(("delete", key)))
        monkeypatch.setattr(github_auth, "set_setting", lambda key, value, db=None: writes.append(("set", key)))
        monkeypatch.setattr(github_auth, "refresh_github_token", lambda: None)
        token_response = MagicMock(status_code=200)
        token_response.json.return_value = {"access_token": "ghp_new"}
        user_response = MagicMock(status_code=200)
        user_response.json.return_value = {"login": "account-b"}

        with patch.dict(os.environ, {"GITHUB_CLIENT_ID": "test-id"}), patch("httpx.AsyncClient") as client_class:
            client = AsyncMock()
            client.post.return_value = token_response
            client.get.return_value = user_response
            client_class.return_value.__aenter__.return_value = client
            await GitHubAuthService().poll_for_token("device_code")
        connect = list(writes)
        writes.clear()
        GitHubAuthService.disconnect()
        disconnect = list(writes)

        for record in (AppSettingKey.STAR_SYNC_BASELINE_ACCOUNT, AppSettingKey.LAST_STAR_SYNC_AT,
                       AppSettingKey.STAR_SYNC_OUTCOME, AppSettingKey.GITHUB_USERNAME):
            assert connect.index(("delete", record)) < connect.index(("set", AppSettingKey.GITHUB_TOKEN))
            assert disconnect.index(("delete", AppSettingKey.GITHUB_TOKEN)) < disconnect.index(("delete", record))
