"""
services/context_fetcher.py（情境訊號抓取服務）的測試。
這個模組只抓 Hacker News；新版本也存成情境訊號，由 services/release_fetcher.py 抓，測試在 test_release_fetcher.py。
"""

import asyncio
from datetime import datetime, timezone
from unittest.mock import patch, AsyncMock, MagicMock

import pytest
from sqlalchemy.exc import SQLAlchemyError

from services.context_fetcher import fetch_all_context_signals
# 測試要直接存取模組裡底線開頭的成員
from services import context_fetcher as context_fetcher_module


def create_mock_hn_story(object_id: str, title: str = "Test HN Story") -> MagicMock:
    """建一個測試用的 mock HN 故事。"""
    story = MagicMock()
    story.object_id = object_id
    story.title = title
    story.url = f"https://example.com/{object_id}"
    story.points = 100
    story.num_comments = 50
    story.author = "testuser"
    story.created_at = datetime.now(timezone.utc)
    return story


class TestGetExistingSignalMap:
    """_get_existing_signal_map 函式的測試。"""

    def test_empty_external_ids(self, test_db, mock_repo):
        """external_ids 是空的時回傳空 dict。"""
        result = context_fetcher_module._get_existing_signal_map(
            mock_repo.id, "hacker_news", [], test_db
        )
        assert result == {}

    def test_no_existing_signals(self, test_db, mock_repo):
        """沒有既有訊號時回傳空 dict。"""
        result = context_fetcher_module._get_existing_signal_map(
            mock_repo.id, "hacker_news", ["abc123"], test_db
        )
        assert result == {}


class TestStoreHnSignals:
    """_store_hn_signals 函式的測試。"""

    def test_stores_new_signals(self, test_db, mock_repo):
        """寫入新的 HN 訊號。"""
        from db.models import ContextSignal

        stories = [create_mock_hn_story("hn1"), create_mock_hn_story("hn2")]
        count = context_fetcher_module._store_hn_signals(mock_repo.id, stories, test_db)  # type: ignore[arg-type]

        assert count == 2
        stored = test_db.query(ContextSignal).filter(
            ContextSignal.repo_id == mock_repo.id
        ).all()
        assert len(stored) == 2
        stored_ids = {s.external_id for s in stored}
        assert stored_ids == {"hn1", "hn2"}

    def test_empty_stories(self, test_db, mock_repo):
        """故事清單是空的時寫入 0 筆。"""
        count = context_fetcher_module._store_hn_signals(mock_repo.id, [], test_db)
        assert count == 0


class TestFetchAllContextSignals:
    """fetch_all_context_signals 函式的測試。"""

    @pytest.mark.asyncio
    async def test_processes_all_repos(self, test_db, mock_multiple_repos):
        """追蹤清單裡每個 repo 都去 HN 查一次；都沒失敗時 errors 是 0。"""
        with patch(
            'services.context_fetcher.fetch_hn_mentions', new_callable=AsyncMock
        ) as mock_hn:
            mock_hn.return_value = []

            result = await fetch_all_context_signals(test_db)

            assert sorted(call.args for call in mock_hn.await_args_list) == [
                ("angular", "angular"), ("facebook", "react"), ("vuejs", "vue")]
            assert result["repos_processed"] == 3
            assert result["errors"] == 0

    @pytest.mark.asyncio
    async def test_a_store_failure_is_counted_and_the_batch_continues(
        self, test_db, mock_multiple_repos
    ):
        """寫入失敗要計入 errors，而且不能中斷其他 repo。patch 的是真正會丟 SQLAlchemyError 的寫入那一層。"""
        with patch(
            'services.context_fetcher.fetch_hn_mentions', new_callable=AsyncMock
        ) as mock_hn, patch(
            'services.context_fetcher._store_hn_signals',
            side_effect=SQLAlchemyError("DB write error"),
        ):
            mock_hn.return_value = [create_mock_hn_story("hn1")]

            result = await fetch_all_context_signals(test_db)

        assert result["errors"] == 3
        assert result["repos_processed"] == 3
        assert result["new_hn_signals"] == 0

    @pytest.mark.asyncio
    async def test_one_repos_failure_does_not_stop_the_others(
        self, test_db, mock_multiple_repos
    ):
        """一個 repo（vue）丟出非預期的例外時只算它失敗，其他的照樣去 HN 查、查到的照樣存。

        vue 夾在中間：寫入的迴圈遇到失敗就停的話，排在它後面的 angular 不會存進去。
        """
        from db.models import ContextSignal

        async def _boom_on_vue(_owner: str, name: str):
            if name == "vue":
                raise RuntimeError("Unexpected failure")
            return [create_mock_hn_story(f"hn-{name}")]

        with patch('services.context_fetcher.fetch_hn_mentions', new=_boom_on_vue):
            result = await fetch_all_context_signals(test_db)

        assert result["errors"] == 1
        assert sorted((s.repo_id, s.external_id) for s in test_db.query(ContextSignal).all()) == sorted(
            (r.id, f"hn-{r.name}") for r in mock_multiple_repos if r.name != "vue")


class TestFailedHnQueriesAreCounted:
    @pytest.mark.asyncio
    async def test_a_failed_hn_query_counts_as_an_error(self, test_db, mock_multiple_repos):
        """fetch_hn_mentions 查詢失敗時回 None（不拋例外）：要算成失敗，不能當成「沒有 HN 討論」。

        不算的話，HN 整個掛掉時 errors 是 0，背景收集器的心跳照報 ok。
        """
        async def _vue_fails(_owner: str, name: str):
            return None if name == "vue" else [create_mock_hn_story(f"hn-{name}")]

        with patch('services.context_fetcher.fetch_hn_mentions', new=_vue_fails):
            result = await fetch_all_context_signals(test_db)

        assert result["errors"] == 1
        assert result["repos_processed"] == 3
        assert result["new_hn_signals"] == 2


@pytest.fixture
def many_repos(test_db):
    """夠多的 repo，好讓併發上限真的會卡到。

    只有 3 個的話，「同時在飛最多 5 個」這個斷言不管有沒有 Semaphore 都會過。
    """
    from db.models import Repo

    repos = [
        Repo(
            owner="o", name=f"r{i}", full_name=f"o/r{i}",
            url=f"https://github.com/o/r{i}", github_id=1000 + i,
        )
        for i in range(12)
    ]
    test_db.add_all(repos)
    test_db.commit()
    return repos


class TestFetchAllConcurrency:
    """整批掃描的網路請求要併發，但要有上限。"""

    @pytest.mark.asyncio
    async def test_requests_run_concurrently_but_within_the_cap(self, test_db, many_repos):
        """直接數「同時在飛的最大數」，不量時間。

        牆鐘時間分不出「序列」與「併發但機器很忙」——用時間門檻寫的併發測試
        會因此在 CI 上偽陽性。這裡數的是行為本身。
        """
        in_flight = 0
        peak = 0

        async def _tracked(_owner: str, _name: str):
            nonlocal in_flight, peak
            in_flight += 1
            peak = max(peak, in_flight)
            await asyncio.sleep(0)  # 讓出控制權，其他 coroutine 才進得來
            in_flight -= 1
            return []

        with patch('services.context_fetcher.fetch_hn_mentions', new=_tracked):
            result = await fetch_all_context_signals(test_db)

        assert result["repos_processed"] == 12
        assert peak > 1, "沒有併發：每個 repo 仍在等前一個跑完"
        assert peak <= context_fetcher_module.CONTEXT_FETCH_CONCURRENCY, (
            f"併發沒有上限（同時 {peak} 個）"
        )

    @pytest.mark.asyncio
    async def test_every_fetch_finishes_before_the_first_write(self, test_db, many_repos):
        """網路全部跑完，才開始寫。

        把寫入搬進 coroutine 看起來更快，但 Session 會被多個 coroutine 交錯使用——
        某個 coroutine 的 commit 會把別人才加到一半的東西一起送出去，而且是間歇性的，
        只在真實資料上發作。這裡測的是「gather 完才寫」這個結構，不是測時間。

        不要改成數「同時有幾個 writer」：_store_hn_signals 是同步的，單執行緒 event
        loop 裡它不可能跟自己重疊，那種斷言不管程式怎麼寫都會過。
        """
        fetches_done = 0
        fetches_done_at_first_write: int | None = None

        async def _fetch(_owner: str, name: str):
            nonlocal fetches_done
            await asyncio.sleep(0)
            fetches_done += 1
            return [create_mock_hn_story(f"hn-{name}")]

        def _store(_repo_id, _stories, _db):
            nonlocal fetches_done_at_first_write
            if fetches_done_at_first_write is None:
                fetches_done_at_first_write = fetches_done
            return 1

        with patch('services.context_fetcher.fetch_hn_mentions', new=_fetch), \
             patch.object(context_fetcher_module, '_store_hn_signals', new=_store):
            result = await fetch_all_context_signals(test_db)

        assert result["new_hn_signals"] == 12
        assert fetches_done_at_first_write == 12, (
            f"第一筆寫入時只抓完 {fetches_done_at_first_write} 個——寫入跑進 coroutine 裡了"
        )


class TestHnFetchedRecently:
    """App 啟動與背景收集器看它決定要不要整批查 HN：距上次整批查完（記的是開始的時間）不到排程間隔就不查。"""

    @pytest.mark.asyncio
    async def test_true_right_after_a_scan_writes_its_time(self, test_db, mock_repo):
        """用整批查詢實際寫下的格式（帶時區）判斷：拿 naive 的現在時間直接相減會丟 TypeError"""
        assert context_fetcher_module.hn_fetched_recently(test_db) is False

        with patch('services.context_fetcher.fetch_hn_mentions', new_callable=AsyncMock, return_value=[]):
            await fetch_all_context_signals(test_db)

        assert context_fetcher_module.hn_fetched_recently(test_db) is True

    @pytest.mark.asyncio
    async def test_an_empty_watchlist_is_not_a_scan(self, test_db):
        """追蹤清單空著時沒有查任何 repo：記了的話，之後加入的第一批在間隔內重開 app 或背景收集器都不會查"""
        with patch('services.context_fetcher.fetch_hn_mentions', new_callable=AsyncMock, return_value=[]) as hn:
            await fetch_all_context_signals(test_db)

        hn.assert_not_called()
        assert context_fetcher_module.hn_fetched_recently(test_db) is False

    @pytest.mark.parametrize(
        ("minutes_ago", "recent"),
        [
            pytest.param(29, True, id="within-the-interval"),
            pytest.param(31, False, id="past-the-interval"),
        ],
    )
    def test_compares_against_the_scheduled_interval(self, test_db, minutes_ago, recent):
        from datetime import timedelta

        from constants import CONTEXT_FETCH_INTERVAL_MINUTES
        from db.models import AppSettingKey
        from schemas.time import to_utc_iso
        from services.settings import set_setting
        from utils.time import utc_now

        assert CONTEXT_FETCH_INTERVAL_MINUTES == 30, "前提：參數化的 29／31 分鐘夾著排程間隔"
        set_setting(AppSettingKey.LAST_HN_FETCH_AT, to_utc_iso(utc_now() - timedelta(minutes=minutes_ago)), test_db)

        assert context_fetcher_module.hn_fetched_recently(test_db) is recent

    def test_exactly_one_interval_later_means_scan_again(self, test_db):
        """剛好過了一個排程間隔就該查了"""
        from datetime import timedelta

        from constants import CONTEXT_FETCH_INTERVAL_MINUTES
        from db.models import AppSettingKey
        from schemas.time import to_utc_iso
        from services.settings import set_setting

        now = datetime(2026, 1, 1, 12, 0, 0)
        set_setting(AppSettingKey.LAST_HN_FETCH_AT,
                    to_utc_iso(now - timedelta(minutes=CONTEXT_FETCH_INTERVAL_MINUTES)), test_db)

        with patch("services.context_fetcher.utc_now", return_value=now):
            assert context_fetcher_module.hn_fetched_recently(test_db) is False

    def test_a_time_in_the_future_means_scan_again(self, test_db):
        """寫下時系統時鐘快了一天、之後校正回來：時間戳在未來，當成該查了，不是一直當成剛查過"""
        from datetime import timedelta

        from db.models import AppSettingKey
        from schemas.time import to_utc_iso
        from services.settings import set_setting
        from utils.time import utc_now

        set_setting(AppSettingKey.LAST_HN_FETCH_AT, to_utc_iso(utc_now() + timedelta(days=1)), test_db)

        assert context_fetcher_module.hn_fetched_recently(test_db) is False

    def test_another_offset_is_the_same_moment(self, test_db):
        """比的是那個時刻：五分鐘前用 -08:00 寫，牆上時間比現在早八小時，照樣算剛查過"""
        from datetime import timedelta

        from db.models import AppSettingKey
        from services.settings import set_setting

        five_minutes_ago = datetime.now(timezone.utc) - timedelta(minutes=5)
        set_setting(AppSettingKey.LAST_HN_FETCH_AT,
                    five_minutes_ago.astimezone(timezone(timedelta(hours=-8))).isoformat(), test_db)

        assert context_fetcher_module.hn_fetched_recently(test_db) is True

    @pytest.mark.parametrize("raw", [
        pytest.param("not a timestamp", id="garbage"),
        pytest.param("0001-01-01T00:00:00+14:00", id="out-of-range-in-utc"),
    ])
    def test_an_unreadable_time_means_scan_again(self, test_db, caplog, raw):
        from db.models import AppSettingKey
        from services.settings import set_setting

        set_setting(AppSettingKey.LAST_HN_FETCH_AT, raw, test_db)

        assert context_fetcher_module.hn_fetched_recently(test_db) is False
        assert any(raw in r.getMessage() for r in caplog.records)
