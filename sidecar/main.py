"""
StarScope Python Sidecar。
為 Tauri 桌面應用提供資料引擎的 FastAPI 伺服器。
"""

import asyncio
import logging
import os
import sys
import time
from contextlib import asynccontextmanager
from typing import AsyncGenerator

import httpx
import uvicorn
from dotenv import load_dotenv


def _load_dotenv_unless_frozen() -> None:
    """從原始碼執行時讀 .env（python-dotenv 從 main.py 所在目錄往上找第一個）；打包版不讀。

    打包後 python-dotenv 改從 cwd 往上找 .env：從終端機啟動安裝版時，cwd 上層任何一個 .env 都能
    帶進 HTTPS_PROXY、SSL_CERT_FILE、GITHUB_TOKEN 這類會改變對外連線的變數。安裝版需要的設定
    都有內建預設值，或由 Tauri 以環境變數傳入。
    """
    if getattr(sys, "frozen", False):
        return
    load_dotenv()


def _drop_opentelemetry_env() -> None:
    """從自己的行程拿掉 OTEL_ 開頭的環境變數。

    fastapi 會帶進 opentelemetry-api，它照這些變數找外掛：OTEL_PROPAGATORS 指到沒安裝的，import fastapi 就拋錯、
    整個起不來；OTEL_PYTHON_*_PROVIDER 指到沒安裝的，每個請求都 500。使用者常在 shell 裡替別的專案設它們；
    這裡沒有用 opentelemetry，沒有要保留的。
    """
    for name in [name for name in os.environ if name.startswith("OTEL_")]:
        del os.environ[name]


# 必須在讀取環境變數前呼叫
_load_dotenv_unless_frozen()
# 排在讀 .env 之後（.env 也帶得進來）、第一個 import fastapi 之前
_drop_opentelemetry_env()

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from fastapi.exceptions import RequestValidationError
from slowapi.errors import RateLimitExceeded

from constants import APP_VERSION, DEFAULT_FETCH_INTERVAL_MINUTES, GITHUB_TOKEN_ENV_VAR
from db import init_db
from db.database import get_app_data_dir
from logging_config import setup_logging
from middleware import (
    LocalRequestGuardMiddleware,
    LoggingMiddleware,
    SessionAuthMiddleware,
    UnhandledErrorMiddleware,
)
from middleware.rate_limit import limiter
from routers import health, repos, alerts, trends, context, charts, recommendations, categories, early_signals, export, github_auth, discovery, star_history, weekly_summary, comparison, app_settings, interests, feed, digest
from services.github import (
    GitHubAPIError, GitHubNotFoundError, GitHubRateLimitError, close_github_service, github_rejection_code,
    note_core_rate_limit,
)
from services.feed_generator import InterestsRejectedError
from services.settings import TokenDeleteError, TokenStoreMissingError, TokenUnreadableError
from services.hacker_news import close_hn_service
from services.collection import run_collection_cycle
from services.scheduler import start_scheduler, stop_scheduler
from utils.parent_watchdog import parent_pid_from_env, start_parent_watchdog

# 環境設定
DEBUG = os.getenv("DEBUG", "false").lower() in ("true", "1", "yes")
ENV = os.getenv("ENV", "development")

# 最優先設定 logging（非開發 debug 模式時寫入檔案）
_log_dir = str(get_app_data_dir()) if not DEBUG else None
setup_logging(level="INFO", log_dir=_log_dir)

logger = logging.getLogger(__name__)


def _record_app_version() -> None:
    """記下最後一次開啟這個資料庫的 app 版本。

    純診斷：外部使用者沒有任何遙測，回報問題時「這個 DB 上次是哪一版開的」
    是唯一能還原升級路徑的線索。刻意不做成手工維護的 schema 版本號——
    那種數字靠人記得 bump，忘了就是錯的；這個由啟動流程自己寫。

    失敗不擋啟動：它只是線索，不是功能。
    """
    try:
        from db.database import SessionLocal
        from db.models import AppSettingKey
        from services.settings import get_setting, set_setting

        db = SessionLocal()
        try:
            previous = get_setting(AppSettingKey.LAST_OPENED_APP_VERSION, db)
            if previous and previous != APP_VERSION:
                logger.info(f"[啟動] 資料庫上次由 {previous} 開啟，現在是 {APP_VERSION}")
            set_setting(AppSettingKey.LAST_OPENED_APP_VERSION, APP_VERSION, db)
        finally:
            db.close()
    except Exception as e:
        # 不能用 debug：執行期 level 是 INFO，會完全看不到。這個值是唯一的升級路徑線索，
        # 寫不進去時（DB 被鎖、唯讀、磁碟滿）留下的是錯的舊版號，比沒有線索更糟
        logger.warning(f"[啟動] 記錄 app 版本失敗（已忽略）: {e}", exc_info=True)


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncGenerator[None, None]:
    """
    應用程式生命週期處理器。
    啟動時初始化資料庫並啟動排程器。
    """
    # 啟動：初始化資料庫
    init_db()
    _record_app_version()

    # 檢查有沒有 GitHub token（連結 GitHub 時存進 Keyring 的，或環境變數）。必須在 init_db() 之後：
    # 讀得到 Keyring 時都會查 app_settings（裡面沒有時找舊版留下的，有的話確認資料庫沒有還留著一份），
    # 全新安裝時那張表還不存在，放前面每次首次啟動都會記一條「no such table」的 WARNING
    github_token = os.getenv(GITHUB_TOKEN_ENV_VAR)
    has_oauth_token = False
    try:
        from services.settings import get_setting
        from db.models import AppSettingKey
        has_oauth_token = get_setting(AppSettingKey.GITHUB_TOKEN) is not None
    except Exception as e:
        # 不能用 debug：讀取失敗會讓下面誤報「未設定 GitHub token」，看日誌的人得知道
        # 那個警告可能是這裡造成的
        logger.warning(f"[啟動] OAuth token 檢查失敗，視同未設定: {e}")

    if not github_token and not has_oauth_token:
        logger.warning(
            "[啟動] 未設定 GitHub token，"
            "API 速率限制較低 (60 requests/hour)，"
            "請至設定頁面連結 GitHub 帳號以提高上限"
        )
    else:
        logger.info("[啟動] GitHub token 已設定")

    # 以前刪掉的 token 可能還留在資料庫檔案裡，重整一次（做過就不再做，見 scrub_deleted_token_from_db_file）。
    # 放在讀 token 之後：資料庫還留著的那一列是上面讀 token 時搬走或補刪的，列還在的話這次不會重整。
    # 放在排程器之前：排程器與啟動那一輪收集開始寫資料庫之後，重整可能碰到鎖而放棄
    from services.settings import scrub_deleted_token_from_db_file
    scrub_deleted_token_from_db_file()

    # 啟動背景排程器
    start_scheduler(fetch_interval_minutes=DEFAULT_FETCH_INTERVAL_MINUTES)

    # 啟動後立即跑一輪收集（星標同步 → 抓取 → 警報 → HN → 新版本 → 快照清理），不等第一個排程週期。
    # 回傳的各步結果是給背景收集器的心跳用的，這裡不看
    startup_task = asyncio.create_task(run_collection_cycle(caller="啟動"))

    logger.info(f"[啟動] StarScope Engine 已啟動 (ENV={ENV}, DEBUG={DEBUG})")

    yield

    # 關閉：先停止排程器。不等進行中的工作做完：async 的被取消，同步的在執行緒裡繼續跑，到做完或行程結束為止（見 stop_scheduler）
    await stop_scheduler()
    # 取消啟動任務並等待完成（消化所有可能的例外）
    if not startup_task.done():
        startup_task.cancel()
    try:
        await startup_task
    except (asyncio.CancelledError, Exception) as e:
        if not isinstance(e, asyncio.CancelledError):
            logger.warning(f"[啟動] startup task 失敗（已忽略）: {e}")
    # 最後關閉對外的 HTTP client：排程裡進行中的 async 工作已被要求取消，同步的工作不用這兩個 client
    await close_github_service()
    await close_hn_service()
    logger.info("[啟動] StarScope Engine 已停止")


# 正式環境停用互動式 API 文件，避免暴露內部端點結構
_IS_PRODUCTION = ENV == "production"

app = FastAPI(
    title="StarScope API",
    description="""
    ## GitHub 專案追蹤與趨勢分析 API

    StarScope 提供強大的 GitHub 專案情報分析能力，幫助工程師識別專案動能和早期訊號。

    ### 核心功能

    - **追蹤清單管理**: 管理追蹤的 GitHub 專案
    - **速度分析**: 計算 star 增長速度和加速度
    - **早期訊號偵測**: 識別異常增長模式
    - **趨勢分析**: 7/30 天趨勢追蹤
    - **相似專案推薦**: 基於 topics 和語言的智慧推薦
    - **Hacker News 整合**: 追蹤專案在 HN 的討論

    ### 認證

    支援兩種認證方式：
    1. **OAuth Device Flow** (推薦) - 透過 `/api/github-auth/device-code` 啟動
    2. **Personal Access Token** - 透過環境變數 `GITHUB_TOKEN`

    ### 速率限制

    - 會打 GitHub 或運算量大的端點個別限流（例如搜尋 30 次/分鐘、手動抓取 5 次/分鐘），其他端點不限流
    - GitHub API: 遵循官方限制（5000/hour 已認證, 60/hour 未認證）

    ### 資料更新

    - 背景排程器自動更新所有追蹤專案（預設每小時，可由設定調整）
    - 支援手動觸發更新 (`POST /api/repos/{id}/fetch`)
    """,
    version=APP_VERSION,
    lifespan=lifespan,
    docs_url=None if _IS_PRODUCTION else "/api/docs",
    redoc_url=None if _IS_PRODUCTION else "/api/redoc",
    openapi_url=None if _IS_PRODUCTION else "/api/openapi.json",
    contact={
        "name": "StarScope Team",
        "url": "https://github.com/Neal75418/StarScope",
    },
    license_info={
        "name": "MIT License",
        "url": "https://opensource.org/licenses/MIT",
    },
    servers=[
        {
            "url": "http://localhost:8008",
            "description": "開發環境"
        },
        {
            "url": "http://127.0.0.1:8008",
            "description": "本地環境"
        }
    ],
    openapi_tags=[
        {
            "name": "health",
            "description": "健康檢查和服務狀態"
        },
        {
            "name": "repos",
            "description": "專案追蹤清單管理（CRUD 操作）"
        },
        {
            "name": "early-signals",
            "description": "早期訊號偵測與管理"
        },
        {
            "name": "trends",
            "description": "趨勢分析與速度計算"
        },
        {
            "name": "discovery",
            "description": "專案發現與推薦"
        },
        {
            "name": "github-auth",
            "description": "GitHub OAuth 認證流程"
        },
        {
            "name": "export",
            "description": "資料匯出"
        },
    ],
)
app.state.limiter = limiter


def _handle_rate_limit(_request: "Request", exc: Exception) -> JSONResponse:
    detail = exc.detail if isinstance(exc, RateLimitExceeded) else str(exc)
    return JSONResponse(
        status_code=429,
        # code 讓前端能區分「自家節流」與「GitHub 配額用盡」——後者才該顯示全域橫幅
        content={"detail": f"Rate limit exceeded: {detail}", "code": "LOCAL_RATE_LIMIT"},
    )

app.add_exception_handler(RateLimitExceeded, _handle_rate_limit)


@app.exception_handler(RequestValidationError)
async def validation_error_handler(_request: Request, exc: RequestValidationError):
    """把 FastAPI 預設的陣列型 422 detail 攤平成一句可讀訊息。

    預設形狀是 [{type, loc, msg, input}, ...]，前端 client.ts 取 error.detail
    會拿到陣列，最後只能顯示泛用錯誤——使用者看到的跟斷網一模一樣，
    完全不知道自己輸入哪裡不合法（例如黑名單詞正規化後太短）。
    """
    errors = exc.errors()
    detail = "Invalid request"
    if errors:
        first = errors[0]
        msg = str(first.get("msg", detail))
        # Pydantic 會在自訂 ValueError 前面加上 "Value error, "
        msg = msg.removeprefix("Value error, ")
        field = next((str(p) for p in reversed(first.get("loc", ())) if isinstance(p, str)), None)
        # 訊息本身已點名欄位時不再前綴，避免「term: term must ...」
        if field and not msg.lower().startswith(field.lower()):
            detail = f"{field}: {msg}"
        else:
            detail = msg
    return JSONResponse(
        status_code=422,
        content={"detail": detail, "code": "VALIDATION_ERROR"},
    )

# GitHub API 錯誤的全域例外處理器。
# 避免在各 router 中重複 try/except。
@app.exception_handler(GitHubNotFoundError)
async def github_not_found_handler(_request: Request, exc: GitHubNotFoundError):
    # code 讓前端分得出是 GitHub 上找不到，還是本機找不到那一列（get_repo_or_404 的 404 不帶 code）
    return JSONResponse(status_code=404, content={"detail": str(exc), "code": "GITHUB_NOT_FOUND"})


@app.exception_handler(repos.RepoNameHeldError)
async def repo_name_held_handler(_request: Request, exc: repos.RepoNameHeldError):
    # 重試不會好：code 讓前端說要先處理佔著名稱的那一列（HTTPException 帶不了 code）
    return JSONResponse(status_code=409, content={"detail": str(exc), "code": "NAME_HELD"})


@app.exception_handler(discovery.SearchQueryRejectedError)
async def search_query_rejected_handler(_request: Request, _exc: discovery.SearchQueryRejectedError):
    return JSONResponse(
        status_code=400,
        content={"detail": "GitHub rejected the search query", "code": "SEARCH_QUERY_REJECTED"},
    )


@app.exception_handler(InterestsRejectedError)
async def interests_rejected_handler(_request: Request, exc: InterestsRejectedError):
    # 產生每日推薦時每個興趣都被 GitHub 當成不收的條件：當天再試也一樣（記下後不再搜），code 讓前端說到設定頁改興趣
    return JSONResponse(status_code=400, content={"detail": str(exc), "code": "INTERESTS_REJECTED"})


@app.exception_handler(alerts.AlertRuleNotFoundError)
async def alert_rule_not_found_handler(_request: Request, _exc: alerts.AlertRuleNotFoundError):
    return JSONResponse(
        status_code=404,
        content={"detail": alerts.ERROR_RULE_NOT_FOUND, "code": "ALERT_RULE_NOT_FOUND"},
    )


@app.exception_handler(alerts.TriggeredAlertNotFoundError)
async def triggered_alert_not_found_handler(_request: Request, _exc: alerts.TriggeredAlertNotFoundError):
    return JSONResponse(
        status_code=404,
        content={"detail": alerts.ERROR_ALERT_NOT_FOUND, "code": "TRIGGERED_ALERT_NOT_FOUND"},
    )


@app.exception_handler(GitHubRateLimitError)
def github_rate_limit_handler(_request: Request, exc: GitHubRateLimitError):
    # 使用者按的操作碰到 core 配額限流：記下到什麼時候，背景工作在那之前不送（碰到的是同一份配額）。
    # 用自己的 session（請求的 session 在這之前已經關了）；寫在 def 裡，Starlette 放進 threadpool 跑，等資料庫的鎖時不卡 event loop。
    # 記不下來只記 warning，回應照舊
    try:
        note_core_rate_limit([exc])
    except Exception as e:
        logger.warning(f"[GitHub API] 記不下限流到什麼時候，之後的背景工作照常送: {type(e).__name__}: {e}")
    headers = {}
    if exc.reset_at:
        retry_after = max(0, exc.reset_at - int(time.time()))
        headers["Retry-After"] = str(retry_after)
    return JSONResponse(
        status_code=429,
        content={"detail": "GitHub API rate limit exceeded. Please try again later.",
                 "code": "GITHUB_RATE_LIMIT"},
        headers=headers,
    )


@app.exception_handler(GitHubAPIError)
async def github_api_error_handler(request: Request, exc: GitHubAPIError):
    # 記下是哪個端點、上游說了什麼。只回 502 不留痕跡的話，日誌只有「POST /api/repos 502」，
    # 看不出是限流、權限不足還是別的——CI 上 E2E 全紅時，連「token 能不能用」都判斷不了
    # exception handler 不在 except 語法內：把例外物件明確交給 exc_info，不靠 sys.exc_info()
    logger.error(f"[GitHub API] {request.method} {request.url.path} 上游失敗: {exc}", exc_info=exc)
    content = {"detail": f"GitHub API error: {exc}"}
    code = github_rejection_code(exc)
    if code is not None:
        content["code"] = code
    return JSONResponse(status_code=502, content=content)


@app.exception_handler(TokenUnreadableError)
async def token_unreadable_handler(request: Request, exc: TokenUnreadableError):
    # 讀不到 Keyring 不等於沒連結 GitHub：code 讓前端說讀不到 token。連線狀態不給「連接 GitHub」（重跑一次連結，存回 Keyring 時可能一樣失敗），
    # 要寫 GitHub 的操作不會退成只改本機（見 star_sync.ensure_github_writable）
    logger.warning(f"[GitHub 驗證] {request.method} {request.url.path} 讀不到 token: {exc!r}")
    return JSONResponse(
        status_code=503,
        content={"detail": "GitHub token could not be read from the keyring", "code": "TOKEN_UNREADABLE"},
    )


@app.exception_handler(TokenDeleteError)
async def token_not_deleted_handler(request: Request, exc: TokenDeleteError):
    # Keyring 裡的 token 刪不掉（被拒絕、鎖著）或確認不了刪掉沒有：不能回成功，token 還在的話 app 之後讀得到時又會用它。
    # code 讓前端說中斷沒成功、解鎖或允許存取後再試
    logger.warning(f"[GitHub 驗證] {request.method} {request.url.path} 刪不掉 token: {exc!r}")
    return JSONResponse(
        status_code=503,
        content={"detail": "GitHub token could not be removed from the keyring", "code": "TOKEN_NOT_DELETED"},
    )


@app.exception_handler(TokenStoreMissingError)
async def token_store_missing_handler(request: Request, exc: TokenStoreMissingError):
    # 連結 GitHub 時沒有地方存 token：code 讓前端說這台電腦沒有密碼儲存、要裝好再重新開啟。不給 code 的話只能說再試一次，
    # 再試也不會好
    logger.warning(f"[GitHub 驗證] {request.method} {request.url.path} 沒有地方存 token: {exc!r}")
    return JSONResponse(
        status_code=503,
        content={
            "detail": "No credential store is available to keep the GitHub token in",
            "code": "TOKEN_STORE_MISSING",
        },
    )


@app.exception_handler(httpx.TransportError)
async def upstream_unreachable_handler(request: Request, exc: httpx.TransportError):
    # 連不上 GitHub（逾時、DNS、連線被拒）也是上游失敗：沒有這個 handler 會變成籠統的 500，
    # 前端分不出是 sidecar 自己壞了還是 GitHub 連不上。會走到這裡的是 GitHub API 與 OAuth 登入；
    # Hacker News 的抓取自己接住 httpx 錯誤
    logger.error(f"[GitHub API] {request.method} {request.url.path} 連不上上游: {exc!r}")
    return JSONResponse(status_code=502, content={"detail": "Upstream service unreachable"})


# CORS 設定 — 允許 Tauri 前端呼叫此 API
# 明確限制 methods 與 headers 以提升安全性
def get_allowed_origins() -> list[str]:
    """
    根據環境取得允許的 CORS origins。
    正式環境排除 localhost 開發伺服器以提升安全性。
    """
    origins = [
        "tauri://localhost",        # Tauri 正式環境 (macOS/Linux)
        "http://tauri.localhost",   # Tauri Windows 環境（useHttpsScheme 預設 false）
        "https://tauri.localhost",  # Tauri Windows 環境（useHttpsScheme 開啟時）
    ]
    if ENV != "production":
        origins.append("http://localhost:1420")  # Vite 開發伺服器
        # e2e 的 vite 跑在 1421（配 port 8009 的專屬 sidecar），這樣測試就不必
        # 接管開發者的 server 與真實資料庫。少了這條，測試前端所有 API 呼叫
        # 都會被 CORS 擋掉——症狀是畫面空白、與「後端掛掉」難以區分。
        origins.append("http://localhost:1421")  # Vite（e2e 專用）
    return origins


ALLOWED_ORIGINS = get_allowed_origins()

# ⚠️ 後 add 的在外層。由外到內：CORS → Logging → UnhandledError → LocalRequestGuard → SessionAuth。
# 會自己回錯誤的三層（UnhandledError、LocalRequestGuard、SessionAuth）要在 CORS 內層：403／500 不帶 CORS header 的話
# 前端讀不到，只能當成連不上資料引擎。它們也要在 Logging 內層，拒絕與 500 才進 access log。
# UnhandledError 要在兩層守衛外面：守衛自己出錯時也換成前端讀得到的 500。
# 以上由 tests/test_cors_on_error_responses.py 與 tests/test_local_request_guard.py 守住。剩下的兩對先後互換，前端看不出差別，只差在日誌：
# CORS 與 Logging 差在 preflight 進不進 access log；兩層守衛都會擋的請求只留下外面那層的日誌，LocalRequestGuard 的有寫是哪個網站。

# Per-session secret 驗證 middleware（preflight 由外層的 CORS 直接回應，到不了這裡）
app.add_middleware(SessionAuthMiddleware)

# add_middleware 的簽名用 ParamSpec 描述 middleware 的建構參數，PyCharm 還不支援，以下四個呼叫都會誤報型別
# 不依賴 secret 的 Host/Origin 檢查：沒有 secret 的開發模式也要擋住別的網站。
# 掛在 Logging 內層，被拒絕的請求也會帶 X-Request-ID、進 access log
# noinspection PyTypeChecker
app.add_middleware(LocalRequestGuardMiddleware, allowed_origins=ALLOWED_ORIGINS)

# 沒接住的例外在這裡轉成 500，才會經過 CORS；掛在 Logging 內層，500 照樣進 access log
# noinspection PyTypeChecker
app.add_middleware(UnhandledErrorMiddleware)

# Request/Response 日誌 middleware
# noinspection PyTypeChecker
app.add_middleware(
    LoggingMiddleware,
    exclude_paths=["/api/health", "/"],
)

# noinspection PyTypeChecker
app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS,
    allow_credentials=True,
    allow_methods=["GET", "POST", "PUT", "DELETE", "PATCH"],
    allow_headers=["Content-Type", "Authorization", "Accept", "X-Session-Secret"],
    # 前端對 sidecar 是跨來源請求：不 expose 的話 fetch 讀不到匯出檔名
    expose_headers=["Content-Disposition"],
)

# 註冊 routers（prefix 與 tags 均定義在各 router 內部）
for _module in [
    health, repos, alerts, trends, context, charts,
    recommendations, categories, early_signals, export, github_auth,
    discovery, star_history, weekly_summary, comparison,
    app_settings, interests, feed, digest,
]:
    app.include_router(_module.router)


@app.get("/")
async def root():
    return {"message": "StarScope Engine is running"}


def run_server() -> None:
    host = "127.0.0.1"
    port = int(os.getenv("PORT", "8008"))
    # 打包後的 binary 不開 reload：reloader 先佔住 port，子行程再跑一次入口又綁同一個
    # port，結果行程活著卻永遠不服務。DEBUG 仍可能經由使用者的環境變數進來
    if DEBUG and not getattr(sys, "frozen", False):
        # hot reload 只能吃 import 字串：reloader 在子行程裡重新 import 這個模組
        uvicorn.run(
            "main:app",
            host=host,
            port=port,
            reload=True,
            # uvicorn 只在 *.py 變動時重啟（沒傳 reload_includes），.coverage、coverage.xml、htmlcov/ 這些測試產物
            # 本來就不會觸發。`.venv/*` 只擋得到 .venv 正下方的檔，擋不到 .venv/lib/… 底下的 .py
            reload_excludes=[".coverage", "coverage.xml", "htmlcov/*", ".venv/*", "*.pyc"],
        )
    else:
        # 傳物件而不是 "main:app"：PyInstaller 打包後入口模組叫 __main__，
        # 沒有名為 main 的模組可以 import。
        # log_config=None：預設設定讓 uvicorn.error 只寫 stderr、不傳到 root，而安裝版的 stderr
        # 沒有人收——lifespan 啟動失敗的 traceback 就不會進 starscope.log。不讓 uvicorn 動 logging
        # 也保住 setup_logging 對 uvicorn.access 設的 WARNING（請求已由 LoggingMiddleware 記錄）
        server = uvicorn.Server(uvicorn.Config(app, host=host, port=port, log_config=None))
        # Tauri 會告訴我們它的 PID：它當掉或被強制結束時，sidecar 要自己走正常關閉。
        # 留著會佔住 port，下次開 app 啟動不了自己的 sidecar（見 utils/parent_watchdog.py）
        parent_pid = parent_pid_from_env(os.environ)
        if parent_pid is not None:
            start_parent_watchdog(parent_pid, lambda: setattr(server, "should_exit", True))
        server.run()


if __name__ == "__main__":
    run_server()
