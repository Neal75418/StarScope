"""
GitHub Device Flow 驗證服務。
處理桌面應用程式的 OAuth device flow。
"""

import asyncio
import logging
import os
import threading
from dataclasses import dataclass, fields

import httpx

from db.models import AppSettingKey
from services.settings import (
    TokenDeleteError, delete_setting, ensure_token_can_be_stored, get_setting, set_setting,
)
from services.github import (
    GitHubAPIError, forget_core_rate_limit, github_api_override, note_github_token_accepted, note_github_token_readable,
    refresh_github_token, resolve_github_token,
)
from constants import GITHUB_API_TIMEOUT_SECONDS, GITHUB_STATUS_CHECK_TIMEOUT_SECONDS

logger = logging.getLogger(__name__)

# GitHub OAuth 端點
GITHUB_DEVICE_CODE_URL = "https://github.com/login/device/code"
GITHUB_ACCESS_TOKEN_URL = "https://github.com/login/oauth/access_token"
GITHUB_USER_URL = "https://api.github.com/user"
GITHUB_RATE_LIMIT_URL = "https://api.github.com/rate_limit"

# 開始連結時最多等 GitHub 幾秒。前端等這個請求 30 秒（DEFAULT_TIMEOUT_MS），從送出就開始算：後端要比它早放棄，GitHub 沒回應時
# 回的 502（說是 GitHub 那端）才到得了畫面，不然畫面只能說等不到回應。期限套在整個請求上：httpx 的逾時是每一次連線、
# TLS 握手、讀、寫各算一次，回應一點一點來時加起來沒有上限
_DEVICE_CODE_DEADLINE_SECONDS = 25.0
# 連線與 TLS 握手各算一次 connect：兩次加起來比上面的期限短，卡在這兩段時由 httpx 自己放棄。期限在 TLS 握手中途打斷的話，
# httpcore 不會關掉已經連上的 socket（只留給 GC）
_DEVICE_CODE_CLIENT_TIMEOUT = httpx.Timeout(GITHUB_API_TIMEOUT_SECONDS, connect=10.0)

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


# 回應裡一定要有的欄位（少了就是 GitHub 回了不完整的回應）
_DEVICE_CODE_FIELDS = tuple(field.name for field in fields(DeviceCodeResponse))


@dataclass
class ConnectionStatus:
    """GitHub 連線狀態。"""
    connected: bool
    username: str | None = None
    rate_limit_remaining: int | None = None
    rate_limit_total: int | None = None
    rate_limit_reset: int | None = None  # 限制重設的 Unix 時間戳記
    error: str | None = None


def _delete_stored_token() -> bool:
    """刪掉存著的 token（Keyring 裡的，與 Keyring 之前的舊版留在資料庫的），回傳有沒有刪到。

    Raises:
        TokenDeleteError: Keyring 裡的 token 刪不掉，或確認不了刪掉沒有。原樣往上丟，service 不換：當成 token 還在，
            跟設定卡說的「還連著」一致
        其他例外：都來自刪資料庫那一份，Keyring 那一步已經過了（刪掉了、確認沒有，或沒有可用的密碼儲存）。
            先讓 service 換成現在讀得到的再往上丟（讀到沒有就是沒有 token）：不換的話 app 一直帶著已經刪掉的 token
            寫 GitHub，設定卡卻說未連線
    """
    try:
        return delete_setting(AppSettingKey.GITHUB_TOKEN)
    except TokenDeleteError:
        raise
    except Exception:
        refresh_github_token()
        raise


def _clear_account_records() -> None:
    """清掉同步紀錄（基準帳號、上次同步時間、同步結果）與 username。
    存著的 token 刪掉了、或本來就沒存（只靠環境變數）之後呼叫。

    失敗只記 warning、不往上丟：存著的 token 已經不在了，回失敗的話（例如中斷連結說沒有中斷）跟實際矛盾。
    留下的紀錄：用 Device Flow 重新連結時先清同步紀錄；換成別的帳號時同步看基準帳號不同，當成首次同步。
    同一個帳號改用環境變數的 token 時不算首次同步：沒有 token 的期間只在本機加入的，下一次同步會當成在 GitHub 上
    取消了 star 而封存
    """
    try:
        delete_setting(AppSettingKey.STAR_SYNC_BASELINE_ACCOUNT)
        delete_setting(AppSettingKey.LAST_STAR_SYNC_AT)
        delete_setting(AppSettingKey.STAR_SYNC_OUTCOME)
        delete_setting(AppSettingKey.GITHUB_USERNAME)
    except Exception as e:
        # 只記例外的型別與訊息，不帶設定值
        logger.warning(f"[GitHub 驗證] 清同步紀錄與 username 失敗，先留著: {type(e).__name__}: {e}")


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
            TokenStoreMissingError: 這台電腦沒有地方存 token（main.py 回 503）。這時還沒有跟 GitHub 要代碼
            httpx.TransportError: 逾時（含等滿 _DEVICE_CODE_DEADLINE_SECONDS）或連不上（main.py 回 502）
            GitHubAPIError: GitHub 回了 200 以外的狀態、回了錯誤、或回應不完整（main.py 回 502）。不帶狀態：
                這時使用者還沒授權，GitHub 回 401／403 也不是授權失效或被拒絕，帶了的話 main.py 會加上
                GITHUB_AUTH_FAILED／GITHUB_FORBIDDEN，前端說成要重新連結、或權限不足
        """
        ensure_token_can_be_stored()
        async with httpx.AsyncClient(timeout=_DEVICE_CODE_CLIENT_TIMEOUT) as client:
            try:
                async with asyncio.timeout(_DEVICE_CODE_DEADLINE_SECONDS):
                    response = await client.post(
                        GITHUB_DEVICE_CODE_URL,
                        data={
                            "client_id": self.client_id,
                            "scope": GITHUB_OAUTH_SCOPES,
                        },
                        headers={"Accept": "application/json"},
                    )
            except TimeoutError:
                # 跟 httpx 自己逾時同一條路（main.py 回 502）
                raise httpx.TimeoutException(
                    f"GitHub did not answer the device flow request within {_DEVICE_CODE_DEADLINE_SECONDS:g} s"
                ) from None

            if response.status_code != 200:
                logger.error(f"[GitHub 驗證] Device flow 啟動失敗: HTTP {response.status_code} {response.text}")
                raise GitHubAPIError(f"Failed to initiate device flow: {response.status_code}")

            try:
                data = response.json()
            except ValueError:
                data = None
            if not isinstance(data, dict):
                logger.error(f"[GitHub 驗證] Device flow 啟動失敗：回應不是 JSON 物件（{type(data).__name__}）")
                raise GitHubAPIError("Device flow response is not a JSON object")
            # 回 200 也看 error：帶 error 的回應裡沒有代碼，不能當成功
            error = data.get("error")
            if error:
                logger.error(f"[GitHub 驗證] Device flow 啟動失敗: {error} {data.get('error_description') or ''}")
                raise GitHubAPIError(f"Failed to initiate device flow: {error}")
            missing = [key for key in _DEVICE_CODE_FIELDS if key not in data]
            if missing:
                logger.error(f"[GitHub 驗證] Device flow 啟動失敗：回應少了 {missing}")
                raise GitHubAPIError(f"Device flow response is missing {missing}")

            logger.info(f"[GitHub 驗證] Device flow 已啟動，使用者代碼: {data['user_code']}")
            return DeviceCodeResponse(**{key: data[key] for key in _DEVICE_CODE_FIELDS})

    async def poll_for_token(self, device_code: str) -> dict:
        """
        使用者授權後輪詢 GitHub 取得 access token。

        Returns:
            包含以下 key 的字典：
                - status: "success" | "pending" | "expired" | "error"
                - username: 只有 success 有，可能是 None（token 不回傳，存進 Keyring）
                - slow_down、interval: 只有 GitHub 要求放慢時的 pending 有；interval 是新的輪詢間隔秒數
                - error: expired 與 error 有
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

            access_token = data.get("access_token")
            if not access_token:
                # 上面那行 log 寫的是 success：這裡要另外記，才查得出 GitHub 回了什麼。只記欄位名，值可能是憑證
                logger.error(f"[GitHub 驗證] 輪詢回應沒有 access_token 也沒有 error（有的欄位：{sorted(data)}）")
                return {"status": "error", "error": "No access token in response"}

            username = await self._get_username(access_token)

            # 清掉同步紀錄：新的連結（可能是另一個帳號、或斷開期間只在本機加入過）下一次同步要當成首次同步，
            # 把「app 裡有、GitHub 上沒有 star」的列出來讓使用者決定。沿用上一個帳號的紀錄會把它們當成「在 GitHub 上取消了」整批封存。
            # 先清再存：存 token 失敗（資料庫鎖住、keyring 寫不進去）時留下的是「沒有紀錄」，不是「新 token、舊紀錄」
            delete_setting(AppSettingKey.STAR_SYNC_BASELINE_ACCOUNT)
            delete_setting(AppSettingKey.LAST_STAR_SYNC_AT)
            delete_setting(AppSettingKey.STAR_SYNC_OUTCOME)
            # token 存進 Keyring，使用者名稱存進資料庫
            set_setting(AppSettingKey.GITHUB_TOKEN, access_token)
            if username:
                set_setting(AppSettingKey.GITHUB_USERNAME, username)

            # 讓 GitHub 服務改用新 token
            refresh_github_token()
            # 記下的限流是之前那個憑證碰到的，新的 token 可能是另一個帳號（見 forget_core_rate_limit）。
            # token 存好之後才清：存不進去時用的還是原本的
            forget_core_rate_limit()

            # 不寫帳號：使用者會把匯出的日誌貼給別人看
            logger.info("[GitHub 驗證] GitHub 已成功連結" if username else "[GitHub 驗證] GitHub 已成功連結，但沒取得帳號名稱")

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

        Raises:
            TokenUnreadableError: 讀不到 Keyring，而且環境變數沒有 token、或 GitHub 回 401（main.py 回 503）
            httpx.TransportError: 問 GitHub 時逾時或連不上（main.py 回 502）
            GitHubAPIError: GitHub 回了 200、401 以外的狀態，或改連時回了 200 以外的狀態（main.py 回 502；403 帶 GITHUB_FORBIDDEN）
            TokenDeleteError: GitHub 回 401，但 Keyring 裡的 token 刪不掉，或確認不了刪掉沒有（main.py 回 503）
            其他刪 token 時的錯誤（例如 Keyring 刪掉了、刪資料庫那一份時出錯）照樣往上丟，見 _delete_stored_token
        """
        # 必須與 GitHubService 用同一套解析（Keyring → DB → 環境變數）。
        # 只查 get_setting 會漏掉 env token：API 明明打得通，設定頁卻顯示「未連線」。
        token = resolve_github_token()
        # 讀得到 Keyring 了：之前因為讀不到而沒有 token 的 service 跟著換上（沒有 token 也換，這時是沒連結）。
        # 不等 GitHub 回應：確認不了（502、逾時）時也讀得到。跟連結或中斷交錯時的情形見 note_github_token_readable
        note_github_token_readable(token)

        if not token:
            return ConnectionStatus(connected=False)

        # 透過檢查速率限制驗證 token 是否仍有效。
        # 確認不了（逾時、連不上、GitHub 回了預期外的狀態）時不能回 connected false：token 還在，設定頁卻會顯示未連線與
        # 「連接 GitHub」，按下去重跑一次 Device Flow。逾時與連不上（httpx.TransportError）不接，由 main.py 的
        # upstream_unreachable_handler 回 502；預期外的狀態丟 GitHubAPIError，也是 502
        # 改連 e2e 的假 GitHub 時（打包版不會改連）跟 GitHubService 一樣：問改連的網址、不帶 token、不讀 HTTP_PROXY 等環境變數
        # （httpx 連 127.0.0.1 也會走 proxy）。token 沒送出去，假 GitHub 的回答就不是對它的判斷：下面清掉或補寫設定的路都不走
        override = github_api_override()
        authorization = {} if override else {"Authorization": f"Bearer {token}"}
        async with httpx.AsyncClient(trust_env=not override) as client:
            response = await client.get(
                f"{override}/rate_limit" if override else GITHUB_RATE_LIMIT_URL,
                headers={
                    **authorization,
                    "Accept": "application/vnd.github+json",
                },
                timeout=GITHUB_STATUS_CHECK_TIMEOUT_SECONDS,
            )

            if override and response.status_code != 200:
                # 200 以外的回答都一律當成確認不了（502），而且不帶狀態碼：帶了 401／403 的話 main.py 會加上
                # GITHUB_AUTH_FAILED／GITHUB_FORBIDDEN，設定頁看到 GITHUB_FORBIDDEN 會說是 GitHub 拒絕了這次檢查
                raise GitHubAPIError(f"Unexpected status: {response.status_code}")

            if response.status_code == 401:
                # Token 無效，清掉：不清的話每個請求都帶著它、全部 401，連匿名就能讀的也讀不到。
                # 只清剛驗過的那一個：等 GitHub 回應的期間可能剛好連結了新帳號，存的已經是新 token
                # 清掉 token 時也清同步紀錄（同斷開）：之後改用的 token（環境變數、重新連結）可能是另一個帳號。
                # 先刪 token（同斷開，失敗時怎麼做見 _delete_stored_token）
                stored = get_setting(AppSettingKey.GITHUB_TOKEN)
                if stored == token:
                    _delete_stored_token()
                # stored 是 None：只靠環境變數的 token。快取的 username 是它的，換成別的帳號時不能還顯示舊的
                if stored == token or stored is None:
                    _clear_account_records()
                    # 記下的限流也是這個 token 碰到的（同斷開）
                    forget_core_rate_limit()
                # 讓 service 改用現在的 token：不換的話它一直帶著被拒的 token（之後的連線檢查讀到沒有 token 就回未連線，
                # note_github_token_readable 只在讀不到時換）
                refresh_github_token()
                return ConnectionStatus(
                    connected=False,
                    error="Token expired or revoked"
                )

            if response.status_code == 200:
                # GitHub 之前拒絕過這個 token 的話，背景的定時更新與抓新版本會停著：確認又能用了就讓它們恢復
                note_github_token_accepted(token)
                data = response.json()
                core_limit = data.get("resources", {}).get("core", {})
                username = get_setting(AppSettingKey.GITHUB_USERNAME)

                if not username and not override:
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

            raise GitHubAPIError(f"Unexpected status: {response.status_code}", status_code=response.status_code)

    @staticmethod
    def disconnect() -> bool:
        """
        移除已儲存的憑證以中斷 GitHub 連結。
        憑證已移除回傳 True，不存在回傳 False。token 刪掉之後清同步紀錄與 username 失敗時只記 warning，照樣回傳。

        Raises:
            TokenDeleteError: Keyring 裡的 token 刪不掉，或確認不了刪掉沒有（main.py 回 503）。這時什麼都不清
            其他刪 token 時的錯誤（例如 Keyring 刪掉了、刪資料庫那一份時出錯）照樣往上丟，見 _delete_stored_token
        """
        # 先刪 token：刪不掉時往上丟，同步紀錄與 username 跟著還在的 token 留著。先清的話留下「token 還在、沒有紀錄」，
        # 讀不到 Keyring 的期間要寫 GitHub 的操作會當成沒連結、只改本機（見 star_sync.ensure_github_writable）
        token_deleted = _delete_stored_token()
        # 清掉同步紀錄（同連結成功時）：斷開之後還有環境變數的 token 的話，同步會改用那個帳號繼續跑
        _clear_account_records()
        # 讓 GitHub 服務改用現在的 token（環境變數的，或沒有）
        refresh_github_token()

        if token_deleted:
            # 記下的限流是剛刪掉的 token 碰到的。沒有存著的 token 時，用的（環境變數的，或本來就沒有）沒換，額度也沒換
            forget_core_rate_limit()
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
