"""
時間工具函式。

資料庫的 DateTime 欄位一律存不帶時區的 UTC（naive datetime）。
feed_date、匯出檔名的日期與 local_time_text 寫出來的文字用本機時區。
"""

from datetime import datetime, timezone, date


def utc_now() -> datetime:
    """
    現在的 UTC 時間，不帶時區，跟資料庫的 DateTime 欄位同一種。
    帶時區的跟不帶的比大小或相減會丟 TypeError。
    """
    return datetime.now(timezone.utc).replace(tzinfo=None)


def as_naive_utc(value: datetime) -> datetime:
    """換成資料庫存的 naive UTC：帶時區的換成 UTC 再拿掉時區，不帶的當成 UTC。"""
    if value.tzinfo is None:
        return value
    return value.astimezone(timezone.utc).replace(tzinfo=None)


def local_time_text(value: datetime) -> str:
    """naive UTC 的時間換成本機時間的文字（%Y-%m-%d %H:%M:%S），給日誌、診斷頁與背景收集器的心跳說「到什麼時候」。
    心跳行開頭的時間（run_jobs.main）也是本機時間、同一個格式"""
    return value.replace(tzinfo=timezone.utc).astimezone().strftime("%Y-%m-%d %H:%M:%S")


def utc_today() -> date:
    """取得當前 UTC 日期。"""
    return utc_now().date()


def local_today() -> date:
    """
    取得當前「本機時區」日期，用於 feed_date 與匯出檔名這類使用者會看到或感覺得到的日期。

    刻意與 utc_today() 不同：cron 排程（APScheduler 預設用本機時區觸發）與使用者打開 App 的當下都是本機時間。
    日期鍵改用 UTC 日期的話，在 UTC+8，本機 00:00–08:00 的 UTC 日期還是前一天，
    排程寫入的批次與使用者查詢的日期會對不上。
    """
    return datetime.now().date()
