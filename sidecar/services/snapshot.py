"""
共用快照服務，負責建立/更新 repo 快照。
消除 routers/repos.py 與 services/scheduler.py 間的重複，
並封裝完整的 repo 更新流程（中繼資料 + 快照 + 訊號 + commit），
以防止時序耦合問題。
"""

import logging

from sqlalchemy import func
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.orm import Session

from constants import DEFAULT_SNAPSHOT_RETENTION_DAYS, MAX_SNAPSHOT_RETENTION_DAYS, MIN_SNAPSHOT_RETENTION_DAYS
from db.models import Repo, RepoSnapshot
from db.soft_delete import include_archived
from schemas.time import to_utc_iso
from services.analyzer import calculate_signals
from utils.time import utc_now

logger = logging.getLogger(__name__)


# GitHub API 中真正的 watcher 欄位（訂閱通知的使用者）。
# 注意：`watchers_count` 是等同於 `stargazers_count` 的舊欄位。
_WATCHERS_FIELD = "subscribers_count"


def parse_snapshot_retention_days(value: str | None) -> int | None:
    """快照保留天數的設定值換成天數：沒設定過是預設值；不是設定頁能設的範圍內的整數時回 None，要怎麼辦由呼叫端決定"""
    if value is None:
        return DEFAULT_SNAPSHOT_RETENTION_DAYS
    try:
        days = int(value)
    except ValueError:
        return None
    return days if MIN_SNAPSHOT_RETENTION_DAYS <= days <= MAX_SNAPSHOT_RETENTION_DAYS else None


def latest_snapshot_written_at(db: Session) -> str | None:
    """最新一筆快照的寫入時間（fetched_at 的最大值，帶時區的 ISO 字串）；還沒有快照時回 None。

    診斷頁的「最近快照」與同步狀態共用（前端靠後者發現背景抓取寫了新資料）。從資料庫取，
    背景收集器那個行程寫的也看得到。

    取 fetched_at（實際寫入時間）而非 snapshot_date：後者只有日期，前端當成午夜解析，顯示的其實是「距今天午夜多久」，
    當日停滯看不出來。快照是 upsert，同一天重抓也會更新 fetched_at；回填新建的歷史日期快照帶的是「現在」的寫入時間，
    回填後算剛寫入——這裡回答的是「資料多久前寫入」，不是「最新快照是哪天」。

    必須帶時區：fetched_at 是 naive UTC，不帶 tzinfo 的字串會被 JS 當本地時間解析，UTC+8 之下算出
    負數年齡，formatRelativeTime 的 guard 讓它永遠顯示「剛剛」。
    """
    latest = db.query(func.max(RepoSnapshot.fetched_at)).scalar()
    return to_utc_iso(latest) if latest else None


def tracked_repos_fetched_at(db: Session) -> str | None:
    """追蹤中的 repo 至少有一半在這個時間或之後從 GitHub 抓過（帶時區的 ISO 字串）；抓過的不到一半時回 None。

    儀表板的新鮮度標籤與診斷頁的「最近成功抓取」用。取一半，不取最新的一筆，也不等全部：只加入一個 repo、只重新整理一張卡片、
    或才抓幾個就被限流停下時，其他的還是舊的；有一個一直抓不到（例如在 GitHub 上刪掉了），等全部的話時間就再也不動。
    從資料庫算，不記在記憶體：重開 app 之後還在，背景收集器那個行程抓的也算。
    只看抓取寫下的列：回填新建的列 fetched_at 是回填當下（RepoSnapshot.observed）。封存的 repo 不算（db/soft_delete.py）
    """
    tracked = db.query(func.count(Repo.id)).scalar() or 0
    fetched_at = func.max(RepoSnapshot.fetched_at)
    # 每個 repo 最近一次抓到的時間由新到舊排，取剛好湊滿一半的那一個
    half = (
        db.query(fetched_at)
        .join(RepoSnapshot.repo)
        .filter(RepoSnapshot.observed)
        .group_by(RepoSnapshot.repo_id)
        .order_by(fetched_at.desc())
        .offset(max(tracked - 1, 0) // 2)
        .limit(1)
        .scalar()
    )
    return to_utc_iso(half) if half else None


def create_or_update_snapshot(repo: Repo, github_data: dict, db: Session) -> None:
    """建立或更新 repo 的今日快照（原子 upsert）。

    使用 `subscribers_count` 作為 watcher 數
    （GitHub API 中訂閱通知者的正確欄位）。

    必須是 INSERT ... ON CONFLICT 而不是先查後寫：App 與 launchd 無頭收集器是
    兩個行程，登入時（App 自啟 + RunAtLoad）會在同一分鐘內各自抓同一批 repo，
    check-then-act 會讓後 commit 的一方撞 uq_snapshot_repo_date，該 repo 整輪
    更新被 rollback 沖銷。寫訊號的 analyzer.calculate_signals 也用 upsert，理由見那裡。

    附帶的刻意行為：SessionLocal 是 autoflush=False，用 ORM 的 add() 寫的話，
    「當天首次抓取」的快照在同一 transaction 內的 calculate_signals 看不到
    （尚未 flush），每天第一輪的 stars_delta_1d 都會被吞成 None。core upsert
    立即落 DB，同 transaction 的 SELECT 查得到；有測試釘住這件事。
    """
    # 快照日期取自寫入時間本身：觀測列靠兩者同一個 UTC 日認出來（RepoSnapshot.observed），分兩次取會在午夜錯開
    now = utc_now()
    stmt = sqlite_insert(RepoSnapshot).values(
        repo_id=repo.id,
        stars=github_data.get("stargazers_count", 0),
        forks=github_data.get("forks_count", 0),
        watchers=github_data.get(_WATCHERS_FIELD, 0),
        open_issues=github_data.get("open_issues_count", 0),
        snapshot_date=now.date(),
        fetched_at=now,
    )
    stmt = stmt.on_conflict_do_update(
        index_elements=["repo_id", "snapshot_date"],
        set_={
            "stars": stmt.excluded.stars,
            "forks": stmt.excluded.forks,
            "watchers": stmt.excluded.watchers,
            "open_issues": stmt.excluded.open_issues,
            "fetched_at": stmt.excluded.fetched_at,
        },
    )
    db.execute(stmt)


def rename_to_github(repo: Repo, github_data: dict, db: Session) -> bool:
    """把這一列改成 GitHub 上現在的名稱（連同連結）。回傳改完之後這一列的名稱是不是 GitHub 上的那個。

    名稱被另一列佔著（full_name 是唯一鍵）時名稱不改、回 False：那一列多半是名稱過期的舊列，
    或舊版本留下的重複列（同一個 github_id），改了會撞鍵——手動抓取回 500、排程每一輪都算這一列失敗。
    連結照樣改：url 不是唯一鍵、只拿來開頁面，留著舊名的話舊名可能已經被別的 repo 拿去用，點了開的是那個 repo。
    """
    full_name = github_data.get("full_name")
    if not full_name:
        return True
    # 名稱沒變也要改：上一次名稱被佔著時連結跟著新名改了，GitHub 上又改回來的話要跟著改回來
    repo.url = f"https://github.com/{full_name}"
    if full_name == repo.full_name:
        return True
    taken = (
        include_archived(db.query(Repo.id))
        .filter(func.lower(Repo.full_name) == full_name.lower(), Repo.id != repo.id)
        .first()
    )
    if taken is not None:
        logger.warning(f"[Repo] {repo.full_name} 在 GitHub 上叫 {full_name}，但這個名稱被本機另一列佔著，先不改名（連結已改）")
        return False
    repo.owner = (github_data.get("owner") or {}).get("login") or repo.owner
    repo.name = github_data.get("name") or repo.name
    repo.full_name = full_name
    return True


def update_repo_from_github(repo: Repo, github_data: dict, db: Session) -> None:
    """把 GitHub 的回應寫進這一列：中繼資料、今日快照、訊號，最後一起 commit（commit 的是傳進來的 session）。

    回應的 id 跟這一列的 github_id 不同時（用名稱查到的是別的 repo）只記 warning、什麼都不寫，也不告訴呼叫端。
    """
    # 先驗證身分。抓取是用 owner/name 查的，而名稱不是穩定的識別碼——repo 會改名，
    # 舊名字可能被別人佔走。那時 GitHub 回的是 200（別人的 repo，沒有導向），
    # 照單全收就會把別人的星數與描述寫進你的列，而且完全無聲。
    incoming_id = github_data.get("id")
    if repo.github_id is not None and incoming_id is not None and incoming_id != repo.github_id:
        logger.warning(
            f"[Repo] {repo.full_name} 查到的是不同的 repo"
            f"（本機 id={repo.github_id}、回應 id={incoming_id}），略過本次更新")
        return

    repo.description = github_data.get("description")
    repo.language = github_data.get("language")
    if repo.github_id is None and incoming_id is not None:
        # 沒有 github_id 的舊列：補上，之後加入、同步與寫 GitHub 才能用 id 認出它
        repo.github_id = incoming_id
    # id 相同就是同一個 repo，改名要跟著更新——否則下次還是拿舊名去查，
    # 一直依賴導向，而舊名總有一天會被佔走。名稱被本機另一列佔著時先不改（見 rename_to_github）
    previous_name = repo.full_name
    if rename_to_github(repo, github_data, db) and repo.full_name != previous_name:
        logger.info(f"[Repo] {previous_name} 已更名為 {repo.full_name}")
    repo.updated_at = utc_now()

    create_or_update_snapshot(repo, github_data, db)
    calculate_signals(repo.id, db)
    db.commit()
