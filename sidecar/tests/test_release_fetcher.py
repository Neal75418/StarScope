"""新版本抓取與 release notes 標記。

標記的目的是把「這禮拜有 14 個新版本」變成「這兩個你今天該點進去」。
所以判準不是「找得到多少」，而是「不該標的有沒有被標到」——全部都亮起來的
標記等於沒有標記。實測 60 個最新版本裡標了 13 個（22%），近 7 天的 14 個裡標了 2 個。
"""
from datetime import datetime, timedelta, timezone

import pytest

from services.github import GitHubAPIError, GitHubNotFoundError, GitHubRateLimitError

from constants import ContextSignalType
from db.models import ContextSignal, Repo
# noinspection PyProtectedMember
from services.release_fetcher import (
    _ReleaseTarget,
    fetch_all_releases,
    store_release,
    tag_release_notes,
)


class TestTagReleaseNotes:
    def test_no_body_is_not_a_tag(self):
        assert tag_release_notes(None) is None
        assert tag_release_notes("") is None

    def test_ordinary_notes_get_nothing(self):
        assert tag_release_notes("Fixed a typo in the README and bumped deps") is None

    @pytest.mark.parametrize("body,expected", [
        ("This release contains a BREAKING CHANGE to the config format", "breaking"),
        ("Note: backwards incompatible change to the API", "breaking"),
        ("Includes a security fix for CVE-2026-1234", "security"),
        ("The old flag is deprecated, use --new instead", "deprecation"),
    ])
    def test_the_things_worth_interrupting_someone_for(self, body, expected):
        assert tag_release_notes(body) == expected

    def test_multiple_tags_are_sorted_and_joined(self):
        body = "BREAKING CHANGE: removed the v1 client. The v2 shim is deprecated."
        assert tag_release_notes(body) == "breaking,deprecation"

    def test_matching_is_case_insensitive(self):
        assert tag_release_notes("Security Fix included") == "security"

    @pytest.mark.parametrize("body", [
        # anchore/grype 是漏洞掃描工具，notes 常提到 vulnerability：單獨出現 vulnerability 或 security 都不算
        # （算的字串見 RELEASE_NOTE_TAGS），這種 repo 才不會動不動就亮
        "Improved vulnerability matching for Alpine and added security scanning docs",
        # 「breaking」在英文裡到處都是
        "Record breaking performance: 2x faster than the previous release",
        "Fixed an issue where breaking out of the loop skipped the last item",
    ])
    def test_words_that_look_like_signals_but_are_not(self, body):
        assert tag_release_notes(body) is None


@pytest.fixture
def target(test_db):
    repo = Repo(owner="redis", name="jedis", full_name="redis/jedis",
                url="https://github.com/redis/jedis", github_id=1)
    test_db.add(repo)
    test_db.flush()
    return _ReleaseTarget(int(repo.id), "redis", "jedis", "redis/jedis")


def make_release(**overrides):
    return {
        "id": 12345,
        "tag_name": "v6.2.0",
        "name": "6.2.0",
        "html_url": "https://github.com/redis/jedis/releases/tag/v6.2.0",
        "published_at": "2026-08-10T12:00:00Z",
        "author": {"login": "someone"},
        "body": "Ordinary notes",
        **overrides,
    }


class TestStoreRelease:
    def test_stores_a_new_release(self, test_db, target):
        assert store_release(target, make_release(), test_db) is True
        test_db.commit()

        row = test_db.query(ContextSignal).one()
        assert row.signal_type == ContextSignalType.RELEASE
        assert row.external_id == "12345"
        assert row.published_at == datetime(2026, 8, 10, 12, 0)
        assert row.author == "someone"

    def test_the_same_release_is_not_stored_twice(self, test_db, target):
        store_release(target, make_release(), test_db)
        test_db.commit()

        assert store_release(target, make_release(), test_db) is False
        test_db.commit()
        assert test_db.query(ContextSignal).count() == 1

    def test_edited_notes_are_rescanned(self, test_db, target):
        """已發布的版本仍可能被補上 notes，標記要跟著更新。"""
        store_release(target, make_release(body="Initial notes"), test_db)
        test_db.commit()

        store_release(target, make_release(body="Actually this is a BREAKING CHANGE"), test_db)
        test_db.commit()

        assert test_db.query(ContextSignal).one().tags == "breaking"

    def test_identity_is_the_release_id_not_the_tag(self, test_db, target):
        """release 可以刪掉、用同名的 tag 重發，那是另一個 release、id 不同：兩筆都要存，不能用 tag 名稱認。"""
        store_release(target, make_release(id=1, tag_name="v1.0"), test_db)
        store_release(target, make_release(id=2, tag_name="v1.0"), test_db)
        test_db.commit()

        assert test_db.query(ContextSignal).count() == 2

    def test_a_release_without_a_usable_id_is_skipped(self, test_db, target):
        assert store_release(target, make_release(id=None, tag_name=None), test_db) is False
        test_db.commit()
        assert test_db.query(ContextSignal).count() == 0

    @pytest.mark.parametrize("tag,name,expected", [
        # name 留空，或跟 tag 一模一樣
        ("v0.19.1", "", "v0.19.1"),
        ("v6.2.0", "v6.2.0", "v6.2.0"),
        # tag 帶 v 前綴、name 沒有：直接接起來會變成「v8.0.0 8.0.0」
        ("v8.0.0", "8.0.0", "v8.0.0"),
        ("v1.9.0", "v1.9.0 - Command Code & safer specs", "v1.9.0 - Command Code & safer specs"),
        # 同一個版本號的兩種寫法。區分大小寫的子字串比對看不出來，會接成
        # 「jax-v0.11.1 JAX v0.11.1」；81 個版本裡有 5 個是這種
        ("jax-v0.11.1", "JAX v0.11.1", "JAX v0.11.1"),
        ("jsoup-1.23.1", "jsoup 1.23.1", "jsoup 1.23.1"),
        ("desktop/v1.12.0", "Desktop v1.12.0", "Desktop v1.12.0"),
        ("release-29.0.2", "Manticore Search 29.0.2", "release-29.0.2 Manticore Search 29.0.2"),
        ("autogpt-beta-v0.7.1", "Release `autogpt-beta-v0.7.1`", "Release `autogpt-beta-v0.7.1`"),
    ])
    def test_title_does_not_repeat_the_version(self, test_db, target, tag, name, expected):
        store_release(target, make_release(tag_name=tag, name=name), test_db)
        test_db.commit()
        assert test_db.query(ContextSignal).one().title == expected


class TestFetchAllReleases:
    @pytest.mark.asyncio
    async def test_repos_without_releases_are_counted_not_errors(
        self, test_db, target, monkeypatch
    ):
        """94 個 repo 有 34 個從沒發過版，那是常態不是失敗。"""
        class NoReleases:
            token = "test-token"
            token_rejected = False

            @staticmethod
            async def get_repo(owner, name):
                return {"id": 1, "full_name": f"{owner}/{name}"}

            @staticmethod
            async def get_latest_release(_owner, _name):
                return None

        monkeypatch.setattr("services.release_fetcher.get_github_service", lambda: NoReleases())

        result = await fetch_all_releases(test_db)

        assert result["repos_without_releases"] == 1
        assert result["errors"] == 0
        assert result["new_releases"] == 0

    @pytest.mark.asyncio
    async def test_one_repos_failure_does_not_stop_the_others(self, test_db, monkeypatch):
        for i, name in enumerate(("good", "bad", "other"), start=2):
            test_db.add(Repo(owner="o", name=name, full_name=f"o/{name}",
                             url=f"https://github.com/o/{name}", github_id=i))
        test_db.commit()

        attempted: list[str] = []

        ids = {"good": 2, "bad": 3, "other": 4}

        class Flaky:
            token = "test-token"
            token_rejected = False

            @staticmethod
            async def get_repo(owner, name):
                return {"id": ids[name], "full_name": f"{owner}/{name}"}

            @staticmethod
            async def get_latest_release(_owner, repo_name):
                attempted.append(repo_name)
                if repo_name == "bad":
                    raise RuntimeError("boom")
                return make_release(id=abs(hash(repo_name)) % 10000)

        monkeypatch.setattr("services.release_fetcher.get_github_service", lambda: Flaky())

        result = await fetch_all_releases(test_db)

        assert result["errors"] == 1
        assert result["new_releases"] == 2
        assert sorted(attempted) == ["bad", "good", "other"]


class TestReleasesOfTheRightRepo:
    """版本照 github_id 認出的那個 repo 抓：本機名稱可能過期、舊名已經是別人的（見 get_repo_by_name_or_id）。"""

    @pytest.mark.asyncio
    async def test_a_stale_name_now_held_by_someone_else_uses_the_current_name(self, test_db, monkeypatch):
        test_db.add(Repo(owner="old", name="name", full_name="old/name",
                         url="https://github.com/old/name", github_id=42))
        test_db.commit()
        asked: list[tuple[str, str]] = []

        class Renamed:
            token = "test-token"
            token_rejected = False

            @staticmethod
            async def get_repo(_owner, _name):
                return {"id": 999, "full_name": "old/name"}  # 舊名現在是別人的

            @staticmethod
            async def get_repo_by_id(github_id):
                assert github_id == 42
                return {"id": 42, "full_name": "new/name"}

            @staticmethod
            async def get_latest_release(owner, name):
                asked.append((owner, name))
                return make_release()

        monkeypatch.setattr("services.release_fetcher.get_github_service", lambda: Renamed())

        result = await fetch_all_releases(test_db)

        assert asked == [("new", "name")]
        assert result["new_releases"] == 1

    @pytest.mark.asyncio
    async def test_keeps_the_local_name_when_the_response_has_no_full_name(self, test_db, monkeypatch):
        test_db.add(Repo(owner="o", name="r", full_name="o/r", url="https://github.com/o/r", github_id=5))
        test_db.commit()
        asked: list[tuple[str, str]] = []

        class NoFullName:
            token = "test-token"
            token_rejected = False

            @staticmethod
            async def get_repo(_owner, _name):
                return {"id": 5}

            @staticmethod
            async def get_latest_release(owner, name):
                asked.append((owner, name))
                return None

        monkeypatch.setattr("services.release_fetcher.get_github_service", lambda: NoFullName())

        await fetch_all_releases(test_db)

        assert asked == [("o", "r")]

    @pytest.mark.asyncio
    async def test_a_row_without_github_id_uses_its_own_name(self, test_db, monkeypatch):
        # 沒辦法比對：照本機名稱，不多打一次（主抓取一次就會補上 github_id）
        test_db.add(Repo(owner="o", name="legacy", full_name="o/legacy", url="https://github.com/o/legacy"))
        test_db.commit()
        asked: list[tuple[str, str]] = []

        class NoLookup:
            token = "test-token"
            token_rejected = False

            @staticmethod
            async def get_repo(_owner, _name):
                raise AssertionError("no github_id: nothing to compare")

            @staticmethod
            async def get_latest_release(owner, name):
                asked.append((owner, name))
                return None

        monkeypatch.setattr("services.release_fetcher.get_github_service", lambda: NoLookup())

        result = await fetch_all_releases(test_db)

        assert asked == [("o", "legacy")]
        assert result["errors"] == 0

    @pytest.mark.asyncio
    @pytest.mark.parametrize("fail_at", ["name", "id"])
    @pytest.mark.parametrize("error", [
        GitHubRateLimitError("API rate limit exceeded", status_code=403),
        GitHubAPIError("Service unavailable", status_code=503),
    ])
    async def test_does_not_fall_back_to_the_stale_name_when_the_identity_check_fails(
        self, test_db, monkeypatch, fail_at, error
    ):
        # 確認不了是哪個 repo 時算失敗，不退回用本機名稱抓（舊名可能已經是別人的），也不說成沒有發過版
        test_db.add(Repo(owner="old", name="name", full_name="old/name",
                         url="https://github.com/old/name", github_id=42))
        test_db.commit()
        asked: list[tuple[str, str]] = []

        class Failing:
            token = "test-token"
            token_rejected = False

            @staticmethod
            async def get_repo(_owner, _name):
                if fail_at == "name":
                    raise error
                return {"id": 999, "full_name": "old/name"}  # 舊名現在是別人的

            @staticmethod
            async def get_repo_by_id(_github_id):
                raise error

            @staticmethod
            async def get_latest_release(owner, name):
                asked.append((owner, name))
                return make_release()

        monkeypatch.setattr("services.release_fetcher.get_github_service", lambda: Failing())

        result = await fetch_all_releases(test_db)

        assert asked == []
        assert result["errors"] == 1
        assert result["repos_without_releases"] == 0

    @pytest.mark.asyncio
    async def test_skips_the_identity_check_when_not_signed_in(self, test_db, monkeypatch):
        # 未登入每小時只有 60 次：每個 repo 多一次確認，追蹤二三十個的人就會被推過上限，連主抓取都被限流
        test_db.add(Repo(owner="o", name="r", full_name="o/r", url="https://github.com/o/r", github_id=5))
        test_db.commit()
        asked: list[tuple[str, str]] = []

        class Anonymous:
            token = None
            token_rejected = False

            @staticmethod
            async def get_repo(_owner, _name):
                raise AssertionError("not signed in: no identity check")

            @staticmethod
            async def get_latest_release(owner, name):
                asked.append((owner, name))
                return None

        monkeypatch.setattr("services.release_fetcher.get_github_service", lambda: Anonymous())

        result = await fetch_all_releases(test_db)

        assert asked == [("o", "r")]
        assert result["errors"] == 0

    @pytest.mark.asyncio
    async def test_a_repo_gone_from_github_counts_as_without_releases(self, test_db, monkeypatch):
        # 用 id 也找不到＝已經不在：跟 releases/latest 回 404 一樣當成沒有發過版，不算失敗
        test_db.add(Repo(owner="o", name="gone", full_name="o/gone", url="https://github.com/o/gone", github_id=7))
        test_db.commit()

        class Gone:
            token = "test-token"
            token_rejected = False

            @staticmethod
            async def get_repo(owner, name):
                raise GitHubNotFoundError(f"Resource not found: {owner}/{name}", status_code=404)

            @staticmethod
            async def get_repo_by_id(github_id):
                raise GitHubNotFoundError(f"Resource not found: repositories/{github_id}", status_code=404)

            @staticmethod
            async def get_latest_release(_owner, _name):
                raise AssertionError("should not be asked")

        monkeypatch.setattr("services.release_fetcher.get_github_service", lambda: Gone())

        result = await fetch_all_releases(test_db)

        assert result["errors"] == 0
        assert result["repos_without_releases"] == 1


class TestSkipGuard:
    """3 小時的排程在「開一小時就關掉」的 app 上可能一次都跑不到，所以啟動時也跑一次。

    代價是反覆開關會重掃 94 個 repo，時間戳就是用來擋這個的。
    """

    def test_a_fresh_database_is_not_recent(self, test_db):
        from services.release_fetcher import fetched_recently
        assert fetched_recently(test_db) is False

    def test_a_completed_fetch_marks_the_time(self, test_db, target, monkeypatch):
        import asyncio

        from services.release_fetcher import fetched_recently

        class OneRelease:
            token = None
            token_rejected = False

            @staticmethod
            async def get_latest_release(_owner, _name):
                return make_release()

        monkeypatch.setattr("services.release_fetcher.get_github_service", lambda: OneRelease())
        asyncio.run(fetch_all_releases(test_db))

        assert fetched_recently(test_db) is True

    def test_an_old_stamp_does_not_block_the_next_fetch(self, test_db):
        from datetime import timedelta

        from db.models import AppSettingKey
        from services.release_fetcher import fetched_recently
        from services.settings import set_setting
        from utils.time import utc_now

        set_setting(AppSettingKey.LAST_RELEASE_FETCH_AT,
                    (utc_now() - timedelta(hours=4)).isoformat(), test_db)

        assert fetched_recently(test_db) is False

    @pytest.mark.parametrize("ahead", [timedelta(seconds=1), timedelta(days=1)], ids=["a-second", "a-day"])
    def test_a_stamp_in_the_future_means_fetch(self, test_db, monkeypatch, ahead):
        """寫下時系統時鐘快了、之後校正回來：時間戳在未來，當成該抓了，不是一直當成剛抓過"""
        from db.models import AppSettingKey
        from services.release_fetcher import fetched_recently
        from services.settings import set_setting
        from utils.time import utc_now

        now = utc_now()
        monkeypatch.setattr("services.release_fetcher.utc_now", lambda: now)
        set_setting(AppSettingKey.LAST_RELEASE_FETCH_AT, (now + ahead).isoformat(), test_db)

        assert fetched_recently(test_db) is False

    def test_a_stamp_of_this_very_moment_is_recent(self, test_db, monkeypatch):
        """剛記下、時間還沒走的那一刻算剛抓過：只有真的在未來的才當成該抓了"""
        from db.models import AppSettingKey
        from services.release_fetcher import fetched_recently
        from services.settings import set_setting

        now = datetime(2026, 1, 1, 12, 0, 0)
        set_setting(AppSettingKey.LAST_RELEASE_FETCH_AT, now.isoformat(), test_db)
        monkeypatch.setattr("services.release_fetcher.utc_now", lambda: now)

        assert fetched_recently(test_db) is True

    @pytest.mark.parametrize(
        ("offset_hours", "minutes_ago", "recent"),
        [
            pytest.param(0, 5, True, id="utc"),
            # 照字面的時分比的話，這筆會變成八小時前
            pytest.param(-8, 5, True, id="wall-clock-hours-behind"),
            # 這筆照字面比會落在未來。未來的時間本來就不算剛抓過，所以照字面比在這筆看不出來
            pytest.param(8, 4 * 60, False, id="wall-clock-hours-ahead"),
        ],
    )
    def test_a_stamp_with_an_offset_is_the_same_moment(self, test_db, offset_hours, minutes_ago, recent):
        """記的是 naive 的 UTC，但讀到帶時區的也要照那個時刻比：拿 naive 的現在時間直接相減會丟 TypeError，
        App 啟動與背景收集器那一次就沒有抓版本，時間沒換新，下一次照樣丟"""
        from db.models import AppSettingKey
        from services.release_fetcher import fetched_recently
        from services.settings import set_setting

        at = datetime.now(timezone(timedelta(hours=offset_hours))) - timedelta(minutes=minutes_ago)
        set_setting(AppSettingKey.LAST_RELEASE_FETCH_AT, at.isoformat(), test_db)

        assert fetched_recently(test_db) is recent

    @pytest.mark.parametrize("raw", [
        pytest.param("not a timestamp", id="garbage"),
        pytest.param("0001-01-01T00:00:00+14:00", id="out-of-range-in-utc"),
    ])
    def test_an_unparseable_stamp_means_fetch_rather_than_silence(self, test_db, raw):
        # 壞掉的字串不該讓這個功能永遠靜默——寧可多抓一次
        from db.models import AppSettingKey
        from services.release_fetcher import fetched_recently
        from services.settings import set_setting

        set_setting(AppSettingKey.LAST_RELEASE_FETCH_AT, raw, test_db)

        assert fetched_recently(test_db) is False
