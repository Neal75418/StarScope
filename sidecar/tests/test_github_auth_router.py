"""
GitHub 驗證 router 端點的測試。
"""

import asyncio
from unittest.mock import patch, AsyncMock, MagicMock
from dataclasses import dataclass
from typing import Optional

import httpx
import pytest

from services.settings import TokenUnreadableError


@dataclass
class MockDeviceCodeResponse:
    device_code: str = "dc_test123"
    user_code: str = "ABCD-1234"
    verification_uri: str = "https://github.com/login/device"
    expires_in: int = 900
    interval: int = 5


@dataclass
class MockConnectionStatus:
    connected: bool = True
    username: Optional[str] = "testuser"
    rate_limit_remaining: Optional[int] = 4900
    rate_limit_total: Optional[int] = 5000
    rate_limit_reset: Optional[int] = 1700000000
    error: Optional[str] = None


class TestDeviceFlow:
    """/api/github-auth/device-code 端點的測試。"""

    def test_initiate_device_flow_success(self, client):
        """成功啟動 device flow。"""
        with patch("routers.github_auth.get_github_auth_service") as mock_get:
            mock_service = AsyncMock()
            mock_service.initiate_device_flow.return_value = MockDeviceCodeResponse()
            mock_get.return_value = mock_service

            response = client.post("/api/github-auth/device-code")

        assert response.status_code == 200
        data = response.json()
        assert data["success"] is True
        assert data["data"]["device_code"] == "dc_test123"
        assert data["data"]["user_code"] == "ABCD-1234"
        assert data["data"]["verification_uri"] == "https://github.com/login/device"
        assert data["data"]["expires_in"] == 900
        assert data["data"]["interval"] == 5

    @pytest.mark.parametrize(
        ("status", "body"),
        [
            pytest.param(401, {"error": "Unauthorized"}, id="回 401"),
            pytest.param(200, {"error": "some_error"}, id="回 200 但帶 error"),
        ],
    )
    def test_github_failing_to_start_is_an_upstream_error_without_a_code(self, client, status, body):
        # 真的 service、假的 GitHub。502 讓前端說是 GitHub 那端（400／500 的話，前端只能說請再試一次）；
        # 這時使用者還沒授權，不能帶 GITHUB_AUTH_FAILED（前端會說授權失效、要重新連結）
        github_says = MagicMock(status_code=status, text="")
        github_says.json.return_value = body
        with patch("services.github_auth.httpx.AsyncClient") as mock_client_class:
            mock_client = AsyncMock()
            mock_client.post.return_value = github_says
            mock_client_class.return_value.__aenter__.return_value = mock_client

            response = client.post("/api/github-auth/device-code")

        assert response.status_code == 502
        assert "code" not in response.json()

    @pytest.mark.parametrize(
        "no_answer",
        [httpx.ConnectTimeout("timed out"), httpx.ReadTimeout("timed out")],
        ids=["連不上", "連上了不回"],
    )
    def test_github_not_answering_is_an_upstream_error_without_a_code(self, client, no_answer):
        # 後端在前端逾時之前放棄（見 test_device_code_timeout_within_the_frontend_timeout），這個 502 才到得了畫面
        with patch("services.github_auth.httpx.AsyncClient") as mock_client_class:
            mock_client = AsyncMock()
            mock_client.post.side_effect = no_answer
            mock_client_class.return_value.__aenter__.return_value = mock_client

            response = client.post("/api/github-auth/device-code")

        assert response.status_code == 502
        assert "code" not in response.json()

    def test_github_answering_too_slowly_is_an_upstream_error_without_a_code(self, client):
        # 回應一點一點來時，httpx 每一次讀取都沒超過它的逾時、整個請求卻可以拖很久：期限要套在整個請求上
        async def answers_after_the_deadline(*_args, **_kwargs):
            await asyncio.sleep(2)
            github_says = MagicMock(status_code=200, text="")
            github_says.json.return_value = {
                "device_code": "dc", "user_code": "ABCD-1234",
                "verification_uri": "https://github.com/login/device", "expires_in": 900, "interval": 5,
            }
            return github_says

        with patch("services.github_auth._DEVICE_CODE_DEADLINE_SECONDS", 0.05), \
             patch("services.github_auth.httpx.AsyncClient") as mock_client_class:
            mock_client = AsyncMock()
            mock_client.post.side_effect = answers_after_the_deadline
            mock_client_class.return_value.__aenter__.return_value = mock_client

            response = client.post("/api/github-auth/device-code")

        assert response.status_code == 502
        assert "code" not in response.json()

    def test_a_computer_with_no_credential_store_is_told_before_asking_github(self, client, no_credential_store):
        """token 沒有地方存：到授權完才說的話，GitHub 上已經多了一個授權，拿到的 token 卻丟掉了；畫面也只能說網路錯誤、授權失敗"""
        with patch("services.github_auth.httpx.AsyncClient") as asking_github:
            response = client.post("/api/github-auth/device-code")

        assert response.status_code == 503
        assert response.json()["code"] == "TOKEN_STORE_MISSING"
        asking_github.assert_not_called()


class TestPollAuthorization:
    """/api/github-auth/poll 端點的測試。"""

    def test_poll_pending(self, client):
        """授權還在等待中時輪詢。"""
        with patch("routers.github_auth.get_github_auth_service") as mock_get:
            mock_service = AsyncMock()
            mock_service.poll_for_token.return_value = {"status": "pending"}
            mock_get.return_value = mock_service

            response = client.post("/api/github-auth/poll", json={
                "device_code": "dc_test123"
            })

        assert response.status_code == 200
        data = response.json()
        assert data["data"]["status"] == "pending"
        assert data["data"]["username"] is None

    def test_poll_success(self, client):
        """授權成功時輪詢。"""
        with patch("routers.github_auth.get_github_auth_service") as mock_get:
            mock_service = AsyncMock()
            mock_service.poll_for_token.return_value = {
                "status": "success",
                "username": "testuser",
            }
            mock_get.return_value = mock_service

            response = client.post("/api/github-auth/poll", json={
                "device_code": "dc_test123"
            })

        assert response.status_code == 200
        data = response.json()
        assert data["data"]["status"] == "success"
        assert data["data"]["username"] == "testuser"

    def test_poll_expired(self, client):
        """device code 過期時輪詢。"""
        with patch("routers.github_auth.get_github_auth_service") as mock_get:
            mock_service = AsyncMock()
            mock_service.poll_for_token.return_value = {
                "status": "expired",
                "error": "The device code has expired",
            }
            mock_get.return_value = mock_service

            response = client.post("/api/github-auth/poll", json={
                "device_code": "dc_expired"
            })

        assert response.status_code == 200
        data = response.json()
        assert data["data"]["status"] == "expired"
        assert data["data"]["error"] == "The device code has expired"

    def test_poll_slow_down(self, client):
        """伺服器要求放慢（slow_down）時輪詢。"""
        with patch("routers.github_auth.get_github_auth_service") as mock_get:
            mock_service = AsyncMock()
            mock_service.poll_for_token.return_value = {
                "status": "pending",
                "slow_down": True,
                "interval": 10,
            }
            mock_get.return_value = mock_service

            response = client.post("/api/github-auth/poll", json={
                "device_code": "dc_test123"
            })

        assert response.status_code == 200
        data = response.json()
        assert data["data"]["slow_down"] is True
        assert data["data"]["interval"] == 10


class TestConnectionStatus:
    """/api/github-auth/status 端點的測試。"""

    def test_get_status_connected(self, client):
        """已連線時取得連線狀態。"""
        with patch("routers.github_auth.get_github_auth_service") as mock_get:
            mock_service = AsyncMock()
            mock_service.get_connection_status.return_value = MockConnectionStatus()
            mock_get.return_value = mock_service

            response = client.get("/api/github-auth/status")

        assert response.status_code == 200
        data = response.json()
        assert data["data"]["connected"] is True
        assert data["data"]["username"] == "testuser"
        assert data["data"]["rate_limit_remaining"] == 4900
        assert data["data"]["rate_limit_total"] == 5000

    def test_an_unreadable_keyring_is_not_disconnected(self, client):
        """讀不到鑰匙圈：回 503 帶 TOKEN_UNREADABLE，前端說讀不到 token，不給「連接 GitHub」"""
        def unreadable():
            raise TokenUnreadableError("keyring locked")

        with patch("services.github_auth.resolve_github_token", side_effect=unreadable):
            response = client.get("/api/github-auth/status")

        assert response.status_code == 503
        assert response.json()["code"] == "TOKEN_UNREADABLE"

    def test_get_status_disconnected(self, client):
        """未連線時取得連線狀態。"""
        with patch("routers.github_auth.get_github_auth_service") as mock_get:
            mock_service = AsyncMock()
            mock_service.get_connection_status.return_value = MockConnectionStatus(
                connected=False, username=None,
                rate_limit_remaining=None, rate_limit_total=None,
                rate_limit_reset=None,
            )
            mock_get.return_value = mock_service

            response = client.get("/api/github-auth/status")

        assert response.status_code == 200
        data = response.json()
        assert data["data"]["connected"] is False
        assert data["data"]["username"] is None


class TestConnectionStatusWhenGitHubCannotConfirm:
    """有 token、GitHub 那端確認不了：是上游失敗（502），不是未連線。

    回 200 connected false 的話，設定頁會顯示未連線與「連接 GitHub」，按下去重跑一次 Device Flow；
    已連線的卡片也會在診斷區塊每分鐘的重讀碰上 GitHub 逾時時變成未連線。接真的 service，假的是 token 的來源與 GitHub 的回應。
    """

    def _status(self, client, *, raises: Exception | None = None, status_code: int = 200):
        response = MagicMock()
        response.status_code = status_code
        with patch("services.github_auth.resolve_github_token", return_value="token"), \
             patch("services.github_auth.httpx.AsyncClient") as mock_client_class:
            mock_client = AsyncMock()
            if raises is not None:
                mock_client.get.side_effect = raises
            else:
                mock_client.get.return_value = response
            mock_client_class.return_value.__aenter__.return_value = mock_client
            return client.get("/api/github-auth/status")

    @pytest.mark.parametrize(
        "failure",
        [httpx.ConnectTimeout("timed out"), httpx.ReadTimeout("timed out"), httpx.ConnectError("refused")],
        ids=["connect-timeout", "read-timeout", "connect-error"],
    )
    def test_unreachable(self, client, failure):
        response = self._status(client, raises=failure)

        assert response.status_code == 502
        assert response.json()["detail"] == "Upstream service unreachable"

    def test_unexpected_status(self, client):
        response = self._status(client, status_code=503)

        assert response.status_code == 502
        assert "503" in response.json()["detail"]


class TestDisconnect:
    """/api/github-auth/disconnect 端點的測試。"""

    def test_disconnect_when_connected(self, client):
        """目前已連線時中斷連結。

        service.disconnect() 是同步的（不是 async），所以這個方法用 MagicMock，
        service 本身仍用 AsyncMock（poll_for_token 等其他方法是 async）。
        """
        with patch("routers.github_auth.get_github_auth_service") as mock_get:
            mock_service = AsyncMock()
            mock_service.disconnect = MagicMock(return_value=True)
            mock_get.return_value = mock_service

            response = client.post("/api/github-auth/disconnect")

        assert response.status_code == 200
        data = response.json()
        assert data["data"]["success"] is True
        assert "Successfully disconnected" in data["data"]["message"]

    def test_disconnect_when_not_connected(self, client):
        """未連線時中斷連結。"""
        with patch("routers.github_auth.get_github_auth_service") as mock_get:
            mock_service = AsyncMock()
            mock_service.disconnect = MagicMock(return_value=False)
            mock_get.return_value = mock_service

            response = client.post("/api/github-auth/disconnect")

        assert response.status_code == 200
        data = response.json()
        assert data["data"]["success"] is True
        assert "No GitHub connection" in data["data"]["message"]

    def test_a_token_left_in_the_keyring_is_not_disconnected(self, client):
        """Keyring 裡的 token 刪不掉、或確認不了刪掉沒有：回錯誤，不說斷開了（前端說沒有中斷連線、請解鎖或允許存取再試）。
        接真的 service 與 delete_setting，假的是 keyring：照 keyring 25.7.0 的 macOS backend，刪除被拒絕時丟 PasswordDeleteError"""
        from keyring.errors import PasswordDeleteError

        with patch("services.settings.keyring") as keyring, \
             patch("services.github_auth.refresh_github_token"):
            keyring.delete_password.side_effect = PasswordDeleteError(
                "Can't delete password in keychain: (-128, 'Keychain Access Denied')")
            keyring.get_password.return_value = "ghp_kept"

            response = client.post("/api/github-auth/disconnect")

        assert response.status_code == 503
        assert response.json()["code"] == "TOKEN_NOT_DELETED"
        assert "ghp_kept" not in response.text
