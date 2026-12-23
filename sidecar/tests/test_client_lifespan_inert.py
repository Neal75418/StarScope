"""
client fixture 的 lifespan 不能在背景做事（見 conftest 的 inert_lifespan）：啟動時那一輪收集若真的跑起來，會跟測試
共用同一條 StaticPool 連線、在測試進行中寫資料庫，紅哪一條看當下的時序；真的排程器則會把 job 寫進 jobstore。

main 在模組層級用名稱 import 排程器的函式與那一輪收集：main 第一次被 import 時拿到什麼就一直用什麼。這個檔在收集
階段就 import main（不在任何 patch 裡），之後 client fixture 仍要讓 lifespan 用的是 mock。
"""

from unittest.mock import AsyncMock, MagicMock

import services.settings
import main  # noqa: F401  收集階段就 import，拿到的是真的排程器函式與那一輪收集


def test_lifespan_uses_mocks_even_when_main_was_imported_outside_the_fixture(client):
    import main as app_main

    assert isinstance(app_main.start_scheduler, MagicMock)
    assert isinstance(app_main.stop_scheduler, AsyncMock)
    # 那一輪的第一步是星標同步：真的跑的話會讀設定；有 token 時還會寫同步鎖、打 GitHub
    assert isinstance(app_main.run_collection_cycle, AsyncMock)
    # lifespan 呼叫時才從 services.settings import 它，所以看的是那個模組
    assert isinstance(services.settings.scrub_deleted_token_from_db_file, MagicMock)
