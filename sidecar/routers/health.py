"""
健康檢查路由，驗證 sidecar 連線狀態。
"""

from fastapi import APIRouter
from pydantic import BaseModel

from schemas.time import to_utc_iso
from utils.time import utc_now
from schemas.response import ApiResponse, success_response

router = APIRouter(prefix="/api", tags=["health"])


class HealthStatus(BaseModel):
    """健康狀態回應資料模型。"""
    status: str
    service: str
    timestamp: str


@router.get("/health", response_model=ApiResponse[HealthStatus])
async def health_check() -> dict:
    """健康檢查端點：前端呼叫它確認 Python sidecar 是否正在執行。"""
    health_data = HealthStatus(
        status="ok",
        service="starscope-engine",
        timestamp=to_utc_iso(utc_now()),
    )

    return success_response(
        data=health_data,
        message="Service is healthy"
    )
