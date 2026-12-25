"""熱門主題建議。

回答的問題是「現在有哪些主題正在升溫，而我想不到要把它加進興趣清單」——
所以它刻意不從使用者既有的興趣或 star 推導（那只會回傳已經在圈內的東西），
而是直接看世界上最近冒出來的新專案在標什麼。

方法（每一條都是實測後留下的，不是設計時的猜測）：

1. 取兩個切面：最近 60 天建立、①≥100 星（頭部）②30–99 星（長尾）。
   實測過第三個切面「最近更新排序」——它量到的是 commit 頻率而非興趣，
   前 20 名有一半是漫畫下載器，所以不用。
2. 取兩個切面的交集，濾掉只在單一切面爆發的假象。
3. 依「升溫比值」＝ 樣本用量 ÷ 全站總量 排序。只看樣本用量會讓
   ai / python / typescript 這種通用詞霸榜，但它們當搜尋條件毫無鑑別度。
   （用「全站總量超過 N 就排除」試過，那會誤殺 mcp、claude-code 這些
   使用者實際上最好用的詞——絕對數量是錯的訊號，比值才是。）
4. 不做硬性排除、不強調名次：31 vs 30 的差距在雜訊內，排名會給人虛假的精確感。
   使用者自己看數字決定要不要加。

全站總量變動很慢（typescript 有 40 萬個 repo，明天不會變 39 萬），所以另外快取，不跟樣本一起每次重抓：
每個詞各自記查詢日期，超過 GLOBAL_COUNT_TTL_DAYS 天才重查。穩定後每次重算只需查新的候選詞與到期的。
"""

import asyncio
import json
import logging
from collections.abc import Callable
from dataclasses import dataclass, asdict
from datetime import date, timedelta

from sqlalchemy.orm import Session

from db.database import get_db_session
from db.models import AppSettingKey, Interest
from services.github import GitHubService
from services.settings import get_setting, set_setting
from utils.time import utc_now

logger = logging.getLogger(__name__)

# 取樣範圍
SAMPLE_DAYS = 60
PAGES_PER_FACET = 3
HEAD_FACET = ">=100"
TAIL_FACET = "30..99"
# 交集後依樣本用量取前 N 個去查全站總量（每個要一次搜尋請求，故設上限）
MAX_CANDIDATES = 30
# 回傳給前端的數量
RESULT_SIZE = 20
# 一個詞的全站總量用幾天才重查
GLOBAL_COUNT_TTL_DAYS = 7
# 兩次搜尋請求之間的間隔。GitHub 搜尋配額是 30 次/分鐘，本流程要打 6–36 次，
# 不節流就會在幾秒內撞上限（實測會直接回 429）。間隔 2.2 秒時每分鐘最多約 27 次（請求本身還要時間，實際更少），
# 留一點餘裕給同時進行的 feed 產生或使用者搜尋。
SEARCH_INTERVAL_SECONDS = 2.2


@dataclass
class TrendingTopic:
    """一個主題的取樣結果。

    刻意不含「是否已加入興趣清單」——那是興趣清單的狀態，不是主題的屬性，
    存進快取就會被凍結在重算的那一刻。見 with_membership()。
    """
    topic: str
    sample_count: int      # 取樣到的新專案裡有幾個標了這個 topic（兩個切面合計）
    global_count: int      # 全 GitHub 有幾個 repo 標了它
    heat: float            # 升溫比值：每十萬個標了它的 repo 中，有幾個在這次的樣本裡


async def _paced_search(github: GitHubService, **kwargs) -> dict:
    """節流過的搜尋：每次呼叫前先等 SEARCH_INTERVAL_SECONDS。"""
    await asyncio.sleep(SEARCH_INTERVAL_SECONDS)
    result: dict = await github.search_repos(**kwargs)
    return result


# 進度回報：(階段, 已完成, 總數)。階段是 "sampling" 或 "counting"。
# 首次要跑兩分鐘左右，沒有進度的話使用者分不出「還在跑」與「卡住了」。
ProgressFn = Callable[[str, int, int], None]

PHASE_SAMPLING = "sampling"
PHASE_COUNTING = "counting"


async def _sample_facet(
    github: GitHubService,
    star_range: str,
    created_after: str,
    on_progress: ProgressFn | None = None,
    done_offset: int = 0,
) -> dict[str, int]:
    """對單一切面取樣，回傳 {topic: 出現次數}。"""
    counts: dict[str, int] = {}
    for page in range(1, PAGES_PER_FACET + 1):
        result = await _paced_search(
            github,
            query=f"created:>{created_after} stars:{star_range}",
            sort="stars",
            order="desc",
            per_page=100,
            page=page,
        )
        for item in result.get("items", []):
            for topic in item.get("topics", []) or []:
                counts[topic] = counts.get(topic, 0) + 1
        if on_progress:
            on_progress(PHASE_SAMPLING, done_offset + page, PAGES_PER_FACET * 2)
    return counts


@dataclass
class GlobalCount:
    """一個詞的全站總量，與查到它的日期（UTC）。"""
    count: int
    fetched_on: date


def _load_global_cache(db: Session) -> dict[str, GlobalCount]:
    """還沒到期的全站總量：{詞: GlobalCount}。"""
    raw = get_setting(AppSettingKey.TRENDING_GLOBAL_COUNTS, db)
    if not raw:
        return {}
    today = utc_now().date()
    try:
        # 1.2.0 存的是另一種格式（沒有 topics，整份只有一個日期），當作沒有快取
        cached = {
            topic: GlobalCount(entry["count"], date.fromisoformat(entry["fetched_on"]))
            for topic, entry in json.loads(raw).get("topics", {}).items()
        }
    except Exception as e:  # 快取損毀不該讓功能整個壞掉
        logger.warning(f"[熱門主題] 全站總量快取無法解析，重新計算: {e}")
        return {}
    # 日期在未來的（查的時候電腦時鐘快了）也重查，不然要等到那天再過 GLOBAL_COUNT_TTL_DAYS 天
    return {t: c for t, c in cached.items() if 0 <= (today - c.fetched_on).days <= GLOBAL_COUNT_TTL_DAYS}


def _save_global_cache(db: Session, counts: dict[str, GlobalCount]) -> None:
    topics = {t: {"count": c.count, "fetched_on": c.fetched_on.isoformat()} for t, c in counts.items()}
    set_setting(AppSettingKey.TRENDING_GLOBAL_COUNTS, json.dumps({"topics": topics}), db)


async def compute_trending_topics(
    db: Session,
    github: GitHubService,
    on_progress: ProgressFn | None = None,
) -> list[TrendingTopic]:
    """重新計算熱門主題。

    自己的請求已節流（見 SEARCH_INTERVAL_SECONDS）；搜尋配額跟每日推薦、探索搜尋共用，被限流時會丟 GitHubRateLimitError。
    首次最多打 36 次請求（取樣 6 次，加上最多 30 個候選詞各一次），光是節流的等待就約 80 秒，連請求本身大約兩分鐘；
    之後 GLOBAL_COUNT_TTL_DAYS 天內全站總量多半命中快取，只剩取樣的 6 次請求（節流的等待約 13 秒）；第一批到期那次又接近首次。
    """
    created_after = (utc_now().date() - timedelta(days=SAMPLE_DAYS)).isoformat()

    head = await _sample_facet(github, HEAD_FACET, created_after, on_progress, done_offset=0)
    tail = await _sample_facet(
        github, TAIL_FACET, created_after, on_progress, done_offset=PAGES_PER_FACET
    )

    # 交集：兩個切面都出現過才算數
    intersection = {t: head[t] + tail[t] for t in head if t in tail}
    if not intersection:
        logger.warning("[熱門主題] 兩個切面沒有交集，可能是搜尋回應異常")
        return []

    candidates = sorted(intersection.items(), key=lambda kv: -kv[1])[:MAX_CANDIDATES]

    global_counts = _load_global_cache(db)
    fetched_any = False
    # 只有全站總量快取裡沒有的才需要查，所以總數要先算出來——否則進度條會停在
    # 「0/30」然後突然跳完（快取全中時實際上一次都不用查）
    to_fetch = [t for t, _ in candidates if t not in global_counts]
    if on_progress:
        on_progress(PHASE_COUNTING, 0, len(to_fetch))
    for idx, topic in enumerate(to_fetch, start=1):
        # 只要 total_count，per_page=1 讓回應最小
        probe = await _paced_search(github, query=f"topic:{topic}", per_page=1)
        total = int(probe.get("total_count", 0) or 0)
        if total > 0:
            global_counts[topic] = GlobalCount(total, utc_now().date())
            fetched_any = True
        if on_progress:
            on_progress(PHASE_COUNTING, idx, len(to_fetch))
    if fetched_any:
        _save_global_cache(db, global_counts)

    results: list[TrendingTopic] = []
    for topic, sample_count in candidates:
        cached = global_counts.get(topic)
        if cached is None:  # GitHub 回的總量是 0，算不出比值
            continue
        results.append(TrendingTopic(
            topic=topic,
            sample_count=sample_count,
            global_count=cached.count,
            heat=round(sample_count / cached.count * 100_000, 1),
        ))

    results.sort(key=lambda r: -r.heat)
    return results[:RESULT_SIZE]


def with_membership(topics: list[dict], db: Session) -> list[dict]:
    """替每個主題標上「是否已在興趣清單裡」。

    每次讀取都重算，不隨結果一起快取：主題結果會一直放到使用者下次按更新，而興趣清單
    隨時會變。存進去的話，加入之後按鈕仍顯示「+」，再按一次拿到 409，
    看起來就像加不進去——實際發生過。

    舊快取裡若殘留這個欄位，這裡會覆蓋掉它。
    """
    existing = {row.term.lower() for row in db.query(Interest).all()}
    return [{**t, "already_added": str(t.get("topic", "")).lower() in existing} for t in topics]


def load_cached(db: Session) -> tuple[list[dict], str | None]:
    """讀出上次計算結果與時間。前端先顯示這個，不讓使用者等。"""
    raw = get_setting(AppSettingKey.TRENDING_TOPICS_CACHE, db)
    if not raw:
        return [], None
    try:
        payload = json.loads(raw)
        return payload.get("topics", []), payload.get("computed_at")
    except Exception as e:
        logger.warning(f"[熱門主題] 快取無法解析: {e}")
        return [], None


def save_cache(db: Session, topics: list[TrendingTopic]) -> str:
    """存這次的結果與計算時間，回傳計算時間。"""
    # 必須帶 Z：utc_now() 回傳 naive datetime（為了 SQLite 比較一致），
    # 直接 isoformat() 會產生沒有時區標記的字串，前端 new Date() 會把它
    # 當成「本地時間」——實測在 UTC+8 顯示成「8 小時前」，但其實是剛剛。
    computed_at = utc_now().isoformat() + "Z"
    set_setting(
        AppSettingKey.TRENDING_TOPICS_CACHE,
        json.dumps({"computed_at": computed_at, "topics": [asdict(t) for t in topics]}),
        db,
    )
    return computed_at


def save_progress(db: Session, phase: str, done: int, total: int) -> None:
    """寫入進度。刻意用獨立的設定鍵：輪詢進度不該去解析整份結果 JSON。"""
    set_setting(
        AppSettingKey.TRENDING_PROGRESS,
        json.dumps({"phase": phase, "done": done, "total": total}),
        db,
    )


def clear_progress(db: Session) -> None:
    """清掉進度。重算開始時與結束時呼叫，失敗也一樣。"""
    set_setting(AppSettingKey.TRENDING_PROGRESS, "", db)


def load_progress(db: Session) -> dict | None:
    """回傳進行中的進度；沒有在跑時回 None。例外：重算途中行程被強制結束的話，舊的進度會留到下一次重算開始。"""
    raw = get_setting(AppSettingKey.TRENDING_PROGRESS, db)
    if not raw:
        return None
    try:
        payload: dict = json.loads(raw)
        return payload
    except ValueError:  # 設定值不是合法 JSON（JSONDecodeError 是 ValueError 的子類）
        return None


# 正在跑的那一輪重算（見 refresh_trending_topics）
_running_refresh: asyncio.Task[tuple[list[TrendingTopic], str]] | None = None


async def _compute_and_save(github: GitHubService) -> tuple[list[TrendingTopic], str]:
    # 自己開 session：發起的請求可能比這一輪先結束（例如被取消），它的 session 那時會被關掉
    with get_db_session() as db:
        # 上一輪中途被強制結束時進度還留著，不清的話第一次回報之前畫面顯示的是那一輪的
        clear_progress(db)
        try:
            topics = await compute_trending_topics(
                db, github, on_progress=lambda phase, done, total: save_progress(db, phase, done, total)
            )
            computed_at = save_cache(db, topics)
        finally:
            # 失敗也要清，否則進度會留著，進度端點一直回報還在跑
            clear_progress(db)
    return topics, computed_at


async def refresh_trending_topics(github: GitHubService) -> tuple[list[TrendingTopic], str]:
    """重新計算熱門主題並存下，回傳結果與查詢時間。同時只跑一輪：已經有一輪在跑時接上它、等它的結果。

    前端等到逾時（4 分鐘）就中止請求、按鈕又能按，但中止請求不會停下處理中的端點，這一輪照樣跑完；
    再開一輪的話兩輪各自搜尋，多用一倍與每日推薦、探索搜尋共用的搜尋配額。
    等的請求被取消時不中止這一輪（shield）：別的請求可能也在等它
    """
    global _running_refresh
    task = _running_refresh
    if task is None or task.done():
        task = asyncio.create_task(_compute_and_save(github))
        _running_refresh = task
    return await asyncio.shield(task)
