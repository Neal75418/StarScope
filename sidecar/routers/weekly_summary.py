"""
每週摘要 API 端點。
為 Dashboard 提供彙整的每週資料。
"""

from typing import Annotated

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel
from sqlalchemy.orm import Session

from db.database import get_db
from schemas.response import ApiResponse, success_response
from services.weekly_summary import get_weekly_summary

router = APIRouter(prefix="/api/summary", tags=["summary"])


class HNMention(BaseModel):
    repo_id: int
    repo_name: str
    hn_title: str
    hn_score: int
    hn_url: str


class ReleaseItem(BaseModel):
    repo_id: int
    repo_name: str
    title: str
    url: str
    tags: list[str]
    published_at: str | None


class WeeklySummaryResponse(BaseModel):
    period_start: str
    period_end: str
    total_repos: int
    total_new_stars: int
    # 比對得了的 repo 數（今天有快照，days 天前或再往前幾天內也有，見 services/weekly_summary.py 的
    # _fetch_snapshot_deltas）；0 代表總和還沒得比。一定要宣告在這裡：
    # response_model 會濾掉沒宣告的欄位、不報錯，前端把缺這個欄位當成 0（WeeklySummary.tsx），
    # 畫面就一直顯示「尚無可比對的基準」
    repos_compared: int
    hn_mentions: list[HNMention]
    releases: list[ReleaseItem]


@router.get("/weekly", response_model=ApiResponse[WeeklySummaryResponse])
def weekly_summary(
    db: Annotated[Session, Depends(get_db)],
    days: Annotated[int, Query(ge=7, le=30)] = 7,
) -> dict:
    """
    取得最近 days 天的摘要，包含：
    - 新增 stars 總和（只算比對得了的 repo，數量在 repos_compared）
    - 期間內發表的 HN 提及與新版本（各最多 10 筆）
    """
    data = get_weekly_summary(db, days=days)
    return success_response(data=data)
