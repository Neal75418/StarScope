"""
services/queries.py 從預載 map 取值的函式。

get_snapshot_for_repo／get_signal_value 只看 detect_all 對整批 repo 預載的 map：裡面沒有就是沒有，
也不能拿到別的 repo 的值。「最新一筆」是預載時決定的，守在 test_services_anomaly_detector 的
test_batch_path_reads_the_newest_snapshot_not_the_oldest。
"""
import pytest

from constants import SignalType
from db.models import RepoSnapshot
from services.queries import get_signal_value, get_snapshot_for_repo
from utils.time import utc_now, utc_today

REPO_ID = 1


def _snapshot(repo_id: int, stars: int) -> RepoSnapshot:
    return RepoSnapshot(repo_id=repo_id, stars=stars, forks=0, watchers=0, open_issues=0,
                        snapshot_date=utc_today(), fetched_at=utc_now())


class TestGetSnapshotForRepo:
    def test_returns_this_repos_preloaded_snapshot(self):
        preloaded = _snapshot(REPO_ID, 7777)

        assert get_snapshot_for_repo(REPO_ID, {REPO_ID: preloaded}) is preloaded

    def test_a_map_without_the_repo_means_no_snapshot(self):
        """預載的 map 是對整批 repo 讀的：裡面沒有這個 repo 就是它沒有快照。也不能拿到別的 repo 的快照。"""
        other = _snapshot(99999, 1)

        assert get_snapshot_for_repo(REPO_ID, {99999: other}) is None


class TestGetSignalValue:
    def test_returns_this_repos_preloaded_value(self):
        signal_map: dict[int, dict[str, float]] = {REPO_ID: {SignalType.VELOCITY: 7.0}, 99999: {SignalType.VELOCITY: 3.0}}

        assert get_signal_value(REPO_ID, SignalType.VELOCITY, signal_map) == 7.0

    @pytest.mark.parametrize(
        "make_map",
        [
            pytest.param(lambda _repo_id: {}, id="repo-not-in-map"),
            pytest.param(lambda _repo_id: {99999: {SignalType.VELOCITY: 7.0}}, id="only-another-repo"),
            pytest.param(lambda repo_id: {repo_id: {SignalType.ACCELERATION: 3.0}}, id="repo-without-this-type"),
        ],
    )
    def test_a_map_without_the_value_means_no_signal(self, make_map):
        """預載的 map 是對整批 repo 讀的：沒有這個值就是沒有這個訊號。"""
        assert get_signal_value(REPO_ID, SignalType.VELOCITY, make_map(REPO_ID)) is None
