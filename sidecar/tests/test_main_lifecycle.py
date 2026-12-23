"""Sidecar 啟停生命週期測試。"""

import asyncio
from unittest.mock import AsyncMock, patch

import pytest


@pytest.fixture
def mock_lifecycle():
    """換掉 lifespan 裡的資料庫初始化、排程器啟停、關 GitHub client 與啟動那一輪收集；其他步驟照真的跑。"""
    with (
        patch("main.init_db") as init_db,
        patch("main.start_scheduler") as start_sched,
        patch("main.stop_scheduler", new_callable=AsyncMock) as stop_sched,
        patch("main.close_github_service", new_callable=AsyncMock) as close_gh,
        patch("main.run_collection_cycle", new_callable=AsyncMock) as cycle,
    ):
        yield {
            "init_db": init_db,
            "start_scheduler": start_sched,
            "stop_scheduler": stop_sched,
            "close_github": close_gh,
            "collection_cycle": cycle,
        }


class TestShutdownOrder:
    """關閉時：排程器先停、GitHub client 後關；還在跑的啟動 task 收得到取消。
    有沒有等那個 task 結束才往下、HN client 的關閉，這裡都沒有驗。"""

    @pytest.mark.asyncio
    async def test_scheduler_stops_before_client_closes(self, mock_lifecycle):
        """排程器在 GitHub client 關閉之前停止。"""
        call_order: list[str] = []
        async def track_stop():
            call_order.append("stop_scheduler")
        mock_lifecycle["stop_scheduler"].side_effect = track_stop

        async def track_close():
            call_order.append("close_github")

        mock_lifecycle["close_github"].side_effect = track_close

        from main import lifespan, app

        async with lifespan(app):
            pass

        assert "stop_scheduler" in call_order
        assert "close_github" in call_order
        assert call_order.index("stop_scheduler") < call_order.index("close_github")

    @pytest.mark.asyncio
    async def test_startup_task_cancel_is_awaited(self, mock_lifecycle):
        """還在跑的啟動 task 收得到取消。"""
        cancel_observed = False
        started = asyncio.Event()

        async def slow_fetch(**_kwargs):
            nonlocal cancel_observed
            started.set()
            try:
                await asyncio.sleep(3600)
            except asyncio.CancelledError:
                cancel_observed = True
                raise

        mock_lifecycle["collection_cycle"].side_effect = slow_fetch

        from main import lifespan, app

        async with lifespan(app):
            await started.wait()  # 確保 startup task 已開始執行

        assert cancel_observed, "startup task 應被 cancel 並 await"


class TestStartupRunsTheCollectionCycle:
    """啟動後跑一輪收集，跟背景收集器同一輪（services/collection.py，那一輪本身在 test_collection 守）"""

    @pytest.mark.asyncio
    async def test_startup_runs_one_cycle_marked_as_the_startup(self, mock_lifecycle):
        """呼叫端標記是「啟動」（日誌開頭「[收集] [啟動]」）：看得出是 App 啟動、不是背景收集器在跑"""
        from main import lifespan, app

        cycle = mock_lifecycle["collection_cycle"]
        async with lifespan(app):
            for _ in range(100):
                if cycle.await_count:
                    break
                await asyncio.sleep(0.01)

        cycle.assert_awaited_once_with(caller="啟動")


class TestStartupResilience:
    """啟動那一輪收集失敗，不擋 App 啟動。"""

    @pytest.mark.asyncio
    async def test_startup_fetch_error_does_not_crash(self, mock_lifecycle):
        """啟動那一輪收集拋出例外時 App 仍能啟動，關閉時也不拋出。"""
        mock_lifecycle["collection_cycle"].side_effect = Exception("GitHub API down")

        from main import lifespan, app

        async with lifespan(app):
            await asyncio.sleep(0.01)  # 讓 task 執行並失敗

        # 如果到這裡沒拋出，表示 shutdown 正確消化了 task 的例外


class TestStartupRoundCleansSnapshots:
    """App 啟動那一輪收集的最後清快照，不看上次什麼時候清過：App 的 24 小時排程每次啟動都從「現在＋24 小時」重新計時，
    App 沒連續開滿 24 小時就輪不到它，常關的 App 靠的是這一步。那一輪本身在 test_collection 守，這裡讓真的那一輪與真的清理
    跑在測試資料庫上，其他五步換掉"""

    @pytest.mark.asyncio
    async def test_reopening_within_a_day_still_cleans(self, test_db, mock_repo):
        import threading
        from contextlib import contextmanager
        from datetime import datetime, time, timedelta
        from unittest.mock import MagicMock

        from db.models import AppSettingKey, RepoSnapshot
        from schemas.time import to_utc_iso
        from services.scheduler import cleanup_snapshots_for_collection
        from services.settings import get_setting, set_setting
        from services.star_sync import SyncResult
        from utils.time import utc_now

        now = utc_now()
        for days_ago in (0, 100):
            day = now.date() - timedelta(days=days_ago)
            test_db.add(RepoSnapshot(repo_id=mock_repo.id, snapshot_date=day, fetched_at=datetime.combine(day, time(12)),
                                     stars=10, forks=0, watchers=0, open_issues=0))
        # 一小時前清過一次（上一次開 App 時）
        an_hour_ago = to_utc_iso(now - timedelta(hours=1))
        set_setting(AppSettingKey.LAST_SNAPSHOT_CLEANUP_AT, an_hour_ago, test_db)

        @contextmanager
        def session():
            yield test_db

        cleaned = threading.Event()

        def cleanup():
            try:
                return cleanup_snapshots_for_collection()
            finally:
                cleaned.set()

        with (
            patch("main.init_db"),
            patch("main.start_scheduler"),
            patch("main.stop_scheduler", new_callable=AsyncMock),
            patch("main.close_github_service", new_callable=AsyncMock),
            patch("db.database.SessionLocal", return_value=MagicMock()),
            patch("services.github.get_github_service", return_value=MagicMock()),
            patch("services.star_sync.sync_starred_repos", AsyncMock(return_value=SyncResult())),
            patch("services.scheduler.fetch_all_repos_job", AsyncMock(return_value={"success": 1, "errors": 0, "skipped": 0})),
            patch("services.scheduler.check_alerts_job", MagicMock(return_value=None)),
            patch("services.scheduler.fetch_context_signals_job", AsyncMock(return_value=None)),
            patch("services.scheduler.fetch_releases_job", AsyncMock(return_value=None)),
            patch("services.scheduler.get_db_session", new=session),
            patch("services.scheduler.cleanup_snapshots_for_collection", cleanup),
        ):
            from main import lifespan, app

            async with lifespan(app):
                assert await asyncio.to_thread(cleaned.wait, 5)

        left = test_db.query(RepoSnapshot).filter(RepoSnapshot.repo_id == mock_repo.id).all()
        assert [row.snapshot_date for row in left] == [now.date()]
        assert get_setting(AppSettingKey.LAST_SNAPSHOT_CLEANUP_AT, test_db) > an_hour_ago
