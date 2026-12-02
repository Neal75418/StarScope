"""hold_setting_if_equal：確認之後到 commit 或 rollback 之前，別的連線寫不進來。

星標同步與處理待決清單寫入前靠它確認鎖還是自己的（confirm_sync_lock）：確認跟之後的寫入要是原子的，
不然確認完到寫入之間，鎖還是可能被別人接手。用真的檔案資料庫與兩條連線測：測試共用的 StaticPool 只有一條連線，看不出來。
"""

import pytest
from sqlalchemy import create_engine, event
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import NullPool

from db.database import create_app_engine, set_sqlite_pragma, sqlite_url
from db.models import AppSettingKey, Base
from services.settings import get_setting, hold_setting_if_equal, set_setting

KEY = AppSettingKey.STAR_SYNC_RUNNING


@pytest.fixture
def sessions(tmp_path):
    path = tmp_path / "hold.db"
    engine = create_app_engine(sqlite_url(path))
    Base.metadata.create_all(engine)
    # 另一條連線不等鎖：寫不進去就馬上丟 database is locked，不用等 30 秒
    impatient = create_engine(sqlite_url(path), connect_args={"timeout": 0.1}, poolclass=NullPool)
    event.listen(impatient, "connect", set_sqlite_pragma)
    holder = sessionmaker(autoflush=False, bind=engine)()
    other = sessionmaker(autoflush=False, bind=impatient)()
    set_setting(KEY, "mine", holder)
    yield holder, other
    holder.close()
    other.close()
    engine.dispose()
    impatient.dispose()


@pytest.mark.parametrize(("expected", "held"), [("mine", True), ("someone-else", False)], ids=["matches", "does-not-match"])
def test_no_one_else_writes_until_the_holder_ends_its_transaction(sessions, expected, held):
    # 沒對到也一樣拿著寫入鎖：呼叫端要 rollback 才放開
    holder, other = sessions

    assert hold_setting_if_equal(KEY, expected, holder) is held

    with pytest.raises(OperationalError, match="database is locked"):
        set_setting(KEY, "theirs", other)
    holder.rollback()
    set_setting(KEY, "theirs", other)
    assert get_setting(KEY, holder) == "theirs"


def test_the_value_is_left_as_it_was(sessions):
    holder, _ = sessions

    assert hold_setting_if_equal(KEY, "mine", holder)
    holder.commit()

    assert get_setting(KEY, holder) == "mine"
