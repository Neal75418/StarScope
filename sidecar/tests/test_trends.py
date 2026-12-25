"""
趨勢端點的測試。
"""

import pytest


class TestTrendsEndpoints:
    """/api/trends 端點的測試。"""

    def test_get_trends_empty(self, client):
        """沒有 repo 時查趨勢回空清單。"""
        response = client.get("/api/trends/")
        assert response.status_code == 200
        data = response.json()
        assert data["success"] is True
        assert data["data"]["repos"] == []
        assert data["data"]["total"] == 0
        assert data["data"]["sort_by"] == "velocity"
        assert "velocity" in data["message"]

    def test_get_trends_with_sort(self, client, test_db):
        """sort_by 參數會改變結果的排序。"""
        from db.models import Repo, Signal
        from utils.time import utc_now
        from constants import SignalType

        # 兩個 repo：repo_a 的 velocity 較高，repo_b 的 stars_delta_7d 較高
        repo_a = Repo(
            owner="alpha", name="fast", full_name="alpha/fast",
            url="https://github.com/alpha/fast",
            language="Python", added_at=utc_now(), updated_at=utc_now(),
        )
        repo_b = Repo(
            owner="beta", name="popular", full_name="beta/popular",
            url="https://github.com/beta/popular",
            language="Python", added_at=utc_now(), updated_at=utc_now(),
        )
        test_db.add_all([repo_a, repo_b])
        test_db.flush()

        test_db.add(Signal(repo_id=repo_a.id, signal_type=SignalType.VELOCITY, value=100.0, calculated_at=utc_now()))
        test_db.add(Signal(repo_id=repo_a.id, signal_type=SignalType.STARS_DELTA_7D, value=10.0, calculated_at=utc_now()))
        test_db.add(Signal(repo_id=repo_b.id, signal_type=SignalType.VELOCITY, value=20.0, calculated_at=utc_now()))
        test_db.add(Signal(repo_id=repo_b.id, signal_type=SignalType.STARS_DELTA_7D, value=500.0, calculated_at=utc_now()))
        test_db.commit()

        resp_vel = client.get("/api/trends/?sort_by=velocity")
        repos_vel = resp_vel.json()["data"]["repos"]
        assert len(repos_vel) == 2, f"Expected 2 repos, got {len(repos_vel)}"
        assert repos_vel[0]["full_name"] == "alpha/fast"

        resp_delta = client.get("/api/trends/?sort_by=stars_delta_7d")
        repos_delta = resp_delta.json()["data"]["repos"]
        assert len(repos_delta) == 2, f"Expected 2 repos, got {len(repos_delta)}"
        assert repos_delta[0]["full_name"] == "beta/popular"

    def test_get_trends_with_limit(self, client, test_db):
        """limit 參數會限制回傳的 repo 數量。"""
        from db.models import Repo, Signal
        from utils.time import utc_now
        from constants import SignalType

        for i in range(3):
            repo = Repo(
                owner=f"org{i}", name=f"lib{i}", full_name=f"org{i}/lib{i}",
                url=f"https://github.com/org{i}/lib{i}",
                language="Python", added_at=utc_now(), updated_at=utc_now(),
            )
            test_db.add(repo)
            test_db.flush()
            test_db.add(Signal(
                repo_id=repo.id, signal_type=SignalType.VELOCITY,
                value=10.0 * (i + 1), calculated_at=utc_now(),
            ))
        test_db.commit()

        resp_all = client.get("/api/trends/")
        assert resp_all.json()["data"]["total"] == 3

        resp_limited = client.get("/api/trends/?limit=2")
        assert resp_limited.status_code == 200
        data = resp_limited.json()
        assert data["success"] is True
        assert len(data["data"]["repos"]) == 2

    def test_get_trends_invalid_sort(self, client):
        """sort_by 不合法時回驗證錯誤。"""
        response = client.get("/api/trends/?sort_by=invalid")
        assert response.status_code == 422


class TestTrendsOnlyRanksReposThatHaveTheMetric:
    """
    依某個指標排序時，沒有那個指標的 repo 不該出現在榜上。

    OUTER JOIN 配 coalesce(value, 0) 會把「沒資料」當成「零成長」。
    實測：signals 表裡沒有半筆 stars_delta_30d 時，94 個 repo
    全部並列 0，順序由資料庫決定——第 5 名是七天只漲 62 顆星的專案，而漲了
    2,033 的不在前六。看起來卻像一份真的排行榜。
    """

    @staticmethod
    def _seed(test_db):
        from db.models import Repo, Signal
        from utils.time import utc_now
        from constants import SignalType

        repos = {}
        for owner, name in [("a", "has-30d"), ("b", "no-30d"), ("c", "also-no-30d")]:
            r = Repo(
                owner=owner, name=name, full_name=f"{owner}/{name}",
                url=f"https://github.com/{owner}/{name}",
                added_at=utc_now(), updated_at=utc_now(),
            )
            test_db.add(r)
            repos[name] = r
        test_db.flush()

        # 三個都有 velocity，只有一個有 30 天增量
        for name, vel in [("has-30d", 5.0), ("no-30d", 900.0), ("also-no-30d", 800.0)]:
            test_db.add(Signal(repo_id=repos[name].id, signal_type=SignalType.VELOCITY,
                               value=vel, calculated_at=utc_now()))
        test_db.add(Signal(repo_id=repos["has-30d"].id, signal_type=SignalType.STARS_DELTA_30D,
                           value=42.0, calculated_at=utc_now()))
        test_db.commit()
        return repos

    def test_only_repos_with_the_metric_are_ranked(self, client, test_db):
        self._seed(test_db)

        repos = client.get("/api/trends/?sort_by=stars_delta_30d").json()["data"]["repos"]

        # 缺 30 天資料的兩個不能上榜：沒資料不能當成 0（見 services/queries.py 的 INNER JOIN 說明）
        assert [r["full_name"] for r in repos] == ["a/has-30d"]

    def test_metric_with_no_data_at_all_returns_an_empty_ranking(self, client, test_db):
        self._seed(test_db)

        body = client.get("/api/trends/?sort_by=acceleration").json()["data"]

        assert body["repos"] == []
        assert body["total"] == 0

    def test_sorts_that_do_have_data_are_unaffected(self, client, test_db):
        self._seed(test_db)

        repos = client.get("/api/trends/?sort_by=velocity").json()["data"]["repos"]

        assert [r["full_name"] for r in repos] == ["b/no-30d", "c/also-no-30d", "a/has-30d"]


class TestMinimumStarsMeansTheCurrentCount:
    """最低星數比的是目前的星數，也就是榜單上顯示的那個（最新一列，回填的也算）。比「哪一天達到過」的話，掉到門檻以下的
    會一直留在榜上：回填的歷史不會過期"""

    @staticmethod
    def _repo(db, name, stars_by_days_ago, observed=(0,), archived=False):
        from datetime import timedelta
        from constants import SignalType
        from db.models import Repo, RepoSnapshot, Signal
        from utils.time import utc_now

        now = utc_now()
        repo = Repo(owner="a", name=name, full_name=f"a/{name}", url=f"https://github.com/a/{name}",
                    unstarred_at=now if archived else None)
        db.add(repo)
        db.flush()
        db.add(Signal(repo_id=repo.id, signal_type=SignalType.VELOCITY, value=1.0, calculated_at=now))
        # 照給的順序寫：回填的舊日期列 id 比較大。observed 是抓取寫下的那幾天，其餘是回填的
        for days_ago, stars in stars_by_days_ago:
            at = now - timedelta(days=days_ago)
            db.add(RepoSnapshot(repo_id=repo.id, snapshot_date=at.date(), fetched_at=at if days_ago in observed else now,
                                stars=stars, forks=0, watchers=0, open_issues=0))
            db.flush()
        db.commit()

    @staticmethod
    def _listed(client, source):
        """榜單或匯出檔列出的 (名稱, 星數)"""
        import csv
        import io

        response = client.get(source, params={"min_stars": 1000})
        assert response.status_code == 200
        if source.endswith(".csv"):
            rows = list(csv.DictReader(io.StringIO(response.content.decode("utf-8-sig"))))
        else:
            body = response.json()
            rows = body.get("data", body)["repos"]
        return {(row["full_name"], int(row["stars"])) for row in rows}

    @pytest.mark.parametrize("source", ["/api/trends/", "/api/export/trends.json", "/api/export/trends.csv"])
    def test_only_repos_that_reach_it_now_are_listed(self, client, test_db, source):
        self._repo(test_db, "fell-below", [(0, 950), (110, 1010)])
        self._repo(test_db, "grew-past", [(0, 1200), (110, 900)])
        self._repo(test_db, "exactly", [(0, 1000)])
        self._repo(test_db, "backfilled-since", [(200, 900), (3, 1300)], observed=(200,))
        self._repo(test_db, "no-snapshot", [])
        self._repo(test_db, "archived", [(0, 5000)], archived=True)

        assert self._listed(client, source) == {("a/grew-past", 1200), ("a/exactly", 1000), ("a/backfilled-since", 1300)}


class TestTrendsReportsWhichSortsHaveNoData:
    """
    空的排序鍵要回報給前端。

    不回報的話，選「30 天變化」這種鍵會落到前端的 emptyFiltered 文案：那句話叫人放寬語言或最低星數，
    但沒有任何 repo 算得出這個指標時，放寬也不會有東西。
    """

    def test_empty_sorts_lists_metrics_with_no_signals(self, client, test_db):
        from db.models import Repo, Signal
        from utils.time import utc_now
        from constants import SignalType

        r = Repo(owner="a", name="b", full_name="a/b", url="https://github.com/a/b",
                 added_at=utc_now(), updated_at=utc_now())
        test_db.add(r)
        test_db.flush()
        test_db.add(Signal(repo_id=r.id, signal_type=SignalType.VELOCITY,
                           value=1.0, calculated_at=utc_now()))
        test_db.commit()

        empty = client.get("/api/trends/").json()["data"]["empty_sorts"]

        assert "velocity" not in empty
        for key in ("stars_delta_30d", "acceleration", "forks_delta_7d", "issues_delta_7d"):
            assert key in empty, f"{key} 沒有任何訊號，應該被列為空"

    def test_empty_sorts_survives_the_response_model(self, client):
        """
        response_model 會靜默丟掉未宣告的欄位。這條測的是「電線有沒有通」，
        不是後端算得對不對。
        """
        body = client.get("/api/trends/").json()["data"]

        assert "empty_sorts" in body, "欄位沒有出現在 HTTP 回應裡（多半是 schema 沒宣告）"
        assert isinstance(body["empty_sorts"], list)


class TestTrendStableIsNotMissing:
    """
    trend 為 0 代表「持平」，不是「沒有資料」。

    寫成 `int(trend_val) if trend_val else None` 的話，0.0 是 falsy，持平的
    repo 會回 None，前端畫成「—」（無資料）而不是「→」（持平）。實測真實資料裡
    10 個 repo 中招，同一個 repo 在追蹤清單 API 回 0、在趨勢 API 回 None。
    """

    def test_zero_trend_is_reported_as_zero(self, client, test_db):
        from db.models import Repo, Signal
        from utils.time import utc_now
        from constants import SignalType

        r = Repo(owner="flat", name="repo", full_name="flat/repo",
                 url="https://github.com/flat/repo", added_at=utc_now(), updated_at=utc_now())
        test_db.add(r)
        test_db.flush()
        test_db.add(Signal(repo_id=r.id, signal_type=SignalType.VELOCITY,
                           value=0.1, calculated_at=utc_now()))
        test_db.add(Signal(repo_id=r.id, signal_type=SignalType.TREND,
                           value=0.0, calculated_at=utc_now()))
        test_db.commit()

        repos = client.get("/api/trends/?sort_by=velocity").json()["data"]["repos"]

        assert repos[0]["trend"] == 0, "持平被回報成 None，前端會畫成「無資料」"
        assert repos[0]["trend"] is not None

    def test_missing_trend_is_still_none(self, client, test_db):
        """真的沒有 trend 訊號時回 None：沒有資料也不能說成持平。"""
        from db.models import Repo, Signal
        from utils.time import utc_now
        from constants import SignalType

        r = Repo(owner="unknown", name="repo", full_name="unknown/repo",
                 url="https://github.com/unknown/repo", added_at=utc_now(), updated_at=utc_now())
        test_db.add(r)
        test_db.flush()
        test_db.add(Signal(repo_id=r.id, signal_type=SignalType.VELOCITY,
                           value=0.1, calculated_at=utc_now()))
        test_db.commit()

        repos = client.get("/api/trends/?sort_by=velocity").json()["data"]["repos"]

        assert repos[0]["trend"] is None
