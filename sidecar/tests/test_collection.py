"""收集一輪（services/collection.py）：App 啟動與背景收集器跑的都是它。

這裡守這一輪本身：順序、各步怎麼叫（同步是背景的、警報與快照清理在執行緒裡、HN 與新版本看上次抓取的時間）、回傳每一步的結果、
同步失敗不擋後面、日誌前綴分得出是誰在跑、取消時停在哪一步。兩個入口怎麼叫它在 test_run_jobs 與 test_main_lifecycle。
"""
import asyncio
import logging
import threading
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, call, patch

import httpx
import pytest

from services.collection import CollectionResult, run_collection_cycle
from services.star_sync import SyncResult

STEPS = ["sync", "fetch", "alerts", "context", "releases", "cleanup"]
# (呼叫端標記, 這一輪寫的日誌開頭)：開頭寫成字面值，格式改了要紅，不跟著實作的組法一起變
CALLERS = [("啟動", "[收集] [啟動]"), ("collector", "[收集] [collector]")]


@pytest.fixture
def steps():
    """六步都換成記下呼叫順序的 mock；資料庫 session 與 GitHub service 也換掉（同步拿到的就是這兩個）"""
    order: list[str] = []

    def _async(name: str, value: object = None) -> AsyncMock:
        async def run(*_a, **_k):
            order.append(name)
            return value
        return AsyncMock(side_effect=run)

    def _sync(name: str, value: object = None) -> MagicMock:
        def run(*_a, **_k):
            order.append(name)
            return value
        return MagicMock(side_effect=run)

    mocks = SimpleNamespace(
        order=order,
        session=MagicMock(),
        github=MagicMock(),
        sync=_async("sync", SyncResult()),
        fetch=_async("fetch", {"success": 1, "errors": 0, "skipped": 0}),
        alerts=_sync("alerts"),
        context=_async("context"),
        releases=_async("releases"),
        cleanup=_sync("cleanup"),
    )
    with patch("db.database.SessionLocal", return_value=mocks.session), \
         patch("services.github.get_github_service", return_value=mocks.github), \
         patch("services.star_sync.sync_starred_repos", mocks.sync), \
         patch("services.scheduler.fetch_all_repos_job", mocks.fetch), \
         patch("services.scheduler.check_alerts_job", mocks.alerts), \
         patch("services.scheduler.fetch_context_signals_job", mocks.context), \
         patch("services.scheduler.fetch_releases_job", mocks.releases), \
         patch("services.scheduler.cleanup_snapshots_for_collection", mocks.cleanup):
        yield mocks


def _messages(caplog) -> list[tuple[int, str]]:
    return [(r.levelno, r.getMessage()) for r in caplog.records if r.name == "services.collection"]


async def test_the_steps_run_in_order(steps):
    """星標同步先於抓取：抓取跑的是當下的追蹤清單，反過來會漏掉剛同步進來的 repo。警報看抓取剛寫進去的資料，排在抓取後面。
    快照清理在最後：這一輪的抓取與偵測先用到現有的快照"""
    await run_collection_cycle(caller="collector")

    assert steps.order == STEPS


async def test_it_returns_what_each_step_returned(steps):
    """背景收集器拿這些寫心跳：job 把可恢復的錯誤吞掉，回傳值是每輪唯一的結果摘要"""
    counts: dict[str, int | str] = {"success": 90, "errors": 4, "skipped": 0}
    steps.fetch.side_effect = None
    steps.fetch.return_value = counts
    steps.alerts.side_effect = None
    steps.alerts.return_value = "alert check failed"
    steps.context.side_effect = None
    steps.context.return_value = "2/94 HN fetch failed"
    steps.releases.side_effect = None
    steps.releases.return_value = "3/94 release fetch failed"
    steps.cleanup.side_effect = None
    steps.cleanup.return_value = "snapshot cleanup failed"

    result = await run_collection_cycle(caller="collector")

    assert result == CollectionResult(
        fetch_counts=counts,
        alert_problem="alert check failed",
        context_problem="2/94 HN fetch failed",
        release_problem="3/94 release fetch failed",
        cleanup_problem="snapshot cleanup failed",
    )


async def test_how_each_step_is_asked(steps):
    """同步是背景的（GitHub 限流期間不送）；HN 與新版本距上次整批抓取不到排程間隔就跳過（反覆開關 App、App 開著時收集器
    又跑一輪），跳過本身在排程那邊測。快照清理每一輪都清，不帶參數（保留天數自己讀設定）。用完的 session 要關"""
    await run_collection_cycle(caller="啟動")

    assert steps.sync.await_args == call(steps.session, steps.github, background=True)
    steps.fetch.assert_awaited_once_with()
    steps.alerts.assert_called_once_with()
    steps.context.assert_awaited_once_with(skip_if_recent=True)
    steps.releases.assert_awaited_once_with(skip_if_recent=True)
    steps.cleanup.assert_called_once_with()
    steps.session.close.assert_called_once_with()


@pytest.mark.parametrize("step", ["alerts", "cleanup"])
async def test_the_synchronous_steps_run_in_a_worker_thread(steps, step):
    """警報與快照清理是同步函式，要讀整張規則表、刪一批快照：放在 event loop 上跑的話，App 那邊這段期間每個 API 請求都卡住"""
    threads: list[threading.Thread] = []
    getattr(steps, step).side_effect = lambda: threads.append(threading.current_thread())

    await run_collection_cycle(caller="啟動")

    assert len(threads) == 1
    assert threads[0] is not threading.current_thread()


@pytest.mark.parametrize(("caller", "tag"), CALLERS)
async def test_the_round_says_who_is_running(steps, caplog, caller, tag):
    """App 啟動與背景收集器跑的是同一輪：這一輪自己寫的每一行都是這個模組固定的 [收集]，後面接呼叫端的標記"""
    steps.sync.side_effect = None
    steps.sync.return_value = SyncResult(skipped_reason="no_token")

    with caplog.at_level(logging.INFO, logger="services.collection"):
        await run_collection_cycle(caller=caller)

    messages = _messages(caplog)
    assert messages[0] == (logging.INFO, f"{tag} 收集開始：星標同步 → 抓取 → 警報 → HN → 新版本 → 快照清理")
    assert (logging.INFO, f"{tag} star 同步略過: no_token") in messages
    assert all(text.startswith(f"{tag} ") for _, text in messages), messages


@pytest.mark.parametrize(("caller", "tag"), CALLERS)
async def test_a_failed_star_sync_does_not_stop_the_rest(steps, caplog, caller, tag):
    """同步失敗不擋抓取：沒有新 star 時既有清單的資料仍該更新。httpx 的逾時 str() 是空字串：那一行要寫出例外型別"""
    steps.sync.side_effect = httpx.ReadTimeout("")

    with caplog.at_level(logging.INFO, logger="services.collection"):
        result = await run_collection_cycle(caller=caller)

    assert steps.order == STEPS[1:]
    assert result.fetch_counts == {"success": 1, "errors": 0, "skipped": 0}
    assert (logging.WARNING, f"{tag} star 同步失敗（已忽略）: ReadTimeout") in _messages(caplog)
    steps.session.close.assert_called_once_with()


@pytest.mark.parametrize("step", ["fetch", "alerts", "context", "releases", "cleanup"])
async def test_an_error_a_job_did_not_swallow_propagates(steps, step):
    """job 只吞可恢復的錯誤；沒吞掉的往外拋（背景收集器寫 FAILED 心跳，App 關閉時記一行），後面的步驟不跑。
    警報與快照清理的例外在執行緒裡丟，經 to_thread 回到這一輪；其他三步在 event loop 上丟。
    星標同步刻意吞掉例外，在 test_a_failed_star_sync_does_not_stop_the_rest"""
    raised_in: list[threading.Thread] = []

    def boom(*_a, **_k):
        steps.order.append(step)
        raised_in.append(threading.current_thread())
        raise RuntimeError("boom")

    getattr(steps, step).side_effect = boom

    with pytest.raises(RuntimeError, match="boom"):
        await run_collection_cycle(caller="collector")

    assert steps.order == STEPS[:STEPS.index(step) + 1]
    assert (raised_in[0] is not threading.current_thread()) == (step in ("alerts", "cleanup"))


ASYNC_STEPS = ["sync", "fetch", "context", "releases"]


@pytest.mark.parametrize("step", ASYNC_STEPS)
async def test_cancelling_stops_at_the_step_in_progress(steps, step):
    """App 關閉時取消啟動那一輪：停在正在 await 的那一步，後面的不跑（同步被取消時 session 照樣關）"""
    entered = asyncio.Event()

    async def hang(*_a, **_k):
        steps.order.append(step)
        entered.set()
        await asyncio.Event().wait()

    getattr(steps, step).side_effect = hang
    task = asyncio.create_task(run_collection_cycle(caller="啟動"))
    await asyncio.wait_for(entered.wait(), timeout=5)

    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task

    assert steps.order == STEPS[:STEPS.index(step) + 1]
    steps.session.close.assert_called_once_with()


@pytest.mark.parametrize("step", ["alerts", "cleanup"])
async def test_cancelling_during_a_threaded_step_lets_the_thread_finish(steps, step):
    """警報與快照清理在執行緒裡跑：取消只停得了等它的這一端，執行緒跑到做完；後面的步驟不跑（警報之後的 HN、新版本與快照清理）"""
    entered = threading.Event()
    release = threading.Event()
    finished = threading.Event()

    def slow_step():
        steps.order.append(step)
        entered.set()
        release.wait(timeout=5)
        steps.order.append(f"{step} finished")
        finished.set()

    getattr(steps, step).side_effect = slow_step
    task = asyncio.create_task(run_collection_cycle(caller="啟動"))
    assert await asyncio.to_thread(entered.wait, 5)

    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert f"{step} finished" not in steps.order

    release.set()
    assert await asyncio.to_thread(finished.wait, 5)
    assert steps.order == STEPS[:STEPS.index(step) + 1] + [f"{step} finished"]
