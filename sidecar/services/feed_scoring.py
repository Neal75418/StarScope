"""
For You feed 評分器 — 純函式，無 I/O。

score = interest_match × freshness × momentum_lite
公式與權重的由來見 docs/superpowers/specs/2026-08-01-for-you-feed-design.md；freshness 幾天歸零（FRESH_ZERO_DAYS）
文件沒寫，以這裡為準。
"""
import math
from dataclasses import dataclass
from datetime import datetime

from db.models import Interest, InterestKind

KIND_MULTIPLIER: dict[str, float] = {
    InterestKind.TOPIC: 1.0,
    InterestKind.LANGUAGE: 0.6,
    InterestKind.KEYWORD: 0.4,
}
FRESH_FULL_DAYS = 30.0   # 此天數內 pushed 視為滿分
FRESH_ZERO_DAYS = 180.0  # 此天數以上歸零


@dataclass(frozen=True)
class ScoreBreakdown:
    score: float
    interest_score: float
    freshness: float
    momentum: float
    matched_terms: list[str]


def compute_interest_match(
    topics: list[str],
    language: str | None,
    name: str,
    description: str | None,
    interests: list[Interest],
) -> tuple[float, list[str]]:
    """回傳（興趣分數合計, 對上的興趣 `kind:term`）。每個對上的興趣加 weight × KIND_MULTIPLIER；
    topic 與語言要整個相同，關鍵字是名稱或描述裡有就算，都不分大小寫。"""
    topics_lower = {t.lower() for t in topics}
    name_lower = name.lower()
    desc_lower = (description or "").lower()
    lang_lower = (language or "").lower()

    total = 0.0
    matched: list[str] = []
    for interest in interests:
        term = interest.term.lower()
        kind = interest.kind
        hit = (
            (kind == InterestKind.TOPIC and term in topics_lower)
            or (kind == InterestKind.LANGUAGE and lang_lower == term)
            or (kind == InterestKind.KEYWORD and (term in name_lower or term in desc_lower))
        )
        if hit:
            total += interest.weight * KIND_MULTIPLIER[kind]
            matched.append(f"{kind}:{interest.term}")
    return total, matched


def compute_freshness(pushed_at: datetime | None, now: datetime) -> float:
    """上次 push 有多近，0～1：FRESH_FULL_DAYS 天內是 1，之後線性降到 FRESH_ZERO_DAYS 天的 0；沒有 pushed_at 時是 0。"""
    if pushed_at is None:
        return 0.0
    days = max(0.0, (now - pushed_at).total_seconds() / 86400)
    if days <= FRESH_FULL_DAYS:
        return 1.0
    if days >= FRESH_ZERO_DAYS:
        return 0.0
    return 1.0 - (days - FRESH_FULL_DAYS) / (FRESH_ZERO_DAYS - FRESH_FULL_DAYS)


def compute_momentum_lite(stars: int, created_at: datetime | None, now: datetime) -> float:
    """建立至今平均每天的星數（不滿一天算一天）取 log1p；沒有 created_at 時是 0。"""
    if created_at is None:
        return 0.0
    age_days = max(1.0, (now - created_at).total_seconds() / 86400)
    return math.log1p(max(0, stars) / age_days)


def score_candidate(
    topics: list[str],
    language: str | None,
    name: str,
    description: str | None,
    stars: int,
    created_at: datetime | None,
    pushed_at: datetime | None,
    interests: list[Interest],
    now: datetime,
) -> ScoreBreakdown:
    """算一個候選 repo 的總分與各項分數（公式見檔頭）：三項相乘，任一項是 0 總分就是 0。"""
    interest_score, matched = compute_interest_match(topics, language, name, description, interests)
    freshness = compute_freshness(pushed_at, now)
    momentum = compute_momentum_lite(stars, created_at, now)
    return ScoreBreakdown(
        score=interest_score * freshness * momentum,
        interest_score=interest_score,
        freshness=freshness,
        momentum=momentum,
        matched_terms=matched,
    )
