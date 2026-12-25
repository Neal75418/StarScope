"""For You feed API 端點。"""
import json
import logging
from datetime import date, timedelta
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel, field_validator
from sqlalchemy.orm import Session, joinedload

from db.database import get_db
from db.models import FeedItem, Interest, SeenRepo, FeedFeedback
from middleware.rate_limit import limiter
from schemas.response import ApiResponse, success_response
from services.feed_generator import generate_feed, is_feed_generated, is_feed_rejected
from services.github import get_github_service
from utils.time import local_today, utc_now

router = APIRouter(prefix="/api/feed", tags=["feed"])
logger = logging.getLogger(__name__)


class FeedReason(BaseModel):
    matched: list[str] = []
    stars: int = 0
    age_days: int | None = None
    # repo 最後一次 push 的時間；判斷「這專案還活著嗎」的關鍵依據，
    # 產生 feed 時就已寫入 reason_json，此處只是把它輸出給前端。
    pushed_at: str | None = None


class FeedItemOut(BaseModel):
    id: int
    github_id: int
    full_name: str
    owner: str
    name: str
    description: str | None
    language: str | None
    topics: list[str]
    stars: int
    forks: int
    url: str
    owner_avatar_url: str | None
    score: float
    reason: FeedReason
    feedback: str | None


class FeedResponse(BaseModel):
    feed_date: str
    items: list[FeedItemOut]
    # 沒有興趣時前端不自動產生（產生也只會回 0，還會計入限流），空的時說去新增興趣；
    # 有興趣、今天卻是空的，說的是沒有新的推薦
    has_interests: bool
    # 這一天已經用目前的興趣與排除字詞產生過、每個興趣都搜過（一筆都沒寫也算）：空的時前端不再產生，
    # 明天的排程、或改了興趣與排除字詞才再找
    generated: bool
    # 這一天用目前的興趣與排除字詞搜過、每個興趣都被 GitHub 拒收：空的時前端直接說到設定頁改興趣，不再產生。
    # 這時 generated 是 false：說成產生過的話，畫面會說今天沒有新的推薦
    interests_rejected: bool


class FeedStats(BaseModel):
    """近 N 天的 feed 成效。shown 是分母，其餘三個是分子。"""
    days: int
    shown: int
    opened: int
    starred: int
    dismissed: int


class GenerateResult(BaseModel):
    feed_date: str
    generated: int


class FeedbackPayload(BaseModel):
    action: str

    @field_validator("action")
    @classmethod
    def validate_action(cls, v: str) -> str:
        if v not in (FeedFeedback.STARRED, FeedFeedback.DISMISSED):
            raise ValueError("action must be 'starred' or 'dismissed'")
        return v


def _to_out(item: FeedItem) -> FeedItemOut:
    cand = item.candidate
    reason_raw = json.loads(item.reason_json) if item.reason_json else {}
    return FeedItemOut(
        id=item.id,
        github_id=cand.github_id,
        full_name=cand.full_name,
        owner=cand.owner,
        name=cand.name,
        description=cand.description,
        language=cand.language,
        topics=json.loads(cand.topics) if cand.topics else [],
        stars=cand.stars,
        forks=cand.forks,
        url=cand.url,
        owner_avatar_url=cand.owner_avatar_url,
        score=item.score,
        reason=FeedReason(
            matched=reason_raw.get("matched", []),
            stars=reason_raw.get("stars", 0),
            age_days=reason_raw.get("age_days"),
            pushed_at=reason_raw.get("pushed_at"),
        ),
        feedback=item.feedback,
    )


@router.get("", response_model=ApiResponse[FeedResponse])
def get_feed(db: Annotated[Session, Depends(get_db)],
             feed_date: Annotated[date | None, Query()] = None) -> dict:
    # feed_date 用本機日期而非 UTC 日期：cron 產生批次與使用者查詢
    # 必須用同一套日曆日鍵，否則在 UTC+8 等時區會整段時間對不上（見 local_today）
    target = feed_date or local_today()
    # 候選資料跟著一起讀：_to_out 每則都要讀它，lazy load 的話每則多一次查詢
    items = (db.query(FeedItem)
             .options(joinedload(FeedItem.candidate))
             .filter(FeedItem.feed_date == target)
             .order_by(FeedItem.score.desc())
             .all())
    has_interests = db.query(Interest.id).first() is not None
    return success_response(FeedResponse(
        feed_date=target.isoformat(), items=[_to_out(i) for i in items], has_interests=has_interests,
        generated=is_feed_generated(db, target), interests_rejected=is_feed_rejected(db, target)))


@router.post("/generate", response_model=ApiResponse[GenerateResult])
@limiter.limit("6/minute")
async def trigger_generate(request: Request, db: Annotated[Session, Depends(get_db)]) -> dict:
    """產生今天的 feed。今天已經有推薦、或已經用同一組興趣與排除字詞搜完過時不再搜（回什麼見 generate_feed）。

    限流理由：本端點會對「每個興趣」各打一次 GitHub search，而前端在 feed 為空、這一天還沒產生過時
    每次掛載 Discovery 都會自動呼叫（產生失敗時也是，每個興趣都被 GitHub 拒收的除外），換頁來回幾次
    就能把與搜尋共用的 30 次/分鐘配額吃光。

    ⚠️ 兩個已知限制，別把這個數字當成配額保證：
    - 它限的是 HTTP 次數而非 GitHub 呼叫次數，實際上限是 6 × 興趣數／分鐘；
      興趣很多時仍可能壓過 30/min，真正的解法是在 feed_generator 內做搜尋預算控制
    - 沒有設定興趣時前端不會呼叫（看 GET /feed 的 has_interests）；直接呼叫的話照樣計入，
      generate 直接 return 0
    """
    _ = request  # 由 @limiter.limit decorator 隱式使用
    target = local_today()
    github = get_github_service()
    count = await generate_feed(db, github, target)
    return success_response(GenerateResult(feed_date=target.isoformat(), generated=count))


@router.post("/items/{item_id}/feedback", response_model=ApiResponse[FeedItemOut])
def submit_feedback(item_id: int, payload: FeedbackPayload,
                    db: Annotated[Session, Depends(get_db)]) -> dict:
    """記下使用者對這一則的回饋（加入或不感興趣），再送會蓋掉前一次的。

    不感興趣時也在 SeenRepo 標 dismissed，之後改送加入也不會拿掉。
    """
    item = db.get(FeedItem, item_id)
    if item is None:
        raise HTTPException(status_code=404, detail="Feed item not found")
    item.feedback = payload.action
    if payload.action == FeedFeedback.DISMISSED:
        seen = db.query(SeenRepo).filter(
            SeenRepo.github_id == item.candidate.github_id).first()
        if seen:
            seen.dismissed = True
    db.commit()
    db.refresh(item)
    return success_response(_to_out(item))


@router.post("/items/{item_id}/opened", response_model=ApiResponse[dict])
def mark_opened(item_id: int, db: Annotated[Session, Depends(get_db)]) -> dict:
    """記錄使用者點開了這個 repo 的連結。

    為什麼需要它：feedback 只記「加入」與「不感興趣」，而這兩個動作都很稀疏
    （實測基準約每月 2 次）——光靠它們要幾個月才看得出 feed 準不準。「點開來看
    一眼」頻繁得多，是能在幾週內判讀的訊號，而且它跟 feedback 不互斥。

    只寫第一次：重複點不覆蓋，保留的是「這則 feed 多久之後首次引起興趣」。
    """
    item = db.get(FeedItem, item_id)
    if item is None:
        raise HTTPException(status_code=404, detail="Feed item not found")
    if item.opened_at is None:
        item.opened_at = utc_now()
        db.commit()
    return success_response({"item_id": item_id})


@router.get("/stats", response_model=ApiResponse[FeedStats])
def get_feed_stats(db: Annotated[Session, Depends(get_db)],
                   days: Annotated[int, Query(ge=1, le=365)] = 30) -> dict:
    """近 N 天的 feed 成效。

    四個數字要一起看才有意義：shown 高但 opened 低代表推的東西你根本不想點，
    opened 高但 starred 低代表你點了卻不值得收藏——兩者要修的地方完全不同，
    只看 starred 分不出來。
    """
    since = local_today() - timedelta(days=days - 1)
    rows = db.query(FeedItem).filter(FeedItem.feed_date >= since).all()
    return success_response(FeedStats(
        days=days,
        shown=len(rows),
        opened=sum(1 for r in rows if r.opened_at is not None),
        starred=sum(1 for r in rows if r.feedback == FeedFeedback.STARRED),
        dismissed=sum(1 for r in rows if r.feedback == FeedFeedback.DISMISSED),
    ))
