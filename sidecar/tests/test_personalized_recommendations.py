"""
個人化推薦端點的測試。
"""

import json

import pytest

from db.models import Repo, SimilarRepo, Signal, RepoSnapshot
from utils.time import utc_now


def _create_repo(db, owner, name, language="Python", topics=None):
    """在資料庫建一個 repo。"""
    now = utc_now()
    repo = Repo(
        owner=owner,
        name=name,
        full_name=f"{owner}/{name}",
        url=f"https://github.com/{owner}/{name}",
        description=f"The {name} project",
        language=language,
        topics=topics or '[]',
        created_at=now,
        added_at=now,
        updated_at=now,
    )
    db.add(repo)
    db.commit()
    return repo


def _create_similarity(db, repo_id, similar_repo_id, score, shared_topics=None, same_lang=False):
    """建一筆 SimilarRepo。"""
    entry = SimilarRepo(
        repo_id=repo_id,
        similar_repo_id=similar_repo_id,
        similarity_score=score,
        shared_topics=json.dumps(shared_topics) if shared_topics else None,
        same_language=same_lang,
        calculated_at=utc_now(),
    )
    db.add(entry)
    db.commit()
    return entry


def _create_signal(db, repo_id, signal_type, value):
    """建一筆 Signal。"""
    signal = Signal(
        repo_id=repo_id,
        signal_type=signal_type,
        value=value,
        calculated_at=utc_now(),
    )
    db.add(signal)
    db.commit()
    return signal


def _create_snapshot(db, repo_id, stars):
    """建一筆 RepoSnapshot。"""
    snapshot = RepoSnapshot(
        repo_id=repo_id,
        stars=stars,
        forks=0,
        watchers=0,
        open_issues=0,
        snapshot_date=utc_now().date(),
        fetched_at=utc_now(),
    )
    db.add(snapshot)
    db.commit()
    return snapshot


class TestPersonalizedRecommendations:
    """GET /api/recommendations/personalized 的測試。"""

    def test_empty_watchlist(self, client):
        """完全沒有 repo 時，回傳空的推薦。"""
        response = client.get("/api/recommendations/personalized")
        assert response.status_code == 200
        data = response.json()["data"]
        assert data["total"] == 0
        assert data["recommendations"] == []
        assert data["based_on_repos"] == 0

    def test_no_similarities(self, client, mock_repo):
        """追蹤清單有 repo 但沒有相似度資料時，回傳空的推薦。"""
        response = client.get("/api/recommendations/personalized")
        assert response.status_code == 200
        data = response.json()["data"]
        assert data["total"] == 0
        assert data["recommendations"] == []
        assert data["based_on_repos"] == 1

    def test_basic_recommendation(self, client, test_db):
        """有相似度資料的 repo 會出現在推薦裡。"""
        repo_a = _create_repo(
            test_db, "facebook", "react", "JavaScript", '["ui", "frontend"]'
        )
        repo_b = _create_repo(
            test_db, "preactjs", "preact", "JavaScript", '["ui", "lightweight"]'
        )
        _create_similarity(
            test_db, repo_a.id, repo_b.id, 0.75,
            shared_topics=["ui"], same_lang=True,
        )

        response = client.get("/api/recommendations/personalized")
        assert response.status_code == 200
        data = response.json()["data"]
        assert data["total"] == 1
        assert data["based_on_repos"] == 2

        rec = data["recommendations"][0]
        assert rec["repo_id"] == repo_b.id
        assert rec["full_name"] == "preactjs/preact"
        assert rec["similarity_score"] == 0.75
        assert rec["source_repo_id"] == repo_a.id
        assert rec["source_repo_name"] == "facebook/react"
        assert rec["shared_topics"] == ["ui"]
        assert rec["same_language"] is True

    def test_velocity_boost_ordering(self, client, test_db):
        """velocity 越高的 repo，靠加成排得越前面。"""
        main_repo = _create_repo(test_db, "owner", "main-repo")
        slow_repo = _create_repo(test_db, "ext", "slow-repo")
        fast_repo = _create_repo(test_db, "ext", "fast-repo")

        _create_similarity(test_db, main_repo.id, slow_repo.id, 0.6)
        _create_similarity(test_db, main_repo.id, fast_repo.id, 0.6)

        # fast-repo 的 velocity 高，slow-repo 沒有 velocity
        _create_signal(test_db, fast_repo.id, "velocity", 15.0)

        response = client.get("/api/recommendations/personalized")
        assert response.status_code == 200
        data = response.json()["data"]
        assert data["total"] == 2

        # 有 velocity 加成，fast-repo 排第一
        assert data["recommendations"][0]["full_name"] == "ext/fast-repo"
        assert data["recommendations"][1]["full_name"] == "ext/slow-repo"

    def test_limit_parameter(self, client, test_db):
        """limit 參數控制最多回傳幾筆推薦。"""
        main_repo = _create_repo(test_db, "owner", "main")
        for i in range(5):
            target = _create_repo(test_db, "ext", f"repo-{i}")
            _create_similarity(test_db, main_repo.id, target.id, 0.5 + i * 0.05)

        response = client.get("/api/recommendations/personalized?limit=3")
        assert response.status_code == 200
        data = response.json()["data"]
        assert data["total"] == 3

    def test_dedup_across_sources(self, client, test_db):
        """同一個目標 repo 跟多個來源相似時只出現一次，取最高分。"""
        repo_a = _create_repo(test_db, "owner", "repo-a", "JavaScript")
        repo_b = _create_repo(test_db, "owner", "repo-b", "JavaScript")
        target = _create_repo(test_db, "ext", "common-similar", "JavaScript")

        # 跟兩個來源都相似，分數不同
        _create_similarity(test_db, repo_a.id, target.id, 0.7)
        _create_similarity(test_db, repo_b.id, target.id, 0.9)

        response = client.get("/api/recommendations/personalized")
        assert response.status_code == 200
        data = response.json()["data"]

        # target 只出現一次，取 adjusted_score 較高的那筆
        target_recs = [r for r in data["recommendations"] if r["repo_id"] == target.id]
        assert len(target_recs) == 1
        rec = target_recs[0]
        assert rec["similarity_score"] == 0.9  # 分數高的勝出
        assert rec["source_repo_name"] == "owner/repo-b"

    def test_includes_stars_and_signals(self, client, test_db):
        """推薦要帶星數、velocity、trend 資料。"""
        source = _create_repo(test_db, "owner", "tracked")
        target = _create_repo(test_db, "ext", "popular")

        _create_similarity(test_db, source.id, target.id, 0.8)
        _create_snapshot(test_db, target.id, 5000)
        _create_signal(test_db, target.id, "velocity", 8.5)
        _create_signal(test_db, target.id, "trend", 1)

        response = client.get("/api/recommendations/personalized")
        assert response.status_code == 200
        rec = [r for r in response.json()["data"]["recommendations"] if r["repo_id"] == target.id][0]
        assert rec["stars"] == 5000
        assert rec["velocity"] == 8.5
        assert rec["trend"] == 1

    @pytest.mark.parametrize("stored", [True, False])
    def test_same_language_is_what_the_stored_pair_says(self, client, test_db, stored):
        """回應的 same_language 照 SimilarRepo 記的。語言怎麼比對在 test_services_recommender 守。"""
        source = _create_repo(test_db, "owner", "source")
        target = _create_repo(test_db, "ext", "target")

        _create_similarity(
            test_db, source.id, target.id, 0.6,
            same_lang=stored,
        )

        response = client.get("/api/recommendations/personalized")
        assert response.status_code == 200
        target_recs = [r for r in response.json()["data"]["recommendations"] if r["repo_id"] == target.id]
        assert len(target_recs) == 1
        assert target_recs[0]["same_language"] is stored

    def test_velocity_boost_tiers(self, client, test_db):
        """不同 velocity 級距排出正確的順序。"""
        source = _create_repo(test_db, "owner", "main")

        ext_none = _create_repo(test_db, "ext", "no-velocity")
        ext_low = _create_repo(test_db, "ext", "low-velocity")
        ext_mid = _create_repo(test_db, "ext", "mid-velocity")
        ext_high = _create_repo(test_db, "ext", "high-velocity")

        for target in [ext_none, ext_low, ext_mid, ext_high]:
            _create_similarity(test_db, source.id, target.id, 0.5)

        # velocity：無、3（加成 0.05）、7（加成 0.15）、12（加成 0.3）
        _create_signal(test_db, ext_low.id, "velocity", 3.0)
        _create_signal(test_db, ext_mid.id, "velocity", 7.0)
        _create_signal(test_db, ext_high.id, "velocity", 12.0)

        response = client.get("/api/recommendations/personalized")
        assert response.status_code == 200
        recs = response.json()["data"]["recommendations"]
        # 只看這幾個目標 repo（'main' 若出現在推薦裡就排除）
        target_ids = {ext_none.id, ext_low.id, ext_mid.id, ext_high.id}
        filtered = [r for r in recs if r["repo_id"] in target_ids]
        names = [r["full_name"] for r in filtered]
        assert names[0] == "ext/high-velocity"
        assert names[1] == "ext/mid-velocity"
        assert names[2] == "ext/low-velocity"
        assert names[3] == "ext/no-velocity"

    def test_response_format(self, client, test_db):
        """回應符合 ApiResponse 的包裝格式。"""
        source = _create_repo(test_db, "owner", "src")
        target = _create_repo(test_db, "ext", "tgt")
        _create_similarity(test_db, source.id, target.id, 0.5)

        response = client.get("/api/recommendations/personalized")
        assert response.status_code == 200
        body = response.json()
        assert body["success"] is True
        assert "data" in body
        data = body["data"]
        assert "recommendations" in data
        assert "total" in data
        assert "based_on_repos" in data

    @pytest.mark.parametrize("velocity", [0.0, -12.0])
    def test_no_boost_without_growth(self, client, test_db, velocity):
        """velocity 是 0 或負的不加成也不扣分，照相似度排；有加成的，相似度差得夠多時也不會翻到前面。"""
        source = _create_repo(test_db, "owner", "src")
        no_velocity = _create_repo(test_db, "ext", "no-velocity")
        not_growing = _create_repo(test_db, "ext", "not-growing")
        lower = _create_repo(test_db, "ext", "lower")
        growing = _create_repo(test_db, "ext", "growing")

        # not_growing 上下各差 0.01：誤給最小的加成（0.05）會排到第一，扣分會掉到 lower 後面
        for target, score in ((no_velocity, 0.61), (not_growing, 0.60), (lower, 0.59), (growing, 0.55)):
            _create_similarity(test_db, source.id, target.id, score)
        _create_signal(test_db, not_growing.id, "velocity", velocity)
        _create_signal(test_db, growing.id, "velocity", 3.0)  # 0.55 × 1.05 ＝ 0.5775，還是最低

        response = client.get("/api/recommendations/personalized")
        recs = response.json()["data"]["recommendations"]

        assert [r["repo_id"] for r in recs] == [no_velocity.id, not_growing.id, lower.id, growing.id]


class TestRecommendationEndpoints:
    """非個人化的 /api/recommendations 端點的測試。"""

    def test_recalculate_all_similarities(self, client):
        """追蹤清單是空的時，重算所有相似度回傳正確的值。"""
        response = client.post("/api/recommendations/recalculate")
        assert response.status_code == 200
        response_data = response.json()
        assert response_data["success"] is True
        data = response_data["data"]
        assert data["total_repos"] == 0
        assert data["processed"] == 0
        assert data["similarities_found"] == 0
