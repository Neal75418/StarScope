"""每個掛了 @limiter.limit 的端點真的會擋，而且一分鐘的次數跟這裡寫的一樣。

limiter 沒有全域預設值，每個端點的保護全靠自己的 decorator。少了它不會有任何錯誤：連按會把 GitHub 的配額吃光
（例如更新熱門主題會用掉搜尋配額，症狀出現在別的頁面），或讓運算量大的那支重複跑。
"""
from typing import Any, NamedTuple
from unittest.mock import patch

import pytest

from middleware.rate_limit import limiter


class _Limited(NamedTuple):
    per_minute: int
    method: str
    path: str
    # 端點裡第一個會做事的函式：換成丟例外，只看第幾次開始被擋，不必真的搜尋或抓取
    first_call: str
    json: Any = None


LIMITED = {
    "discovery.search_repos": _Limited(30, "GET", "/api/discovery/search?q=x", "routers.discovery.get_github_service"),
    "feed.trigger_generate": _Limited(6, "POST", "/api/feed/generate", "routers.feed.get_github_service"),
    "interests.refresh_trending": _Limited(
        2, "POST", "/api/interests/trending/refresh", "routers.interests.get_github_service"
    ),
    "recommendations.recalculate_all": _Limited(
        2, "POST", "/api/recommendations/recalculate", "routers.recommendations.recalculate_all_similarities"
    ),
    "repos.batch_add_repos": _Limited(
        5, "POST", "/api/repos/batch", "routers.repos.get_github_service", {"repos": [{"owner": "a", "name": "b"}]}
    ),
    "repos.fetch_all_repos": _Limited(
        5, "POST", "/api/repos/fetch-all", "services.scheduler.fetch_all_repos_holding_lock"
    ),
    "repos.sync_stars": _Limited(4, "POST", "/api/repos/sync", "routers.repos.get_github_service"),
}


@pytest.fixture
def fresh_limiter():
    # limiter 的計數是模組層級的記憶體狀態，前後都清掉，不跟別的測試互相影響
    limiter.reset()
    yield
    limiter.reset()


@pytest.mark.parametrize("limited", LIMITED.values(), ids=LIMITED.keys())
def test_calls_past_the_limit_are_refused(client, fresh_limiter, limited: _Limited):
    with patch(limited.first_call, side_effect=RuntimeError("reached the endpoint")) as first_call:
        codes = [
            client.request(limited.method, limited.path, json=limited.json).status_code
            for _ in range(limited.per_minute + 1)
        ]

    assert codes == [500] * limited.per_minute + [429]
    # 沒被擋的每一次都真的進到端點，不是路徑或參數寫錯
    assert first_call.call_count == limited.per_minute


@pytest.mark.usefixtures("client")  # 載入 app 時才登記
def test_every_registered_limit_is_listed():
    """掛了限流的端點都要在 LIMITED 裡，而且是每分鐘：上面那條只看第幾次被擋，寫成每秒（等於沒擋）或每小時也會過。
    新增一個時在 LIMITED 補上。"""
    registered = {
        name.removeprefix("routers."): [str(item.limit) for item in limits]
        for name, limits in limiter._route_limits.items()
    }

    assert not limiter._dynamic_route_limits  # 次數用函式給的登記在這裡，上面那份看不到
    assert registered == {name: [f"{limited.per_minute} per 1 minute"] for name, limited in LIMITED.items()}
