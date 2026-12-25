"""
services/recommender.py（repo 推薦服務）的測試。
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
# 測試要直接存取模組裡底線開頭的成員
from services import recommender as recommender_module


class TestParseTopicsJson:
    """_parse_topics_json 函式的測試。"""

    def test_parses_valid_json_array(self):
        """解析合法的 JSON 陣列。"""
        result = recommender_module._parse_topics_json('["python", "machine-learning", "AI"]')

        assert result == {"python", "machine-learning", "ai"}

    def test_returns_empty_set_for_none(self):
        """輸入 None 時回傳空集合。"""
        result = recommender_module._parse_topics_json(None)
        assert result == set()

    def test_returns_empty_set_for_invalid_json(self):
        """JSON 不合法時回傳空集合。"""
        result = recommender_module._parse_topics_json("not valid json")
        assert result == set()

    def test_lowercases_topics(self):
        """topic 一律轉成小寫。"""
        result = recommender_module._parse_topics_json('["Python", "RUST"]')
        assert "python" in result
        assert "rust" in result


class TestJaccardSimilarity:
    """_jaccard_similarity 函式的測試。"""

    def test_identical_sets(self):
        """兩個集合相同時回傳 1.0。"""
        result = recommender_module._jaccard_similarity({"a", "b", "c"}, {"a", "b", "c"})
        assert result == pytest.approx(1.0)

    def test_disjoint_sets(self):
        """兩個集合不相交時回傳 0.0。"""
        result = recommender_module._jaccard_similarity({"a", "b"}, {"c", "d"})
        assert result == pytest.approx(0.0)

    def test_partial_overlap(self):
        """部分重疊時算得正確。"""
        result = recommender_module._jaccard_similarity({"a", "b", "c"}, {"b", "c", "d"})
        # 交集 {b, c} 有 2 個，聯集 {a, b, c, d} 有 4 個
        assert result == pytest.approx(0.5)

    def test_empty_set_returns_zero(self):
        """任一集合是空的時回傳 0.0。"""
        assert recommender_module._jaccard_similarity(set(), {"a"}) == pytest.approx(0.0)
        assert recommender_module._jaccard_similarity({"a"}, set()) == pytest.approx(0.0)
        assert recommender_module._jaccard_similarity(set(), set()) == pytest.approx(0.0)


class TestStarMagnitudeSimilarity:
    """_star_magnitude_similarity 函式的測試。"""

    def test_same_stars(self):
        """星數相同時回傳 1.0。"""
        result = recommender_module._star_magnitude_similarity(1000, 1000)
        assert result == pytest.approx(1.0)

    def test_same_order_of_magnitude(self):
        """星數在同一個數量級時相似度高。"""
        result = recommender_module._star_magnitude_similarity(1000, 5000)
        assert result > 0.5

    def test_different_orders_of_magnitude(self):
        """星數數量級不同時相似度低。"""
        result = recommender_module._star_magnitude_similarity(100, 100000)
        assert result < 0.1

    def test_beyond_the_cutoff_clamps_to_zero_never_negative(self):
        """截止門檻要真的截止，否則相似度會變成負數往下拖總分。

        test_different_orders_of_magnitude 的 log 差剛好是 3，截止與不截止都算出 0，看不出來；這裡用 log 差 5。
        """
        # log 差 = 5：截止回 0.0；少了截止會算出 1 - 5/3 = -0.667
        result = recommender_module._star_magnitude_similarity(10, 1_000_000)
        assert result == pytest.approx(0.0)

    def test_similarity_is_never_negative_at_any_magnitude(self):
        """相似度是 0 到 1 的分數，不能是負的：1 到 5×10^7 之間兩兩都算一次。

        除了 10 的整數次方也放 5 倍的：log 差只有整數的話，截止門檻放寬到 3.5 或 4 看不出來（差 3 剛好算出 0）。
        """
        magnitudes = [factor * 10 ** exp for exp in range(0, 8) for factor in (1, 5)]
        for stars in magnitudes:
            for other in magnitudes:
                v = recommender_module._star_magnitude_similarity(stars, other)
                assert 0.0 <= v <= 1.0, f"{stars} vs {other} 得到 {v}"

    def test_returns_zero_for_none(self):
        """值是 None 時回傳 0.0。"""
        assert recommender_module._star_magnitude_similarity(None, 1000) == pytest.approx(0.0)
        assert recommender_module._star_magnitude_similarity(1000, None) == pytest.approx(0.0)

    def test_returns_zero_for_zero_stars(self):
        """星數為零時回傳 0.0。"""
        assert recommender_module._star_magnitude_similarity(0, 1000) == pytest.approx(0.0)
        assert recommender_module._star_magnitude_similarity(1000, 0) == pytest.approx(0.0)


class TestBuildStarsMap:
    """build_stars_map（queries.py 的共用查詢）的測試。"""

    def test_returns_latest_stars(self, test_db, mock_repo):
        """回傳最新一筆快照的星數。"""
        from services.queries import build_stars_map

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
        """沒有快照時回傳空 dict。"""
        from services.queries import build_stars_map

        test_db.query(RepoSnapshot).filter(RepoSnapshot.repo_id == mock_repo.id).delete()
        test_db.commit()

        result = build_stars_map(test_db, [mock_repo.id])
        assert mock_repo.id not in result


class TestRecommenderServiceCalculateSimilarity:
    """RecommenderService.calculate_similarity 的測試。"""

    def test_calculates_weighted_score(self):
        """回傳加權後的分數、共同的 topic 與是否同語言。三項的值都不一樣，少加一項或權重用錯都對不上。"""
        repo1 = MagicMock()
        repo1.language = "Python"

        repo2 = MagicMock()
        repo2.language = "Python"

        topics1 = {"machine-learning", "ai"}
        topics2 = {"machine-learning", "data-science"}

        score, shared, same_lang = RecommenderService.calculate_similarity(
            repo1, repo2, topics1, topics2, 1_000, 10_000
        )

        # 主題 3 個有 1 個共同；語言相同；星數差一個數量級（差 3 個才歸零），星等是 2/3
        assert score == pytest.approx(TOPIC_WEIGHT / 3 + LANGUAGE_WEIGHT + STAR_MAGNITUDE_WEIGHT * 2 / 3)
        assert shared == ["machine-learning"]
        assert same_lang is True

    def test_different_language_reduces_score(self):
        """語言不同時分數較低。"""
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
        # 分數要比語言相同時低
        assert score < TOPIC_WEIGHT + LANGUAGE_WEIGHT


class TestRecommenderServiceFindSimilarRepos:
    """RecommenderService.find_similar_repos 的測試。"""

    def test_returns_empty_for_no_similar(self, test_db, mock_repo):
        """沒有相似 repo 時回傳空清單。"""
        result = RecommenderService.find_similar_repos(mock_repo.id, test_db)
        assert result == []

    def test_returns_similar_repos(self, test_db, mock_repo):
        """回傳資料庫裡的相似 repo。"""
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
    """recalculate_all 方法的測試。"""

    def test_the_summary_counts_every_repo(self, test_db, mock_multiple_repos):
        """摘要的 total_repos 與 processed 都是 repo 數。"""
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
    """get_recommender_service 函式的測試。"""

    @pytest.fixture(autouse=True)
    def reset_singleton(self):
        original = recommender_module._recommender
        recommender_module._recommender = None
        yield
        recommender_module._recommender = original

    def test_returns_singleton(self):
        """每次都回傳同一個實例。"""
        r1 = get_recommender_service()
        r2 = get_recommender_service()

        assert r1 is r2



class TestConvenienceFunctions:
    """模組層級便利函式的測試。"""

    def test_recalculate_all_similarities_function(self, test_db, mock_repo):
        """便利函式回傳 recalculate_all 的摘要；這裡只有一個 repo，沒有配對可算。"""
        result = recalculate_all_similarities(test_db)
        assert result["total_repos"] == 1
        assert result["processed"] == 1


class TestConstants:
    """模組常數的測試。"""

    def test_weights_sum_to_one(self):
        """相似度的各項權重加總為 1.0。"""
        total = TOPIC_WEIGHT + LANGUAGE_WEIGHT + STAR_MAGNITUDE_WEIGHT
        assert total == pytest.approx(1.0)

    def test_min_threshold_reasonable(self):
        """最低相似度門檻落在合理範圍。"""
        assert 0 < MIN_SIMILARITY_THRESHOLD < 1
