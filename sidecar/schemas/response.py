"""統一 API 回應 schemas，確保回應格式一致。"""

from typing import TypeVar, Generic, Any
from pydantic import BaseModel

T = TypeVar("T")


class ApiResponse(BaseModel, Generic[T]):
    """
    統一 API 回應封裝。

    JSON 端點成功時用這個格式（檔案下載不包這一層）。失敗不走這裡：回 HTTP 錯誤狀態，
    body 是 {"detail"}，部分錯誤另帶 "code"（多數由 main.py 的 exception handler 加，
    其餘是 routers/repos.py 的 add_repo 與 resolve_local_only，以及 middleware/session_auth.py）。

    範例：
        {
            "success": true,
            "data": {"id": 1, "name": "example"},
            "message": null
        }
    """
    success: bool = True
    data: T | None = None
    message: str | None = None

    model_config = {"from_attributes": True}


def success_response(data: Any = None, message: str | None = None) -> dict:
    """建立成功的 API 回應（ApiResponse 格式的 dict）。"""
    return {
        "success": True,
        "data": data,
        "message": message,
    }


class StatusResponse(BaseModel):
    """簡單操作（刪除、確認等）的狀態回應。"""
    status: str = "ok"
    message: str | None = None
    id: int | None = None
