"""
GitHub 服務的測試。
"""

import asyncio
import math
import os
import time
from contextlib import contextmanager

import pytest
import httpx
from unittest.mock import patch, MagicMock, AsyncMock

from services.github import (
    GitHubService,
    GitHubAPIError,
    GitHubNotFoundError,
    GitHubRateLimitError,
    build_github_headers,
    handle_github_response,
    fetch_repo_data,
    get_github_service,
    get_repo_by_name_or_id,
    note_github_token_readable,
    refresh_github_token,
    reset_github_service,
    resolve_github_token,
)
from services.settings import TokenUnreadableError


def _make_response(status_code: int = 200, json_data=None, headers=None):
    """做一個模仿 httpx.Response 的 MagicMock。"""
    resp = MagicMock()
    resp.status_code = status_code
    if json_data is not None:
        resp.json.return_value = json_data
    if headers is not None:
        resp.headers = headers
    return resp


@contextmanager
def _mock_http_client(response):
    """patch httpx.AsyncClient，讓 .get() 回傳 *response*。"""
    with patch("httpx.AsyncClient") as mock_cls:
        mock_client = AsyncMock()
        mock_client.get.return_value = response
        mock_client.is_closed = False
        mock_cls.return_value = mock_client
        yield mock_client


class TestBuildGitHubHeaders:
    """build_github_headers 的測試。"""

    def test_headers_without_token(self):
        """沒有認證 token 時的 header。"""
        headers = build_github_headers()

        assert "Accept" in headers
        assert headers["Accept"] == "application/vnd.github+json"
        assert "X-GitHub-Api-Version" in headers
        assert "Authorization" not in headers

    def test_headers_with_token(self):
        """有認證 token 時的 header。"""
        headers = build_github_headers(token="test-token")

        assert headers["Authorization"] == "Bearer test-token"
        assert "Accept" in headers


class TestHandleGitHubResponse:
    """handle_github_response 的測試。"""

    def test_handles_successful_response(self):
        """正確處理 200 回應。"""
        result = handle_github_response(_make_response(200, {"stargazers_count": 1000}))
        assert result == {"stargazers_count": 1000}

    def test_handles_404_with_raise(self):
        """404 時丟 GitHubNotFoundError。"""
        response = _make_response(404)
        with pytest.raises(GitHubNotFoundError) as exc_info:
            handle_github_response(response, raise_on_error=True, context="owner/repo")

        assert exc_info.value.status_code == 404
        assert "owner/repo" in str(exc_info.value)

    def test_handles_404_without_raise(self):
        """raise_on_error=False 時 404 回 None。"""
        result = handle_github_response(_make_response(404), raise_on_error=False)
        assert result is None

    def test_handles_403_rate_limit(self):
        """403 且配額用完（X-RateLimit-Remaining 是 0）時丟 GitHubRateLimitError。"""
        resp = _make_response(403, headers={"X-RateLimit-Remaining": "0"})
        with pytest.raises(GitHubRateLimitError) as exc_info:
            handle_github_response(resp, raise_on_error=True)

        assert exc_info.value.status_code == 403

    def test_handles_429_as_rate_limit(self):
        """429（primary/secondary 皆可能）必須拋 GitHubRateLimitError。

        漏掉這個分支時 429 會落到通用的非 2xx 分支、變成一般的 GitHubAPIError，
        呼叫端所有「配額耗盡就停手」的守衛都會失效（feed fan-out 會繼續打完）。
        """
        resp = _make_response(429, headers={})
        with pytest.raises(GitHubRateLimitError) as exc_info:
            handle_github_response(resp, raise_on_error=True)
        assert exc_info.value.status_code == 429

    def test_429_retry_after_converted_to_reset_at(self):
        """次要限制常只給 Retry-After 秒數：換算成絕對時間才算得出回給前端的值。

        用真的 httpx.Response（標頭不分大小寫），秒數也不能是 60：跟沒給時間時的一分鐘分不開
        """
        resp = httpx.Response(429, headers={"Retry-After": "20"})
        with pytest.raises(GitHubRateLimitError) as exc_info:
            handle_github_response(resp, raise_on_error=True)
        assert exc_info.value.reset_at is not None
        assert 18 <= exc_info.value.reset_at - time.time() <= 22

    def test_handles_429_without_raise(self):
        resp = _make_response(429, headers={})
        assert handle_github_response(resp, raise_on_error=False) is None

    def test_handles_403_without_raise(self):
        """raise_on_error=False 時 403 回 None。"""
        resp = _make_response(403, headers={"X-RateLimit-Remaining": "0"})
        result = handle_github_response(resp, raise_on_error=False, context="test")
        assert result is None

    def test_handles_401_unauthorized(self):
        """401 時丟 GitHubAPIError。"""
        response = _make_response(401)
        with pytest.raises(GitHubAPIError) as exc_info:
            handle_github_response(response, raise_on_error=True)

        assert exc_info.value.status_code == 401
        assert "authentication" in str(exc_info.value).lower()

    def test_handles_401_without_raise(self):
        """raise_on_error=False 時 401 回 None。"""
        result = handle_github_response(_make_response(401), raise_on_error=False)
        assert result is None


class TestRateLimitShapesFromGitHubDocs:
    """GitHub 文件（Rate limits for the REST API）：主要限流回 403／429、remaining 是 0；
    次級限流回 403／429，錯誤訊息會說超過 secondary rate limit。多久之後再送照這個順序：
    有 retry-after 照它；remaining 是 0 等到 reset；否則至少一分鐘。

    次級限流的訊息只比「secondary rate」、不分大小寫，參考 GitHub 官方 SDK（octokit 的 plugin-throttling）；
    完整句子我們沒有量過。
    """

    SECONDARY = "You have exceeded a secondary rate limit."

    @staticmethod
    def _response(status: int, headers: dict[str, str] | None = None, message: str | None = None) -> httpx.Response:
        if message is None:
            return httpx.Response(status, headers=headers or {})
        return httpx.Response(status, headers=headers or {}, json={"message": message})

    @staticmethod
    def _limited(response: httpx.Response) -> GitHubRateLimitError:
        with pytest.raises(GitHubRateLimitError) as exc_info:
            handle_github_response(response, raise_on_error=True)
        return exc_info.value

    @staticmethod
    def _waits(exc: GitHubRateLimitError) -> float:
        assert exc.reset_at is not None
        return exc.reset_at - time.time()

    @pytest.mark.parametrize(
        "message",
        [
            pytest.param(SECONDARY, id="sentence"),
            pytest.param("Secondary Rate Limit exceeded", id="capitalised"),  # octokit 的比對不分大小寫
        ],
    )
    def test_a_secondary_limit_without_rate_limit_headers_is_a_rate_limit(self, message: str):
        """沒有 retry-after、remaining 也還很多：只有訊息說得出是次級限流，要停下、一分鐘後再送"""
        exc = self._limited(self._response(403, {
            "X-RateLimit-Remaining": "4990",
            "X-RateLimit-Reset": str(int(time.time()) + 3000),
        }, message))

        assert exc.status_code == 403
        assert 58 <= self._waits(exc) <= 62

    @pytest.mark.parametrize(
        "response",
        [
            pytest.param(httpx.Response(403, json={"message": "Resource not accessible by integration"}), id="no-permission"),
            pytest.param(httpx.Response(403, json={"message": "Secondary review required"}), id="secondary-but-not-rate"),
            pytest.param(httpx.Response(403, json={
                "message": "Repository access blocked",
                "errors": [{"message": "secondary rate limit"}],
            }), id="secondary-only-outside-the-message"),
            pytest.param(httpx.Response(403, json={"message": 123}), id="message-not-text"),
            pytest.param(httpx.Response(403, json=["secondary rate limit"]), id="body-not-an-object"),
            pytest.param(httpx.Response(403, text="<html>secondary rate limit</html>"), id="body-not-json"),
            pytest.param(httpx.Response(403), id="empty-body"),
        ],
    )
    def test_other_forbidden_responses_stay_forbidden(self, response: httpx.Response):
        """權限不足、被封鎖照一般 403 的說法；只認 JSON body 的 message 欄"""
        with pytest.raises(GitHubAPIError) as exc_info:
            handle_github_response(response, raise_on_error=True)

        assert not isinstance(exc_info.value, GitHubRateLimitError)
        assert exc_info.value.status_code == 403

    @pytest.mark.parametrize("status", [403, 429])
    def test_retry_after_wins_over_the_quota_reset(self, status: int):
        """次級限流也帶主要配額的標頭（還剩很多、快一小時後重置）：回給前端的等待時間照 retry-after"""
        exc = self._limited(self._response(status, {
            "Retry-After": "20",
            "X-RateLimit-Remaining": "4990",
            "X-RateLimit-Reset": str(int(time.time()) + 3000),
        }, self.SECONDARY))

        assert 18 <= self._waits(exc) <= 22

    @pytest.mark.parametrize("message", [None, SECONDARY])
    @pytest.mark.parametrize("status", [403, 429])
    def test_a_used_up_quota_waits_until_the_reset(self, status: int, message: str | None):
        exc = self._limited(self._response(status, {
            "X-RateLimit-Remaining": "0",
            "X-RateLimit-Reset": str(int(time.time()) + 600),
        }, message))

        assert 598 <= self._waits(exc) <= 602

    def test_a_reset_already_past_waits_a_minute(self):
        """本機時鐘偏快、reset 算出來已經過了：不能回「現在就可以再送」"""
        exc = self._limited(self._response(403, {
            "X-RateLimit-Remaining": "0",
            "X-RateLimit-Reset": str(int(time.time()) - 100),
        }))

        assert 58 <= self._waits(exc) <= 62

    def test_a_429_without_a_wait_time_waits_a_minute(self):
        exc = self._limited(self._response(429))

        assert 58 <= self._waits(exc) <= 62

    @pytest.mark.parametrize(
        "headers",
        [
            pytest.param([(b"Retry-After", b"nan")], id="retry-after-nan"),
            # 網路上收到的標頭是 bytes，httpx 解不成 ascii 時改用 utf-8
            pytest.param([(b"X-RateLimit-Remaining", b"0"), (b"X-RateLimit-Reset", "²".encode())], id="reset-unicode-digit"),
            # int 收得下，跟 float 的牆上時間相減會 OverflowError；再長一點 int() 也拋錯
            pytest.param([(b"X-RateLimit-Remaining", b"0"), (b"X-RateLimit-Reset", b"9" * 400)], id="reset-too-long"),
        ],
    )
    def test_an_unreadable_wait_time_falls_back_to_a_minute(self, headers: list[tuple[bytes, bytes]]):
        """讀不懂的等待時間（float 收得下的 nan、isdigit 放行的 Unicode 數字）不能讓判斷本身拋錯：照沒說要等多久處理"""
        exc = self._limited(httpx.Response(429, headers=headers))

        assert 58 <= self._waits(exc) <= 62

    @pytest.mark.parametrize("retry_after", ["nan", "Wed, 21 Oct 2026 07:28:00 GMT"])
    def test_an_unreadable_retry_after_falls_through_to_the_quota_reset(self, retry_after: str):
        """讀不懂的 Retry-After 當沒給：配額用完時照樣等到 reset，不是直接一分鐘"""
        exc = self._limited(self._response(429, {
            "Retry-After": retry_after,
            "X-RateLimit-Remaining": "0",
            "X-RateLimit-Reset": str(int(time.time()) + 600),
        }))

        assert 598 <= self._waits(exc) <= 602

    def test_the_wait_is_rounded_up_to_a_whole_second(self, monkeypatch):
        """回給前端的 Retry-After 是整數秒：寧可多一秒，不能比 GitHub 要的短"""
        monkeypatch.setattr(time, "time", lambda: 1_800_000_000.5)

        exc = self._limited(self._response(429, {"Retry-After": "20"}))

        assert exc.reset_at == 1_800_000_021


class TestFetchRepoData:
    """fetch_repo_data 的測試。"""

    @pytest.mark.asyncio
    async def test_fetch_repo_data_success(self):
        """成功抓到 repo 資料。"""
        reset_github_service()

        mock_response = {"stargazers_count": 1000, "forks_count": 100}

        with patch.object(GitHubService, 'get_repo', new_callable=AsyncMock) as mock_get:
            mock_get.return_value = mock_response

            result = await fetch_repo_data("owner", "repo")

            assert result == mock_response

        reset_github_service()

    @pytest.mark.asyncio
    @pytest.mark.parametrize("exception", [
        GitHubNotFoundError("Not found", 404),
        GitHubRateLimitError("Rate limit", 403),
        GitHubAPIError("API Error", 500),
        httpx.TimeoutException("Timeout"),
        httpx.RequestError("Network error"),
    ], ids=["not_found", "rate_limit", "api_error", "timeout", "network_error"])
    async def test_fetch_repo_data_keeps_the_failure(self, exception):
        """失敗要原樣傳給排程：折成 None 的話，連續失敗的紀錄只剩「資料為空」，分不出被刪、被限流、
        token 失效還是 GitHub 出錯，排程也無法在限流時停下這一輪。"""
        reset_github_service()

        with patch.object(GitHubService, 'get_repo', new_callable=AsyncMock) as mock_get:
            mock_get.side_effect = exception
            with pytest.raises(type(exception)):
                await fetch_repo_data("owner", "repo")

        reset_github_service()


class TestErrorStatusesWithoutTheirOwnBranch:
    """404／403／429／401 以外的錯誤狀態（GitHub 的 5xx、451 等）也要以 GitHubAPIError 拋出並帶狀態碼：
    呼叫端與 main.py 的 handler 只認這一族例外，httpx 的 HTTPStatusError 會一路變成籠統的 500。"""

    @pytest.mark.parametrize("status", [500, 502, 503, 451])
    def test_raises_github_api_error_with_the_status(self, status):
        response = httpx.Response(status, request=httpx.Request("GET", "https://api.github.com/repos/o/r"))

        with pytest.raises(GitHubAPIError) as exc_info:
            handle_github_response(response, raise_on_error=True, context="o/r")

        assert exc_info.value.status_code == status
        assert type(exc_info.value) is GitHubAPIError


class TestGitHubServiceGetRepo:
    """GitHubService.get_repo 的測試。"""

    @pytest.mark.asyncio
    async def test_get_repo_success(self):
        """成功抓到 repo。"""
        service = GitHubService(token="test-token")

        with _mock_http_client(_make_response(200, {"stargazers_count": 1000})) as mock_client:
            result = await service.get_repo("owner", "repo")

            assert result == {"stargazers_count": 1000}
            mock_client.get.assert_called_once()


class TestGitHubServiceTokenPriority:
    """GitHub 服務取 token 的優先順序。"""

    def test_uses_database_token_first(self):
        """資料庫的 token 優先於環境變數。"""
        reset_github_service()

        with patch('services.settings.get_setting') as mock_get_setting:
            mock_get_setting.return_value = "db-token"

            with patch.dict(os.environ, {"GITHUB_TOKEN": "env-token"}, clear=True):
                service = get_github_service()
                assert service.token == "db-token"

        reset_github_service()

    def test_falls_back_to_env_token(self):
        """資料庫沒有 token 時改用環境變數。"""
        reset_github_service()

        with patch('services.settings.get_setting') as mock_get_setting:
            mock_get_setting.return_value = None

            with patch.dict(os.environ, {"GITHUB_TOKEN": "env-token"}, clear=True):
                service = get_github_service()
                assert service.token == "env-token"

        reset_github_service()

    def test_handles_database_exception(self):
        """讀資料庫丟例外時照樣取得 token（改用環境變數）。"""
        reset_github_service()

        with patch('services.settings.get_setting') as mock_get_setting:
            mock_get_setting.side_effect = Exception("DB Error")

            with patch.dict(os.environ, {"GITHUB_TOKEN": "env-token"}, clear=True):
                service = get_github_service()
                assert service.token == "env-token"

        reset_github_service()


class TestAnEnvTokenWithStrayWhitespace:
    """尾端多了空白、或夾著換行的 token 放不進 Authorization 標頭：httpx 丟的例外帶著整個標頭，寫進日誌的錯誤就有
    完整的 token，而使用者會把匯出的日誌貼給別人看"""

    @pytest.mark.parametrize("raw", ["env-token ", " env-token", "env-token\n", "env-token\r\n", "env-\ntoken", "env-token\u3000"])
    def test_it_is_removed(self, raw):
        with patch('services.settings.get_setting', return_value=None), \
             patch.dict(os.environ, {"GITHUB_TOKEN": raw}, clear=True):
            assert resolve_github_token() == "env-token"

    @pytest.mark.parametrize("raw", ["", "  ", "\n"])
    def test_nothing_else_means_no_token(self, raw):
        with patch('services.settings.get_setting', return_value=None), \
             patch.dict(os.environ, {"GITHUB_TOKEN": raw}, clear=True):
            assert resolve_github_token() is None


class TestAnUnreadableKeyring:
    """鑰匙圈讀不到（被鎖住、拒絕存取）不等於沒有 token：檢查連結狀態時要說讀不到，service 先用不帶 token 的請求。"""

    @pytest.fixture(autouse=True)
    def _fresh_service(self):
        reset_github_service()
        yield
        reset_github_service()

    @staticmethod
    def _unreadable(*_args, **_kwargs):
        raise TokenUnreadableError("keyring locked")

    def test_the_env_token_is_still_used(self):
        with patch('services.settings.get_setting', side_effect=self._unreadable), \
             patch.dict(os.environ, {"GITHUB_TOKEN": "env-token"}, clear=True):
            assert resolve_github_token() == "env-token"

    def test_without_an_env_token_it_says_unreadable(self):
        with patch('services.settings.get_setting', side_effect=self._unreadable), \
             patch.dict(os.environ, {}, clear=True), \
             pytest.raises(TokenUnreadableError):
            resolve_github_token()

    def test_the_service_starts_without_a_token(self):
        with patch('services.settings.get_setting', side_effect=self._unreadable), \
             patch.dict(os.environ, {}, clear=True):
            assert get_github_service().token is None

    def test_a_token_change_while_unreadable_leaves_it_without_a_token(self):
        with patch('services.settings.get_setting', return_value="kc-token"), \
             patch.dict(os.environ, {}, clear=True):
            service = get_github_service()
        with patch('services.settings.get_setting', side_effect=self._unreadable), \
             patch.dict(os.environ, {}, clear=True):
            refresh_github_token()

        assert service.token is None
        assert service.token_unreadable is True

    def _unreadable_service(self):
        with patch('services.settings.get_setting', side_effect=self._unreadable), \
             patch.dict(os.environ, {}, clear=True):
            service = get_github_service()
        assert service.token_unreadable is True
        return service

    def test_the_env_token_is_not_marked_unreadable(self):
        """環境變數的 token 是真的 token：寫入照常、不重讀 Keyring"""
        with patch('services.settings.get_setting', side_effect=self._unreadable), \
             patch.dict(os.environ, {"GITHUB_TOKEN": "env-token"}, clear=True):
            service = get_github_service()

        assert service.token == "env-token"
        assert service.token_unreadable is False

    def test_without_a_stored_token_it_is_not_marked_unreadable(self):
        """讀得到、只是沒存（沒連結）"""
        with patch('services.settings.get_setting', return_value=None), \
             patch.dict(os.environ, {}, clear=True):
            service = get_github_service()

        assert service.token_unreadable is False

    def test_rechecking_after_unlocking_takes_the_token(self):
        """使用者解鎖或允許存取之後按下的操作：重讀一次就拿到"""
        service = self._unreadable_service()
        with patch('services.settings.get_setting', return_value="kc-token"), \
             patch.dict(os.environ, {}, clear=True):
            service.recheck_keyring()

        assert service.token == "kc-token"
        assert service.token_unreadable is False

    def test_rechecking_while_still_unreadable_keeps_it_marked(self):
        service = self._unreadable_service()
        with patch('services.settings.get_setting', side_effect=self._unreadable), \
             patch.dict(os.environ, {}, clear=True):
            service.recheck_keyring()

        assert service.token is None
        assert service.token_unreadable is True

    def test_rechecking_a_readable_service_does_not_read_the_keyring(self):
        """每讀一次 Keyring 都可能跳一次授權視窗：讀得到時不重讀"""
        with patch('services.settings.get_setting', return_value="kc-token"), \
             patch.dict(os.environ, {}, clear=True):
            service = get_github_service()
        with patch('services.settings.get_setting') as read_again:
            service.recheck_keyring()

        read_again.assert_not_called()
        assert service.token == "kc-token"

    @pytest.mark.parametrize("token", ["kc-token", None])
    def test_the_connection_check_reading_the_keyring_updates_the_service(self, token):
        """設定頁的連結狀態檢查讀得到 Keyring：換上讀到的，沒有 token 也換（這時是沒連結，不是讀不到）。
        用檢查剛解析出來的，不再讀一次 Keyring"""
        service = self._unreadable_service()
        with patch('services.settings.get_setting') as read_again:
            note_github_token_readable(token)

        assert service.token == token
        assert service.token_unreadable is False
        read_again.assert_not_called()

    def test_the_connection_check_does_not_replace_a_token_the_service_has(self):
        """service 有 token 時是讀得到時解析的：檢查那一刻讀不到、退而求其次用了環境變數的 token，不能拿它換掉"""
        with patch('services.settings.get_setting', return_value="kc-token"), \
             patch.dict(os.environ, {}, clear=True):
            service = get_github_service()
        note_github_token_readable("env-token")

        assert service.token == "kc-token"


class TestGitHubService:
    """GitHub 服務的測試。"""

    def test_get_github_service_reads_token_from_env(self):
        """get_github_service 從環境變數讀 token。"""
        from services.github import get_github_service, reset_github_service

        reset_github_service()

        with patch('services.settings.get_setting', return_value=None):
            with patch.dict(os.environ, {"GITHUB_TOKEN": "test-token-123"}, clear=True):
                service = get_github_service()
                assert service.token == "test-token-123"
                assert "Authorization" in service.headers
                assert service.headers["Authorization"] == "Bearer test-token-123"

        reset_github_service()

    def test_get_github_service_no_token(self):
        """沒有 token 時照樣建得出 service，標頭不帶 Authorization。"""
        from services.github import get_github_service, reset_github_service

        reset_github_service()

        with patch('services.settings.get_setting', return_value=None):
            with patch.dict(os.environ, {}, clear=True):
                service = get_github_service()
                assert service.token is None
                assert "Authorization" not in service.headers

        reset_github_service()

    def test_get_github_service_singleton(self):
        """get_github_service 每次回傳同一個實例。"""
        from services.github import get_github_service, reset_github_service

        reset_github_service()

        # patch 掉 token 讀取：不得碰真實 Keychain / 真實 DB 檔
        with patch('services.settings.get_setting', return_value=None), \
             patch.dict(os.environ, {}, clear=True):
            service1 = get_github_service()
            service2 = get_github_service()
            assert service1 is service2

        reset_github_service()

    def test_reset_github_service(self):
        """reset_github_service 之後會建立新的實例。"""
        from services.github import get_github_service, reset_github_service

        with patch('services.settings.get_setting', return_value=None), \
             patch.dict(os.environ, {}, clear=True):
            service1 = get_github_service()
            reset_github_service()
            service2 = get_github_service()

            assert service1 is not service2

        reset_github_service()

    def test_github_service_headers(self):
        """GitHub 服務的預設 header 正確。"""
        from services.github import GitHubService

        service = GitHubService()
        assert "Accept" in service.headers
        assert service.headers["Accept"] == "application/vnd.github+json"
        assert "X-GitHub-Api-Version" in service.headers


class TestGitHubServiceSearchRepos:
    """GitHubService.search_repos 的測試。"""

    @pytest.mark.asyncio
    async def test_search_repos_basic(self):
        """基本的 repo 搜尋。"""
        service = GitHubService(token="test-token")
        search_result = {"total_count": 1, "items": [{"full_name": "facebook/react"}]}

        with _mock_http_client(_make_response(200, search_result)):
            result = await service.search_repos("react")

        assert result["total_count"] == 1

    @pytest.mark.asyncio
    async def test_search_repos_with_filters(self):
        """帶 language、min_stars、topic 篩選的 repo 搜尋。"""
        service = GitHubService(token="test-token")

        with _mock_http_client(_make_response(200, {"total_count": 0, "items": []})) as mock_client:
            await service.search_repos("web", language="Python", min_stars=100, topic="api")

            call_kwargs = mock_client.get.call_args
            params = call_kwargs.kwargs.get("params", call_kwargs[1].get("params"))
            assert "language:Python" in params["q"]
            assert "stars:>=100" in params["q"]
            assert "topic:api" in params["q"]

    @pytest.mark.asyncio
    async def test_search_repos_star_range(self):
        """同時給 min_stars 與 max_stars 時，搜尋條件用區間語法。"""
        service = GitHubService(token="test-token")

        with _mock_http_client(_make_response(200, {"total_count": 0, "items": []})) as mock_client:
            await service.search_repos("web", min_stars=100, max_stars=5000)

            call_kwargs = mock_client.get.call_args
            params = call_kwargs.kwargs.get("params", call_kwargs[1].get("params"))
            assert "stars:100..5000" in params["q"]

    @pytest.mark.asyncio
    async def test_search_repos_max_stars_only(self):
        """只給 max_stars 的 repo 搜尋。"""
        service = GitHubService(token="test-token")

        with _mock_http_client(_make_response(200, {"total_count": 0, "items": []})) as mock_client:
            await service.search_repos("web", max_stars=1000)

            call_kwargs = mock_client.get.call_args
            params = call_kwargs.kwargs.get("params", call_kwargs[1].get("params"))
            assert "stars:<=1000" in params["q"]

    @pytest.mark.asyncio
    async def test_search_repos_license_filter(self):
        """帶 license 條件的 repo 搜尋。"""
        service = GitHubService(token="test-token")

        with _mock_http_client(_make_response(200, {"total_count": 0, "items": []})) as mock_client:
            await service.search_repos("web", license_spdx="mit")

            call_kwargs = mock_client.get.call_args
            params = call_kwargs.kwargs.get("params", call_kwargs[1].get("params"))
            assert "license:mit" in params["q"]

    @pytest.mark.asyncio
    async def test_search_repos_hide_archived(self):
        """帶 hide_archived 條件的 repo 搜尋。"""
        service = GitHubService(token="test-token")

        with _mock_http_client(_make_response(200, {"total_count": 0, "items": []})) as mock_client:
            await service.search_repos("web", hide_archived=True)

            call_kwargs = mock_client.get.call_args
            params = call_kwargs.kwargs.get("params", call_kwargs[1].get("params"))
            assert "archived:false" in params["q"]

    @pytest.mark.asyncio
    async def test_search_repos_order_param(self):
        """repo 搜尋會帶上 order 參數。"""
        service = GitHubService(token="test-token")

        with _mock_http_client(_make_response(200, {"total_count": 0, "items": []})) as mock_client:
            await service.search_repos("web", order="asc")

            call_kwargs = mock_client.get.call_args
            params = call_kwargs.kwargs.get("params", call_kwargs[1].get("params"))
            assert params["order"] == "asc"


class TestGitHubServiceStargazers:
    """GitHubService.get_stargazers_with_dates 的測試。"""

    @pytest.mark.asyncio
    async def test_stargazers_exceeds_max_stars(self):
        """星數超過 max_stars 時不去抓，回空清單並標明 over_limit（跟真的沒有人 star 分開）"""
        service = GitHubService(token="test-token")

        with patch.object(service, 'get_repo', new_callable=AsyncMock) as mock_get:
            mock_get.return_value = {"stargazers_count": 100000}

            with _mock_http_client(_make_response(200, [])) as http:
                result = await service.get_stargazers_with_dates("owner", "repo", max_stars=5000)

        assert result.stargazers == []
        assert result.over_limit is True
        http.get.assert_not_called()

    @pytest.mark.asyncio
    async def test_stargazers_single_page(self):
        """stargazer 一頁就裝得下時的抓取。"""
        service = GitHubService(token="test-token")
        stargazer_data = [
            {"starred_at": "2024-01-15T10:00:00Z", "user": {"login": "user1"}},
            {"starred_at": "2024-01-16T11:00:00Z", "user": {"login": "user2"}},
        ]

        with patch.object(service, 'get_repo', new_callable=AsyncMock) as mock_get:
            mock_get.return_value = {"stargazers_count": 2}

            with _mock_http_client(_make_response(200, stargazer_data)):
                result = await service.get_stargazers_with_dates("owner", "repo", max_stars=5000, per_page=100)

        assert len(result.stargazers) == 2
        assert result.stargazers[0]["user"]["login"] == "user1"
        assert result.over_limit is False


class TestStargazersUseTheRepoFoundById:
    """回填的星數檢查與 stargazers 都照 github_id 認出的那個 repo：本機名稱可能過期、舊名已經是別人的。"""

    @pytest.mark.asyncio
    async def test_a_stale_name_now_held_by_someone_else_is_looked_up_by_id(self):
        service = GitHubService(token="test-token")
        stargazer_data = [{"starred_at": "2024-01-15T10:00:00Z", "user": {"login": "user1"}}]

        with patch.object(service, "get_repo", new_callable=AsyncMock) as by_name, \
                patch.object(service, "get_repo_by_id", new_callable=AsyncMock) as by_id:
            # 舊名現在是別人的 repo，星數也超過上限；用 id 查到的才是這一列，星數在上限內
            by_name.return_value = {"id": 999, "full_name": "old/name", "stargazers_count": 100000}
            by_id.return_value = {"id": 42, "full_name": "new/name", "stargazers_count": 1}

            with _mock_http_client(_make_response(200, stargazer_data)) as http:
                result = await service.get_stargazers_with_dates("old", "name", max_stars=5000, github_id=42)

        by_id.assert_awaited_once_with(42)
        assert result.over_limit is False
        assert result.stargazers == stargazer_data
        assert http.get.call_args.args[0].endswith("/repos/new/name/stargazers")

    @pytest.mark.asyncio
    @pytest.mark.parametrize("error", [
        GitHubRateLimitError("API rate limit exceeded", status_code=403),
        GitHubAPIError("Service unavailable", status_code=503),
    ])
    async def test_does_not_fall_back_to_the_stale_name_when_the_id_lookup_fails(self, error):
        # 名稱查到的是別人；用 id 查又失敗時照樣拋出，不能退回用舊名抓（那就是別人的 stargazers）
        service = GitHubService(token="test-token")

        with patch.object(service, "get_repo", new_callable=AsyncMock) as by_name, \
                patch.object(service, "get_repo_by_id", new_callable=AsyncMock) as by_id:
            by_name.return_value = {"id": 999, "full_name": "old/name", "stargazers_count": 1}
            by_id.side_effect = error

            with _mock_http_client(_make_response(200, [])) as http:
                with pytest.raises(type(error)):
                    await service.get_stargazers_with_dates("old", "name", max_stars=5000, github_id=42)

        http.get.assert_not_called()

    @pytest.mark.asyncio
    async def test_keeps_the_local_name_when_the_response_has_no_full_name(self):
        service = GitHubService(token="test-token")

        with patch.object(service, "get_repo", new_callable=AsyncMock) as by_name:
            by_name.return_value = {"stargazers_count": 1}
            with _mock_http_client(_make_response(200, [])) as http:
                await service.get_stargazers_with_dates("owner", "repo", max_stars=5000)

        assert http.get.call_args.args[0].endswith("/repos/owner/repo/stargazers")


class TestStarWrites:
    """star 寫入的 HTTP 行為。

    刻意用真的 httpx.Response 與 MockTransport：star 端點回 204 No Content、body 是空的，解析它會丟 JSONDecodeError，
    MagicMock 的 .json() 不會。程式去解析的話，star 已經送達 GitHub，加入的端點卻回 500、本機沒建列。
    """

    @staticmethod
    def _service_with(transport: httpx.MockTransport) -> GitHubService:
        service = GitHubService(token="gho_test")
        service._client = httpx.AsyncClient(transport=transport)
        return service

    async def test_star_accepts_an_empty_204_body(self):
        seen: list[tuple[str, str]] = []

        def handler(request: httpx.Request) -> httpx.Response:
            seen.append((request.method, request.url.path))
            return httpx.Response(204)

        service = self._service_with(httpx.MockTransport(handler))
        await service.star_repo("a", "one")

        assert seen == [("PUT", "/user/starred/a/one")]

    async def test_unstar_accepts_an_empty_204_body(self):
        seen: list[tuple[str, str]] = []

        def handler(request: httpx.Request) -> httpx.Response:
            seen.append((request.method, request.url.path))
            return httpx.Response(204)

        service = self._service_with(httpx.MockTransport(handler))
        await service.unstar_repo("a", "one")

        assert seen == [("DELETE", "/user/starred/a/one")]

    async def test_star_still_raises_on_a_real_error(self):
        def handler(_request: httpx.Request) -> httpx.Response:
            return httpx.Response(404, json={"message": "Not Found"})

        service = self._service_with(httpx.MockTransport(handler))
        with pytest.raises(GitHubAPIError):
            await service.star_repo("a", "missing")

    async def test_get_repo_by_id_asks_by_the_stable_id(self):
        """名稱會變、舊名會被別人佔走；id 不會。封存的列寫 GitHub 之前用它問目前的名稱"""
        seen: list[str] = []

        def handler(request: httpx.Request) -> httpx.Response:
            seen.append(request.url.path)
            return httpx.Response(200, json={"id": 7, "full_name": "a/new"})

        service = self._service_with(httpx.MockTransport(handler))
        data = await service.get_repo_by_id(7)

        assert seen == ["/repositories/7"]
        assert data["full_name"] == "a/new"

    async def test_get_repo_by_id_raises_not_found_when_the_repo_is_gone(self):
        def handler(_request: httpx.Request) -> httpx.Response:
            return httpx.Response(404, json={"message": "Not Found"})

        service = self._service_with(httpx.MockTransport(handler))
        with pytest.raises(GitHubNotFoundError):
            await service.get_repo_by_id(7)


class _FakeClock:
    """寫入節奏用的假時鐘：monotonic 與牆上時間各一個，sleep 兩個一起往前推，不真的等。"""

    def __init__(self) -> None:
        self.now = 1000.0
        self.wall = 1_800_000_000.0
        self.slept: list[float] = []

    def monotonic(self) -> float:
        return self.now

    def time(self) -> float:
        return self.wall

    def advance(self, seconds: float) -> None:
        self.now += seconds
        self.wall += seconds

    async def sleep(self, seconds: float) -> None:
        self.slept.append(seconds)
        self.advance(seconds)


def _limited_once(
    sent: list[str], status: int, headers: dict[str, str] | None = None, message: str | None = None
):
    """第一筆回限流，之後都成功"""
    def handler(request: httpx.Request) -> httpx.Response:
        sent.append(request.url.path)
        if len(sent) == 1:
            if message is None:
                return httpx.Response(status, headers=headers or {})
            return httpx.Response(status, headers=headers or {}, json={"message": message})
        return httpx.Response(204)
    return handler


class TestTheStarredListSaysWhoseItIs:
    """同步拿帳號 id 判斷是不是這個帳號的首次同步（見 sync_starred_repos）：清單是哪個帳號的，要用拿清單的同一個 token 問"""

    @staticmethod
    def _service_with(handler) -> GitHubService:
        service = GitHubService(token="gho_first")
        service._client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        return service

    async def test_the_account_is_asked_with_the_token_that_fetches_the_list(self):
        seen: list[tuple[str, str | None]] = []
        service: GitHubService

        def handler(request: httpx.Request) -> httpx.Response:
            seen.append((request.url.path, request.headers.get("Authorization")))
            if request.url.path == "/user":
                # 問完帳號、拿清單之前換了 token（例如斷開 OAuth、改用環境變數的）
                service.set_token("gho_second")
                return httpx.Response(200, json={"id": 42, "login": "first"})
            return httpx.Response(200, json=[{"starred_at": "2026-08-10T00:00:00Z", "repo": {
                "id": 1, "full_name": "a/one", "name": "one", "owner": {"login": "a"}}}])

        service = self._service_with(handler)
        fetched = await service.get_user_starred_with_dates()

        assert fetched.account_id == 42
        assert [path for path, _ in seen] == ["/user", "/user/starred"]
        assert {auth for _, auth in seen} == {build_github_headers("gho_first")["Authorization"]}

    async def test_a_truncated_list_also_says_whose_it_is(self):
        def handler(request: httpx.Request) -> httpx.Response:
            if request.url.path == "/user":
                return httpx.Response(200, json={"id": 42, "login": "first"})
            page = request.url.params["page"]
            return httpx.Response(200, json=[{"starred_at": "2026-08-10T00:00:00Z", "repo": {
                "id": int(page), "full_name": f"a/r{page}", "name": f"r{page}", "owner": {"login": "a"}}}])

        fetched = await self._service_with(handler).get_user_starred_with_dates(per_page=1, max_pages=2)

        assert fetched.truncated is True
        assert fetched.account_id == 42

    async def test_the_list_is_not_fetched_when_the_account_cannot_be_asked(self):
        seen: list[str] = []

        def handler(request: httpx.Request) -> httpx.Response:
            seen.append(request.url.path)
            return httpx.Response(500, json={"message": "Server Error"})

        with pytest.raises(GitHubAPIError):
            await self._service_with(handler).get_user_starred_with_dates()
        assert seen == ["/user"]

    @pytest.mark.parametrize("user", [
        pytest.param({"id": "42", "login": "a"}, id="id-as-text"),
        pytest.param({"id": True, "login": "a"}, id="id-as-bool"),
        pytest.param({"login": "a"}, id="no-id"),
    ])
    async def test_an_account_without_a_numeric_id_is_unknown(self, user):
        def handler(request: httpx.Request) -> httpx.Response:
            if request.url.path == "/user":
                return httpx.Response(200, json=user)
            return httpx.Response(200, json=[])

        fetched = await self._service_with(handler).get_user_starred_with_dates()

        assert fetched.account_id is None


class TestStarWritePacing:
    """一次加入、取消很多個時，對 GitHub 的寫入要循序、每筆至少隔 1 秒，被限流之後先停下。

    GitHub 的 REST best practices：大量 POST／PATCH／PUT／DELETE 時每筆之間至少等 1 秒；
    限流時繼續送可能讓整合被封鎖。所有 star 寫入都經過 _write_star，所以守在這裡。
    """

    @staticmethod
    def _service_with(handler, clock: _FakeClock) -> GitHubService:
        service = GitHubService(token="gho_test")
        service._client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        service._monotonic = clock.monotonic
        service._wall = clock.time
        service._sleep = clock.sleep
        return service

    async def _assert_paused(self, service: GitHubService, sent: list[str]) -> GitHubRateLimitError:
        before = len(sent)
        with pytest.raises(GitHubRateLimitError) as paused:
            await service.star_repo("b", "two")
        assert len(sent) == before, "暫停期間不能送出"
        return paused.value

    async def test_back_to_back_writes_are_a_second_apart(self):
        """從上一筆的回應回來才開始算：請求本身花多久都不算在那 1 秒裡"""
        clock = _FakeClock()
        sent: list[float] = []

        def handler(_request: httpx.Request) -> httpx.Response:
            sent.append(clock.now)
            clock.advance(0.5)  # 這一筆花了半秒才回來
            return httpx.Response(204)

        service = self._service_with(handler, clock)
        await service.star_repo("a", "one")
        await service.unstar_repo("b", "two")

        assert len(sent) == 2
        assert sent[1] - (sent[0] + 0.5) >= 1.0

    async def test_a_write_after_a_quiet_second_does_not_wait(self):
        clock = _FakeClock()
        service = self._service_with(lambda _r: httpx.Response(204), clock)

        await service.star_repo("a", "one")
        clock.advance(5)
        await service.star_repo("b", "two")

        assert clock.slept == []

    async def test_a_failed_write_still_counts_for_the_interval(self):
        """送出去被拒的也是一次請求：下一筆照樣要隔 1 秒"""
        clock = _FakeClock()
        sent: list[str] = []

        def handler(request: httpx.Request) -> httpx.Response:
            sent.append(request.url.path)
            if len(sent) == 1:
                return httpx.Response(404, json={"message": "Not Found"})
            return httpx.Response(204)

        service = self._service_with(handler, clock)
        with pytest.raises(GitHubNotFoundError):
            await service.star_repo("a", "gone")
        await service.star_repo("b", "two")

        assert clock.slept == [1.0]

    async def test_concurrent_writes_go_out_one_at_a_time(self):
        clock = _FakeClock()
        in_flight = 0
        most_in_flight = 0
        sent: list[float] = []

        async def handler(_request: httpx.Request) -> httpx.Response:
            nonlocal in_flight, most_in_flight
            in_flight += 1
            most_in_flight = max(most_in_flight, in_flight)
            sent.append(clock.now)
            await asyncio.sleep(0)  # 讓出執行權：沒排隊的話另一筆會在這時送出
            in_flight -= 1
            return httpx.Response(204)

        service = self._service_with(handler, clock)
        await asyncio.gather(service.star_repo("a", "one"), service.star_repo("b", "two"))

        assert most_in_flight == 1
        assert sent[1] - sent[0] >= 1.0

    async def test_a_rate_limited_write_is_not_retried(self):
        """在請求裡等 Retry-After 再重試，等得比前端的逾時久：前端只看到等不到回應、接著送下一筆"""
        clock = _FakeClock()
        sent: list[str] = []
        service = self._service_with(_limited_once(sent, 429, {"Retry-After": "1"}), clock)

        with pytest.raises(GitHubRateLimitError):
            await service.star_repo("a", "one")

        assert sent == ["/user/starred/a/one"]

    async def test_writes_stay_paused_until_retry_after_passes(self):
        clock = _FakeClock()
        sent: list[str] = []
        service = self._service_with(_limited_once(sent, 429, {"Retry-After": "2"}), clock)
        with pytest.raises(GitHubRateLimitError) as first:
            await service.star_repo("a", "one")
        # 第一筆的等待時間跟暫停一樣，用同一個時鐘算
        assert first.value.reset_at == math.ceil(clock.wall + 2)

        clock.advance(1.5)
        paused = await self._assert_paused(service, sent)
        # 回給前端的 Retry-After 要算得出來（main.py 的 handler 用 reset_at）：還要等 0.5 秒，進位成 1
        assert paused.reset_at == math.ceil(clock.wall + 0.5)

        clock.advance(1)
        await service.star_repo("b", "two")
        assert sent == ["/user/starred/a/one", "/user/starred/b/two"]

    async def test_retry_after_wins_over_the_quota_reset(self):
        """次級限制的真實回應也帶主要配額的標頭（還剩很多、一小時後重置）：照 Retry-After，不等到 reset"""
        clock = _FakeClock()
        sent: list[str] = []
        # 20 秒：跟沒說要等多久時的 60 秒分得開
        service = self._service_with(_limited_once(sent, 403, {
            "Retry-After": "20",
            "X-RateLimit-Remaining": "4990",
            "X-RateLimit-Reset": str(int(clock.wall) + 3000),
        }), clock)
        with pytest.raises(GitHubRateLimitError):
            await service.star_repo("a", "one")

        clock.advance(19)
        await self._assert_paused(service, sent)
        clock.advance(2)
        await service.star_repo("b", "two")
        assert len(sent) == 2

    async def test_retry_after_wins_even_when_the_quota_is_used_up(self):
        clock = _FakeClock()
        sent: list[str] = []
        service = self._service_with(_limited_once(sent, 403, {
            "Retry-After": "30",
            "X-RateLimit-Remaining": "0",
            "X-RateLimit-Reset": str(int(clock.wall) + 600),
        }), clock)
        with pytest.raises(GitHubRateLimitError):
            await service.star_repo("a", "one")

        clock.advance(29)
        await self._assert_paused(service, sent)
        clock.advance(2)
        await service.star_repo("b", "two")
        assert len(sent) == 2

    async def test_a_limit_without_a_wait_time_pauses_writes_for_a_minute(self):
        """GitHub 文件：沒給 retry-after、配額也沒用完時，至少等一分鐘"""
        clock = _FakeClock()
        sent: list[str] = []
        service = self._service_with(_limited_once(sent, 429), clock)
        with pytest.raises(GitHubRateLimitError):
            await service.star_repo("a", "one")

        clock.advance(59)
        await self._assert_paused(service, sent)
        clock.advance(2)
        await service.star_repo("b", "two")
        assert len(sent) == 2

    async def test_a_used_up_quota_pauses_writes_until_it_resets(self):
        clock = _FakeClock()
        sent: list[str] = []
        service = self._service_with(_limited_once(sent, 403, {
            "X-RateLimit-Remaining": "0",
            "X-RateLimit-Reset": str(int(clock.wall) + 120),
        }), clock)
        with pytest.raises(GitHubRateLimitError):
            await service.star_repo("a", "one")

        clock.advance(100)
        await self._assert_paused(service, sent)
        clock.advance(30)
        await service.star_repo("b", "two")
        assert len(sent) == 2

    async def test_a_reset_already_past_on_a_fast_local_clock_still_pauses_a_minute(self):
        """本機時鐘比 GitHub 快：換算出來的 reset 已經過了，但配額確實用完，照「沒說要等多久」停一分鐘"""
        clock = _FakeClock()
        sent: list[str] = []
        service = self._service_with(_limited_once(sent, 403, {
            "X-RateLimit-Remaining": "0",
            "X-RateLimit-Reset": str(int(clock.wall) - 60),
        }), clock)
        with pytest.raises(GitHubRateLimitError):
            await service.star_repo("a", "one")

        clock.advance(59)
        await self._assert_paused(service, sent)
        clock.advance(2)
        await service.star_repo("b", "two")
        assert len(sent) == 2

    async def test_a_far_reset_time_pauses_writes_for_at_most_an_hour(self):
        """reset 是 GitHub 的時間換成本機時間算的，系統時間偏差很大時不能因此停好幾個小時"""
        clock = _FakeClock()
        sent: list[str] = []
        service = self._service_with(_limited_once(sent, 403, {
            "X-RateLimit-Remaining": "0",
            "X-RateLimit-Reset": str(int(clock.wall) + 10 * 3600),
        }), clock)
        with pytest.raises(GitHubRateLimitError):
            await service.star_repo("a", "one")

        clock.advance(3599)
        await self._assert_paused(service, sent)
        clock.advance(2)
        await service.star_repo("b", "two")
        assert len(sent) == 2

    async def test_a_pause_ends_when_the_machine_slept_through_it(self):
        """macOS 的 monotonic 在睡眠時不走：闔上螢幕一晚，醒來時牆上時間已經過了期限，不能再擋"""
        clock = _FakeClock()
        sent: list[str] = []
        service = self._service_with(_limited_once(sent, 429, {"Retry-After": "600"}), clock)
        with pytest.raises(GitHubRateLimitError):
            await service.star_repo("a", "one")

        clock.wall += 8 * 3600  # 睡了一晚：只有牆上時間往前
        await service.star_repo("b", "two")
        assert len(sent) == 2

    async def test_a_pause_ends_on_time_when_the_system_clock_was_set_back(self):
        """系統時間往回調一小時：牆上時間還沒到期限，但實際已經過了"""
        clock = _FakeClock()
        sent: list[str] = []
        service = self._service_with(_limited_once(sent, 429, {"Retry-After": "60"}), clock)
        with pytest.raises(GitHubRateLimitError):
            await service.star_repo("a", "one")

        clock.wall -= 3600
        clock.advance(30)
        paused = await self._assert_paused(service, sent)
        # 回給前端的等待時間照實際剩下的 30 秒算，不是牆上時間那份還差一個多小時
        assert paused.reset_at == math.ceil(clock.wall + 30)
        clock.advance(31)
        await service.star_repo("b", "two")
        assert len(sent) == 2

    async def test_a_secondary_limit_without_headers_pauses_writes_for_a_minute(self):
        """403、沒有 retry-after、remaining 還很多，只有訊息說是次級限流：照樣停下，不能繼續送"""
        clock = _FakeClock()
        sent: list[str] = []
        service = self._service_with(_limited_once(sent, 403, {
            "X-RateLimit-Remaining": "4990",
            "X-RateLimit-Reset": str(int(clock.wall) + 3000),
        }, "You have exceeded a secondary rate limit."), clock)
        with pytest.raises(GitHubRateLimitError):
            await service.star_repo("a", "one")

        clock.advance(59)
        await self._assert_paused(service, sent)
        clock.advance(2)
        await service.star_repo("b", "two")
        assert len(sent) == 2

    @staticmethod
    def _answers(sent: list[str], answers: list[httpx.Response]):
        """依序回 answers 裡的回應，一筆送出用掉一個"""
        def handler(request: httpx.Request) -> httpx.Response:
            sent.append(request.url.path)
            return answers[len(sent) - 1]
        return handler

    async def _pause_after_a_limit(self, service: GitHubService, clock: _FakeClock) -> float:
        """送一筆、被限流，回傳這次暫停幾秒，並把時間推到暫停結束"""
        with pytest.raises(GitHubRateLimitError) as limited:
            await service.star_repo("a", "one")
        pause = limited.value.reset_at - clock.wall
        clock.advance(pause)
        return pause

    async def test_limited_again_after_a_pause_waits_twice_as_long(self):
        """GitHub 文件：次級限流後重試仍被限流時，等待時間要指數增加"""
        clock = _FakeClock()
        sent: list[str] = []
        service = self._service_with(self._answers(sent, [httpx.Response(429)] * 2 + [httpx.Response(204)]), clock)
        with pytest.raises(GitHubRateLimitError):
            await service.star_repo("a", "one")
        clock.advance(61)
        with pytest.raises(GitHubRateLimitError):
            await service.star_repo("a", "one")

        clock.advance(119)
        await self._assert_paused(service, sent)
        clock.advance(2)
        await service.star_repo("b", "two")
        assert len(sent) == 3

    async def test_the_doubling_stops_at_an_hour(self):
        clock = _FakeClock()
        sent: list[str] = []
        service = self._service_with(self._answers(sent, [httpx.Response(429)] * 9), clock)

        pauses = [await self._pause_after_a_limit(service, clock) for _ in range(9)]

        assert pauses == [60, 120, 240, 480, 960, 1920, 3600, 3600, 3600]

    async def test_a_successful_write_starts_over_from_a_minute(self):
        clock = _FakeClock()
        sent: list[str] = []
        service = self._service_with(self._answers(sent, [
            httpx.Response(429), httpx.Response(429), httpx.Response(204), httpx.Response(429),
        ]), clock)
        assert [await self._pause_after_a_limit(service, clock) for _ in range(2)] == [60, 120]
        await service.star_repo("b", "two")
        clock.advance(1)

        assert await self._pause_after_a_limit(service, clock) == 60

    @pytest.mark.parametrize("stated", [
        pytest.param(lambda wall: {"Retry-After": "30"}, id="retry-after"),
        pytest.param(lambda wall: {"X-RateLimit-Remaining": "0", "X-RateLimit-Reset": str(int(wall) + 30)},
                     id="quota-reset"),
    ])
    async def test_a_limit_that_says_how_long_is_not_doubled(self, stated):
        """GitHub 說了要等多久就照它等，前面連續被限流過也一樣"""
        clock = _FakeClock()
        sent: list[str] = []
        answers = [httpx.Response(429), httpx.Response(429)]
        service = self._service_with(self._answers(sent, answers), clock)
        assert await self._pause_after_a_limit(service, clock) == 60
        answers[1] = httpx.Response(429, headers=stated(clock.wall))

        assert await self._pause_after_a_limit(service, clock) == 30

    async def test_a_limit_that_says_how_long_does_not_reset_the_doubling(self):
        """GitHub 說了要等多久的那一次照它等，之後又沒說的接著加倍"""
        clock = _FakeClock()
        sent: list[str] = []
        service = self._service_with(self._answers(sent, [
            httpx.Response(429), httpx.Response(429, headers={"Retry-After": "30"}), httpx.Response(429),
        ]), clock)

        assert [await self._pause_after_a_limit(service, clock) for _ in range(3)] == [60, 30, 120]

    async def test_only_a_successful_write_starts_over(self):
        """中間的寫入因為別的原因失敗（GitHub 出錯），不算限流過去了"""
        clock = _FakeClock()
        sent: list[str] = []
        service = self._service_with(self._answers(sent, [
            httpx.Response(429), httpx.Response(500), httpx.Response(429),
        ]), clock)
        assert await self._pause_after_a_limit(service, clock) == 60
        with pytest.raises(GitHubAPIError):
            await service.star_repo("b", "two")
        clock.advance(1)

        assert await self._pause_after_a_limit(service, clock) == 120

    async def test_a_plain_forbidden_write_does_not_pause_writes(self):
        """不是限流的 403（權限不足等）不擋之後的寫入"""
        clock = _FakeClock()
        sent: list[str] = []

        def handler(request: httpx.Request) -> httpx.Response:
            sent.append(request.url.path)
            if len(sent) == 1:
                return httpx.Response(403, json={"message": "Forbidden"})
            return httpx.Response(204)

        service = self._service_with(handler, clock)
        with pytest.raises(GitHubAPIError) as first:
            await service.star_repo("a", "one")
        assert not isinstance(first.value, GitHubRateLimitError)

        clock.advance(1)
        await service.star_repo("b", "two")
        assert len(sent) == 2


class TestGetRepoByNameOrId:
    """抓取用名稱查，但名稱不是穩定的識別碼：本機的名稱可能過期（改名被本機另一列擋著時先保留舊名），
    舊名又被別人拿去用，用名稱查到的就是別人的 repo，身分檢查擋下、這一列從此停止更新。有 github_id 時用 id 再問一次"""

    @staticmethod
    def _service(routes: dict[str, httpx.Response], seen: list[str]) -> GitHubService:
        def handler(request: httpx.Request) -> httpx.Response:
            seen.append(request.url.path)
            return routes.get(request.url.path, httpx.Response(404, json={"message": "Not Found"}))

        service = GitHubService(token="gho_test")
        service._client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        return service

    async def test_a_name_that_now_belongs_to_another_repo_is_asked_by_id(self):
        seen: list[str] = []
        service = self._service({
            "/repos/a/old": httpx.Response(200, json={"id": 999, "full_name": "a/old"}),
            "/repositories/111": httpx.Response(200, json={"id": 111, "full_name": "a/renamed"}),
        }, seen)

        data = await get_repo_by_name_or_id(service, "a", "old", 111)

        assert data == {"id": 111, "full_name": "a/renamed"}
        assert seen == ["/repos/a/old", "/repositories/111"]

    async def test_a_name_that_no_longer_exists_is_asked_by_id(self):
        seen: list[str] = []
        service = self._service({
            "/repositories/111": httpx.Response(200, json={"id": 111, "full_name": "a/renamed"}),
        }, seen)

        data = await get_repo_by_name_or_id(service, "a", "old", 111)

        assert data["id"] == 111
        assert seen == ["/repos/a/old", "/repositories/111"]

    async def test_the_same_repo_under_its_name_is_asked_once(self):
        seen: list[str] = []
        service = self._service({
            "/repos/a/old": httpx.Response(200, json={"id": 111, "full_name": "a/old"}),
        }, seen)

        await get_repo_by_name_or_id(service, "a", "old", 111)

        assert seen == ["/repos/a/old"]

    async def test_without_a_github_id_only_the_name_is_asked(self):
        seen: list[str] = []
        service = self._service({}, seen)

        with pytest.raises(GitHubNotFoundError):
            await get_repo_by_name_or_id(service, "a", "old", None)

        assert seen == ["/repos/a/old"]

    async def test_a_repo_gone_under_its_id_too_is_not_found(self):
        seen: list[str] = []
        service = self._service({}, seen)

        with pytest.raises(GitHubNotFoundError):
            await get_repo_by_name_or_id(service, "a", "old", 111)

        assert seen == ["/repos/a/old", "/repositories/111"]

    async def test_a_repo_gone_under_its_id_too_says_its_name(self):
        """畫面與排程記下的原因要看得出是哪一個 repo，不是 repositories/111"""
        service = self._service({}, [])

        with pytest.raises(GitHubNotFoundError) as gone:
            await get_repo_by_name_or_id(service, "a", "old", 111)

        assert "a/old" in str(gone.value)

    async def test_a_repo_gone_under_its_id_after_its_name_went_to_someone_else_says_its_name(self):
        service = self._service({
            "/repos/a/old": httpx.Response(200, json={"id": 999, "full_name": "a/old"}),
        }, [])

        with pytest.raises(GitHubNotFoundError) as gone:
            await get_repo_by_name_or_id(service, "a", "old", 111)

        assert "a/old" in str(gone.value)

    async def test_the_background_fetch_asks_by_id_too(self):
        """排程的抓取經過 fetch_repo_data：github_id 要一路傳到 get_repo_by_name_or_id"""
        seen: list[str] = []
        service = self._service({
            "/repos/a/old": httpx.Response(200, json={"id": 999, "full_name": "a/old"}),
            "/repositories/111": httpx.Response(200, json={"id": 111, "full_name": "a/renamed"}),
        }, seen)

        with patch("services.github.get_github_service", return_value=service):
            data = await fetch_repo_data("a", "old", github_id=111)

        assert data["id"] == 111
        assert seen == ["/repos/a/old", "/repositories/111"]

    @pytest.mark.parametrize("name_answer", [
        httpx.Response(404, json={"message": "Not Found"}),
        httpx.Response(200, json={"id": 999, "full_name": "a/old"}),
    ], ids=["name-gone", "name-taken"])
    async def test_a_rate_limit_when_asking_by_id_stays_a_rate_limit(self, name_answer):
        """用 id 問被限流不能說成「找不到」：排程要靠限流的例外停下這一輪"""
        service = self._service({
            "/repos/a/old": name_answer,
            "/repositories/111": httpx.Response(429),
        }, [])

        with pytest.raises(GitHubRateLimitError):
            await get_repo_by_name_or_id(service, "a", "old", 111)

    async def test_other_failures_under_the_name_are_not_retried_by_id(self):
        """限流、5xx 不是名稱的問題：用 id 再問只會多送一次"""
        seen: list[str] = []
        service = self._service({"/repos/a/old": httpx.Response(429)}, seen)

        with pytest.raises(GitHubRateLimitError):
            await get_repo_by_name_or_id(service, "a", "old", 111)

        assert seen == ["/repos/a/old"]


class TestRedirects:
    """GitHub 對改名或轉移過的 repo 回 301（例如 facebook/react → /repositories/10270250），httpx 預設不跟隨導向。

    沒設 follow_redirects 的話，用舊名稱抓會失敗。星標同步沒把名稱換成新的（例如沒連結 GitHub、或沒在 GitHub 加星）時，
    那個 repo 就停止更新；設定頁的系統診斷只說有幾個 repo 抓取失敗，是哪一個要看日誌。
    """

    def test_the_real_client_follows_redirects(self):
        """斷言 production 建立的 client 本身，而不是測試自己設好的那一個。

        若在測試裡自建帶 follow_redirects=True 的 client，測到的是測試設定，
        production 改壞了也不會紅。
        """
        service = GitHubService(token="gho_test")

        assert service.client.follow_redirects is True


class TestARejectedTokenIsRemembered:
    """GitHub 回 401 之後記下這個 token 被拒絕了，背景工作看到就整輪不送（GitHubService.token_rejected）。"""

    @staticmethod
    async def _service_answering(statuses: list[int]) -> GitHubService:
        """依序回 statuses 的 service。client 掛的是 production 建立的 client 上的 event hooks"""
        service = GitHubService(token="gho_test")
        production = service.client
        hooks = production.event_hooks
        await production.aclose()
        answers = iter(statuses)
        service._client = httpx.AsyncClient(
            transport=httpx.MockTransport(lambda _request: httpx.Response(next(answers), json={})),
            event_hooks=hooks,
        )
        return service

    async def test_a_401_marks_the_token_rejected(self):
        service = await self._service_answering([401])
        with pytest.raises(GitHubAPIError):
            await service.get_repo("o", "r")

        assert service.token_rejected is True

    async def test_a_success_with_the_same_token_clears_it(self):
        service = await self._service_answering([401, 200])
        with pytest.raises(GitHubAPIError):
            await service.get_repo("o", "r")
        await service.get_repo("o", "r")

        assert service.token_rejected is False

    async def test_a_successful_write_clears_it(self):
        """加星成功回的是 204"""
        service = await self._service_answering([401, 204])
        with pytest.raises(GitHubAPIError):
            await service.get_repo("o", "r")
        await service.star_repo("o", "r")

        assert service.token_rejected is False

    async def test_the_connection_check_accepting_it_clears_it(self):
        """設定頁的連結狀態檢查用自己的 client 問，問成功了另外告訴 service"""
        service = await self._service_answering([401])
        with pytest.raises(GitHubAPIError):
            await service.get_repo("o", "r")

        service.note_token_accepted("gho_test")

        assert service.token_rejected is False

    async def test_another_token_accepted_does_not_clear_it(self):
        service = await self._service_answering([401])
        with pytest.raises(GitHubAPIError):
            await service.get_repo("o", "r")

        service.note_token_accepted("gho_other")

        assert service.token_rejected is True

    async def test_other_failures_do_not_clear_it(self):
        service = await self._service_answering([401, 500])
        for _ in range(2):
            with pytest.raises(GitHubAPIError):
                await service.get_repo("o", "r")

        assert service.token_rejected is True

    async def test_another_token_is_not_rejected(self):
        service = await self._service_answering([401])
        with pytest.raises(GitHubAPIError):
            await service.get_repo("o", "r")

        service.set_token("gho_other")

        assert service.token_rejected is False

    async def test_a_success_with_another_token_does_not_clear_the_rejected_one(self):
        """換回原本那個 token 時，它還是被拒絕過的"""
        service = await self._service_answering([401, 200])
        with pytest.raises(GitHubAPIError):
            await service.get_repo("o", "r")
        service.set_token("gho_other")
        await service.get_repo("o", "r")

        service.set_token("gho_test")

        assert service.token_rejected is True


class TestGetLatestReleaseHandlesNeverReleased:
    """`/releases/latest` 對從沒發過版的 repo 回 404：那不是錯誤，要回 None。"""

    @pytest.mark.asyncio
    async def test_never_released_returns_none_instead_of_raising(self):
        service = GitHubService(token="test-token")

        with _mock_http_client(_make_response(404, {"message": "Not Found"})):
            assert await service.get_latest_release("owner", "no-releases") is None

    @pytest.mark.asyncio
    async def test_an_existing_release_still_comes_back(self):
        """對照組：404 那條捷徑不能寬到把正常回應也吃掉。"""
        service = GitHubService(token="test-token")
        payload = {"tag_name": "v2.0.1", "name": "Spring AI 2.0.1"}

        with _mock_http_client(_make_response(200, payload)):
            assert await service.get_latest_release("owner", "has-releases") == payload

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        ("status", "headers", "expected"),
        [
            pytest.param(403, {"X-RateLimit-Remaining": "0"}, GitHubRateLimitError, id="rate-limited"),
            pytest.param(401, {}, GitHubAPIError, id="token-rejected"),
            pytest.param(500, {}, GitHubAPIError, id="github-error"),
        ],
    )
    async def test_other_errors_still_raise(self, status, headers, expected):
        """404 以外的錯誤仍要往外拋，當成「沒發過版」就靜默吞掉了。抓版本那一輪碰到限流或 401 要停下來：
        限流看例外的型別，401 看狀態碼。"""
        service = GitHubService(token="test-token")

        with _mock_http_client(_make_response(status, {"message": "no"}, headers=headers)):
            with pytest.raises(GitHubAPIError) as raised:
                await service.get_latest_release("owner", "repo")

        assert type(raised.value) is expected  # 限流的那一種是 GitHubAPIError 的子類，raises 分不出來
        assert raised.value.status_code == status
