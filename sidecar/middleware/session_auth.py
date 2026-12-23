"""
Per-session secret 驗證 middleware。

正式版的 Tauri 啟動 sidecar 時，透過環境變數 STARSCOPE_SESSION_SECRET 傳入隨機 secret；前端透過 Tauri command
取得同一個 secret，附在每個 API 請求的 X-Session-Secret header。header 不對就回 403（/api/health、/ 與 OPTIONS 不驗）。
沒有 secret 時（start-dev.sh、e2e 手動啟動的 sidecar）這一層整個放行，LocalRequestGuardMiddleware 照樣在。

擋得住拿不到 secret 的請求者，例如瀏覽器裡的網頁：它讀不到 secret；跨站請求要帶自訂 header 得先過 preflight，
外層的 CORS 不核准別的網站。LocalRequestGuardMiddleware 擋不住的跨站 GET（<img src>）不帶這個 header，在這裡擋下。

擋不住讀得到 sidecar 環境變數的程式。macOS 上量過：同一個使用者的程式用 `ps -E` 讀得到這個使用者其他行程的
環境變數，行程讀完把變數從自己的環境清掉也一樣讀得到；一般使用者讀不到 root 行程的。別的一般使用者讀不讀得到沒量，
Linux、Windows 也沒量。
"""

import hmac
import logging
import os

from fastapi import Request
from fastapi.responses import JSONResponse
from starlette.middleware.base import BaseHTTPMiddleware, RequestResponseEndpoint
from starlette.responses import Response
from starlette.types import ASGIApp

logger = logging.getLogger("starscope.middleware")

# 環境變數名稱
_SECRET_ENV_VAR = "STARSCOPE_SESSION_SECRET"

# 免驗證路徑：拿不到 secret 的人也要問得到 /api/health。app 啟動時靠它分辨佔著 port 的是不是 StarScope
# （src-tauri/src/lib.rs 的 port_holder）
_EXEMPT_PATHS = frozenset({"/api/health", "/"})

# 請求 header 名稱
SESSION_SECRET_HEADER = "X-Session-Secret"


class SessionAuthMiddleware(BaseHTTPMiddleware):
    """驗證每個請求的 X-Session-Secret header 是否與啟動時的 secret 一致。"""

    def __init__(self, app: ASGIApp) -> None:
        super().__init__(app)
        self._secret: str | None = os.getenv(_SECRET_ENV_VAR)
        if self._secret:
            logger.info("[SessionAuth] 已啟用 per-session secret 驗證")
        else:
            logger.warning(
                "[SessionAuth] 未設定 %s，跳過驗證（僅限開發模式）",
                _SECRET_ENV_VAR,
            )

    async def dispatch(self, request: Request, call_next: RequestResponseEndpoint) -> Response:
        # 未設定 secret 時（開發模式）跳過驗證
        if not self._secret:
            return await call_next(request)

        # 免驗證路徑
        if request.url.path in _EXEMPT_PATHS:
            return await call_next(request)

        # OPTIONS 不帶自訂 header，放行。preflight 平常由外層的 CORSMiddleware 直接回應、
        # 到不了這裡；會走到這行的是非 preflight 的 OPTIONS
        if request.method == "OPTIONS":
            return await call_next(request)

        # 驗證 header。比 bytes：header 裡 0x80 以上的 bytes 會被解成非 ASCII 字元，
        # compare_digest 拿到這種 str 會丟 TypeError，變成 500 而不是 403
        provided = request.headers.get(SESSION_SECRET_HEADER)
        if not provided or not hmac.compare_digest(provided.encode(), self._secret.encode()):
            client = request.client
            logger.warning(
                "[SessionAuth] 拒絕未授權請求: %s %s (from %s)",
                request.method,
                request.url.path,
                client.host if client else "unknown",
            )
            # 多半是連到另一個 app 的 sidecar、帶的是別的 secret，重試不會好：code 讓前端說要重新開啟 app。
            # 前端沒拿到 secret、沒帶 header 時也是這個回應，那種再試就會好（它下一個請求會再拿一次）
            return JSONResponse(
                status_code=403,
                content={"detail": "Forbidden: invalid session secret", "code": "SESSION_REJECTED"},
            )

        return await call_next(request)
