"""
client fixture 的 lifespan 不能在背景做事（見 conftest 的 inert_lifespan）：啟動時那一輪抓取若真的跑起來，會跟測試
共用同一條 StaticPool 連線、在測試進行中寫資料庫，紅哪一條看當下的時序；真的排程器則會把 job 寫進 jobstore。

main 在模組層級用名稱 import 排程器的函式：main 第一次被 import 時拿到什麼就一直用什麼。這個檔在收集
階段就 import main（不在任何 patch 裡），之後 client fixture 仍要讓 lifespan 用的是 mock。
"""

from unittest.mock import AsyncMock, MagicMock

import main  # noqa: F401  收集階段就 import，拿到的是真的排程器函式


def test_lifespan_uses_mocks_even_when_main_was_imported_outside_the_fixture(client):
    import main as app_main
    import services.star_sync as star_sync

    assert isinstance(app_main.start_scheduler, MagicMock)
    assert isinstance(app_main.stop_scheduler, AsyncMock)
    assert isinstance(app_main.trigger_fetch_now, AsyncMock)
    # 啟動時的 star 同步在函式裡才 import：真的跑的話會讀設定；有 token 時還會寫同步鎖、打 GitHub
    assert isinstance(star_sync.sync_starred_repos, AsyncMock)
