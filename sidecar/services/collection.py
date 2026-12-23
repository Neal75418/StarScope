"""
收集一輪：星標同步 → 全量抓取 → 警報 → HN → 新版本 → 快照清理。

App 啟動（main.py 的 lifespan）與背景收集器（run_jobs.py）跑的都是這一輪，只寫在這裡：順序、容錯與各步怎麼叫
（警報與快照清理在執行緒裡跑、HN 與新版本在間隔內剛抓過就跳過、星標同步是背景的）兩邊才會一樣。

- 星標同步先於抓取：抓取跑的是當下的追蹤清單，先抓的話這一輪會漏掉同步剛加進來的 repo，也會浪費請求在剛被封存的
  那些上面
- 同步失敗不擋抓取：沒有新的 star 時，既有清單的資料仍然該更新。後五步各自把可恢復的錯誤吞掉、以回傳值表示（見各 job），
  這裡原樣帶回；沒吞掉的例外往外拋
- 快照清理放最後：這一輪的抓取與偵測先用到現有的快照。每一輪都清、不看上次清理的時間（理由見
  cleanup_snapshots_for_collection）：App 的 24 小時排程每次啟動都重新計時，常關的 App 輪不到
- 取消時停在正在 await 的那一步，後面的不跑。警報與快照清理是同步函式、放在執行緒裡跑（不卡住 event loop）：取消只停得了
  等它的這一端，執行緒會跑到做完
"""

import asyncio
import logging
from dataclasses import dataclass

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class CollectionResult:
    """一輪裡後五步的結果：背景收集器寫進心跳，App 啟動不看（各 job 自己記了日誌，抓取與警報另外記了診斷頁的健康狀態）。

    星標同步沒有欄位：略過或失敗時這一輪記一行日誌，心跳不報它（同步失敗不擋抓取，資料照樣更新）
    """

    # fetch_all_repos_job 的回傳；None＝同一個行程裡已經有一輪在抓
    fetch_counts: dict[str, int | str] | None
    # 以下四個：沒有全部做完時的一句說明；都做完（清理沒得刪也算）、或剛做過而跳過時是 None
    alert_problem: str | None
    context_problem: str | None
    release_problem: str | None
    cleanup_problem: str | None


async def run_collection_cycle(*, caller: str) -> CollectionResult:
    """跑一輪收集。

    caller：誰在跑這一輪，App 啟動是「啟動」、背景收集器是「collector」。這一輪自己寫的日誌開頭是這個模組固定的
    「[收集]」，後面接「[<caller>]」，看得出是誰在跑，例如「[收集] [collector] 收集開始：…」。
    各 job（抓取、警報、HN、新版本）自己的日誌多半以「[排程] [job_id]」開頭，不帶 caller：App 的排程器每個間隔跑的
    也是這幾支。這一輪的是「收集開始」那行後面接著的那幾個 job_id。

    各步在函式裡才 import：測試 patch 的是原模組上的名稱（services.scheduler、services.star_sync 等），
    在模組層級用名稱 import 的話，第一次 import 時拿到什麼就一直用什麼。
    """
    from db.database import SessionLocal
    from services.github import get_github_service
    from services.scheduler import (
        check_alerts_job,
        cleanup_snapshots_for_collection,
        fetch_all_repos_job,
        fetch_context_signals_job,
        fetch_releases_job,
    )
    from services.star_sync import sync_starred_repos
    from utils.errors import describe_failure

    tag = f"[收集] [{caller}]"
    logger.info(f"{tag} 收集開始：星標同步 → 抓取 → 警報 → HN → 新版本 → 快照清理")

    db = SessionLocal()
    try:
        # 背景的：GitHub 限流期間不送，這樣跳過時 star_sync 自己記一行說到什麼時候
        result = await sync_starred_repos(db, get_github_service(), background=True)
        if result.skipped_reason:
            logger.info(f"{tag} star 同步略過: {result.skipped_reason}")
    except Exception as exc:
        logger.warning(f"{tag} star 同步失敗（已忽略）: {describe_failure(exc)}")
    finally:
        db.close()

    # 抓取內含早期訊號偵測與 health 更新
    fetch_counts = await fetch_all_repos_job()
    alert_problem = await asyncio.to_thread(check_alerts_job)
    # HN 與新版本：距上次整批抓取不到排程間隔就跳過（反覆開關 App、App 開著時收集器又跑一輪），排程照樣每個間隔抓一次。
    # 新版本的排程間隔是 3 小時，而這個 app 常常開不到 3 小時就關掉：啟動時不抓的話「新版本」那一欄在很多使用方式下永遠是空的
    context_problem = await fetch_context_signals_job(skip_if_recent=True)
    release_problem = await fetch_releases_job(skip_if_recent=True)
    cleanup_problem = await asyncio.to_thread(cleanup_snapshots_for_collection)
    return CollectionResult(
        fetch_counts=fetch_counts,
        alert_problem=alert_problem,
        context_problem=context_problem,
        release_problem=release_problem,
        cleanup_problem=cleanup_problem,
    )
