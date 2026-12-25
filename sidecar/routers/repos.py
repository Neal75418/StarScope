"""
追蹤清單 API 端點，管理 GitHub repo。
"""

import json
import logging
import re
from datetime import datetime

import httpx
from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from fastapi.responses import JSONResponse
from typing import Annotated, Literal

from pydantic import BaseModel, Field
from sqlalchemy import func, or_
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from constants import (
    SignalType,
    GITHUB_USERNAME_PATTERN,
    GITHUB_REPO_NAME_PATTERN,
    MAX_OWNER_LENGTH,
    MAX_REPO_NAME_LENGTH,
    MAX_REPOS_PER_PAGE,
)
from dataclasses import asdict

from db import get_db, Repo, RepoSnapshot
from db.soft_delete import include_archived, restore
from middleware.rate_limit import limiter
from routers.dependencies import get_repo_or_404
from schemas import (
    RepoCreate,
    RepoWithSignals,
    RepoListResponse,
    BatchRepoCreate,
    BatchImportResult,
)
from schemas.repo import BatchAddFailure, BatchFailureCode
from schemas.response import ApiResponse, success_response
from services.github import (
    GitHubAPIError,
    GitHubNotFoundError,
    GitHubRateLimitError,
    GitHubService,
    get_github_service,
    get_repo_by_name_or_id,
    github_rejection_code,
    note_core_rate_limit,
)
from services.queries import build_category_map, build_signal_map, build_snapshot_map
from services.settings import TokenUnreadableError, get_setting, set_setting
from services.star_sync import (
    RESOLVE_MAX_NAMES_PER_REQUEST,
    confirm_sync_lock,
    ensure_github_writable,
    read_star_sync_outcome,
    release_sync_lock,
    save_star_sync_outcome,
    sync_is_running,
    sync_starred_repos,
    try_hold_sync_lock,
)
from utils.time import utc_now
from db.models import AppSettingKey
from services.digest import lower_cursor_to_existing
from services.context_fetcher import latest_context_signal_written_at
from services.alerts import latest_triggered_alert_at
from services.check_coverage import unchecked_repos
from services.snapshot import (
    create_or_update_snapshot,
    latest_snapshot_written_at,
    rename_to_github,
    update_repo_from_github,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api", tags=["repos"])


def _validate_github_identifier(owner: str, name: str) -> None:
    """
    驗證 GitHub owner 與 repo 名稱以防止 SSRF 攻擊。
    驗證失敗時拋出 HTTPException。
    """
    if len(owner) > MAX_OWNER_LENGTH:
        raise HTTPException(
            status_code=400,
            detail=f"Owner name too long (max {MAX_OWNER_LENGTH} characters)"
        )
    if len(name) > MAX_REPO_NAME_LENGTH:
        raise HTTPException(
            status_code=400,
            detail=f"Repository name too long (max {MAX_REPO_NAME_LENGTH} characters)"
        )

    if not re.match(GITHUB_USERNAME_PATTERN, owner):
        raise HTTPException(
            status_code=400,
            detail="Invalid GitHub username format"
        )

    if not re.match(GITHUB_REPO_NAME_PATTERN, name):
        raise HTTPException(
            status_code=400,
            detail="Invalid repository name format"
        )


def _create_repo_from_github(owner: str, name: str, github_data: dict) -> Repo:
    """從 GitHub API 回傳資料建立 Repo ORM 物件。

    名稱以回應為準，不是以輸入為準：用舊名新增改名過的 repo 時，請求會被 301
    導向，回應描述的是新名字。沿用輸入的字串會讓那一列帶著一個已經不存在的名稱，
    之後每次抓取都得靠導向撐著——而舊名總有一天會被別人佔走。
    """
    full_name = github_data.get("full_name") or f"{owner}/{name}"
    owner = (github_data.get("owner") or {}).get("login") or owner
    name = github_data.get("name") or name
    return Repo(
        owner=owner,
        name=name,
        full_name=full_name,
        url=f"https://github.com/{full_name}",
        description=github_data.get("description"),
        github_id=github_data.get("id"),
        default_branch=github_data.get("default_branch"),
        language=github_data.get("language"),
        topics=json.dumps(github_data.get("topics", [])) if github_data.get("topics") else None,
        created_at=datetime.fromisoformat(github_data["created_at"].replace("Z", "+00:00")) if github_data.get("created_at") else None,
    )


def _build_repo_with_signals(
    repo: Repo,
    snapshot: RepoSnapshot | None,
    observed: RepoSnapshot | None,
    signals: dict[str, float | int],
    category_ids: list[int],
) -> RepoWithSignals:
    """從預先抓取的資料建立 RepoWithSignals 回應。

    snapshot 是最新一列，observed 是最新的抓取寫下的列（RepoSnapshot.observed）：星數取前者（回填的星數也是那天的），
    forks 與抓取時間取後者（回填的列寫 0 與回填當下）。
    """
    return RepoWithSignals(
        id=repo.id,
        owner=repo.owner,
        name=repo.name,
        full_name=repo.full_name,
        url=repo.url,
        description=repo.description,
        language=repo.language,
        github_id=repo.github_id,
        added_at=repo.added_at,
        updated_at=repo.updated_at,
        stars=snapshot.stars if snapshot else None,
        forks=observed.forks if observed else None,
        stars_delta_1d=signals.get(SignalType.STARS_DELTA_1D),
        stars_delta_7d=signals.get(SignalType.STARS_DELTA_7D),
        stars_delta_30d=signals.get(SignalType.STARS_DELTA_30D),
        velocity=signals.get(SignalType.VELOCITY),
        acceleration=signals.get(SignalType.ACCELERATION),
        trend=int(signals.get(SignalType.TREND, 0)) if SignalType.TREND in signals else None,
        forks_delta_7d=signals.get(SignalType.FORKS_DELTA_7D),
        forks_delta_30d=signals.get(SignalType.FORKS_DELTA_30D),
        issues_delta_7d=signals.get(SignalType.ISSUES_DELTA_7D),
        issues_delta_30d=signals.get(SignalType.ISSUES_DELTA_30D),
        last_fetched=observed.fetched_at if observed else None,
        category_ids=category_ids,
    )


def _repos_with_signals(db: Session, repos: list[Repo]) -> list[RepoWithSignals]:
    """一批 repo 各自的 RepoWithSignals，順序同 repos。快照、觀測列、訊號、分類各查一次，跟筆數無關。"""
    # noinspection PyTypeChecker
    repo_ids: list[int] = [r.id for r in repos]
    snapshot_map = build_snapshot_map(db, repo_ids)
    observed_map = build_snapshot_map(db, repo_ids, observed_only=True)
    signal_map = build_signal_map(db, repo_ids)
    category_map = build_category_map(db, repo_ids)

    # noinspection PyTypeChecker
    return [
        _build_repo_with_signals(
            repo,
            snapshot_map.get(repo.id),
            observed_map.get(repo.id),
            signal_map.get(repo.id, {}),
            category_map.get(repo.id, []),
        )
        for repo in repos
    ]


def get_repo_with_signals(repo: Repo, db: Session) -> RepoWithSignals:
    """從 Repo model 建立單一 repo 的 RepoWithSignals 回應。"""
    return _repos_with_signals(db, [repo])[0]


def _build_repo_list_response(
    db: Session,
    page: int | None = None,
    per_page: int | None = None,
) -> RepoListResponse:
    """建立含所有 repo 及其訊號的 RepoListResponse。支援可選分頁。"""
    query = db.query(Repo).order_by(Repo.added_at.desc())
    total = query.count()

    if total == 0:
        return RepoListResponse(repos=[], total=0)

    # 沒帶分頁參數時回全部：前端一次讀整份追蹤清單
    if page is not None and per_page is not None:
        offset = (page - 1) * per_page
        # noinspection PyTypeChecker
        repos: list[Repo] = query.offset(offset).limit(per_page).all()
        total_pages = (total + per_page - 1) // per_page
    else:
        # noinspection PyTypeChecker
        repos = query.all()
        total_pages = None

    return RepoListResponse(
        repos=_repos_with_signals(db, repos),
        total=total,
        page=page,
        per_page=per_page,
        total_pages=total_pages,
    )


@router.get("/repos", response_model=ApiResponse[RepoListResponse])
def list_repos(
    db: Annotated[Session, Depends(get_db)],
    page: Annotated[int | None, Query(ge=1, description="Page number (omit for all results)")] = None,
    per_page: Annotated[int | None, Query(ge=1, le=MAX_REPOS_PER_PAGE, description="Items per page")] = None,
) -> dict:
    """
    列出追蹤清單中的所有 repo 及其最新訊號。
    使用批次查詢避免 N+1 問題。
    可選分頁：提供 page + per_page 啟用。
    """
    if (page is None) != (per_page is None):
        raise HTTPException(
            status_code=400,
            detail="Both 'page' and 'per_page' must be provided together for pagination",
        )

    repo_list = _build_repo_list_response(db, page=page, per_page=per_page)

    return success_response(
        data=repo_list,
        message=None
    )


def _find_tracked_or_archived(db: Session, full_name: str, github_id: int | None = None) -> Repo | None:
    """追蹤清單裡（含封存）同一個 repo 的那一列。

    名稱不分大小寫比對（GitHub 不分）：使用者輸入的大小寫跟那一列不同也認得出來，已在追蹤的不用先問 GitHub。
    有 github_id 時也比對它：本機那一列可能還是改名前的名稱。
    """
    same = [func.lower(Repo.full_name) == full_name.lower()]
    if github_id is not None:
        same.append(Repo.github_id == github_id)
    # 必須看得到封存的列：full_name 是唯一鍵，看不到就會一路往下打 GitHub 再 INSERT 撞鍵回 500
    query = include_archived(db.query(Repo)).filter(or_(*same))
    if github_id is not None:
        # 兩列都符合時先認 id 相符的：名稱相符的可能是另一個 repo（它的舊名被佔走）
        query = query.order_by((Repo.github_id == github_id).desc())
    # 其次認追蹤中的：同一個 github_id 有兩列（一列在追蹤、一列封存）時回追蹤中的那列，不去復原封存的那列
    found: Repo | None = query.order_by(Repo.unstarred_at.isnot(None), Repo.id).first()
    return found


def _github_owner_name(github_data: dict, owner: str, name: str) -> tuple[str, str]:
    """GitHub 回應裡的正式 owner 與名稱；沒有時用傳進來的。"""
    return (github_data.get("owner") or {}).get("login") or owner, github_data.get("name") or name


class RepoNameHeldError(Exception):
    """要加入的名稱被本機另一列（另一個 repo、名稱過期）佔著，又讓不開。重試不會好：要先刪掉或處理那一列。"""

    def __init__(self, full_name: str) -> None:
        super().__init__(f"Another repository in your watchlist or archive still uses the name {full_name}")
        self.full_name = full_name


async def _move_aside(repo: Repo, github: GitHubService, db: Session) -> None:
    """名稱過期、佔著別的 repo 名稱的那一列：用 github_id 問它現在叫什麼，改過去讓出名稱。

    問不到（GitHub 上已經刪掉）或改不過去時丟 RepoNameHeldError，什麼都不寫：讓出不了名稱就建不了新列，
    而把它當成要加的那個 repo 復原，會 star 到別人的 repo。改名只在記憶體裡（session 不 autoflush），
    呼叫端到 GitHub 加星之後、建新列之前才 flush：flush 了 SQLite 就拿著寫入鎖，不能帶著它等網路。
    之後的 star 失敗時由呼叫端 rollback 丟掉
    """
    try:
        current = await github.get_repo_by_id(int(repo.github_id))
    except GitHubNotFoundError:
        current = None
    if current is None or not rename_to_github(repo, current, db):
        raise RepoNameHeldError(repo.full_name)


async def _current_name_on_github(repo: Repo, github: GitHubService) -> tuple[str, str, dict | None]:
    """寫 GitHub 用的名稱。本機名稱可能過期（封存的列不會被抓取；抓取時發現改名了，新名稱被本機另一列佔著就先不改），
    有 github_id 時用它問 GitHub 現在叫什麼，連同回應一起回傳（給呼叫端改名）；沒有 github_id 的舊資料問不了，用本機的名稱。
    """
    if repo.github_id is None:
        return repo.owner, repo.name, None
    current = await github.get_repo_by_id(int(repo.github_id))
    owner, name = _github_owner_name(current, repo.owner, repo.name)
    return owner, name, current


async def _add_or_restore_repo(
    owner: str, name: str, github: GitHubService, db: Session
) -> tuple[Repo, Literal["created", "restored", "already_tracked"]]:
    """把 repo 放進追蹤清單：新的建列，封存的復原，已在追蹤的原樣回傳。

    單筆與批次加入共用這一份，封存的 repo 兩邊才會一樣復原：批次加入只略過的話，
    追蹤清單上沒有它、從批次加入又加不回來。
    GitHub 例外、RepoNameHeldError 與 TokenUnreadableError 往外拋、由呼叫端回報；拋出時本機的改動都還沒送出（讓開名稱的改名
    只在記憶體），呼叫端 rollback 或請求結束時丟掉。
    """
    existing = _find_tracked_or_archived(db, f"{owner}/{name}")
    if existing is not None and existing.unstarred_at is None:
        return existing, "already_tracked"
    ensure_github_writable(github, db)

    # 對不上任何一列（可能是改名前的舊名，或本機那一列還是舊名），或對上的是封存的列：封存的列不會被抓取，
    # 名稱可能停在好幾個月前，舊名可能已經是別的 repo 的。先讀 GitHub 拿這個名稱現在的正式名稱與 id 再找一次；
    # star 也用 GitHub 回的正式名稱，不靠舊名的導向
    github_data = await github.get_repo(owner, name)
    star_owner, star_name = _github_owner_name(github_data, owner, name)
    incoming_id = github_data.get("id")
    existing = _find_tracked_or_archived(db, github_data.get("full_name") or f"{owner}/{name}", incoming_id)
    if (existing is not None and existing.github_id is not None and incoming_id is not None
            and existing.github_id != incoming_id):
        # 只有名稱相符、id 不同：那一列是另一個 repo，它的舊名現在是這個 repo 的。不能把它當成這個 repo 復原；
        # 先把它改回它自己現在的名稱讓出名稱，再建新的一列
        await _move_aside(existing, github, db)
        existing = None
    if existing is not None and existing.unstarred_at is None:
        return existing, "already_tracked"

    # 先寫 GitHub 再改本機（新建與復原都一樣）。反向順序會在寫入失敗時留下本機有、遠端沒有的狀態，
    # 而下一次同步會把它判成「使用者取消了 star」而封存——加進去的東西自己消失。
    #
    # 沒有 token 時只改本機：star 寫入需要認證，但讀取可以匿名。這不會造成漂移，
    # 因為同步在沒有 token 時同樣不執行；等到日後連結帳號，那一次就是「首次同步」，
    # 而首次同步不自動封存，會把這些列出來讓使用者決定。
    starred_now = False
    if github.can_write:
        await github.star_repo(star_owner, star_name)
        starred_now = True

    if existing is not None:
        # 封存的列＝使用者取消過又反悔。復原同一列（快照、訊號、分類、警報規則都還在），
        # 而不是回「已經在追蹤清單」——追蹤清單上沒有它、從加入這邊又加不回來。名稱順便改成 GitHub 上現在的；
        # 沒有 github_id 的舊列順便補上，之後的寫入才能用 id 確認身分
        rename_to_github(existing, github_data, db)
        if existing.github_id is None and incoming_id is not None:
            existing.github_id = incoming_id
        restore(existing)
        db.commit()
        db.refresh(existing)
        return existing, "restored"

    repo = _create_repo_from_github(owner, name, github_data)
    if starred_now:
        # PUT 回 204 空 body，拿不到 GitHub 的精確時間，但「剛剛」是夠好的近似，
        # 下次同步會用 GitHub 的值覆蓋。留 NULL 的話，使用者若馬上又取消追蹤，
        # 那一列就永遠沒有收藏日期——而那是判斷去留的依據。
        repo.starred_at = utc_now()
    try:
        # 先送出讓位的改名（_move_aside 只在記憶體改）再 INSERT：新列要用它讓出的名稱，不依賴 flush 內部的排序
        db.flush()
        db.add(repo)
        db.flush()
    except IntegrityError:
        # 同一個 repo 的另一個加入請求（等不到回應後再送一次、star 同步同時建列）兩邊都先查到沒有，在我們等 GitHub 加星時先建好了：
        # 照「已經在追蹤清單」回，不是 500（畫面會說沒加入，其實已經加入）。找到的不是同一個 repo 就照原樣拋出
        db.rollback()
        winner = _find_tracked_or_archived(db, github_data.get("full_name") or f"{owner}/{name}", incoming_id)
        if (winner is None or winner.unstarred_at is not None
                or (winner.github_id is not None and incoming_id is not None and winner.github_id != incoming_id)):
            raise
        return winner, "already_tracked"
    db.refresh(repo)

    # 建立初始快照（使用共用服務確保欄位映射一致）
    create_or_update_snapshot(repo, github_data, db)
    db.commit()
    return repo, "created"


@router.post("/repos", response_model=ApiResponse[RepoWithSignals], status_code=status.HTTP_201_CREATED)
async def add_repo(
    repo_input: RepoCreate, db: Annotated[Session, Depends(get_db)]
) -> dict | JSONResponse:
    """
    將新 repo 加入追蹤清單。
    可提供 owner+name 或 GitHub URL。
    """
    try:
        owner, name = repo_input.get_owner_name()
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))

    # 驗證輸入以防止 SSRF
    _validate_github_identifier(owner, name)

    # GitHub 例外由 main.py 中的全域例外處理器處理
    repo, outcome = await _add_or_restore_repo(owner, name, get_github_service(), db)
    if outcome == "already_tracked":
        # 不用 HTTPException：它帶不了 code，而前端要靠 code 說「已經在追蹤清單」而不是「沒有加入」
        return JSONResponse(
            status_code=400,
            content={
                "detail": f"Repository {repo.full_name} is already in your watchlist",
                "code": "ALREADY_TRACKED",
            },
        )

    return success_response(
        data=get_repo_with_signals(repo, db),
        message=f"Repository {repo.full_name} {'restored to' if outcome == 'restored' else 'added to'} watchlist"
    )


@router.post("/repos/fetch-all", response_model=ApiResponse[RepoListResponse])
@limiter.limit("5/minute")
async def fetch_all_repos(request: Request, db: Annotated[Session, Depends(get_db)]) -> dict:
    """
    抓取追蹤清單中所有 repo 的最新資料。

    跟排程走同一份實作（services/scheduler.py 的 fetch_all_repos_holding_lock）：一個 repo 失敗只算它失敗、
    遇到限流或 token 被拒（401）就停下這一輪、失敗的不重試（等下一輪排程再抓），並更新診斷頁的抓取時間與早期訊號。
    與排程共享 fetch_all_lock，防止兩個全量抓取同時跑。
    """
    _ = request  # 由 @limiter.limit decorator 隱式使用

    from services.scheduler import fetch_all_lock, fetch_all_repos_holding_lock

    # 409 而不是 200：一個「我沒做」的成功回應，跟「做完了」在呼叫端長得一模一樣
    # （前端的 apiCall 只取 data，message 會被丟掉），畫面因此會謊稱抓取已完成
    if fetch_all_lock.locked():
        raise HTTPException(status_code=409, detail="Fetch already in progress")

    async with fetch_all_lock:
        counts = await fetch_all_repos_holding_lock(skip_recent_minutes=0)

    if "job_error" in counts:
        # 整輪層級的資料庫錯誤（個別 repo 的失敗都算在 errors 裡）：多半發生在讀追蹤清單時，迴圈中途也可能，
        # 那時前面的 repo 可能已經寫入。回成功的話畫面會謊稱已更新
        raise HTTPException(status_code=500, detail="Refresh failed")

    success_count = int(counts["success"])
    failed_count = int(counts["errors"])
    repo_list = _build_repo_list_response(db)
    repo_list.success_count = success_count
    repo_list.failed_count = failed_count
    return success_response(
        data=repo_list,
        message=f"Refreshed {success_count} repositories" + (f", {failed_count} failed" if failed_count > 0 else "")
    )


@router.post("/repos/batch", response_model=ApiResponse[BatchImportResult])
@limiter.limit("5/minute")
async def batch_add_repos(
    batch: BatchRepoCreate,
    request: Request,
    db: Annotated[Session, Depends(get_db)],
) -> dict:
    """
    批次將多個 repo 加入追蹤清單。
    已在追蹤的 repo 會被跳過、封存的會復原（同單筆加入），失敗的不會中斷整個批次。
    GitHub 說限流之後，後面的不再送出（GitHub 文件：限流時繼續送可能讓整合被封鎖），
    只看本機：已在追蹤清單的照樣算略過，其餘算沒有加入，回應的 rate_limited 說明是限流停下的。
    GitHub 不接受 token（401）之後也一樣（後面帶的是同一個 token；無效的驗證送多了，GitHub 會暫時連正確的 token 也拒絕），
    沒加入的原因是 GITHUB_AUTH_FAILED。
    """
    _ = request  # 由 @limiter.limit decorator 隱式使用
    github = get_github_service()

    success = 0
    skipped = 0
    failures: list[BatchAddFailure] = []
    rate_limited = False
    # 停下之後，沒在追蹤清單的那些記成這個原因
    stopped_code: BatchFailureCode | None = None

    for repo_input in batch.repos:
        try:
            owner, name = repo_input.get_owner_name()
        except ValueError:
            # schema 已經要求 owner＋name 或 GitHub 網址，正常走不到；名稱就用拿得到的那幾段
            raw = repo_input.url or "/".join(p for p in (repo_input.owner, repo_input.name) if p)
            failures.append(BatchAddFailure(full_name=raw, code="INVALID_NAME"))
            continue

        full_name = f"{owner}/{name}"

        try:
            _validate_github_identifier(owner, name)
        except HTTPException:
            # 網址只驗了形狀，裡面的 owner／name 到這裡才驗
            failures.append(BatchAddFailure(full_name=full_name, code="INVALID_NAME"))
            continue

        if stopped_code is not None:
            existing = _find_tracked_or_archived(db, full_name)
            if existing is not None and existing.unstarred_at is None:
                skipped += 1
            else:
                failures.append(BatchAddFailure(full_name=full_name, code=stopped_code))
            continue

        try:
            _, outcome = await _add_or_restore_repo(owner, name, github, db)
        except TokenUnreadableError:
            # 讀不到 Keyring、不能只改本機（見 ensure_github_writable）：第一筆要寫 GitHub 的就停在這裡，前面的都不用寫
            # （已在追蹤、名稱不對），一筆都還沒加。整批回 503 TOKEN_UNREADABLE，不逐筆記成 UNEXPECTED：逐筆記的話每一筆都會再讀一次 Keyring
            raise
        except RepoNameHeldError:
            failures.append(BatchAddFailure(full_name=full_name, code="NAME_HELD"))
            db.rollback()
            continue
        except GitHubNotFoundError:
            failures.append(BatchAddFailure(full_name=full_name, code="GITHUB_NOT_FOUND"))
            db.rollback()
            continue
        except GitHubRateLimitError as e:
            rate_limited = True
            stopped_code = "GITHUB_RATE_LIMIT"
            failures.append(BatchAddFailure(full_name=full_name, code="GITHUB_RATE_LIMIT"))
            db.rollback()
            # 例外在這裡接住、不經過 main.py 的 handler：自己記下到什麼時候（rollback 之後，commit 的只有這一筆設定）
            note_core_rate_limit([e], db)
            continue
        except GitHubAPIError as e:
            logger.warning(f"[批次加入] {full_name} GitHub 失敗: {e}")
            code = github_rejection_code(e) or "GITHUB_UNAVAILABLE"
            if e.status_code == 401:
                stopped_code = code
            failures.append(BatchAddFailure(full_name=full_name, code=code))
            db.rollback()
            continue
        except httpx.TransportError as e:
            logger.warning(f"[批次加入] {full_name} 連不上 GitHub: {e!r}")
            failures.append(BatchAddFailure(full_name=full_name, code="GITHUB_UNAVAILABLE"))
            db.rollback()
            continue
        except Exception:
            logger.exception(f"[批次加入] {full_name} 未預期錯誤")
            failures.append(BatchAddFailure(full_name=full_name, code="UNEXPECTED"))
            db.rollback()
            continue

        if outcome == "already_tracked":
            skipped += 1
        else:
            success += 1

    return success_response(
        data=BatchImportResult(
            total=len(batch.repos),
            success=success,
            skipped=skipped,
            failed=len(failures),
            failures=failures,
            rate_limited=rate_limited,
        ),
    )


@router.get("/repos/archived", response_model=ApiResponse[RepoListResponse])
def list_archived(db: Annotated[Session, Depends(get_db)]) -> dict:
    """已取消 star 但資料仍保留的 repo。

    必須宣告在 /repos/{repo_id} 之前：FastAPI 依宣告順序比對，
    排在後面的話 "archived" 會被當成 repo_id 解析而回 422。
    """
    rows = (include_archived(db.query(Repo))
            .filter(Repo.unstarred_at.isnot(None))
            .order_by(Repo.unstarred_at.desc()).all())
    return success_response(RepoListResponse(repos=_repos_with_signals(db, rows), total=len(rows)))


@router.get("/repos/{repo_id}", response_model=ApiResponse[RepoWithSignals])
def get_repo(repo_id: int, db: Annotated[Session, Depends(get_db)]) -> dict:
    """
    依 ID 取得單一 repo 及其訊號。
    """
    repo = get_repo_or_404(repo_id, db)
    repo_with_signals = get_repo_with_signals(repo, db)
    return success_response(data=repo_with_signals)


@router.post("/repos/{repo_id}/unstar", response_model=ApiResponse[dict])
async def unstar_repo_endpoint(repo_id: int, db: Annotated[Session, Depends(get_db)]) -> dict:
    """取消追蹤：在 GitHub 取消 star，本機封存。不刪任何資料。

    先寫 GitHub 才改本機，理由同 _add_or_restore_repo：反向順序會在遠端失敗時讓本機與 GitHub
    不一致，而且沒有任何跡象。
    """
    repo = get_repo_or_404(repo_id, db)
    github = get_github_service()
    # 無 token 時只改本機，理由同 _add_or_restore_repo：寫入需要認證，而同步在無 token 時
    # 同樣不執行，所以不會產生漂移。讀不到 Keyring 時不一定是沒連結，見 ensure_github_writable
    ensure_github_writable(github, db)
    if github.can_write:
        # 本機名稱可能過期（改名被本機另一列擋著時先保留舊名），舊名又可能已經是別人的 repo：用舊名取消 star
        # 會取消到別人的（例如使用者剛加星、被這一列擋著加不進來的那個）。用 github_id 問現在的名稱（同 restar）；
        # GitHub 上已經沒有這個 repo 就沒有 star 可取消，只封存本機
        try:
            star_owner, star_name, current = await _current_name_on_github(repo, github)
        except GitHubNotFoundError:
            current = None
        else:
            await github.unstar_repo(star_owner, star_name)
            if current:
                rename_to_github(repo, current, db)
    repo.unstarred_at = utc_now()
    db.commit()
    return success_response({"archived": repo_id})


@router.post("/repos/{repo_id}/restar", response_model=ApiResponse[dict])
async def restar_repo(repo_id: int, db: Annotated[Session, Depends(get_db)]) -> dict:
    """從封存清單復原：重新 star 並清除封存標記。快照與訊號原本就還在。

    封存的列不會被抓取，名稱可能停在好幾個月前，舊名可能已經被別的 repo 佔走：有 github_id 時先用它問
    GitHub 現在叫什麼，star 那個名稱、這一列也改過去。沒有 github_id 的舊資料問不了，照舊用本機的名稱。
    """
    repo = get_repo_or_404(repo_id, db, allow_archived=True)
    github = get_github_service()
    ensure_github_writable(github, db)
    if github.can_write:
        star_owner, star_name, current = await _current_name_on_github(repo, github)
        await github.star_repo(star_owner, star_name)
        if current:
            rename_to_github(repo, current, db)
    restore(repo)
    db.commit()
    return success_response({"restored": repo_id})


@router.delete("/repos/{repo_id}", status_code=status.HTTP_204_NO_CONTENT)
def remove_repo(repo_id: int, db: Annotated[Session, Depends(get_db)]) -> None:
    """永久刪除。

    連同快照、訊號、context signals、early signals 與**警示規則**一併 cascade
    刪除，不可復原。只接受已封存的 repo——取消追蹤請用 /unstar，那個保留資料。
    這道限制是為了讓不可逆的操作只能從封存清單發動，而不是追蹤清單上的一次誤點。
    """
    repo = get_repo_or_404(repo_id, db, allow_archived=True)
    if repo.unstarred_at is None:
        raise HTTPException(
            status_code=400,
            detail="Repository is still tracked; unstar it before deleting")
    db.delete(repo)
    db.commit()
    # cascade 刪掉它的 context／early signals 與 triggered_alerts；之後的新列會重用 id
    lower_cursor_to_existing(db)
    return None


@router.post("/repos/{repo_id}/fetch", response_model=ApiResponse[RepoWithSignals])
async def fetch_repo(repo_id: int, db: Annotated[Session, Depends(get_db)]) -> dict:
    """
    手動抓取 repo 的最新資料。
    寫入今天的快照（已經有就更新）並重新計算訊號。
    """
    repo = get_repo_or_404(repo_id, db)

    # 從 GitHub 抓取（例外由 main.py 全域處理器處理）。名稱查到別人或查不到時用 github_id 再查
    github = get_github_service()
    github_data = await get_repo_by_name_or_id(github, repo.owner, repo.name, repo.github_id)

    # 原子性更新中繼資料 + 快照 + 訊號
    update_repo_from_github(repo, github_data, db)

    repo_with_signals = get_repo_with_signals(repo, db)
    return success_response(
        data=repo_with_signals,
        message=f"Repository {repo.full_name} data refreshed"
    )


class SyncResultOut(BaseModel):
    added: int
    restored: int
    renamed: int
    archived: int
    skipped_reason: str | None
    # 首次同步時「app 裡有、GitHub 上沒有 star」的清單，由使用者決定去留
    pending_local_only: list[str] = []
    # GitHub 上新加星、但名稱被本機另一列佔著而這一輪沒有加入的。name_held：下次同步會再試；
    # name_held_by_deleted：佔名的那幾列在 GitHub 上都已經刪掉
    name_held: list[str] = []
    name_held_by_deleted: list[str] = []


class ResolvePayload(BaseModel):
    action: Literal["star", "archive"]
    # 處理時拿著同步的鎖，一批要在鎖過期之前做完（見 RESOLVE_MAX_NAMES_PER_REQUEST）：過期後被同步接手的話，
    # 這一批本機什麼都不寫、回 409
    full_names: list[str] = Field(max_length=RESOLVE_MAX_NAMES_PER_REQUEST)


class UncheckedReposOut(BaseModel):
    """追蹤中（沒封存）的 repo 有幾個還沒被各種檢查涵蓋過（見 services/check_coverage.py）。"""
    releases: int
    hn: int
    signals: int
    # 三種至少一種還沒涵蓋的
    any: int
    tracked: int


class SyncStatusOut(BaseModel):
    last_sync_at: str | None
    running: bool
    # 最新快照的寫入時間（見 latest_snapshot_written_at）。背景抓取（排程、launchd 收集器）不會通知前端：
    # 前端比對這個值，變了就重讀追蹤清單與儀表板
    last_snapshot_at: str | None
    # 最新情境訊號（HN、新版本）的寫入時間（見 latest_context_signal_written_at）：由另外的排程寫，快照時間不會變
    last_context_signal_at: str | None
    # 早期訊號最近一次偵測完成的時間（設定的原字串，見 AnomalyDetector.run_detection）。前端只比對變了沒、用來重讀訊號摘要：
    # 一輪抓取裡每個 repo 都剛抓過時快照時間不變，只有偵測做完
    last_signal_detection_at: str | None
    # 最晚觸發的警報的觸發時間（見 latest_triggered_alert_at）：警報檢查不改快照與情境訊號的時間，「自上次以來」靠它補上新的警報
    last_triggered_alert_at: str | None
    # 最近一次快照清理真的刪掉舊快照的時間（設定的原字串）：刪舊的不改最新快照的寫入時間，
    # 前端靠它重讀從快照算的畫面（範圍比保留天數長的圖表、回填的「已有歷史資料 (N 天)」）
    last_snapshot_cleanup_at: str | None
    # 畫面說「沒有新版本／HN／訊號」之前要知道現在追蹤的每個都檢查過：放這裡跟著每分鐘的輪詢，加入專案後也會重讀
    unchecked_repos: UncheckedReposOut
    # 最近一次同步（手動或背景）留給設定頁的清單，見 SyncResultOut 的同名欄位與 read_star_sync_outcome
    pending_local_only: list[str] = []
    name_held: list[str] = []
    name_held_by_deleted: list[str] = []


@router.post("/repos/sync", response_model=ApiResponse[SyncResultOut])
@limiter.limit("4/minute")
async def sync_stars(request: Request, db: Annotated[Session, Depends(get_db)]) -> dict:
    """把追蹤清單對齊 GitHub 的 star。

    限流理由：這支會逐頁抓取並可能建立上百列。連按不會更快：前一輪還在跑時，
    後來的直接回 skipped_reason 是 already_running 的結果。
    """
    _ = request  # 由 @limiter.limit decorator 隱式使用
    # 設定頁的手動同步。首次同步待決定的清單也存在後端、由同步狀態讀；處理完（resolve）才算完成（見 sync_starred_repos）
    github = get_github_service()
    if github.token_unreadable:
        # 使用者按的：讀不到 Keyring 時先重讀一次（可能跳出授權視窗），解鎖或允許之後按同步就做得到
        github.recheck_keyring()
    result = await sync_starred_repos(db, github)
    return success_response(SyncResultOut(**asdict(result)))


@router.get("/repos/sync/status", response_model=ApiResponse[SyncStatusOut])
def sync_status(db: Annotated[Session, Depends(get_db)]) -> dict:
    outcome = read_star_sync_outcome(db)
    return success_response(SyncStatusOut(
        last_sync_at=get_setting(AppSettingKey.LAST_STAR_SYNC_AT, db),
        # 不能用 bool(非空)：行程被殺時鎖會殘留，那樣會把過期的鎖也回報成同步中。
        # 過期規則只在 star_sync 一處定義，這裡重用。
        running=sync_is_running(db),
        last_snapshot_at=latest_snapshot_written_at(db),
        last_context_signal_at=latest_context_signal_written_at(db),
        last_signal_detection_at=get_setting(AppSettingKey.LAST_SIGNAL_DETECTION_AT, db),
        last_triggered_alert_at=latest_triggered_alert_at(db),
        last_snapshot_cleanup_at=get_setting(AppSettingKey.LAST_SNAPSHOT_CLEANUP_AT, db),
        unchecked_repos=UncheckedReposOut(**unchecked_repos(db)),
        pending_local_only=outcome.pending_local_only,
        name_held=outcome.name_held,
        name_held_by_deleted=outcome.name_held_by_deleted,
    ))


@router.post("/repos/sync/resolve", response_model=ApiResponse[dict])
async def resolve_local_only(payload: ResolvePayload,
                             db: Annotated[Session, Depends(get_db)]) -> dict | JSONResponse:
    """處理首次同步列出的「app 裡有、GitHub 上沒有 star」的 repo。

    star：在 GitHub 加星，本機留在追蹤清單。archive：封存本機那一列（資料保留）。
    兩者都由使用者明確選擇——首次同步刻意不自己決定。
    """
    github = get_github_service()
    if payload.action == "star":
        ensure_github_writable(github, db)
    if payload.action == "star" and not github.can_write:
        # 沒有 token 加不了 star：照樣當成處理過的話首次同步記成完成，下一輪反而把它們封存（跟使用者選的相反）
        return JSONResponse(
            status_code=409,
            content={"detail": "GitHub is not connected", "code": "GITHUB_NOT_CONNECTED"},
        )
    lock = try_hold_sync_lock(db)
    if lock is None:
        # 同步（或背景收集器那個行程的同步）正在跑：見 try_hold_sync_lock
        return JSONResponse(
            status_code=409,
            content={"detail": "A star sync is running", "code": "STAR_SYNC_RUNNING"},
        )
    try:
        handled_names: set[str] = set()
        # 沒處理的分兩種，畫面給的說法不同
        not_found: list[str] = []  # 本機用這個名稱找不到（列出之後被抓取改了名、或刪掉了）：按同步用現在的名稱重新列出
        not_on_github: list[str] = []  # GitHub 上已經找不到（刪掉、或設為私人）：加不了 star，只能封存
        # GitHub 的其他錯誤（限流、連不上、上游失敗）：停在那一筆，前面已經加星的照樣寫進去（改名、從待決清單拿掉），
        # 之後再把錯誤丟出去。整批丟掉的話，GitHub 上已經加了 star 的還留在清單、改名也沒寫，限流時每按一次都從頭重加
        stopped: GitHubAPIError | httpx.TransportError | None = None
        for full_name in payload.full_names:
            repo = include_archived(
                db.query(Repo)).filter(Repo.full_name == full_name).first()
            if repo is None:
                not_found.append(full_name)
                continue
            if payload.action == "star":
                # 先寫 GitHub 才算數，理由同 _add_or_restore_repo。名稱可能過期，先用 github_id 問現在叫什麼（同 restar）
                try:
                    star_owner, star_name, current = await _current_name_on_github(repo, github)
                    await github.star_repo(star_owner, star_name)
                except GitHubNotFoundError:
                    # 這一筆留在清單，繼續處理其他的：GitHub 上刪掉的本來就會落在這份清單裡，一筆 404 就整批失敗的話永遠處理不完
                    not_on_github.append(full_name)
                    continue
                except (GitHubAPIError, httpx.TransportError) as e:
                    stopped = e
                    break
                if current:
                    rename_to_github(repo, current, db)
                restore(repo)
            else:
                repo.unstarred_at = utc_now()
            handled_names.add(full_name)
        # 鎖還是自己的才寫（見 confirm_sync_lock）。做到鎖過期時同步可能已經接手、在加星做完之前拿了 starred：
        # 這裡再記下首次同步完成的話，那輪同步會把剛加星的封存。確認之後才接手的，拿 starred 已經在加星之後
        if not confirm_sync_lock(db, lock):
            db.rollback()
            return JSONResponse(
                status_code=409,
                content={"detail": "A star sync is running", "code": "STAR_SYNC_RUNNING"},
            )
        # 處理過的從待決清單拿掉。後端沒存清單時（剛連結、斷開、從沒同步過）不存一份：存著的同步結果代表帳號可能還連著
        # （見 ensure_github_writable），斷開之後畫面上留著的舊清單被按下去，不能變成「同步過」
        stored = get_setting(AppSettingKey.STAR_SYNC_OUTCOME, db) is not None
        outcome = read_star_sync_outcome(db)
        had_pending = bool(outcome.pending_local_only)
        outcome.pending_local_only = [n for n in outcome.pending_local_only if n not in handled_names]
        if stored:
            save_star_sync_outcome(outcome, db)  # 連同上面的改動一起 commit
        # 後端存的清單裡原本有、這次處理完了，首次同步才算完成（之後的同步才自動封存）：後端沒存清單或讀不懂時不算，
        # 畫面上留著的舊清單被按下去，不能讓新帳號的首次同步一次都沒跑就記成完成。沒記完成的由下一輪同步重算，
        # 清單是空的就由同步自己記。
        # 記上首次同步完成也是前端判斷逾時的清單動作後來做完了沒的依據（useStarSync 的 resolveDone）。
        # 連同列出清單的那個帳號：之後這個帳號的同步才自動封存（見 sync_starred_repos）
        if had_pending and not outcome.pending_local_only and get_setting(AppSettingKey.LAST_STAR_SYNC_AT, db) is None:
            if outcome.account_id is not None:
                set_setting(AppSettingKey.STAR_SYNC_BASELINE_ACCOUNT, str(outcome.account_id), db)
            set_setting(AppSettingKey.LAST_STAR_SYNC_AT, utc_now().isoformat() + "Z", db)
        db.commit()
        if stopped is not None:
            # 畫面重讀同步狀態，清單上剩下的就是還沒處理的
            raise stopped
        return success_response({"handled": len(handled_names), "not_found": not_found, "not_on_github": not_on_github})
    except BaseException:
        # 放鎖（release_sync_lock）會 commit 這個 session：先丟掉做到一半的改動（GitHub 上已經加的，下一輪同步重算時就不在清單裡）。
        # 被取消也一樣（asyncio.CancelledError 不是 Exception）：例如 uvicorn 被強制結束（連送兩次 SIGINT）時，收尾會取消
        # 還沒做完的請求，加星迴圈裡前幾筆已經改名、復原
        db.rollback()
        raise
    finally:
        release_sync_lock(db, lock)
