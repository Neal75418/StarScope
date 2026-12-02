"""
GitHub Device Flow 驗證服務。
處理桌面應用程式的 OAuth device flow。
"""

import logging
import os
import threading
from dataclasses import dataclass

import httpx

from db.models import AppSettingKey
from services.settings import get_setting, set_setting, delete_setting
from services.github import refresh_github_token, resolve_github_token
from constants import GITHUB_API_TIMEOUT_SECONDS, GITHUB_STATUS_CHECK_TIMEOUT_SECONDS

logger = logging.getLogger(__name__)

# GitHub OAuth 端點
GITHUB_DEVICE_CODE_URL = "https://github.com/login/device/code"
GITHUB_ACCESS_TOKEN_URL = "https://github.com/login/oauth/access_token"
GITHUB_USER_URL = "https://api.github.com/user"
GITHUB_RATE_LIMIT_URL = "https://api.github.com/rate_limit"

# Device Flow 用的 OAuth App。client ID 不是秘密（Device Flow 不使用 client secret），所以內建在
# 程式碼裡：從 Releases 安裝的版本沒有 .env，也不會有人替它設環境變數。環境變數有值時以它為準
GITHUB_CLIENT_ID_ENV_VAR = "GITHUB_CLIENT_ID"
DEFAULT_GITHUB_CLIENT_ID = "Ov23liWSTKWiytbHhyuK"

# StarScope 所需的 OAuth scopes
# - public_repo: star / unstar 需要的最小 OAuth scope。它不只管 star——同時是使用者
#   所有公開 repo 的讀寫權（可 push）。不用 repo，是因為那再加上所有私有 repo（含組織）。
#   代價是私有 repo 無法追蹤，也不會出現在 star 同步裡。要做到「只能動 star」
#   得改用 GitHub App 的 Starring 權限，OAuth scope 沒有更細的選項
# - read:user: 讀取使用者個人資訊
GITHUB_OAUTH_SCOPES = "public_repo read:user"


@dataclass
class DeviceCodeResponse:
    """GitHub device code 端點的回應。"""
    device_code: str
    user_code: str
    verification_uri: str
    expires_in: int
    interval: int


@dataclass
class ConnectionStatus:
    """GitHub 連線狀態。"""
    connected: bool
    username: str | None = None
    rate_limit_remaining: int | None = None
    rate_limit_total: int | None = None
    rate_limit_reset: int | None = None  # 限制重設的 Unix 時間戳記
    error: str | None = None


class GitHubAuthError(Exception):
    """GitHub 驗證錯誤的自訂例外。"""
    pass


class GitHubAuthService:
    """處理 GitHub Device Flow 驗證的服務。"""

    def __init__(self) -> None:
        # 用 or 而不是 getenv 的預設值參數：.env 裡留空的 `GITHUB_CLIENT_ID=` 會讓 getenv 回空字串
        self.client_id = os.getenv(GITHUB_CLIENT_ID_ENV_VAR) or DEFAULT_GITHUB_CLIENT_ID

    async def initiate_device_flow(self) -> DeviceCodeResponse:
        """
        啟動 device flow 驗證。
        回傳 device code 與 user code 供使用者在 GitHub 上輸入。

        Raises:
            GitHubAuthError: device flow 啟動失敗時拋出
        """
        async with httpx.AsyncClient(timeout=GITHUB_API_TIMEOUT_SECONDS) as client:
            response = await client.post(
                GITHUB_DEVICE_CODE_URL,
                data={
                    "client_id": self.client_id,
                    "scope": GITHUB_OAUTH_SCOPES,
                },
                headers={"Accept": "application/json"},
            )

            if response.status_code != 200:
                logger.error(f"[GitHub 驗證] Device flow 啟動失敗: {response.text}")
                raise GitHubAuthError(
                    f"Failed to initiate device flow: {response.status_code}"
                )

            data = response.json()
            logger.info(f"[GitHub 驗證] Device flow 已啟動，使用者代碼: {data.get('user_code')}")

            return DeviceCodeResponse(
                device_code=data["device_code"],
                user_code=data["user_code"],
                verification_uri=data["verification_uri"],
                expires_in=data["expires_in"],
                interval=data["interval"],
            )

    async def poll_for_token(self, device_code: str) -> dict:
        """
        使用者授權後輪詢 GitHub 取得 access token。

        Returns:
            包含以下 key 的字典：
                - status: "success" | "pending" | "expired" | "error"
                - username:（僅成功時；token 不回傳，直接存入 Keyring/DB）
                - error:（僅錯誤時）
        """
        logger.info(f"[GitHub 驗證] 正在輪詢 token，device_code: {device_code[:8]}...")

        async with httpx.AsyncClient(timeout=GITHUB_API_TIMEOUT_SECONDS) as client:
            response = await client.post(
                GITHUB_ACCESS_TOKEN_URL,
                data={
                    "client_id": self.client_id,
                    "device_code": device_code,
                    "grant_type": "urn:ietf:params:oauth:grant-type:device_code",
                },
                headers={"Accept": "application/json"},
            )

            if response.status_code != 200:
                logger.error(f"[GitHub 驗證] 輪詢失敗: HTTP {response.status_code}")
                return {"status": "error", "error": f"HTTP {response.status_code}"}

            data = response.json()
            # 避免記錄敏感欄位如 access_token。
            logger.info(f"[GitHub 驗證] 輪詢回應狀態: {data.get('error') or 'success'}")

            # 檢查錯誤
            error = data.get("error")
            if error == "authorization_pending":
                logger.info("[GitHub 驗證] 授權等待中...")
                return {"status": "pending"}
            elif error == "slow_down":
                new_interval = data.get("interval", 10)
                logger.info(f"[GitHub 驗證] 速率受限，降速至 {new_interval} 秒間隔")
                return {"status": "pending", "slow_down": True, "interval": new_interval}
            elif error == "expired_token":
                logger.warning("[GitHub 驗證] Device code 已過期")
                return {"status": "expired", "error": "Device code expired"}
            elif error == "access_denied":
                logger.warning("[GitHub 驗證] 使用者拒絕授權")
                return {"status": "error", "error": "User denied access"}
            elif error:
                logger.error(f"[GitHub 驗證] 未知錯誤: {error}")
                return {"status": "error", "error": error}

            # 成功！已取得 access token
            access_token = data.get("access_token")
            if not access_token:
                return {"status": "error", "error": "No access token in response"}

            # 取得使用者資訊
            username = await self._get_username(access_token)

            # 清掉同步紀錄：新的連結（可能是另一個帳號、或斷開期間只在本機加入過）下一次同步要當成首次同步，
            # 把 app 有、GitHub 沒有的列出來讓使用者決定。沿用上一個帳號的紀錄會把它們當成「在 GitHub 上取消了」整批封存。
            # 先清再存：存 token 失敗（資料庫鎖住、keyring 寫不進去）時留下的是「沒有紀錄」，不是「新 token、舊紀錄」
            delete_setting(AppSettingKey.LAST_STAR_SYNC_AT)
            delete_setting(AppSettingKey.STAR_SYNC_OUTCOME)
            # 將 token 與使用者名稱儲存至資料庫
            set_setting(AppSettingKey.GITHUB_TOKEN, access_token)
            if username:
                set_setting(AppSettingKey.GITHUB_USERNAME, username)

            # 讓 GitHub 服務改用新 token
            refresh_github_token()

            logger.info(f"[GitHub 驗證] GitHub 已成功連結，帳號: @{username}")

            return {
                "status": "success",
                "username": username,
            }

    @staticmethod
    async def _get_username(token: str) -> str | None:
        """取得 token 對應的 GitHub 使用者名稱。"""
        async with httpx.AsyncClient(timeout=GITHUB_API_TIMEOUT_SECONDS) as client:
            response = await client.get(
                GITHUB_USER_URL,
                headers={
                    "Authorization": f"Bearer {token}",
                    "Accept": "application/vnd.github+json",
                },
            )
            if response.status_code == 200:
                result: str | None = response.json().get("login")
                return result
            return None

    @staticmethod
    async def get_connection_status() -> ConnectionStatus:
        """
        取得目前的 GitHub 連線狀態。
        檢查是否有有效的 token 並回傳使用者資訊。
        """
        # 必須與 GitHubService 用同一套解析（Keyring → DB → 環境變數）。
        # 只查 get_setting 會漏掉 env token：API 明明打得通，設定頁卻顯示「未連接」。
        token = resolve_github_token()

        if not token:
            return ConnectionStatus(connected=False)

        # 透過檢查速率限制驗證 token 是否仍有效
        async with httpx.AsyncClient() as client:
            try:
                response = await client.get(
                    GITHUB_RATE_LIMIT_URL,
                    headers={
                        "Authorization": f"Bearer {token}",
                        "Accept": "application/vnd.github+json",
                    },
                    timeout=GITHUB_STATUS_CHECK_TIMEOUT_SECONDS,
                )

                if response.status_code == 401:
                    # Token 無效，清掉：不清的話每個請求都帶著它、全部 401，連匿名就能讀的也讀不到。
                    # 只清剛驗過的那一個：等 GitHub 回應的期間可能剛好連結了新帳號，存的已經是新 token
                    # 清掉 token 時也清同步紀錄（同斷開）：之後改用的 token（環境變數、重新連結）可能是另一個帳號
                    stored = get_setting(AppSettingKey.GITHUB_TOKEN)
                    if stored == token:
                        delete_setting(AppSettingKey.LAST_STAR_SYNC_AT)
                        delete_setting(AppSettingKey.STAR_SYNC_OUTCOME)
                        delete_setting(AppSettingKey.GITHUB_TOKEN)
                        delete_setting(AppSettingKey.GITHUB_USERNAME)
                    elif stored is None:
                        # 只靠環境變數的 token：快取的 username 是它的，換成別的帳號時不能還顯示舊的；
                        # 下一個有效的 token 一定是換過的環境變數
                        delete_setting(AppSettingKey.LAST_STAR_SYNC_AT)
                        delete_setting(AppSettingKey.STAR_SYNC_OUTCOME)
                        delete_setting(AppSettingKey.GITHUB_USERNAME)
                    refresh_github_token()
                    return ConnectionStatus(
                        connected=False,
                        error="Token expired or revoked"
                    )

                if response.status_code == 200:
                    data = response.json()
                    core_limit = data.get("resources", {}).get("core", {})
                    username = get_setting(AppSettingKey.GITHUB_USERNAME)

                    if not username:
                        # env/PAT 連線不會經過 Device Flow，username 從未被寫入，
                        # 前端會渲染出懸空的「已連接 @」。補抓一次並快取；
                        # 抓不到也不影響連線狀態（fail-open）——username 是顯示性欄位，
                        # 不能讓它拖垮連線查詢。
                        # noinspection PyBroadException
                        try:
                            username = await GitHubAuthService._get_username(token)
                            # 等回應的期間可能剛好連結了別的帳號：抓到的是舊 token 的名字，不能蓋掉新帳號的
                            if username and resolve_github_token() == token:
                                set_setting(AppSettingKey.GITHUB_USERNAME, username)
                        except Exception:
                            logger.warning(
                                "[GitHub 驗證] username 補抓失敗（不影響連線狀態）",
                                exc_info=True)

                    return ConnectionStatus(
                        connected=True,
                        username=username,
                        rate_limit_remaining=core_limit.get("remaining"),
                        rate_limit_total=core_limit.get("limit"),
                        rate_limit_reset=core_limit.get("reset"),
                    )

                return ConnectionStatus(
                    connected=False,
                    error=f"Unexpected status: {response.status_code}"
                )

            except httpx.TimeoutException:
                return ConnectionStatus(
                    connected=False,  # 逾時，無法驗證連線
                    username=get_setting(AppSettingKey.GITHUB_USERNAME),
                    error="Connection timeout"
                )
            except httpx.RequestError as e:
                return ConnectionStatus(
                    connected=False,  # 網路錯誤，無法驗證連線
                    username=get_setting(AppSettingKey.GITHUB_USERNAME),
                    error=f"Network error: {str(e)}"
                )

    @staticmethod
    def disconnect() -> bool:
        """
        移除已儲存的憑證以中斷 GitHub 連結。
        憑證已移除回傳 True，不存在回傳 False。
        """
        # 清掉同步紀錄（同連結成功時）：斷開之後還有環境變數的 token 的話，同步會改用那個帳號繼續跑。
        # 先清再刪 token：刪 token 失敗時留下的是「沒有紀錄」
        delete_setting(AppSettingKey.LAST_STAR_SYNC_AT)
        delete_setting(AppSettingKey.STAR_SYNC_OUTCOME)
        token_deleted = delete_setting(AppSettingKey.GITHUB_TOKEN)
        delete_setting(AppSettingKey.GITHUB_USERNAME)

        # 讓 GitHub 服務改用現在的 token（沒有了）
        refresh_github_token()

        if token_deleted:
            logger.info("[GitHub 驗證] GitHub 已成功斷開連結")

        return token_deleted


# 模組層級 singleton
_auth_service: GitHubAuthService | None = None
_auth_service_lock = threading.Lock()


def get_github_auth_service() -> GitHubAuthService:
    """取得 GitHub 驗證服務的 singleton 實例。"""
    global _auth_service
    # 走區域變數：模組全域是 Optional，型別檢查看不到 with 區塊裡的收窄
    service = _auth_service
    if service is None:
        with _auth_service_lock:
            service = _auth_service
            if service is None:
                service = _auth_service = GitHubAuthService()
    return service
