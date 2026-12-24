"""說「沒有新版本／HN／訊號」之前，現在追蹤的每個專案都要檢查過：之後才加入或從封存放回的、那種檢查沒做完過的都算還沒檢查。"""
import ast
from datetime import timedelta, timezone
from pathlib import Path

import pytest
from unittest.mock import patch

from db.models import AppSettingKey, Repo
from db.soft_delete import restore
from schemas.time import to_utc_iso
from services.check_coverage import unchecked_repos
from services.context_fetcher import fetch_all_context_signals
from services.release_fetcher import fetch_all_releases
from services.settings import get_setting, set_setting
from utils.time import utc_now


def _repo(db, name: str, added_at=None, archived: bool = False) -> Repo:
    repo = Repo(owner="o", name=name, full_name=f"o/{name}", url=f"https://github.com/o/{name}",
                added_at=added_at or utc_now(), unstarred_at=utc_now() if archived else None)
    db.add(repo)
    db.commit()
    return repo


def _all_checked_at(db, at) -> None:
    """三種檢查都在 at 做完（版本的時間照它真正的寫法：naive isoformat）。"""
    set_setting(AppSettingKey.LAST_RELEASE_FETCH_AT, at.isoformat(), db)
    set_setting(AppSettingKey.LAST_HN_FETCH_AT, to_utc_iso(at), db)
    set_setting(AppSettingKey.LAST_SIGNAL_DETECTION_AT, to_utc_iso(at), db)
    set_setting(AppSettingKey.LAST_SIGNAL_DETECTION_CHECKED, "1", db)


class TestUncheckedRepos:
    def test_nothing_is_checked_before_any_check_ran(self, test_db):
        _repo(test_db, "a")
        _repo(test_db, "b")

        assert unchecked_repos(test_db) == {"releases": 2, "hn": 2, "signals": 2, "any": 2, "tracked": 2}

    def test_repos_added_before_every_check_are_checked(self, test_db):
        now = utc_now()
        _repo(test_db, "a", added_at=now - timedelta(hours=2))
        _all_checked_at(test_db, now - timedelta(hours=1))

        assert unchecked_repos(test_db) == {"releases": 0, "hn": 0, "signals": 0, "any": 0, "tracked": 1}

    @pytest.mark.parametrize("late", ["releases", "hn", "signals"])
    def test_a_repo_added_after_one_check_is_unchecked_for_that_check(self, test_db, late):
        """某一種檢查上次做完之後才加入的專案，那一種就還沒涵蓋它。

        會發生在重設資料後再加入（版本與 HN 的檢查時間不會清掉），或加入後只按了「全部重新整理」（會做訊號偵測，不抓版本與 HN）。
        移除後再加回來的見 test_a_repo_put_back_from_the_archive_is_not_checked_yet。
        """
        now = utc_now()
        _repo(test_db, "old", added_at=now - timedelta(hours=3))
        _all_checked_at(test_db, now - timedelta(hours=2))
        key = {"releases": AppSettingKey.LAST_RELEASE_FETCH_AT, "hn": AppSettingKey.LAST_HN_FETCH_AT,
               "signals": AppSettingKey.LAST_SIGNAL_DETECTION_AT}[late]
        earlier = now - timedelta(hours=1, minutes=30)
        set_setting(key, earlier.isoformat() if late == "releases" else to_utc_iso(earlier), test_db)
        _repo(test_db, "new", added_at=now - timedelta(hours=1))
        # 其他兩種在新專案加入之後又做了一次
        for other, other_key in (("releases", AppSettingKey.LAST_RELEASE_FETCH_AT),
                                 ("hn", AppSettingKey.LAST_HN_FETCH_AT),
                                 ("signals", AppSettingKey.LAST_SIGNAL_DETECTION_AT)):
            if other != late:
                set_setting(other_key, now.isoformat() if other == "releases" else to_utc_iso(now), test_db)

        result: dict[str, object] = dict(unchecked_repos(test_db).items())

        assert result[late] == 1
        assert result["any"] == 1
        assert [k for k in ("releases", "hn", "signals") if result[k]] == [late]

    def test_archived_repos_are_not_counted(self, test_db):
        _repo(test_db, "kept")
        _repo(test_db, "archived", archived=True)

        assert unchecked_repos(test_db)["tracked"] == 1
        assert unchecked_repos(test_db)["any"] == 1

    def test_an_archived_repo_added_after_every_check_is_not_counted(self, test_db):
        """三種都做過時走的是比時間的那條查詢：封存的在那裡也要排除。"""
        now = utc_now()
        _repo(test_db, "kept", added_at=now - timedelta(hours=2))
        _all_checked_at(test_db, now - timedelta(hours=1))
        _repo(test_db, "archived", added_at=now - timedelta(minutes=30), archived=True)

        assert unchecked_repos(test_db) == {"releases": 0, "hn": 0, "signals": 0, "any": 0, "tracked": 1}

    def test_a_repo_put_back_from_the_archive_is_not_checked_yet(self, test_db, monkeypatch):
        """封存期間的檢查看不到它，加入時間卻是第一次加入的：移除後再加回來，不能因此算成檢查過。"""
        now = utc_now()
        repo = _repo(test_db, "a", added_at=now - timedelta(days=30), archived=True)
        _all_checked_at(test_db, now - timedelta(hours=1))

        restore(repo)
        test_db.commit()

        assert unchecked_repos(test_db) == {"releases": 1, "hn": 1, "signals": 1, "any": 1, "tracked": 1}
        # 放回之後每種都再做過一次，就算檢查過（檢查時間比放回晚一秒，所以讀的時候也要過了那一秒：在未來的檢查時間不算）
        checked_at = utc_now() + timedelta(seconds=1)
        _all_checked_at(test_db, checked_at)
        monkeypatch.setattr("services.check_coverage.utc_now", lambda: checked_at + timedelta(seconds=1))
        assert unchecked_repos(test_db)["any"] == 0

    def test_restoring_a_repo_that_is_still_tracked_changes_nothing(self, test_db):
        """首次同步的待決清單是追蹤中的列、restar 可能被重按：沒封存的不記放回時間，早就檢查過的不會被說成還沒檢查。"""
        now = utc_now()
        repo = _repo(test_db, "a", added_at=now - timedelta(days=30))
        _all_checked_at(test_db, now - timedelta(hours=1))

        restore(repo)
        test_db.commit()

        assert repo.restored_at is None
        assert unchecked_repos(test_db)["any"] == 0

    def test_repos_go_back_on_the_list_only_through_restore(self):
        """放回追蹤清單（清掉 unstarred_at）只能走 db.soft_delete.restore：直接清掉的話不會記放回的時間，
        封存期間沒檢查到的會被算成檢查過。

        白名單：soft_delete.py 以外寫 unstarred_at 的地方（屬性指派、帶型別的指派、`changes["unstarred_at"] = …`、
        keyword、字典的 key、setattr），值只能是 utc_now()（封存）；認不出值的寫法（條件式、變數、tuple 指派、sa.null()）
        一律算違規。查詢用的 filter_by 不是寫入，不看。以後讀取端要把它序列化（例如回應模型帶 unstarred_at=repo.unstarred_at）
        被擋下時，是縮小這裡的判斷，不是繞過
        """
        def is_utc_now(value: ast.expr | None) -> bool:
            return (isinstance(value, ast.Call) and not value.args and not value.keywords
                    and ((isinstance(value.func, ast.Name) and value.func.id == "utc_now")
                         or (isinstance(value.func, ast.Attribute) and value.func.attr == "utc_now")))

        def names_the_column(node: ast.AST | None) -> bool:
            return ((isinstance(node, ast.Attribute) and node.attr == "unstarred_at")
                    or (isinstance(node, ast.Constant) and node.value == "unstarred_at"))

        root = Path(__file__).resolve().parents[1]
        offenders = []
        for path in sorted(root.rglob("*.py")):
            rel = path.relative_to(root).as_posix()
            if rel.startswith((".venv/", "tests/", "alembic/")) or rel == "db/soft_delete.py":
                continue
            for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
                writes: list[ast.expr | None] = []
                if isinstance(node, ast.Assign):
                    for target in node.targets:
                        if (isinstance(target, ast.Attribute) and target.attr == "unstarred_at") or (
                                isinstance(target, ast.Subscript) and names_the_column(target.slice)):
                            writes.append(node.value)
                        elif isinstance(target, (ast.Tuple, ast.List)) and any(
                                names_the_column(e) for e in ast.walk(target)):
                            writes.append(None)
                elif isinstance(node, ast.AnnAssign) and (
                        (isinstance(node.target, ast.Attribute) and node.target.attr == "unstarred_at")
                        or (isinstance(node.target, ast.Subscript) and names_the_column(node.target.slice))):
                    writes.append(node.value)
                elif isinstance(node, ast.Call):
                    if not (isinstance(node.func, ast.Attribute) and node.func.attr == "filter_by"):
                        writes += [k.value for k in node.keywords if k.arg == "unstarred_at"]
                    if (isinstance(node.func, ast.Name) and node.func.id == "setattr" and len(node.args) == 3
                            and names_the_column(node.args[1])):
                        writes.append(node.args[2])
                elif isinstance(node, ast.Dict):
                    writes += [v for k, v in zip(node.keys, node.values) if names_the_column(k)]
                if any(not is_utc_now(value) for value in writes):
                    offenders.append(f"{rel}:{getattr(node, 'lineno', '?')}")

        assert not offenders, f"unstarred_at 寫入了 utc_now() 以外的值（放回請用 db.soft_delete.restore）：{offenders}"

    @pytest.mark.parametrize("raw", [
        pytest.param("not a timestamp", id="garbage"),
        pytest.param("0001-01-01T00:00:00+14:00", id="out-of-range-in-utc"),
    ])
    def test_an_unreadable_time_counts_as_never_checked(self, test_db, raw):
        now = utc_now()
        _repo(test_db, "a", added_at=now - timedelta(hours=2))
        _all_checked_at(test_db, now - timedelta(hours=1))
        set_setting(AppSettingKey.LAST_HN_FETCH_AT, raw, test_db)

        assert unchecked_repos(test_db)["hn"] == 1

    @pytest.mark.parametrize("hours", [8, -8], ids=["plus8", "minus8"])
    def test_a_time_with_another_offset_is_compared_as_the_same_moment(self, test_db, hours):
        """比的是那個時刻、不是牆上的時間：一小時前用別的時區寫下 HN 抓取時間，兩小時前加入的算查過、半小時前加入的算沒查過。
        +08:00 的牆上時間比現在晚七小時（照比會當成在未來），-08:00 的比現在早九小時（照比兩個都算之後才加入）"""
        now = utc_now()
        _repo(test_db, "before", added_at=now - timedelta(hours=2))
        _repo(test_db, "after", added_at=now - timedelta(minutes=30))
        _all_checked_at(test_db, now - timedelta(hours=1))
        an_hour_ago = (now - timedelta(hours=1)).replace(tzinfo=timezone.utc)
        set_setting(AppSettingKey.LAST_HN_FETCH_AT,
                    an_hour_ago.astimezone(timezone(timedelta(hours=hours))).isoformat(), test_db)

        assert unchecked_repos(test_db)["hn"] == 1

    @pytest.mark.parametrize("late", ["releases", "hn", "signals"])
    def test_a_check_time_in_the_future_counts_as_never_checked(self, test_db, late):
        """寫下時系統時鐘快了、之後校正回來：分不出那次檢查涵蓋了誰（之後才加入的，加入時間也比它早），
        跟抓取的閘門一樣當成還沒做過，不說全部檢查過。"""
        now = utc_now()
        _repo(test_db, "old", added_at=now - timedelta(days=3))
        _all_checked_at(test_db, now - timedelta(days=2))
        _repo(test_db, "new", added_at=now - timedelta(minutes=1))
        _all_checked_at(test_db, now)
        key = {"releases": AppSettingKey.LAST_RELEASE_FETCH_AT, "hn": AppSettingKey.LAST_HN_FETCH_AT,
               "signals": AppSettingKey.LAST_SIGNAL_DETECTION_AT}[late]
        ahead = now + timedelta(days=1)
        set_setting(key, ahead.isoformat() if late == "releases" else to_utc_iso(ahead), test_db)

        result: dict[str, object] = dict(unchecked_repos(test_db).items())

        assert result[late] == 2
        assert result["any"] == 2
        assert [k for k in ("releases", "hn", "signals") if result[k]] == [late]

    def test_a_check_time_of_this_very_moment_is_not_in_the_future(self, test_db, monkeypatch):
        """剛記下、時間還沒走的那一刻照常比：只有真的在未來的才當成沒做過"""
        now = utc_now()
        _repo(test_db, "a", added_at=now - timedelta(hours=1))
        _all_checked_at(test_db, now)
        monkeypatch.setattr("services.check_coverage.utc_now", lambda: now)

        assert unchecked_repos(test_db) == {"releases": 0, "hn": 0, "signals": 0, "any": 0, "tracked": 1}

    def test_a_check_time_a_second_ahead_is_in_the_future(self, test_db, monkeypatch):
        """只快一秒也算在未來：剛好等於現在才照常比（見上一條）"""
        now = utc_now()
        _repo(test_db, "a", added_at=now - timedelta(hours=1))
        _all_checked_at(test_db, now + timedelta(seconds=1))
        monkeypatch.setattr("services.check_coverage.utc_now", lambda: now)

        assert unchecked_repos(test_db) == {"releases": 1, "hn": 1, "signals": 1, "any": 1, "tracked": 1}

    def test_detection_without_a_checked_count_has_not_run(self, test_db):
        """檢查數讀不成數字時不算做完過；訊號摘要的 detection_ran 用同一個判斷。

        沒有檢查數時也一樣，由 test_signal_detection_ran.py 守。
        """
        now = utc_now()
        _repo(test_db, "a", added_at=now - timedelta(hours=2))
        _all_checked_at(test_db, now - timedelta(hours=1))
        set_setting(AppSettingKey.LAST_SIGNAL_DETECTION_CHECKED, "three", test_db)

        assert unchecked_repos(test_db)["signals"] == 1


class _NoReleases:
    token = "test-token"
    token_rejected = False

    def __init__(self, on_fetch=None):
        self.on_fetch = on_fetch

    async def get_repo(self, owner, name):
        return {"id": 1, "full_name": f"{owner}/{name}"}

    async def get_latest_release(self, _owner, _name):
        if self.on_fetch:
            self.on_fetch()
        return None


class TestReleaseFetchTime:
    @pytest.mark.asyncio
    async def test_a_repo_added_while_releases_are_fetched_is_not_checked(self, test_db, monkeypatch):
        """抓取的對象在開始時就定了：抓到一半才加入的，這一輪沒有抓它的版本。"""
        _repo(test_db, "a", added_at=utc_now() - timedelta(hours=1))
        added: list[str] = []

        def add_one():
            if not added:
                added.append("late")
                _repo(test_db, "late")

        monkeypatch.setattr("services.release_fetcher.get_github_service", lambda: _NoReleases(add_one))

        await fetch_all_releases(test_db)

        assert unchecked_repos(test_db)["releases"] == 1

    @pytest.mark.asyncio
    async def test_an_empty_watchlist_does_not_record_the_time(self, test_db, monkeypatch):
        """沒有送出任何請求，不算抓過：之後加入的照樣算沒檢查，也不擋下一次開 app 或背景收集器去抓。"""
        monkeypatch.setattr("services.release_fetcher.get_github_service", lambda: _NoReleases())

        await fetch_all_releases(test_db)
        _repo(test_db, "later")

        assert get_setting(AppSettingKey.LAST_RELEASE_FETCH_AT, test_db) is None
        assert unchecked_repos(test_db)["releases"] == 1

    @pytest.mark.asyncio
    async def test_the_release_fetch_time_stays_naive(self, test_db, monkeypatch):
        """已安裝的舊版用 naive 的 utc_now 跟它相減：寫成帶時區的，舊版的版本抓取會在相減時丟例外。"""
        _repo(test_db, "a")
        monkeypatch.setattr("services.release_fetcher.get_github_service", lambda: _NoReleases())

        await fetch_all_releases(test_db)

        from datetime import datetime
        recorded = get_setting(AppSettingKey.LAST_RELEASE_FETCH_AT, test_db)
        assert recorded is not None
        assert datetime.fromisoformat(recorded).tzinfo is None


class TestHnFetchTime:
    @pytest.mark.asyncio
    async def test_hn_counts_as_checked_once_fetched(self, test_db):
        _repo(test_db, "a", added_at=utc_now() - timedelta(hours=1))

        async def _none(_owner, _name):
            return []

        with patch("services.context_fetcher.fetch_hn_mentions", new=_none):
            await fetch_all_context_signals(test_db)

        assert unchecked_repos(test_db)["hn"] == 0

    @pytest.mark.asyncio
    async def test_an_empty_watchlist_does_not_record_the_time(self, test_db):
        """同版本抓取：沒有查任何 repo 不算查過，之後加入的照樣算沒檢查，也不擋下一次開 app 或背景收集器去查。"""
        async def _none(_owner, _name):
            return []

        with patch("services.context_fetcher.fetch_hn_mentions", new=_none):
            await fetch_all_context_signals(test_db)
        _repo(test_db, "later")

        assert get_setting(AppSettingKey.LAST_HN_FETCH_AT, test_db) is None
        assert unchecked_repos(test_db)["hn"] == 1

    @pytest.mark.asyncio
    async def test_hn_still_counts_as_fetched_when_the_time_cannot_be_recorded(self, test_db):
        """文章已經存進去了：記不下時間不讓排程把這次抓取報成失敗，畫面照舊說還沒查過。"""
        from sqlalchemy.exc import OperationalError

        _repo(test_db, "a", added_at=utc_now() - timedelta(hours=1))

        async def _none(_owner, _name):
            return []

        def _locked(*_args, **_kwargs):
            raise OperationalError("UPDATE app_settings", {}, Exception("database is locked"))

        with patch("services.context_fetcher.fetch_hn_mentions", new=_none), \
                patch("services.context_fetcher.set_setting", new=_locked):
            result = await fetch_all_context_signals(test_db)

        assert result["errors"] == 0
        assert unchecked_repos(test_db)["hn"] == 1

    @pytest.mark.asyncio
    async def test_hn_is_not_checked_when_every_query_failed(self, test_db):
        _repo(test_db, "a", added_at=utc_now() - timedelta(hours=1))

        async def _fail(_owner, _name):
            return None

        with patch("services.context_fetcher.fetch_hn_mentions", new=_fail):
            await fetch_all_context_signals(test_db)

        assert get_setting(AppSettingKey.LAST_HN_FETCH_AT, test_db) is None
        assert unchecked_repos(test_db)["hn"] == 1

    @pytest.mark.asyncio
    async def test_a_repo_added_while_hn_is_fetched_is_not_checked(self, test_db):
        _repo(test_db, "a", added_at=utc_now() - timedelta(hours=1))
        added: list[str] = []

        async def _add_one(_owner, _name):
            if not added:
                added.append("late")
                _repo(test_db, "late")
            return []

        with patch("services.context_fetcher.fetch_hn_mentions", new=_add_one):
            await fetch_all_context_signals(test_db)

        assert unchecked_repos(test_db)["hn"] == 1
