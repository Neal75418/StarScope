"""
每週摘要服務。
彙整所有追蹤 repo 的每週變化。
"""

from __future__ import annotations

from datetime import date, datetime, timedelta
import logging
from typing import Any

from sqlalchemy import func
from sqlalchemy.orm import Session

from schemas.time import to_utc_iso
from db.models import ContextSignal, Repo, RepoSnapshot
from constants import ContextSignalType
from utils.time import utc_today

logger = logging.getLogger(__name__)


def _fetch_snapshot_deltas(
    db: Session,
    period_start: date,
    period_end: date,
    days: int = 7,
) -> dict[int, int]:
    """每個比得了的 repo 從 N 天前到今天的星數差，``{repo_id: 差值}``。"""
    # 「最新」端要求精確落在 period_end（今天），與 analyzer.calculate_delta 的
    # current_snapshot 一致（backtrack=0，見 _find_snapshot(snap_by_date, today, 0)）。
    # 用不設下限的 func.max 取「這個 repo 有史以來最新一筆」的話，抓取斷了好幾天
    # 的 repo 會拿過期快照冒充「最新」，跟更早的基準配對出一個涵蓋範圍遠超過
    # 宣稱窗口的 delta（例如「7 天」實際跨了 12 天），而且畫面上看不出任何異常。
    # join Repo 讓 soft_delete 的封存條件排除封存 repo：否則它的星數也算進總數
    latest_snapshots = (
        db.query(RepoSnapshot)
        .join(RepoSnapshot.repo)
        .filter(RepoSnapshot.snapshot_date == period_end)
        .all()
    )

    # 子查詢：每個 repo 最接近 N 天前的快照
    # 回溯上限與 analyzer.calculate_delta 一致：min(days // 2, 7)。
    # 沒有下界時，三個月前的快照也會被當成「七天前」，而 KPI 卡那一側不會，
    # 同一頁上兩個同名的數字就會各說各話。
    backtrack_limit = min(days // 2, 7)
    earliest_allowed = period_start - timedelta(days=backtrack_limit)
    old_sub = (
        db.query(
            RepoSnapshot.repo_id,
            func.max(RepoSnapshot.snapshot_date).label("max_date"),
        )
        .filter(
            RepoSnapshot.snapshot_date <= period_start,
            RepoSnapshot.snapshot_date >= earliest_allowed,
        )
        .group_by(RepoSnapshot.repo_id)
        .subquery()
    )
    old_snapshots = (
        db.query(RepoSnapshot)
        .join(
            old_sub,
            (RepoSnapshot.repo_id == old_sub.c.repo_id)
            & (RepoSnapshot.snapshot_date == old_sub.c.max_date),
        )
        .all()
    )

    latest_map: dict[int, int] = {s.repo_id: s.stars for s in latest_snapshots}
    old_map: dict[int, int] = {s.repo_id: s.stars for s in old_snapshots}

    # 每個 repo 的星數差值。沒有今天的快照，或 N 天前（days）與再往前 backtrack_limit 天內都沒有快照的 repo，不會出現在這裡——
    # 呼叫端要靠它的長度才分得出「淨變化是 0」與「沒有東西可比」，光看加總兩者都是 0。
    repo_deltas: dict[int, int] = {}
    for repo_id, current_stars in latest_map.items():
        old_stars = old_map.get(repo_id)
        if old_stars is not None:
            repo_deltas[repo_id] = current_stars - old_stars

    return repo_deltas


def _get_hn_mentions(
    db: Session,
    week_ago: datetime,
    repo_info: dict[int, Repo],
) -> list[dict[str, Any]]:
    """查詢本週 Hacker News 上的提及（最多 10 筆，依分數排序）。

    用 published_at（故事何時發表）而不是 fetched_at（我們何時抓到）：抓取每半小時就把既有訊號的 fetched_at
    更新成現在，拿它當時間條件等於沒有條件（實測 1130 筆全部通過，真正屬於這 7 天的只有 9 筆），
    「近 7 天」會變成一份歷史最高分排行。
    """
    # join Repo 讓 soft_delete 的封存條件排除封存 repo 的訊號（否則照樣列出、repo_name 變成 "unknown"）
    hn_signals = (
        db.query(ContextSignal)
        .join(ContextSignal.repo)
        .filter(
            ContextSignal.signal_type == ContextSignalType.HACKER_NEWS,
            ContextSignal.published_at >= week_ago,
        )
        .order_by(ContextSignal.score.desc().nulls_last())
        .limit(10)
        .all()
    )
    return [
        {
            "repo_id": hn.repo_id,
            "repo_name": repo_info[hn.repo_id].full_name if hn.repo_id in repo_info else "unknown",
            "hn_title": hn.title,
            "hn_score": hn.score or 0,
            "hn_url": hn.url,
        }
        for hn in hn_signals
    ]


def _get_releases(
    db: Session,
    week_ago: datetime,
    repo_info: dict[int, Repo],
) -> list[dict[str, Any]]:
    """查詢本週發布的新版本（從最新的 20 筆裡挑，最多回 10 筆）。

    被標記的（breaking / security / deprecation）排在前面：一週 14 個新版本裡
    通常只有 1-2 個標記得到，那就是「今天該點進去」的那幾個，不該混在時間序裡。
    """
    # join Repo 的理由同 _get_hn_mentions
    signals = (
        db.query(ContextSignal)
        .join(ContextSignal.repo)
        .filter(
            ContextSignal.signal_type == ContextSignalType.RELEASE,
            ContextSignal.published_at >= week_ago,
        )
        .order_by(ContextSignal.published_at.desc().nulls_last())
        .limit(20)
        .all()
    )
    items = [
        {
            "repo_id": s.repo_id,
            "repo_name": repo_info[s.repo_id].full_name if s.repo_id in repo_info else "unknown",
            "title": s.title,
            "url": s.url,
            "tags": s.tags.split(",") if s.tags else [],
            "published_at": to_utc_iso(s.published_at) if s.published_at else None,
        }
        for s in signals
    ]
    # 兩次穩定排序，方向不同不能塞進同一個 key：先讓新的在前，再把有標記的提到最上面
    items.sort(key=lambda i: str(i["published_at"] or ""), reverse=True)
    items.sort(key=lambda i: not i["tags"])
    return items[:10]


def get_weekly_summary(db: Session, days: int = 7) -> dict[str, Any]:
    """
    建構涵蓋最近 N 天（days）的摘要。

    回傳符合 WeeklySummaryResponse schema 的 dict。
    """
    today = utc_today()
    period_end = today
    # 顯示窗口＝含今天的 N 個日曆天；星數基準＝窗口前一天的快照
    # （窗口內成長 = 最新快照 − 窗口起點前一日快照）。period_start 直接用基準日、
    # 事件窗口用 now−N×24h 的話，標籤 (start – end) 讀起來是 N+1 天
    period_start = today - timedelta(days=days - 1)
    baseline_date = today - timedelta(days=days)
    week_ago = datetime.combine(period_start, datetime.min.time())

    total_repos: int = db.query(func.count(Repo.id)).scalar() or 0
    repo_deltas = _fetch_snapshot_deltas(db, baseline_date, period_end, days)
    repo_info: dict[int, Repo] = {r.id: r for r in db.query(Repo).all()}
    hn_mentions = _get_hn_mentions(db, week_ago, repo_info)
    releases = _get_releases(db, week_ago, repo_info)

    return {
        "period_start": period_start.isoformat(),
        "period_end": period_end.isoformat(),
        "total_repos": total_repos,
        "total_new_stars": sum(repo_deltas.values()),
        # 有幾個 repo 算得出差值（條件見 _fetch_snapshot_deltas）。0 代表 total_new_stars 沒有意義：
        # 不是「這段期間沒動」，是還沒得比。
        "repos_compared": len(repo_deltas),
        "hn_mentions": hn_mentions,
        "releases": releases,
    }
