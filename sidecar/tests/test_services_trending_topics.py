"""
熱門主題的計算邏輯。

這裡守的是 compute_trending_topics 的邏輯：只測模組常數與快取存取的話，下面五個突變全部存活——
heat 分子分母顛倒、結果反向排序、交集改聯集、候選排序反轉、
global_count 為 0 也照算。

這裡的重點是 heat 的**方向**。heat = 取樣數 / 全站總量，量的是「這個主題
在最近新建的 repo 裡有多超額」——顛倒之後會選出「整體很大但最近沒人用」
的老牌主題，而清單上只是一排主題名稱，使用者看不出哪個版本是對的。
這個功能存在的意義正是使用者分不出來，所以「人會自己審核」不構成防護。

它產出的主題會經由 TrendingTopics 的 onAdd 進入興趣清單，而興趣清單是
For You feed 的評分輸入。
"""
import asyncio
import json
from contextlib import contextmanager
from datetime import datetime
from typing import cast
from unittest.mock import AsyncMock, patch

import pytest

from db.models import AppSettingKey
from services import trending_topics
from services.github import GitHubService
from services.settings import set_setting
from services.trending_topics import (
    TrendingTopic,
    compute_trending_topics,
    load_cached,
    load_progress,
    refresh_trending_topics,
    save_progress,
)


def _run(db, *, head, tail, global_counts):
    """用受控的取樣結果與全站總量跑一次計算。"""
    async def fake_sample(_github, facet, _created_after, _on_progress, **_kwargs):
        return head if facet == ">=100" else tail

    async def fake_probe(_github, query, **_kwargs):
        topic = query.removeprefix("topic:")
        return {"total_count": global_counts.get(topic, 0)}

    with patch("services.trending_topics._sample_facet", new=fake_sample), \
         patch("services.trending_topics._paced_search", new=fake_probe), \
         patch("services.trending_topics._load_global_cache", return_value={}), \
         patch("services.trending_topics._save_global_cache"):
        import asyncio
        return asyncio.run(compute_trending_topics(db, AsyncMock()))


class TestHeatDirection:
    def test_a_small_topic_with_many_new_repos_outranks_a_huge_established_one(self, test_db):
        """兩個主題取樣數相同，全站總量小的才是「在竄升」。

        niche：全站 1,000 個 repo，最近 60 天的樣本裡出現 20 次
        giant：全站 500,000 個 repo，同樣出現 20 次
        後者只是本來就大。heat 顛倒的話 giant 會排到第一。
        """
        results = _run(
            test_db,
            head={"niche": 10, "giant": 10},
            tail={"niche": 10, "giant": 10},
            global_counts={"niche": 1_000, "giant": 500_000},
        )

        assert [r.topic for r in results] == ["niche", "giant"]
        assert results[0].heat > results[1].heat

    def test_heat_is_the_sample_share_of_the_global_total(self, test_db):
        """具體數值，不只是順序——顛倒之後順序可能碰巧相同，數值不會。"""
        results = _run(test_db, head={"x": 5}, tail={"x": 5},
                       global_counts={"x": 10_000})

        # (5+5) / 10000 * 100000 = 100.0
        assert results[0].heat == pytest.approx(100.0)


class TestCandidateSelection:
    def test_a_topic_in_only_one_facet_is_dropped(self, test_db):
        """交集而非聯集：只在單一切面出現的主題被排除。

        兩個切面（star >=100 與 30..99）都出現過，才算是跨規模的真實訊號，
        而不是某一段搜尋結果的抽樣雜訊。
        """
        results = _run(
            test_db,
            head={"both": 5, "head_only": 99},
            tail={"both": 5, "tail_only": 99},
            global_counts={"both": 1_000, "head_only": 1_000, "tail_only": 1_000},
        )

        assert [r.topic for r in results] == ["both"]

    def test_topics_with_no_global_count_are_dropped_not_divided_by_zero(self, test_db):
        """查不到全站總量的主題要跳過。照算的話會除以零。"""
        results = _run(test_db, head={"known": 5, "unknown": 5},
                       tail={"known": 5, "unknown": 5},
                       global_counts={"known": 1_000})  # unknown 回 0

        assert [r.topic for r in results] == ["known"]

    def test_truncation_keeps_the_most_sampled_candidates_not_the_least(self, test_db):
        """候選超過 MAX_CANDIDATES 時，留下的必須是取樣數最多的那批。

        本檔前面幾條測試的候選都只有一兩個，遠低於上限 30——截斷根本不會
        發生，所以「候選排序寫反」對它們是隱形的（實測那個突變在只有這幾條
        時仍然全綠）。要看得見截斷，候選數就得超過上限。
        """
        n = 35
        head = {f"t{i:02d}": (n - i) for i in range(n)}
        tail = dict(head)
        globals_ = {t: 10_000 for t in head}

        results = _run(test_db, head=head, tail=tail, global_counts=globals_)
        topics = [r.topic for r in results]

        # 取樣最多的 t00 必須活下來；排序寫反的話它會第一個被截掉
        assert topics[0] == "t00"
        # 取樣最少的 t34 不在結果裡。候選排序寫反時這行照樣成立，抓得到寫反的是上一行
        assert "t34" not in topics

    def test_no_overlap_between_facets_yields_nothing_rather_than_guessing(self, test_db):
        results = _run(test_db, head={"a": 5}, tail={"b": 5},
                       global_counts={"a": 100, "b": 100})
        assert results == []


class TestGlobalCountCache:
    """全站總量存著不必每次重查，但每個詞各自算日期：超過 GLOBAL_COUNT_TTL_DAYS（7）天的要重查。"""

    @staticmethod
    def _refresh(db, monkeypatch, *, day: int, totals: dict[str, int]) -> tuple[list[str], dict[str, int]]:
        """在 8 月 day 日重算一次，候選就是 totals 的那幾個詞、值是當天 GitHub 上的總量。
        回傳 (這次問了 GitHub 哪幾個詞的總量, 結果用的總量)"""
        asked: list[str] = []

        async def fake_sample(*_args, **_kwargs):
            return dict.fromkeys(totals, 5)

        async def fake_search(_github, query, **_kwargs):
            topic = query.removeprefix("topic:")
            asked.append(topic)
            return {"total_count": totals[topic]}

        monkeypatch.setattr(trending_topics, "_sample_facet", fake_sample)
        monkeypatch.setattr(trending_topics, "_paced_search", fake_search)
        monkeypatch.setattr(trending_topics, "utc_now", lambda: datetime(2026, 8, day))
        results = asyncio.run(compute_trending_topics(db, AsyncMock()))
        return asked, {r.topic: r.global_count for r in results}

    def test_a_new_topic_does_not_keep_the_old_totals_alive(self, test_db, monkeypatch):
        """每次重算多半有新的詞：整份共用一個日期的話，舊詞的總量會一直被當成剛查的、永遠不更新。"""
        assert self._refresh(test_db, monkeypatch, day=1, totals={"mcp": 100}) == (["mcp"], {"mcp": 100})

        day_5 = self._refresh(test_db, monkeypatch, day=5, totals={"mcp": 200, "agents": 50})
        assert day_5 == (["agents"], {"mcp": 100, "agents": 50})

        # 查新的詞時，還沒到期的舊總量留著
        day_6 = self._refresh(test_db, monkeypatch, day=6, totals={"mcp": 210, "agents": 55})
        assert day_6 == ([], {"mcp": 100, "agents": 50})

        day_9 = self._refresh(test_db, monkeypatch, day=9, totals={"mcp": 300, "agents": 60})
        assert day_9 == (["mcp"], {"mcp": 300, "agents": 50})

    def test_a_total_is_good_from_the_same_day_to_the_seventh(self, test_db, monkeypatch):
        self._refresh(test_db, monkeypatch, day=1, totals={"mcp": 100})

        assert self._refresh(test_db, monkeypatch, day=1, totals={"mcp": 200}) == ([], {"mcp": 100})
        assert self._refresh(test_db, monkeypatch, day=8, totals={"mcp": 300}) == ([], {"mcp": 100})

    def test_a_total_dated_in_the_future_is_asked_again(self, test_db, monkeypatch):
        """電腦的時鐘快了、之後校正回來：等到那個日期再過 7 天才重查的話，舊總量會用很久。"""
        self._refresh(test_db, monkeypatch, day=20, totals={"mcp": 100})

        assert self._refresh(test_db, monkeypatch, day=2, totals={"mcp": 300}) == (["mcp"], {"mcp": 300})

    @pytest.mark.parametrize("stored", [
        pytest.param(json.dumps({"cached_at": "2026-08-01", "counts": {"mcp": 100}}), id="written by 1.2.0"),
        pytest.param("not json", id="damaged"),
    ])
    def test_a_cache_without_dates_per_topic_is_asked_again(self, test_db, monkeypatch, stored):
        """1.2.0 存的那份整份只有一個日期，不知道每個詞是哪天查的；壞掉的也一樣，重查就好、不能讓功能壞掉。"""
        set_setting(AppSettingKey.TRENDING_GLOBAL_COUNTS, stored, test_db)

        assert self._refresh(test_db, monkeypatch, day=2, totals={"mcp": 300}) == (["mcp"], {"mcp": 300})


def _press(label: str) -> GitHubService:
    """當成 github 參數傳進去的標籤：假的計算記下它，看得出是哪一次按下的那一輪在跑"""
    return cast(GitHubService, label)


class TestOneRefreshAtATime:
    """重算同時只跑一輪：前端等到逾時就中止請求、按鈕又能按，但後端那一輪照樣跑完。

    再按時另外開一輪的話，兩輪各自把取樣與全站總量搜一遍，多用一倍與每日推薦、探索搜尋共用的搜尋配額。
    """

    @pytest.fixture(autouse=True)
    def no_run_in_progress(self, monkeypatch):
        monkeypatch.setattr(trending_topics, "_running_refresh", None)

    @staticmethod
    def _runs(test_db, outcome):
        """把計算換成等 release 才結束的假的；回傳 (每次計算拿到的 github, started, release, patches)"""
        calls: list[object] = []
        started = asyncio.Event()
        release = asyncio.Event()

        async def fake_compute(db, github, on_progress=None):
            calls.append(github)
            if on_progress:
                on_progress("sampling", 1, 6)
            started.set()
            await release.wait()
            if isinstance(outcome, Exception):
                raise outcome
            return outcome

        @contextmanager
        def same_session():
            yield test_db

        patches = (
            patch("services.trending_topics.compute_trending_topics", new=fake_compute),
            patch("services.trending_topics.get_db_session", new=same_session),
        )
        return calls, started, release, patches

    def test_pressing_again_while_one_is_running_waits_for_it(self, test_db):
        topics = [TrendingTopic("claude", sample_count=12, global_count=900, heat=1333.3)]
        calls, started, release, (p1, p2) = self._runs(test_db, topics)

        async def scenario():
            first = asyncio.create_task(refresh_trending_topics(_press("first press")))
            await started.wait()
            second = asyncio.create_task(refresh_trending_topics(_press("second press")))
            await asyncio.sleep(0)
            # 第二個在等，還沒有結果
            assert not second.done()
            release.set()
            return await asyncio.gather(first, second)

        with p1, p2:
            first_result, second_result = asyncio.run(scenario())

        assert calls == ["first press"]
        assert first_result == second_result
        assert first_result[0] == topics
        assert load_cached(test_db)[0][0]["topic"] == "claude"

    def test_pressing_after_it_finished_runs_again(self, test_db):
        calls, _started, release, (p1, p2) = self._runs(test_db, [])
        release.set()

        async def scenario():
            await refresh_trending_topics(_press("first press"))
            await refresh_trending_topics(_press("second press"))

        with p1, p2:
            asyncio.run(scenario())

        assert calls == ["first press", "second press"]

    def test_a_failed_run_fails_for_everyone_waiting_and_the_next_press_runs_again(self, test_db):
        calls, started, release, (p1, p2) = self._runs(test_db, RuntimeError("GitHub is down"))

        async def scenario():
            first = asyncio.create_task(refresh_trending_topics(_press("first press")))
            await started.wait()
            second = asyncio.create_task(refresh_trending_topics(_press("second press")))
            await asyncio.sleep(0)
            release.set()
            results = await asyncio.gather(first, second, return_exceptions=True)
            assert [type(r) for r in results] == [RuntimeError, RuntimeError]
            # 失敗了也要清進度，否則前端以為還在跑
            assert load_progress(test_db) is None
            await refresh_trending_topics(_press("third press"))

        with p1, p2, pytest.raises(RuntimeError):
            asyncio.run(scenario())

        assert calls == ["first press", "third press"]

    def test_a_run_does_not_start_with_the_progress_of_a_killed_one(self, test_db):
        """重算途中 app 被強制結束，進度會留在資料庫：下一次按更新時，不能先顯示那一輪的「28/30」。"""
        save_progress(test_db, "counting", 28, 30)
        at_the_start: list[dict | None] = []

        async def fake_compute(db, _github, on_progress=None):
            at_the_start.append(load_progress(db))
            return []

        @contextmanager
        def same_session():
            yield test_db

        with patch("services.trending_topics.compute_trending_topics", new=fake_compute), \
             patch("services.trending_topics.get_db_session", new=same_session):
            asyncio.run(refresh_trending_topics(_press("press")))

        assert at_the_start == [None]

    def test_a_waiting_request_cancelled_does_not_stop_the_run(self, test_db):
        topics = [TrendingTopic("claude", sample_count=12, global_count=900, heat=1333.3)]
        calls, started, release, (p1, p2) = self._runs(test_db, topics)

        async def scenario():
            first = asyncio.create_task(refresh_trending_topics(_press("first press")))
            await started.wait()
            second = asyncio.create_task(refresh_trending_topics(_press("second press")))
            await asyncio.sleep(0)
            first.cancel()
            await asyncio.sleep(0)
            release.set()
            return await second

        with p1, p2:
            result = asyncio.run(scenario())

        assert calls == ["first press"]
        assert result[0] == topics
        assert load_cached(test_db)[0][0]["topic"] == "claude"
        assert load_progress(test_db) is None

