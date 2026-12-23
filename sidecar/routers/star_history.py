"""
Star 歷史 API 端點。
單一 repo 的歷史、所有追蹤 repo 的合計，以及從 GitHub 回填過去的星數（只限 ≤ 5000 stars 的 repo）。
"""

from collections import defaultdict
from datetime import datetime, date, timedelta
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from db.database import get_db
from db.models import RepoSnapshot
from routers.dependencies import get_repo_or_404
from schemas.response import ApiResponse, success_response
from services.github import get_github_service
from services.settings import TokenUnreadableError
from utils.time import utc_now

# 常數
MAX_STARS_FOR_BACKFILL = 5000
MAX_HISTORY_SNAPSHOTS = 5000  # get_star_history 查詢上限
ERROR_TOO_MANY_STARS = f"Repository has too many stars (>{MAX_STARS_FOR_BACKFILL}). Backfill is not available."
ERROR_GITHUB_NOT_CONNECTED = "Backfill needs a connected GitHub account: GitHub only lists stargazers to signed-in requests."

router = APIRouter(prefix="/api/star-history", tags=["star-history"])


# 回應 schema
class BackfillStatus(BaseModel):
    """回填操作的狀態。"""
    repo_id: int
    repo_name: str
    can_backfill: bool
    current_stars: int
    max_stars_allowed: int
    has_backfilled_data: bool
    backfilled_days: int
    # 回填新建的列（不是觀測列，見 RepoSnapshot.observed）：抓取不會讓它變多，前端逾時之後拿它確認回填後來做完了
    backfilled_rows: int
    message: str


class BackfillResult(BaseModel):
    """回填操作的結果。"""
    repo_id: int
    repo_name: str
    success: bool
    total_stargazers: int
    snapshots_created: int
    earliest_date: str | None  # ISO 格式日期字串
    latest_date: str | None  # ISO 格式日期字串
    message: str
    # 失敗的原因代碼，給前端說明用：message 是英文內部用語、不上畫面。成功時是 None
    code: Literal["TOO_MANY_STARS", "GITHUB_NOT_CONNECTED"] | None = None


class StarHistoryPoint(BaseModel):
    """Star 歷史中的一個資料點。"""
    date: date
    stars: int


class StarHistoryResponse(BaseModel):
    """完整 star 歷史回應。"""
    repo_id: int
    repo_name: str
    history: list[StarHistoryPoint]
    is_backfilled: bool
    total_points: int


class PortfolioHistoryPoint(BaseModel):
    """Portfolio 歷史中的一個日期資料點。"""
    date: date
    total_stars: int
    repo_count: int
    # 與前一個快照日相比新增的星數，只加總兩天都有快照的 repo。第一個點沒有前一天，為 None。
    # 不能用 total_stars 相減：新加入的 repo 會把它原本的全部星數算成當天的成長
    stars_gained: int | None


class PortfolioHistoryResponse(BaseModel):
    """所有追蹤 repo 的聚合 star 歷史。"""
    history: list[PortfolioHistoryPoint]
    total_points: int
    days: int


# Portfolio 歷史端點（必須在 /{repo_id} 之前定義以避免路由衝突）
@router.get("/portfolio", response_model=ApiResponse[PortfolioHistoryResponse])
def get_portfolio_history(
    db: Annotated[Session, Depends(get_db)],
    days: Annotated[int, Query(ge=7, le=365)] = 30,
) -> dict:
    """
    取得所有追蹤 repo 的聚合 star 歷史：依日期加總。
    儀表板的每日新增星數圖（DailyStarsChart）用其中的 stars_gained。
    """
    today = utc_now().date()
    cutoff = today - timedelta(days=days)

    # join Repo 讓 soft_delete 的封存條件排除封存 repo：取消追蹤之後總數要跟著下降，
    # 跟儀表板上其他只算追蹤中 repo 的數字一致
    # 只算 App 當天實際抓到的快照（RepoSnapshot.observed）。Star 歷史回填的列只在有人 star 的日子有資料，
    # App 沒開的那天會變成只有一個 repo 的「快照日」，跟前後取交集就把整個清單的成長算成那一個 repo 的
    rows = (
        db.query(RepoSnapshot.snapshot_date, RepoSnapshot.repo_id, RepoSnapshot.stars)
        .join(RepoSnapshot.repo)
        .filter(RepoSnapshot.snapshot_date >= cutoff, RepoSnapshot.observed)
        .all()
    )
    stars_by_date: dict[date, dict[int, int]] = defaultdict(dict)
    for snapshot_date, repo_id, stars in rows:
        stars_by_date[snapshot_date][repo_id] = stars

    history: list[PortfolioHistoryPoint] = []
    previous: dict[int, int] | None = None
    for snapshot_date in sorted(stars_by_date):
        current = stars_by_date[snapshot_date]
        gained = None if previous is None else sum(
            stars - previous[repo_id]
            for repo_id, stars in current.items()
            if repo_id in previous
        )
        history.append(PortfolioHistoryPoint(
            date=snapshot_date,
            total_stars=sum(current.values()),
            repo_count=len(current),
            stars_gained=gained,
        ))
        previous = current

    return success_response(data=PortfolioHistoryResponse(
        history=history,
        total_points=len(history),
        days=days,
    ))


# 輔助函式
def _parse_starred_at(starred_at: str | None) -> date | None:
    """將 ISO datetime 字串解析為 date。"""
    if not starred_at:
        return None
    try:
        return datetime.fromisoformat(starred_at.replace("Z", "+00:00")).date()
    except (ValueError, TypeError):
        return None


def _aggregate_stargazers_by_date(stargazers: list[dict]) -> dict[date, int]:
    """
    依日期彙總 stargazer，回傳每日累計 star 數。

    Args:
        stargazers: {"starred_at": "...", "user": {...}} 列表

    Returns:
        日期對應累計 star 數的字典
    """
    stars_per_day: dict[date, int] = defaultdict(int)

    for sg in stargazers:
        starred_at = sg.get("starred_at")
        star_date = _parse_starred_at(starred_at)
        if star_date:
            stars_per_day[star_date] += 1

    if not stars_per_day:
        return {}

    sorted_dates = sorted(stars_per_day.keys())
    cumulative: dict[date, int] = {}
    running_total = 0

    for d in sorted_dates:
        running_total += stars_per_day[d]
        cumulative[d] = running_total

    return cumulative


def _create_snapshots_from_history(
    db: Session,
    repo_id: int,
    star_history: dict[date, int]
) -> int:
    """
    從 star 歷史建立或更新 RepoSnapshot 紀錄。
    回傳建立/更新的快照數量。
    """
    count = 0
    now = utc_now()
    today = now.date()

    try:
        # 一次查出該 repo 所有既有 snapshot，避免迴圈內逐一查詢（N+1）
        existing_snapshots = db.query(RepoSnapshot).filter(
            RepoSnapshot.repo_id == repo_id,
            RepoSnapshot.snapshot_date.in_(list(star_history.keys()))
        ).all()
        # noinspection PyTypeChecker
        existing_map = {s.snapshot_date: s for s in existing_snapshots}

        for snapshot_date, stars in star_history.items():
            # noinspection PyTypeChecker
            existing = existing_map.get(snapshot_date)

            if existing:
                # 若回填資料有更準確的 star 數則更新
                #（僅在回填數量較高時更新，表示我們有更完整的資料）。
                # 不動 fetched_at：抓取寫下的列仍是觀測列（只是星數補得更準），回填的列仍是回填列（見 RepoSnapshot.observed）
                if stars > existing.stars:
                    existing.stars = stars
                    count += 1
            elif snapshot_date < today:
                # 建立新快照。今天的不建、留給抓取寫：新建的列 fetched_at 是現在，日期是今天的話就跟抓取寫下的分不出來
                snapshot = RepoSnapshot(
                    repo_id=repo_id,
                    stars=stars,
                    forks=0,  # 歷史資料無此欄位
                    watchers=0,
                    open_issues=0,
                    snapshot_date=snapshot_date,
                    fetched_at=now,
                )
                db.add(snapshot)
                count += 1

        db.commit()
        return count
    except SQLAlchemyError:
        db.rollback()
        raise


# 端點
@router.get("/{repo_id}/status", response_model=ApiResponse[BackfillStatus])
def get_backfill_status(
    repo_id: int,
    db: Annotated[Session, Depends(get_db)]
) -> dict:
    """
    回填狀態。can_backfill 只看本機最新快照的星數有沒有超過上限；有沒有連結 GitHub、GitHub 上現在的星數，
    回填時才檢查。
    """
    repo = get_repo_or_404(repo_id, db)

    # 從最新快照取得目前 star 數
    latest_snapshot = db.query(RepoSnapshot).filter(
        RepoSnapshot.repo_id == repo_id
    ).order_by(RepoSnapshot.snapshot_date.desc()).first()

    current_stars = latest_snapshot.stars if latest_snapshot else 0

    snapshot_count = db.query(RepoSnapshot).filter(
        RepoSnapshot.repo_id == repo_id
    ).count()
    backfilled_rows = db.query(RepoSnapshot).filter(
        RepoSnapshot.repo_id == repo_id, ~RepoSnapshot.observed
    ).count()

    can_backfill = current_stars <= MAX_STARS_FOR_BACKFILL
    has_data = snapshot_count > 1  # 兩筆以上就算，不分抓取或回填寫下的；只算回填的看 backfilled_rows

    if can_backfill:
        message = "Repository is eligible for star history backfill."
    else:
        message = f"Repository has {current_stars} stars, exceeding the {MAX_STARS_FOR_BACKFILL} limit."

    status_data = BackfillStatus(
        repo_id=repo.id,
        repo_name=repo.full_name,
        can_backfill=can_backfill,
        current_stars=current_stars,
        max_stars_allowed=MAX_STARS_FOR_BACKFILL,
        has_backfilled_data=has_data,
        backfilled_days=snapshot_count,
        backfilled_rows=backfilled_rows,
        message=message,
    )
    return success_response(data=status_data)


@router.post("/{repo_id}/backfill", response_model=ApiResponse[BackfillResult])
async def backfill_star_history(
    repo_id: int,
    db: Annotated[Session, Depends(get_db)]
) -> dict:
    """
    回填 repo 的 star 歷史。

    僅適用於 ≤ 5000 stars 的 repo。
    抓取所有含時間戳記的 stargazer 並建立歷史快照。
    """
    repo = get_repo_or_404(repo_id, db)

    # GitHub 例外由 main.py 中的全域例外處理器處理。
    service = get_github_service()

    # GitHub 只給登入後的請求列出 stargazers（不帶 token 回 401 Requires authentication）：沒有連結 GitHub 時不打，
    # 直接說要先連結。打下去的話 401 會被當成授權失效，但這些人根本沒連結過。
    # 讀不到 Keyring 時不一定是沒連結：使用者按的，先重讀一次（可能跳出授權視窗），還是讀不到就說讀不到
    if service.token_unreadable:
        service.recheck_keyring()
        if service.token_unreadable:
            raise TokenUnreadableError("Keyring 讀不到 GitHub token，回填要登入後的請求")
    if not service.token:
        return success_response(data=BackfillResult(
            repo_id=repo.id,
            repo_name=repo.full_name,
            success=False,
            total_stargazers=0,
            snapshots_created=0,
            earliest_date=None,
            latest_date=None,
            message=ERROR_GITHUB_NOT_CONNECTED,
            code="GITHUB_NOT_CONNECTED",
        ))

    # 抓取含日期的 stargazer（包含 star 數檢查）。超過上限與沒有人 star 都是空清單，
    # 用 over_limit 分，不看本機快照：上次快照之後才超過上限的 repo，快照的星數還在上限以下
    fetch = await service.get_stargazers_with_dates(
        repo.owner, repo.name, max_stars=MAX_STARS_FOR_BACKFILL, github_id=repo.github_id
    )
    stargazers = fetch.stargazers

    if fetch.over_limit:
        return success_response(data=BackfillResult(
            repo_id=repo.id,
            repo_name=repo.full_name,
            success=False,
            total_stargazers=0,
            snapshots_created=0,
            earliest_date=None,
            latest_date=None,
            message=ERROR_TOO_MANY_STARS,
            code="TOO_MANY_STARS",
        ))

    if not stargazers:
        return success_response(data=BackfillResult(
            repo_id=repo.id,
            repo_name=repo.full_name,
            success=True,
            total_stargazers=0,
            snapshots_created=0,
            earliest_date=None,
            latest_date=None,
            message="No stargazers found.",
        ))

    star_history = _aggregate_stargazers_by_date(stargazers)

    if not star_history:
        return success_response(data=BackfillResult(
            repo_id=repo.id,
            repo_name=repo.full_name,
            success=True,
            total_stargazers=len(stargazers),
            snapshots_created=0,
            earliest_date=None,
            latest_date=None,
            message="Stargazers found but no valid dates.",
        ))

    snapshots_created = _create_snapshots_from_history(db, repo_id, star_history)

    sorted_dates = sorted(star_history.keys())

    # 一筆都沒建也沒改：有快照的日期星數都不比回填的低，沒快照的只有今天（今天的不建）
    if snapshots_created == 0:
        return success_response(data=BackfillResult(
            repo_id=repo.id,
            repo_name=repo.full_name,
            success=True,
            total_stargazers=len(stargazers),
            snapshots_created=0,
            earliest_date=None,
            latest_date=None,
            message="No new snapshots created - existing data is up to date.",
        ))

    return success_response(data=BackfillResult(
        repo_id=repo.id,
        repo_name=repo.full_name,
        success=True,
        total_stargazers=len(stargazers),
        snapshots_created=snapshots_created,
        earliest_date=sorted_dates[0].isoformat(),
        latest_date=sorted_dates[-1].isoformat(),
        message=f"Successfully backfilled {snapshots_created} days of star history.",
    ))


@router.get("/{repo_id}", response_model=ApiResponse[StarHistoryResponse])
def get_star_history(
    repo_id: int,
    db: Annotated[Session, Depends(get_db)]
) -> dict:
    """
    取得 repo 的 star 歷史：全部快照（抓取與回填的都算），由舊到新，最多 MAX_HISTORY_SNAPSHOTS 筆。
    """
    repo = get_repo_or_404(repo_id, db)

    snapshots = db.query(RepoSnapshot).filter(
        RepoSnapshot.repo_id == repo_id
    ).order_by(RepoSnapshot.snapshot_date.asc()).limit(MAX_HISTORY_SNAPSHOTS).all()

    # noinspection PyTypeChecker
    history = [
        StarHistoryPoint(date=s.snapshot_date, stars=s.stars)
        for s in snapshots
    ]

    # 只看最舊的一筆是不是在 30 天以前：App 自己抓了超過 30 天的 repo 也會是 True，不代表回填過
    is_backfilled = False
    if history:
        oldest = history[0].date
        today = utc_now().date()
        is_backfilled = (today - oldest).days > 30

    history_data = StarHistoryResponse(
        repo_id=repo.id,
        repo_name=repo.full_name,
        history=history,
        is_backfilled=is_backfilled,
        total_points=len(history),
    )
    return success_response(data=history_data)
