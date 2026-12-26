"""
對比圖表 API 端點。
提供多 Repo 星數趨勢資料，用於並排比較。
"""

from datetime import date, timedelta
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, field_validator
from sqlalchemy.orm import Session

from constants import DEFAULT_SNAPSHOT_RETENTION_DAYS, SignalType, TimeRange
from db.database import get_db
from db.soft_delete import include_archived
from db.models import AppSettingKey, Repo, RepoSnapshot
from schemas.response import ApiResponse, success_response
from services.queries import build_signal_map, build_snapshot_map
from services.settings import get_setting
from services.snapshot import parse_snapshot_retention_days
from utils.time import utc_today

router = APIRouter(prefix="/api/comparison", tags=["comparison"])

# 圖表線條預設色板
PALETTE = [
    "#2563eb",  # 藍
    "#dc2626",  # 紅
    "#16a34a",  # 綠
    "#ea580c",  # 橙
    "#9333ea",  # 紫
    "#0891b2",  # 青
    "#ca8a04",  # 黃
    "#e11d48",  # 玫瑰
]


class ComparisonRequest(BaseModel):
    repo_ids: list[int]
    time_range: str = "30d"
    normalize: bool = False

    @field_validator("repo_ids")
    @classmethod
    def validate_repo_ids(cls, v: list[int]) -> list[int]:
        if len(v) < 2:
            raise ValueError("At least 2 repos required")
        if len(v) > 5:
            raise ValueError("At most 5 repos allowed")
        if len(set(v)) != len(v):
            raise ValueError("Duplicate repo IDs not allowed")
        return v

    @field_validator("time_range")
    @classmethod
    def validate_time_range(cls, v: str) -> str:
        valid = {tr.value for tr in TimeRange}
        if v not in valid:
            raise ValueError(f"time_range must be one of {sorted(valid)}")
        return v


class ChartDataPoint(BaseModel):
    date: date
    # None 有兩種：回填的列沒有當天的 forks、open_issues（見 RepoSnapshot.observed）；
    # 正規化時基期是 0，算不出百分比（不回 0 的理由見 comparison_chart 裡的 _pct）
    stars: int | float | None
    forks: int | float | None
    open_issues: int | float | None


class ComparisonRepoData(BaseModel):
    repo_id: int
    repo_name: str
    color: str
    data_points: list[ChartDataPoint]
    # 還沒有任何快照（例如剛從 GitHub 同步進來、還沒抓過）時不知道有幾顆星：None，不是 0
    current_stars: int | None
    velocity: float | None = None
    acceleration: float | None = None
    trend: int | None = None
    stars_delta_7d: int | None = None
    stars_delta_30d: int | None = None
    issues_delta_7d: int | None = None
    issues_delta_30d: int | None = None


class ComparisonChartResponse(BaseModel):
    repos: list[ComparisonRepoData]
    time_range: str
    # 被略過的封存 repo。存好的比較組合裡有 repo 被封存時列在這裡，不讓整批回 404
    skipped_archived: list[int] = []
    # 圖上的 repo 在範圍之前還有沒有資料：有的話選更長的範圍會看到更多。範圍內的資料稀疏或中斷過時，前端從資料點推不出來
    has_earlier_data: bool


@router.post("/chart", response_model=ApiResponse[ComparisonChartResponse])
def comparison_chart(
    req: ComparisonRequest,
    db: Annotated[Session, Depends(get_db)],
) -> dict:
    """
    取得多個 repo 的對比圖表資料。
    支援 2-5 個 repo，可選正規化為百分比變化。
    """
    # 驗證所有 repo 存在。封存的與真的不存在的必須分開：把前者也當成 missing 會讓
    # 存好的比較組合在其中一個被取消 star 時整頁 404，而不是少一項
    repos = db.query(Repo).filter(Repo.id.in_(req.repo_ids)).all()
    repo_map = {r.id: r for r in repos}
    archived_ids = [
        r.id for r in include_archived(db.query(Repo)).filter(
            Repo.id.in_(req.repo_ids), Repo.unstarred_at.isnot(None)).all()
    ]
    missing = [rid for rid in req.repo_ids
               if rid not in repo_map and rid not in archived_ids]
    if missing:
        raise HTTPException(status_code=404, detail=f"Repos not found: {missing}")

    days_map: dict[str, int] = {"7d": 7, "30d": 30, "90d": 90}
    today = utc_today()
    if req.time_range == TimeRange.ALL.value:
        start_date = None
    else:
        start_date = today - timedelta(days=days_map[req.time_range])

    # 一次查詢取得所有 repo 的快照
    snapshot_query = (
        db.query(RepoSnapshot)
        .filter(RepoSnapshot.repo_id.in_(req.repo_ids))
    )
    if start_date:
        snapshot_query = snapshot_query.filter(RepoSnapshot.snapshot_date >= start_date)
    snapshot_query = snapshot_query.order_by(RepoSnapshot.snapshot_date.asc())
    all_snapshots = snapshot_query.all()

    has_earlier_data = start_date is not None and db.query(RepoSnapshot.id).filter(
        RepoSnapshot.repo_id.in_(repo_map), RepoSnapshot.snapshot_date < start_date
    ).first() is not None

    snapshots_by_repo: dict[int, list[RepoSnapshot]] = {rid: [] for rid in req.repo_ids}
    for s in all_snapshots:
        snapshots_by_repo[s.repo_id].append(s)

    # 正規化時星數的基期是這一天（base_from）起的第一列，每個 repo 用同一天才比得起來：從 90 天前算起，要畫的 repo 抓得更久時
    # 從最早抓到的那天，都不早於快照保留天數（抓取寫下的列只留到那時，更早的是一直抓不到的 repo 留著的最後一列）。
    # 不能拿最前面那一列：回填的歷史不受保留天數限制，多半從個位數的星數開始，「全部」的百分比會大到把其他線壓平
    retention_days = parse_snapshot_retention_days(get_setting(AppSettingKey.SNAPSHOT_RETENTION_DAYS, db))
    kept_since = today - timedelta(days=retention_days or DEFAULT_SNAPSHOT_RETENTION_DAYS)
    fetched_on = [
        s.snapshot_date for repo_id in repo_map for s in snapshots_by_repo[repo_id]
        if s.observed and s.snapshot_date >= kept_since
    ]
    base_from = max(kept_since, min([today - timedelta(days=days_map["90d"]), *fetched_on]))

    signal_map = build_signal_map(db, req.repo_ids)
    latest_map = build_snapshot_map(db, req.repo_ids)

    result_repos: list[ComparisonRepoData] = []
    for i, repo_id in enumerate(req.repo_ids):
        # 封存的不在 repo_map 裡，已列入 skipped_archived
        if repo_id not in repo_map:
            continue
        repo = repo_map[repo_id]
        snaps = snapshots_by_repo[repo_id]

        def _pct(current: int, base: int) -> float | None:
            """相對基期的百分比變化。基期為 0 時算不出來，回 None、不回 0（那會被讀成「完全沒變」）：
            基期整條共用，所以整條都是 None，圖表不畫這一條"""
            if base <= 0:
                return None
            return round((current - base) / base * 100, 2)

        # 那一天之後可能一列都沒有（例如很久沒抓到）：用最後一列
        star_base = next((s.stars for s in snaps if s.snapshot_date >= base_from), snaps[-1].stars if snaps else 0)
        # 回填的列只有星數是那一天的（RepoSnapshot.observed）：forks、open_issues 回 None 讓圖表連過去，
        # 這兩個的基期取第一個抓取寫下的列
        first_observed = next((s for s in snaps if s.observed), None)
        data_points: list[ChartDataPoint] = []
        for s in snaps:
            stars: int | float | None = s.stars
            forks: int | float | None = s.forks if s.observed else None
            open_issues: int | float | None = s.open_issues if s.observed else None
            if req.normalize and snaps:
                stars = _pct(s.stars, star_base)
                if s.observed and first_observed is not None:
                    forks = _pct(s.forks, first_observed.forks)
                    open_issues = _pct(s.open_issues, first_observed.open_issues)
            data_points.append(ChartDataPoint(date=s.snapshot_date, stars=stars, forks=forks, open_issues=open_issues))

        sigs = signal_map.get(repo_id, {})
        latest = latest_map.get(repo_id)

        result_repos.append(ComparisonRepoData(
            repo_id=repo_id,
            repo_name=repo.full_name,
            color=PALETTE[i % len(PALETTE)],
            data_points=data_points,
            current_stars=latest.stars if latest else None,
            velocity=round(sigs.get(SignalType.VELOCITY, 0), 2) if SignalType.VELOCITY in sigs else None,
            acceleration=round(sigs.get(SignalType.ACCELERATION, 0), 2) if SignalType.ACCELERATION in sigs else None,
            trend=int(sigs[SignalType.TREND]) if SignalType.TREND in sigs else None,
            stars_delta_7d=int(sigs[SignalType.STARS_DELTA_7D]) if SignalType.STARS_DELTA_7D in sigs else None,
            stars_delta_30d=int(sigs[SignalType.STARS_DELTA_30D]) if SignalType.STARS_DELTA_30D in sigs else None,
            issues_delta_7d=int(sigs[SignalType.ISSUES_DELTA_7D]) if SignalType.ISSUES_DELTA_7D in sigs else None,
            issues_delta_30d=int(sigs[SignalType.ISSUES_DELTA_30D]) if SignalType.ISSUES_DELTA_30D in sigs else None,
        ))

    chart_data = ComparisonChartResponse(
        repos=result_repos,
        time_range=req.time_range,
        skipped_archived=archived_ids,
        has_earlier_data=has_earlier_data,
    )
    return success_response(data=chart_data)
