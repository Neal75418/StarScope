"""
repo 端點的測試。
"""

import asyncio
import json
from datetime import datetime
from typing import cast
from unittest.mock import AsyncMock, MagicMock, patch

import httpx
import pytest

from middleware.rate_limit import limiter
from services.github import GitHubAPIError, GitHubNotFoundError, GitHubService
from services import scheduler
from services.scheduler import get_scheduler_health


@pytest.fixture(autouse=True)
def _fresh_rate_limits():
    """/repos/fetch-all 限流 5/minute：整檔累積的呼叫超過就被擋成 429，測的就不是那條測試要測的事。"""
    limiter.reset()


@pytest.fixture(autouse=True)
def _restore_scheduler_state():
    """fetch-all 走排程的實作，會寫模組層的健康狀態與連續失敗計數：不還原的話，測試順序一換就互相污染。"""
    with scheduler._health_lock:
        health = dict(scheduler._scheduler_health)
    with scheduler._failure_counts_lock:
        failures = dict(scheduler._repo_failure_counts)
    yield
    with scheduler._health_lock:
        scheduler._scheduler_health.clear()
        scheduler._scheduler_health.update(health)
    with scheduler._failure_counts_lock:
        scheduler._repo_failure_counts.clear()
        scheduler._repo_failure_counts.update(failures)


MOCK_GITHUB_REPO_DATA = {
    "id": 10270250,
    "name": "react",
    "full_name": "facebook/react",
    "description": "A JavaScript library for building UIs",
    "default_branch": "main",
    "language": "JavaScript",
    "stargazers_count": 220000,
    "forks_count": 45000,
    "subscribers_count": 6000,
    "open_issues_count": 1200,
    "created_at": "2013-05-24T16:15:54Z",
}


def _mock_github_service(**repo_overrides):
    """做一個假的 GitHub service，get_repo 回傳指定的 repo 資料。

    回傳的是 mock service 本身，patch 由呼叫端自己做（例如設成 get_github_service 的 return_value）。
    ``repo_overrides`` 會合併進 MOCK_GITHUB_REPO_DATA。
    """
    mock_service = AsyncMock()
    # 讀得到 Keyring（AsyncMock 的屬性預設是 truthy 的 mock）
    mock_service.token_unreadable = False
    mock_service.get_repo.return_value = {**MOCK_GITHUB_REPO_DATA, **repo_overrides}
    return mock_service


class TestReposEndpoints:
    """/api/repos 端點的測試。"""

    def test_list_repos_empty(self, client):
        """資料庫是空的時列出 repo。"""
        response = client.get("/api/repos")
        assert response.status_code == 200
        data = response.json()
        assert data["success"] is True
        assert data["data"]["repos"] == []
        assert data["data"]["total"] == 0

    def test_list_repos_with_data(self, client, mock_repo):
        """列出 repo 時回傳既有的 repo。"""
        response = client.get("/api/repos")
        assert response.status_code == 200
        data = response.json()
        assert data["success"] is True
        assert data["data"]["total"] == 1
        assert data["data"]["repos"][0]["full_name"] == "testowner/testrepo"

    def test_list_repos_pagination(self, client, mock_multiple_repos):
        """帶分頁參數列出 repo。"""
        response = client.get("/api/repos?page=1&per_page=2")
        assert response.status_code == 200
        data = response.json()
        assert data["success"] is True
        assert len(data["data"]["repos"]) == 2
        assert data["data"]["total"] == 3
        assert data["data"]["page"] == 1
        assert data["data"]["per_page"] == 2
        assert data["data"]["total_pages"] == 2

    def test_list_repos_pagination_page_only_fails(self, client):
        """只給 page、不給 per_page 時回 400。"""
        response = client.get("/api/repos?page=1")
        assert response.status_code == 400
        assert "Both" in response.json()["detail"]

    def test_list_repos_pagination_per_page_only_fails(self, client):
        """只給 per_page、不給 page 時回 400。"""
        response = client.get("/api/repos?per_page=10")
        assert response.status_code == 400
        assert "Both" in response.json()["detail"]

    def test_add_repo_success(self, client):
        """用 owner+name 加入新的 repo（GitHub 是 mock）。"""
        with patch("routers.repos.get_github_service") as mock_gh:
            mock_gh.return_value = _mock_github_service()

            response = client.post("/api/repos", json={
                "owner": "facebook",
                "name": "react"
            })

        assert response.status_code == 201
        data = response.json()
        assert data["success"] is True
        assert data["data"]["full_name"] == "facebook/react"
        assert data["data"]["language"] == "JavaScript"
        assert data["message"] == "Repository facebook/react added to watchlist"

    def test_add_repo_via_url(self, client):
        """用 GitHub URL 加入新的 repo。"""
        with patch("routers.repos.get_github_service") as mock_gh:
            mock_gh.return_value = _mock_github_service()

            response = client.post("/api/repos", json={
                "url": "https://github.com/facebook/react"
            })

        assert response.status_code == 201
        data = response.json()
        assert data["data"]["full_name"] == "facebook/react"

    def test_add_repo_duplicate(self, client, mock_repo):
        """加入已經存在的 repo 回 400。"""
        response = client.post("/api/repos", json={
            "owner": "testowner",
            "name": "testrepo"
        })
        assert response.status_code == 400
        assert "already in your watchlist" in response.json()["detail"]
        # 前端靠這個 code 說「已經在追蹤清單」，而不是「沒有加入」
        assert response.json()["code"] == "ALREADY_TRACKED"

    def test_add_repo_invalid_format(self, client):
        """格式不對（只有 name、沒有 owner）時加入 repo 回 422。"""
        response = client.post("/api/repos", json={"name": "invalid"})
        assert response.status_code == 422  # 沒給 url 時，Pydantic model_validator 要求 owner 與 name 都要有

    def test_add_repo_missing_fields(self, client):
        """缺必填欄位時加入 repo 回 422。"""
        response = client.post("/api/repos", json={})
        assert response.status_code == 422  # Pydantic model_validator 要求 owner+name 或 url

    def test_get_repo_success(self, client, mock_repo):
        """用 ID 取得單一 repo。"""
        response = client.get(f"/api/repos/{mock_repo.id}")
        assert response.status_code == 200
        data = response.json()
        assert data["success"] is True
        assert data["data"]["full_name"] == "testowner/testrepo"

    def test_delete_refuses_a_tracked_repo(self, client, mock_repo):
        """永久刪除只接受已封存的 repo。

        追蹤清單上的「移除」是取消追蹤（POST /unstar），會保留快照與訊號。
        永久刪除會 cascade 掉快照、訊號與警示規則且不可復原，所以只能從封存清單
        發動，不能是追蹤清單上的一次誤點。
        """
        response = client.delete(f"/api/repos/{mock_repo.id}")
        assert response.status_code == 400

    def test_delete_removes_an_archived_repo(self, client, test_db, mock_repo):
        from utils.time import utc_now

        mock_repo.unstarred_at = utc_now()
        test_db.commit()

        assert client.delete(f"/api/repos/{mock_repo.id}").status_code == 204
        assert client.get(f"/api/repos/{mock_repo.id}").status_code == 404

    def test_delete_nonexistent_repo(self, client):
        """刪除不存在的 repo 回 404。"""
        response = client.delete("/api/repos/99999")
        assert response.status_code == 404

    def test_fetch_repo_success(self, client, mock_repo):
        """手動抓取單一 repo 的最新資料。"""
        with patch("routers.repos.get_github_service") as mock_gh:
            # id 要跟 mock_repo 的 github_id 一樣：不一樣就是別人的 repo，會改用 id 再問
            mock_gh.return_value = _mock_github_service(
                full_name="testowner/testrepo", name="testrepo", id=mock_repo.github_id
            )

            response = client.post(f"/api/repos/{mock_repo.id}/fetch")

        assert response.status_code == 200
        data = response.json()
        assert data["success"] is True
        assert "refreshed" in data["message"].lower()

    def test_fetch_nonexistent_repo(self, client):
        """抓取不存在的 repo 回 404。"""
        response = client.post("/api/repos/99999/fetch")
        assert response.status_code == 404

    def test_fetch_all_repos_success(self, client, mock_repo):
        """批次重新整理所有 repo。"""
        with patch("services.scheduler.fetch_repo_data", new_callable=AsyncMock) as mock_fetch:
            mock_fetch.return_value = _github_payload("testowner", "testrepo")

            response = client.post("/api/repos/fetch-all")

        assert response.status_code == 200
        data = response.json()
        assert data["success"] is True
        assert "Refreshed 1" in data["message"]

    def test_fetch_all_repos_partial_failure(self, client, mock_multiple_repos):
        """批次重新整理時部分 repo 失敗（GitHubNotFoundError）。"""
        # 抓取是併發的，依名字決定哪個失敗，不依呼叫順序
        async def mock_fetch(owner, name, github_id=None):
            if name == "vue":
                raise GitHubNotFoundError(f"{owner}/{name}", 404)
            return _github_payload(owner, name)

        with patch("services.scheduler.fetch_repo_data", side_effect=mock_fetch):
            response = client.post("/api/repos/fetch-all")

        assert response.status_code == 200
        data = response.json()
        assert "1 failed" in data["message"]

    def test_fetch_all_repos_api_error(self, client, mock_repo):
        """批次重新整理時碰到 GitHubAPIError。"""
        with patch("services.scheduler.fetch_repo_data", new_callable=AsyncMock) as mock_fetch:
            mock_fetch.side_effect = GitHubAPIError("GitHub API forbidden (remaining: 12)", 403)

            response = client.post("/api/repos/fetch-all")

        assert response.status_code == 200
        data = response.json()
        assert "1 failed" in data["message"]


    def test_fetch_all_returns_409_when_one_is_already_running(self, client, mock_repo):
        """撞到進行中的抓取要回 409，不是回 200。

        回 200 的話「我沒做」與「做完了」在呼叫端長得一模一樣——前端的 apiCall
        只取 data，message 會被丟掉——畫面因此會謊稱抓取已完成。實測：POST 14ms
        就回應，真正的抓取 12 秒後才結束。
        """
        from services.scheduler import fetch_all_lock

        async def _hold_and_call():
            async with fetch_all_lock:
                return client.post("/api/repos/fetch-all")

        response = asyncio.run(_hold_and_call())

        assert response.status_code == 409
        assert "already in progress" in json.dumps(response.json()).lower()

    def test_fetch_all_lock_is_released_so_the_next_call_still_runs(self, client, mock_repo):
        """正常抓完一輪後鎖要放掉——沒放的話之後的全量抓取都做不了：手動的回 409，排程的跳過。
        剛抓過的也再抓一次：手動的不看上次什麼時候抓。"""
        with patch("services.scheduler.fetch_repo_data", new_callable=AsyncMock) as mock_fetch:
            # id 對不上的話（查到的是別的 repo）什麼都不寫，下一次就不是「剛抓過」
            mock_fetch.return_value = {**_github_payload("testowner", "testrepo"), "id": mock_repo.github_id}
            first, second = (client.post("/api/repos/fetch-all") for _ in range(2))

        assert (first.status_code, second.status_code) == (200, 200)
        assert first.json()["data"]["repos"][0]["stars"] == MOCK_GITHUB_REPO_DATA["stargazers_count"]
        assert mock_fetch.await_count == 2


def _github_payload(owner: str, name: str) -> dict:
    return {**MOCK_GITHUB_REPO_DATA, "full_name": f"{owner}/{name}", "name": name}


@pytest.fixture
def github_answering():
    """回應由 handler 決定的 GitHubService：請求照樣走過 _check_github_errors，只是不連網路。"""
    made: list[GitHubService] = []

    def make(handler) -> GitHubService:
        service = GitHubService(token=None)
        service._client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        made.append(service)
        return service

    yield make
    for service in made:
        asyncio.run(service.aclose())


class TestFetchAllSurvivesGitHubFailures:
    """手動「全部重新整理」與排程走同一份實作：一個 repo 失敗只算它失敗，其他照常更新。"""

    def test_a_github_5xx_counts_as_failed_and_the_rest_still_refresh(self, client, mock_multiple_repos):
        async def fetch(owner, name, github_id=None):
            if name == "vue":
                raise GitHubAPIError("GitHub API error (HTTP 502)", 502)
            return _github_payload(owner, name)

        with patch("services.scheduler.fetch_repo_data", side_effect=fetch):
            response = client.post("/api/repos/fetch-all")

        assert response.status_code == 200
        data = response.json()["data"]
        assert (data["success_count"], data["failed_count"]) == (2, 1)

    def test_github_unreachable_counts_as_failed_instead_of_aborting(self, client, mock_multiple_repos):
        async def fetch(owner, name, github_id=None):
            if name == "vue":
                raise httpx.ConnectError("connection refused")
            return _github_payload(owner, name)

        with patch("services.scheduler.fetch_repo_data", side_effect=fetch):
            response = client.post("/api/repos/fetch-all")

        assert response.status_code == 200
        data = response.json()["data"]
        assert (data["success_count"], data["failed_count"]) == (2, 1)

    def test_a_rejected_token_stops_the_round(self, client, mock_multiple_repos):
        """token 失效（401）不會自己好：剩下的 repo 不再送、也不重試，沒送的算失敗。
        照送只會拿到同一個錯誤；無效的驗證送多了，GitHub 還會暫時連正確的 token 也拒絕。"""
        with patch("services.scheduler.FETCH_CONCURRENCY", 1), \
             patch("services.scheduler.fetch_repo_data", new_callable=AsyncMock) as mock_fetch:
            mock_fetch.side_effect = GitHubAPIError("GitHub API authentication failed - check token", 401)
            response = client.post("/api/repos/fetch-all")

        assert response.status_code == 200
        assert mock_fetch.await_count == 1
        assert response.json()["data"]["failed_count"] == 3

    def test_a_token_rejected_before_is_still_tried_when_asked(self, client, mock_multiple_repos):
        """token 之前被拒絕過，使用者自己按的照送。背景整輪不送由 test_services_scheduler.py 驗；
        成功一次就不再當成被拒絕（背景跟著恢復），由 test_github_service.py 的 TestARejectedTokenIsRemembered 驗"""
        async def fetch(owner, name, github_id=None):
            return _github_payload(owner, name)

        with patch("services.scheduler.get_github_service", return_value=MagicMock(token_rejected=True)), \
             patch("services.scheduler.fetch_repo_data", side_effect=fetch):
            response = client.post("/api/repos/fetch-all")

        assert response.json()["data"]["success_count"] == 3

    def test_records_the_fetch_for_the_freshness_label(self, client, mock_repo):
        """儀表板的抓取時間讀 last_fetch_success：手動重新整理成功後不能還停在上一輪排程的時間。"""
        with scheduler._health_lock:
            scheduler._scheduler_health["last_fetch_success"] = None
        with patch("services.scheduler.fetch_repo_data", new_callable=AsyncMock) as mock_fetch:
            mock_fetch.return_value = _github_payload("testowner", "testrepo")
            client.post("/api/repos/fetch-all")

        assert get_scheduler_health()["last_fetch_success"] is not None

    def test_a_failed_round_is_an_error_not_a_refresh(self, client, mock_repo):
        """整輪層級的資料庫錯誤（不是個別 repo 的失敗）：回 200 的話畫面會謊稱已更新。"""
        failed_round = {"success": 0, "errors": 0, "skipped": 0, "job_error": "database is locked"}
        with patch("services.scheduler.fetch_all_repos_holding_lock", new_callable=AsyncMock) as run:
            run.return_value = failed_round
            response = client.post("/api/repos/fetch-all")

        assert response.status_code == 500


class TestSingleFetchReportsGitHubFailuresAsBadGateway:
    """上游（GitHub）失敗要回 502，前端才分得出是 GitHub 的問題；沒有對應 handler 時一律變成籠統的 500。"""

    def test_github_5xx_is_502(self, client, mock_repo, github_answering):
        service = github_answering(lambda request: httpx.Response(502, request=request))
        with patch("routers.repos.get_github_service", return_value=service):
            response = client.post(f"/api/repos/{mock_repo.id}/fetch")

        assert response.status_code == 502
        # 這段文字會直接顯示在畫面上：handler 已經加了「GitHub API error:」，例外訊息不必再說一次
        assert response.json()["detail"].count("GitHub API error") == 1

    def test_github_unreachable_is_502(self, client, mock_repo, github_answering):
        def refuse(request):
            raise httpx.ConnectError("connection refused", request=request)

        service = github_answering(refuse)
        with patch("routers.repos.get_github_service", return_value=service):
            response = client.post(f"/api/repos/{mock_repo.id}/fetch")

        assert response.status_code == 502


class TestGitHubFailuresSayWhatKind:
    """畫面要依原因給不同的說法：授權失效等再久也不會好，不能和暫時性的失敗用同一句「稍後再試」。"""

    @staticmethod
    def _fetch(client, mock_repo, github_answering, answer):
        service = github_answering(answer)
        with patch("routers.repos.get_github_service", return_value=service):
            return client.post(f"/api/repos/{mock_repo.id}/fetch")

    def test_rejected_token_is_marked_as_an_auth_failure(self, client, mock_repo, github_answering):
        response = self._fetch(
            client, mock_repo, github_answering, lambda request: httpx.Response(401, request=request))

        assert response.status_code == 502
        assert response.json()["code"] == "GITHUB_AUTH_FAILED"

    def test_forbidden_without_rate_limit_headers_is_marked_as_forbidden(
            self, client, mock_repo, github_answering):
        response = self._fetch(
            client, mock_repo, github_answering, lambda request: httpx.Response(403, request=request))

        assert response.status_code == 502
        assert response.json()["code"] == "GITHUB_FORBIDDEN"

    def test_a_github_outage_carries_no_code(self, client, mock_repo, github_answering):
        response = self._fetch(
            client, mock_repo, github_answering, lambda request: httpx.Response(503, request=request))

        assert response.status_code == 502
        assert "code" not in response.json()

    def test_a_missing_repository_is_marked_as_gone_from_github(
            self, client, mock_repo, github_answering):
        """本機找不到（get_repo_or_404）也是 404，但不帶這個 code：前端靠它分辨是哪一邊找不到。"""
        response = self._fetch(
            client, mock_repo, github_answering, lambda request: httpx.Response(404, request=request))

        assert response.status_code == 404
        assert response.json()["code"] == "GITHUB_NOT_FOUND"


class TestStarsDelta1dOnTheWire:
    """service 層的測試（test_services_analyzer.py）驗不到 stars_delta_1d 有沒有走出 RepoWithSignals 這個
    response_model：欄位被濾掉時不會有錯誤。掉了的話，還沒有七日資料的期間 computeMovers 找不到窗口，
    儀表板的漲幅排行（MoversPanel）一直顯示「Building history」。
    """

    def test_stars_delta_1d_survives_the_repos_endpoint(self, client, mock_repo, test_db):
        from datetime import timedelta
        from db.models import RepoSnapshot
        from services.analyzer import calculate_signals
        from utils.time import utc_today

        today = utc_today()
        test_db.add_all([
            RepoSnapshot(repo_id=mock_repo.id, stars=900, forks=0, watchers=0,
                         open_issues=0, snapshot_date=today - timedelta(days=1)),
            RepoSnapshot(repo_id=mock_repo.id, stars=1000, forks=0, watchers=0,
                         open_issues=0, snapshot_date=today),
        ])
        test_db.commit()
        calculate_signals(mock_repo.id, test_db)
        test_db.commit()

        response = client.get("/api/repos")
        repo_data = response.json()["data"]["repos"][0]

        assert repo_data["stars_delta_1d"] == 100.0, (
            "service 算出來的值要能原封不動送到線上；掉了的話這裡會看到 None 而不是報錯"
        )


class TestInputValidation:
    """repo 端點的輸入驗證。"""

    def test_owner_name_too_long(self, client):
        """owner 名稱過長時拒絕。"""
        response = client.post("/api/repos", json={
            "owner": "a" * 40,
            "name": "test"
        })
        assert response.status_code == 400

    def test_repo_name_too_long(self, client):
        """repo 名稱過長時拒絕。"""
        response = client.post("/api/repos", json={
            "owner": "test",
            "name": "a" * 101
        })
        assert response.status_code == 400

    @pytest.mark.parametrize("owner", ["a/b", "..", "a.b", "a b", "a?b", "a#b", "a%2Fb", "名稱", ""])
    def test_invalid_owner_format(self, client, owner):
        """owner 格式不合法時拒絕：它會放進打 GitHub 的網址，會改變路徑的字元都不收。"""
        with patch("routers.repos.get_github_service") as mock_gh:
            response = client.post("/api/repos", json={"owner": owner, "name": "test"})

        assert response.status_code == 400
        assert mock_gh.mock_calls == []

    @pytest.mark.parametrize("owner", ["snake_case", "ends-with-", "double--hyphen", "octo_acme", "a" * 39])
    def test_accounts_outside_the_rules_for_new_names_are_accepted(self, client, owner):
        """GitHub 上有不合現行命名規則的既有帳號：帶底線、結尾是 -、連續兩個 -。"""
        with patch("routers.repos.get_github_service") as mock_gh:
            mock_gh.return_value = _mock_github_service()
            response = client.post("/api/repos", json={"owner": owner, "name": "test"})

        assert response.status_code == 201
        assert mock_gh.return_value.get_repo.await_args.args == (owner, "test")

    @pytest.mark.parametrize("suffix", ["?tab=readme-ov-file", "#readme", "/", "/issues?q=is%3Aopen", ".git", ".git?x=1"])
    def test_the_rest_of_a_pasted_url_is_not_part_of_the_name(self, client, suffix):
        """從瀏覽器複製的網址常帶著分頁或錨點：名稱只到那裡為止。"""
        with patch("routers.repos.get_github_service") as mock_gh:
            mock_gh.return_value = _mock_github_service()
            response = client.post("/api/repos", json={"url": f"https://github.com/facebook/react{suffix}"})

        assert response.status_code == 201
        assert mock_gh.return_value.get_repo.await_args.args == ("facebook", "react")

    @pytest.mark.parametrize("body", [
        {"owner": " facebook ", "name": " react "},
        {"url": " https://github.com/facebook/react "},
        {"url": "http://github.com/facebook/react"},
        {"url": "github.com/facebook/react"},
    ])
    def test_every_way_to_write_the_repo_is_accepted(self, client, body):
        with patch("routers.repos.get_github_service") as mock_gh:
            mock_gh.return_value = _mock_github_service()
            response = client.post("/api/repos", json=body)

        assert response.status_code == 201
        assert mock_gh.return_value.get_repo.await_args.args == ("facebook", "react")

    @pytest.mark.parametrize("name", ["b c", "../../user", "a/b", "b?c", "b#c", "b%2Fc", "名稱", ""])
    def test_invalid_repo_name_format(self, client, name):
        """名稱會放進 GitHub API 的網址：斜線、? 這類會讓請求打到別處的字元要擋下，不拿去問 GitHub。"""
        with patch("routers.repos.get_github_service") as mock_gh:
            response = client.post("/api/repos", json={"owner": "valid", "name": name})

        assert response.status_code == 400
        assert not mock_gh.called

    def test_a_repo_name_can_be_as_long_as_github_allows(self, client):
        with patch("routers.repos.get_github_service") as mock_gh:
            mock_gh.return_value = _mock_github_service()
            response = client.post("/api/repos", json={"owner": "valid", "name": "a" * 100})

        assert response.status_code == 201


class TestSyncStatusRespectsLockExpiry:
    def test_stale_lock_reads_not_running(self, client, test_db):
        """行程被殺時鎖會殘留。只看是不是空字串的話，狀態端點會把過期的鎖也回報成同步中：
        過期規則只在 star_sync 定義（STALE_LOCK_MINUTES），狀態端點要用同一套。"""
        from datetime import timedelta
        from services.settings import set_setting
        from db.models import AppSettingKey
        from utils.time import utc_now  # 生產寫入的是 naive UTC，fixture 必須同型

        stale = (utc_now() - timedelta(minutes=11)).isoformat()
        set_setting(AppSettingKey.STAR_SYNC_RUNNING, stale, test_db)

        body = client.get("/api/repos/sync/status").json()["data"]
        assert body["running"] is False

    def test_fresh_lock_reads_running(self, client, test_db):
        from services.settings import set_setting
        from db.models import AppSettingKey
        from utils.time import utc_now

        set_setting(AppSettingKey.STAR_SYNC_RUNNING, utc_now().isoformat(), test_db)

        body = client.get("/api/repos/sync/status").json()["data"]
        assert body["running"] is True

    @pytest.mark.parametrize(
        ("offset_hours", "minutes_ago", "running"),
        [
            pytest.param(0, 1, True, id="fresh-utc"),
            # 照字面的時分比的話，下面第一筆會變成八小時前、被當成過期；第二筆會落在未來、被當成還沒過期
            pytest.param(-8, 1, True, id="fresh-wall-clock-hours-behind"),
            pytest.param(8, 11, False, id="stale-wall-clock-hours-ahead"),
        ],
    )
    def test_a_lock_with_an_offset_is_the_same_moment(self, client, test_db, offset_hours, minutes_ago, running):
        """寫入的是 naive 的 UTC，讀到帶時區的也照那個時刻比：直接相減會丟 TypeError，狀態端點回 500、每一輪同步都失敗"""
        from datetime import datetime, timedelta, timezone
        from services.settings import set_setting
        from db.models import AppSettingKey

        at = datetime.now(timezone(timedelta(hours=offset_hours))) - timedelta(minutes=minutes_ago)
        set_setting(AppSettingKey.STAR_SYNC_RUNNING, at.isoformat(), test_db)

        body = client.get("/api/repos/sync/status").json()["data"]
        assert body["running"] is running

    @pytest.mark.parametrize("raw", [
        pytest.param("not a timestamp", id="garbage"),
        pytest.param("0001-01-01T00:00:00+14:00", id="out-of-range-in-utc"),
    ])
    def test_an_unreadable_lock_reads_not_running(self, client, test_db, raw):
        """寧可多跑一輪，也不要永久卡死"""
        from services.settings import set_setting
        from db.models import AppSettingKey

        set_setting(AppSettingKey.STAR_SYNC_RUNNING, raw, test_db)

        body = client.get("/api/repos/sync/status").json()["data"]
        assert body["running"] is False


class TestSyncStatusLastSnapshotAt:
    def test_reports_when_tracked_data_was_last_written(self, client, test_db, mock_repo):
        """背景抓取（排程、launchd 收集器）不會通知前端：前端靠這個時間變了沒，重讀追蹤清單與儀表板。
        從資料庫取，收集器那個行程的抓取也看得到。"""
        from datetime import datetime, timedelta
        from db.models import RepoSnapshot
        from utils.time import utc_today

        body = client.get("/api/repos/sync/status").json()["data"]
        assert body["last_snapshot_at"] is None

        # 今天那筆寫得較早，回填的舊日期那筆寫得最晚：要的是最晚寫入的時間，不是最新日期那筆、也不是最早寫入的
        test_db.add_all([
            RepoSnapshot(
                repo_id=mock_repo.id, stars=10, forks=0, watchers=0, open_issues=0,
                snapshot_date=utc_today(), fetched_at=datetime(2026, 11, 26, 1, 0, 0),
            ),
            RepoSnapshot(
                repo_id=mock_repo.id, stars=5, forks=0, watchers=0, open_issues=0,
                snapshot_date=utc_today() - timedelta(days=30), fetched_at=datetime(2026, 11, 26, 3, 4, 5),
            ),
        ])
        test_db.commit()

        body = client.get("/api/repos/sync/status").json()["data"]
        # 帶時區：naive UTC 被 JS 當本地時間解析
        assert body["last_snapshot_at"] == "2026-11-26T03:04:05+00:00"


class TestSyncStatusUncheckedRepos:
    """畫面說「沒有新版本／HN／訊號」前要知道現在追蹤的每個都檢查過；每分鐘輪詢的同步狀態帶著，加入專案後也會重讀。"""

    def test_reports_how_many_tracked_repos_each_check_has_not_covered(self, client, mock_repo):
        body = client.get("/api/repos/sync/status").json()["data"]

        assert body["unchecked_repos"] == {"releases": 1, "hn": 1, "signals": 1, "any": 1, "tracked": 1}


class TestSyncStatusCleanupAndAlerts:
    """快照清理與警報檢查在背景寫資料時，最新快照與情境訊號的寫入時間都不會變：同步狀態另外回
    清理時間與最晚一筆警報的觸發時間，前端看它們變了沒，決定要不要重讀。"""

    def test_reports_when_old_snapshots_were_last_cleaned_up(self, client, test_db):
        # 清理只刪舊快照：範圍比保留天數長的圖表與回填的「已有歷史資料 (N 天)」要重讀
        from db.models import AppSettingKey
        from services.settings import set_setting

        body = client.get("/api/repos/sync/status").json()["data"]
        assert body["last_snapshot_cleanup_at"] is None

        set_setting(AppSettingKey.LAST_SNAPSHOT_CLEANUP_AT, "2026-12-05T03:00:00+00:00", test_db)

        body = client.get("/api/repos/sync/status").json()["data"]
        assert body["last_snapshot_cleanup_at"] == "2026-12-05T03:00:00+00:00"

    def test_reports_when_an_alert_was_last_triggered(self, client, test_db, mock_repo):
        # 「自上次以來」看最晚觸發的時間變了沒，補上剛觸發的警報
        from datetime import datetime
        from db.models import AlertRule, TriggeredAlert

        body = client.get("/api/repos/sync/status").json()["data"]
        assert body["last_triggered_alert_at"] is None

        rule = AlertRule(name="r", signal_type="velocity", operator=">", threshold=1.0)
        test_db.add(rule)
        test_db.commit()
        test_db.add_all([
            TriggeredAlert(rule_id=rule.id, repo_id=mock_repo.id, signal_value=2.0,
                           triggered_at=datetime(2026, 11, 26, 3, 4, 5)),
            TriggeredAlert(rule_id=rule.id, repo_id=mock_repo.id, signal_value=2.0,
                           triggered_at=datetime(2026, 11, 26, 1, 0, 0)),
        ])
        test_db.commit()

        body = client.get("/api/repos/sync/status").json()["data"]
        # 最晚觸發的那筆，帶時區：naive UTC 被 JS 當本地時間解析
        assert body["last_triggered_alert_at"] == "2026-11-26T03:04:05+00:00"


class TestSyncStatusLastContextSignalAt:
    """HN 與新版本由另外的排程寫進 ContextSignal，不改快照時間與同步時間：
    前端靠這個時間變了沒，重讀儀表板（近 7 天摘要的 HN 與新版本）與追蹤清單（卡片的情境徽章）。"""

    @staticmethod
    def _signal(repo_id, signal_type, external_id, fetched_at):
        from db.models import ContextSignal
        return ContextSignal(
            repo_id=repo_id, signal_type=signal_type, external_id=external_id,
            title="t", url="https://example.com", fetched_at=fetched_at,
        )

    def test_reports_when_hn_or_release_data_was_last_written(self, client, test_db, mock_repo):
        from datetime import datetime
        from constants import ContextSignalType

        body = client.get("/api/repos/sync/status").json()["data"]
        assert body["last_context_signal_at"] is None

        test_db.add_all([
            self._signal(mock_repo.id, ContextSignalType.HACKER_NEWS, "1", datetime(2026, 11, 26, 1, 0, 0)),
            self._signal(mock_repo.id, ContextSignalType.RELEASE, "2", datetime(2026, 11, 26, 3, 4, 5)),
        ])
        test_db.commit()

        body = client.get("/api/repos/sync/status").json()["data"]
        # 帶時區：naive UTC 被 JS 當本地時間解析
        assert body["last_context_signal_at"] == "2026-11-26T03:04:05+00:00"

    def test_moves_when_the_hn_job_writes_a_story_again(self, client, test_db, mock_repo):
        """排程每次都把抓到的文章 upsert 回去（分數、留言數會變）：寫過就要看得出來。"""
        from datetime import datetime
        from constants import ContextSignalType
        from services.context_fetcher import _store_and_commit
        from services.hacker_news import HNStory

        test_db.add(self._signal(mock_repo.id, ContextSignalType.HACKER_NEWS, "42", datetime(2026, 1, 1)))
        test_db.commit()
        before = client.get("/api/repos/sync/status").json()["data"]["last_context_signal_at"]

        story = HNStory(
            object_id="42", title="t", url="https://example.com", points=300,
            num_comments=10, author="a", created_at=datetime(2026, 1, 1),
        )
        _store_and_commit(mock_repo.id, [story], test_db)

        after = client.get("/api/repos/sync/status").json()["data"]["last_context_signal_at"]
        assert before == "2026-01-01T00:00:00+00:00"
        assert after is not None
        assert after > before

    def test_moves_when_the_release_job_writes_a_release_again(self, client, test_db, mock_repo):
        """新版本的 notes 被編輯時標題與標記會重寫：同樣要看得出來。"""
        from datetime import datetime
        from constants import ContextSignalType
        from services.release_fetcher import _ReleaseTarget, store_release

        test_db.add(self._signal(mock_repo.id, ContextSignalType.RELEASE, "7", datetime(2026, 1, 1)))
        test_db.commit()
        before = client.get("/api/repos/sync/status").json()["data"]["last_context_signal_at"]

        target = _ReleaseTarget(
            repo_id=mock_repo.id, owner=mock_repo.owner, name=mock_repo.name, full_name=mock_repo.full_name
        )
        store_release(target, {"id": 7, "tag_name": "v1", "name": "v1", "body": ""}, test_db)
        test_db.commit()

        after = client.get("/api/repos/sync/status").json()["data"]["last_context_signal_at"]
        assert before == "2026-01-01T00:00:00+00:00"
        assert after is not None
        assert after > before


class TestAddRepoMatchesTheExistingRowWhateverTheSpelling:
    """GitHub 的名稱不分大小寫、改名後舊名會導向：加入時用使用者輸入的字串精確比對 full_name 的話，
    大小寫不同或用舊名都會往下建一列，撞 full_name 唯一鍵回 500，或在本機名稱還是舊的時候多出一列同一個 repo。
    mock_repo 是 testowner/testrepo、github_id 12345"""

    @staticmethod
    def _github(full_name: str = "testowner/testrepo"):
        owner, name = full_name.split("/")
        service = _mock_github_service(id=12345, full_name=full_name, name=name, owner={"login": owner})
        service.can_write = True
        return service

    @staticmethod
    def _count(test_db) -> int:
        from db.models import Repo
        from db.soft_delete import include_archived

        count: int = include_archived(test_db.query(Repo)).count()
        return count

    @staticmethod
    def _archive(test_db, repo) -> None:
        from utils.time import utc_now

        repo.unstarred_at = utc_now()
        test_db.commit()

    def test_different_case_of_a_tracked_repo_is_already_tracked(self, client, test_db, mock_repo):
        github = self._github()
        with patch("routers.repos.get_github_service", return_value=github):
            response = client.post("/api/repos", json={"owner": "TestOwner", "name": "TestRepo"})

        assert response.status_code == 400
        assert response.json()["code"] == "ALREADY_TRACKED"
        assert self._count(test_db) == 1
        # 大小寫不同在打 GitHub 之前就認得出來
        github.star_repo.assert_not_called()
        github.get_repo.assert_not_called()

    def test_old_name_of_a_tracked_repo_is_already_tracked(self, client, test_db, mock_repo):
        github = self._github()
        with patch("routers.repos.get_github_service", return_value=github):
            response = client.post("/api/repos", json={"owner": "oldowner", "name": "testrepo"})

        assert response.status_code == 400
        assert response.json()["code"] == "ALREADY_TRACKED"
        assert self._count(test_db) == 1
        # 本來就在追蹤：不寫 GitHub
        github.star_repo.assert_not_called()

    def test_different_case_of_an_archived_repo_restores_that_row(self, client, test_db, mock_repo):
        self._archive(test_db, mock_repo)
        with patch("routers.repos.get_github_service", return_value=self._github()):
            response = client.post("/api/repos", json={"owner": "TestOwner", "name": "TestRepo"})

        assert response.status_code == 201
        assert "restored to" in response.json()["message"]
        assert response.json()["data"]["id"] == mock_repo.id
        assert self._count(test_db) == 1

    def test_adding_back_an_archived_repo_counts_it_as_not_checked_yet(self, client, test_db, mock_repo):
        """移除後再加回來走的是放回同一列：加入時間是第一次加入的，封存期間的檢查都看不到它。"""
        from db.models import AppSettingKey
        from schemas.time import to_utc_iso
        from services.settings import set_setting
        from utils.time import utc_now

        self._archive(test_db, mock_repo)
        checked_at = utc_now()
        set_setting(AppSettingKey.LAST_RELEASE_FETCH_AT, checked_at.isoformat(), test_db)
        set_setting(AppSettingKey.LAST_HN_FETCH_AT, to_utc_iso(checked_at), test_db)
        set_setting(AppSettingKey.LAST_SIGNAL_DETECTION_AT, to_utc_iso(checked_at), test_db)
        set_setting(AppSettingKey.LAST_SIGNAL_DETECTION_CHECKED, "1", test_db)
        with patch("routers.repos.get_github_service", return_value=self._github()):
            response = client.post("/api/repos", json={"owner": "testowner", "name": "testrepo"})
        assert "restored to" in response.json()["message"]

        status = client.get("/api/repos/sync/status").json()["data"]

        assert status["unchecked_repos"] == {"releases": 1, "hn": 1, "signals": 1, "any": 1, "tracked": 1}

    def test_old_name_of_an_archived_repo_restores_that_row(self, client, test_db, mock_repo):
        self._archive(test_db, mock_repo)
        github = self._github()
        with patch("routers.repos.get_github_service", return_value=github):
            response = client.post("/api/repos", json={"owner": "oldowner", "name": "testrepo"})

        # star 用 GitHub 回的正式名稱，不靠舊名的導向
        github.star_repo.assert_awaited_once_with("testowner", "testrepo")

        assert response.status_code == 201
        assert "restored to" in response.json()["message"]
        assert response.json()["data"]["id"] == mock_repo.id
        assert self._count(test_db) == 1

    def test_new_name_finds_the_row_still_under_the_old_name(self, client, test_db, mock_repo):
        """本機那一列還沒抓到改名（名稱是舊的），用新名加入：靠 github_id 認出同一個 repo，不再多一列"""
        with patch("routers.repos.get_github_service", return_value=self._github("newowner/testrepo")):
            response = client.post("/api/repos", json={"owner": "newowner", "name": "testrepo"})

        assert response.status_code == 400
        assert response.json()["code"] == "ALREADY_TRACKED"
        assert self._count(test_db) == 1

    def test_the_row_with_the_same_github_id_wins_over_a_name_match(self, client, test_db, mock_repo):
        """名稱相符的列可能是另一個 repo（它的舊名被佔走）：先認 github_id 相符的那一列。
        mock_repo（testowner/testrepo、id 12345）已封存；追蹤中的另一列是 GitHub 上的 id 777"""
        from db.models import Repo

        self._archive(test_db, mock_repo)
        other = Repo(owner="testowner", name="renamed", full_name="testowner/renamed",
                     url="https://github.com/testowner/renamed", github_id=777)
        test_db.add(other)
        test_db.commit()
        github = _mock_github_service(id=777, full_name="testowner/testrepo", name="testrepo",
                                      owner={"login": "testowner"})
        github.can_write = True

        with patch("routers.repos.get_github_service", return_value=github):
            response = client.post("/api/repos", json={"owner": "testowner", "name": "alias"})

        assert response.status_code == 400
        assert response.json()["code"] == "ALREADY_TRACKED"
        test_db.refresh(mock_repo)
        assert mock_repo.unstarred_at is not None  # 另一個 repo 的封存列沒被復原
        github.star_repo.assert_not_called()

    def test_a_tracked_duplicate_wins_over_an_archived_one(self, client, test_db, mock_repo):
        """舊 bug 留下的重複列（同一個 github_id，一列封存、一列追蹤中）：認追蹤中的那列，不去復原封存的"""
        from db.models import Repo

        self._archive(test_db, mock_repo)
        test_db.add(Repo(owner="testowner", name="new", full_name="testowner/new",
                         url="https://github.com/testowner/new", github_id=12345))
        test_db.commit()

        with patch("routers.repos.get_github_service", return_value=self._github("testowner/new")):
            response = client.post("/api/repos", json={"owner": "testowner", "name": "alias"})

        assert response.status_code == 400
        assert response.json()["code"] == "ALREADY_TRACKED"
        test_db.refresh(mock_repo)
        assert mock_repo.unstarred_at is not None

    def test_an_archived_row_with_the_same_github_id_wins_over_a_tracked_name_match(self, client, test_db, mock_repo):
        """id 相符的列已封存、名稱相符的列在追蹤中但是另一個 repo（它的名稱被 id 777 拿走了）：要加的是 777，
        復原那一列，不是說「已經在追蹤清單」。mock_repo（id 12345）是名稱相符的那個"""
        from db.models import Repo
        from utils.time import utc_now

        archived = Repo(owner="testowner", name="renamed", full_name="testowner/renamed",
                        url="https://github.com/testowner/renamed", github_id=777, unstarred_at=utc_now())
        test_db.add(archived)
        test_db.commit()
        github = _mock_github_service(id=777, full_name="testowner/testrepo", name="testrepo",
                                      owner={"login": "testowner"})
        github.can_write = True

        with patch("routers.repos.get_github_service", return_value=github):
            response = client.post("/api/repos", json={"owner": "testowner", "name": "alias"})

        assert response.status_code == 201
        assert response.json()["data"]["id"] == archived.id
        assert self._count(test_db) == 2


class TestArchivedRowsAreIdentifiedByGithubIdBeforeWritingGitHub:
    """封存的列不會被抓取，名稱可能停在好幾個月前；舊名可能已經被別的 repo 佔走。
    用那個名稱寫 GitHub 會 star 到別人的 repo，加入時用名稱認列會把別的 repo 當成它復原。
    本機那一列：a/old、github_id 1，已封存；它在 GitHub 上現在叫 a/new"""

    @staticmethod
    def _archived(test_db, github_id=1):
        from db.models import Repo
        from utils.time import utc_now

        repo = Repo(owner="a", name="old", full_name="a/old", url="https://github.com/a/old",
                    github_id=github_id, unstarred_at=utc_now())
        test_db.add(repo)
        test_db.commit()
        return repo

    @staticmethod
    def _data(github_id, full_name):
        owner, name = full_name.split("/")
        return {**MOCK_GITHUB_REPO_DATA, "id": github_id, "full_name": full_name, "name": name,
                "owner": {"login": owner}}

    def _github(self, *, by_name=None, by_id=None):
        """by_name：GitHub 上那個名稱現在是哪個 repo；by_id：用 id 問到的那個 repo（或要丟的例外）"""
        service = AsyncMock()
        service.can_write = True
        service.token_unreadable = False
        if by_name is not None:
            service.get_repo.return_value = by_name
        if isinstance(by_id, Exception):
            service.get_repo_by_id.side_effect = by_id
        elif by_id is not None:
            service.get_repo_by_id.return_value = by_id
        return service

    @staticmethod
    def _row(test_db, row_id):
        from db.models import Repo
        from db.soft_delete import include_archived

        test_db.expire_all()
        return include_archived(test_db.query(Repo)).filter(Repo.id == row_id).one()

    def test_restar_stars_the_current_name_found_by_github_id(self, client, test_db):
        repo = self._archived(test_db)
        github = self._github(by_id=self._data(1, "a/new"))
        with patch("routers.repos.get_github_service", return_value=github):
            response = client.post(f"/api/repos/{repo.id}/restar")

        assert response.status_code == 200
        github.get_repo_by_id.assert_awaited_once_with(1)
        github.star_repo.assert_awaited_once_with("a", "new")
        row = self._row(test_db, repo.id)
        assert row.unstarred_at is None
        # 封存期間的檢查看不到它：記下放回的時間，畫面才會說還沒檢查（見 check_coverage）
        assert row.restored_at is not None
        assert (row.owner, row.name, row.full_name) == ("a", "new", "a/new")

    def test_restar_keeps_the_old_name_when_another_row_holds_the_new_one(self, client, test_db):
        """GitHub 上的新名稱被本機另一列佔著（那一列的名稱過期）：照樣 star 正確的名稱、復原，只是先不改名，不撞唯一鍵回 500"""
        from db.models import Repo

        repo = self._archived(test_db)
        test_db.add(Repo(owner="a", name="new", full_name="a/new", url="https://github.com/a/new", github_id=3))
        test_db.commit()
        github = self._github(by_id=self._data(1, "a/new"))
        with patch("routers.repos.get_github_service", return_value=github):
            response = client.post(f"/api/repos/{repo.id}/restar")

        assert response.status_code == 200
        github.star_repo.assert_awaited_once_with("a", "new")
        row = self._row(test_db, repo.id)
        assert (row.unstarred_at, row.full_name) == (None, "a/old")

    def test_restar_without_a_github_id_keeps_using_the_local_name(self, client, test_db):
        """舊資料可能沒有 github_id：問不了，照舊用本機的名稱"""
        repo = self._archived(test_db, github_id=None)
        github = self._github()
        with patch("routers.repos.get_github_service", return_value=github):
            response = client.post(f"/api/repos/{repo.id}/restar")

        assert response.status_code == 200
        github.get_repo_by_id.assert_not_called()
        github.star_repo.assert_awaited_once_with("a", "old")

    def test_adding_a_name_now_owned_by_another_repo_adds_that_repo(self, client, test_db):
        """GitHub 上的 a/old 現在是 id 2：使用者要的是它，不是本機那列封存的 id 1"""
        archived = self._archived(test_db)
        github = self._github(by_name=self._data(2, "a/old"), by_id=self._data(1, "a/new"))
        with patch("routers.repos.get_github_service", return_value=github):
            response = client.post("/api/repos", json={"owner": "a", "name": "old"})

        assert response.status_code == 201
        assert "added to" in response.json()["message"]
        added = self._row(test_db, response.json()["data"]["id"])
        assert (added.github_id, added.full_name, added.unstarred_at) == (2, "a/old", None)
        github.star_repo.assert_awaited_once_with("a", "old")
        # 封存的那列不復原，改回它在 GitHub 上現在的名稱，把 a/old 讓出來
        old = self._row(test_db, archived.id)
        assert old.unstarred_at is not None
        assert (old.github_id, old.full_name) == (1, "a/new")

    def test_adding_an_old_name_that_leads_to_the_same_repo_restores_and_renames_it(self, client, test_db):
        """GitHub 上的 a/old 導向 id 1（同一個 repo 改名成 a/new）：復原那一列、改成現在的名稱"""
        archived = self._archived(test_db)
        github = self._github(by_name=self._data(1, "a/new"))
        with patch("routers.repos.get_github_service", return_value=github):
            response = client.post("/api/repos", json={"owner": "a", "name": "old"})

        assert response.status_code == 201
        assert "restored to" in response.json()["message"]
        assert response.json()["data"]["id"] == archived.id
        github.star_repo.assert_awaited_once_with("a", "new")
        row = self._row(test_db, archived.id)
        assert (row.unstarred_at, row.full_name) == (None, "a/new")

    def test_adding_a_name_held_by_an_archived_row_that_cannot_move_writes_nothing(self, client, test_db):
        """封存的那列佔著名稱、又問不到它現在叫什麼（GitHub 上已經刪掉）：不 star、不復原、不建列"""
        archived = self._archived(test_db)
        github = self._github(by_name=self._data(2, "a/old"),
                              by_id=GitHubNotFoundError("gone", status_code=404))
        with patch("routers.repos.get_github_service", return_value=github):
            response = client.post("/api/repos", json={"owner": "a", "name": "old"})

        assert response.status_code == 409
        # 重試永遠不會成功：帶 code 讓前端說清楚要先處理那一列
        assert response.json()["code"] == "NAME_HELD"
        github.star_repo.assert_not_called()
        old = self._row(test_db, archived.id)
        assert (old.unstarred_at is not None, old.full_name) == (True, "a/old")
        from db.models import Repo
        from db.soft_delete import include_archived
        assert include_archived(test_db.query(Repo)).count() == 1

    @staticmethod
    def _committed(test_db, row_id):
        """先 rollback 再讀：endpoint 沒 commit 的寫入（包括只 flush 的）不能算數"""
        from db.models import Repo
        from db.soft_delete import include_archived

        test_db.rollback()
        return include_archived(test_db.query(Repo)).filter(Repo.id == row_id).one()

    @pytest.mark.parametrize("endpoint", ["single", "batch"])
    def test_a_failed_star_leaves_the_moved_row_as_it_was(self, client, test_db, endpoint):
        """先寫 GitHub 再改本機：讓開名稱的改名在 star 之前，star 失敗時那一列要維持原名"""
        archived = self._archived(test_db)
        github = self._github(by_name=self._data(2, "a/old"), by_id=self._data(1, "a/new"))
        github.star_repo.side_effect = GitHubAPIError("star failed", status_code=403)
        with patch("routers.repos.get_github_service", return_value=github):
            if endpoint == "single":
                response = client.post("/api/repos", json={"owner": "a", "name": "old"})
                assert response.status_code == 502
            else:
                response = client.post("/api/repos/batch", json={"repos": [{"owner": "a", "name": "old"}]})
                assert response.json()["data"]["failed"] == 1

        row = self._committed(test_db, archived.id)
        assert (row.full_name, row.unstarred_at is not None) == ("a/old", True)
        from db.models import Repo
        from db.soft_delete import include_archived
        assert include_archived(test_db.query(Repo)).count() == 1

    def test_batch_reports_a_held_name_as_its_own_failure(self, client, test_db):
        self._archived(test_db)
        github = self._github(by_name=self._data(2, "a/old"),
                              by_id=GitHubNotFoundError("gone", status_code=404))
        with patch("routers.repos.get_github_service", return_value=github):
            response = client.post("/api/repos/batch", json={"repos": [{"owner": "a", "name": "old"}]})

        data = response.json()["data"]
        assert data["failed"] == 1
        assert data["failures"] == [{"full_name": "a/old", "code": "NAME_HELD"}]
        github.star_repo.assert_not_called()

    def test_resolving_a_local_only_repo_stars_the_current_name_found_by_github_id(self, client, test_db):
        """首次同步列出「app 裡有、GitHub 上沒有 star」的追蹤中的列：名稱一樣可能過期，例如改名時新名稱被本機另一列佔著、先保留了舊名"""
        from db.models import Repo

        repo = Repo(owner="a", name="old", full_name="a/old", url="https://github.com/a/old", github_id=1)
        test_db.add(repo)
        test_db.commit()
        github = self._github(by_id=self._data(1, "a/new"))
        with patch("routers.repos.get_github_service", return_value=github):
            response = client.post("/api/repos/sync/resolve", json={"action": "star", "full_names": ["a/old"]})

        assert response.status_code == 200
        github.star_repo.assert_awaited_once_with("a", "new")
        assert self._committed(test_db, repo.id).full_name == "a/new"
        # 一直在追蹤中、早就檢查過：加星不是從封存放回，不能被說成還沒檢查
        assert self._committed(test_db, repo.id).restored_at is None

    def test_an_archived_row_without_a_github_id_is_restored_as_before(self, client, test_db):
        """舊資料沒有 github_id：分不出是不是同一個 repo，照舊復原名稱相符的那一列（不能因為 int(None) 回 500）"""
        archived = self._archived(test_db, github_id=None)
        github = self._github(by_name=self._data(2, "a/old"))
        with patch("routers.repos.get_github_service", return_value=github):
            response = client.post("/api/repos", json={"owner": "a", "name": "old"})

        assert response.status_code == 201
        assert response.json()["data"]["id"] == archived.id

    def test_restoring_renames_a_case_only_difference(self, client, test_db):
        """GitHub 上的正式名稱只差大小寫：改名不能被這一列自己擋住"""
        archived = self._archived(test_db)
        github = self._github(by_name=self._data(1, "A/Old"))
        with patch("routers.repos.get_github_service", return_value=github):
            response = client.post("/api/repos", json={"owner": "a", "name": "old"})

        assert response.status_code == 201
        assert self._committed(test_db, archived.id).full_name == "A/Old"

    def test_restoring_fills_in_a_missing_github_id(self, client, test_db):
        """沒有 github_id 的舊列：復原時手上有 GitHub 回的 id，補上，之後的寫入才能用 id 確認身分"""
        archived = self._archived(test_db, github_id=None)
        github = self._github(by_name=self._data(7, "a/old"))
        with patch("routers.repos.get_github_service", return_value=github):
            response = client.post("/api/repos", json={"owner": "a", "name": "old"})

        assert response.status_code == 201
        assert self._committed(test_db, archived.id).github_id == 7


def test_the_watchlist_carries_each_repos_github_id(client, mock_repo):
    """名稱會過期（本機那一列可能還是改名前的名字），id 不會：探索頁要靠它認出搜尋結果與推薦裡已經追蹤的 repo"""
    repos = client.get("/api/repos").json()["data"]["repos"]

    assert [r["github_id"] for r in repos] == [12345]



class TestConcurrentAddsOfTheSameRepo:
    """同一個 repo 的兩個加入請求並行（等不到回應後又送一次；加入按鈕在請求中是停用的）：兩邊都先查到沒有，等 GitHub 加星的時候
    另一邊先建好了，後到的撞 full_name 唯一鍵。不能變成 500（畫面說沒加入，其實已經加入），要回「已經在追蹤清單」"""

    @pytest.fixture
    def db_file(self, tmp_path):
        from sqlalchemy.orm import sessionmaker
        from db.database import create_app_engine, sqlite_url
        from db.models import Base

        engine = create_app_engine(sqlite_url(tmp_path / "repos.db"))
        Base.metadata.create_all(engine)
        yield sessionmaker(autocommit=False, autoflush=False, bind=engine)
        engine.dispose()

    @staticmethod
    def _add_while_another_row_appears(db_file, incoming_id: int | None = 777, **row_fields):
        """加入 acme/rocket（GitHub 回的 id 是 incoming_id）；等 GitHub 加星的時候，另一個連線建好一列 acme/rocket 並 commit"""
        from db.models import Repo
        from routers.repos import _add_or_restore_repo

        payload = {**_github_payload("acme", "rocket"), "id": incoming_id}
        mine, other = db_file(), db_file()

        class GitHubWhereAnotherRowAppears:
            can_write = True

            # 讀得到 Keyring（同 GitHubService 的預設）：寫 GitHub 的操作照常進行
            token_unreadable = False

            async def get_repo(self, _owner: str, _name: str) -> dict:
                return payload

            async def star_repo(self, _owner: str, _name: str) -> None:
                other.add(Repo(owner="acme", name="rocket", full_name="acme/rocket",
                               url="https://github.com/acme/rocket", **row_fields))
                other.commit()

        try:
            github = cast(GitHubService, GitHubWhereAnotherRowAppears())
            result = asyncio.run(_add_or_restore_repo("acme", "rocket", github, mine))
            rows = other.query(Repo).filter(Repo.full_name == "acme/rocket").count()
        finally:
            mine.close()
            other.close()
        return result, rows

    @pytest.mark.parametrize(
        ("incoming_id", "winner_id"),
        [
            pytest.param(777, 777, id="same-github-id"),
            # 任一邊沒有 id 就比不了，照名稱算同一個
            pytest.param(777, None, id="winner-without-github-id"),
            pytest.param(None, 777, id="github-answered-without-id"),
        ],
    )
    def test_the_later_request_reports_already_tracked(self, db_file, incoming_id, winner_id):
        (repo, outcome), rows = self._add_while_another_row_appears(db_file, incoming_id, github_id=winner_id)

        assert outcome == "already_tracked"
        assert repo.full_name == "acme/rocket"
        assert rows == 1

    @pytest.mark.parametrize(
        "row_fields",
        [
            pytest.param({"github_id": 999}, id="another-repo-holds-the-name"),
            pytest.param({"github_id": 777, "unstarred_at": datetime(2026, 1, 1)}, id="archived"),
        ],
    )
    def test_a_collision_with_anything_else_is_not_already_tracked(self, db_file, row_fields):
        """撞上的不是剛被加進來的同一個 repo（別的 repo 佔著名稱、或是封存的列）：不能說「已經在追蹤清單」，照原樣拋出"""
        from sqlalchemy.exc import IntegrityError

        with pytest.raises(IntegrityError):
            self._add_while_another_row_appears(db_file, **row_fields)


class TestMovingAsideDoesNotHoldTheWriteLockOverTheNetwork:
    """加入時名稱被本機一列佔著（那一列是別的 repo，名稱過期）：先把它改回它現在的名稱讓出來，再到 GitHub 加星、建新列。
    改名 flush 了才去等 GitHub 的話，SQLite 的寫入鎖一路拿著：這段時間別的寫入都要等（timeout 30 秒），
    那個寫入若在 event loop 上，持鎖的這個請求也回不來"""

    @pytest.fixture
    def db_path(self, tmp_path):
        return tmp_path / "repos.db"

    @pytest.fixture
    def db_file(self, db_path):
        from sqlalchemy.orm import sessionmaker
        from db.database import create_app_engine, sqlite_url
        from db.models import Base

        engine = create_app_engine(sqlite_url(db_path))
        Base.metadata.create_all(engine)
        yield sessionmaker(autocommit=False, autoflush=False, bind=engine)
        engine.dispose()

    def test_another_writer_is_not_blocked_while_starring(self, db_file, db_path):
        import sqlite3

        from db.models import Repo
        from db.soft_delete import include_archived
        from routers.repos import _add_or_restore_repo

        db = db_file()
        # acme/rocket 這個名稱現在是 777 的；本機佔著它的是封存的 111（封存的列不會被抓取，名稱停在改名前），
        # 111 在 GitHub 上已經改名成 acme/rocket-legacy
        db.add(Repo(owner="acme", name="rocket", full_name="acme/rocket", url="https://github.com/acme/rocket",
                    github_id=111, unstarred_at=datetime(2026, 1, 1)))
        db.commit()
        blocked: list[str] = []
        probed: list[bool] = []

        class GitHubWithAnotherWriter:
            can_write = True

            # 讀得到 Keyring（同 GitHubService 的預設）：寫 GitHub 的操作照常進行
            token_unreadable = False

            async def get_repo(self, _owner: str, _name: str) -> dict:
                return {**_github_payload("acme", "rocket"), "id": 777}

            async def get_repo_by_id(self, github_id: int) -> dict:
                assert github_id == 111
                return {"id": 111, "full_name": "acme/rocket-legacy", "name": "rocket-legacy",
                        "owner": {"login": "acme"}}

            async def star_repo(self, _owner: str, _name: str) -> None:
                # 等 GitHub 回應的這段時間，另一條連線要寫（例如背景抓取寫快照）
                # BEGIN IMMEDIATE 直接要寫入鎖（不改 schema、呼叫幾次都一樣）
                other = sqlite3.connect(db_path, timeout=0.2)
                try:
                    other.execute("BEGIN IMMEDIATE")
                    other.rollback()
                except sqlite3.OperationalError as e:
                    blocked.append(str(e))
                finally:
                    other.close()
                    probed.append(True)

        try:
            github = cast(GitHubService, GitHubWithAnotherWriter())
            repo, outcome = asyncio.run(_add_or_restore_repo("acme", "rocket", github, db))
            names = sorted(r.full_name for r in include_archived(db.query(Repo)))
        finally:
            db.close()

        assert probed == [True]  # 探測真的跑到了，下面的 blocked == [] 才有意義
        assert blocked == []
        assert outcome == "created"
        assert repo.github_id == 777
        assert names == ["acme/rocket", "acme/rocket-legacy"]
