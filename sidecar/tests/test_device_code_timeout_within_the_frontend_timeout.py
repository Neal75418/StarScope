"""開始連結 GitHub（device-code）時，後端等 GitHub 的時間要比前端等這個請求的時間短：前端的逾時從送出就開始算，
後端比它晚放棄的話，GitHub 沒回應時前端先逾時，只能說「等不到回應」，說不出是 GitHub 那端（後端的 502 到不了畫面）。
期限有沒有套在整個請求上，見 test_github_auth_router 的 test_github_answering_too_slowly_is_an_upstream_error_without_a_code。
卡在連線或 TLS 握手時要由 httpx 自己放棄、不靠期限打斷：期限打斷直連的 TLS 握手時 socket 不會被關掉。
"""

import os
import re
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

import httpx
import pytest

from services import github_auth

REPO = Path(__file__).resolve().parents[2]


def _frontend_timeout_seconds() -> float:
    text = (REPO / "src" / "constants" / "api.ts").read_text(encoding="utf-8")
    found = re.findall(r"export const DEFAULT_TIMEOUT_MS = ([\d_]+);", text)
    assert len(found) == 1
    return int(found[0].replace("_", "")) / 1000


def test_github_gets_less_time_than_the_frontend_waits():
    assert github_auth._DEVICE_CODE_DEADLINE_SECONDS < _frontend_timeout_seconds()


@pytest.mark.asyncio
async def test_a_stalled_connection_is_given_up_by_httpx_before_the_deadline():
    # 期限在 TLS 握手中途打斷的話，httpcore 不會關掉已經連上的 socket（取消不是 Exception），留給 GC；httpx 自己的連線逾時會關。
    # 連線與 TLS 握手各算一次 connect 逾時：兩次加起來比期限短，卡在這兩段時就是 httpx 先放棄
    github_says = MagicMock(status_code=200)
    github_says.json.return_value = {
        "device_code": "dc", "user_code": "ABCD-1234",
        "verification_uri": "https://github.com/login/device", "expires_in": 900, "interval": 5,
    }
    with patch.dict(os.environ, {"GITHUB_CLIENT_ID": "test-id"}), \
         patch("services.github_auth.httpx.AsyncClient") as client_class:
        client = AsyncMock()
        client.post.return_value = github_says
        client_class.return_value.__aenter__.return_value = client
        await github_auth.GitHubAuthService().initiate_device_flow()

    # 傳一個數字時四個階段都是那個數
    connect = httpx.Timeout(client_class.call_args.kwargs["timeout"]).connect
    assert connect is not None
    assert 2 * connect < github_auth._DEVICE_CODE_DEADLINE_SECONDS
