"""utils/errors.py：例外寫進日誌時的說法。"""

import httpx
import pytest

from utils.errors import describe_failure


@pytest.mark.parametrize("exc", [
    httpx.ReadTimeout(""),
    # 連線被對方重設時 httpx（AsyncClient）丟的就是這個，訊息同樣是空字串
    httpx.ReadError(""),
], ids=["timeout", "connection-reset"])
def test_an_empty_message_still_names_the_failure(exc):
    """httpx 的這幾種失敗 str() 是空字串：只寫訊息的話，日誌上的失敗原因是一片空白"""
    assert str(exc) == ""
    assert describe_failure(exc) == type(exc).__name__


def test_a_message_is_kept_after_the_type():
    assert describe_failure(httpx.ConnectError("All connection attempts failed")) == (
        "ConnectError: All connection attempts failed")
