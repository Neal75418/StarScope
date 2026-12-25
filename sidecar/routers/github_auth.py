"""
GitHub OAuth Device Flow 驗證路由。
處理 GitHub 帳號連結/斷開的端點。
"""

from fastapi import APIRouter
from pydantic import BaseModel

from schemas.response import ApiResponse, success_response
from services.github_auth import get_github_auth_service

router = APIRouter(prefix="/api/github-auth", tags=["github-auth"])


# ==================== 回應 Model ====================

class DeviceCodeResponseModel(BaseModel):
    """Device code 啟動的回應 model。"""
    device_code: str
    user_code: str
    verification_uri: str
    expires_in: int
    interval: int


class PollRequestModel(BaseModel):
    """輪詢授權狀態的請求 model。"""
    device_code: str


class PollResponseModel(BaseModel):
    """輪詢端點的回應 model。"""
    status: str  # 狀態值："success" | "pending" | "expired" | "error"
    username: str | None = None
    error: str | None = None
    slow_down: bool | None = None
    interval: int | None = None


class ConnectionStatusModel(BaseModel):
    """連線狀態的回應 model。"""
    connected: bool
    username: str | None = None
    rate_limit_remaining: int | None = None
    rate_limit_total: int | None = None
    rate_limit_reset: int | None = None  # 限制重設的 Unix 時間戳記
    error: str | None = None


class DisconnectResponseModel(BaseModel):
    """斷開連結端點的回應 model。"""
    success: bool
    message: str


# ==================== 端點 ====================

@router.post("/device-code", response_model=ApiResponse[DeviceCodeResponseModel])
async def initiate_device_flow() -> dict:
    """
    啟動 GitHub Device Flow 驗證。

    回傳 device code 與 user code。前端應：
    1. 向使用者顯示 user_code
    2. 在瀏覽器中開啟 verification_uri
    3. 開始以 device_code 輪詢 /poll 端點

    這台電腦沒有地方存 token 時由 main.py 回 503（TOKEN_STORE_MISSING），不去跟 GitHub 要代碼。
    GitHub 回了錯誤、連不上時由 main.py 回 502，前端說是 GitHub 那端。GitHub 沒回應時也是：後端等滿
    _DEVICE_CODE_DEADLINE_SECONDS 就放棄（見 services/github_auth.py），比前端等這個請求的 30 秒早
    """
    auth_service = get_github_auth_service()
    result = await auth_service.initiate_device_flow()
    device_code_data = DeviceCodeResponseModel(
        device_code=result.device_code,
        user_code=result.user_code,
        verification_uri=result.verification_uri,
        expires_in=result.expires_in,
        interval=result.interval,
    )
    return success_response(data=device_code_data)


@router.post("/poll", response_model=ApiResponse[PollResponseModel])
async def poll_authorization(request: PollRequestModel) -> dict:
    """
    輪詢授權狀態。

    定期呼叫此端點，直到狀態為 "success" 或 "error"/"expired"。
    間隔用 device-code 回傳的 interval；回應帶 slow_down 時改用回應裡的 interval。

    狀態值：
    - "pending": 使用者尚未授權，繼續輪詢
    - "success": 授權完成，包含 username
    - "expired": Device code 已過期，需重新啟動流程
    - "error": 發生錯誤，檢查 error 欄位
    """
    auth_service = get_github_auth_service()
    result = await auth_service.poll_for_token(request.device_code)

    poll_data = PollResponseModel(
        status=result["status"],
        username=result.get("username"),
        error=result.get("error"),
        slow_down=result.get("slow_down"),
        interval=result.get("interval"),
    )
    return success_response(data=poll_data)


@router.get("/status", response_model=ApiResponse[ConnectionStatusModel])
async def get_connection_status() -> dict:
    """
    取得目前的 GitHub 連線狀態。

    回傳是否已連線、使用者名稱及 API 速率限制資訊。
    不是純讀取：GitHub 不接受存著的 token（401）時會清掉它與同步紀錄，回 connected false；
    Keyring 裡的卻刪不掉、或確認不了刪掉沒有時回 503 TOKEN_NOT_DELETED（main.py），同步紀錄不清。
    確認不了（逾時、連不上、GitHub 回了其他狀態）時回 502，不回 connected false；
    讀不到 Keyring，而且環境變數沒有 token、或 GitHub 回 401 時，回 503 TOKEN_UNREADABLE。細節見 GitHubAuthService.get_connection_status。
    """
    auth_service = get_github_auth_service()
    status = await auth_service.get_connection_status()

    status_data = ConnectionStatusModel(
        connected=status.connected,
        username=status.username,
        rate_limit_remaining=status.rate_limit_remaining,
        rate_limit_total=status.rate_limit_total,
        rate_limit_reset=status.rate_limit_reset,
        error=status.error,
    )
    return success_response(data=status_data)


@router.post("/disconnect", response_model=ApiResponse[DisconnectResponseModel])
def disconnect() -> dict:
    """
    移除已儲存的憑證以斷開 GitHub 連結。

    從 Keyring（與舊版留在資料庫的）移除 OAuth token。
    斷開之後 GitHub 服務改用環境變數的 token（有設的話），沒有就不帶 token。
    Keyring 裡的 token 刪不掉、或確認不了刪掉沒有時回 503 TOKEN_NOT_DELETED（main.py），同步紀錄與帳號名稱不清。
    """
    auth_service = get_github_auth_service()
    was_connected = auth_service.disconnect()

    if was_connected:
        disconnect_data = DisconnectResponseModel(
            success=True,
            message="Successfully disconnected from GitHub"
        )
    else:
        disconnect_data = DisconnectResponseModel(
            success=True,
            message="No GitHub connection to disconnect"
        )
    return success_response(data=disconnect_data)
