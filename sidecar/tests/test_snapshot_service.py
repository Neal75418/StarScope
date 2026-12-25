"""services/snapshot.py 的測試：create_or_update_snapshot 與 update_repo_from_github。"""

from datetime import timedelta
from unittest.mock import MagicMock

import pytest

from constants import SignalType
from db.models import RepoSnapshot, Signal
from services.snapshot import create_or_update_snapshot, update_repo_from_github
from utils.time import utc_today


# ── Fixtures ──────────────────────────────────────────────


SAMPLE_GITHUB_DATA = {
    "stargazers_count": 5000,
    "forks_count": 300,
    "subscribers_count": 120,
    "open_issues_count": 42,
    "description": "Updated description",
    "language": "TypeScript",
}


# ── create_or_update_snapshot ─────────────────────────────


def _today_snapshot(db, repo_id) -> RepoSnapshot:
    """upsert 不回傳 ORM 物件（原子寫入沒有東西可回），驗證一律查 DB——
    這本來就更誠實：驗的是實際存了什麼，不是函式想像自己存了什麼。"""
    snap: RepoSnapshot = (
        db.query(RepoSnapshot)
        .filter(RepoSnapshot.repo_id == repo_id,
                RepoSnapshot.snapshot_date == utc_today())
        .one()
    )
    return snap


class TestCreateOrUpdateSnapshot:
    """create_or_update_snapshot 的測試。"""

    def test_creates_new_snapshot(self, test_db, mock_repo):
        """首次呼叫應建立新快照。"""
        create_or_update_snapshot(mock_repo, SAMPLE_GITHUB_DATA, test_db)

        snapshot = _today_snapshot(test_db, mock_repo.id)
        assert snapshot.repo_id == mock_repo.id
        assert snapshot.stars == 5000
        assert snapshot.forks == 300
        assert snapshot.watchers == 120  # subscribers_count
        assert snapshot.open_issues == 42
        assert snapshot.snapshot_date == utc_today()

    def test_updates_existing_snapshot_same_day(self, test_db, mock_repo):
        """同一天重複呼叫應更新現有快照，不建立新的。"""
        # 第一次建立
        create_or_update_snapshot(mock_repo, SAMPLE_GITHUB_DATA, test_db)
        test_db.flush()

        # 第二次更新
        updated_data = {**SAMPLE_GITHUB_DATA, "stargazers_count": 6000}
        create_or_update_snapshot(mock_repo, updated_data, test_db)

        assert _today_snapshot(test_db, mock_repo.id).stars == 6000

        count = (
            test_db.query(RepoSnapshot)
            .filter(
                RepoSnapshot.repo_id == mock_repo.id,
                RepoSnapshot.snapshot_date == utc_today(),
            )
            .count()
        )
        assert count == 1

    def test_handles_missing_fields(self, test_db, mock_repo):
        """缺少欄位時應預設為 0。"""
        create_or_update_snapshot(mock_repo, {}, test_db)

        snapshot = _today_snapshot(test_db, mock_repo.id)
        assert snapshot.stars == 0
        assert snapshot.forks == 0
        assert snapshot.watchers == 0
        assert snapshot.open_issues == 0

    def test_uses_subscribers_count_for_watchers(self, test_db, mock_repo):
        """watchers 應使用 subscribers_count（真正的 watcher 欄位）。"""
        data = {"subscribers_count": 999, "watchers_count": 111}
        create_or_update_snapshot(mock_repo, data, test_db)

        assert _today_snapshot(test_db, mock_repo.id).watchers == 999


# ── update_repo_from_github ───────────────────────────────


class TestUpdateRepoFromGithub:
    """update_repo_from_github 的測試。

    calculate_signals 用 monkeypatch 換掉，不用 @patch decorator：decorator 注入的參數
    會跟 pytest fixture 混在同一個簽名裡，PyCharm 數不清哪些是 @patch 的。
    """

    def test_updates_metadata(self, monkeypatch, test_db, mock_repo):
        """應更新 repo 的 description 和 language。"""
        monkeypatch.setattr("services.snapshot.calculate_signals", MagicMock())
        update_repo_from_github(mock_repo, SAMPLE_GITHUB_DATA, test_db)

        assert mock_repo.description == "Updated description"
        assert mock_repo.language == "TypeScript"

    def test_creates_snapshot(self, monkeypatch, test_db, mock_repo):
        """應建立快照。"""
        monkeypatch.setattr("services.snapshot.calculate_signals", MagicMock())
        update_repo_from_github(mock_repo, SAMPLE_GITHUB_DATA, test_db)

        snapshots = (
            test_db.query(RepoSnapshot)
            .filter(RepoSnapshot.repo_id == mock_repo.id)
            .all()
        )
        assert len(snapshots) == 1
        assert snapshots[0].stars == 5000

    def test_calls_calculate_signals(self, monkeypatch, test_db, mock_repo):
        """應呼叫 calculate_signals 重新計算訊號。"""
        mock_calc = MagicMock()
        monkeypatch.setattr("services.snapshot.calculate_signals", mock_calc)
        update_repo_from_github(mock_repo, SAMPLE_GITHUB_DATA, test_db)

        mock_calc.assert_called_once_with(mock_repo.id, test_db)

    def test_commits_metadata_snapshot_and_signals(self, monkeypatch, test_db, mock_repo):
        """中繼資料、今日快照與訊號都 commit 了：之後 rollback，三樣都還在。"""
        def store_a_signal(repo_id, db):
            db.add(Signal(repo_id=repo_id, signal_type=SignalType.VELOCITY, value=1.0))

        monkeypatch.setattr("services.snapshot.calculate_signals", store_a_signal)
        update_repo_from_github(mock_repo, SAMPLE_GITHUB_DATA, test_db)
        test_db.rollback()

        assert mock_repo.description == "Updated description"
        assert _today_snapshot(test_db, mock_repo.id).stars == 5000
        assert test_db.query(Signal).filter(Signal.repo_id == mock_repo.id).count() == 1

    def test_failing_signals_leave_nothing_behind(self, monkeypatch, test_db, mock_repo):
        """算訊號時出錯：前面寫的中繼資料與快照也還沒 commit，呼叫端 rollback 之後什麼都不留。"""
        monkeypatch.setattr("services.snapshot.calculate_signals", MagicMock(side_effect=RuntimeError("boom")))
        with pytest.raises(RuntimeError):
            update_repo_from_github(mock_repo, SAMPLE_GITHUB_DATA, test_db)
        test_db.rollback()

        assert mock_repo.description == "A test repository"
        assert test_db.query(RepoSnapshot).filter(RepoSnapshot.repo_id == mock_repo.id).count() == 0


class TestUpsertSurvivesCrossProcessRace:
    def test_double_insert_same_day_does_not_raise(self, test_db, mock_repo):
        """模擬兩個行程搶著寫當天的快照：兩個「都以為今天還沒有快照」的寫入接連
        到達，第二個要變成更新。只 INSERT 的話，第二個會撞 uq_snapshot_repo_date。"""
        create_or_update_snapshot(mock_repo, {"stargazers_count": 100}, test_db)
        # 不 commit、不查詢——直接再寫一次，等同對方行程先寫進去
        create_or_update_snapshot(mock_repo, {"stargazers_count": 105}, test_db)
        test_db.commit()

        snap = _today_snapshot(test_db, mock_repo.id)
        assert snap.stars == 105
        n = test_db.query(RepoSnapshot).filter(
            RepoSnapshot.repo_id == mock_repo.id).count()
        assert n == 1


def test_first_fetch_of_day_is_visible_to_same_transaction_signals(test_db, mock_repo):
    """upsert 立即落 DB（autoflush=False 下 ORM add() 做不到）：當天首次抓取後，
    同一 transaction 內的 calculate_signals 查得到今日快照，stars_delta_1d
    不會被吞成 None。寫成 ORM add() 的話，每天第一輪的 delta 會靜默消失。"""
    from services.analyzer import calculate_signals

    yesterday = utc_today() - timedelta(days=1)
    test_db.add(RepoSnapshot(repo_id=mock_repo.id, stars=4950, forks=300,
                             watchers=120, open_issues=42, snapshot_date=yesterday))
    test_db.commit()

    # 當天首次寫入（5000 星），刻意不 flush/commit——模擬 update_repo_from_github
    # 內 create_or_update_snapshot 之後立即算訊號的真實順序
    create_or_update_snapshot(mock_repo, SAMPLE_GITHUB_DATA, test_db)
    signals = calculate_signals(mock_repo.id, test_db)

    assert signals.get("stars_delta_1d") == 50
