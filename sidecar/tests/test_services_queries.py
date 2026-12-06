"""
services/queries.py 的共用讀取函式。

這裡守的是「取哪一筆」這種壞掉會安靜的事：get_snapshot_for_repo 取到最舊
的一筆，星數會變成有史以來的第一個值，而畫面上那仍然是一個合理的數字。
掃描時把 desc() 改成 asc()，760 個測試全綠。
"""
from datetime import timedelta

import pytest

from constants import SignalType
from db.models import RepoSnapshot, Signal
from services.queries import get_signal_value, get_snapshot_for_repo
from utils.time import utc_now, utc_today


def _seed(db, repo_id: int, pairs):
    now = utc_now()
    today = utc_today()
    for days_ago, stars in pairs:
        db.add(RepoSnapshot(
            repo_id=repo_id, stars=stars, forks=0, watchers=0, open_issues=0,
            snapshot_date=today - timedelta(days=days_ago),
            fetched_at=now - timedelta(days=days_ago),
        ))
    db.commit()


class TestGetSnapshotForRepo:
    def test_returns_the_newest_snapshot_not_the_oldest(self, test_db, mock_repo):
        # 刻意讓最舊的那筆星數最高，這樣「取錯」不會剛好也答對
        _seed(test_db, mock_repo.id, [(10, 9000), (5, 1500), (0, 2000)])

        snap = get_snapshot_for_repo(mock_repo.id, test_db)

        assert snap is not None
        assert snap.stars == 2000, "應取今天那筆，不是最舊的 9000"
        assert snap.snapshot_date == utc_today()

    def test_returns_none_when_the_repo_has_no_snapshots(self, test_db, mock_repo):
        assert get_snapshot_for_repo(mock_repo.id, test_db) is None

    def test_preloaded_map_wins_over_the_query(self, test_db, mock_repo):
        """snapshot_map 是批次路徑的預載結果，命中時不該再打 DB。

        兩條路徑取到不同答案的話，批次與單筆會給出不一致的訊號，而且
        沒有任何錯誤會浮出來。
        """
        _seed(test_db, mock_repo.id, [(0, 2000)])
        preloaded = RepoSnapshot(
            repo_id=mock_repo.id, stars=7777, forks=0, watchers=0, open_issues=0,
            snapshot_date=utc_today(), fetched_at=utc_now(),
        )

        snap = get_snapshot_for_repo(mock_repo.id, test_db, {mock_repo.id: preloaded})

        assert snap is not None
        assert snap.stars == 7777

    def test_a_map_without_the_repo_means_no_snapshot_without_asking_the_database(
        self, test_db, mock_repo, count_queries
    ):
        """預載的 map 是對整批 repo 讀的：裡面沒有這個 repo 就是它沒有快照，不再逐筆回查
        （批次偵測時沒有快照的 repo 每個都會多查一次）。也不能拿到別的 repo 的快照。"""
        other = RepoSnapshot(repo_id=99999, stars=1, forks=0, watchers=0, open_issues=0, snapshot_date=utc_today())

        with count_queries() as statements:
            snap = get_snapshot_for_repo(mock_repo.id, test_db, {99999: other})

        assert snap is None
        assert statements == []


class TestGetSignalValue:
    def _velocity(self, db, repo_id: int, value: float) -> None:
        db.add(Signal(repo_id=repo_id, signal_type=SignalType.VELOCITY, value=value))
        db.commit()

    def test_reads_the_database_without_a_map(self, test_db, mock_repo):
        self._velocity(test_db, mock_repo.id, 12.5)

        assert get_signal_value(mock_repo.id, SignalType.VELOCITY, test_db) == 12.5
        assert get_signal_value(mock_repo.id, SignalType.ACCELERATION, test_db) is None

    def test_preloaded_map_wins_over_the_query(self, test_db, mock_repo, count_queries):
        self._velocity(test_db, mock_repo.id, 12.5)

        with count_queries() as statements:
            value = get_signal_value(mock_repo.id, SignalType.VELOCITY, test_db,
                                     {mock_repo.id: {SignalType.VELOCITY: 7.0}})

        assert value == 7.0
        assert statements == []

    @pytest.mark.parametrize(
        "make_map",
        [
            pytest.param(lambda _repo_id: {}, id="repo-not-in-map"),
            pytest.param(lambda _repo_id: {99999: {SignalType.VELOCITY: 7.0}}, id="only-another-repo"),
            pytest.param(lambda repo_id: {repo_id: {SignalType.ACCELERATION: 3.0}}, id="repo-without-this-type"),
        ],
    )
    def test_a_map_without_the_value_means_no_signal_without_asking_the_database(
        self, test_db, mock_repo, count_queries, make_map
    ):
        """預載的 map 是對整批 repo 讀的：沒有這個值就是沒有這個訊號，不再逐筆回查。"""
        self._velocity(test_db, mock_repo.id, 12.5)

        with count_queries() as statements:
            value = get_signal_value(mock_repo.id, SignalType.VELOCITY, test_db, make_map(mock_repo.id))

        assert value is None
        assert statements == []
