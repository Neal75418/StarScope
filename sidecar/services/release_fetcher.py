"""GitHub 新版本發布的抓取與儲存。

為什麼加這個來源：HN 一週只講得到 94 個追蹤中 repo 的 5 個，而且對名字是普通字的
專案（apereo/cas）永遠給不出正確結果。實測同一份清單近 7 天有 14 個發了新版本，
對應關係也毫無歧義——「發了 v0.5.2」是事實，不是「某篇文章提到這個字」。

存進 context_signals（signal_type 是 release），跟 HN 共用清理；repo 卡片的 badge 只顯示 HN，不含新版本。
"""

import asyncio
import logging
import re
from datetime import datetime
from typing import Any, NamedTuple

from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.orm import Session

from constants import ContextSignalType, RELEASE_FETCH_INTERVAL_MINUTES, RELEASE_NOTE_TAGS
from db.models import AppSettingKey, ContextSignal, Repo
from services.github import (
    GitHubAPIError,
    GitHubNotFoundError,
    GitHubRateLimitError,
    GitHubService,
    get_github_service,
    get_repo_by_name_or_id,
    note_core_rate_limit,
)
from services.settings import get_setting, set_setting
from utils.time import as_naive_utc, utc_now

logger = logging.getLogger(__name__)

# 與抓取 repo 資料同一個值。請求總數不變，要避開的是 GitHub 對短時間大量並行的
# secondary rate limit
RELEASE_FETCH_CONCURRENCY = 5


class _NotSent(Exception):
    """這一輪已經被 GitHub 限流或拒絕了 token，這個 repo 沒有送。"""


def tag_release_notes(body: str | None) -> str | None:
    """從 release notes 掃出值得先看的標記，回傳逗號分隔字串或 None。

    只掃關鍵字、不存全文：我們要的是「值不值得先點進去」這個判斷，而 notes 全文
    會讓 context_signals 在 90 天保留期內長得很快。
    """
    if not body:
        return None
    lowered = body.lower()
    found = [
        tag
        for tag, needles in RELEASE_NOTE_TAGS.items()
        if any(n in lowered for n in needles)
    ]
    return ",".join(sorted(found)) or None


def _parse_published_at(value: str | None) -> datetime | None:
    if not value:
        return None
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00")).replace(tzinfo=None)
    except (ValueError, AttributeError):
        return None


def _same_version(a: str, b: str) -> bool:
    """去掉大小寫與非英數字元後是否相同。

    tag 與 release 名稱常常是同一個版本號的兩種寫法：jax-v0.11.1 / JAX v0.11.1、
    jsoup-1.23.1 / jsoup 1.23.1。字面比對看不出來，接起來就變成重複的標題。
    """
    def norm(s: str) -> str:
        return re.sub(r"[^a-z0-9]", "", s.lower())

    return bool(norm(a)) and norm(a) == norm(b)


def _build_title(release: dict[str, Any]) -> str:
    """組出一行看得懂的版本標題。

    tag 與 name 的關係沒有規律：有的專案 name 留空，有的填得跟 tag 一模一樣，
    有的把 tag 包在 name 裡再加說明。實測出來的幾種寫法：
        v0.19.1        / (空)                              -> v0.19.1
        v1.9.0         / "v1.9.0 - Command Code"           -> v1.9.0 - Command Code
        v8.0.0         / "8.0.0"                           -> v8.0.0
        release-29.0.2 / "Manticore Search 29.0.2"         -> release-29.0.2 Manticore Search 29.0.2
    只有最後一種需要兩個都留：其餘的其中一邊已經完整包含另一邊，硬接起來會變成
    「v1.9.0 v1.9.0 - ...」或「v8.0.0 8.0.0」。
    """
    tag = (release.get("tag_name") or "").strip()
    name = (release.get("name") or "").strip()
    if not name:
        return tag or "release"
    if not tag:
        return name
    # 正規化後再比：實測 jax-v0.11.1 與「JAX v0.11.1」是同一個版本號，
    # 但區分大小寫的子字串比對看不出來，於是接成「jax-v0.11.1 JAX v0.11.1」。
    # 81 個版本裡有 5 個是這種寫法。相同時留 name，它是給人看的那一個。
    if _same_version(tag, name):
        return name
    if tag in name:
        return name
    if name in tag:
        return tag
    return f"{tag} {name}"


class _ReleaseTarget(NamedTuple):
    """併發抓取時帶的純值。

    coroutine 裡不碰 ORM 物件：Session 既非 thread-safe 也非 coroutine-safe。
    寫入的迴圈也用這份：每個 repo commit 一次，ORM 物件的屬性跟著過期，再讀就要重查 DB。
    """
    repo_id: int
    owner: str
    name: str
    full_name: str
    github_id: int | None = None


async def _current_name(gh: GitHubService, target: _ReleaseTarget) -> tuple[str, str]:
    """GitHub 上現在的 owner 與名稱：本機名稱可能過期、舊名已經是別人的 repo（見 get_repo_by_name_or_id）。

    照本機名稱、不確認的兩種情況：
    - 沒有 github_id 的舊列沒辦法比對（主抓取一次就會補上 github_id）
    - 沒有連結 GitHub：未登入每小時只有 60 次請求，每個 repo 多一次確認，追蹤二三十個的人就會被推過上限，
      連主抓取都被限流；而「改名被擋、舊名又被別人拿走」很少見
    """
    if target.github_id is None or not gh.token:
        return target.owner, target.name
    data = await get_repo_by_name_or_id(gh, target.owner, target.name, target.github_id)
    owner, _, name = (data.get("full_name") or "").partition("/")
    return (owner, name) if owner and name else (target.owner, target.name)


def store_release(target: _ReleaseTarget, release: dict[str, Any], db: Session) -> bool:
    """寫入或更新一筆 release 訊號，回傳是否為新增。

    以 release id 當 external_id：tag 名稱可以被刪掉重推同名的，id 不會。
    """
    external_id = str(release.get("id") or release.get("tag_name") or "")
    if not external_id:
        return False

    # 查詢只為了回傳「是否新增」；寫入改原子 upsert 以防跨行程撞
    # uq_context_signal_unique（App 與無頭收集器同時掃版本）。
    is_new = (
        db.query(ContextSignal.id)
        .filter(
            ContextSignal.repo_id == target.repo_id,
            ContextSignal.signal_type == ContextSignalType.RELEASE,
            ContextSignal.external_id == external_id,
        )
        .first()
    ) is None

    title = _build_title(release)
    tags = tag_release_notes(release.get("body"))

    stmt = sqlite_insert(ContextSignal).values(
        repo_id=target.repo_id,
        signal_type=ContextSignalType.RELEASE,
        external_id=external_id,
        title=title,
        url=release.get("html_url") or f"https://github.com/{target.full_name}/releases",
        author=(release.get("author") or {}).get("login"),
        published_at=_parse_published_at(release.get("published_at")),
        tags=tags,
    )
    stmt = stmt.on_conflict_do_update(
        index_elements=["repo_id", "signal_type", "external_id"],
        set_={
            # 已發布的版本仍可能被編輯 notes：只重掃標題與標記，不動發布時間與作者
            "title": stmt.excluded.title,
            "tags": stmt.excluded.tags,
            "fetched_at": utc_now(),
        },
    )
    db.execute(stmt)
    return is_new


def fetched_recently(db: Session, within_minutes: int = RELEASE_FETCH_INTERVAL_MINUTES) -> bool:
    """距上次抓取（LAST_RELEASE_FETCH_AT，那一輪開始的時間）是否還不到排程間隔。

    排程以外的觸發看它：這個 app 每次開啟都會觸發一次抓取，否則 3 小時的排程在「開一小時就關掉」
    的使用方式下可能一次都跑不到；背景收集器每小時也會叫一次。反覆開關、或 App 開著時收集器再抓一遍，
    都是把追蹤清單的每個 repo 重掃一次，所以記一個時間戳來擋。排程自己那一輪不看：記的是開始的時間，
    下一輪觸發時常常只差幾毫秒不到一個間隔，看了就會隔一輪才抓一次。
    時間戳沒有、解析失敗、或在未來（寫下時系統時鐘快了、之後校正回來）一律當成「該抓了」——寧可多抓一次，
    也不要因為一個壞掉的字串讓這個功能永遠靜默，或因為時鐘調回來，要等真實時間追過它、再過一個間隔才抓。
    """
    raw = get_setting(AppSettingKey.LAST_RELEASE_FETCH_AT, db)
    if not raw:
        return False
    try:
        # 記的是 naive 的 UTC；帶時區的也換成 UTC 再比，跟 check_coverage 讀同一個值時一樣
        last = as_naive_utc(datetime.fromisoformat(raw))
    except (ValueError, OverflowError):
        # OverflowError：讀得懂、但換成 UTC 時超出 datetime 的範圍
        logger.warning(f"[版本] 無法解析上次抓取時間 {raw!r}，視為需要重抓")
        return False
    elapsed = (utc_now() - last).total_seconds()
    return 0 <= elapsed < within_minutes * 60


async def fetch_all_releases(db: Session) -> dict[str, int]:
    """為追蹤清單中所有 repo 抓取最新版本。

    網路併發、DB 寫入序列：先把所有 repo 的查詢跑完，再依序寫入。
    寫入不能一起併發，理由見 _ReleaseTarget。

    碰到 GitHub 限流或授權失效（401）就停下這一輪。剩下的只會拿到同一個錯誤，而且：
    - 限流時繼續送，GitHub 文件說可能讓存取被封鎖
    - 無效的驗證送多了，GitHub 會暫時連正確的 token 也拒絕
    token 已經被拒絕過（GitHubService.token_rejected）時整輪不送。被 core 配額限流時記下到什麼時候
    （note_core_rate_limit），之後的背景工作在那之前不送。

    抓取時間（LAST_RELEASE_FETCH_AT，見 fetched_recently）：
    - 確實檢查到至少一個 repo 才記；記了之後，App 啟動與背景收集器在間隔內不再抓。中途被停下時，已經檢查到的照記、
      沒送出的等下一個間隔
    - 一個都沒檢查到時不記，下次觸發再抓
    - 追蹤清單空著（沒有送出任何請求）時也不記：記了的話，之後加入的第一批在間隔內重開 app、背景收集器執行都不會抓
    - 記的是開始的時間：抓取的對象在開始時就定了，之後才加入的這一輪沒有抓（畫面靠它分哪些專案還沒檢查過，見 check_coverage）
    """
    started = utc_now()
    # noinspection PyTypeChecker
    repos: list[Repo] = db.query(Repo).all()
    targets = [
        _ReleaseTarget(
            int(r.id), str(r.owner), str(r.name), str(r.full_name),
            int(r.github_id) if r.github_id is not None else None,
        )
        for r in repos
    ]

    gh = get_github_service()
    sem = asyncio.Semaphore(RELEASE_FETCH_CONCURRENCY)
    rate_limited = asyncio.Event()
    auth_rejected = asyncio.Event()
    if gh.token_rejected:
        auth_rejected.set()

    async def _fetch_one(
        t: _ReleaseTarget,
    ) -> tuple[_ReleaseTarget, dict[str, Any] | None, Exception | None]:
        async with sem:
            if rate_limited.is_set() or auth_rejected.is_set():
                return t, None, _NotSent()
            try:
                # 用 GitHub 上現在的名稱抓：過期的舊名可能已經是別人的 repo，抓到的版本會存成這一列的
                owner, name = await _current_name(gh, t)
                # 確認身分的這段時間裡，別的 repo 可能已經被限流或拒絕
                if rate_limited.is_set() or auth_rejected.is_set():
                    return t, None, _NotSent()
                return t, await gh.get_latest_release(owner, name), None
            except GitHubNotFoundError:
                # 用 id 也找不到（名稱查不到，或查到的是別人）＝這個 repo 在 GitHub 上已經不在：
                # 當成沒有發過版，跟 releases/latest 回 404 同一個意思
                return t, None, None
            except GitHubRateLimitError as exc:
                rate_limited.set()
                return t, None, exc
            except GitHubAPIError as exc:
                if exc.status_code == 401:
                    auth_rejected.set()
                return t, None, exc
            except Exception as exc:  # 安全網：單一 repo 失敗不中斷整個 batch
                return t, None, exc

    fetched = await asyncio.gather(*(_fetch_one(t) for t in targets))

    new_count = 0
    without_releases = 0
    errors = 0
    not_sent = 0
    # 確實檢查到的：抓到並存下版本，或確認沒有發過版
    checked = 0

    for target, release, error in fetched:
        if isinstance(error, _NotSent):
            not_sent += 1
            errors += 1
            continue
        if error is not None:
            errors += 1
            logger.error(
                f"[版本] 抓取 {target.full_name} 最新版本失敗: {error}", exc_info=error
            )
            continue
        if release is None:
            without_releases += 1
            checked += 1
            continue
        try:
            if store_release(target, release, db):
                new_count += 1
            db.commit()
            checked += 1
        except SQLAlchemyError as e:
            db.rollback()
            errors += 1
            logger.exception(f"[版本] {target.full_name} 版本訊號儲存失敗: {e}")

    note_core_rate_limit((error for _, _, error in fetched), db)
    if not_sent:
        reason = "速率限制" if rate_limited.is_set() else "拒絕了 token（401）"
        logger.warning(f"[版本] GitHub {reason}，這一輪還有 {not_sent} 個 repo 沒有抓")
    if checked:
        set_setting(AppSettingKey.LAST_RELEASE_FETCH_AT, started.isoformat(), db)

    return {
        "repos_processed": len(repos),
        "new_releases": new_count,
        "repos_without_releases": without_releases,
        "errors": errors,
        "rate_limited": int(rate_limited.is_set()),
        "auth_rejected": int(auth_rejected.is_set()),
    }
