"""
services/github_auth.py（GitHub Device Flow 驗證服務）的測試。
"""

import logging
import pytest
import os
import re
from collections.abc import Generator
from contextlib import contextmanager
from unittest.mock import patch, MagicMock, AsyncMock

import httpx
from keyring.errors import KeyringLocked
from sqlalchemy import event
from sqlalchemy.exc import OperationalError

from constants import GITHUB_STATUS_CHECK_TIMEOUT_SECONDS
from db.models import AppSetting, AppSettingKey
from services.github import GitHubAPIError, GitHubService, build_github_headers, resolve_github_token
from services.settings import TokenDeleteError, TokenUnreadableError, get_setting, set_setting
from services.github_auth import (
    GitHubAuthService,
    DeviceCodeResponse,
    ConnectionStatus,
    get_github_auth_service,
)


@pytest.fixture(autouse=True)
def forget_rate_limit():
    """清記下的限流（forget_core_rate_limit）用預設的 session 寫資料庫：這個檔換成記錄呼叫的替身，
    斷言哪些路會清、哪些不會。真的清掉了沒有見 test_github_rate_limit_pause.py"""
    with patch("services.github_auth.forget_core_rate_limit") as forget:
        yield forget


class TestGitHubAuthServiceInit:
    """GitHubAuthService 初始化的測試。"""

    def test_reads_client_id_from_env(self):
        """從環境變數讀 client ID。"""
        with patch.dict(os.environ, {"GITHUB_CLIENT_ID": "test-client-id"}):
            service = GitHubAuthService()
            assert service.client_id == "test-client-id"

    @pytest.mark.parametrize(
        "env",
        [
            pytest.param({}, id="未設定"),
            # .env 裡留一行 `GITHUB_CLIENT_ID=` 時，os.getenv 拿到的是空字串而不是 None
            pytest.param({"GITHUB_CLIENT_ID": ""}, id="空字串"),
        ],
    )
    @pytest.mark.asyncio
    async def test_device_flow_uses_the_built_in_client_id_without_env(self, env):
        """從 Releases 安裝的版本沒有 .env 也沒有這個環境變數，Device Flow 仍要能啟動。"""
        mock_response = MagicMock()
        mock_response.status_code = 200
        mock_response.json.return_value = {
            "device_code": "dc", "user_code": "U", "verification_uri": "https://github.com/login/device",
            "expires_in": 900, "interval": 5,
        }

        with patch.dict(os.environ, env, clear=True):
            with patch('httpx.AsyncClient') as mock_client_class:
                mock_client = AsyncMock()
                mock_client.post.return_value = mock_response
                mock_client_class.return_value.__aenter__.return_value = mock_client

                await GitHubAuthService().initiate_device_flow()

        sent = mock_client.post.call_args.kwargs["data"]["client_id"]
        # GitHub OAuth App 的 client ID 格式：Ov23 開頭、共 20 字元
        assert re.fullmatch(r"Ov23[A-Za-z0-9]{16}", sent)


class TestInitiateDeviceFlow:
    """initiate_device_flow 方法的測試。"""

    @pytest.mark.asyncio
    async def test_successful_initiation(self):
        """成功發起 device flow。"""
        mock_response = MagicMock()
        mock_response.status_code = 200
        mock_response.json.return_value = {
            "device_code": "dc123",
            "user_code": "ABCD-1234",
            "verification_uri": "https://github.com/login/device",
            "expires_in": 900,
            "interval": 5,
        }

        with patch.dict(os.environ, {"GITHUB_CLIENT_ID": "test-id"}):
            with patch('httpx.AsyncClient') as mock_client_class:
                mock_client = AsyncMock()
                mock_client.post.return_value = mock_response
                mock_client_class.return_value.__aenter__.return_value = mock_client

                service = GitHubAuthService()
                result = await service.initiate_device_flow()

                assert isinstance(result, DeviceCodeResponse)
                assert result.device_code == "dc123"
                assert result.user_code == "ABCD-1234"
                assert result.expires_in == 900

    @pytest.mark.asyncio
    async def test_requests_public_repo_scope_not_full_repo(self):
        """star 讀寫只需要 public_repo；repo 是所有私有 repo 的完整讀寫權。

        逐詞比對而不是子字串：public_repo 本身就含有 "repo" 這四個字。
        """
        mock_response = MagicMock()
        mock_response.status_code = 200
        mock_response.json.return_value = {
            "device_code": "dc", "user_code": "U", "verification_uri": "https://github.com/login/device",
            "expires_in": 900, "interval": 5,
        }

        with patch.dict(os.environ, {"GITHUB_CLIENT_ID": "test-id"}):
            with patch('httpx.AsyncClient') as mock_client_class:
                mock_client = AsyncMock()
                mock_client.post.return_value = mock_response
                mock_client_class.return_value.__aenter__.return_value = mock_client

                await GitHubAuthService().initiate_device_flow()

        requested = mock_client.post.call_args.kwargs["data"]["scope"].split()
        assert "public_repo" in requested
        assert "repo" not in requested

    @staticmethod
    async def _initiate_with(github_says: MagicMock) -> DeviceCodeResponse:
        with patch.dict(os.environ, {"GITHUB_CLIENT_ID": "test-id"}):
            with patch('httpx.AsyncClient') as mock_client_class:
                mock_client = AsyncMock()
                mock_client.post.return_value = github_says
                mock_client_class.return_value.__aenter__.return_value = mock_client
                return await GitHubAuthService().initiate_device_flow()

    @pytest.mark.parametrize("status", [400, 401, 403, 500])
    @pytest.mark.asyncio
    async def test_a_failed_status_is_an_upstream_error_without_the_status(self, status):
        # 這時使用者還沒授權：GitHub 回 401／403 也不是授權失效或被拒絕。不帶狀態，main.py 才不會帶上
        # GITHUB_AUTH_FAILED／GITHUB_FORBIDDEN，讓前端說成要重新連結、或權限不足
        mock_response = MagicMock()
        mock_response.status_code = status
        mock_response.text = "Bad request"

        with pytest.raises(GitHubAPIError) as raised:
            await self._initiate_with(mock_response)

        assert raised.value.status_code is None

    @pytest.mark.parametrize(
        ("body", "says"),
        [
            # 查得出原因：訊息（進 log 與 502 的 detail）帶 GitHub 給的錯誤代碼，不是只說少了欄位
            pytest.param({"error": "some_error", "error_description": "Something went wrong"}, "some_error",
                         id="帶 error"),
            pytest.param({"device_code": "dc123", "user_code": "ABCD-1234"}, "missing", id="少欄位"),
            pytest.param(["device_code"], "JSON object", id="不是物件"),
            pytest.param(ValueError("Expecting value"), "JSON object", id="不是 JSON"),
        ],
    )
    @pytest.mark.asyncio
    async def test_a_200_without_a_device_code_is_an_upstream_error(self, body, says):
        # GitHub 回 200 但帶 error 或回應不完整時，是上游錯誤，不能變成 KeyError 之類 → 500
        mock_response = MagicMock()
        mock_response.status_code = 200
        if isinstance(body, Exception):
            mock_response.json.side_effect = body
        else:
            mock_response.json.return_value = body

        with pytest.raises(GitHubAPIError) as raised:
            await self._initiate_with(mock_response)

        assert raised.value.status_code is None
        assert says in str(raised.value)


class TestPollForToken:
    """poll_for_token 方法的測試。"""

    @pytest.mark.asyncio
    async def test_returns_pending_on_authorization_pending(self):
        """使用者還沒授權（authorization_pending）時回傳 pending。"""
        mock_response = MagicMock()
        mock_response.status_code = 200
        mock_response.json.return_value = {"error": "authorization_pending"}

        with patch.dict(os.environ, {"GITHUB_CLIENT_ID": "test-id"}):
            with patch('httpx.AsyncClient') as mock_client_class:
                mock_client = AsyncMock()
                mock_client.post.return_value = mock_response
                mock_client_class.return_value.__aenter__.return_value = mock_client

                service = GitHubAuthService()
                result = await service.poll_for_token("device_code")

                assert result["status"] == "pending"

    @pytest.mark.asyncio
    async def test_returns_slow_down(self):
        """GitHub 要求放慢輪詢（slow_down）時回傳 slow_down 旗標。"""
        mock_response = MagicMock()
        mock_response.status_code = 200
        mock_response.json.return_value = {"error": "slow_down", "interval": 10}

        with patch.dict(os.environ, {"GITHUB_CLIENT_ID": "test-id"}):
            with patch('httpx.AsyncClient') as mock_client_class:
                mock_client = AsyncMock()
                mock_client.post.return_value = mock_response
                mock_client_class.return_value.__aenter__.return_value = mock_client

                service = GitHubAuthService()
                result = await service.poll_for_token("device_code")

                assert result["status"] == "pending"
                assert result["slow_down"] is True
                assert result["interval"] == 10

    @pytest.mark.asyncio
    async def test_returns_expired(self):
        """device code 過期時回傳 expired。"""
        mock_response = MagicMock()
        mock_response.status_code = 200
        mock_response.json.return_value = {"error": "expired_token"}

        with patch.dict(os.environ, {"GITHUB_CLIENT_ID": "test-id"}):
            with patch('httpx.AsyncClient') as mock_client_class:
                mock_client = AsyncMock()
                mock_client.post.return_value = mock_response
                mock_client_class.return_value.__aenter__.return_value = mock_client

                service = GitHubAuthService()
                result = await service.poll_for_token("device_code")

                assert result["status"] == "expired"

    @pytest.mark.asyncio
    async def test_returns_error_on_access_denied(self):
        """使用者拒絕授權時回傳 error。"""
        mock_response = MagicMock()
        mock_response.status_code = 200
        mock_response.json.return_value = {"error": "access_denied"}

        with patch.dict(os.environ, {"GITHUB_CLIENT_ID": "test-id"}):
            with patch('httpx.AsyncClient') as mock_client_class:
                mock_client = AsyncMock()
                mock_client.post.return_value = mock_response
                mock_client_class.return_value.__aenter__.return_value = mock_client

                service = GitHubAuthService()
                result = await service.poll_for_token("device_code")

                assert result["status"] == "error"
                assert "denied" in result["error"].lower()

    @pytest.mark.asyncio
    async def test_a_200_without_a_token_or_an_error_is_logged(self, caplog):
        # log 只有一行「輪詢回應狀態: success」的話，查不出 GitHub 回了什麼。只記欄位名：值可能是憑證之類
        mock_response = MagicMock()
        mock_response.status_code = 200
        mock_response.json.return_value = {"token_type": "bearer", "scope": "public_repo"}

        with patch.dict(os.environ, {"GITHUB_CLIENT_ID": "test-id"}):
            with patch('httpx.AsyncClient') as mock_client_class:
                mock_client = AsyncMock()
                mock_client.post.return_value = mock_response
                mock_client_class.return_value.__aenter__.return_value = mock_client

                with caplog.at_level(logging.ERROR, logger="services.github_auth"):
                    result = await GitHubAuthService().poll_for_token("device_code")

        assert result == {"status": "error", "error": "No access token in response"}
        errors = [r.getMessage() for r in caplog.records if r.levelno >= logging.ERROR]
        assert len(errors) == 1, errors
        assert "scope" in errors[0]
        assert "token_type" in errors[0]
        assert "bearer" not in errors[0]
        assert "public_repo" not in errors[0]

    @pytest.mark.asyncio
    async def test_success_saves_token(self, forget_rate_limit):
        """驗證成功時存下 token。"""
        mock_token_response = MagicMock()
        mock_token_response.status_code = 200
        mock_token_response.json.return_value = {"access_token": "ghp_token123"}

        mock_user_response = MagicMock()
        mock_user_response.status_code = 200
        mock_user_response.json.return_value = {"login": "testuser"}

        with patch.dict(os.environ, {"GITHUB_CLIENT_ID": "test-id"}):
            with patch('httpx.AsyncClient') as mock_client_class:
                mock_client = AsyncMock()
                mock_client.post.return_value = mock_token_response
                mock_client.get.return_value = mock_user_response
                mock_client_class.return_value.__aenter__.return_value = mock_client

                with patch('services.github_auth.set_setting') as mock_set, \
                     patch('services.github_auth.delete_setting'), \
                     patch('services.github_auth.resolve_github_token', return_value="ghp_token123"), \
                     patch('services.github_auth.refresh_github_token'):

                    service = GitHubAuthService()
                    result = await service.poll_for_token("device_code")

                    assert result["status"] == "success"
                    assert result["username"] == "testuser"
                    assert mock_set.call_count == 2
                    mock_set.assert_any_call(AppSettingKey.GITHUB_TOKEN, "ghp_token123")
                    mock_set.assert_any_call(AppSettingKey.GITHUB_USERNAME, "testuser")
                    forget_rate_limit.assert_called_once_with()

    @staticmethod
    async def _connect_logs(caplog, user_status: int) -> list[str]:
        token_response = MagicMock(status_code=200)
        token_response.json.return_value = {"access_token": "ghp_token123"}
        user_response = MagicMock(status_code=user_status)
        user_response.json.return_value = {"login": "octo-cat"}

        with patch.dict(os.environ, {"GITHUB_CLIENT_ID": "test-id"}), \
             patch('httpx.AsyncClient') as mock_client_class, \
             patch('services.github_auth.set_setting'), \
             patch('services.github_auth.delete_setting'), \
             patch('services.github_auth.refresh_github_token'):
            mock_client = AsyncMock()
            mock_client.post.return_value = token_response
            mock_client.get.return_value = user_response
            mock_client_class.return_value.__aenter__.return_value = mock_client
            with caplog.at_level(logging.INFO, logger="services.github_auth"):
                result = await GitHubAuthService().poll_for_token("device_code")

        assert result["status"] == "success"
        return [r.getMessage() for r in caplog.records if r.name == "services.github_auth"]

    @pytest.mark.asyncio
    async def test_the_connected_log_line_does_not_name_the_account(self, caplog):
        # 使用者會把匯出的日誌貼給別人看
        messages = await self._connect_logs(caplog, 200)
        assert "[GitHub 驗證] GitHub 已成功連結" in messages
        assert not any("octo-cat" in m for m in messages), messages

    @pytest.mark.asyncio
    async def test_the_connected_log_line_says_when_the_account_name_was_not_fetched(self, caplog):
        messages = await self._connect_logs(caplog, 502)
        assert "[GitHub 驗證] GitHub 已成功連結，但沒取得帳號名稱" in messages


class TestGetUsername:
    """_get_username 靜態方法的測試。"""

    @pytest.mark.asyncio
    async def test_returns_username_on_success(self):
        """請求成功時回傳使用者名稱。"""
        mock_response = MagicMock()
        mock_response.status_code = 200
        mock_response.json.return_value = {"login": "testuser"}

        with patch('httpx.AsyncClient') as mock_client_class:
            mock_client = AsyncMock()
            mock_client.get.return_value = mock_response
            mock_client_class.return_value.__aenter__.return_value = mock_client

            result = await GitHubAuthService._get_username("token")

            assert result == "testuser"
            # 名稱只是顯示用的，不能為了它等到前端先放棄（連結與檢查連結狀態的請求前端都只等 30 秒）
            assert mock_client_class.call_args.kwargs["timeout"] == GITHUB_STATUS_CHECK_TIMEOUT_SECONDS

    @pytest.mark.asyncio
    async def test_returns_none_on_failure(self):
        """GitHub 回 200 以外的狀態（這裡用 401）時回傳 None。"""
        mock_response = MagicMock()
        mock_response.status_code = 401

        with patch('httpx.AsyncClient') as mock_client_class:
            mock_client = AsyncMock()
            mock_client.get.return_value = mock_response
            mock_client_class.return_value.__aenter__.return_value = mock_client

            result = await GitHubAuthService._get_username("invalid_token")

            assert result is None


class TestGetConnectionStatus:
    """get_connection_status 靜態方法的測試。"""

    @pytest.mark.asyncio
    async def test_returns_disconnected_without_token(self):
        """沒有任何 token 時回傳未連結。"""
        with patch('services.github_auth.resolve_github_token', return_value=None), \
             patch('services.github_auth.get_setting', return_value=None):
            result = await GitHubAuthService.get_connection_status()

            assert isinstance(result, ConnectionStatus)
            assert result.connected is False

    @pytest.mark.asyncio
    async def test_returns_connected_with_valid_token(self):
        """token 有效時回傳已連結。"""
        mock_response = MagicMock()
        mock_response.status_code = 200
        mock_response.json.return_value = {
            "resources": {
                "core": {"remaining": 4500, "limit": 5000}
            }
        }

        with patch('services.github_auth.resolve_github_token', return_value="valid_token"), \
             patch('services.github_auth.get_setting') as mock_get:
            mock_get.side_effect = lambda key: {
                "github_token": "valid_token",
                "github_username": "testuser",
            }.get(key.value if hasattr(key, 'value') else key)

            with patch('httpx.AsyncClient') as mock_client_class:
                mock_client = AsyncMock()
                mock_client.get.return_value = mock_response
                mock_client_class.return_value.__aenter__.return_value = mock_client

                result = await GitHubAuthService.get_connection_status()

                assert result.connected is True
                assert result.rate_limit_remaining == 4500
                assert result.rate_limit_total == 5000

    @pytest.mark.asyncio
    async def test_a_valid_token_lets_the_background_send_again(self):
        """GitHub 之前回過 401 的 token，檢查連結狀態時確認又能用了：背景的定時更新與抓新版本恢復送出"""
        service = GitHubService(token="valid_token")
        await service._note_token_answer(httpx.Response(401, request=httpx.Request(
            "GET", "https://api.github.com/user", headers=build_github_headers("valid_token"))))
        assert service.token_rejected is True
        github_says = MagicMock(status_code=200)
        github_says.json.return_value = {"resources": {"core": {"remaining": 4500, "limit": 5000}}}

        with patch("services.github._default_service", service), \
             patch("services.github_auth.resolve_github_token", return_value="valid_token"), \
             patch("services.github_auth.get_setting", return_value="testuser"), \
             patch("httpx.AsyncClient") as mock_client_class:
            mock_client = AsyncMock()
            mock_client.get.return_value = github_says
            mock_client_class.return_value.__aenter__.return_value = mock_client
            result = await GitHubAuthService.get_connection_status()

        assert result.connected is True
        assert service.token_rejected is False

    @pytest.mark.asyncio
    @pytest.mark.parametrize("status", [401, 403])
    async def test_a_token_still_refused_stays_rejected(self, status):
        """只設在環境變數的 token 被撤銷了：檢查連結狀態時清不掉它，也不能把背景的記號清掉"""
        service = GitHubService(token="env_token")
        await service._note_token_answer(httpx.Response(401, request=httpx.Request(
            "GET", "https://api.github.com/user", headers=build_github_headers("env_token"))))
        github_says = MagicMock(status_code=status)

        with patch("services.github._default_service", service), \
             patch("services.github.resolve_github_token", return_value="env_token"), \
             patch("services.github_auth.resolve_github_token", return_value="env_token"), \
             patch("services.github_auth.get_setting", return_value=None), \
             patch("services.github_auth.delete_setting"), \
             patch("httpx.AsyncClient") as mock_client_class:
            mock_client = AsyncMock()
            mock_client.get.return_value = github_says
            mock_client_class.return_value.__aenter__.return_value = mock_client
            try:
                await GitHubAuthService.get_connection_status()
            except GitHubAPIError:
                pass

        assert service.token_rejected is True

    @pytest.mark.asyncio
    async def test_env_only_token_reports_connected_and_backfills_username(self):
        """只在環境變數設 token（沒跑過 Device Flow）時也算已連結，並補抓 username。

        get_connection_status 只查 Keyring/DB 的話，API 打得通、啟動日誌也說「GitHub token 已設定」，設定頁卻顯示未連結。
        不 mock resolve_github_token：Keyring/DB 沒有時退到環境變數的那一段要真的跑。
        """
        rate_response = MagicMock()
        rate_response.status_code = 200
        rate_response.json.return_value = {"resources": {"core": {"remaining": 4500, "limit": 5000}}}

        with patch('services.settings.get_setting', return_value=None), \
             patch('services.github_auth.get_setting', return_value=None), \
             patch.dict(os.environ, {"GITHUB_TOKEN": "env_token"}), \
             patch('services.github_auth.set_setting') as mock_set, \
             patch('services.github_auth.httpx.AsyncClient') as mock_client_class, \
             patch.object(GitHubAuthService, '_get_username', new=AsyncMock(return_value="enviro-user")):
            mock_client = AsyncMock()
            mock_client.get.return_value = rate_response
            mock_client_class.return_value.__aenter__.return_value = mock_client

            result = await GitHubAuthService.get_connection_status()

            assert result.connected is True, "env token 必須算已連結"
            assert result.username == "enviro-user"
            mock_set.assert_called_once()

    @pytest.mark.asyncio
    async def test_backfills_username_for_db_token_without_username(self):
        """連結時沒抓到帳號名稱的話，只會存下 token：檢查連結狀態時要補抓一次並存起來。"""
        rate_response = MagicMock()
        rate_response.status_code = 200
        rate_response.json.return_value = {"resources": {"core": {"remaining": 4500, "limit": 5000}}}

        with patch('services.github_auth.resolve_github_token', return_value="db_token"), \
             patch('services.github_auth.get_setting', return_value=None), \
             patch('services.github_auth.set_setting') as mock_set, \
             patch('services.github_auth.httpx.AsyncClient') as mock_client_class, \
             patch.object(GitHubAuthService, '_get_username', new=AsyncMock(return_value="dbuser")):
            mock_client = AsyncMock()
            mock_client.get.return_value = rate_response
            mock_client_class.return_value.__aenter__.return_value = mock_client

            result = await GitHubAuthService.get_connection_status()

            assert result.connected is True
            assert result.username == "dbuser"
            mock_set.assert_called_once()

    @pytest.mark.asyncio
    async def test_username_backfill_failure_is_fail_open(self):
        """username 是顯示性欄位：補抓失敗不得影響連結狀態。"""
        rate_response = MagicMock()
        rate_response.status_code = 200
        rate_response.json.return_value = {"resources": {"core": {"remaining": 4500, "limit": 5000}}}

        with patch('services.github_auth.resolve_github_token', return_value="valid_token"), \
             patch('services.github_auth.get_setting') as mock_get, \
             patch('services.github_auth.httpx.AsyncClient') as mock_client_class, \
             patch.object(GitHubAuthService, '_get_username',
                          new=AsyncMock(side_effect=RuntimeError("boom"))):
            mock_get.side_effect = lambda key: {
                "github_token": "valid_token",
                "github_username": None,
            }.get(key.value if hasattr(key, 'value') else key)
            mock_client = AsyncMock()
            mock_client.get.return_value = rate_response
            mock_client_class.return_value.__aenter__.return_value = mock_client

            result = await GitHubAuthService.get_connection_status()

            assert result.connected is True
            assert result.username is None

    @pytest.mark.asyncio
    async def test_handles_401_invalid_token(self, forget_rate_limit):
        """遇到 401（token 無效）時清掉存著的帳號資料。"""
        mock_response = MagicMock()
        mock_response.status_code = 401

        with patch('services.github_auth.resolve_github_token', return_value="invalid_token"), \
             patch('services.github_auth.get_setting', return_value="invalid_token"):
            with patch('services.github_auth.delete_setting') as mock_delete, \
                 patch('services.github_auth.refresh_github_token'):
                with patch('httpx.AsyncClient') as mock_client_class:
                    mock_client = AsyncMock()
                    mock_client.get.return_value = mock_response
                    mock_client_class.return_value.__aenter__.return_value = mock_client

                    result = await GitHubAuthService.get_connection_status()

                    assert result.connected is False
                    assert result.error is not None
                    assert "expired" in result.error.lower() or "revoked" in result.error.lower()
                    assert {c.args[0] for c in mock_delete.call_args_list} == {
                        AppSettingKey.GITHUB_TOKEN, AppSettingKey.GITHUB_USERNAME, AppSettingKey.LAST_STAR_SYNC_AT,
                        AppSettingKey.STAR_SYNC_OUTCOME, AppSettingKey.STAR_SYNC_BASELINE_ACCOUNT,
                    }
                    forget_rate_limit.assert_called_once_with()

    @pytest.mark.asyncio
    async def test_a_refused_token_that_cannot_be_deleted_clears_nothing(self, forget_rate_limit):
        """GitHub 回 401、存著的就是它，但 Keyring 裡刪不掉（被拒絕、鎖著）：往上丟（main.py 回 503），同步紀錄與 username
        都不清、service 也不換。清了同步紀錄的話，之後讀不到的期間要寫 GitHub 的操作會當成沒連結、只改本機"""
        deleted: list[str] = []

        def delete(key, db=None):
            if key == AppSettingKey.GITHUB_TOKEN:
                raise TokenDeleteError("keychain refused")
            deleted.append(key)
            return True

        with patch('services.github_auth.resolve_github_token', return_value="ghp_old"), \
             patch('services.github_auth.get_setting', return_value="ghp_old"), \
             patch('services.github_auth.delete_setting', side_effect=delete), \
             patch('services.github_auth.refresh_github_token') as refresh, \
             patch('httpx.AsyncClient') as mock_client_class:
            mock_client = AsyncMock()
            mock_client.get.return_value = MagicMock(status_code=401)
            mock_client_class.return_value.__aenter__.return_value = mock_client

            with pytest.raises(TokenDeleteError):
                await GitHubAuthService.get_connection_status()

        assert deleted == []
        refresh.assert_not_called()
        forget_rate_limit.assert_not_called()

    @pytest.mark.asyncio
    async def test_a_refused_token_that_was_deleted_reads_as_disconnected_even_if_clearing_the_records_fails(
            self, caplog, forget_rate_limit):
        """GitHub 回 401、存著的 token 已經刪掉，之後清紀錄時資料庫出錯：照樣回未連結，service 也換掉 token。
        不換的話它一直帶著被拒的 token：之後檢查連結狀態時讀到沒有 token 就回未連結，不會再換（note_github_token_readable
        只在讀不到時換）。記一行 warning，只有例外的型別與訊息"""
        from sqlalchemy.exc import OperationalError

        def delete(key, db=None):
            if key == AppSettingKey.STAR_SYNC_BASELINE_ACCOUNT:
                raise OperationalError("DELETE", {}, Exception("database is locked"))
            return True

        with patch('services.github_auth.resolve_github_token', return_value="ghp_old"), \
             patch('services.github_auth.get_setting', return_value="ghp_old"), \
             patch('services.github_auth.delete_setting', side_effect=delete), \
             patch('services.github_auth.refresh_github_token') as refresh, \
             patch('httpx.AsyncClient') as mock_client_class, \
             caplog.at_level(logging.WARNING, logger="services.github_auth"):
            mock_client = AsyncMock()
            mock_client.get.return_value = MagicMock(status_code=401)
            mock_client_class.return_value.__aenter__.return_value = mock_client

            result = await GitHubAuthService.get_connection_status()

        assert result.connected is False
        refresh.assert_called_once_with()
        _assert_one_records_warning(caplog)
        # 清同步紀錄失敗不影響清記下的限流：token 已經換了
        forget_rate_limit.assert_called_once_with()

    @pytest.mark.asyncio
    async def test_a_refused_token_while_the_keyring_is_unreadable_clears_nothing(self, forget_rate_limit):
        """鑰匙圈讀不到時用的是環境變數的 token。它被拒（401）時分不出鑰匙圈裡有沒有存著另一個：
        username 與同步紀錄可能是鑰匙圈那個帳號的，不能當成只靠環境變數而清掉。往上丟，由 main.py 回 503"""
        mock_response = MagicMock()
        mock_response.status_code = 401

        with patch('services.github_auth.resolve_github_token', return_value="env_token"), \
             patch('services.github_auth.get_setting', side_effect=TokenUnreadableError("keyring locked")), \
             patch('services.github_auth.delete_setting') as mock_delete, \
             patch('services.github_auth.refresh_github_token'), \
             patch('httpx.AsyncClient') as mock_client_class:
            mock_client = AsyncMock()
            mock_client.get.return_value = mock_response
            mock_client_class.return_value.__aenter__.return_value = mock_client

            with pytest.raises(TokenUnreadableError):
                await GitHubAuthService.get_connection_status()

            mock_delete.assert_not_called()
            forget_rate_limit.assert_not_called()

    @pytest.mark.asyncio
    async def test_reading_the_keyring_updates_the_service_before_asking_github(self):
        """讀得到 Keyring 就讓之前讀不到的 service 換上：GitHub 確認不了（逾時、502）時也一樣，
        不然要等下一次檢查拿到 200 才恢復"""
        with patch('services.github_auth.resolve_github_token', return_value="kc-token"), \
             patch('services.github_auth.note_github_token_readable') as note, \
             patch('httpx.AsyncClient') as mock_client_class:
            mock_client = AsyncMock()
            mock_client.get.side_effect = httpx.TimeoutException("Timeout")
            mock_client_class.return_value.__aenter__.return_value = mock_client

            with pytest.raises(httpx.TimeoutException):
                await GitHubAuthService.get_connection_status()

            note.assert_called_once_with("kc-token")

    @pytest.mark.asyncio
    async def test_a_readable_keyring_without_a_token_updates_the_service_too(self):
        """讀得到、裡面沒有 token：是沒連結，不是讀不到"""
        with patch('services.github_auth.resolve_github_token', return_value=None), \
             patch('services.github_auth.note_github_token_readable') as note:
            result = await GitHubAuthService.get_connection_status()

        assert result.connected is False
        note.assert_called_once_with(None)

    @pytest.mark.asyncio
    async def test_an_unreadable_keyring_does_not_update_the_service(self):
        with patch('services.github_auth.resolve_github_token', side_effect=TokenUnreadableError("keyring locked")), \
             patch('services.github_auth.note_github_token_readable') as note, \
             pytest.raises(TokenUnreadableError):
            await GitHubAuthService.get_connection_status()

        note.assert_not_called()

    @pytest.mark.asyncio
    async def test_timeout_is_not_reported_as_disconnected(self):
        """逾時是確認不了、不是未連結：往上丟，由 main.py 的 handler 回 502（見 test_github_auth_router）。
        token 不能被清掉。"""
        with patch('services.github_auth.resolve_github_token', return_value="token"), \
             patch('services.github_auth.delete_setting') as mock_delete, \
             patch('httpx.AsyncClient') as mock_client_class:
            mock_client = AsyncMock()
            mock_client.get.side_effect = httpx.TimeoutException("Timeout")
            mock_client_class.return_value.__aenter__.return_value = mock_client

            with pytest.raises(httpx.TimeoutException):
                await GitHubAuthService.get_connection_status()

            mock_delete.assert_not_called()

    @pytest.mark.asyncio
    async def test_unexpected_status_is_an_upstream_failure(self):
        mock_response = MagicMock()
        mock_response.status_code = 503

        with patch('services.github_auth.resolve_github_token', return_value="token"), \
             patch('services.github_auth.delete_setting') as mock_delete, \
             patch('httpx.AsyncClient') as mock_client_class:
            mock_client = AsyncMock()
            mock_client.get.return_value = mock_response
            mock_client_class.return_value.__aenter__.return_value = mock_client

            with pytest.raises(GitHubAPIError) as excinfo:
                await GitHubAuthService.get_connection_status()

            assert excinfo.value.status_code == 503
            mock_delete.assert_not_called()


class TestDisconnect:
    """disconnect 靜態方法的測試。"""

    def test_removes_credentials(self, forget_rate_limit):
        """刪掉存著的憑證。"""
        with patch('services.github_auth.delete_setting') as mock_delete, \
             patch('services.github_auth.refresh_github_token'):
            mock_delete.return_value = True

            result = GitHubAuthService.disconnect()

            assert result is True
            assert {c.args[0] for c in mock_delete.call_args_list} == {
                AppSettingKey.GITHUB_TOKEN, AppSettingKey.GITHUB_USERNAME, AppSettingKey.LAST_STAR_SYNC_AT,
                        AppSettingKey.STAR_SYNC_OUTCOME, AppSettingKey.STAR_SYNC_BASELINE_ACCOUNT,
            }
            forget_rate_limit.assert_called_once_with()

    def test_returns_false_when_no_credentials(self, forget_rate_limit):
        """本來就沒有憑證時回傳 False。"""
        with patch('services.github_auth.delete_setting', return_value=False) as mock_delete, \
             patch('services.github_auth.refresh_github_token'):

            result = GitHubAuthService.disconnect()

            assert result is False
            assert {c.args[0] for c in mock_delete.call_args_list} == {
                AppSettingKey.GITHUB_TOKEN, AppSettingKey.GITHUB_USERNAME, AppSettingKey.LAST_STAR_SYNC_AT,
                        AppSettingKey.STAR_SYNC_OUTCOME, AppSettingKey.STAR_SYNC_BASELINE_ACCOUNT,
            }
            # 沒有存著的 token：用的憑證（環境變數的，或本來就沒有）沒換，額度也沒換
            forget_rate_limit.assert_not_called()


    def test_a_token_left_in_the_keyring_clears_nothing(self, forget_rate_limit):
        """Keyring 裡的 token 刪不掉、或確認不了刪掉沒有：同步紀錄與 username 都留著，service 也不換 token。
        清掉的話，讀不到的期間要寫 GitHub 的操作會當成沒連結、只改本機，之後讀得到時同步把它們復原；
        token 讀得到時 refresh 又把它讀回來，卡片說未連結、app 卻還用它"""
        deleted: list[str] = []

        def delete(key, db=None):
            if key == AppSettingKey.GITHUB_TOKEN:
                raise TokenDeleteError("keychain refused")
            deleted.append(key)
            return True

        with patch('services.github_auth.delete_setting', side_effect=delete), \
             patch('services.github_auth.refresh_github_token') as refresh, \
             pytest.raises(TokenDeleteError):
            GitHubAuthService.disconnect()

        assert deleted == []
        refresh.assert_not_called()
        forget_rate_limit.assert_not_called()

    def test_disconnecting_succeeds_even_if_clearing_the_records_fails(self, caplog, forget_rate_limit):
        """token 已經刪掉、之後清紀錄時資料庫出錯：已經斷開了，照樣回成功（回失敗的話說沒有中斷，跟實際矛盾）。
        service 也換掉 token，不然 app 繼續用已經刪掉的 token。記一行 warning，只有例外的型別與訊息"""
        from sqlalchemy.exc import OperationalError

        def delete(key, db=None):
            if key == AppSettingKey.STAR_SYNC_BASELINE_ACCOUNT:
                raise OperationalError("DELETE", {}, Exception("database is locked"))
            return True

        with patch('services.github_auth.delete_setting', side_effect=delete), \
             patch('services.github_auth.refresh_github_token') as refresh, \
             caplog.at_level(logging.WARNING, logger="services.github_auth"):
            result = GitHubAuthService.disconnect()

        assert result is True
        refresh.assert_called_once_with()
        _assert_one_records_warning(caplog)
        forget_rate_limit.assert_called_once_with()


def _assert_one_records_warning(caplog) -> None:
    """清紀錄失敗時記的那一行：例外的型別與訊息都在，不帶 traceback"""
    warnings = [r for r in caplog.records if r.name == "services.github_auth" and r.levelno == logging.WARNING]
    assert len(warnings) == 1, [r.getMessage() for r in warnings]
    message = warnings[0].getMessage()
    assert "OperationalError" in message
    assert "database is locked" in message
    assert warnings[0].exc_info is None


class _DictKeyring:
    """記憶體裡的 keyring，不碰真的 Keychain：刪掉之後就讀不到"""

    def __init__(self, token: str | None = None):
        self.store = {AppSettingKey.GITHUB_TOKEN.value: token} if token else {}

    def get_password(self, _service, key):
        return self.store.get(key)

    def set_password(self, _service, key, value):
        self.store[key] = value

    def delete_password(self, _service, key):
        del self.store[key]


@pytest.fixture
def real_settings(monkeypatch, test_session_local):
    """services.settings 讀寫測試資料庫與記憶體裡的 keyring，環境變數沒有 token：走真的 set_setting、get_setting、
    delete_setting 與 refresh_github_token。回傳那個 keyring"""
    import services.settings as settings_module

    keyring = _DictKeyring()
    monkeypatch.delenv("GITHUB_TOKEN", raising=False)
    monkeypatch.setattr(settings_module, "keyring", keyring)
    monkeypatch.setattr(settings_module, "SessionLocal", test_session_local)
    return keyring


@contextmanager
def _database_refusing(engine, *verbs: str) -> Generator[None, None, None]:
    """區塊內測試資料庫不收這幾種敘述（例如 "DELETE"），像鎖住超過等待時間"""
    def refuse(_conn, _cursor, statement, *_args) -> None:
        if statement.lstrip().upper().startswith(verbs):
            raise OperationalError(statement, {}, Exception("database is locked"))

    event.listen(engine, "before_cursor_execute", refuse)
    try:
        yield
    finally:
        event.remove(engine, "before_cursor_execute", refuse)


class TestADatabaseCopyThatCannotBeDeleted:
    """Keyring 裡是重新連結過的 token，資料庫還留著 Keyring 之前的舊版存的那一個（可能是別的帳號的），而且刪不掉：
    中斷連結與清掉被拒的 token 都沒有做成，Keyring 裡的與 service 用的都不變。先刪 Keyring 的話，接著讀 token 會把
    資料庫那一個搬回 Keyring，app 改用舊的帳號寫 GitHub，設定卡卻顯示新帳號的名稱"""

    @pytest.fixture(autouse=True)
    def _linked_again_with_the_old_token_left(self, monkeypatch, real_settings, test_db):
        import services.github as github_module

        self.keyring = real_settings
        self.keyring.store[AppSettingKey.GITHUB_TOKEN.value] = "ghp_new"
        self.service = GitHubService(token="ghp_new")
        monkeypatch.setattr(github_module, "_default_service", self.service)
        test_db.add(AppSetting(key=AppSettingKey.GITHUB_TOKEN, value="ghp_old"))
        test_db.commit()

    def _assert_still_the_new_account(self) -> None:
        assert self.keyring.store == {AppSettingKey.GITHUB_TOKEN: "ghp_new"}
        assert self.service.token == "ghp_new"
        assert resolve_github_token() == "ghp_new"

    def test_disconnecting(self, test_engine):
        with _database_refusing(test_engine, "DELETE"), pytest.raises(OperationalError):
            GitHubAuthService.disconnect()

        self._assert_still_the_new_account()

        # 資料庫好了再按一次就斷開，兩份都不在了
        assert GitHubAuthService.disconnect() is True
        assert self.keyring.store == {}
        assert self.service.token is None
        assert resolve_github_token() is None

    @pytest.mark.asyncio
    async def test_a_token_github_refused(self, test_engine):
        with patch('httpx.AsyncClient') as mock_client_class, _database_refusing(test_engine, "DELETE"):
            mock_client = AsyncMock()
            mock_client.get.return_value = MagicMock(status_code=401)
            mock_client_class.return_value.__aenter__.return_value = mock_client

            with pytest.raises(OperationalError):
                await GitHubAuthService.get_connection_status()

        self._assert_still_the_new_account()


class TestOnceTheTokenIsStoredTheConnectionStands:
    """GitHub 的授權碼只能換一次 token：換到、存好之後，問不到帳號名稱或名稱存不進資料庫都算連結成功，app 也用上新的
    token。當成失敗的話使用者要重新授權一次，問名稱時斷線的那種連 token 都丟了"""

    @pytest.fixture(autouse=True)
    def _nothing_connected(self, monkeypatch, real_settings):
        import services.github as github_module

        self.keyring = real_settings
        self.service = GitHubService(token=None)
        monkeypatch.setattr(github_module, "_default_service", self.service)

    async def _authorize(self, user_answer) -> dict:
        """GitHub 給了 token，接著問帳號名稱時得到 user_answer（回應，或丟出的例外）"""
        token_response = MagicMock(status_code=200)
        token_response.json.return_value = {"access_token": "ghp_new"}
        self.service_token_when_asked = "沒有問"

        def answer(*_args, **_kwargs):
            self.service_token_when_asked = self.service.token
            if isinstance(user_answer, Exception):
                raise user_answer
            return user_answer

        with patch('httpx.AsyncClient') as mock_client_class:
            mock_client = AsyncMock()
            mock_client.post.return_value = token_response
            mock_client.get.side_effect = answer
            mock_client_class.return_value.__aenter__.return_value = mock_client
            return await GitHubAuthService().poll_for_token("device_code")

    @staticmethod
    def _named(login: str) -> MagicMock:
        answer = MagicMock(status_code=200)
        answer.json.return_value = {"login": login}
        return answer

    def _assert_connected(self) -> None:
        assert self.keyring.store == {AppSettingKey.GITHUB_TOKEN: "ghp_new"}
        assert self.service.token == "ghp_new"

    @pytest.mark.asyncio
    async def test_the_account_name_is_stored(self):
        result = await self._authorize(self._named("new-account"))

        assert result == {"status": "success", "username": "new-account"}
        self._assert_connected()
        assert get_setting(AppSettingKey.GITHUB_USERNAME) == "new-account"
        # 等名稱的期間（GitHub 沒回應時十幾秒）app 已經用新的 token
        assert self.service_token_when_asked == "ghp_new"

    @pytest.mark.asyncio
    async def test_a_keyring_that_locks_right_after_storing(self, monkeypatch, test_db):
        """存好 token 之後 Keyring 就鎖上：名稱照樣要存。要寫 GitHub 的操作靠它知道帳號還連著，鎖著時不做、解鎖後照常寫；
        不存的話當成沒連結、只改本機，解鎖之後也一樣"""
        from services.star_sync import ensure_github_writable

        locked = False

        def get_password(_service, key):
            if locked:
                raise KeyringLocked("locked")
            return self.keyring.store.get(key)

        def set_then_lock(_service, key, value):
            nonlocal locked
            self.keyring.store[key] = value
            locked = True

        monkeypatch.setattr(self.keyring, "get_password", get_password)
        monkeypatch.setattr(self.keyring, "set_password", set_then_lock)

        result = await self._authorize(self._named("new-account"))

        assert result == {"status": "success", "username": "new-account"}
        with pytest.raises(TokenUnreadableError):
            ensure_github_writable(self.service, test_db)

        locked = False
        ensure_github_writable(self.service, test_db)
        self._assert_connected()

    @pytest.mark.asyncio
    @pytest.mark.parametrize("user_answer", [
        pytest.param(httpx.ConnectError("offline"), id="offline"),
        pytest.param(httpx.ReadTimeout("slow"), id="no-answer"),
        pytest.param(MagicMock(status_code=502), id="github-error"),
    ])
    async def test_an_account_name_that_cannot_be_fetched(self, user_answer):
        """之前那個帳號的名稱也不能留著：配上新的 token，設定卡會顯示錯的帳號。沒有名稱時，檢查連結狀態會補抓"""
        set_setting(AppSettingKey.GITHUB_USERNAME, "old-account")

        result = await self._authorize(user_answer)

        assert result == {"status": "success", "username": None}
        self._assert_connected()
        assert get_setting(AppSettingKey.GITHUB_USERNAME) is None

    @pytest.mark.asyncio
    async def test_an_account_name_the_database_refuses(self, test_engine):
        with _database_refusing(test_engine, "INSERT", "UPDATE"):
            result = await self._authorize(self._named("new-account"))

        assert result == {"status": "success", "username": "new-account"}
        self._assert_connected()

    @pytest.mark.asyncio
    async def test_a_token_that_cannot_be_stored_is_not_connected(self, monkeypatch):
        """沒存進 Keyring 才是連結失敗：service 不能用上一個重開就不見的 token"""
        def refuse(*_args) -> None:
            raise KeyringLocked("locked")

        monkeypatch.setattr(self.keyring, "set_password", refuse)

        with pytest.raises(KeyringLocked):
            await self._authorize(self._named("new-account"))

        assert self.service.token is None
        assert get_setting(AppSettingKey.GITHUB_USERNAME) is None


class TestGetGitHubAuthService:
    """get_github_auth_service 函式的測試。"""

    @pytest.fixture(autouse=True)
    def reset_singleton(self):
        import services.github_auth as auth_module
        original = auth_module._auth_service
        auth_module._auth_service = None
        yield
        auth_module._auth_service = original

    def test_returns_singleton(self):
        """每次都回傳同一個實例。"""
        s1 = get_github_auth_service()
        s2 = get_github_auth_service()

        assert s1 is s2





class TestTokenChangesKeepTheGitHubService:
    """連結、斷開、token 失效時換 token，不換 GitHubService：進行中的批次還拿著原本那個，換掉的話新舊兩個
    各自排隊寫入、限流之後的暫停也跟著遺失，舊的 client 也沒人關"""

    @pytest.fixture(autouse=True)
    def _fresh_service(self):
        from services.github import reset_github_service

        reset_github_service()
        yield
        reset_github_service()

    @staticmethod
    def _service_with_a_write_pause(token: str | None):
        from services.github import get_github_service

        with patch("services.github.resolve_github_token", return_value=token):
            service = get_github_service()
        service._writes_paused_until = (float("inf"), float("inf"))
        return service

    @staticmethod
    def _current_service():
        from services.github import get_github_service

        return get_github_service()

    def test_disconnect_keeps_the_service_without_a_token(self):
        service = self._service_with_a_write_pause("ghp_old")

        with patch("services.github_auth.delete_setting", return_value=True), \
             patch("services.github.resolve_github_token", return_value=None):
            GitHubAuthService.disconnect()
            current = self._current_service()

        assert current is service
        assert service.token is None
        assert "Authorization" not in service.headers
        assert service._writes_paused_until == (float("inf"), float("inf"))

    @pytest.mark.asyncio
    async def test_connecting_keeps_the_service_with_the_new_token(self):
        service = self._service_with_a_write_pause(None)
        token_response = MagicMock(status_code=200)
        token_response.json.return_value = {"access_token": "ghp_new"}
        user_response = MagicMock(status_code=200)
        user_response.json.return_value = {"login": "someone"}

        with patch.dict(os.environ, {"GITHUB_CLIENT_ID": "test-id"}), \
             patch("httpx.AsyncClient") as client_class, \
             patch("services.github_auth.set_setting"), \
             patch("services.github_auth.delete_setting"), \
             patch("services.github.resolve_github_token", return_value="ghp_new"):
            client = AsyncMock()
            client.post.return_value = token_response
            client.get.return_value = user_response
            client_class.return_value.__aenter__.return_value = client
            result = await GitHubAuthService().poll_for_token("device_code")
            current = self._current_service()

        assert result["status"] == "success"
        assert current is service
        assert service.headers["Authorization"] == "Bearer ghp_new"
        assert service._writes_paused_until == (float("inf"), float("inf"))

    @pytest.mark.asyncio
    async def test_a_revoked_token_keeps_the_service_without_a_token(self):
        service = self._service_with_a_write_pause("ghp_revoked")
        revoked = MagicMock(status_code=401)

        with patch("services.github_auth.resolve_github_token", return_value="ghp_revoked"), \
             patch("services.github_auth.get_setting", return_value="ghp_revoked"), \
             patch("services.github_auth.delete_setting"), \
             patch("services.github.resolve_github_token", return_value=None), \
             patch("httpx.AsyncClient") as client_class:
            client = AsyncMock()
            client.get.return_value = revoked
            client_class.return_value.__aenter__.return_value = client
            status = await GitHubAuthService.get_connection_status()
            current = self._current_service()

        assert status.connected is False
        assert current is service
        assert service.token is None

    def test_a_fake_github_never_gets_the_token(self, monkeypatch):
        """改連 e2e 的假 GitHub 時不帶 token：換 token 也一樣"""
        import services.github as github_module

        service = self._service_with_a_write_pause(None)
        monkeypatch.setattr(github_module, "GITHUB_API_BASE", "http://127.0.0.1:9")
        with patch("services.github_auth.delete_setting", return_value=True), \
             patch("services.github.resolve_github_token", return_value="ghp_real"):
            GitHubAuthService.disconnect()

        assert service.token is None
        assert "Authorization" not in service.headers

    def test_a_late_disconnect_does_not_undo_a_new_connection(self):
        """斷開（threadpool）讀到「沒有 token」之後、換上之前，另一邊連結成功換上新 token：
        斷開不能在後面把它蓋回沒有 token（設定裡有新 token、service 卻不能寫，要等重開才恢復）"""
        import threading

        from services.github import refresh_github_token

        service = self._service_with_a_write_pause(None)
        connect_threads: list[threading.Thread] = []

        def resolve() -> str | None:
            if threading.current_thread().name == "disconnect":
                connect = threading.Thread(target=refresh_github_token, name="connect")
                connect_threads.append(connect)
                connect.start()
                # 換 token 是互斥的話，連結那邊要等斷開這邊做完才讀設定；不是的話它先把新 token 換上
                connect.join(timeout=0.5)
                return None
            return "ghp_new"

        with patch("services.github.resolve_github_token", side_effect=resolve):
            disconnect = threading.Thread(target=refresh_github_token, name="disconnect")
            disconnect.start()
            disconnect.join(timeout=5)
            for connect in connect_threads:
                connect.join(timeout=5)

        assert service.token == "ghp_new"


class TestRevokedTokenCleanupOnlyRemovesThatToken:
    """讀狀態時 GitHub 回 401 會清掉存的 token（不清的話每個請求都帶著它、全部 401，連匿名就能讀的也讀不到）。
    但從讀 token 到 GitHub 回應之間可能剛好連結了新帳號：只能清掉剛驗過的那一個，不能把新的也清掉"""

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        ("stored_when_401_arrives", "cleared", "forgets_the_rate_limit"),
        [
            # 清掉 token 也清同步紀錄與記下的限流（同斷開）：之後改用的 token（環境變數、或重新連結）可能是另一個帳號
            pytest.param("ghp_old", {AppSettingKey.GITHUB_TOKEN, AppSettingKey.GITHUB_USERNAME,
                                     AppSettingKey.LAST_STAR_SYNC_AT, AppSettingKey.STAR_SYNC_OUTCOME,
                                     AppSettingKey.STAR_SYNC_BASELINE_ACCOUNT}, True,
                         id="still-the-revoked-token"),
            pytest.param("ghp_new", set(), False, id="a-new-token-was-connected-meanwhile"),
            # 只靠環境變數的 token：沒有存的 token 可清，但快取的 username 是它的，換成別的帳號時不能還顯示舊的；
            # 下一個有效的 token 一定是換過的環境變數，可能是另一個帳號
            pytest.param(None, {AppSettingKey.GITHUB_USERNAME, AppSettingKey.LAST_STAR_SYNC_AT,
                                AppSettingKey.STAR_SYNC_OUTCOME, AppSettingKey.STAR_SYNC_BASELINE_ACCOUNT}, True,
                         id="token-only-in-the-environment"),
        ],
    )
    async def test_only_the_revoked_token_is_cleared(
            self, stored_when_401_arrives, cleared, forgets_the_rate_limit, forget_rate_limit):
        revoked = MagicMock(status_code=401)

        with patch("services.github_auth.resolve_github_token", return_value="ghp_old"), \
             patch("services.github_auth.get_setting", return_value=stored_when_401_arrives), \
             patch("services.github_auth.delete_setting") as delete_setting, \
             patch("services.github_auth.refresh_github_token"), \
             patch("httpx.AsyncClient") as client_class:
            client = AsyncMock()
            client.get.return_value = revoked
            client_class.return_value.__aenter__.return_value = client
            status = await GitHubAuthService.get_connection_status()

        assert status.connected is False
        assert {c.args[0] for c in delete_setting.call_args_list} == cleared
        assert forget_rate_limit.called is forgets_the_rate_limit


class TestUsernameBackfillOnlyForTheCurrentToken:
    @pytest.mark.asyncio
    @pytest.mark.parametrize("token_afterwards", ["ghp_new", None], ids=["another-account", "disconnected"])
    async def test_a_username_fetched_for_a_replaced_token_is_not_cached(self, token_afterwards):
        """補抓 username 等 GitHub 回應的期間連結了別的帳號、或中斷了連結：抓回來的是舊帳號的名字，不能寫進去
        （之後 username 有值就不再補抓，會一直顯示舊帳號）"""
        ok = MagicMock(status_code=200)
        ok.json.return_value = {"resources": {"core": {"remaining": 4500, "limit": 5000}}}
        current = {"token": "ghp_env"}

        async def fetch_username(_token: str) -> str:
            current["token"] = token_afterwards  # 這時連結或中斷完成，現在用的 token 換了
            return "old-account"

        with patch("services.github_auth.resolve_github_token", side_effect=lambda: current["token"]), \
             patch("services.github_auth.get_setting", return_value=None), \
             patch("services.github_auth.set_setting") as set_setting, \
             patch.object(GitHubAuthService, "_get_username", new=fetch_username), \
             patch("httpx.AsyncClient") as client_class:
            client = AsyncMock()
            client.get.return_value = ok
            client_class.return_value.__aenter__.return_value = client
            await GitHubAuthService.get_connection_status()

        set_setting.assert_not_called()
