"""
情境訊號抓取服務。
僅從 Hacker News 抓取。
"""

import asyncio
import logging
from datetime import datetime, timedelta
from typing import Any, NamedTuple

from sqlalchemy import func
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.orm import Session

from constants import (
    CONTEXT_FETCH_INTERVAL_MINUTES,
    CONTEXT_SIGNAL_MAX_AGE_DAYS,
    CONTEXT_SIGNAL_MAX_PER_REPO,
    ContextSignalType,
)
from db.models import AppSettingKey, Repo, ContextSignal
from db.soft_delete import include_archived
from schemas.time import to_utc_iso
from services.digest import lower_cursor_to_existing
from services.hacker_news import fetch_hn_mentions, is_relevant_story, HNStory
from services.settings import get_setting, set_setting
from utils.time import as_naive_utc, utc_now

logger = logging.getLogger(__name__)


def latest_context_signal_written_at(db: Session) -> str | None:
    """最新一筆情境訊號（HN 與新版本）的寫入時間（fetched_at 的最大值，帶時區的 ISO 字串）；還沒有時回 None。

    HN 與新版本由另外的排程寫，不改快照時間與同步時間；前端看到這個值變了，就重讀儀表板與追蹤清單。
    跟 latest_snapshot_written_at 一樣回答「多久前寫過」：upsert 每次都更新 fetched_at，內容沒變也算寫過。
    """
    latest = db.query(func.max(ContextSignal.fetched_at)).scalar()
    return to_utc_iso(latest) if latest else None


def _get_existing_signal_map(
    repo_id: int,
    signal_type: str,
    external_ids: list[str],
    db: Session
) -> dict[str, "ContextSignal"]:
    """
    批次載入既有訊號以避免 N+1 查詢。

    Returns:
        external_id 對應 ContextSignal 物件的字典
    """
    if not external_ids:
        return {}

    existing = db.query(ContextSignal).filter(
        ContextSignal.repo_id == repo_id,
        ContextSignal.signal_type == signal_type,
        ContextSignal.external_id.in_(external_ids)
    ).all()

    # noinspection PyTypeChecker
    return {str(s.external_id): s for s in existing}


def _store_hn_signals(repo_id: int, stories: list[HNStory], db: Session) -> int:
    """將 HN 文章儲存為情境訊號，回傳新增幾筆（已存在的只更新分數、留言數與抓取時間，不算新增）。不 commit。"""
    if not stories:
        return 0

    external_ids = [s.object_id for s in stories]
    existing_map = _get_existing_signal_map(
        repo_id, ContextSignalType.HACKER_NEWS, external_ids, db
    )

    # existing_map 只用來「計數新增」；寫入本身走原子 upsert——App 與無頭
    # 收集器是兩個行程，check-then-act 會撞 uq_context_signal_unique。
    # 極端同時下計數可能多 1（兩邊都在對方寫入前查了 map，各自以為是自己
    # 新增的），錯的只是訊息裡的數字。
    count = 0
    for story in stories:
        if story.object_id not in existing_map:
            count += 1
        stmt = sqlite_insert(ContextSignal).values(
            repo_id=repo_id,
            signal_type=ContextSignalType.HACKER_NEWS,
            external_id=story.object_id,
            title=story.title,
            url=story.url,
            score=story.points,
            comment_count=story.num_comments,
            author=story.author,
            published_at=story.created_at,
        )
        stmt = stmt.on_conflict_do_update(
            index_elements=["repo_id", "signal_type", "external_id"],
            set_={
                # 更新範圍限會變動的欄位：分數、留言數、抓取時間
                # （title/url/author/published_at 只在 insert 時寫）
                "score": stmt.excluded.score,
                "comment_count": stmt.excluded.comment_count,
                "fetched_at": utc_now(),
            },
        )
        db.execute(stmt)

    return count


def _store_and_commit(repo_id: int, stories: list[HNStory], db: Session) -> int:
    """寫入抓到的 HN 文章並 commit。SQLAlchemyError 交由呼叫端處理。"""
    count = _store_hn_signals(repo_id, stories, db) if stories else 0
    db.commit()
    return count


_GITHUB = "https://github.com/"


def _settled_names(db: Session) -> set[str]:
    """本機各列（含封存的）中，連結跟名稱一致的那些名稱，小寫。"""
    rows = include_archived(db.query(Repo.full_name, Repo.url)).all()
    return {full_name.lower() for full_name, url in rows if url.removeprefix(_GITHUB).lower() == full_name.lower()}


def _name_on_github(owner: str, name: str, url: str, settled_names: set[str]) -> tuple[str, str]:
    """決定拿去 HN 找與比對的 owner、name：要用 GitHub 上現在的名稱。

    平常用這一列的名稱。例外：GitHub 上的新名稱被本機另一列佔著時，rename_to_github 只改這一列的連結、不改名稱，
    這一列的名稱是過期的。拿它比對的話，連到新名稱的故事被當成別的 repo 否決，連到舊名（可能已經是別人的）的反而照收，
    所以這時改用連結上的名稱。
    認法：連結上的名稱在本機有一列，而且那一列自己的連結跟名稱一致（settled_names）。那一列自己也不一致時
    （它也被舊版本改過名，或改名也被擋），分不出誰的名稱過期，照樣用這一列的名稱。

    連結不能直接信：舊版本改名時只改名稱、不改連結，還沒被這個版本重新抓過的列，連結可能是改名前的。
    所以有兩種情況會選錯：
    - 這一列的連結是改名前的舊名，而舊名被一列連結跟名稱一致的佔著（例如舊名被別人拿去用、也在追蹤清單）：選到那一列的名稱
    - 佔名的列被永久刪除之後、這一列下一次抓取改名之前：用的是舊名
    """
    path = url.removeprefix(_GITHUB)
    if path.lower() in settled_names:
        linked_owner, _, linked_name = path.partition("/")
        return linked_owner, linked_name
    return owner, name


# 同時對 HN 發出的查詢數。整批掃描是 repo 數 × 2 次查詢，序列跑完 94 個 repo 實測
# 104 秒，共用連線 + 併發 5 降到 16 秒。不開更大：請求總數不變、再往上只換到個位數
# 秒差，卻讓 Algolia 更容易把這串請求當成突發流量。
CONTEXT_FETCH_CONCURRENCY = 5


class _FetchTarget(NamedTuple):
    """併發抓取時帶的純值。

    coroutine 裡不碰 ORM 物件：Session 既非 thread-safe 也非 coroutine-safe。
    寫入的迴圈也用這份：每個 repo commit 一次，ORM 物件的屬性跟著過期，再讀就要重查 DB。
    """
    repo_id: int
    owner: str
    name: str
    full_name: str


async def fetch_all_context_signals(db: Session) -> dict[str, Any]:
    """
    為追蹤清單中所有 repo 抓取情境訊號。

    網路併發、DB 寫入序列：先把所有 repo 的 HN 查詢跑完，再依序寫入。
    寫入不能一起併發，理由見 _FetchTarget。

    抓取時間（LAST_HN_FETCH_AT）記的規則同版本抓取：至少一個 repo 查成功、寫入也沒出錯才記（沒有 HN 討論也算；
    追蹤清單空著時不記），記開始的時間（之後才加入的這一輪沒有抓；畫面靠它分哪些專案還沒查過 HN，見 check_coverage）。

    回傳 {repos_processed（追蹤清單的 repo 數，含失敗的）, new_hn_signals（新增筆數，不含更新）, errors}。
    """
    started = utc_now()
    # noinspection PyTypeChecker
    repos: list[Repo] = db.query(Repo).all()
    settled_names = _settled_names(db)
    targets = [
        _FetchTarget(int(r.id), *_name_on_github(str(r.owner), str(r.name), str(r.url), settled_names), str(r.full_name))
        for r in repos
    ]

    sem = asyncio.Semaphore(CONTEXT_FETCH_CONCURRENCY)

    async def _fetch_one(
        t: _FetchTarget,
    ) -> tuple[_FetchTarget, list[HNStory] | None, Exception | None]:
        async with sem:
            try:
                return t, await fetch_hn_mentions(t.owner, t.name), None
            except Exception as exc:  # 安全網：單一 repo 失敗不中斷整個 batch
                return t, None, exc

    fetched = await asyncio.gather(*(_fetch_one(t) for t in targets))

    total_hn = 0
    errors = 0
    checked = 0

    for target, stories, fetch_error in fetched:
        if fetch_error is not None:
            errors += 1
            logger.error(
                f"[上下文] 抓取 {target.full_name} 上下文訊號失敗: {fetch_error}",
                exc_info=fetch_error,
            )
            continue
        if stories is None:
            # fetch_hn_mentions 查詢失敗時回 None（log 它自己記過）：算失敗，不是「沒有 HN 討論」
            errors += 1
            continue
        try:
            hn = _store_and_commit(target.repo_id, stories, db)
            total_hn += hn
            checked += 1
            logger.debug(f"[上下文] {target.full_name} 上下文訊號: HN={hn}")
        except SQLAlchemyError as e:
            db.rollback()
            errors += 1
            logger.exception(f"[上下文] {target.full_name} HN 訊號儲存失敗: {e}")

    if checked:
        try:
            set_setting(AppSettingKey.LAST_HN_FETCH_AT, to_utc_iso(started), db)
        except SQLAlchemyError:
            # HN 已經存進去了，只是時間沒記下（set_setting 已 rollback 並記下原因）：不讓排程把這次抓取報成失敗。
            # 之前沒記過的話，畫面照舊說還沒查過 HN，到下一次記得下為止（兩個行程第一次同時記、撞唯一鍵時是對方記下了）
            logger.warning("[上下文] HN 抓完但記不下抓取時間")

    return {
        "repos_processed": len(repos),
        "new_hn_signals": total_hn,
        "errors": errors,
    }


def hn_fetched_recently(db: Session, within_minutes: int = CONTEXT_FETCH_INTERVAL_MINUTES) -> bool:
    """距上次整批查 HN（LAST_HN_FETCH_AT，那一輪開始的時間）是否還不到排程間隔。

    排程以外的觸發看它：App 每次開啟（含開發模式熱重載）與背景收集器每小時都會叫整批查詢，反覆開關、或 App 開著時
    收集器再查一遍，都是把追蹤清單裡每個 repo 重查一次（每個兩個請求）。排程自己那一輪不看：記的是開始的時間，
    下一輪觸發時常常只差幾毫秒不到一個間隔，看了就會隔一輪才查一次。時間戳沒有、讀不懂、或在未來（寫下時系統時鐘快了、
    之後校正回來）都當成「該查了」。在未來的不能當成剛查過，否則背景收集器會一直跳過，直到真實時間追過它、再過一個間隔。
    """
    raw = get_setting(AppSettingKey.LAST_HN_FETCH_AT, db)
    if not raw:
        return False
    try:
        last = as_naive_utc(datetime.fromisoformat(raw))
    except (ValueError, OverflowError):
        # OverflowError：讀得懂、但換成 UTC 時超出 datetime 的範圍
        logger.warning(f"[上下文] 無法解析上次 HN 抓取時間 {raw!r}，視為需要重抓")
        return False
    elapsed = (utc_now() - last).total_seconds()
    return 0 <= elapsed < within_minutes * 60


def _cleanup_signals_by_age(db: Session, cutoff: datetime) -> int:
    """刪除 cutoff 之後就沒有再抓到過的情境訊號，回傳刪除筆數。

    看 fetched_at（每次抓到都會更新），不看發表時間：還搜得到的 HN 舊故事不會被刪。
    """
    deleted = db.query(ContextSignal).filter(
        ContextSignal.fetched_at < cutoff
    ).delete(synchronize_session=False)
    return deleted


def _cleanup_signals_by_limit(db: Session, max_per_repo: int) -> int:
    """每個 repo 只留最近抓到（fetched_at）的 max_per_repo 筆，HN 與新版本合計；回傳刪除總數。"""
    total_deleted = 0

    repo_counts = (
        db.query(ContextSignal.repo_id, func.count(ContextSignal.id).label("count"))
        .group_by(ContextSignal.repo_id)
        .having(func.count(ContextSignal.id) > max_per_repo)
        .all()
    )

    for repo_id, _ in repo_counts:
        keep_ids = (
            db.query(ContextSignal.id)
            .filter(ContextSignal.repo_id == repo_id)
            .order_by(ContextSignal.fetched_at.desc())
            .limit(max_per_repo)
        )
        deleted = (
            db.query(ContextSignal)
            .filter(
                ContextSignal.repo_id == repo_id,
                ~ContextSignal.id.in_(keep_ids)
            )
            .delete(synchronize_session=False)
        )
        total_deleted += deleted

    return total_deleted


def _cleanup_irrelevant_signals(db: Session) -> int:
    """刪除以現行關聯規則來看不該存在的 HN 訊號。

    收緊比對規則只會影響之後抓的；已經存進來的錯誤訊號會一直留到過期為止，
    而它們往往分數很高（借用普通字命中的都是熱門故事），會一直霸佔畫面前幾名。
    每次抓取後重跑一次判定，規則日後再調整也會自動收斂，不必記得跑一次性腳本。
    """
    rows = (
        db.query(ContextSignal, Repo.owner, Repo.name, Repo.url)
        .join(Repo, Repo.id == ContextSignal.repo_id)
        .filter(ContextSignal.signal_type == ContextSignalType.HACKER_NEWS)
        .all()
    )

    settled_names = _settled_names(db)
    stale_ids = [
        signal.id
        for signal, owner, name, url in rows
        if not is_relevant_story(signal.title or "", signal.url or "", *_name_on_github(owner, name, url, settled_names))
    ]
    if not stale_ids:
        return 0

    return db.query(ContextSignal).filter(ContextSignal.id.in_(stale_ids)).delete(
        synchronize_session=False
    )


def cleanup_old_context_signals(
    db: Session,
    max_age_days: int = CONTEXT_SIGNAL_MAX_AGE_DAYS,
    max_per_repo: int = CONTEXT_SIGNAL_MAX_PER_REPO
) -> dict[str, int]:
    """
    移除舊的情境訊號以防止資料庫無限成長。

    策略：
    1. 移除超過 max_age_days 天沒有再抓到過的訊號（看 fetched_at）
    2. 每個 repo 只留最近抓到的 max_per_repo 筆
    3. 移除以現行關聯規則來看不該存在的訊號

    Args:
        db: 資料庫 session
        max_age_days: 移除超過此天數的訊號（預設 90）
        max_per_repo: 每個 repo 最多保留的訊號數（預設 100）

    Returns:
        清理統計：{deleted_by_age, deleted_by_limit, deleted_as_irrelevant}
    """
    cutoff_date = utc_now() - timedelta(days=max_age_days)
    deleted_by_age = _cleanup_signals_by_age(db, cutoff_date)
    deleted_by_limit = _cleanup_signals_by_limit(db, max_per_repo)
    deleted_as_irrelevant = _cleanup_irrelevant_signals(db)

    db.commit()
    if deleted_by_age or deleted_by_limit or deleted_as_irrelevant:
        # 刪到最大 id 的話之後的新列會重用 id（見 services/digest.py）
        lower_cursor_to_existing(db)

    if deleted_by_age > 0 or deleted_by_limit > 0 or deleted_as_irrelevant > 0:
        logger.info(
            f"[上下文] 上下文訊號清理: 依時間刪除 {deleted_by_age} 筆、"
            f"依上限刪除 {deleted_by_limit} 筆、"
            f"因與 repo 無關刪除 {deleted_as_irrelevant} 筆"
        )

    return {
        "deleted_by_age": deleted_by_age,
        "deleted_by_limit": deleted_by_limit,
        "deleted_as_irrelevant": deleted_as_irrelevant,
    }
