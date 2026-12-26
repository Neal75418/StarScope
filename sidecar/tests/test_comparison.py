"""
比較圖表端點的測試。
"""

from datetime import timedelta

import pytest

from constants import SignalType
from db.models import AppSettingKey, Repo, RepoSnapshot, Signal
from services.settings import set_setting
from utils.time import utc_now, utc_today


class TestComparisonEndpoint:
    """POST /api/comparison/chart 的測試。"""

    def test_requires_at_least_2_repos(self, client, mock_repo):
        """少於 2 個 repo 時回 422。"""
        response = client.post("/api/comparison/chart", json={
            "repo_ids": [mock_repo.id],
        })
        assert response.status_code == 422

    def test_max_5_repos(self, client, mock_multiple_repos):
        """超過 5 個 repo 時回 422。"""
        ids = [r.id for r in mock_multiple_repos]
        # mock_multiple_repos 只有 3 個，再補幾個 ID 讓總數超過 5
        response = client.post("/api/comparison/chart", json={
            "repo_ids": ids + [9991, 9992, 9993],
        })
        assert response.status_code == 422

    def test_duplicate_repo_ids(self, client, mock_repo):
        """repo ID 重複時回 422。"""
        response = client.post("/api/comparison/chart", json={
            "repo_ids": [mock_repo.id, mock_repo.id],
        })
        assert response.status_code == 422

    def test_missing_repo(self, client, mock_repo):
        """repo ID 不存在時回 404。"""
        response = client.post("/api/comparison/chart", json={
            "repo_ids": [mock_repo.id, 99999],
        })
        assert response.status_code == 404
        assert "not found" in response.json()["detail"]

    def test_comparison_chart_success(self, client, mock_multiple_repos, test_db):
        """比較成功，回傳資料點。"""
        repos = mock_multiple_repos[:2]
        today = utc_today()
        now = utc_now()

        for repo in repos:
            for i in range(5):
                snap = RepoSnapshot(
                    repo_id=repo.id,
                    snapshot_date=today - timedelta(days=4 - i),
                    fetched_at=now - timedelta(days=4 - i),
                    stars=1000 + i * 100 + repo.id * 10,
                    forks=50 + i * 5,
                    watchers=10, open_issues=2,
                )
                test_db.add(snap)
        test_db.commit()

        response = client.post("/api/comparison/chart", json={
            "repo_ids": [repos[0].id, repos[1].id],
            "time_range": "7d",
        })
        assert response.status_code == 200
        data = response.json()["data"]
        assert len(data["repos"]) == 2
        assert data["time_range"] == "7d"

        for repo_data in data["repos"]:
            assert len(repo_data["data_points"]) == 5
            assert repo_data["color"].startswith("#")
            # 最後一筆快照的星數是 1000 + 4*100 + repo_id*10
            assert repo_data["current_stars"] >= 1400

    def test_comparison_with_signals(self, client, mock_multiple_repos, test_db):
        """比較結果帶訊號資料。"""
        repos = mock_multiple_repos[:2]
        today = utc_today()
        now = utc_now()

        for repo in repos:
            snap = RepoSnapshot(
                repo_id=repo.id,
                snapshot_date=today,
                fetched_at=now,
                stars=1000, forks=50, watchers=10, open_issues=2,
            )
            test_db.add(snap)

        test_db.add(Signal(repo_id=repos[0].id, signal_type=SignalType.VELOCITY, value=25.5))
        test_db.add(Signal(repo_id=repos[0].id, signal_type="trend", value=1))
        test_db.commit()

        response = client.post("/api/comparison/chart", json={
            "repo_ids": [repos[0].id, repos[1].id],
        })
        assert response.status_code == 200
        data = response.json()["data"]

        assert data["repos"][0]["velocity"] == 25.5
        assert data["repos"][0]["trend"] == 1
        # 第二個 repo 沒有訊號
        assert data["repos"][1]["velocity"] is None

    def test_current_stars_are_the_latest_known_whatever_the_range(self, client, mock_multiple_repos, test_db):
        """沒有快照時不知道星數，回 None；真的是 0 顆的回 0；只有範圍之前的資料、又是回填的，也照樣回那時的星數。"""
        never_fetched, no_stars, only_earlier = mock_multiple_repos
        now = utc_now()
        test_db.add_all([
            RepoSnapshot(repo_id=no_stars.id, snapshot_date=now.date(), fetched_at=now,
                         stars=0, forks=0, watchers=0, open_issues=0),
            RepoSnapshot(repo_id=only_earlier.id, snapshot_date=now.date() - timedelta(days=60), fetched_at=now,
                         stars=700, forks=0, watchers=0, open_issues=0),
        ])
        test_db.commit()

        response = client.post("/api/comparison/chart", json={
            "repo_ids": [never_fetched.id, no_stars.id, only_earlier.id], "time_range": "30d",
        })
        assert response.status_code == 200
        repos = response.json()["data"]["repos"]
        assert [r["current_stars"] for r in repos] == [None, 0, 700]
        assert [len(r["data_points"]) for r in repos] == [0, 1, 0]

    @pytest.mark.parametrize("backfilled", [True, False])
    @pytest.mark.parametrize(("time_range", "oldest", "expected"), [
        ("30d", 31, True),
        ("30d", 30, False),  # 範圍的第一天畫得到，不算更早
        ("7d", 8, True),
        ("90d", 90, False),
        ("all", 400, False),
    ])
    def test_says_whether_there_is_data_before_the_range(self, client, mock_multiple_repos, test_db,
                                                          time_range, oldest, expected, backfilled):
        """
        只要有一個 repo 在範圍之前還有資料就是 True，抓取的、回填的都算，它在範圍內一筆都沒有也算：
        畫面靠它決定能不能說「選更長的範圍也是同一張圖」。
        """
        now = utc_now()
        for repo, days in zip(mock_multiple_repos, ([0], [oldest], []), strict=True):
            for days_ago in days:
                at = now - timedelta(days=days_ago)
                test_db.add(RepoSnapshot(repo_id=repo.id, snapshot_date=at.date(), fetched_at=now if backfilled else at,
                                         stars=10, forks=0, watchers=0, open_issues=0))
        test_db.commit()

        response = client.post("/api/comparison/chart", json={
            "repo_ids": [r.id for r in mock_multiple_repos], "time_range": time_range,
        })
        assert response.status_code == 200
        assert response.json()["data"]["has_earlier_data"] is expected

    def test_data_before_the_range_of_repos_not_in_the_chart_does_not_count(self, client, mock_multiple_repos, test_db):
        """封存的不畫、沒選的不在圖上：它們有更早的資料，選更長的範圍也看不到。"""
        shown, archived, not_selected = mock_multiple_repos
        now = utc_now()
        archived.unstarred_at = now
        for repo, days_ago in ((shown, 0), (archived, 60), (not_selected, 60)):
            at = now - timedelta(days=days_ago)
            test_db.add(RepoSnapshot(repo_id=repo.id, snapshot_date=at.date(), fetched_at=at,
                                     stars=10, forks=0, watchers=0, open_issues=0))
        test_db.commit()

        response = client.post("/api/comparison/chart", json={
            "repo_ids": [shown.id, archived.id], "time_range": "30d",
        })
        assert response.status_code == 200
        assert response.json()["data"]["has_earlier_data"] is False

    def test_normalize_mode(self, client, mock_multiple_repos, test_db):
        """正規化（百分比變化）模式。"""
        repos = mock_multiple_repos[:2]
        today = utc_today()
        now = utc_now()

        for repo in repos:
            for i in range(3):
                snap = RepoSnapshot(
                    repo_id=repo.id,
                    snapshot_date=today - timedelta(days=2 - i),
                    fetched_at=now - timedelta(days=2 - i),
                    stars=1000 + i * 100,
                    forks=50 + i * 5,
                    watchers=10, open_issues=2,
                )
                test_db.add(snap)
        test_db.commit()

        response = client.post("/api/comparison/chart", json={
            "repo_ids": [repos[0].id, repos[1].id],
            "normalize": True,
        })
        assert response.status_code == 200
        data = response.json()["data"]

        # 第一個資料點是基準，為 0%
        for repo_data in data["repos"]:
            assert repo_data["data_points"][0]["stars"] == 0

    def test_time_range_all(self, client, mock_multiple_repos, test_db):
        """time_range 為 'all' 時包含所有快照。"""
        repos = mock_multiple_repos[:2]
        today = utc_today()
        now = utc_now()

        for repo in repos:
            for i in [180, 90, 0]:  # 180 天前、90 天前、今天
                snap = RepoSnapshot(
                    repo_id=repo.id,
                    snapshot_date=today - timedelta(days=i),
                    fetched_at=now - timedelta(days=i),
                    stars=1000 + (180 - i) * 10,
                    forks=50, watchers=10, open_issues=2,
                )
                test_db.add(snap)
        test_db.commit()

        response = client.post("/api/comparison/chart", json={
            "repo_ids": [repos[0].id, repos[1].id],
            "time_range": "all",
        })
        assert response.status_code == 200
        data = response.json()["data"]
        for repo_data in data["repos"]:
            assert len(repo_data["data_points"]) == 3

    def test_invalid_time_range(self, client, mock_multiple_repos):
        """time_range 不合法時回 422。"""
        ids = [r.id for r in mock_multiple_repos[:2]]
        response = client.post("/api/comparison/chart", json={
            "repo_ids": ids,
            "time_range": "99d",
        })
        assert response.status_code == 422

    def test_colors_are_different(self, client, mock_multiple_repos, test_db):
        """每個 repo 拿到不同的顏色。"""
        repos = mock_multiple_repos
        today = utc_today()
        now = utc_now()

        for repo in repos:
            test_db.add(RepoSnapshot(
                repo_id=repo.id, snapshot_date=today, fetched_at=now,
                stars=1000, forks=50, watchers=10, open_issues=2,
            ))
        test_db.commit()

        ids = [r.id for r in repos]
        response = client.post("/api/comparison/chart", json={
            "repo_ids": ids,
        })
        data = response.json()["data"]
        colors = [r["color"] for r in data["repos"]]
        assert len(set(colors)) == len(colors)


class TestNormalizeWithZeroBase:
    """
    正規化的基期為 0 時算不出百分比，要回 None 而不是 0。

    0 讀起來是「完全沒變」，跟「算不出來」是兩件事。真實資料裡就有兩個
    追蹤中的 repo 的 open_issues 是 0（deepseek-harness、doocs/advanced-java），
    回 0 的話會在 Issue 圖表上畫出一條假的水平 0 線。
    """

    @staticmethod
    def _seed(test_db, base_issues: int, later_issues: int, slug: str = "a"):
        from datetime import date, datetime
        from db.models import Repo, RepoSnapshot
        from utils.time import utc_now

        repo = Repo(owner=slug, name="r", full_name=f"{slug}/r", url=f"https://github.com/{slug}/r",
                    added_at=utc_now(), updated_at=utc_now())
        test_db.add(repo)
        test_db.flush()
        # 抓取寫下的列：寫入時間跟快照日期同一天（不是的話是回填的列，forks 與 issues 不算）
        test_db.add_all([
            RepoSnapshot(repo_id=repo.id, stars=100, forks=10, open_issues=base_issues,
                         snapshot_date=date(2026, 8, 15), fetched_at=datetime(2026, 8, 15, 3)),
            RepoSnapshot(repo_id=repo.id, stars=150, forks=20, open_issues=later_issues,
                         snapshot_date=date(2026, 8, 16), fetched_at=datetime(2026, 8, 16, 3)),
        ])
        test_db.commit()
        return repo

    @staticmethod
    def _chart(client, repo_ids, normalize=True):
        resp = client.post("/api/comparison/chart", json={
            "repo_ids": repo_ids, "time_range": "all", "normalize": normalize})
        assert resp.status_code == 200, resp.text
        return resp.json()["data"]["repos"]

    def test_zero_base_yields_null_not_zero(self, client, test_db):
        repo = self._seed(test_db, base_issues=0, later_issues=7)
        other = self._seed(test_db, base_issues=5, later_issues=6, slug="b")

        repos = self._chart(client, [repo.id, other.id])
        target = next(r for r in repos if r["repo_id"] == repo.id)

        issues = [p["open_issues"] for p in target["data_points"]]
        assert issues == [None, None], "基期為 0 卻回了數字，圖上會出現一條假的 0 線"

    def test_nonzero_base_still_computes_percent(self, client, test_db):
        repo = self._seed(test_db, base_issues=5, later_issues=6)
        other = self._seed(test_db, base_issues=5, later_issues=5, slug="b")

        repos = self._chart(client, [repo.id, other.id])
        target = next(r for r in repos if r["repo_id"] == repo.id)

        # 5 → 6 是 +20%
        assert [p["open_issues"] for p in target["data_points"]] == [0.0, 20.0]

    def test_genuine_no_change_is_zero_not_null(self, client, test_db):
        """真的沒變化要回 0，不能跟「算不出來」（基期為 0）一樣回 None。"""
        repo = self._seed(test_db, base_issues=5, later_issues=5)
        other = self._seed(test_db, base_issues=5, later_issues=6, slug="b")

        repos = self._chart(client, [repo.id, other.id])
        target = next(r for r in repos if r["repo_id"] == repo.id)

        assert [p["open_issues"] for p in target["data_points"]] == [0.0, 0.0]

    def test_unnormalized_zero_stays_zero(self, client, test_db):
        """沒開正規化時 0 就是 0，不該被改成 None。"""
        repo = self._seed(test_db, base_issues=0, later_issues=7)
        other = self._seed(test_db, base_issues=5, later_issues=6, slug="b")

        repos = self._chart(client, [repo.id, other.id], normalize=False)
        target = next(r for r in repos if r["repo_id"] == repo.id)

        assert [p["open_issues"] for p in target["data_points"]] == [0, 7]


class TestNormalizedStarsWithBackfilledHistory:
    """
    回填的歷史多半從個位數的星數開始。「全部」拿最前面那一列當基期的話，百分比會到幾十萬，其他 repo 的線都被壓平。
    所以大家都從同一天算起，更早的是負的：預設 90 天前；保留天數設得更短時是保留天數那天，設得更長、也抓了更久時是最早抓到的那天。
    """

    @staticmethod
    def _repo(db, name, observed=None, backfilled=None, archived=False):
        """observed、backfilled：{幾天前: 星數}，抓取寫下的列與回填的列"""
        now = utc_now()
        repo = Repo(owner="a", name=name, full_name=f"a/{name}", url=f"https://github.com/a/{name}",
                    unstarred_at=now if archived else None)
        db.add(repo)
        db.flush()
        for rows, is_observed in ((observed or {}, True), (backfilled or {}, False)):
            for days_ago, stars in rows.items():
                at = now - timedelta(days=days_ago)
                db.add(RepoSnapshot(repo_id=repo.id, snapshot_date=at.date(), fetched_at=at if is_observed else now,
                                    stars=stars, forks=0, watchers=0, open_issues=0))
        db.commit()
        return repo

    @staticmethod
    def _percentages(client, *repos, time_range="all"):
        response = client.post("/api/comparison/chart", json={
            "repo_ids": [r.id for r in repos], "time_range": time_range, "normalize": True})
        assert response.status_code == 200, response.text
        return [[p["stars"] for p in r["data_points"]] for r in response.json()["data"]["repos"]]

    @pytest.mark.parametrize(("backfilled", "in_90_days", "in_all"), [
        pytest.param({800: 1, 91: 700, 90: 800, 5: 960}, [0, 20, 25], [-99.88, -12.5, 0, 20, 25], id="a_row_on_that_day"),
        # 回填只有有人按星的日子才有列，那一天多半沒有：從它之後的第一列算，不是之前的最後一列
        pytest.param({100: 700, 80: 800, 20: 900}, [0, 12.5, 25], [-12.5, 0, 12.5, 25], id="no_row_on_that_day"),
    ])
    def test_everything_adds_older_history_to_the_90_day_chart(self, client, test_db, backfilled, in_90_days, in_all):
        """預設保留 90 天：「全部」是 90 天那張圖往左接上更早的歷史，共同的那一段數字一樣"""
        repo = self._repo(test_db, "backfilled", observed={0: 1000}, backfilled=backfilled)
        other = self._repo(test_db, "just-added", observed={3: 480, 0: 510})

        assert self._percentages(client, repo, other, time_range="90d") == [in_90_days, [0, 6.25]]
        assert self._percentages(client, repo, other) == [in_all, [0, 6.25]]

    @pytest.mark.parametrize(("retention", "time_range", "tracked", "backfilled", "expected"), [
        pytest.param("365", "all", {300: 200, 0: 300}, {400: 10, 300: 400, 3: 480},
                     [[0, 50], [-97.5, 0, 20, 25]], id="longer"),
        pytest.param("365", "all", {365: 200, 0: 300}, {400: 10, 365: 400, 3: 480},
                     [[0, 50], [-97.5, 0, 20, 25]], id="longer_and_full"),
        # 剛調長：抓取寫下的列早就只剩 90 天，不會因為改了設定就回來
        pytest.param("365", "all", {90: 200, 0: 300}, {91: 10, 90: 400},
                     [[0, 50], [-97.5, 0, 25]], id="just_raised"),
        pytest.param("30", "90d", {30: 200, 0: 300}, {31: 320, 30: 400},
                     [[0, 50], [-20, 0, 25]], id="shorter_than_the_range"),
        # 設定頁存不進這種值；資料庫裡真的有時照預設的 90 天算，不能整張圖讀不到
        pytest.param("abc", "all", {90: 200, 0: 300}, {400: 10, 90: 400},
                     [[0, 50], [-97.5, 0, 25]], id="unusable"),
    ])
    def test_the_day_follows_the_retention_setting(self, client, test_db, retention, time_range, tracked, backfilled,
                                                   expected):
        """保留天數比 90 天短時從那一天算；比較長時看實際抓了多久，至少從 90 天前算。
        回填過的從更早的日子算的話，跟沒回填的比就不公平"""
        set_setting(AppSettingKey.SNAPSHOT_RETENTION_DAYS, retention, test_db)
        repo = self._repo(test_db, "tracked", observed=tracked)
        other = self._repo(test_db, "backfilled", observed={0: 500}, backfilled=backfilled)

        assert self._percentages(client, repo, other, time_range=time_range) == expected

    @pytest.mark.parametrize(("retention", "last_fetched"), [("90", 200), ("365", 400)])
    def test_a_repo_that_cannot_be_fetched_does_not_move_the_day(self, client, test_db, retention, last_fetched):
        """一直抓不到的 repo 只留著比保留天數更早的最後一列（快照清理會留），別人不能跟著提早"""
        set_setting(AppSettingKey.SNAPSHOT_RETENTION_DAYS, retention, test_db)
        repo = self._repo(test_db, "backfilled", observed={0: 1000}, backfilled={last_fetched - 40: 20, 90: 800})
        stuck = self._repo(test_db, "stuck", observed={last_fetched: 480})

        assert self._percentages(client, repo, stuck) == [[-97.5, 0, 25], [0]]

    def test_an_archived_repo_does_not_move_the_day(self, client, test_db):
        """存好的組合裡封存的 repo 不畫，它抓得比較久也不能改變別人的百分比"""
        set_setting(AppSettingKey.SNAPSHOT_RETENTION_DAYS, "365", test_db)
        repo = self._repo(test_db, "backfilled", observed={0: 1000}, backfilled={250: 20, 90: 800})
        other = self._repo(test_db, "tracked", observed={90: 500, 0: 550})
        archived = self._repo(test_db, "archived", observed={300: 480}, archived=True)

        assert self._percentages(client, repo, other, archived) == [[-97.5, 0, 25], [0, 10]]

    def test_history_that_ends_before_that_day_counts_from_its_last_row(self, client, test_db):
        """回填過、但還沒抓到過，最近 90 天也沒有人按星：沒有那一天之後的列"""
        repo = self._repo(test_db, "never-fetched", backfilled={400: 1, 200: 50})
        other = self._repo(test_db, "tracked", observed={90: 500, 0: 550})

        assert self._percentages(client, repo, other) == [[-98, 0], [0, 10]]
