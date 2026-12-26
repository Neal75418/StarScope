"""
GitHub API 服務。
負責從 GitHub 取得 repo 資料。
"""

import asyncio
import logging
import math
import os
import re
import sys
import threading
import time
from collections.abc import Awaitable, Callable, Iterable
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import TYPE_CHECKING, Literal, overload
from urllib.parse import urlsplit

import httpx
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session
from keyring.errors import KeyringError

from constants import GITHUB_API_BASE_ENV_VAR, GITHUB_API_TIMEOUT_SECONDS, GITHUB_TOKEN_ENV_VAR
from db.database import APP_DATA_DIR, default_app_data_dir
from db.models import AppSettingKey
from schemas.time import to_utc_iso
from utils.time import as_naive_utc, utc_now

if TYPE_CHECKING:
    from services.star_sync import StarredFetch

logger = logging.getLogger(__name__)

DEFAULT_GITHUB_API_BASE = "https://api.github.com"


# 覆蓋時只收這個位址。localhost 交給系統解析，可能先連 ::1：假 GitHub 只綁 127.0.0.1，
# ::1 的同一個 port 上要是有別的服務就連錯
_LOOPBACK_HOST = "127.0.0.1"


def resolve_github_api_base(value: str | None, *, frozen: bool, isolated_data_dir: bool) -> str | None:
    """STARSCOPE_GITHUB_API_BASE 的值 → 改連的網址（標準形式）；沒有覆蓋時回 None。

    只給 e2e 連本機的假 GitHub 用。預設網址是 token 會送去的地方，所以：
    - 打包版（frozen）一律忽略、連檢查都不做：Tauri 啟動 sidecar 時不清環境，使用者層級的環境變數
      （包括別的程式用 launchctl setenv 設的）都會傳進來，不能讓它把請求導到本機某個收 token 的 port，
      也不讓一個奇怪的值把 app 弄到起不來
    - 沒有獨立的資料目錄（用的是 ~/.starscope）時丟 ValueError：那是真實資料（開發模式的 sidecar、launchd 的
      collector），連假 GitHub 會讓本機資料和 GitHub 對不上（加入追蹤只改本機、不按 star）；e2e 的設定漏了
      STARSCOPE_DATA_DIR 時也走到這裡，寧可起不來，不要默默改連真的 GitHub
    - 只收 http://127.0.0.1（可帶 port），不帶帳密、query、fragment，path 只能空的或 /；其他值丟 ValueError，
      寧可 sidecar 起不來，也不要默默連真的 GitHub（測試以為連的是假的）
    - 回傳用解析出的 host／port 重組的網址，不直接用原始字串：不同解析器對 @ 與反斜線的理解可能不同
    覆蓋時 GitHubService 也不帶 token、不走 proxy（見 GitHubService）。
    """
    if not value or frozen:
        return None
    if not isolated_data_dir:
        raise ValueError(
            f"{GITHUB_API_BASE_ENV_VAR} 只能搭配獨立的資料目錄（STARSCOPE_DATA_DIR 指到 ~/.starscope 以外）："
            "用的是真實資料時不能改連"
        )
    try:
        parts = urlsplit(value)
        port = parts.port
    except ValueError:
        valid = False
    else:
        valid = (
            parts.scheme == "http"
            and parts.hostname == _LOOPBACK_HOST
            and parts.username is None
            and parts.password is None
            and not parts.query
            and not parts.fragment
            and parts.path in ("", "/")
        )
    if not valid:
        raise ValueError(
            f"{GITHUB_API_BASE_ENV_VAR} 只接受 http://127.0.0.1（可帶 port，例如 http://127.0.0.1:8010），收到：{value!r}"
        )
    return f"http://{_LOOPBACK_HOST}" + (f":{port}" if port is not None else "")


def _uses_real_data_dir() -> bool:
    """db.database 實際用的資料目錄是不是真實資料所在的預設目錄。

    不另外讀 STARSCOPE_DATA_DIR：空字串、明確指到預設位置都還是真實資料。用 samefile 比（inode），
    繞路（..）、symlink、不分大小寫的檔案系統上的大小寫變形都認得出來；APP_DATA_DIR 在 import 時就建好了
    """
    default = default_app_data_dir()
    return default.exists() and os.path.samefile(APP_DATA_DIR, default)


_API_BASE_ENV_VALUE = os.environ.get(GITHUB_API_BASE_ENV_VAR)
_FROZEN = getattr(sys, "frozen", False)
GITHUB_API_BASE = (
    resolve_github_api_base(
        _API_BASE_ENV_VALUE,
        frozen=_FROZEN,
        # 只在真的要覆蓋時才看資料目錄：沒設或打包版時 resolve 本來就不看它，也不必去解析家目錄
        isolated_data_dir=bool(_API_BASE_ENV_VALUE) and not _FROZEN and not _uses_real_data_dir(),
    )
    or DEFAULT_GITHUB_API_BASE
)


def github_api_override() -> str | None:
    """改連的網址（e2e 的假 GitHub）；照常連 GitHub 時回 None。

    看的是模組載入時 resolve_github_api_base 解出來的結果（打包版一律不改連）。不經過 GitHubService 自己送請求的地方
    （設定頁的連結狀態查詢）也問這裡，不要自己讀環境變數
    """
    return GITHUB_API_BASE if GITHUB_API_BASE != DEFAULT_GITHUB_API_BASE else None


@dataclass(frozen=True)
class StargazersFetch:
    """get_stargazers_with_dates 的回傳：清單本體＋是不是因為 GitHub 上的星數超過上限而沒有去抓。

    兩種空清單要分開：超過上限的 repo 不能說成沒有人 star。本機快照的星數可能還沒跟上，不能拿來猜是哪一種
    """
    stargazers: list[dict]
    over_limit: bool = False


# 例外類別
class GitHubAPIError(Exception):
    """GitHub API 錯誤的自訂例外。"""
    def __init__(self, message: str, status_code: int | None = None) -> None:
        super().__init__(message)
        self.status_code = status_code


class GitHubRateLimitError(GitHubAPIError):
    """GitHub API 速率限制超過時拋出。"""
    def __init__(self, message: str, status_code: int | None = None, reset_at: int | None = None,
                 resource: str | None = None, authenticated: bool | None = None) -> None:
        super().__init__(message, status_code)
        self.reset_at = reset_at  # 速率限制重置的 Unix timestamp
        # 這次請求算在哪個配額（回應的 x-ratelimit-resource 標頭，例如 core、search）；回應沒帶時是 None
        self.resource = resource
        # 這次請求帶不帶 token：GitHub 對帶 token 的照帳號算額度、不帶的照 IP 算。不是從 GitHub 的回應來的時候是 None
        self.authenticated = authenticated


class GitHubNotFoundError(GitHubAPIError):
    """找不到 repo 時拋出。"""
    pass


# GitHub 明確拒絕這次請求的兩種情況，前端要給不同於「稍後再試」的說法；其餘的上游失敗不帶 code。
# 401 是授權失效，等再久也不會好。403 是 _check_github_errors 判定不是限流的那些：多半是權限不足或被封鎖，
# 但次級限流沒帶限流標頭、訊息也沒寫 secondary rate 時（完整訊息沒量過）仍會落在這裡，所以前端的說法兩種都要涵蓋
GitHubRejectionCode = Literal["GITHUB_AUTH_FAILED", "GITHUB_FORBIDDEN"]
_GITHUB_REJECTION_CODES: dict[int, GitHubRejectionCode] = {401: "GITHUB_AUTH_FAILED", 403: "GITHUB_FORBIDDEN"}


def github_rejection_code(exc: GitHubAPIError) -> GitHubRejectionCode | None:
    """GitHub 授權失效（401）或拒絕（不是限流的 403）時給前端的 code；其餘的上游失敗回 None"""
    return _GITHUB_REJECTION_CODES.get(exc.status_code) if exc.status_code is not None else None


# GitHub API 請求的共用工具
def build_github_headers(token: str | None = None) -> dict:
    """建立標準 GitHub API headers。"""
    headers = {
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
    }
    if token:
        headers["Authorization"] = f"Bearer {token}"
    return headers


def _sent_a_token(response: "httpx.Response") -> bool | None:
    """這個回應的請求帶不帶 token。不是 client 送出的回應（直接建的 httpx.Response）沒有請求，httpx 存取時丟
    RuntimeError：不知道就回 None（記限流時不記，見 note_core_rate_limit）"""
    try:
        return "Authorization" in response.request.headers
    except RuntimeError:
        return None


def _check_github_errors(
    response: "httpx.Response",
    raise_on_error: bool = True,
    context: str = ""
) -> bool:
    """
    檢查 GitHub API 回應是否有錯誤。

    Returns:
        True 表示回應正常；False 表示有錯誤（且 raise_on_error=False）。

    Raises:
        GitHubNotFoundError: 404 且 raise_on_error=True 時
        GitHubRateLimitError: 403（配額用完、帶 Retry-After，或錯誤訊息說是次要限制）或 429 且 raise_on_error=True 時
        GitHubAPIError: 401、其他 403 或任何非 2xx 狀態且 raise_on_error=True 時（帶 status_code）
    """
    if response.status_code == 404:
        if raise_on_error:
            raise GitHubNotFoundError(
                f"Resource not found: {context}" if context else "Resource not found",
                status_code=404
            )
        return False

    if response.status_code == 403:
        remaining = response.headers.get("X-RateLimit-Remaining", "")
        retry_after = response.headers.get("Retry-After")

        # 主要速率限制（remaining == 0）；次要速率限制帶 Retry-After，或只有錯誤訊息說得出來
        if remaining == "0" or retry_after or _is_secondary_rate_limit(response):
            if raise_on_error:
                raise GitHubRateLimitError(
                    f"GitHub API rate limit exceeded (remaining: {remaining})",
                    status_code=403,
                    reset_at=_rate_limit_reset_at(response),
                    resource=response.headers.get("x-ratelimit-resource"),
                    authenticated=_sent_a_token(response),
                )
            logger.warning(f"[GitHub API] 速率限制: {context}")
            return False

        # 其他 403（blocked repo、權限不足等）
        if raise_on_error:
            raise GitHubAPIError(
                f"GitHub API forbidden (remaining: {remaining})",
                status_code=403,
            )
        logger.warning(f"[GitHub API] 禁止存取 (非速率限制): {context}")
        return False

    if response.status_code == 429:
        # GitHub 對 primary 與 secondary rate limit 都可能回 429（403 只是其中一種形式）。
        # 429 語意單一（Too Many Requests），不像 403 還要靠 header 區分「被封鎖/權限不足」，
        # 所以無條件視為速率限制——漏掉這個分支會讓 429 落到下方的通用非 2xx 分支、變成一般的
        # GitHubAPIError，呼叫端的 GitHubRateLimitError 守衛完全失效。
        if raise_on_error:
            raise GitHubRateLimitError(
                "GitHub API rate limit exceeded (HTTP 429)",
                status_code=429,
                reset_at=_rate_limit_reset_at(response),
                resource=response.headers.get("x-ratelimit-resource"),
                authenticated=_sent_a_token(response),
            )
        logger.warning(f"[GitHub API] 速率限制 (429): {context}")
        return False

    if response.status_code == 401:
        if raise_on_error:
            raise GitHubAPIError(
                "GitHub API authentication failed - check token",
                status_code=401
            )
        logger.error(f"[GitHub API] GitHub API 驗證失敗: {context}")
        return False

    if not 200 <= response.status_code < 300:
        # GitHub 的 5xx、451 等沒有專門分支的錯誤狀態也要是 GitHubAPIError：呼叫端與 main.py 的
        # handler 只認這一族例外，httpx 的 HTTPStatusError 會一路變成籠統的 500
        if raise_on_error:
            # 訊息只寫狀態碼：main.py 的 handler 回給前端時已經加上「GitHub API error:」
            raise GitHubAPIError(f"HTTP {response.status_code}", status_code=response.status_code)
        logger.warning(f"[GitHub API] HTTP {response.status_code}: {context}")
        return False
    return True


@overload
def handle_github_response(
    response: "httpx.Response", raise_on_error: Literal[True] = True, context: str = ""
) -> dict: ...


@overload
def handle_github_response(
    response: "httpx.Response", raise_on_error: Literal[False], context: str = ""
) -> dict | None: ...


@overload
def handle_github_response(
    response: "httpx.Response", raise_on_error: bool, context: str = ""
) -> dict | None: ...


def handle_github_response(
    response: "httpx.Response",
    raise_on_error: bool = True,
    context: str = ""
) -> dict | None:
    """
    處理 GitHub API 回應（回傳 dict 的端點），含標準錯誤檢查。

    Returns:
        JSON 回應字典，或若 raise_on_error=False 且發生錯誤則為 None
    """
    if not _check_github_errors(response, raise_on_error, context):
        return None
    data: dict = response.json()
    return data


def handle_github_list_response(
    response: "httpx.Response",
    raise_on_error: bool = True,
    context: str = ""
) -> list[dict]:
    """
    處理 GitHub API 回應（回傳 list 的端點），含標準錯誤檢查。

    Returns:
        JSON 回應列表，或若 raise_on_error=False 且發生錯誤則為空列表
    """
    if not _check_github_errors(response, raise_on_error, context):
        return []
    data: list[dict] = response.json()
    return data



# star 寫入之間至少隔這麼久。GitHub 的 REST best practices：大量 POST／PATCH／PUT／DELETE 時
# 每筆之間至少等 1 秒，避開次級限制（次級限制的門檻不公開、也查不到目前的狀態）
STAR_WRITE_MIN_INTERVAL_SECONDS = 1.0
# 被限流卻沒說要等多久時等多久：GitHub 文件說沒有 retry-after、配額也沒用完時至少等一分鐘。
# star 寫入暫停後再送仍被限流時，從這裡起一次加倍（見 GitHubService._write_pause）
RATE_LIMIT_DEFAULT_WAIT_SECONDS = 60.0
# reset 是 GitHub 的時間換成本機時間算的，系統時間偏差很大時不能因此停好幾個小時；主要配額一小時重置一次
RATE_LIMIT_MAX_WAIT_SECONDS = 3600.0
# 次要速率限制的錯誤訊息：GitHub 文件只說訊息會指出超過 secondary rate limit。
# 跟 GitHub 官方 SDK（octokit 的 plugin-throttling）一樣只看 secondary rate、不分大小寫，但不要求前後是詞的邊界：
# 寧可把權限不足誤認成限流（這一輪或這一批先停下，星標寫入暫停一分鐘），也不要漏認、在限流時繼續送（文件說可能被封鎖）
_SECONDARY_RATE_LIMIT_MESSAGE = re.compile(r"secondary rate", re.IGNORECASE)


def _is_secondary_rate_limit(response: "httpx.Response") -> bool:
    """錯誤訊息（JSON body 的 message 欄）說這是次要速率限制。沒有 retry-after、配額也沒用完時只能靠它認出來。"""
    try:
        body = response.json()
    except ValueError:
        return False
    message = body.get("message") if isinstance(body, dict) else None
    return isinstance(message, str) and _SECONDARY_RATE_LIMIT_MESSAGE.search(message) is not None


def _rate_limit_reset_at(response: "httpx.Response") -> int:
    """被限流之後什麼時候可以再送（Unix timestamp，進位：寧可多一秒）。main.py 的 handler 由它算回給前端的 Retry-After。"""
    now = time.time()
    return math.ceil(now + _rate_limit_wait_seconds(response, now))


def _rate_limit_wait_seconds(response: "httpx.Response", wall_now: float) -> float:
    """被限流之後多久不再送，照 GitHub 文件的順序：有 retry-after 照它；配額用完等到 reset；否則一分鐘。"""
    stated = _stated_rate_limit_wait_seconds(response, wall_now)
    return RATE_LIMIT_DEFAULT_WAIT_SECONDS if stated is None else stated


def _stated_rate_limit_wait_seconds(response: "httpx.Response", wall_now: float) -> float | None:
    """GitHub 說了要等多久就回那個秒數（retry-after，或配額用完時到 reset），沒說回 None。

    reset 是 GitHub 時鐘的時間點，用本機時間換算：本機時鐘偏快、算出來已經過了的時候，照「沒說要等多久」處理
    """
    retry_after = response.headers.get("retry-after")
    if retry_after is not None:
        try:
            seconds = float(retry_after)
        except ValueError:
            seconds = math.nan
        # float 收得下 "nan"，往下算 reset_at 時 math.ceil 會拋錯：讀不懂就當沒給
        if not math.isnan(seconds):
            return min(max(seconds, 0.0), RATE_LIMIT_MAX_WAIT_SECONDS)
    reset = response.headers.get("x-ratelimit-reset")
    # isascii：isdigit 也放行 "²" 這類 Unicode 數字，int() 收不下。長度：Unix 秒數十位上下，
    # 太長的數字 int() 拋錯、或跟 float 相減時 OverflowError
    if (
        response.headers.get("x-ratelimit-remaining") == "0"
        and reset
        and reset.isascii()
        and reset.isdigit()
        and len(reset) <= 15
    ):
        until_reset = int(reset) - wall_now
        if until_reset > 0:
            return min(until_reset, RATE_LIMIT_MAX_WAIT_SECONDS)
    return None


# 背景工作看的配額：搜尋以外的 REST API 都算在 core（GitHub 文件 Rate limit 的 resources）。
# 搜尋（登入時每分鐘 30 次）是另一個配額，搜尋被限流不代表 core 也是
CORE_RATE_LIMIT_RESOURCE = "core"


def _rate_limit_key(authenticated: bool) -> AppSettingKey:
    """帶 token 與不帶 token 的限流分開記：GitHub 對前者照帳號算額度、後者照 IP 算。App 與背景收集器用的憑證可能不同
    （收集器拿不到環境變數的 token；任一邊讀不到 Keyring 時也不帶），一邊不帶 token 被限流不能擋住另一邊帶 token 的。

    只分帶不帶，刻意不記 token 本身或任何由 token 算出來的值。所以兩邊都帶 token、但不是同一個帳號時共用帶 token 那份：
    一邊被限流，另一邊的背景也等到記下的時間"""
    if authenticated:
        return AppSettingKey.GITHUB_RATE_LIMITED_UNTIL_AUTHENTICATED
    return AppSettingKey.GITHUB_RATE_LIMITED_UNTIL_UNAUTHENTICATED


def note_core_rate_limit(errors: Iterable[BaseException | None], db: Session | None = None) -> None:
    """把 errors 裡 core 配額的限流記下來，之後同一種（帶不帶 token）的背景工作在記下的時間之前不送（見 core_rate_limited_until）。
    背景的一輪停下時、使用者按的操作被限流時都呼叫：碰到的是同一份配額。

    - 只收回應說是 core 配額的（x-ratelimit-resource）、知道帶不帶 token 的：拿不準時寧可照常送。errors 裡的其他東西
      （None、別的錯誤）略過
    - 記的是例外帶的 reset_at：GitHub 說要等到的時間，沒說時一分鐘後（見 _rate_limit_wait_seconds）；star 寫入的是寫入暫停的時間
      （見 GitHubService._write_star）。幾個請求各自被限流時取最晚的
    - 帶 token 與不帶的分開取、分開記（一輪中間換了 token 時兩種都可能有）
    - 記的時間截到現在＋RATE_LIMIT_MAX_WAIT_SECONDS：reset_at 進位到整秒，等滿一小時的會多出不到一秒，不截的話讀的時候
      會被當成不可信
    - db 是 None 時 set_setting 自己開 session，呼叫端的 session 不會被 commit
    - 記不下來只記 warning，不改變呼叫端的結果
    """
    from services.settings import set_setting

    latest: dict[bool, int] = {}
    for error in errors:
        if (isinstance(error, GitHubRateLimitError) and error.resource == CORE_RATE_LIMIT_RESOURCE
                and error.reset_at is not None and error.authenticated is not None):
            latest[error.authenticated] = max(error.reset_at, latest.get(error.authenticated, error.reset_at))
    cap = utc_now() + timedelta(seconds=RATE_LIMIT_MAX_WAIT_SECONDS)
    for authenticated, reset_at in latest.items():
        until = min(datetime.fromtimestamp(reset_at, timezone.utc).replace(tzinfo=None), cap)
        try:
            set_setting(_rate_limit_key(authenticated), to_utc_iso(until), db)
        except SQLAlchemyError as e:
            logger.warning(f"[GitHub API] 記不下限流到什麼時候，之後的背景工作照常送: {e}")


def core_rate_limited_until(db: Session, *, authenticated: bool) -> datetime | None:
    """背景工作要等 GitHub 的 core 配額到什麼時候（naive UTC）；不用等時回 None。authenticated：這個背景工作的請求
    帶不帶 token（GitHubService.sends_token），只看同一種記下的（見 _rate_limit_key）。

    背景的主抓取（App 的排程、App 啟動、背景收集器）、抓新版本、App 啟動與背景收集器的星標同步看它；使用者自己按的不看，
    碰到限流會馬上停下並說明。剛好到期就不等。記下的時間超過現在＋RATE_LIMIT_MAX_WAIT_SECONDS（主要配額一小時重置一次）
    當成不可信、不等：記的時候系統時鐘快了、之後校正回來時，不能讓背景停到真實時間追上它。讀不懂也不等
    """
    from services.settings import get_setting

    raw = get_setting(_rate_limit_key(authenticated), db)
    if not raw:
        return None
    try:
        until = as_naive_utc(datetime.fromisoformat(raw))
    except (ValueError, OverflowError):
        # OverflowError：讀得懂、但換成 UTC 時超出 datetime 的範圍（例如 0001-01-01 帶正的時差）
        logger.warning(f"[GitHub API] 讀不懂記下的限流時間 {raw!r}，背景照常送")
        return None
    remaining = (until - utc_now()).total_seconds()
    return until if 0 < remaining <= RATE_LIMIT_MAX_WAIT_SECONDS else None


def forget_core_rate_limit(db: Session | None = None) -> None:
    """用的 token 換了時呼叫（連結了新 token、斷開、被拒的 token 清掉）：刪掉帶 token 那份限流紀錄，讓背景照常送。
    帶 token 的限流 GitHub 照帳號算，記下的是之前那個 token 碰到的，換上的可能是另一個帳號。

    - 換上的是同一個帳號的另一個 token 時額度其實沒換：背景再送一輪，碰到限流就停下、重新記下
    - 清掉之後才回來的舊 token 的請求（換之前就送出的）被限流的話，照樣記進帶 token 那份：分不出是哪個 token 碰到的
      （見 _rate_limit_key），新的 token 的背景也等到記下的時間
    - 只清帶 token 那份：不帶 token 的照 IP 算，換 token 不換 IP，清掉的話不帶 token 送的背景（例如讀不到 Keyring 的收集器）
      會在用完額度的 IP 上再送一輪
    - 刪不掉只記 warning、不往上丟（同 github_auth 清同步紀錄）：換 token 的操作已經做完了，留著的話背景最多等到記下的時間
      （超過現在＋RATE_LIMIT_MAX_WAIT_SECONDS 的讀的時候不算）
    """
    from services.settings import delete_setting

    try:
        delete_setting(_rate_limit_key(True), db)
    except Exception as e:
        # 只記例外的型別與訊息
        logger.warning(f"[GitHub API] 清不掉記下的限流時間，背景等到那時候: {type(e).__name__}: {e}")


def _parse_star_datetime(value: str | None) -> "datetime | None":
    """把 GitHub 的 ISO 字串轉成 naive UTC datetime。

    存 naive 是為了與 utc_now() 及資料庫其他時間欄位一致；aware 與 naive 的 datetime 在 Python 裡比大小會拋 TypeError，
    比相等則永遠不相等。
    """
    if not value:
        return None
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00")).replace(tzinfo=None)
    except (ValueError, TypeError):
        return None


class GitHubService:
    def __init__(self, token: str | None = None, timeout: float = GITHUB_API_TIMEOUT_SECONDS,
                 *, keyring_unreadable: bool = False) -> None:
        self.token: str | None = None
        self.headers: dict = {}
        self._keyring_unreadable = False
        self.set_token(token, keyring_unreadable=keyring_unreadable)
        self.timeout = timeout
        self._client: httpx.AsyncClient | None = None
        # star 寫入的排隊與節奏（見 _write_star）。間隔用 monotonic：系統時間往回調不能讓寫入擠在一起
        self._write_lock = asyncio.Lock()
        self._last_write_at: float | None = None
        # 暫停的期限兩個時鐘各記一份，兩個都還沒到才算暫停中：macOS 的 monotonic 在睡眠時不走（闔上螢幕一晚，
        # 醒來還會擋到原本的時間），牆上時間會被往回調。牆上時間往前跳（手動調、NTP 校正）時會提早結束，
        # 最多多送一筆，被 GitHub 拒絕後重新暫停
        self._writes_paused_until: tuple[float, float] | None = None
        # 上一次「沒說要等多久」的限流暫停了幾秒，寫入成功就清掉（見 _write_pause）
        self._unstated_write_pause: float | None = None
        # GitHub 回 401 的那個 Authorization 標頭；同一個標頭之後拿到成功的回應就清掉（見 token_rejected）
        self._rejected_auth: str | None = None
        self._monotonic: Callable[[], float] = time.monotonic
        self._wall: Callable[[], float] = time.time
        self._sleep: Callable[[float], Awaitable[object]] = asyncio.sleep

    def set_token(self, token: str | None, *, keyring_unreadable: bool = False) -> None:
        """換 token（連結、斷開、token 失效時）。client 與寫入的排隊、暫停照用。

        單一請求在送出時才讀 self.headers，換上之後的請求就用新 token；分頁的清單（stargazers、starred）
        在開始時取一份，整份清單用同一個 token（見 get_user_starred_with_dates）。
        keyring_unreadable：沒有 token 是因為讀不到 Keyring（不一定是沒連結，見 token_unreadable）
        """
        self._keyring_unreadable = keyring_unreadable
        # 改連別的網址（e2e 的假 GitHub）時不帶 token：Authorization 只送給真的 GitHub。
        # can_write 也跟著變 False，加入追蹤時不會去打需要認證的 star
        if GITHUB_API_BASE != DEFAULT_GITHUB_API_BASE:
            token = None
        self.token = token
        self.headers = build_github_headers(token)

    @property
    def client(self) -> httpx.AsyncClient:
        """取得共用的 httpx.AsyncClient（重複使用連線）。"""
        client = self._client
        if client is None or client.is_closed:
            # follow_redirects：GitHub 對改名或轉移過的 repo 回 301（例如 facebook/react → /repositories/10270250），
            # httpx 預設不跟隨：不設的話，用舊名稱抓會失敗。星標同步沒把名稱換成新的（例如沒連結 GitHub、或沒在 GitHub 加星）時，
            # 那個 repo 就停止更新
            # 改連假 GitHub 時不讀 HTTP_PROXY 等環境變數：httpx 連 127.0.0.1 也會走 proxy，e2e 就連不到假 GitHub
            client = self._client = httpx.AsyncClient(
                timeout=self.timeout,
                follow_redirects=True,
                trust_env=GITHUB_API_BASE == DEFAULT_GITHUB_API_BASE,
                event_hooks={"response": [self._note_token_answer]},
            )
        return client

    async def _note_token_answer(self, response: httpx.Response) -> None:
        """記下 GitHub 怎麼回應帶著的 token：401 是拒絕；同一個 token 之後拿到成功的回應，就是又接受了。"""
        auth = response.request.headers.get("Authorization")
        if auth is None:
            return
        if response.status_code == 401:
            self._rejected_auth = auth
        elif response.is_success and auth == self._rejected_auth:
            self._rejected_auth = None

    @property
    def token_rejected(self) -> bool:
        """現在的 token 是最近一個被 GitHub 回過 401 的，之後還沒成功過。

        背景的定時更新與抓新版本看到就整輪不送：短時間內多次無效的驗證，GitHub 會暫時連正確的 token 也拒絕。
        換 token（連結、斷開、設定頁確認失效後清掉）就不算；同一個 token 拿到成功的回應就清掉：使用者自己的操作、
        star 同步、每日推薦，或設定頁的連結狀態檢查（note_token_accepted）
        """
        return self._rejected_auth is not None and self._rejected_auth == self.headers.get("Authorization")

    def note_token_accepted(self, token: str) -> None:
        """GitHub 剛接受了這個 token，請求不是經過這個 client 送的（設定頁的連結狀態檢查）：清掉它被拒絕過的記號。"""
        if build_github_headers(token).get("Authorization") == self._rejected_auth:
            self._rejected_auth = None

    async def aclose(self) -> None:
        """關閉底層 HTTP client。"""
        if self._client and not self._client.is_closed:
            await self._client.aclose()
            self._client = None

    async def get_repo(self, owner: str, repo: str) -> dict:
        """
        取得 repo 資訊。

        Raises:
            GitHubNotFoundError: 找不到 repo（404）
            GitHubRateLimitError: 速率限制超過（403 或 429）
            GitHubAPIError: 其他 API 錯誤
        """
        response = await self.client.get(
            f"{GITHUB_API_BASE}/repos/{owner}/{repo}",
            headers=self.headers,
        )
        return handle_github_response(
            response,
            raise_on_error=True,
            context=f"{owner}/{repo}"
        )

    async def get_repo_by_id(self, github_id: int) -> dict:
        """用 GitHub 的 repo id 取得 repo 資訊（目前的名稱）。

        名稱會變，舊名也可能被別的 repo 佔走；id 不會。本機名稱可能過期的列（封存的列不會被抓取）
        寫 GitHub 之前先用它問現在叫什麼。

        Raises:
            GitHubNotFoundError: 這個 id 的 repo 已經不在（404）
            GitHubRateLimitError: 速率限制超過（403 或 429）
            GitHubAPIError: 其他 API 錯誤
        """
        response = await self.client.get(
            f"{GITHUB_API_BASE}/repositories/{github_id}",
            headers=self.headers,
        )
        return handle_github_response(
            response,
            raise_on_error=True,
            context=f"repositories/{github_id}"
        )

    async def get_latest_release(self, owner: str, repo: str) -> dict | None:
        """取得最新的正式版本，沒有發過版時回傳 None。

        用 /releases/latest 而不是 /releases：前者已經排除草稿與 prerelease，
        而 prerelease 每天好幾個、多半不是使用者要知道的事。
        實測 94 個追蹤中的 repo 有 60 個發過版，其餘 34 個一律走 404 這條路。
        """
        response = await self.client.get(
            f"{GITHUB_API_BASE}/repos/{owner}/{repo}/releases/latest",
            headers=self.headers,
        )
        if response.status_code == 404:
            return None
        return handle_github_response(
            response,
            raise_on_error=True,
            context=f"{owner}/{repo} releases/latest",
        )

    async def search_repos(
        self,
        query: str,
        language: str | None = None,
        min_stars: int | None = None,
        max_stars: int | None = None,
        topic: str | None = None,
        sort: str = "stars",
        order: str = "desc",
        license_spdx: str | None = None,
        hide_archived: bool = False,
        page: int = 1,
        per_page: int = 20,
    ) -> dict:
        """
        使用 Search API 搜尋 GitHub repo。

        Args:
            sort: 排序欄位（stars、forks、updated）
            order: 排序方向（asc、desc）
            license_spdx: 依授權條款篩選（SPDX ID）
            page: 頁碼（從 1 開始）
            per_page: 每頁筆數（最大 100）

        Returns:
            GitHub Search API 回應，含 items 與 total_count

        Raises:
            GitHubRateLimitError: 速率限制超過（Search API：30/min）
            GitHubAPIError: 其他 API 錯誤
        """
        q_parts = [query]
        if language:
            q_parts.append(f"language:{language}")
        if min_stars is not None and min_stars > 0:
            if max_stars is not None and max_stars > 0:
                q_parts.append(f"stars:{min_stars}..{max_stars}")
            else:
                q_parts.append(f"stars:>={min_stars}")
        elif max_stars is not None and max_stars > 0:
            q_parts.append(f"stars:<={max_stars}")
        if topic:
            q_parts.append(f"topic:{topic}")
        if license_spdx:
            q_parts.append(f"license:{license_spdx}")
        if hide_archived:
            q_parts.append("archived:false")

        full_query = " ".join(q_parts)

        response = await self.client.get(
            f"{GITHUB_API_BASE}/search/repositories",
            headers=self.headers,
            params={
                "q": full_query,
                "sort": sort,
                "order": order,
                "page": page,
                "per_page": per_page,
            },
        )
        return handle_github_response(
            response, raise_on_error=True, context=f"search: {query}"
        )

    async def get_stargazers_with_dates(
        self,
        owner: str,
        repo: str,
        max_stars: int = 5000,
        per_page: int = 100,
        github_id: int | None = None,
    ) -> StargazersFetch:
        """
        取得 repo 的 stargazer（含時間戳記）。

        使用特殊 Accept header 的 GitHub stargazers API 以取得時間戳記。
        限制 star 數 ≤ max_stars 的 repo，避免耗盡速率限制。

        Args:
            owner: repo 擁有者
            repo: repo 名稱
            max_stars: 允許的最大 star 數（超過則拒絕）
            per_page: 每頁筆數（最大 100）
            github_id: 這一列記著的 GitHub id。本機名稱可能過期、舊名已經是別人的 repo：星數檢查與 stargazers
                都照 id 認出的那個 repo、用它現在的名稱抓（見 get_repo_by_name_or_id）

        Returns:
            StargazersFetch：stargazers 是 [{"starred_at": "2024-01-15T...", "user": {...}}, ...]；
            GitHub 上的星數超過 max_stars 時不去抓，回空清單與 over_limit=True

        Raises:
            GitHubNotFoundError: 找不到 repo
            GitHubRateLimitError: 速率限制超過
            GitHubAPIError: 其他 API 錯誤
        """
        # 先檢查 repo 是否超過 star 上限（照 id 認出的那個 repo），之後用它在 GitHub 上現在的名稱抓
        repo_data = await get_repo_by_name_or_id(self, owner, repo, github_id)
        current_owner, _, current_name = (repo_data.get("full_name") or "").partition("/")
        if current_owner and current_name:
            owner, repo = current_owner, current_name
        star_count = repo_data.get("stargazers_count", 0)

        if star_count > max_stars:
            logger.warning(
                f"[GitHub API] {owner}/{repo} 有 {star_count} 顆星，"
                f"超過上限 {max_stars}，跳過 stargazers 抓取"
            )
            return StargazersFetch(stargazers=[], over_limit=True)

        # 特殊 header 以取得 starred_at 時間戳記
        headers = {
            **self.headers,
            "Accept": "application/vnd.github.star+json",
        }

        all_stargazers: list[dict] = []
        max_pages = 100  # 安全上限：最多 10,000 顆星

        for page in range(1, max_pages + 1):
            response = await self.client.get(
                f"{GITHUB_API_BASE}/repos/{owner}/{repo}/stargazers",
                headers=headers,
                params={"per_page": per_page, "page": page},
            )

            data = handle_github_list_response(
                response, raise_on_error=True, context=f"{owner}/{repo}/stargazers?page={page}"
            )

            if not data:
                break

            all_stargazers.extend(data)

            if len(data) < per_page:
                break
        else:
            logger.warning(f"[GitHub API] {owner}/{repo} stargazers 已達分頁上限")

        logger.info(f"[GitHub API] 已抓取 {owner}/{repo} 的 {len(all_stargazers)} 個 stargazers")
        return StargazersFetch(stargazers=all_stargazers)

    async def get_user_starred_with_dates(self, per_page: int = 100,
                                          max_pages: int = 50) -> "StarredFetch":
        """取得 starred repos，含 star 的時間。

        starred_at 只在帶 vnd.github.star+json 這個 Accept 時回傳。它是「收藏多久」的唯一來源：
        added_at 在批次同步後全部同一天。

        回傳的 payload 是完整的 repo 物件，直接拿來建本機列即可；別再對每個 repo
        呼叫一次 get_repo，首次同步有九十幾個，那是九十幾次多餘請求。
        """
        from services.star_sync import RemoteStar, StarredFetch

        # 開始時取一份、每頁都用它，不要改成每頁讀 self.headers：同步途中斷開 OAuth、又有環境變數的 token 時，
        # 前幾頁是一個帳號、後幾頁是另一個，diff_starred 會把前一個帳號的 star 當成取消而封存
        base_headers = dict(self.headers)
        headers = {**base_headers, "Accept": "application/vnd.github.star+json"}
        # 這份清單是哪個帳號的，用同一份 headers 問：同步拿它判斷是不是這個帳號的首次同步（見 sync_starred_repos）。
        # 問不到就整輪不做（丟出去，同步當成取得失敗）；回的不是整數 id 時當成不知道，同步照首次同步處理、不移除
        user = handle_github_response(
            await self.client.get(f"{GITHUB_API_BASE}/user", headers=base_headers), raise_on_error=True, context="user"
        )
        account = user.get("id")
        account_id = account if isinstance(account, int) and not isinstance(account, bool) else None
        stars: list[RemoteStar] = []

        for page in range(1, max_pages + 1):
            response = await self.client.get(
                f"{GITHUB_API_BASE}/user/starred",
                headers=headers,
                params={"per_page": per_page, "page": page},
            )
            data = handle_github_list_response(
                response, raise_on_error=True, context=f"user/starred?page={page}"
            )
            if not data:
                break

            for entry in data:
                # 帶了 star+json 時每筆是 {starred_at, repo}；沒帶時是 repo 本身。
                # 容忍後者，否則 header 被中間層剝掉時會整批解析失敗。
                repo = entry.get("repo") or entry
                stars.append(RemoteStar(
                    github_id=repo["id"],
                    full_name=repo["full_name"],
                    owner=repo["owner"]["login"],
                    name=repo["name"],
                    starred_at=_parse_star_datetime(entry.get("starred_at")),
                    payload=repo,
                ))

            if len(data) < per_page:
                break
        else:
            # 跑滿 max_pages 沒有 break＝清單被截斷（使用者 starred 超過上限）。
            # 截斷造成的「沒看到」與「已取消 star」在 diff 裡無法區分——放行的話，
            # 較舊的 star 會被非首次同步靜默批次封存。
            logger.warning(
                f"[GitHub API] starred 清單已達分頁上限（{per_page * max_pages} 筆），"
                "回傳標記為截斷"
            )
            return StarredFetch(stars=stars, truncated=True, account_id=account_id)

        logger.info(f"[GitHub API] 已取得 {len(stars)} 個 starred repos（含日期）")
        return StarredFetch(stars=stars, truncated=False, account_id=account_id)


    async def _write_star(self, method: str, owner: str, name: str) -> None:
        """對 /user/starred 發出寫入請求：一次一筆、每筆至少隔 STAR_WRITE_MIN_INTERVAL_SECONDS。

        被限流時不在請求裡等、不重試：暫停寫入（多久見 _write_pause），期間的寫入直接拋
        GitHubRateLimitError、不送出。在請求裡等 Retry-After 會等得比前端的逾時久，前端只看到等不到回應，
        批次與匯入就接著送下一筆；GitHub 文件說限流時繼續送可能讓整合被封鎖。
        """
        url = f"{GITHUB_API_BASE}/user/starred/{owner}/{name}"
        async with self._write_lock:
            now, wall_now = self._monotonic(), self._wall()
            if self._writes_paused_until is not None:
                mono_until, wall_until = self._writes_paused_until
                remaining = min(mono_until - now, wall_until - wall_now)
                if remaining > 0:
                    # 沒送出：不是 GitHub 的回應、沒說是哪個配額（resource 是 None），main.py 的 handler 不記
                    raise GitHubRateLimitError(
                        "GitHub API rate limit exceeded (star writes paused)",
                        status_code=429,
                        # 進位：回給前端的 Retry-After 寧可多一秒，不能比 GitHub 要的短
                        reset_at=math.ceil(wall_now + remaining),
                    )
            if self._last_write_at is not None:
                wait = self._last_write_at + STAR_WRITE_MIN_INTERVAL_SECONDS - now
                if wait > 0:
                    await self._sleep(wait)
            try:
                response = await self.client.request(method, url, headers=self.headers)
            finally:
                self._last_write_at = self._monotonic()
            # 只檢查錯誤，不解析 body：star 端點成功時回 204 No Content，body 是空的，
            # 走 handle_github_response 會在 response.json() 拋 JSONDecodeError——
            # 那時 star 其實已經送達 GitHub，端點卻回 500 且本機沒建列。
            try:
                _check_github_errors(
                    response, raise_on_error=True, context=f"{method} star {owner}/{name}")
            except GitHubRateLimitError as exc:
                wall_now = self._wall()
                pause = self._write_pause(response, wall_now)
                self._writes_paused_until = (self._monotonic() + pause, wall_now + pause)
                # 回給前端的等待時間跟暫停用同一個時鐘算。往上拋到 main.py 的 handler 時照這個時間記下（note_core_rate_limit）：
                # 背景工作也等到寫入暫停結束，GitHub 沒說要等多久時跟著加倍（GitHub 文件：次級限流持續時要退避）
                exc.reset_at = math.ceil(wall_now + pause)
                logger.warning(
                    f"[GitHub API] star 寫入被限流，{pause:.0f} 秒內不再送出寫入 ({owner}/{name})")
                raise
            self._unstated_write_pause = None

    def _write_pause(self, response: "httpx.Response", wall_now: float) -> float:
        """star 寫入被限流之後暫停幾秒。GitHub 說了要等多久就照它；沒說的時候第一次等一分鐘，
        之後每次沒說的都加倍（GitHub 文件：次級限流持續時，重試之間的等待要指數增加），最多一小時。

        寫入成功才從一分鐘重新算：中間有別的失敗、GitHub 說了要等多久的限流，或隔了多久，都接著加倍。
        暫停期間的寫入不送出，同一次暫停裡不會加倍兩次（牆上時間往前跳讓暫停提早結束時，下一筆照樣算一次）。
        """
        stated = _stated_rate_limit_wait_seconds(response, wall_now)
        if stated is not None:
            return stated
        previous = self._unstated_write_pause
        pause = (
            RATE_LIMIT_DEFAULT_WAIT_SECONDS if previous is None
            else min(previous * 2, RATE_LIMIT_MAX_WAIT_SECONDS)
        )
        self._unstated_write_pause = pause
        return pause

    @property
    def can_write(self) -> bool:
        """有沒有 token。star 寫入必須認證，讀取則可匿名（每小時 60 次）。"""
        return bool(self.token)

    @property
    def sends_token(self) -> bool:
        """送出的請求帶不帶 token（改連 e2e 的假 GitHub 時不帶，見 set_token）。GitHub 對帶 token 的照帳號算額度、
        不帶的照 IP 算：背景工作只看同一種記下的限流（見 core_rate_limited_until）"""
        return "Authorization" in self.headers

    @property
    def token_unreadable(self) -> bool:
        """沒有 token 是因為讀不到 Keyring：不一定是沒連結，帳號可能還連著（見 star_sync.ensure_github_writable）"""
        return self._keyring_unreadable

    def recheck_keyring(self) -> None:
        """因為讀不到 Keyring 而沒有 token 時重讀一次。只給使用者按下的操作用：讀 Keyring 可能跳出系統的授權視窗，
        那正是說明裡請使用者允許存取的那一步；背景的工作不呼叫，免得每一輪都跳"""
        with _service_lock:
            if self._keyring_unreadable:
                token, keyring_unreadable = _resolve_token_for_service()
                self.set_token(token, keyring_unreadable=keyring_unreadable)

    async def star_repo(self, owner: str, name: str) -> None:
        """在 GitHub 上 star 這個 repo。冪等——已 star 時同樣回 204。"""
        await self._write_star("PUT", owner, name)

    async def unstar_repo(self, owner: str, name: str) -> None:
        """取消 star。冪等——未 star 時同樣回 204。"""
        await self._write_star("DELETE", owner, name)


# 整個 sidecar 共用的 GitHub service 實例（見 get_github_service）
_default_service: GitHubService | None = None
_service_lock = threading.Lock()


def github_token_from_env() -> str:
    """環境變數裡的 GitHub token；沒設或只有空白時是空字串。空白與換行全部拿掉（token 裡本來就沒有）：尾端多一個空白或換行
    就放不進 Authorization 標頭，httpx 丟的例外帶著整個標頭，記錯誤時 token 就寫進日誌，而使用者會把日誌貼給別人看"""
    return "".join(os.getenv(GITHUB_TOKEN_ENV_VAR, "").split())


def resolve_github_token() -> str | None:
    """從 Keyring/資料庫（OAuth）或環境變數解析 GitHub token。

    這是「目前用哪個 token」的單一來源：GitHubService 與連結狀態查詢都必須走它，
    否則會出現「API 打得通但設定頁顯示未連結」這種不一致（env token 情境）。

    Raises:
        TokenUnreadableError: Keyring 讀不到，環境變數也沒有：不能當成沒連結 GitHub
    """
    from services.settings import TokenUnreadableError, get_setting

    unreadable: TokenUnreadableError | None = None
    try:
        token = get_setting(AppSettingKey.GITHUB_TOKEN)
        if token:
            logger.info("[GitHub API] 使用資料庫中的 GitHub token (OAuth)")
            return token
    except TokenUnreadableError as e:
        unreadable = e
    except (SQLAlchemyError, KeyringError) as e:
        logger.debug(f"[GitHub API] 無法從資料庫/Keyring 讀取 token: {e}")
    except Exception as e:
        logger.warning(f"[GitHub API] 讀取 token 未預期錯誤，回退至環境變數: {e}")

    token = github_token_from_env()
    if token:
        logger.info("[GitHub API] 使用環境變數中的 GitHub token")
        return token
    if unreadable is not None:
        raise unreadable
    return None


def _resolve_token_for_service() -> tuple[str | None, bool]:
    """service 用的 token，與它是不是因為讀不到 Keyring 而沒有（有環境變數的 token 時用它，不算）。
    讀不到時先不帶 token：只能讀公開的資料，要寫 GitHub 的操作先重讀、還是讀不到就看情況不做
    （見 star_sync.ensure_github_writable）；設定頁的連結狀態檢查讀得到時換上（見 note_github_token_readable）"""
    from services.settings import TokenUnreadableError

    try:
        return resolve_github_token(), False
    except TokenUnreadableError:
        logger.warning("[GitHub API] Keyring 讀不到 token，先用不帶 token 的請求")
        return None, True


def get_github_service() -> GitHubService:
    """
    取得預設的 GitHub service 實例。

    Token 的優先順序見 resolve_github_token：先 Keyring（Device Flow 連結時存的；舊版留在資料庫的，讀到時搬進 Keyring），
    再環境變數 GITHUB_TOKEN。

    服務在應用程式生命週期內以 singleton 快取。
    Token 變更時呼叫 refresh_github_token()：同一個實例改用新 token。
    """
    global _default_service
    # 走區域變數：模組全域是 Optional，型別檢查看不到 with 區塊裡的收窄
    service = _default_service
    if service is None:
        with _service_lock:
            service = _default_service
            if service is None:
                if GITHUB_API_BASE != DEFAULT_GITHUB_API_BASE:
                    logger.warning("[GitHub] API 改連 %s（測試用，不帶 token）", GITHUB_API_BASE)
                elif _API_BASE_ENV_VALUE:
                    # 打包版不讀這個變數：留一行，免得以為連的是假 GitHub
                    logger.warning("[GitHub] 忽略 %s：打包版不讀這個變數，照常連 GitHub", GITHUB_API_BASE_ENV_VAR)
                token, keyring_unreadable = _resolve_token_for_service()
                service = _default_service = GitHubService(token=token, keyring_unreadable=keyring_unreadable)
    return service


async def close_github_service() -> None:
    """關閉預設 GitHub service 的 HTTP client（用於應用程式關閉時）。"""
    global _default_service
    with _service_lock:
        service = _default_service
        _default_service = None
    if service:
        await service.aclose()


def refresh_github_token() -> None:
    """token 變了（連結、斷開、token 失效）：讓預設的 GitHub service 改用現在的 token。

    不換新的 instance：進行中的批次還拿著原本那個，換掉的話新舊兩個各自排隊寫入、限流之後的暫停也跟著遺失，
    舊的 client 也沒人關。還沒建立過時不用做什麼，第一次取用時就會讀到現在的 token。
    讀 token 與換上要在同一把鎖裡：斷開在 threadpool、連結在 event loop 上，兩邊交錯時後換上的可能是先讀的舊值
    """
    with _service_lock:
        service = _default_service
        if service is not None:
            token, keyring_unreadable = _resolve_token_for_service()
            service.set_token(token, keyring_unreadable=keyring_unreadable)


def note_github_token_readable(token: str | None) -> None:
    """設定頁的連結狀態檢查讀得到 Keyring（resolve_github_token 沒有丟 TokenUnreadableError）：預設的 service 是因為
    讀不到而沒有 token 的話，換上這次讀到的（沒有 token 也換：這時是沒連結，不是讀不到）。用剛解析出來的，不再讀一次
    Keyring（每讀一次都可能跳一次授權視窗）。

    只在旗標設著時換：旗標只在 resolve 丟例外時設，那時 service 一定沒有 token（讀不到時有環境變數 token 的話
    resolve 用它、不丟）；其餘時候用哪個 token 由 refresh_github_token 決定，這裡不動。
    跟連結、中斷交錯時：連結、中斷與 token 被拒最後都在同一把鎖裡 refresh。早於 refresh 換上的會被 refresh 蓋掉；
    晚於 refresh 的這次看到旗標已清、不換——除非 refresh 那時又讀不到 Keyring，這時換上的是這次檢查剛讀到的"""
    with _service_lock:
        service = _default_service
        if service is not None and service.token_unreadable:
            service.set_token(token)


def note_github_token_accepted(token: str) -> None:
    """設定頁的連結狀態檢查用自己的 client 問 GitHub：問成功了也要讓預設的 service 知道（見 GitHubService.token_rejected）。
    還沒建立過時不用做什麼：記號只在 service 自己收到 401 時才有"""
    with _service_lock:
        service = _default_service
    if service is not None:
        service.note_token_accepted(token)


def reset_github_service() -> None:
    """
    丟掉預設的 GitHub service 實例，下次取用時重新建立。

    只給測試用（隔離各測試換上的 client 與狀態）；token 變了要用 refresh_github_token。
    """
    global _default_service
    with _service_lock:
        _default_service = None


async def get_repo_by_name_or_id(
    github: GitHubService, owner: str, repo: str, github_id: int | None
) -> dict:
    """用名稱查 repo；名稱查到的是別的 repo、或查不到時，有 github_id 就用 id 再查一次。

    名稱不是穩定的識別碼：本機這一列的名稱可能過期（改名被本機另一列擋著時先保留舊名），舊名之後又被別人拿去用，
    用名稱查到的就是別人的 repo，update_repo_from_github 的身分檢查擋下，這一列從此停止更新、畫面也看不出來。
    限流、5xx 等其他失敗不是名稱的問題，照樣拋出、不再用 id 問。
    """
    try:
        data = await github.get_repo(owner, repo)
    except GitHubNotFoundError:
        if github_id is None:
            raise
        data = None
    if data is not None and (github_id is None or data.get("id") is None or data.get("id") == github_id):
        return data
    assert github_id is not None
    try:
        return await github.get_repo_by_id(github_id)
    except GitHubNotFoundError:
        # 用 id 也找不到＝這個 repo 已經不在。原因寫名稱：畫面與排程記下的是哪一個 repo，不是 repositories/<id>
        raise GitHubNotFoundError(f"Resource not found: {owner}/{repo}", status_code=404) from None


async def fetch_repo_data(owner: str, repo: str, github_id: int | None = None) -> dict:
    """
    從 GitHub 取得 repo 資料（名稱查不到或查到別人時用 github_id 再查，見 get_repo_by_name_or_id）。

    失敗時原樣拋出（GitHubAPIError 一族或 httpx 的傳輸錯誤），不折成 None：排程要靠例外型別
    記下失敗原因（被刪、被限流、token 失效、GitHub 出錯），並在限流或 token 被拒（401）時停下這一輪。
    """
    return await get_repo_by_name_or_id(get_github_service(), owner, repo, github_id)
