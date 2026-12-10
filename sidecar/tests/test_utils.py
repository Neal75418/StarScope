"""
工具函式的測試。
"""

from datetime import datetime, timezone

from utils.time import utc_now


class TestTimeUtils:
    """時間工具的測試。"""

    def test_utc_now_returns_datetime(self):
        """utc_now 回傳 datetime 物件。"""
        result = utc_now()
        assert isinstance(result, datetime)

    def test_utc_now_is_naive(self):
        """utc_now 回傳 naive datetime（沒有 tzinfo），配合 SQLite。"""
        result = utc_now()
        assert result.tzinfo is None

    def test_utc_now_is_recent(self):
        """utc_now 回傳現在的時間。"""
        before = datetime.now(timezone.utc).replace(tzinfo=None)
        result = utc_now()
        after = datetime.now(timezone.utc).replace(tzinfo=None)
        assert before <= result <= after
