"""封存的 repo 不該弄壞既有功能。

這幾處對封存的 repo 有特別處理，少了那段處理就會：

- 相似推薦（services/recommender.py 的 find_similar_repos 與 get_personalized_recommendations）：
  指向封存 repo 的 relationship 載入成 None，沒先濾掉就當 Repo 用，AttributeError
- 比較（routers/comparison.py）：把封存的當成不存在，整個請求 404，而不是少一項
- 新增 repo（routers/repos.py）：存在性檢查看不到封存的列，INSERT 撞 full_name 唯一鍵回 500
- feed 的排除清單（services/feed_generator.py 的 collect_watchlist_keys）：不含封存的，取消 star 的 repo 可能又被推薦
"""
from datetime import datetime

import pytest

from constants import SignalType
from db.models import Repo, RepoSnapshot, Signal, SimilarRepo
from utils.time import utc_now, utc_today


@pytest.fixture
def archived_and_live(test_db):
    live = Repo(owner="a", name="live", full_name="a/live",
                url="https://github.com/a/live", github_id=1)
    gone = Repo(owner="a", name="gone", full_name="a/gone",
                url="https://github.com/a/gone", github_id=2,
                unstarred_at=datetime(2026, 8, 16))
    test_db.add_all([live, gone])
    test_db.flush()
    # 封存的 repo 也有快照：比較端點連它的一起查出來。日期要在比較的範圍內（預設 30 天）
    test_db.add_all([
        RepoSnapshot(repo_id=live.id, stars=100, forks=1, snapshot_date=utc_today()),
        RepoSnapshot(repo_id=gone.id, stars=120, forks=2, snapshot_date=utc_today())])
    # /api/trends 只排有該指標訊號的 repo（見 query_trending_repos）。兩個都給
    # velocity，否則下面的滲漏掃描會拿到空榜單，「未封存的有回來」那條守衛就會
    # 因為錯誤的理由失敗——而封存的那個也必須有訊號，否則是靠「沒訊號」而不是
    # 靠「已封存」被擋掉，等於沒測到東西
    test_db.add_all([
        Signal(repo_id=live.id, signal_type=SignalType.VELOCITY,
               value=5.0, calculated_at=utc_now()),
        Signal(repo_id=gone.id, signal_type=SignalType.VELOCITY,
               value=9.0, calculated_at=utc_now())])
    test_db.commit()
    return live, gone


def test_find_similar_repos_survives_an_archived_target(test_db, archived_and_live):
    """關聯載入回 None——直接當 Repo 用會 AttributeError。"""
    from services.recommender import find_similar_repos

    live, gone = archived_and_live
    test_db.add(SimilarRepo(repo_id=live.id, similar_repo_id=gone.id,
                            similarity_score=0.9))
    test_db.commit()

    results = find_similar_repos(live.id, test_db)

    assert all(r["full_name"] != "a/gone" for r in results)


def test_personalized_recommendations_survive_an_archived_target(test_db,
                                                                 archived_and_live):
    from services.recommender import get_personalized_recommendations

    live, gone = archived_and_live
    test_db.add(SimilarRepo(repo_id=live.id, similar_repo_id=gone.id,
                            similarity_score=0.9))
    test_db.commit()

    result = get_personalized_recommendations(test_db, limit=10)

    assert all(r["full_name"] != "a/gone" for r in result["recommendations"])


def test_comparison_skips_archived_instead_of_404ing_everything(client, test_db,
                                                                archived_and_live):
    """存好的比較組合裡有人被取消 star 時，整頁不該壞掉。"""
    live, gone = archived_and_live
    resp = client.post("/api/comparison/chart",
                       json={"repo_ids": [live.id, gone.id]})

    assert resp.status_code == 200
    data = resp.json()["data"]
    assert [r["repo_name"] for r in data["repos"]] == ["a/live"]
    assert data["skipped_archived"] == [gone.id]


def test_adding_an_archived_repo_restores_the_same_row(client, test_db,
                                                       archived_and_live, monkeypatch):
    """存在性檢查必須看得到封存的列。

    看不到的話會一路往下 INSERT，撞上 full_name 唯一鍵回 500。看得到之後要復原，不是回 400 說「已經在追蹤清單」：
    那樣的話追蹤清單上沒有它、從加入這邊又加不回來，使用者得自己想到去設定頁的封存清單。
    """
    from db.soft_delete import include_archived
    from tests.test_star_push import FakeGitHub

    github = FakeGitHub()
    github.ids["a/gone"] = 2  # 跟封存的那一列同一個 repo
    monkeypatch.setattr("routers.repos.get_github_service", lambda: github)

    resp = client.post("/api/repos", json={"owner": "a", "name": "gone"})

    assert resp.status_code == 201
    rows = include_archived(test_db.query(Repo)).filter(Repo.full_name == "a/gone").all()
    assert len(rows) == 1, "不得建立第二列"
    assert rows[0].unstarred_at is None


def test_feed_does_not_recommend_an_archived_repo(test_db, archived_and_live):
    """產生推薦時的排除清單（collect_watchlist_keys）要包含封存的 repo。

    SeenRepo 擋不住這種：從 star 匯入、沒經過 feed 的 repo 沒有 SeenRepo 記錄。
    """
    from services.feed_generator import collect_watchlist_keys

    ids, names = collect_watchlist_keys(test_db)

    assert 2 in ids
    assert "a/gone" in names


# --- 滲漏掃描 ---


LISTING_ENDPOINTS = [
    "/api/repos",
    "/api/export/watchlist.json",
    "/api/export/watchlist.csv",
    "/api/trends",
]


@pytest.mark.parametrize("endpoint", LISTING_ENDPOINTS)
def test_archived_repo_does_not_leak_into_any_listing(client, archived_and_live, endpoint):
    """LISTING_ENDPOINTS 這四個端點不能帶出封存的 repo（其他 GET 端點由 test_archived_repos_hidden.py 掃）。

    這四個都直接查 Repo，封存的預設就被排除、不用自己加條件；要是用了 include_archived 又忘了濾回來，這裡會紅。
    """
    resp = client.get(endpoint)

    assert resp.status_code == 200
    assert "a/gone" not in resp.text, f"{endpoint} 洩漏了封存的 repo"
    assert "a/live" in resp.text, f"{endpoint} 連未封存的都沒回，測試本身可能沒生效"
