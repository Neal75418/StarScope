"""
星數歷史端點的測試。
"""

from datetime import timedelta
from unittest.mock import patch, AsyncMock

import pytest
from sqlalchemy import insert

from db.models import RepoSnapshot
from utils.time import utc_now


class TestStarHistoryStatus:
    """GET /api/star-history/{repo_id}/status 的測試。"""

    def test_get_status_valid_repo(self, client, mock_repo_with_snapshots):
        """查有快照的有效 repo 的回填狀態。"""
        repo, snapshots = mock_repo_with_snapshots
        response = client.get(f"/api/star-history/{repo.id}/status")
        assert response.status_code == 200
        resp = response.json()
        assert resp["success"] is True
        data = resp["data"]
        assert data["repo_id"] == repo.id
        assert data["repo_name"] == repo.full_name
        assert data["max_stars_allowed"] == 5000
        assert data["can_backfill"] is True
        assert data["current_stars"] == snapshots[-1].stars
        assert data["has_backfilled_data"] is True
        assert data["backfilled_days"] == len(snapshots)
        assert data["backfilled_rows"] == 0

    def test_backfilled_rows_grow_with_a_backfill_not_with_a_fetch(self, client, test_db, mock_repo):
        """前端逾時之後拿回填的列數確認伺服器後來做完了回填：抓取每個 UTC 日寫一列（新的一天第一次抓取也是），
        不能讓它變多；回填新建了列就變多。別的 repo 回填的列不算進來"""
        from db.models import Repo
        from services.github import StargazersFetch
        from services.snapshot import create_or_update_snapshot

        def status() -> dict:
            data: dict = client.get(f"/api/star-history/{mock_repo.id}/status").json()["data"]
            return data

        other = Repo(owner="otherowner", name="otherrepo", full_name="otherowner/otherrepo",
                     url="https://github.com/otherowner/otherrepo", github_id=67890,
                     created_at=utc_now(), added_at=utc_now(), updated_at=utc_now())
        test_db.add(other)
        test_db.flush()
        test_db.add(RepoSnapshot(repo_id=other.id, stars=7, forks=0, watchers=0, open_issues=0,
                                 snapshot_date=utc_now().date() - timedelta(days=3), fetched_at=utc_now()))
        create_or_update_snapshot(mock_repo, {"stargazers_count": 3}, test_db)
        test_db.commit()
        fetched = status()
        assert (fetched["backfilled_days"], fetched["backfilled_rows"]) == (1, 0)

        mock_service = AsyncMock()
        mock_service.token_unreadable = False
        mock_service.get_stargazers_with_dates = AsyncMock(return_value=StargazersFetch(stargazers=[
            {"starred_at": "2025-01-01T10:00:00Z", "user": {"login": "user1"}},
            {"starred_at": "2025-01-02T12:00:00Z", "user": {"login": "user2"}},
        ]))
        with patch("routers.star_history.get_github_service", return_value=mock_service):
            assert client.post(f"/api/star-history/{mock_repo.id}/backfill").json()["data"]["snapshots_created"] == 2

        backfilled = status()
        assert (backfilled["backfilled_days"], backfilled["backfilled_rows"]) == (3, 2)

    def test_get_status_repo_not_found(self, client):
        """查不存在的 repo 的回填狀態回 404。"""
        response = client.get("/api/star-history/99999/status")
        assert response.status_code == 404

    def test_get_status_can_backfill_low_stars(self, client, test_db, mock_repo):
        """星數少的 repo 可以回填。"""
        snapshot = RepoSnapshot(
            repo_id=mock_repo.id,
            stars=100,
            forks=10,
            watchers=5,
            open_issues=0,
            snapshot_date=utc_now().date(),
            fetched_at=utc_now(),
        )
        test_db.add(snapshot)
        test_db.commit()

        response = client.get(f"/api/star-history/{mock_repo.id}/status")
        assert response.status_code == 200
        resp = response.json()
        assert resp["success"] is True
        data = resp["data"]
        assert data["can_backfill"] is True
        assert data["current_stars"] == 100
        assert "eligible" in data["message"].lower()

    def test_get_status_cannot_backfill_too_many_stars(self, client, test_db, mock_repo):
        """超過 5000 顆星的 repo 不能回填。"""
        snapshot = RepoSnapshot(
            repo_id=mock_repo.id,
            stars=6000,
            forks=500,
            watchers=200,
            open_issues=50,
            snapshot_date=utc_now().date(),
            fetched_at=utc_now(),
        )
        test_db.add(snapshot)
        test_db.commit()

        response = client.get(f"/api/star-history/{mock_repo.id}/status")
        assert response.status_code == 200
        resp = response.json()
        assert resp["success"] is True
        data = resp["data"]
        assert data["can_backfill"] is False
        assert data["current_stars"] == 6000


class TestStarHistoryBackfill:
    """POST /api/star-history/{repo_id}/backfill 的測試。"""

    def test_backfill_success(self, client, mock_repo):
        """拿到 stargazer 資料時回填成功。"""
        mock_stargazers = [
            {"starred_at": "2025-01-01T10:00:00Z", "user": {"login": "user1"}},
            {"starred_at": "2025-01-02T12:00:00Z", "user": {"login": "user2"}},
            {"starred_at": "2025-01-02T14:00:00Z", "user": {"login": "user3"}},
        ]

        from services.github import StargazersFetch

        mock_service = AsyncMock()
        # 讀得到 Keyring（AsyncMock 的屬性預設是 truthy 的 mock）
        mock_service.token_unreadable = False
        mock_service.get_stargazers_with_dates = AsyncMock(return_value=StargazersFetch(stargazers=mock_stargazers))

        with patch("routers.star_history.get_github_service", return_value=mock_service):
            response = client.post(f"/api/star-history/{mock_repo.id}/backfill")

        assert response.status_code == 200
        resp = response.json()
        assert resp["success"] is True
        data = resp["data"]
        assert data["repo_id"] == mock_repo.id
        assert data["success"] is True
        assert data["total_stargazers"] == 3
        assert data["snapshots_created"] == 2
        assert data["code"] is None
        assert data["earliest_date"] == "2025-01-01"
        assert data["latest_date"] == "2025-01-02"
        # 帶著 github_id：本機名稱過期、舊名已經是別人的時候，照 id 認出這一列的 repo
        assert mock_service.get_stargazers_with_dates.await_args.kwargs["github_id"] == mock_repo.github_id

    @pytest.mark.parametrize("token", [None, ""])
    def test_backfill_says_github_must_be_connected_when_there_is_no_token(self, client, mock_repo, token):
        """GitHub 只給登入後的請求列出 stargazers（實測不帶 token 回 401 Requires authentication）：
        沒有連結 GitHub 時不打 GitHub，說要先連結——不能落到「離線」或「授權過期」，這些人根本沒連結過。
        用真的 GitHubService：安裝版沒設環境變數時 token 是 None，conftest 的 GITHUB_TOKEN= 則讓它是空字串"""
        from services.github import GitHubService

        with patch("routers.star_history.get_github_service", return_value=GitHubService(token=token)):
            response = client.post(f"/api/star-history/{mock_repo.id}/backfill")

        assert response.status_code == 200
        data = response.json()["data"]
        assert data["success"] is False
        assert data["code"] == "GITHUB_NOT_CONNECTED"
        assert data["snapshots_created"] == 0

    def test_backfill_repo_not_found(self, client):
        """對不存在的 repo 回填回 404。"""
        response = client.post("/api/star-history/99999/backfill")
        assert response.status_code == 404

    def test_backfill_too_many_stars(self, client, mock_repo):
        """service 回 over_limit 時：回填說明超過上限、算失敗"""
        from services.github import StargazersFetch

        mock_service = AsyncMock()
        # 讀得到 Keyring（AsyncMock 的屬性預設是 truthy 的 mock）
        mock_service.token_unreadable = False
        mock_service.get_stargazers_with_dates = AsyncMock(
            return_value=StargazersFetch(stargazers=[], over_limit=True)
        )

        with patch("routers.star_history.get_github_service", return_value=mock_service):
            response = client.post(f"/api/star-history/{mock_repo.id}/backfill")

        assert response.status_code == 200
        resp = response.json()
        assert resp["success"] is True  # API 呼叫本身成功
        data = resp["data"]
        assert data["success"] is False  # 回填這個動作失敗
        assert "too many stars" in data["message"].lower()

    def test_says_over_limit_when_github_count_passed_it_after_last_snapshot(self, client, test_db, mock_repo):
        """拒不拒絕看 GitHub 的即時星數，說明也要跟著它：上次快照之後才超過上限的 repo，不能說成沒有人 star"""
        from routers.star_history import ERROR_TOO_MANY_STARS
        from services.github import GitHubService

        test_db.add(RepoSnapshot(
            repo_id=mock_repo.id, stars=4990, forks=0, watchers=0, open_issues=0,
            snapshot_date=utc_now().date(), fetched_at=utc_now(),
        ))
        test_db.commit()
        service = GitHubService(token="test-token")

        with patch.object(service, "get_repo", new_callable=AsyncMock, return_value={"stargazers_count": 5200}), \
                patch("routers.star_history.get_github_service", return_value=service):
            data = client.post(f"/api/star-history/{mock_repo.id}/backfill").json()["data"]

        assert data["success"] is False
        assert data["message"] == ERROR_TOO_MANY_STARS
        # 前端靠 code 說原因：message 是英文內部用語、不上畫面
        assert data["code"] == "TOO_MANY_STARS"
        assert data["snapshots_created"] == 0

    def test_says_no_stargazers_by_what_github_returned_not_the_last_snapshot(self, client, test_db, mock_repo):
        """說明只看 GitHub 這次的結果：本機快照說超過上限、GitHub 上其實沒有 stargazer 時，說沒有 stargazer"""
        from unittest.mock import MagicMock
        from services.github import GitHubService

        test_db.add(RepoSnapshot(
            repo_id=mock_repo.id, stars=6000, forks=0, watchers=0, open_issues=0,
            snapshot_date=utc_now().date(), fetched_at=utc_now(),
        ))
        test_db.commit()
        service = GitHubService(token="test-token")
        empty_page = MagicMock(status_code=200)
        empty_page.json.return_value = []

        with patch.object(service, "get_repo", new_callable=AsyncMock, return_value={"stargazers_count": 0}), \
                patch("httpx.AsyncClient") as client_cls, \
                patch("routers.star_history.get_github_service", return_value=service):
            client_cls.return_value = AsyncMock(get=AsyncMock(return_value=empty_page), is_closed=False)
            data = client.post(f"/api/star-history/{mock_repo.id}/backfill").json()["data"]

        assert data["success"] is True
        assert data["message"] == "No stargazers found."
        assert data["snapshots_created"] == 0


class TestStarHistoryGet:
    """GET /api/star-history/{repo_id} 的測試。"""

    def test_get_history_with_data(self, client, mock_repo_with_snapshots):
        """查有快照的 repo 的星數歷史。"""
        repo, snapshots = mock_repo_with_snapshots
        response = client.get(f"/api/star-history/{repo.id}")
        assert response.status_code == 200
        resp = response.json()
        assert resp["success"] is True
        data = resp["data"]
        assert data["repo_id"] == repo.id
        assert data["repo_name"] == repo.full_name
        assert data["total_points"] == len(snapshots)
        assert len(data["history"]) == len(snapshots)
        dates = [point["date"] for point in data["history"]]
        assert dates == sorted(dates)

    def test_a_very_long_history_keeps_the_newest_days(self, client, test_db, mock_repo):
        """五千多天的歷史（老專案回填之後）整份回，最近幾天不會被切掉。"""
        today = utc_now().date()
        test_db.execute(insert(RepoSnapshot), [
            {"repo_id": mock_repo.id, "stars": 6000 - days_ago, "forks": 0, "watchers": 0, "open_issues": 0,
             "snapshot_date": today - timedelta(days=days_ago), "fetched_at": utc_now()}
            for days_ago in range(5001)
        ])
        test_db.commit()

        history = client.get(f"/api/star-history/{mock_repo.id}").json()["data"]["history"]

        assert len(history) == 5001
        assert history[-1] == {"date": today.isoformat(), "stars": 6000}

    def test_get_history_empty(self, client, mock_repo):
        """查沒有快照的 repo 的星數歷史。"""
        response = client.get(f"/api/star-history/{mock_repo.id}")
        assert response.status_code == 200
        resp = response.json()
        assert resp["success"] is True
        data = resp["data"]
        assert data["repo_id"] == mock_repo.id
        assert data["history"] == []
        assert data["total_points"] == 0
        assert data["is_backfilled"] is False

    def test_get_history_is_backfilled(self, client, test_db, mock_repo):
        """最舊一筆距今超過 30 天時 is_backfilled 為 True。"""
        today = utc_now().date()
        # 每 10 天一筆，最舊一筆在 60 天前
        for i in range(60, 0, -10):
            snapshot = RepoSnapshot(
                repo_id=mock_repo.id,
                stars=100 + (60 - i),
                forks=0,
                watchers=0,
                open_issues=0,
                snapshot_date=today - timedelta(days=i),
                fetched_at=utc_now(),
            )
            test_db.add(snapshot)
        test_db.commit()

        response = client.get(f"/api/star-history/{mock_repo.id}")
        assert response.status_code == 200
        resp = response.json()
        assert resp["success"] is True
        assert resp["data"]["is_backfilled"] is True

    def test_get_history_repo_not_found(self, client):
        """查不存在的 repo 的星數歷史回 404。"""
        response = client.get("/api/star-history/99999")
        assert response.status_code == 404
