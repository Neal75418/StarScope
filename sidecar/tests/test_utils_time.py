"""utils/time.py 的日期鍵語意測試：local_today 必須用本機時區，不是 UTC。"""
from datetime import date, datetime
from unittest.mock import patch

from utils.time import local_today


def test_local_today_uses_naive_local_datetime_not_utc():
    """local_today() 必須直接用 datetime.now()（本機時區），
    不能像 utc_today() 一樣經過 datetime.now(timezone.utc)。

    本機日期跟 UTC 日期會差一天：例如 UTC+8 的 00:00–08:00，UTC 還是前一天。
    這裡固定本機時刻 2026-08-01 23:30，只驗回傳的是這個時刻的日期、而且 now() 沒帶時區。
    """
    fixed_local = datetime(2026, 8, 1, 23, 30, 0)
    with patch("utils.time.datetime") as mock_dt:
        mock_dt.now.return_value = fixed_local
        result = local_today()
    mock_dt.now.assert_called_once_with()
    assert result == date(2026, 8, 1)
