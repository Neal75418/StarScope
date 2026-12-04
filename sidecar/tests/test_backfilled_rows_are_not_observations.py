"""星數歷史回填新建的快照只有星數是那一天的：forks、watchers、open_issues 寫 0，寫入時間是回填當下。

抓取寫下的快照（觀測列）寫入時間跟快照日期是同一個 UTC 日，回填的列不是。讀 forks、open_issues 與上次抓取時間
要用觀測列：否則趨勢頁的 forks／issues 變化量拿 0 當基準，比較頁的線在回填的日子往下掉或整條不見，匯出的 forks
是 0，追蹤清單的上次抓取時間（摘要的過期數、重新整理有沒有抓到）變成回填當下，排程把回填過的 repo 當成剛抓過而跳過。
"""

import logging
from datetime import datetime, time, timedelta

from db.models import Repo, RepoSnapshot
from utils.time import utc_now, utc_today


def _observed(db, repo, days_ago: int, stars: int, forks: int, issues: int) -> None:
    day = utc_today() - timedelta(days=days_ago)
    db.add(RepoSnapshot(repo_id=repo.id, snapshot_date=day, stars=stars, forks=forks, watchers=forks,
                        open_issues=issues, fetched_at=datetime.combine(day, time(3))))


def _backfilled(db, repo, days_ago: int, stars: int) -> None:
    db.add(RepoSnapshot(repo_id=repo.id, snapshot_date=utc_today() - timedelta(days=days_ago), stars=stars, forks=0,
                        watchers=0, open_issues=0, fetched_at=utc_now()))


def _observed_then_backfilled(db, repo) -> None:
    """五天前與昨天是回填的，三天前、兩天前是抓到的；今天還沒抓"""
    _backfilled(db, repo, 5, 95)
    _observed(db, repo, 3, 100, 10, 4)
    _observed(db, repo, 2, 101, 11, 5)
    _backfilled(db, repo, 1, 103)
    db.commit()


def test_python_and_sql_agree_on_which_rows_are_observed(test_db, mock_repo):
    _observed_then_backfilled(test_db, mock_repo)
    today = utc_today()

    in_sql = [d for (d,) in test_db.query(RepoSnapshot.snapshot_date).filter(RepoSnapshot.observed)
              .order_by(RepoSnapshot.snapshot_date)]
    in_python = sorted(s.snapshot_date for s in test_db.query(RepoSnapshot).all() if s.observed)

    assert in_sql == in_python == [today - timedelta(days=3), today - timedelta(days=2)]


def test_a_fetch_at_midnight_is_an_observation(test_db, mock_repo):
    from unittest.mock import patch

    from services.snapshot import create_or_update_snapshot

    just_before = datetime(2026, 8, 15, 23, 59, 59, 999999)
    with patch("services.snapshot.utc_now", side_effect=[just_before, just_before + timedelta(microseconds=2)]):
        create_or_update_snapshot(mock_repo, {"stargazers_count": 5, "forks_count": 1}, test_db)

    row = test_db.query(RepoSnapshot).one()
    assert (row.snapshot_date, row.observed) == (just_before.date(), True)
    assert test_db.query(RepoSnapshot).filter(RepoSnapshot.observed).count() == 1


class TestBackfillDoesNotWriteToday:
    def test_today_is_left_to_the_fetch(self, test_db, mock_repo):
        from routers.star_history import _create_snapshots_from_history

        today = utc_today()

        created = _create_snapshots_from_history(test_db, mock_repo.id, {today - timedelta(days=1): 5, today: 7})

        assert created == 1
        assert [s.snapshot_date for s in test_db.query(RepoSnapshot).all()] == [today - timedelta(days=1)]

    def test_todays_observation_still_takes_a_higher_count(self, test_db, mock_repo):
        from routers.star_history import _create_snapshots_from_history

        _observed(test_db, mock_repo, 0, 5, 2, 1)
        test_db.commit()

        assert _create_snapshots_from_history(test_db, mock_repo.id, {utc_today(): 7}) == 1

        row = test_db.query(RepoSnapshot).one()
        assert (row.stars, row.forks, row.observed) == (7, 2, True)


class TestTheWatchlistEntry:
    def test_forks_and_fetch_time_come_from_the_last_observation(self, client, test_db, mock_repo):
        _observed_then_backfilled(test_db, mock_repo)

        listed = client.get("/api/repos").json()["data"]["repos"][0]
        single = client.get(f"/api/repos/{mock_repo.id}").json()["data"]

        for repo in (listed, single):
            assert repo["stars"] == 103
            assert repo["forks"] == 11
            assert repo["last_fetched"].startswith(str(utc_today() - timedelta(days=2)))

    def test_a_repo_only_backfilled_shows_its_stars_without_forks(self, client, test_db, mock_repo):
        _backfilled(test_db, mock_repo, 1, 42)
        test_db.commit()

        repo = client.get("/api/repos").json()["data"]["repos"][0]

        assert (repo["stars"], repo["forks"], repo["last_fetched"]) == (42, None, None)


def test_the_export_takes_forks_from_the_last_observation(client, test_db, mock_repo):
    _observed_then_backfilled(test_db, mock_repo)

    repo = client.get("/api/export/watchlist.json").json()["repos"][0]

    assert (repo["stars"], repo["forks"]) == (103, 11)


class TestTheComparison:
    def _points(self, client, test_db, repo_id: int, normalize: bool) -> list[dict]:
        """比較頁至少要兩個 repo：另一個沒有快照"""
        other = Repo(owner="other", name="repo", full_name="other/repo", url="https://github.com/other/repo",
                     github_id=99)
        test_db.add(other)
        test_db.commit()
        response = client.post("/api/comparison/chart",
                               json={"repo_ids": [repo_id, other.id], "time_range": "7d", "normalize": normalize})
        points: list[dict] = response.json()["data"]["repos"][0]["data_points"]
        return points

    def test_backfilled_days_have_no_forks_or_issues(self, client, test_db, mock_repo):
        _observed_then_backfilled(test_db, mock_repo)

        points = self._points(client, test_db, mock_repo.id, normalize=False)

        assert [p["stars"] for p in points] == [95, 100, 101, 103]
        assert [p["forks"] for p in points] == [None, 10, 11, None]
        assert [p["open_issues"] for p in points] == [None, 4, 5, None]

    def test_forks_and_issues_are_compared_with_the_first_observation(self, client, test_db, mock_repo):
        _observed_then_backfilled(test_db, mock_repo)

        points = self._points(client, test_db, mock_repo.id, normalize=True)

        assert [p["forks"] for p in points] == [None, 0.0, 10.0, None]
        assert [p["open_issues"] for p in points] == [None, 0.0, 25.0, None]
        # 星數照舊以第一列為基期：回填的星數是那一天的
        assert points[0]["stars"] == 0.0


class TestForkAndIssueDeltas:
    def test_a_backfilled_row_is_not_a_baseline(self, test_db, mock_repo):
        from constants import SignalType
        from services.analyzer import calculate_signals

        _observed(test_db, mock_repo, 0, 200, 50, 9)
        _backfilled(test_db, mock_repo, 7, 150)
        _backfilled(test_db, mock_repo, 30, 100)
        test_db.commit()

        signals = calculate_signals(mock_repo.id, test_db)

        for delta in (SignalType.FORKS_DELTA_7D, SignalType.ISSUES_DELTA_7D,
                      SignalType.FORKS_DELTA_30D, SignalType.ISSUES_DELTA_30D):
            assert delta not in signals
        assert (signals[SignalType.STARS_DELTA_7D], signals[SignalType.STARS_DELTA_30D]) == (50, 100)

    def test_the_observation_before_it_is_the_baseline(self, test_db, mock_repo):
        from constants import SignalType
        from services.analyzer import calculate_signals

        _observed(test_db, mock_repo, 0, 200, 50, 9)
        _backfilled(test_db, mock_repo, 7, 150)
        _observed(test_db, mock_repo, 8, 140, 40, 6)
        _backfilled(test_db, mock_repo, 30, 100)
        _observed(test_db, mock_repo, 31, 90, 30, 2)
        test_db.commit()

        signals = calculate_signals(mock_repo.id, test_db)

        assert (signals[SignalType.FORKS_DELTA_7D], signals[SignalType.ISSUES_DELTA_7D]) == (10, 3)
        assert (signals[SignalType.FORKS_DELTA_30D], signals[SignalType.ISSUES_DELTA_30D]) == (20, 7)


def test_a_backfilled_repo_is_not_skipped_as_just_fetched(test_db, mock_repo):
    from services.scheduler import _build_need_fetch_query

    _backfilled(test_db, mock_repo, 1, 42)
    test_db.commit()

    built = _build_need_fetch_query(test_db, 30, logging.LoggerAdapter(logging.getLogger(__name__), {}), "test")

    assert built is not None
    assert [r.id for r in built[0].all()] == [mock_repo.id]


def test_a_repo_fetched_just_now_is_still_skipped(test_db, mock_repo):
    from services.scheduler import _build_need_fetch_query

    _observed(test_db, mock_repo, 0, 5, 1, 1)
    test_db.commit()
    test_db.query(RepoSnapshot).update({RepoSnapshot.fetched_at: utc_now()})
    test_db.commit()

    built = _build_need_fetch_query(test_db, 30, logging.LoggerAdapter(logging.getLogger(__name__), {}), "test")

    assert built is not None
    assert built[0].all() == []
