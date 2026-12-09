"""
Tests for services/recommender.py - Repository recommendation service.
"""

import json
from datetime import timedelta
from unittest.mock import MagicMock

import pytest

from db.models import Repo, RepoSnapshot, SimilarRepo
from utils.time import utc_today
from services.recommender import (
    RecommenderService,
    get_recommender_service,
    recalculate_all_similarities,
    MIN_SIMILARITY_THRESHOLD,
    TOPIC_WEIGHT,
    LANGUAGE_WEIGHT,
    STAR_MAGNITUDE_WEIGHT,
)
# Import module for accessing protected members in tests
from services import recommender as recommender_module


class TestParseTopicsJson:
    """Tests for _parse_topics_json function."""

    def test_parses_valid_json_array(self):
        """Test parses valid JSON array."""
        result = recommender_module._parse_topics_json('["python", "machine-learning", "AI"]')

        assert result == {"python", "machine-learning", "ai"}

    def test_returns_empty_set_for_none(self):
        """Test returns empty set for None input."""
        result = recommender_module._parse_topics_json(None)
        assert result == set()

    def test_returns_empty_set_for_invalid_json(self):
        """Test returns empty set for invalid JSON."""
        result = recommender_module._parse_topics_json("not valid json")
        assert result == set()

    def test_lowercases_topics(self):
        """Test topics are lowercased."""
        result = recommender_module._parse_topics_json('["Python", "RUST"]')
        assert "python" in result
        assert "rust" in result


class TestJaccardSimilarity:
    """Tests for _jaccard_similarity function."""

    def test_identical_sets(self):
        """Test returns 1.0 for identical sets."""
        result = recommender_module._jaccard_similarity({"a", "b", "c"}, {"a", "b", "c"})
        assert result == pytest.approx(1.0)

    def test_disjoint_sets(self):
        """Test returns 0.0 for disjoint sets."""
        result = recommender_module._jaccard_similarity({"a", "b"}, {"c", "d"})
        assert result == pytest.approx(0.0)

    def test_partial_overlap(self):
        """Test correct calculation for partial overlap."""
        result = recommender_module._jaccard_similarity({"a", "b", "c"}, {"b", "c", "d"})
        # Intersection: {b, c} = 2, Union: {a, b, c, d} = 4
        assert result == pytest.approx(0.5)

    def test_empty_set_returns_zero(self):
        """Test returns 0.0 when either set is empty."""
        assert recommender_module._jaccard_similarity(set(), {"a"}) == pytest.approx(0.0)
        assert recommender_module._jaccard_similarity({"a"}, set()) == pytest.approx(0.0)
        assert recommender_module._jaccard_similarity(set(), set()) == pytest.approx(0.0)


class TestStarMagnitudeSimilarity:
    """Tests for _star_magnitude_similarity function."""

    def test_same_stars(self):
        """Test returns 1.0 for same star count."""
        result = recommender_module._star_magnitude_similarity(1000, 1000)
        assert result == pytest.approx(1.0)

    def test_same_order_of_magnitude(self):
        """Test high similarity for same order of magnitude."""
        result = recommender_module._star_magnitude_similarity(1000, 5000)
        assert result > 0.5

    def test_different_orders_of_magnitude(self):
        """Test low similarity for different orders of magnitude."""
        result = recommender_module._star_magnitude_similarity(100, 100000)
        assert result < 0.1

    def test_beyond_the_cutoff_clamps_to_zero_never_negative(self):
        """截止門檻要真的截止，否則相似度會變成負數往下拖總分。

        既有的 test_different_orders_of_magnitude 用 100 vs 100000，log 差
        剛好是 3——正好落在 `if diff >= 3` 的邊界上，截止回 0.0、不截止算
        1-3/3 也是 0.0，斷言 `< 0.1` 兩邊都過。實測把門檻改成 30，765 個
        測試全綠。
        """
        # log 差 = 5：截止回 0.0；少了截止會算出 1 - 5/3 = -0.667
        result = recommender_module._star_magnitude_similarity(10, 1_000_000)
        assert result == pytest.approx(0.0)

    def test_similarity_is_never_negative_at_any_magnitude(self):
        """性質檢查：相似度是 [0,1] 的分數，負值沒有意義。

        點狀案例只能守住挑到的那幾個值；這條掃過整個量級範圍，
        任何「截止失效」的寫法都會在某個點被抓到。
        """
        for exp in range(0, 8):
            for other in range(0, 8):
                v = recommender_module._star_magnitude_similarity(10 ** exp or 1, 10 ** other or 1)
                assert 0.0 <= v <= 1.0, f"10^{exp} vs 10^{other} 得到 {v}"

    def test_returns_zero_for_none(self):
        """Test returns 0.0 for None values."""
        assert recommender_module._star_magnitude_similarity(None, 1000) == pytest.approx(0.0)
        assert recommender_module._star_magnitude_similarity(1000, None) == pytest.approx(0.0)

    def test_returns_zero_for_zero_stars(self):
        """Test returns 0.0 for zero stars."""
        assert recommender_module._star_magnitude_similarity(0, 1000) == pytest.approx(0.0)
        assert recommender_module._star_magnitude_similarity(1000, 0) == pytest.approx(0.0)


class TestBuildStarsMap:
    """Tests for build_stars_map (shared query from queries.py)."""

    def test_returns_latest_stars(self, test_db, mock_repo):
        """Test returns stars from latest snapshot."""
        from services.queries import build_stars_map

        # Clear and add new snapshots
        test_db.query(RepoSnapshot).filter(RepoSnapshot.repo_id == mock_repo.id).delete()

        old_snapshot = RepoSnapshot(
            repo_id=mock_repo.id,
            snapshot_date=utc_today() - timedelta(days=7),  # 7 天前
            stars=500,
        )
        new_snapshot = RepoSnapshot(
            repo_id=mock_repo.id,
            snapshot_date=utc_today(),
            stars=1000,
        )
        test_db.add_all([old_snapshot, new_snapshot])
        test_db.commit()

        result = build_stars_map(test_db, [mock_repo.id])
        assert result[mock_repo.id] == 1000

    def test_returns_empty_without_snapshot(self, test_db, mock_repo):
        """Test returns empty dict when no snapshot exists."""
        from services.queries import build_stars_map

        test_db.query(RepoSnapshot).filter(RepoSnapshot.repo_id == mock_repo.id).delete()
        test_db.commit()

        result = build_stars_map(test_db, [mock_repo.id])
        assert mock_repo.id not in result


class TestRecommenderServiceCalculateSimilarity:
    """Tests for RecommenderService.calculate_similarity."""

    def test_calculates_weighted_score(self):
        """Test calculates weighted similarity score."""
        repo1 = MagicMock()
        repo1.language = "Python"

        repo2 = MagicMock()
        repo2.language = "Python"

        topics1 = {"machine-learning", "ai"}
        topics2 = {"machine-learning", "data-science"}

        score, shared, same_lang = RecommenderService.calculate_similarity(
            repo1, repo2, topics1, topics2, 1000, 1000
        )

        assert 0 < score <= 1
        assert "machine-learning" in shared
        assert same_lang is True

    def test_different_language_reduces_score(self):
        """Test different languages result in lower score."""
        repo1 = MagicMock()
        repo1.language = "Python"

        repo2 = MagicMock()
        repo2.language = "Rust"

        topics1 = {"cli", "tools"}
        topics2 = {"cli", "tools"}

        score, _, same_lang = RecommenderService.calculate_similarity(
            repo1, repo2, topics1, topics2, 1000, 1000
        )

        assert same_lang is False
        # Score should be lower than if languages matched
        assert score < TOPIC_WEIGHT + LANGUAGE_WEIGHT


class TestRecommenderServiceFindSimilarRepos:
    """Tests for RecommenderService.find_similar_repos."""

    def test_returns_empty_for_no_similar(self, test_db, mock_repo):
        """Test returns empty list when no similar repos."""
        result = RecommenderService.find_similar_repos(mock_repo.id, test_db)
        assert result == []

    def test_returns_similar_repos(self, test_db, mock_repo):
        """Test returns similar repos from database."""
        # Create another repo
        other_repo = Repo(
            full_name="test/similar-repo",
            owner="test",
            name="similar-repo",
            url="https://github.com/test/similar-repo",
            description="A similar repo",
            language="Python",
        )
        test_db.add(other_repo)
        test_db.commit()

        # Create similarity record
        similar = SimilarRepo(
            repo_id=mock_repo.id,
            similar_repo_id=other_repo.id,
            similarity_score=0.8,
            shared_topics=json.dumps(["python"]),
            same_language=True,
        )
        test_db.add(similar)
        test_db.commit()

        result = RecommenderService.find_similar_repos(mock_repo.id, test_db)

        assert len(result) == 1
        assert result[0]["full_name"] == "test/similar-repo"
        assert result[0]["similarity_score"] == pytest.approx(0.8)


class TestRecalculateAll:
    """Tests for recalculate_all method."""

    def test_processes_all_repos(self, test_db, mock_multiple_repos):
        """Test processes all repos."""
        recommender = RecommenderService()
        result = recommender.recalculate_all(test_db)

        assert result["total_repos"] == 3
        assert result["processed"] == 3

    def test_stores_each_similar_pair_both_ways(self, test_db):
        """相似的配對雙向寫進 similar_repos（分數、共同 topics、是否同語言）；只有語言相同、星等相近的不算相似、
        不寫；重算前的紀錄先清掉。"""
        def add(name: str, language: str, topics: list[str], stars: int | None = None) -> Repo:
            repo = Repo(full_name=f"test/{name}", owner="test", name=name, url=f"https://github.com/test/{name}",
                        language=language, topics=json.dumps(topics))
            test_db.add(repo)
            test_db.flush()
            if stars is not None:
                test_db.add(RepoSnapshot(repo_id=repo.id, snapshot_date=utc_today(), stars=stars))
            return repo

        twin_a = add("twin-a", "Python", ["cli", "testing"], stars=100)
        twin_b = add("twin-b", "Python", ["cli", "testing"])
        partial = add("partial", "Python", ["cli", "web"])
        # 跟 twin_a 同語言、星數相同、主題不重疊：分數＝語言權重＋星等權重，在門檻底下
        lang_only = add("lang-only", "Python", ["gamedev"], stars=100)
        test_db.commit()
        test_db.add(SimilarRepo(repo_id=twin_a.id, similar_repo_id=lang_only.id, similarity_score=0.99))
        test_db.commit()

        result = RecommenderService().recalculate_all(test_db)

        assert result["similarities_found"] == 3
        stored = {(row.repo_id, row.similar_repo_id):
                  (row.similarity_score, sorted(json.loads(row.shared_topics or "[]")), bool(row.same_language))
                  for row in test_db.query(SimilarRepo).all()}
        # twin_b、partial 沒有星數快照，有它們的配對星等那一項是 0：分數＝主題 Jaccard × 主題權重＋同語言 × 語言權重
        identical = (pytest.approx(TOPIC_WEIGHT + LANGUAGE_WEIGHT), ["cli", "testing"], True)
        one_of_three = (pytest.approx(TOPIC_WEIGHT / 3 + LANGUAGE_WEIGHT), ["cli"], True)
        assert stored == {
            (twin_a.id, twin_b.id): identical, (twin_b.id, twin_a.id): identical,
            (twin_a.id, partial.id): one_of_three, (partial.id, twin_a.id): one_of_three,
            (twin_b.id, partial.id): one_of_three, (partial.id, twin_b.id): one_of_three,
        }


class TestGetRecommenderService:
    """Tests for get_recommender_service function."""

    @pytest.fixture(autouse=True)
    def reset_singleton(self):
        original = recommender_module._recommender
        recommender_module._recommender = None
        yield
        recommender_module._recommender = original

    def test_returns_singleton(self):
        """Test returns the same instance."""
        r1 = get_recommender_service()
        r2 = get_recommender_service()

        assert r1 is r2



class TestConvenienceFunctions:
    """Tests for module-level convenience functions."""

    def test_recalculate_all_similarities_function(self, test_db, mock_repo):
        """Test recalculate_all_similarities processes all repos."""
        result = recalculate_all_similarities(test_db)
        assert result["total_repos"] == 1
        assert result["processed"] == 1


class TestConstants:
    """Tests for module constants."""

    def test_weights_sum_to_one(self):
        """Test similarity weights sum to 1.0."""
        total = TOPIC_WEIGHT + LANGUAGE_WEIGHT + STAR_MAGNITUDE_WEIGHT
        assert total == pytest.approx(1.0)

    def test_min_threshold_reasonable(self):
        """Test minimum threshold is reasonable."""
        assert 0 < MIN_SIMILARITY_THRESHOLD < 1
