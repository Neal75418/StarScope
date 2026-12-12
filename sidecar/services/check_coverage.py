"""追蹤中的專案有幾個還沒被各種檢查涵蓋過：畫面說「沒有新版本／HN／訊號」之前，要先知道現在追蹤的每個都檢查過。

只看加入與從封存放回的時間：在最後一次檢查（版本抓取、HN 抓取、訊號偵測）之後才加入或放回的，或那種檢查從沒做完過時，
算還沒檢查（封存期間的檢查看不到它，放回的沿用第一次加入的時間，所以另外看放回的時間）。記下的檢查時間在未來時，
也當成那種檢查沒做完過。
不看那一輪裡個別 repo 的失敗：版本抓取與偵測都刻意不要求全部成功（一個壞掉的 repo 會讓畫面一直說沒檢查完）。
"""
from datetime import datetime
from typing import TypedDict

from sqlalchemy import or_
from sqlalchemy.orm import Session

from db.models import AppSettingKey, Repo
from services.anomaly_detector import last_detection_checked
from services.settings import get_setting
from utils.time import as_naive_utc, utc_now


class UncheckedRepos(TypedDict):
    releases: int
    hn: int
    signals: int
    # 三種檢查至少一種還沒涵蓋的
    any: int
    # 追蹤中（沒封存）的總數
    tracked: int


def _checked_at(key: str, db: Session) -> datetime | None:
    """設定裡的檢查時間，換成跟 added_at 一樣的 naive UTC；沒有、讀不懂或在未來時回 None（當成沒檢查過）。

    在未來（寫下時系統時鐘快了、之後校正回來）時分不出那次檢查涵蓋了誰：之後才加入的，加入時間也比它早，
    照比會被算成檢查過。版本與 HN 抓取的閘門也把在未來的時間當成該抓了（release_fetcher.fetched_recently、
    context_fetcher.hn_fetched_recently），下一次那種檢查做完時記下的時間蓋掉它
    """
    raw = get_setting(key, db)
    if not raw:
        return None
    try:
        # 版本抓取的時間是 naive 的 UTC（已安裝的舊版也讀它，格式不能改），其他是帶時區的
        at = as_naive_utc(datetime.fromisoformat(raw))
    except (ValueError, OverflowError):
        # OverflowError：讀得懂、但換成 UTC 時超出 datetime 的範圍
        return None
    return None if at > utc_now() else at


def unchecked_repos(db: Session) -> UncheckedRepos:
    """追蹤中的 repo 有幾個還沒被版本抓取、HN 抓取、訊號偵測涵蓋（封存的不算，查詢預設排除）。

    版本與 HN 記的是那一輪開始的時間，抓取進行中才加入的會算沒檢查。偵測記的是做完的時間，
    偵測進行中加入的會被當成檢查過，到下一次偵測為止
    """
    tracked = db.query(Repo).count()

    def added_after(at: datetime | None) -> int:
        if at is None:
            return tracked
        return db.query(Repo).filter(or_(Repo.added_at > at, Repo.restored_at > at)).count()

    releases_at = _checked_at(AppSettingKey.LAST_RELEASE_FETCH_AT, db)
    hn_at = _checked_at(AppSettingKey.LAST_HN_FETCH_AT, db)
    # 跟訊號摘要的 detection_ran 同一個判斷：完成時間與檢查數都在才算做完過
    signals_at = (
        _checked_at(AppSettingKey.LAST_SIGNAL_DETECTION_AT, db) if last_detection_checked(db) is not None else None
    )
    releases, hn, signals = added_after(releases_at), added_after(hn_at), added_after(signals_at)
    return {
        "releases": releases,
        "hn": hn,
        "signals": signals,
        # 每種檢查沒涵蓋的都是「加入或放回的時間晚於某個時間點」的那一段（沒做過時是全部），
        # 三段一個包含另一個，聯集就是最大的那段
        "any": max(releases, hn, signals),
        "tracked": tracked,
    }
