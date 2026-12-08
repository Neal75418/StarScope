"""資料庫錯誤的訊息不帶 SQL 參數的值。

SQLAlchemy 的錯誤字串預設附上 `[parameters: (...)]`，也就是那次要寫入或查詢的值：存 GitHub 帳號時碰到資料庫被鎖住，
帳號就跟著錯誤進了 log，使用者會把匯出的日誌貼給別人。logger.exception 附的 traceback 結尾就是例外字串，
`[parameters: ...]` 那行也在裡面，所以只拿掉訊息裡的例外不夠，要在 engine 上設 hide_parameters。

用真的 SQLite 檔案、用 sidecar 建 engine 的同一個函式造出錯誤：測試共用的 test_db 是另外建的 engine，看不到這個設定。
"""

import logging
import sqlite3

import pytest
from sqlalchemy import Engine, event, text
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import sessionmaker

import services.scheduler as scheduler_module
from db.database import create_app_engine, sqlite_url
from db.models import AppSettingKey, Base
from services.settings import set_setting

VALUE = "zz-value-in-sql-parameters"


def _fail_fast_when_locked(engine: Engine) -> None:
    """被鎖住時只等 0.1 秒，不等 create_app_engine 設的 30 秒。只改等鎖的時間。"""

    @event.listens_for(engine, "connect")
    def _no_wait(dbapi_connection, _connection_record) -> None:
        dbapi_connection.execute("PRAGMA busy_timeout = 100")


@pytest.fixture
def session_on_locked_db(tmp_path):
    """sidecar 的 engine 開的 session；資料庫正被另一條連線寫入（例如背景收集器），寫不進去。"""
    path = tmp_path / "locked.db"
    engine = create_app_engine(sqlite_url(path))
    _fail_fast_when_locked(engine)
    Base.metadata.create_all(engine)
    writer = sqlite3.connect(path)
    writer.execute("BEGIN IMMEDIATE")
    session = sessionmaker(autoflush=False, bind=engine)()
    yield session
    session.close()
    writer.rollback()
    writer.close()
    engine.dispose()


def test_saving_a_setting_into_a_locked_database_leaves_the_value_out_of_the_error_and_the_log(
    session_on_locked_db, caplog
):
    with caplog.at_level(logging.ERROR, logger="services.settings"):
        with pytest.raises(OperationalError, match="database is locked") as raised:
            set_setting(AppSettingKey.GITHUB_USERNAME, VALUE, session_on_locked_db)

    assert VALUE not in str(raised.value)
    # 寫進 log 檔的樣子：訊息後面接著 traceback
    logged = [logging.Formatter().format(r) for r in caplog.records if r.name == "services.settings"]
    assert logged, "前提：錯誤寫進了 log"
    assert all("Traceback (most recent call last)" in entry for entry in logged), "前提：log 裡有 traceback"
    assert not any(VALUE in entry for entry in logged)


def test_the_scheduler_job_store_leaves_values_out_of_its_errors(tmp_path, monkeypatch):
    # 排程的 jobstore 有自己的 engine（get_scheduler 裡建的），存的是每個排程序列化後的內容
    monkeypatch.setattr(scheduler_module, "_scheduler", None)
    monkeypatch.setattr(scheduler_module, "DATABASE_URL", sqlite_url(tmp_path / "jobs.db"))
    engine = scheduler_module.get_scheduler()._lookup_jobstore("default").engine
    try:
        with pytest.raises(OperationalError, match="no such table") as raised:
            with engine.connect() as conn:
                conn.execute(text("INSERT INTO missing_table VALUES (:value)"), {"value": VALUE})
    finally:
        engine.dispose()

    assert VALUE not in str(raised.value)
