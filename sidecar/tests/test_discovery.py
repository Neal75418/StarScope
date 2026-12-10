"""
Tests for discovery (GitHub search) endpoints.
"""

import time
from typing import Any

from unittest.mock import patch, AsyncMock

import pytest

from services.github import GitHubRateLimitError, GitHubAPIError


def _make_github_search_result(count=1, total_count=None) -> dict[str, Any]:
    """Helper to create a mock GitHub search API response."""
    items = []
    for i in range(count):
        items.append({
            "id": 1000 + i,
            "full_name": f"owner{i}/repo{i}",
            "owner": {
                "login": f"owner{i}",
                "avatar_url": f"https://avatars.githubusercontent.com/u/{1000 + i}",
            },
            "name": f"repo{i}",
            "description": f"Description for repo{i}",
            "language": "Python",
            "stargazers_count": 500 + i * 100,
            "forks_count": 50 + i * 10,
            "html_url": f"https://github.com/owner{i}/repo{i}",
            "topics": ["testing"],
            "created_at": "2024-01-01T00:00:00Z",
            "updated_at": "2025-01-01T00:00:00Z",
            "open_issues_count": 10 + i,
            "license": {"spdx_id": "MIT", "name": "MIT License"},
            "archived": False,
        })
    return {
        "items": items,
        "total_count": total_count if total_count is not None else count,
    }


class TestDiscoverySearch:
    """Test cases for GET /api/discovery/search."""

    def test_search_success(self, client):
        """Test successful search returns repos."""
        mock_result = _make_github_search_result(count=2, total_count=2)

        mock_service = AsyncMock()
        mock_service.search_repos = AsyncMock(return_value=mock_result)

        with patch("routers.discovery.get_github_service", return_value=mock_service):
            response = client.get("/api/discovery/search?q=python")

        assert response.status_code == 200
        response_data = response.json()
        # 驗證統一的 API 回應格式
        assert response_data["success"] is True
        assert "data" in response_data

        data = response_data["data"]
        assert data["total_count"] == 2
        assert len(data["repos"]) == 2
        assert data["page"] == 1
        assert data["per_page"] == 20
        assert data["has_more"] is False

        repo = data["repos"][0]
        assert repo["full_name"] == "owner0/repo0"
        assert repo["stars"] == 500
        assert repo["language"] == "Python"
        assert repo["owner_avatar_url"] == "https://avatars.githubusercontent.com/u/1000"
        assert repo["open_issues_count"] == 10
        assert repo["license_spdx"] == "MIT"
        assert repo["license_name"] == "MIT License"
        assert repo["archived"] is False

    def test_search_missing_query_returns_422(self, client):
        """Test that missing query parameter returns 422."""
        response = client.get("/api/discovery/search")
        assert response.status_code == 422

    def test_search_empty_query_returns_422(self, client):
        """Test that empty query parameter returns 422."""
        response = client.get("/api/discovery/search?q=")
        assert response.status_code == 422

    def test_search_with_filters(self, client):
        """Test search with language, min_stars, and topic filters."""
        mock_result = _make_github_search_result(count=1, total_count=1)

        mock_service = AsyncMock()
        mock_service.search_repos = AsyncMock(return_value=mock_result)

        with patch("routers.discovery.get_github_service", return_value=mock_service):
            response = client.get(
                "/api/discovery/search?q=web&language=Python&min_stars=100&topic=api"
            )

        assert response.status_code == 200
        response_data = response.json()
        assert response_data["success"] is True
        assert "data" in response_data

        # Verify filters were passed to the service
        mock_service.search_repos.assert_called_once_with(
            query="web",
            language="Python",
            min_stars=100,
            max_stars=None,
            topic="api",
            sort="stars",
            order="desc",
            license_spdx=None,
            hide_archived=False,
            page=1,
            per_page=20,
        )

    def test_search_pagination(self, client):
        """Test search with pagination parameters."""
        mock_result = _make_github_search_result(count=5, total_count=100)

        mock_service = AsyncMock()
        mock_service.search_repos = AsyncMock(return_value=mock_result)

        with patch("routers.discovery.get_github_service", return_value=mock_service):
            response = client.get(
                "/api/discovery/search?q=test&page=3&per_page=5"
            )

        assert response.status_code == 200
        response_data = response.json()
        assert response_data["success"] is True
        assert "data" in response_data

        data = response_data["data"]
        assert data["page"] == 3
        assert data["per_page"] == 5
        assert data["has_more"] is True

    @pytest.mark.parametrize(
        ("per_page", "last_page"),
        [
            # 1000 不能整除：第 34 頁起點是第 991 筆，GitHub 照樣給；第 35 頁起點是第 1021 筆，回 422
            (30, 34),
            # 剛好整除：第 50 頁是第 981–1000 筆；第 51 頁回 422
            (20, 50),
        ],
    )
    def test_search_has_no_more_past_the_first_1000_results(self, client, per_page, last_page):
        """GitHub 搜尋只給起點在前 1000 筆以內的頁：超過時 total_count 仍是全部的數量，再往後的頁回 422。

        照 total_count 算 has_more 的話，前端會去要那一頁、拿到一個永遠重試不好的錯誤。
        """
        mock_result = _make_github_search_result(count=per_page, total_count=250000)
        mock_service = AsyncMock()
        mock_service.search_repos = AsyncMock(return_value=mock_result)

        def has_more(page: int) -> object:
            url = f"/api/discovery/search?q=react&page={page}&per_page={per_page}"
            return client.get(url).json()["data"]["has_more"]

        with patch("routers.discovery.get_github_service", return_value=mock_service):
            assert has_more(last_page) is False
            assert has_more(last_page - 1) is True

    def test_search_rate_limit_returns_429_with_the_code_and_retry_after(self, client):
        """跟其他端點一樣由全域 handler 回：前端靠 code 分出 GitHub 限流與本機節流，Retry-After 說要等多久"""
        mock_service = AsyncMock()
        mock_service.search_repos = AsyncMock(
            side_effect=GitHubRateLimitError("Rate limit exceeded", status_code=429, reset_at=int(time.time()) + 60)
        )

        with patch("routers.discovery.get_github_service", return_value=mock_service):
            response = client.get("/api/discovery/search?q=python")

        assert response.status_code == 429
        assert response.json()["code"] == "GITHUB_RATE_LIMIT"
        assert 0 < int(response.headers["Retry-After"]) <= 60

    @pytest.mark.parametrize(
        ("github_status", "code"),
        [(401, "GITHUB_AUTH_FAILED"), (403, "GITHUB_FORBIDDEN"), (500, None), (None, None)],
    )
    def test_search_github_failure_returns_502_with_the_same_code_as_other_endpoints(
        self, client, github_status, code
    ):
        """授權失效、被拒絕要帶 code，前端才說得出「重新連結」「檢查權限」，不是「稍後再試」"""
        mock_service = AsyncMock()
        mock_service.search_repos = AsyncMock(
            side_effect=GitHubAPIError("failed", status_code=github_status)
        )

        with patch("routers.discovery.get_github_service", return_value=mock_service):
            response = client.get("/api/discovery/search?q=python")

        assert response.status_code == 502
        assert response.json().get("code") == code

    def test_search_query_github_rejects_is_a_4xx_with_its_own_code(self, client):
        """GitHub 不收的查詢（太長、AND／OR／NOT 超過五個、不存在的使用者、篩選值不對）回 422，重試永遠不會好：
        要回 4xx（前端對讀取的 5xx 會自動重試）並帶 code，前端才說得出要改搜尋條件"""
        mock_service = AsyncMock()
        mock_service.search_repos = AsyncMock(
            side_effect=GitHubAPIError("HTTP 422", status_code=422)
        )

        with patch("routers.discovery.get_github_service", return_value=mock_service):
            response = client.get("/api/discovery/search?q=python")

        assert response.status_code == 400
        assert response.json()["code"] == "SEARCH_QUERY_REJECTED"

    @pytest.mark.asyncio
    async def test_github_validation_failure_reaches_the_router_as_422(self):
        """上面那條的前提：GitHub 對查詢回的 422（匿名實測的回應）經過 search_repos 會變成帶 status_code 422 的 GitHubAPIError"""
        from tests.test_github_service import _make_response, _mock_http_client
        from services.github import GitHubService

        body = {
            "message": "Validation Failed",
            "errors": [{"message": "The search is longer than 256 characters.", "resource": "Search",
                        "field": "q", "code": "invalid"}],
            "documentation_url": "https://docs.github.com/v3/search/",
            "status": "422",
        }
        with _mock_http_client(_make_response(422, body)):
            with pytest.raises(GitHubAPIError) as caught:
                await GitHubService(token="test-token").search_repos(query="a" * 300)

        assert type(caught.value) is GitHubAPIError
        assert caught.value.status_code == 422

    def test_search_with_new_filters(self, client):
        """Test search with license, max_stars, order, and hide_archived filters."""
        mock_result = _make_github_search_result(count=1, total_count=1)

        mock_service = AsyncMock()
        mock_service.search_repos = AsyncMock(return_value=mock_result)

        with patch("routers.discovery.get_github_service", return_value=mock_service):
            response = client.get(
                "/api/discovery/search?q=web&license=mit&max_stars=5000"
                "&order=asc&hide_archived=true"
            )

        assert response.status_code == 200
        response_data = response.json()
        assert response_data["success"] is True

        mock_service.search_repos.assert_called_once_with(
            query="web",
            language=None,
            min_stars=None,
            max_stars=5000,
            topic=None,
            sort="stars",
            order="asc",
            license_spdx="mit",
            hide_archived=True,
            page=1,
            per_page=20,
        )

    def test_search_repo_without_license(self, client):
        """Test that repos with no license have null license fields."""
        mock_result = _make_github_search_result(count=1)
        # Set license to None for this item
        mock_result["items"][0]["license"] = None

        mock_service = AsyncMock()
        mock_service.search_repos = AsyncMock(return_value=mock_result)

        with patch("routers.discovery.get_github_service", return_value=mock_service):
            response = client.get("/api/discovery/search?q=test")

        assert response.status_code == 200
        repo = response.json()["data"]["repos"][0]
        assert repo["license_spdx"] is None
        assert repo["license_name"] is None

    def test_search_archived_repo(self, client):
        """Test that archived field is correctly mapped."""
        mock_result = _make_github_search_result(count=1)
        mock_result["items"][0]["archived"] = True

        mock_service = AsyncMock()
        mock_service.search_repos = AsyncMock(return_value=mock_result)

        with patch("routers.discovery.get_github_service", return_value=mock_service):
            response = client.get("/api/discovery/search?q=test")

        assert response.status_code == 200
        repo = response.json()["data"]["repos"][0]
        assert repo["archived"] is True
