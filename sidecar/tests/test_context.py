"""
情境訊號端點的測試。
"""


class TestContextEndpoints:
    """/api/context 端點的測試。"""

    def test_get_context_badges_not_found(self, client):
        """取不存在的 repo 的情境徽章回 404。"""
        response = client.get("/api/context/99999/badges")
        assert response.status_code == 404

    def test_get_context_signals_not_found(self, client):
        """取不存在的 repo 的情境訊號回 404。"""
        response = client.get("/api/context/99999/signals")
        assert response.status_code == 404

    def test_get_context_signals_with_type(self, client):
        """帶類型篩選取情境訊號。"""
        # repo 不存在，所以回 404
        response = client.get("/api/context/99999/signals?signal_type=hacker_news")
        assert response.status_code == 404

    def test_get_context_badges_empty(self, client, mock_repo):
        """沒有徽章時回空清單。"""
        response = client.get(f"/api/context/{mock_repo.id}/badges")
        assert response.status_code == 200
        data = response.json()
        # 驗證統一的 API 回應格式
        assert data["success"] is True
        assert "data" in data
        badges_response = data["data"]
        assert badges_response["repo_id"] == mock_repo.id
        assert badges_response["badges"] == []

    def test_get_context_signals_empty(self, client, mock_repo):
        """沒有情境訊號時回空清單。"""
        response = client.get(f"/api/context/{mock_repo.id}/signals")
        assert response.status_code == 200
        data = response.json()
        # 驗證統一的 API 回應格式
        assert data["success"] is True
        assert "data" in data
        signals_response = data["data"]
        assert signals_response["repo_id"] == mock_repo.id
        assert signals_response["total"] == 0
        assert signals_response["signals"] == []

    def test_get_context_badges_batch_empty(self, client):
        """批次取情境徽章，傳空清單。"""
        response = client.post("/api/context/badges/batch", json={"repo_ids": []})
        assert response.status_code == 200
        data = response.json()
        # 驗證統一的 API 回應格式
        assert data["success"] is True
        assert "data" in data
        batch_response = data["data"]
        assert batch_response["results"] == {}

    def test_get_context_signals_invalid_type(self, client, mock_repo):
        """signal_type 不合法時取情境訊號回 400。"""
        response = client.get(f"/api/context/{mock_repo.id}/signals?signal_type=invalid_type")
        assert response.status_code == 400
        assert "Invalid signal_type" in response.json()["detail"]

    def test_get_context_signals_valid_type(self, client, mock_repo):
        """用合法的 hacker_news 類型取情境訊號。"""
        response = client.get(f"/api/context/{mock_repo.id}/signals?signal_type=hacker_news")
        assert response.status_code == 200
        data = response.json()
        assert data["success"] is True
        assert data["data"]["total"] == 0

    def test_get_context_badges_with_signal(self, client, mock_repo, test_db):
        """有高分的 HN 訊號時取得徽章。"""
        from db.models import ContextSignal
        from utils.time import utc_now

        signal = ContextSignal(
            repo_id=mock_repo.id,
            signal_type="hacker_news",
            external_id="hn_12345",
            title="Test HN post",
            url="https://news.ycombinator.com/item?id=12345",
            score=200,
            comment_count=50,
            author="testauthor",
            published_at=utc_now(),
            fetched_at=utc_now(),
        )
        test_db.add(signal)
        test_db.commit()

        response = client.get(f"/api/context/{mock_repo.id}/badges")
        assert response.status_code == 200
        data = response.json()
        badges = data["data"]["badges"]
        assert len(badges) == 1
        assert badges[0]["type"] == "hn"
        assert badges[0]["score"] == 200
        assert badges[0]["is_recent"] is True

    def test_get_context_badges_below_threshold(self, client, mock_repo, test_db):
        """分數低於門檻時徽章被濾掉。"""
        from db.models import ContextSignal
        from utils.time import utc_now

        signal = ContextSignal(
            repo_id=mock_repo.id,
            signal_type="hacker_news",
            external_id="hn_low",
            title="Low score post",
            url="https://news.ycombinator.com/item?id=99",
            score=10,  # 低於 MIN_HN_SCORE_FOR_BADGE（50）
            comment_count=2,
            author="lowauthor",
            published_at=utc_now(),
            fetched_at=utc_now(),
        )
        test_db.add(signal)
        test_db.commit()

        response = client.get(f"/api/context/{mock_repo.id}/badges")
        assert response.status_code == 200
        assert len(response.json()["data"]["badges"]) == 0

    def test_get_context_badges_not_recent(self, client, mock_repo, test_db):
        """published_at 很舊的徽章標成不是近期。"""
        from datetime import timedelta
        from db.models import ContextSignal
        from utils.time import utc_now

        signal = ContextSignal(
            repo_id=mock_repo.id,
            signal_type="hacker_news",
            external_id="hn_old",
            title="Old HN post",
            url="https://news.ycombinator.com/item?id=555",
            score=300,
            comment_count=100,
            author="oldauthor",
            published_at=utc_now() - timedelta(days=30),
            fetched_at=utc_now(),
        )
        test_db.add(signal)
        test_db.commit()

        response = client.get(f"/api/context/{mock_repo.id}/badges")
        assert response.status_code == 200
        badges = response.json()["data"]["badges"]
        assert len(badges) == 1
        assert badges[0]["is_recent"] is False

    def test_batch_badges_with_data(self, client, mock_multiple_repos, test_db):
        """有實際訊號時批次取徽章。"""
        from db.models import ContextSignal
        from utils.time import utc_now

        repo = mock_multiple_repos[0]
        signal = ContextSignal(
            repo_id=repo.id,
            signal_type="hacker_news",
            external_id="hn_batch1",
            title="Batch test",
            url="https://news.ycombinator.com/item?id=777",
            score=150,
            comment_count=30,
            author="batchauthor",
            published_at=utc_now(),
            fetched_at=utc_now(),
        )
        test_db.add(signal)
        test_db.commit()

        repo_ids = [r.id for r in mock_multiple_repos]
        response = client.post("/api/context/badges/batch", json={"repo_ids": repo_ids})
        assert response.status_code == 200
        data = response.json()
        results = data["data"]["results"]

        # 有訊號的 repo 有徽章
        assert len(results[str(repo.id)]["badges"]) == 1
        assert results[str(repo.id)]["badges"][0]["score"] == 150

        # 沒有訊號的 repo，徽章是空的
        for r in mock_multiple_repos[1:]:
            assert len(results[str(r.id)]["badges"]) == 0
