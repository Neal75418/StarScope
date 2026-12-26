"""追蹤清單與 GitHub star 的同步。

比對鍵是 github_id 而非 full_name：repo 在 GitHub 上改名時 full_name 會變、
github_id 不變，用 full_name 比對會把改名判成「舊的消失 + 新的出現」，於是封存舊列
並建立新列，歷史快照從此斷成兩截。
"""
import json
import logging
from dataclasses import asdict, dataclass, field
from datetime import datetime, timedelta
from typing import Any

from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from db.models import AppSettingKey, Repo
from db.soft_delete import include_archived, restore
from services.github import (
    GitHubAPIError,
    GitHubNotFoundError,
    GitHubRateLimitError,
    core_rate_limited_until,
    note_core_rate_limit,
)
from services.settings import (
    TokenUnreadableError,
    clear_setting_if_equal,
    delete_settings_in_transaction,
    get_setting,
    hold_setting_if_equal,
    set_setting,
)
from services.snapshot import rename_to_github
from utils.errors import describe_failure
from utils.time import as_naive_utc, local_time_text, utc_now

logger = logging.getLogger(__name__)

# 同步鎖的有效期。鎖存在 DB 而非記憶體，所以行程被殺（sidecar 是 Tauri 的子行程，
# app 關閉時會被殺）時 finally 不會執行，鎖就永遠留著——之後每次同步都回
# already_running 且無介面可解除。以「開始時間」記錄並設有效期，讓陳舊的鎖自動失效。
# 一次同步實際只需一到數次請求，十分鐘遠超過任何正常情況。
STALE_LOCK_MINUTES = 10
# 處理首次同步待決清單時一個請求最多幾筆。處理時拿著上面這把鎖，一批要在鎖過期之前做完
# （假設與沒涵蓋的情況見 test_a_resolve_request_fits_in_the_sync_lock）；更長的清單由前端分批送
RESOLVE_MAX_NAMES_PER_REQUEST = 150


@dataclass
class RemoteStar:
    """GitHub 上的一個 star。payload 是原始的 repo 物件，用來建立本機列。"""
    github_id: int
    full_name: str
    owner: str
    name: str
    starred_at: datetime | None
    payload: dict


@dataclass
class SyncResult:
    added: int = 0
    restored: int = 0
    renamed: int = 0
    archived: int = 0
    skipped_reason: str | None = None
    # 首次同步時「app 裡有、GitHub 上沒有 star」的 repo。不自動封存，交由使用者決定
    # 要推上去還是封存；其餘時候恆為空。
    pending_local_only: list[str] = field(default_factory=list)
    # GitHub 上新加星、但名稱被本機另一列佔著（讓不開）而這一輪沒有加入的。分兩種，畫面給的處理方式不同：
    # 佔名的列用 github_id 問是 404（GitHub 上已經刪掉）→ 使用者要把它永久刪除；其他（暫時問不到、沒有 github_id、
    # 它自己的改名也被擋著）→ 下次同步會再試
    name_held: list[str] = field(default_factory=list)
    name_held_by_deleted: list[str] = field(default_factory=list)


@dataclass
class StarSyncOutcome:
    """最近一次同步留給設定頁的清單。存在後端、由同步狀態讀：只放在手動同步的回應裡的話，背景同步列出的沒地方看，
    按了同步還沒回來就離開設定頁，清單也就不見了"""
    pending_local_only: list[str] = field(default_factory=list)
    name_held: list[str] = field(default_factory=list)
    name_held_by_deleted: list[str] = field(default_factory=list)
    # 列出待決清單的那一輪同步是哪個帳號：清單處理完時，首次同步算這個帳號做完的
    account_id: int | None = None


def _names(value: object) -> list[str]:
    return [v for v in value if isinstance(v, str)] if isinstance(value, list) else []


def _account(value: object) -> int | None:
    # bool 也是 int：存的是 JSON，true 不是帳號
    return value if isinstance(value, int) and not isinstance(value, bool) else None


def read_star_sync_outcome(db: Session) -> StarSyncOutcome:
    """讀最近一次同步留下的清單；沒有或讀不懂時當成都是空的：同步狀態不能跟著讀不到。
    resolve 端點也靠它判斷處理完了沒，空的就不記首次同步完成（安全的方向，下一輪同步會重算）"""
    raw = get_setting(AppSettingKey.STAR_SYNC_OUTCOME, db)
    try:
        data = json.loads(raw) if raw else {}
    except ValueError:
        data = {}
    if not isinstance(data, dict):
        data = {}
    return StarSyncOutcome(
        pending_local_only=_names(data.get("pending_local_only")),
        name_held=_names(data.get("name_held")),
        name_held_by_deleted=_names(data.get("name_held_by_deleted")),
        account_id=_account(data.get("account_id")),
    )


def save_star_sync_outcome(outcome: StarSyncOutcome, db: Session) -> None:
    """存這一輪同步（或處理清單之後）的結果清單，設定頁從同步狀態讀。會 commit 這個 session。"""
    set_setting(AppSettingKey.STAR_SYNC_OUTCOME, json.dumps(asdict(outcome)), db)


@dataclass
class StarredFetch:
    """get_user_starred_with_dates 的回傳：清單本體＋是否被分頁上限截斷。"""
    stars: list[RemoteStar]
    truncated: bool = False
    # 這份清單是哪個 GitHub 帳號的（GET /user 的 id，跟清單用同一個 token 問）
    account_id: int | None = None


@dataclass
class SyncDiff:
    added: list[RemoteStar] = field(default_factory=list)
    restored: list[tuple[Repo, RemoteStar]] = field(default_factory=list)
    renamed: list[tuple[Repo, RemoteStar]] = field(default_factory=list)
    # star 日期需要補寫的：既不是新增也不是復原，只是本機的日期缺了或跟遠端不同。
    # 沒有這一項的話，同步前就存在的 repo 永遠拿不到 starred_at。
    restamped: list[tuple[Repo, RemoteStar]] = field(default_factory=list)
    archived: list[Repo] = field(default_factory=list)


def diff_starred(local: list[Repo], remote: list[RemoteStar]) -> SyncDiff:
    """算出本機要做哪些改動才會與遠端一致。不做任何寫入。

    local 必須包含已封存的列，否則重新 star 會被誤判成新增，而 full_name 是唯一鍵，
    新增會直接撞鍵。
    """
    by_id = {r.github_id: r for r in local if r.github_id is not None}
    diff = SyncDiff()
    seen: set[int] = set()

    for star in remote:
        seen.add(star.github_id)
        existing = by_id.get(star.github_id)
        if existing is None:
            diff.added.append(star)
            continue
        if existing.unstarred_at is not None:
            diff.restored.append((existing, star))
        elif existing.starred_at != star.starred_at:
            # 復原本來就會寫日期，所以只有「單純比對到」的才需要補
            diff.restamped.append((existing, star))
        if existing.full_name != star.full_name:
            diff.renamed.append((existing, star))

    for repo in local:
        # 沒有 github_id 就無從判斷遠端有沒有它，不能當成「已取消 star」
        if repo.github_id is None:
            continue
        if repo.github_id not in seen and repo.unstarred_at is None:
            diff.archived.append(repo)

    return diff


def _repo_from_star(star: RemoteStar) -> Repo:
    """直接用 starred 回應建列。

    不要再對每個 repo 呼叫一次 get_repo——首次同步有九十幾個，那是九十幾次額外
    請求，而且 App 啟動與背景收集器那一輪在同步之後接著跑的全量抓取（services/collection.py）本來就會再抓一次每個 repo。
    """
    p = star.payload
    return Repo(
        owner=star.owner,
        name=star.name,
        full_name=star.full_name,
        url=p.get("html_url") or f"https://github.com/{star.full_name}",
        description=p.get("description"),
        github_id=star.github_id,
        default_branch=p.get("default_branch"),
        language=p.get("language"),
        topics=json.dumps(p.get("topics", [])) if p.get("topics") else None,
        starred_at=star.starred_at,
    )


def _renames_that_fit(local: list[Repo], renamed: list[tuple[Repo, RemoteStar]]) -> list[tuple[Repo, RemoteStar]]:
    """這一輪做得了的改名：目標名稱被本機另一列佔著、而那一列這一輪不讓出名稱時（例如已封存、名稱過期的另一個 repo），
    flush 會撞 full_name 唯一鍵、整輪同步失敗，之後每一輪都一樣。這種先跳過，其他照常。

    在記憶體裡算、不查資料庫：同一輪的改名還沒 flush，查不到。一筆被跳過，它原本的名稱就不會讓出來，
    可能連帶擋住另一筆，所以重算到沒有新的被跳過為止。名稱不分大小寫比（同 rename_to_github），
    但「讓不讓出來」看列本身：唯一鍵分大小寫，a/new 與 A/New 可以同時存在，一列改走不代表另一列也讓出來了。
    """
    holders: dict[str, list[Repo]] = {}
    for r in local:
        holders.setdefault(r.full_name.lower(), []).append(r)
    fitting = list(renamed)
    while True:
        moving = {id(repo) for repo, _ in fitting}
        blocked = [
            (repo, star) for repo, star in fitting
            if any(o is not repo and id(o) not in moving for o in holders.get(star.full_name.lower(), []))
        ]
        if not blocked:
            return fitting
        for repo, star in blocked:
            logger.warning(f"[Star 同步] {repo.full_name} 在 GitHub 上叫 {star.full_name}，但這個名稱被本機另一列佔著，先不改名")
            fitting.remove((repo, star))


async def _move_stale_holders_aside(local: list[Repo], remote: list[RemoteStar], github: Any, db: Session) -> set[int]:
    """沒有加星、卻佔著這次某個加星 repo 名稱的列（名稱過期的舊列，多半已封存）：用 github_id 問 GitHub
    它現在叫什麼，名稱空著就改過去讓位，改名與新增才做得了。

    不讓的話新的 star 每一輪都加不進來，改名也一直被擋。
    問不到（GitHub 上已經不在、沒有 github_id、其他錯誤）就不動；被限流就不再問下一個（限流時繼續送可能被封鎖）、記下到什麼時候，
    GitHub 不接受 token（401）也是（下一個帶的是同一個 token；無效的驗證送多了，GitHub 會暫時連正確的 token 也拒絕）。
    名稱不分大小寫比（同 rename_to_github）。回傳用 github_id 問是 404 的列（GitHub 上已經刪掉）的 id。
    """
    starred_ids = {star.github_id for star in remote}
    wanted = {star.full_name.lower() for star in remote}
    holders = [r for r in local
               if r.github_id is not None and r.github_id not in starred_ids and r.full_name.lower() in wanted]
    # 先全部問完再改：問到一半被取消（關 App）時，改過的 ORM 物件會被解鎖的 commit 一起寫進去
    answers: list[tuple[Repo, dict]] = []
    deleted: set[int] = set()
    for holder in holders:
        try:
            answers.append((holder, await github.get_repo_by_id(int(holder.github_id))))
        except GitHubNotFoundError:
            deleted.add(int(holder.id))
            continue
        except GitHubRateLimitError as e:
            logger.warning("[Star 同步] 問名稱過期的列現在叫什麼時被限流，這一輪不再問")
            # 用另一個 session 記：同步的 session 一 commit，這一輪載入的列（local）全部過期，之後讀到時重新查
            note_core_rate_limit([e])
            break
        except GitHubAPIError as e:
            if e.status_code == 401:
                logger.warning("[Star 同步] 問名稱過期的列現在叫什麼時 GitHub 不接受 token，這一輪不再問")
                break
            logger.warning(f"[Star 同步] 問 {holder.full_name} 現在叫什麼失敗，先不動它: {e}")
            continue
        except Exception as e:  # 問不到這一個（斷網、回應不是 JSON）不能讓整輪同步失敗
            logger.warning(f"[Star 同步] 問 {holder.full_name} 現在叫什麼失敗，先不動它: {describe_failure(e)}")
            continue
    moved = False
    for holder, current in answers:
        name = current.get("full_name") or ""
        # 新名稱是這次另一個加星 repo 的：照理不會（GitHub 上兩個 repo 不會同名），資料對不起來就不動
        if not name or name.lower() in wanted:
            continue
        previous = holder.full_name
        if rename_to_github(holder, current, db):
            logger.info(f"[Star 同步] {previous} 在 GitHub 上已改名為 {holder.full_name}，讓出名稱")
            moved = True
    if moved:
        db.flush()
    return deleted


def _lock_is_held(raw: str | None) -> bool:
    """鎖是否仍然有效。無法解析的值視為未上鎖——寧可多跑一輪，也不要永久卡死。"""
    if not raw:
        return False
    try:
        # 鎖記的是 naive 的 UTC；帶時區的也換成 UTC 再比，直接相減會丟 TypeError
        started = as_naive_utc(datetime.fromisoformat(raw))
    except (ValueError, OverflowError):
        # OverflowError：讀得懂、但換成 UTC 時超出 datetime 的範圍
        logger.warning(f"[Star 同步] 鎖的時間格式無法解析，視為未上鎖: {raw!r}")
        return False
    return (utc_now() - started) < timedelta(minutes=STALE_LOCK_MINUTES)


# 這台電腦可能連著 GitHub 帳號的紀錄。username 在連結時寫（token 存進 Keyring 之後；存不進去就不寫），檢查連結狀態時發現
# 沒有時也會補抓（只用環境變數 token 的人走這條）；同步（與處理待決清單）寫其餘兩個。中斷連結與 token 被 GitHub 拒絕時
# 先刪 Keyring 裡的 token 再全部清掉（刪不掉就都不清），連結時先全部清掉再存 token。重置資料只清同步結果。
# v1.1.1 只有 username 與上次同步時間，而且從不清上次同步時間（中斷連結、token 被拒、重新連結都不清）：
# 只剩它時分不出來，當成可能還連著。
# 同步基準帳號不用看：它只跟上次同步時間一起寫、一起清
_MAY_BE_CONNECTED = (
    AppSettingKey.GITHUB_USERNAME,
    AppSettingKey.STAR_SYNC_OUTCOME,
    AppSettingKey.LAST_STAR_SYNC_AT,
)


def ensure_github_writable(github: Any, db: Session) -> None:
    """要寫 GitHub 的操作（加入、取消追蹤、復原、推上 GitHub）先問這裡。

    沒有 token 時這些操作只改本機：同步在沒有 token 時不跑，日後連結那次是首次同步、不自動封存。因為讀不到 Keyring 而
    沒有 token 時不一定是沒連結：帳號還連著的話，讀到之後的同步會把只在本機取消追蹤、GitHub 上還有 star 的復原
    （首次同步也一樣），不是首次同步時還會把只在本機加入的當成在 GitHub 上取消了 star 而封存。
    這時先重讀一次 Keyring，還是讀不到就不做。

    Keyring 裡有沒有 token 讀不到，看的是 _MAY_BE_CONNECTED 那幾個紀錄：任一個在就當成可能還連著。
    全都沒有的多半是從沒連結過或中斷連結之後，跟沒連結一樣只改本機。例外是連結時與之後檢查連結狀態時都沒抓到 username、
    又還沒同步過：Keyring 裡其實還有 token，在讀不到期間取消追蹤的，之後的首次同步會復原。
    只看其中一個不夠：待決清單還沒處理時沒有上次同步時間、重置資料與從 v1.1.1 升級上來時沒有同步結果、
    連結之後還沒同步過時只有 username，連結時沒抓到 username 的就沒有 username

    Raises:
        TokenUnreadableError: 讀不到 Keyring、又可能還連著（main.py 回 503）
    """
    if not github.token_unreadable or all(get_setting(key, db) is None for key in _MAY_BE_CONNECTED):
        return
    github.recheck_keyring()
    if github.token_unreadable:
        raise TokenUnreadableError("Keyring 讀不到 GitHub token，帳號可能還連著：不退成只改本機")


async def sync_starred_repos(db: Session, github: Any, *, background: bool = False) -> SyncResult:
    """把本機追蹤清單對齊 GitHub 的 star。

    守則：資訊不足時不執行移除——清單取得失敗、回 0 筆、被分頁上限截斷，或這一輪是首次同步（怎麼判斷見下面的
    is_first_sync）。封存雖可復原，但一次誤封存整份清單仍是這個功能最貴的誤動作。

    首次同步待決定的與名稱被擋住的清單存在後端（save_star_sync_outcome），設定頁從同步狀態讀：手動、背景跑的都一樣。
    background（App 啟動與背景收集器）：GitHub 限流期間（core_rate_limited_until）不送。設定頁按的照送
    """
    # 有沒有 token 看傳進來的 service（GitHubService 用 resolve_github_token，連環境變數也算）：加入與取消追蹤寫不寫
    # GitHub 看的是同一個 can_write。只看 keyring／資料庫的話，用環境變數 token 的人加入時有在 GitHub 加星、
    # 同步卻說要先連結——「沒有 token 時寫入與同步都不做，所以不會漂移」就不成立
    if not github.can_write:
        # 讀不到 Keyring 時不一定是沒連結：說讀不到，不說要先連結
        return SyncResult(skipped_reason="token_unreadable" if github.token_unreadable else "no_token")

    paused_until = core_rate_limited_until(db, authenticated=github.sends_token) if background else None
    if paused_until is not None:
        logger.info(f"[Star 同步] GitHub 限流中，{local_time_text(paused_until)} 之前不在背景同步，這次跳過")
        return SyncResult(skipped_reason="rate_limited")

    lock = try_hold_sync_lock(db)
    if lock is None:
        return SyncResult(skipped_reason="already_running")

    try:
        try:
            fetched = await github.get_user_starred_with_dates()
        except Exception as e:
            logger.warning(f"[Star 同步] 取得 starred 失敗，不執行任何移除: {describe_failure(e)}")
            # 被 core 配額限流時記下到什麼時候：之後的背景工作（App 啟動與背景收集器同步完接著跑的抓取也是）在那之前不送
            note_core_rate_limit([e], db)
            return SyncResult(skipped_reason="fetch_failed")

        remote, truncated = fetched.stars, fetched.truncated
        if not remote:
            logger.warning("[Star 同步] 回傳 0 筆，不執行任何移除")
            return SyncResult(skipped_reason="empty_response")

        # 必須含封存的：否則重新 star 會被判成新增而撞 full_name 唯一鍵
        local = include_archived(db.query(Repo)).all()
        deleted_holders = await _move_stale_holders_aside(local, remote, github, db)
        diff = diff_starred(local, remote)

        # 改名先於新增，且中間 flush 一次：repo 改名後，它原本的名字可能被另一個
        # 你也 star 的 repo 佔走。先做新增就會在舊列還持有那個 full_name 時 INSERT，
        # 撞上唯一鍵讓整輪同步 rollback。SQLAlchemy 目前的 flush 順序剛好正確，但正確性
        # 不該依賴我們沒有選擇的排序。
        renames = _renames_that_fit(local, diff.renamed)
        # 連結跟著 GitHub 現在的名稱改，名稱這一輪改不了的也一樣（同 rename_to_github）：url 不是唯一鍵、只拿來開頁面，
        # 留著舊名的話舊名可能已經被別的 repo 拿去用
        for repo, star in diff.renamed:
            repo.url = star.payload.get("html_url") or f"https://github.com/{star.full_name}"
        if len(renames) > 1:
            # 先全部改成暫時的名稱再改成正式的：UPDATE 照主鍵順序送，連鎖改名（o/lib-next → o/lib、
            # o/lib → o/lib-legacy）或互換名稱時，主鍵小的那列先改就撞上另一列還沒讓出的名稱。暫名含空白，不會是 GitHub 名稱
            for repo, _ in renames:
                repo.full_name = f"renaming {repo.id}"
            db.flush()
        for repo, star in renames:
            repo.full_name, repo.owner, repo.name = star.full_name, star.owner, star.name
        if renames:
            db.flush()

        # 名稱還被本機另一列佔著的（改名之後的名稱、不分大小寫）這一輪先不加：同名的 INSERT 會撞唯一鍵、整輪失敗；
        # 只差大小寫的不會撞（唯一鍵分大小寫），但 GitHub 的名稱不分大小寫，兩列會被當成同一個名稱（同 rename_to_github）
        holders_by_name: dict[str, list[Repo]] = {}
        for r in local:
            holders_by_name.setdefault(r.full_name.lower(), []).append(r)
        added = [star for star in diff.added if star.full_name.lower() not in holders_by_name]
        name_held: list[str] = []
        name_held_by_deleted: list[str] = []
        for star in diff.added:
            holding = holders_by_name.get(star.full_name.lower())
            if holding is None:
                continue
            if all(int(r.id) in deleted_holders for r in holding):
                name_held_by_deleted.append(star.full_name)
            else:
                name_held.append(star.full_name)
        if name_held or name_held_by_deleted:
            logger.warning(
                f"[Star 同步] 名稱被本機另一列佔著，這一輪沒有加入：{', '.join(name_held + name_held_by_deleted)}")
        for star in added:
            db.add(_repo_from_star(star))
        for repo, star in diff.restored:
            restore(repo)
            repo.starred_at = star.starred_at
        for repo, star in diff.restamped:
            repo.starred_at = star.starred_at
        # 鎖還是自己的才往下（見 confirm_sync_lock）：做到鎖過期時，處理清單的請求可能已經接手、加星並記下首次同步完成，
        # 這輪拿到的 starred 卻是它加星之前的，照下面的判斷會把剛加星的封存。
        # 要放在最後一個 await（上面問 GitHub 名稱過期的列現在叫什麼）之後：確認會拿 SQLite 的寫入鎖，帶著它等網路的話，
        # 別處的寫入都要等 GitHub 回應、這一輪 commit 之後才寫得進去；在 event loop 上等鎖的寫入還會卡住整個 loop，
        # 這一輪也跟著停住，等滿 30 秒報 database is locked
        if not confirm_sync_lock(db, lock):
            db.rollback()
            return SyncResult(skipped_reason="already_running")
        # 首次同步的差異是歷史遺留，之後的差異才代表使用者取消了 star。
        # 用同一套邏輯處理會把歷史遺留當成使用者的決定。
        # 看的是這個帳號做完過首次同步沒有：換了帳號卻沒經過連結或斷開（例如只換了環境變數的 GITHUB_TOKEN）時，
        # 照上一個帳號的紀錄算的話，新帳號沒加星的整批封存。不知道是哪個帳號（升級前的紀錄、清單沒帶帳號）也當首次同步
        account_id = fetched.account_id
        is_first_sync = (account_id is None
                         or get_setting(AppSettingKey.STAR_SYNC_BASELINE_ACCOUNT, db) != str(account_id))
        # 截斷＝資訊不足：清單缺的那截裡的 repo 會全數落進 diff.archived，
        # 但那是「沒看到」不是「已取消 star」。照模組守則：資訊不足時不執行移除。
        skip_removals = is_first_sync or truncated
        if truncated and diff.archived:
            logger.warning(
                f"[Star 同步] 清單被截斷，跳過 {len(diff.archived)} 筆移除（資訊不足）")
        pending: list[str] = []
        if is_first_sync and not truncated:
            # 截斷時 diff.archived 是「沒看到」不是「本機獨有」，
            # 放進 pending 會讓 UI 請使用者封存一批其實還 star 著的 repo
            pending = [r.full_name for r in diff.archived]
        elif not skip_removals:
            for repo in diff.archived:
                repo.unstarred_at = utc_now()
        # 首次同步：記錄的帳號、上次同步時間與上一輪的清單，跟這一輪的改動在同一個交易清掉。下面再各自寫上：清單每一輪都存，
        # 上次同步時間沒有待決的就寫，帳號只在這一輪做完首次同步時寫。
        # 下面的寫入中途失敗（資料庫鎖住、app 被關掉）時，留下的只會比寫完少：清單沒存成的話三個都不在；帳號寫上時，
        # 本機已經跟這個帳號對齊。三個各自不能留著的原因：
        # - 記錄的帳號：這一輪已經把現在這個帳號的 star 加進本機，本機不再是只跟記錄的帳號對齊過。留著的話換回那個帳號時，
        #   這段期間加進來的會被當成取消了 star 而封存
        # - 上一輪的清單：上一個帳號的清單留著的話，處理它會把首次同步記成那個帳號做完的
        # - 上次同步時間：前端靠「有待決清單時沒有上次同步時間」判斷逾時的動作做完了沒（useStarSync 的 syncDone、resolveDone）；
        #   換了帳號時存著的是上一個帳號同步的時間，存清單之後才清就有空窗
        if is_first_sync:
            delete_settings_in_transaction([AppSettingKey.STAR_SYNC_BASELINE_ACCOUNT, AppSettingKey.LAST_STAR_SYNC_AT,
                                            AppSettingKey.STAR_SYNC_OUTCOME], db)

        try:
            db.commit()
        except IntegrityError as e:
            # 同步途中別處先新增了同一個 repo（在 app 裡加入儲存庫不拿同步的鎖）時撞唯一鍵：這一輪放棄、什麼都不寫，
            # 下一輪就看得到那一列。兩個同步同時通過鎖檢查時也走不到這裡：先寫鎖的確認時鎖已經換掉就放棄（見 confirm_sync_lock）；
            # 還沒換的話，後寫的要等先寫的 commit 完才寫得進去，之後讀得到對方新增的列
            db.rollback()
            if not added:
                # commit 階段唯一會撞唯一鍵的是 added 的 INSERT。沒有新增卻出現
                # IntegrityError＝這批資料本身違反約束，吞成 race 會讓同步從此
                # 每輪都謊報「在 app 裡加入了同一個儲存庫」且 LAST_STAR_SYNC_AT 永不更新
                raise
            logger.warning(f"[Star 同步] 新增時撞唯一鍵（同步途中別處先加入了同一個 repo），本輪放棄、沒有寫入：{e.orig}")
            return SyncResult(skipped_reason="race_lost")
        save_star_sync_outcome(StarSyncOutcome(
            pending_local_only=pending, name_held=name_held, name_held_by_deleted=name_held_by_deleted,
            account_id=account_id), db)
        # 首次同步列出「app 裡有、GitHub 上沒有 star」的讓使用者決定，之後的同步才自動封存。有待決定的就還不算完成：
        # 不管是背景還是手動跑的，使用者沒處理（resolve 端點）之前記成完成的話，下一輪就把它們封存。加入照做。
        # 前端靠「有待決清單時沒有上次同步時間」判斷逾時的清單動作後來做完了沒（useStarSync 的 resolveDone）：
        # 改成之後的同步也列待決清單的話，那邊要一起改。
        # 被截斷的首次同步照樣記上次同步時間（一直超過分頁上限的人設定頁才不會一直說沒同步過），但不記帳號：
        # 截斷時分不出沒看到跟本機獨有、列不出待決清單，之後沒被截斷的那一輪才列出來讓使用者決定
        if is_first_sync and account_id is not None and not truncated and not pending:
            set_setting(AppSettingKey.STAR_SYNC_BASELINE_ACCOUNT, str(account_id), db)
        if not pending:
            set_setting(AppSettingKey.LAST_STAR_SYNC_AT, utc_now().isoformat() + "Z", db)
        else:
            logger.info(f"[Star 同步] 首次同步：有 {len(pending)} 個 repo 在追蹤清單、但沒有在 GitHub 加星，"
                        "列在設定頁等使用者決定，在那之前不自動封存")
        logger.info(
            f"[Star 同步] 新增 {len(added)}、復原 {len(diff.restored)}、"
            f"改名 {len(renames)}、"
            f"封存 {0 if skip_removals else len(diff.archived)}"
            + (f"、待決定 {len(pending)}" if pending else ""))
        return SyncResult(added=len(added), restored=len(diff.restored),
                          renamed=len(renames),
                          archived=0 if skip_removals else len(diff.archived),
                          pending_local_only=pending, name_held=name_held,
                          name_held_by_deleted=name_held_by_deleted)
    except Exception:
        # flush、確認鎖或 commit 失敗（例如另一個行程正在寫、SQLite 回 database is locked）時 session 卡在失敗的交易裡：
        # 不先 rollback，下面解鎖就撞上 PendingRollbackError，蓋掉這個錯誤、鎖也留在資料庫（之後 10 分鐘都說已經在同步）。
        # 不是資料庫的錯誤也要 rollback：改名已經 flush 了，解鎖的 commit 會把做到一半的這一輪一起寫進去。
        # IntegrityError 那條已經自己 rollback，再一次無害。
        # 被取消（asyncio.CancelledError 不是 Exception）時不經過這裡：拿鎖之後的 await 都在任何改動之前（抓 starred、
        # _move_stale_holders_aside 先全部問完才改名），解鎖的 commit 只寫放鎖。在改動之後加 await 的話，這裡要改接 BaseException
        db.rollback()
        raise
    finally:
        release_sync_lock(db, lock)


def try_hold_sync_lock(db: Session) -> str | None:
    """拿星標同步的鎖，回傳寫進去的值（放鎖時用它認出是不是自己的）；別人拿著（沒過期）回 None。
    同步與處理首次同步的待決清單共用這把：兩個交錯的話，同步開始拿 starred 之後（第一頁拿完才加的星不會出現在結果裡）、
    讀「是不是首次同步」之前清單先被處理完，這輪同步會把剛加星的封存。
    鎖 STALE_LOCK_MINUTES 就算過期：處理清單一個請求最多 RESOLVE_MAX_NAMES_PER_REQUEST 筆，網路正常時一批做得完。
    檢查與寫入不是原子的，兩個行程（App、launchd 收集器）幾乎同時檢查時都會以為拿到。鎖那一列已經在的話，留下的是後寫的那個：
    先寫的那個寫入前確認（confirm_sync_lock）時鎖已經換掉就放棄；還沒換的話，後寫的要等這次確認所在的交易結束才寫得進鎖。
    第一次拿鎖（還沒有那一列）兩邊都新增的話，後 commit 的那個撞唯一鍵、從這裡拋出"""
    if _lock_is_held(get_setting(AppSettingKey.STAR_SYNC_RUNNING, db)):
        return None
    stamp = utc_now().isoformat()
    set_setting(AppSettingKey.STAR_SYNC_RUNNING, stamp, db)
    return stamp


def confirm_sync_lock(db: Session, stamp: str) -> bool:
    """寫入前確認鎖還是自己的（值還是 try_hold_sync_lock 回傳的那個）。不 commit：確認之後到下一次 commit 的寫入
    跟這次確認是原子的（見 hold_setting_if_equal）。確認不到時呼叫端要先 rollback 再放棄：flush 過的與還沒
    flush 的改動（改名、新增、復原、封存）才不會被放鎖的 commit 一起寫進去。

    做太久（例如中途系統睡眠）鎖會過期、被下一個同步或處理清單的請求拿走。對方可能做到一半、也可能做完了：
    照自己在那之前看到的狀態寫下去，同步與處理清單交錯的結果就是 try_hold_sync_lock 說的封存
    """
    return hold_setting_if_equal(AppSettingKey.STAR_SYNC_RUNNING, stamp, db)


def release_sync_lock(db: Session, stamp: str) -> None:
    """放鎖，只放自己拿的（值還是 try_hold_sync_lock 回傳的那個）。會 commit 這個 session。

    做太久（例如中途系統睡眠）鎖會過期、被下一個同步或下一個處理清單的請求拿走：替對方放掉的話，又有第三個拿得到，
    兩個交錯就是 try_hold_sync_lock 說的封存
    """
    if not clear_setting_if_equal(AppSettingKey.STAR_SYNC_RUNNING, stamp, db):
        # 兩邊重疊過，留下紀錄才查得到（寫入前的確認見 confirm_sync_lock）
        logger.warning("[Star 同步] 鎖在放掉之前已經不是自己的（這一輪做到鎖過期被別人接手，例如中途系統睡眠；或兩個行程幾乎同時拿鎖），"
                       "不替對方放鎖")


def sync_is_running(db: Session) -> bool:
    """同步是否進行中——含 10 分鐘過期判斷。

    只用 bool(非空字串) 判斷的話，行程被殺後殘留的鎖過期了，sync/status 端點還會回報同步中；
    這裡把 _lock_is_held 的同一套規則開放給查詢端。
    """
    return _lock_is_held(get_setting(AppSettingKey.STAR_SYNC_RUNNING, db))
