"""
services/settings.py（應用程式設定服務）的測試。
"""

import logging
import sqlite3
import time
from collections.abc import Callable, Generator
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path

import pytest
from unittest.mock import patch, MagicMock

from keyring.backend import KeyringBackend
from keyring.errors import KeyringError, KeyringLocked, NoKeyringError, PasswordDeleteError
from sqlalchemy import Engine, event, text
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session, sessionmaker

from services.settings import (
    TokenDeleteError, TokenStoreMissingError, TokenUnreadableError, delete_setting, ensure_token_can_be_stored, get_setting,
    scrub_deleted_token_from_db_file, set_setting,
)
from db.database import create_app_engine
from db.models import AppSetting, AppSettingKey, Base


class TestGetSetting:
    """get_setting 函式的測試。"""

    def test_returns_value_when_exists(self, test_db):
        """設定存在時回傳它的值。"""
        setting = AppSetting(key="test_key", value="test_value")
        test_db.add(setting)
        test_db.commit()

        result = get_setting("test_key", test_db)
        assert result == "test_value"

    def test_returns_none_when_not_exists(self, test_db):
        """設定不存在時回傳 None。"""
        result = get_setting("nonexistent_key", test_db)
        assert result is None

    def test_creates_session_when_none_provided(self):
        """db 是 None 時自己開新的 session。"""
        with patch('services.settings.SessionLocal') as mock_session:
            mock_db = MagicMock()
            mock_db.query.return_value.filter.return_value.first.return_value = None
            mock_session.return_value = mock_db

            result = get_setting("some_key")

            mock_session.assert_called_once()
            mock_db.close.assert_called_once()
            assert result is None

    def test_closes_session_on_exception(self):
        """發生例外時 session 照樣關閉。"""
        with patch('services.settings.SessionLocal') as mock_session:
            mock_db = MagicMock()
            mock_db.query.side_effect = Exception("DB Error")
            mock_session.return_value = mock_db

            with pytest.raises(Exception, match="DB Error"):
                get_setting("some_key")

            mock_db.close.assert_called_once()


class TestSetSetting:
    """set_setting 函式的測試。"""

    def test_creates_new_setting(self, test_db):
        """設定不存在時新建一筆。"""
        set_setting("new_key", "new_value", test_db)

        result = test_db.query(AppSetting).filter(AppSetting.key == "new_key").first()
        assert result is not None
        assert result.value == "new_value"

    def test_updates_existing_setting(self, test_db):
        """更新既有的設定。"""
        setting = AppSetting(key="existing_key", value="old_value")
        test_db.add(setting)
        test_db.commit()

        set_setting("existing_key", "new_value", test_db)

        result = test_db.query(AppSetting).filter(AppSetting.key == "existing_key").first()
        assert result is not None
        assert result.value == "new_value"

    def test_creates_session_when_none_provided(self):
        """db 是 None 時自己開新的 session。"""
        with patch('services.settings.SessionLocal') as mock_session:
            mock_db = MagicMock()
            mock_db.query.return_value.filter.return_value.first.return_value = None
            mock_session.return_value = mock_db

            set_setting("key", "value")

            mock_session.assert_called_once()
            mock_db.add.assert_called_once()
            mock_db.commit.assert_called_once()
            mock_db.close.assert_called_once()

    def test_rollback_on_exception(self):
        """發生例外時呼叫 rollback。"""
        with patch('services.settings.SessionLocal') as mock_session:
            mock_db = MagicMock()
            mock_db.query.return_value.filter.return_value.first.return_value = None
            mock_db.commit.side_effect = Exception("Commit failed")
            mock_session.return_value = mock_db

            with pytest.raises(Exception, match="Commit failed"):
                set_setting("key", "value")

            mock_db.rollback.assert_called()  # 函式 + _ensure_db 各呼叫一次
            mock_db.close.assert_called_once()


class TestDeleteSetting:
    """delete_setting 函式的測試。"""

    def test_deletes_existing_setting(self, test_db):
        """設定存在時會被刪掉。"""
        setting = AppSetting(key="to_delete", value="value")
        test_db.add(setting)
        test_db.commit()

        result = delete_setting("to_delete", test_db)

        assert result is True
        deleted = test_db.query(AppSetting).filter(AppSetting.key == "to_delete").first()
        assert deleted is None

    def test_returns_false_when_not_exists(self, test_db):
        """設定不存在時回傳 False。"""
        result = delete_setting("nonexistent_key", test_db)
        assert result is False

    def test_creates_session_when_none_provided(self):
        """db 是 None 時自己開新的 session。"""
        with patch('services.settings.SessionLocal') as mock_session:
            mock_db = MagicMock()
            mock_setting = MagicMock()
            mock_db.query.return_value.filter.return_value.first.return_value = mock_setting
            mock_session.return_value = mock_db

            result = delete_setting("key")

            mock_session.assert_called_once()
            mock_db.delete.assert_called_once_with(mock_setting)
            mock_db.commit.assert_called_once()
            mock_db.close.assert_called_once()
            assert result is True

    def test_rollback_on_exception(self):
        """發生例外時呼叫 rollback。"""
        with patch('services.settings.SessionLocal') as mock_session:
            mock_db = MagicMock()
            mock_setting = MagicMock()
            mock_db.query.return_value.filter.return_value.first.return_value = mock_setting
            mock_db.commit.side_effect = Exception("Delete failed")
            mock_session.return_value = mock_db

            with pytest.raises(Exception, match="Delete failed"):
                delete_setting("key")

            mock_db.rollback.assert_called()  # 函式 + _ensure_db 各呼叫一次
            mock_db.close.assert_called_once()


class TestDeleteSettingsInTransaction:
    """跟呼叫端同一個交易：呼叫端 rollback 時一起丟掉（同步撞唯一鍵放棄的那一輪什麼都不寫）"""

    def test_goes_with_the_callers_commit_or_rollback(self, test_db):
        from services.settings import delete_settings_in_transaction

        test_db.add_all([AppSetting(key="a", value="1"), AppSetting(key="b", value="2"), AppSetting(key="c", value="3")])
        test_db.commit()

        delete_settings_in_transaction(["a", "b"], test_db)
        test_db.rollback()
        assert get_setting("a", test_db) == "1"

        delete_settings_in_transaction(["a", "b"], test_db)
        test_db.commit()
        assert (get_setting("a", test_db), get_setting("b", test_db), get_setting("c", test_db)) == (None, None, "3")

    def test_refuses_the_token(self, test_db):
        """token 存在 Keyring：只刪資料庫那份會留著 Keyring 裡的"""
        from db.models import AppSettingKey
        from services.settings import delete_settings_in_transaction

        with pytest.raises(ValueError):
            delete_settings_in_transaction(["a", AppSettingKey.GITHUB_TOKEN], test_db)


class TestGetSettingToken:
    """get_setting 讀 GITHUB_TOKEN 的測試（keyring 整合）。"""

    def test_token_from_keyring(self, test_session_local):
        """GITHUB_TOKEN 先從 keyring 讀。"""
        with patch('services.settings.keyring') as mock_keyring, patch('services.settings.SessionLocal', test_session_local):
            mock_keyring.get_password.return_value = "ghp_keyring_token"

            result = get_setting("github_token")

            mock_keyring.get_password.assert_called_once_with("starscope", "github_token")
            assert result == "ghp_keyring_token"

    @pytest.mark.parametrize("failure", [
        pytest.param(KeyringError("locked"), id="keyring-error"),
        # keyring 25.7.0 的 macOS backend：拒絕存取（狀態碼 -128）時丟這個
        pytest.param(KeyringLocked("Can't get password from keychain: (-128, 'Keychain Access Denied')"),
                     id="macos-denied"),
        pytest.param(OSError("unexpected"), id="unexpected"),
    ])
    def test_an_unreadable_keyring_is_not_no_token(self, test_db, failure):
        """鑰匙圈讀不到、資料庫也沒有：分不出有沒有 token。回 None 的話會被當成沒連結 GitHub"""
        with patch('services.settings.keyring') as mock_keyring:
            mock_keyring.get_password.side_effect = failure
            with pytest.raises(TokenUnreadableError):
                get_setting(AppSettingKey.GITHUB_TOKEN, test_db)

    def test_a_readable_keyring_without_a_token_is_no_token(self, test_db):
        with patch('services.settings.keyring') as mock_keyring:
            mock_keyring.get_password.return_value = None

            assert get_setting(AppSettingKey.GITHUB_TOKEN, test_db) is None

    @pytest.mark.parametrize("failure", [
        pytest.param(KeyringLocked("locked"), id="keyring-error"),
        pytest.param(OSError("unexpected"), id="unexpected"),
    ])
    @pytest.mark.parametrize("in_the_keyring", ["ghp_new_token", None], ids=["linked-again", "never-moved"])
    def test_a_token_left_in_the_database_is_not_used_while_the_keyring_is_unreadable(
            self, test_db, test_session_local, in_the_keyring, failure):
        """Keyring 一時讀不到、資料庫還有 Keyring 之前的舊版留下的 token：Keyring 裡可能是之後重新連結的，搬進去會蓋掉它。
        當成讀不到，兩邊都不動；讀得到之後，Keyring 有就用它、把留著的刪掉，沒有才搬"""
        test_db.add(AppSetting(key="github_token", value="ghp_db_token"))
        test_db.commit()
        store: dict[tuple[str, str], str] = {_TOKEN_SLOT: in_the_keyring} if in_the_keyring else {}
        before = dict(store)
        failures = [failure]

        def _fails_once(service: str, key: str) -> str | None:
            if failures:
                raise failures.pop()
            return store.get((service, key))

        with _keyring_holding(store) as mock_keyring, patch('services.settings.SessionLocal', test_session_local):
            mock_keyring.get_password.side_effect = _fails_once

            with pytest.raises(TokenUnreadableError):
                get_setting(AppSettingKey.GITHUB_TOKEN)
            assert store == before
            assert _tokens_in_the_database(test_db) == ["ghp_db_token"]

            expected = in_the_keyring or "ghp_db_token"
            assert get_setting(AppSettingKey.GITHUB_TOKEN) == expected

        assert store == {_TOKEN_SLOT: expected}
        assert _tokens_in_the_database(test_db) == []

    @pytest.mark.parametrize("migration_failure", [
        pytest.param(KeyringError("cannot store"), id="keyring-error"),
        pytest.param(OSError("unexpected"), id="unexpected"),
    ])
    def test_a_failed_migration_with_a_readable_keyring_is_not_unreadable(self, test_db, migration_failure):
        """讀得到 Keyring（裡面沒有），只是搬不進去：不是讀不到，照舊是遷移失敗"""
        test_db.add(AppSetting(key="github_token", value="ghp_db_token"))
        test_db.commit()

        with patch('services.settings.keyring') as mock_keyring:
            mock_keyring.get_password.return_value = None
            mock_keyring.set_password.side_effect = migration_failure

            with pytest.raises(RuntimeError, match="Token 遷移") as raised:
                get_setting(AppSettingKey.GITHUB_TOKEN, test_db)

        assert not isinstance(raised.value, TokenUnreadableError)

    def test_a_database_token_behind_an_unreadable_keyring_resolves_as_unreadable(self, test_db, test_session_local):
        """接到 resolve_github_token：沒有環境變數的 token 時說讀不到，不是沒有 token"""
        from services.github import resolve_github_token

        test_db.add(AppSetting(key="github_token", value="ghp_db_token"))
        test_db.commit()

        with patch('services.settings.SessionLocal', test_session_local), \
             patch('services.settings.keyring') as mock_keyring:
            mock_keyring.get_password.side_effect = KeyringError("locked")

            with pytest.raises(TokenUnreadableError):
                resolve_github_token()

    def test_token_migration_from_db_to_keyring(self, test_db, test_session_local):
        """token 在 DB 裡、keyring 裡沒有時，從 DB 遷移到 keyring。"""
        setting = AppSetting(key="github_token", value="ghp_migrate_me")
        test_db.add(setting)
        test_db.commit()

        with patch('services.settings.keyring') as mock_keyring, patch('services.settings.SessionLocal', test_session_local):
            mock_keyring.get_password.side_effect = [None, "ghp_migrate_me"]

            result = get_setting("github_token", test_db)

            mock_keyring.set_password.assert_called_once_with(
                "starscope", "github_token", "ghp_migrate_me"
            )
            assert result == "ghp_migrate_me"
            db_record = test_db.query(AppSetting).filter(
                AppSetting.key == "github_token"
            ).first()
            assert db_record is None

    @pytest.mark.parametrize("read_back", ["ghp_different", None], ids=["another-value", "nothing"])
    def test_token_migration_verification_failure(self, test_db, read_back):
        """讀回來的不是存進去的（別的值，或根本沒有）時遷移失敗，資料庫那一份留著：可能是唯一的一份。"""
        setting = AppSetting(key="github_token", value="ghp_original")
        test_db.add(setting)
        test_db.commit()

        with patch('services.settings.keyring') as mock_keyring:
            mock_keyring.get_password.side_effect = [None, read_back]

            with pytest.raises(RuntimeError, match="Token 遷移失敗"):
                get_setting("github_token", test_db)

        assert _tokens_in_the_database(test_db) == ["ghp_original"]

    @pytest.mark.parametrize("read_failure", [
        pytest.param(KeyringLocked("locked"), id="keyring-error"),
        pytest.param(OSError("unexpected"), id="unexpected"),
    ])
    @pytest.mark.parametrize("kept_by_the_keyring", [True, False], ids=["stored", "silently-lost"])
    def test_a_moved_token_that_cannot_be_read_back_is_used(
            self, test_db, test_session_local, caplog, read_failure, kept_by_the_keyring):
        """搬進 Keyring 時沒有出錯，只是接著讀不回來確認（例如剛好鎖上）：照常用這個 token。當成搬移失敗的話，
        剛好由 GitHub service 讀到這一次時，它會一直當成沒有 token，設定卡之後讀得到卻說已連接。確認不了時資料庫那一份先留著，下次讀到 Keyring 有才刪、沒有就再搬"""
        test_db.add(AppSetting(key="github_token", value="ghp_db_token"))
        test_db.commit()
        store: dict[tuple[str, str], str] = {}
        failures: list[Exception] = []

        def _set(service: str, key: str, value: str) -> None:
            if kept_by_the_keyring or mock_keyring.set_password.call_count > 1:
                store[(service, key)] = value
            if mock_keyring.set_password.call_count == 1:
                failures.append(read_failure)

        def _get(service: str, key: str) -> str | None:
            if failures:
                raise failures.pop()
            return store.get((service, key))

        with _keyring_holding(store) as mock_keyring, patch('services.settings.SessionLocal', test_session_local), \
                caplog.at_level(logging.WARNING, logger="services.settings"):
            mock_keyring.set_password.side_effect = _set
            mock_keyring.get_password.side_effect = _get

            assert get_setting(AppSettingKey.GITHUB_TOKEN) == "ghp_db_token"
            assert _tokens_in_the_database(test_db) == ["ghp_db_token"]
            assert [record.levelname for record in caplog.records] == ["WARNING"]

            assert get_setting(AppSettingKey.GITHUB_TOKEN) == "ghp_db_token"

        assert store == {_TOKEN_SLOT: "ghp_db_token"}
        assert _tokens_in_the_database(test_db) == []
        assert "ghp_db_token" not in caplog.text


_TOKEN_SLOT = ("starscope", "github_token")


@contextmanager
def _keyring_holding(store: dict[tuple[str, str], str]) -> Generator[MagicMock, None, None]:
    """services.settings 的 keyring 換成讀寫 store 的假貨；區塊拿到的是那個 mock"""
    with patch('services.settings.keyring') as mock_keyring:
        mock_keyring.get_password.side_effect = lambda service, key: store.get((service, key))
        mock_keyring.set_password.side_effect = lambda service, key, value: store.__setitem__((service, key), value)
        yield mock_keyring


def _database_locked() -> OperationalError:
    return OperationalError("DELETE FROM app_settings", {}, sqlite3.OperationalError("database is locked"))


def _sessions_failing_on(method: str, session_factory: Callable[[], Session]) -> Callable[[], Session]:
    """跟 session_factory 一樣，但開出來的 session 呼叫 method（"commit"、"query"）時丟「database is locked」"""
    def make() -> Session:
        session = session_factory()
        setattr(session, method, MagicMock(side_effect=_database_locked()))
        return session
    return make


def _tokens_in_the_database(db: Session) -> list[str]:
    return [value for (value,) in db.query(AppSetting.value).filter(AppSetting.key == "github_token")]


@dataclass
class _DatabaseFile:
    """暫存目錄裡的資料庫檔，連線設定跟正式的一樣（create_app_engine）"""
    path: Path
    engine: Engine
    sessions: "sessionmaker[Session]"

    def store(self, key: str, value: str) -> None:
        with self.sessions() as session:
            session.add(AppSetting(key=key, value=value))
            session.commit()

    def fill_past_one_page(self) -> None:
        """再存一批設定，讓 app_settings 長過一頁（4096 bytes）：SQLite 把那一頁的內容搬到新的頁，原本那一頁留著舊的副本，
        之後的寫入蓋不到。表只有一頁時，刪掉的內容可能被下一筆寫入剛好蓋掉，測不出有沒有重整"""
        with self.sessions() as session:
            session.add_all([AppSetting(key=f"filler_{i}", value="x" * 100) for i in range(60)])
            session.commit()

    def values_of(self, key: str) -> list[str]:
        with self.sessions() as session:
            return [value for (value,) in session.query(AppSetting.value).filter(AppSetting.key == key)]

    def delete_without_erasing(self, key: str) -> None:
        """刪掉這一列，內容留在檔案裡。secure_delete 明寫成關：有些平台的 SQLite 預設是開的，刪除時就抹掉了"""
        connection = sqlite3.connect(self.path, isolation_level=None)
        try:
            connection.execute("PRAGMA secure_delete = OFF")
            connection.execute("DELETE FROM app_settings WHERE key = ?", (key,))
        finally:
            connection.close()

    def files_holding(self, secret: str) -> list[str]:
        """資料庫檔與它的 WAL 裡，哪幾個還找得到這串字"""
        candidates = [self.path, self.path.with_name(self.path.name + "-wal")]
        return [f.name for f in candidates if f.exists() and secret.encode() in f.read_bytes()]

    @contextmanager
    def statements(self) -> Generator[list[str], None, None]:
        """區塊內送到這個資料庫的 SQL 敘述（list，離開區塊後仍可讀）"""
        seen: list[str] = []

        def _record(_conn, _cursor, statement, *_args) -> None:
            seen.append(statement)

        event.listen(self.engine, "before_cursor_execute", _record)
        try:
            yield seen
        finally:
            event.remove(self.engine, "before_cursor_execute", _record)


@pytest.fixture
def database_file(tmp_path) -> Generator[_DatabaseFile, None, None]:
    """要兩條連線互相鎖、或要看檔案內容的測試用（測試資料庫在記憶體裡、只有一條連線）。
    services.settings 自己開的 session 也接到這個檔"""
    path = tmp_path / "settings.db"
    engine = create_app_engine(f"sqlite:///{path}")
    Base.metadata.create_all(engine)
    sessions = sessionmaker(bind=engine)
    with patch('services.settings.SessionLocal', sessions):
        yield _DatabaseFile(path, engine, sessions)
    engine.dispose()


class TestTokenLeftInTheDatabase:
    """Keyring 已經有 token，資料庫卻還留著一份明文（Keyring 之前的舊版存的）：讀到 Keyring 的 token 時補刪。"""

    @pytest.fixture(autouse=True)
    def the_cleanup_opens_its_sessions_on_the_test_database(self, test_session_local):
        """補刪用 services.settings 自己開的 session"""
        with patch('services.settings.SessionLocal', test_session_local):
            yield

    def test_the_next_read_finishes_a_migration_whose_database_delete_failed(self, test_db, test_session_local):
        """搬進 Keyring 之後刪資料庫那一列失敗：token 已經存好，照常回傳。之後的讀取先讀到 Keyring 的、不再走到搬移那段，
        不在這時補刪的話那份明文會一直留著"""
        test_db.add(AppSetting(key="github_token", value="ghp_db_token"))
        test_db.commit()
        store: dict[tuple[str, str], str] = {}

        with _keyring_holding(store):
            with patch('services.settings.SessionLocal', _sessions_failing_on("commit", test_session_local)):
                assert get_setting(AppSettingKey.GITHUB_TOKEN) == "ghp_db_token"
            # 搬到一半的狀態：Keyring 有了，資料庫那一份也還在
            assert store == {_TOKEN_SLOT: "ghp_db_token"}
            assert _tokens_in_the_database(test_db) == ["ghp_db_token"]

            assert get_setting(AppSettingKey.GITHUB_TOKEN) == "ghp_db_token"

        assert _tokens_in_the_database(test_db) == []

    def test_a_leftover_holding_another_token_is_removed_too(self, test_db):
        """重新連結時 Keyring 換成新的 token、刪資料庫舊的那一列卻失敗：留著的是另一個 token，照樣是明文"""
        test_db.add(AppSetting(key="github_token", value="ghp_old_token"))
        test_db.commit()

        with _keyring_holding({_TOKEN_SLOT: "ghp_new_token"}):
            assert get_setting(AppSettingKey.GITHUB_TOKEN) == "ghp_new_token"

        assert _tokens_in_the_database(test_db) == []

    def test_a_leftover_that_cannot_be_removed_does_not_fail_the_read(self, test_db, test_session_local, caplog):
        """刪不掉（資料庫還鎖著）時照樣回 token，留一行 warning、不帶 token；下一次讀再試"""
        test_db.add(AppSetting(key="github_token", value="ghp_db_token"))
        test_db.commit()

        with _keyring_holding({_TOKEN_SLOT: "ghp_db_token"}), caplog.at_level(logging.DEBUG, logger="services.settings"):
            with patch('services.settings.SessionLocal', _sessions_failing_on("commit", test_session_local)):
                assert get_setting(AppSettingKey.GITHUB_TOKEN) == "ghp_db_token"
            assert _tokens_in_the_database(test_db) == ["ghp_db_token"]
            assert [record.levelname for record in caplog.records] == ["WARNING"]

            assert get_setting(AppSettingKey.GITHUB_TOKEN) == "ghp_db_token"
            assert _tokens_in_the_database(test_db) == []

        assert "ghp_db_token" not in caplog.text

    @pytest.mark.parametrize("opening_fails", [False, True], ids=["query-fails", "cannot-open"])
    def test_a_database_that_cannot_be_read_does_not_fail_the_read(self, test_session_local, caplog, opening_fails):
        """連查都查不了時也照樣回 token：不能變成讀不到 token。不限資料庫丟的例外（連 session 都開不出來時是別種）"""
        sessions = (MagicMock(side_effect=OSError("unable to open database file")) if opening_fails
                    else _sessions_failing_on("query", test_session_local))
        with _keyring_holding({_TOKEN_SLOT: "ghp_keyring_token"}), caplog.at_level(logging.DEBUG, logger="services.settings"), \
                patch('services.settings.SessionLocal', sessions):
            assert get_setting(AppSettingKey.GITHUB_TOKEN) == "ghp_keyring_token"

        assert [record.levelname for record in caplog.records] == ["WARNING"]

    def test_nothing_left_means_one_lookup_and_no_write(self, test_db, count_queries):
        """沒有留著的那一列時只查一次、不寫：每次讀 token 都會經過這裡。表裡有別的設定不算留著"""
        test_db.add(AppSetting(key="github_username", value="someone"))
        test_db.commit()

        with _keyring_holding({_TOKEN_SLOT: "ghp_keyring_token"}), count_queries() as statements:
            assert get_setting(AppSettingKey.GITHUB_TOKEN) == "ghp_keyring_token"

        assert len(statements) == 1
        assert statements[0].lstrip().upper().startswith("SELECT")

    def test_a_locked_database_does_not_hold_up_the_read(self, database_file):
        """補刪是順手做的：資料庫被別的連線鎖著時不等它（正式的連線設定等鎖最多 30 秒），照樣馬上回 token，
        鎖放開之後的讀取再刪"""
        database_file.store("github_token", "ghp_db_token")
        holder = sqlite3.connect(database_file.path, isolation_level=None)
        try:
            holder.execute("BEGIN IMMEDIATE")
            with _keyring_holding({_TOKEN_SLOT: "ghp_db_token"}):
                started = time.monotonic()
                assert get_setting(AppSettingKey.GITHUB_TOKEN) == "ghp_db_token"
                waited = time.monotonic() - started
                holder.execute("ROLLBACK")
                assert database_file.values_of("github_token") == ["ghp_db_token"]

                assert get_setting(AppSettingKey.GITHUB_TOKEN) == "ghp_db_token"
        finally:
            holder.close()

        assert waited < 5
        assert database_file.values_of("github_token") == []

    def test_the_callers_uncommitted_writes_are_left_alone(self, database_file):
        """呼叫端帶著還沒 commit 的寫入來讀 token：補刪用自己的 session，不替呼叫端 commit、也不 rollback 它的寫入。
        這一次補刪刪不掉（資料庫被呼叫端的寫入鎖著），呼叫端 commit 之後的讀取再刪"""
        database_file.store("github_token", "ghp_db_token")

        with _keyring_holding({_TOKEN_SLOT: "ghp_db_token"}):
            with database_file.sessions() as caller:
                caller.add(AppSetting(key="github_username", value="someone"))
                caller.flush()

                assert get_setting(AppSettingKey.GITHUB_TOKEN, caller) == "ghp_db_token"

                assert database_file.values_of("github_username") == []
                assert database_file.values_of("github_token") == ["ghp_db_token"]
                caller.commit()
            assert database_file.values_of("github_username") == ["someone"]

            assert get_setting(AppSettingKey.GITHUB_TOKEN) == "ghp_db_token"

        assert database_file.values_of("github_token") == []
        # 補刪只刪 token 那一列
        assert database_file.values_of("github_username") == ["someone"]

    @pytest.mark.parametrize("delete_fails", [False, True], ids=["removed", "delete-fails"])
    def test_the_connection_waits_for_locks_as_before_afterwards(self, test_db, test_engine, delete_fails):
        """刪的那一句不等鎖，是改連線的設定：做完（或刪失敗）要設回去，連線被重用時之後的寫入才照常等鎖。
        測試資料庫只有一條連線，補刪用的就是 test_db 這一條"""
        test_db.add(AppSetting(key="github_token", value="ghp_db_token"))
        test_db.commit()
        test_db.execute(text("PRAGMA busy_timeout = 30000"))

        def _fail_the_delete(_conn, _cursor, statement, *_args) -> None:
            if statement.lstrip().upper().startswith("DELETE"):
                raise _database_locked()

        if delete_fails:
            event.listen(test_engine, "before_cursor_execute", _fail_the_delete)
        try:
            with _keyring_holding({_TOKEN_SLOT: "ghp_db_token"}):
                assert get_setting(AppSettingKey.GITHUB_TOKEN) == "ghp_db_token"
        finally:
            if delete_fails:
                event.remove(test_engine, "before_cursor_execute", _fail_the_delete)

        assert test_db.execute(text("PRAGMA busy_timeout")).scalar() == 30000
        assert _tokens_in_the_database(test_db) == (["ghp_db_token"] if delete_fails else [])


class TestScrubbingADeletedTokenFromTheFile:
    """列刪掉了不等於明文不在了：SQLite 不把刪掉的內容從檔案抹掉。scrub_deleted_token_from_db_file 把整個檔案重整一次"""

    PLAINTEXT = "ghp_left_in_the_file"
    DONE = AppSettingKey.PLAINTEXT_TOKEN_SCRUBBED

    @pytest.fixture
    def deleted_by_an_older_version(self, database_file):
        """以前的版本搬進 Keyring 之後刪掉的那一列：列沒了，內容還在檔案裡"""
        database_file.store("github_token", self.PLAINTEXT)
        database_file.fill_past_one_page()
        database_file.delete_without_erasing("github_token")
        assert database_file.values_of("github_token") == []
        assert database_file.files_holding(self.PLAINTEXT) == ["settings.db"]

    def test_the_file_no_longer_holds_it(self, database_file, deleted_by_an_older_version):
        scrub_deleted_token_from_db_file()

        assert database_file.files_holding(self.PLAINTEXT) == []
        assert database_file.values_of(self.DONE) != []

    def test_a_row_still_there_is_removed_by_the_read_before_the_scrub(self, database_file):
        """Keyring 已經有、資料庫還留著那一列：讀 token 時補刪，之後重整"""
        database_file.store("github_token", self.PLAINTEXT)
        database_file.fill_past_one_page()

        with _keyring_holding({_TOKEN_SLOT: self.PLAINTEXT}):
            assert get_setting(AppSettingKey.GITHUB_TOKEN) == self.PLAINTEXT
        scrub_deleted_token_from_db_file()

        assert database_file.files_holding(self.PLAINTEXT) == []

    def test_it_waits_until_the_token_row_is_gone(self, database_file):
        """token 那一列還在時不做、也不記成做過：重整不會刪列，做了明文照樣在。列沒了之後再做"""
        database_file.store("github_token", self.PLAINTEXT)
        database_file.fill_past_one_page()

        with database_file.statements() as statements:
            scrub_deleted_token_from_db_file()

        assert [statement.split()[0].upper() for statement in statements] == ["SELECT"]
        assert database_file.values_of(self.DONE) == []
        assert database_file.values_of("github_token") == [self.PLAINTEXT]

        database_file.delete_without_erasing("github_token")
        scrub_deleted_token_from_db_file()

        assert database_file.files_holding(self.PLAINTEXT) == []

    def test_it_runs_once(self, database_file, deleted_by_an_older_version):
        """重整要重寫整個檔案：做過就只查一次、不再做"""
        with database_file.statements() as first:
            scrub_deleted_token_from_db_file()
        with database_file.statements() as second:
            scrub_deleted_token_from_db_file()

        assert "VACUUM" in first
        assert [statement.split()[0].upper() for statement in second] == ["SELECT"]

    def test_a_locked_database_does_not_hold_up_startup(self, database_file, deleted_by_an_older_version, caplog):
        """資料庫被別的行程寫著（背景收集器）時不等它（正式的連線設定等鎖最多 30 秒）、不往上丟：這次不做、
        不記成做過，留一行 warning，下次啟動再做"""
        holder = sqlite3.connect(database_file.path, isolation_level=None)
        try:
            holder.execute("BEGIN IMMEDIATE")
            with caplog.at_level(logging.WARNING, logger="services.settings"):
                started = time.monotonic()
                scrub_deleted_token_from_db_file()
                waited = time.monotonic() - started
            holder.execute("ROLLBACK")
        finally:
            holder.close()

        assert waited < 5
        assert [record.levelname for record in caplog.records] == ["WARNING"]
        assert database_file.values_of(self.DONE) == []

        scrub_deleted_token_from_db_file()

        assert database_file.files_holding(self.PLAINTEXT) == []

    def test_the_main_file_is_clean_while_another_connection_stays_open(self, database_file, deleted_by_an_older_version):
        """重整完的內容先寫進 WAL，主檔裡舊的頁面要等 checkpoint 才被蓋掉。別的連線開著時（背景收集器、排程器），
        不會因為重整的那條連線關掉就 checkpoint"""
        other = sqlite3.connect(database_file.path)
        try:
            other.execute("SELECT count(*) FROM app_settings").fetchall()

            scrub_deleted_token_from_db_file()

            assert database_file.files_holding(self.PLAINTEXT) == []
        finally:
            other.close()

    def test_a_reader_in_the_middle_of_a_transaction_leaves_it_for_the_next_startup(
        self, database_file, deleted_by_an_older_version, caplog,
    ):
        """別的連線讀到一半時，checkpoint 不能蓋掉它還在讀的頁面：不丟例外，主檔裡的明文還在。
        這樣不能記成做過，下次啟動再做"""
        reader = sqlite3.connect(database_file.path, isolation_level=None)
        try:
            reader.execute("BEGIN")
            reader.execute("SELECT count(*) FROM app_settings").fetchall()
            with caplog.at_level(logging.WARNING, logger="services.settings"):
                scrub_deleted_token_from_db_file()

            assert database_file.files_holding(self.PLAINTEXT) == ["settings.db"]
            assert database_file.values_of(self.DONE) == []
            assert [record.levelname for record in caplog.records] == ["WARNING"]
            reader.execute("ROLLBACK")
        finally:
            reader.close()

        scrub_deleted_token_from_db_file()

        assert database_file.files_holding(self.PLAINTEXT) == []
        assert database_file.values_of(self.DONE) != []

    def test_a_lock_taken_right_after_the_scrub_does_not_hold_up_startup(self, database_file, deleted_by_an_older_version):
        """重整完、還沒記成做過時別的行程開始寫：記的那一筆也不等鎖，這次不記，下次啟動再做一遍"""
        holder = sqlite3.connect(database_file.path, isolation_level=None)

        def _lock_after_the_checkpoint(_conn, _cursor, statement, *_args) -> None:
            if "wal_checkpoint" in statement:
                holder.execute("BEGIN IMMEDIATE")

        event.listen(database_file.engine, "after_cursor_execute", _lock_after_the_checkpoint)
        try:
            started = time.monotonic()
            scrub_deleted_token_from_db_file()
            waited = time.monotonic() - started
            assert holder.in_transaction
        finally:
            event.remove(database_file.engine, "after_cursor_execute", _lock_after_the_checkpoint)
            holder.close()

        assert waited < 5
        assert database_file.values_of(self.DONE) == []


class TestSetSettingToken:
    """set_setting 寫 GITHUB_TOKEN 的測試（keyring 整合）。"""

    @pytest.fixture(autouse=True)
    def the_cleanup_opens_its_sessions_on_the_test_database(self, test_session_local):
        """刪資料庫那一份用 services.settings 自己開的 session"""
        with patch('services.settings.SessionLocal', test_session_local):
            yield

    def test_an_older_copy_in_the_database_is_removed(self, test_db):
        test_db.add(AppSetting(key="github_token", value="ghp_old_token"))
        test_db.commit()
        store: dict[tuple[str, str], str] = {}

        with _keyring_holding(store):
            set_setting(AppSettingKey.GITHUB_TOKEN, "ghp_new_token")

        assert store == {_TOKEN_SLOT: "ghp_new_token"}
        assert _tokens_in_the_database(test_db) == []

    def test_an_older_copy_that_cannot_be_removed_does_not_fail_storing(self, test_db, test_session_local):
        """新的 token 已經存進 Keyring：刪不掉資料庫那一份也算存好。丟例外的話連結會說失敗，token 卻已經在 Keyring 裡。
        留著的下次讀取時補刪"""
        test_db.add(AppSetting(key="github_token", value="ghp_old_token"))
        test_db.commit()
        store: dict[tuple[str, str], str] = {}

        with _keyring_holding(store):
            with patch('services.settings.SessionLocal', _sessions_failing_on("commit", test_session_local)):
                set_setting(AppSettingKey.GITHUB_TOKEN, "ghp_new_token")
            assert store == {_TOKEN_SLOT: "ghp_new_token"}
            assert _tokens_in_the_database(test_db) == ["ghp_old_token"]

            assert get_setting(AppSettingKey.GITHUB_TOKEN) == "ghp_new_token"

        assert _tokens_in_the_database(test_db) == []

    @pytest.mark.parametrize("read_failure", [
        pytest.param(KeyringLocked("locked"), id="keyring-error"),
        pytest.param(OSError("unexpected"), id="unexpected"),
    ])
    def test_a_new_token_that_cannot_be_read_back_is_stored(self, test_db, caplog, read_failure):
        """存的時候沒有出錯，只是接著讀不回來確認：算存好了。資料庫那一份照樣刪：它已經被換掉，留著的話，
        Keyring 裡萬一沒有存成，下次讀取會把舊的那個搬進去用"""
        test_db.add(AppSetting(key="github_token", value="ghp_old_token"))
        test_db.commit()
        store: dict[tuple[str, str], str] = {}

        with _keyring_holding(store) as mock_keyring, caplog.at_level(logging.WARNING, logger="services.settings"):
            mock_keyring.get_password.side_effect = read_failure
            set_setting(AppSettingKey.GITHUB_TOKEN, "ghp_new_token")

        assert store == {_TOKEN_SLOT: "ghp_new_token"}
        assert _tokens_in_the_database(test_db) == []
        assert [record.levelname for record in caplog.records] == ["WARNING"]
        assert "ghp_new_token" not in caplog.text

    def test_set_token_stores_in_keyring(self, test_db):
        """GITHUB_TOKEN 存進 keyring，不存進 DB。"""
        keyring_store: dict[tuple[str, str], str] = {}

        def fake_set(service: str, key: str, val: str) -> None:
            keyring_store[(service, key)] = val

        def fake_get(service: str, key: str) -> str | None:
            return keyring_store.get((service, key))

        with patch('services.settings.keyring') as mock_keyring:
            mock_keyring.set_password.side_effect = fake_set
            mock_keyring.get_password.side_effect = fake_get

            set_setting("github_token", "ghp_new_token", test_db)

            mock_keyring.set_password.assert_called_once_with(
                "starscope", "github_token", "ghp_new_token"
            )
            db_record = test_db.query(AppSetting).filter(
                AppSetting.key == "github_token"
            ).first()
            assert db_record is None

    @pytest.mark.parametrize("read_back", ["wrong_value", None], ids=["another-value", "nothing"])
    def test_set_token_keyring_verification_failure(self, read_back):
        """讀回來的不是存進去的（別的值，或根本沒有）時拋錯。"""
        with patch('services.settings.keyring') as mock_keyring:
            mock_keyring.get_password.return_value = read_back

            with pytest.raises(ValueError, match="Keyring 驗證失敗"):
                set_setting("github_token", "ghp_correct")

    # Windows 的 backend 存不進去時丟的不是 KeyringError（pywin32 的錯誤照原樣往上丟）
    @pytest.mark.parametrize("failure", [KeyringError("Access denied"), OSError("unexpected")],
                             ids=["keyring-error", "unexpected"])
    def test_set_token_keyring_error(self, failure):
        """存不進 keyring 時拋錯。"""
        with patch('services.settings.keyring') as mock_keyring:
            mock_keyring.set_password.side_effect = failure

            with pytest.raises(type(failure)):
                set_setting("github_token", "ghp_token")


class TestDeleteSettingToken:
    """delete_setting 刪 GITHUB_TOKEN 的測試（keyring 整合）。"""

    def test_delete_token_from_keyring(self, test_db):
        """刪 GITHUB_TOKEN 時會呼叫 keyring 刪除，並回 True。"""
        setting = AppSetting(key="github_token", value="old")
        test_db.add(setting)
        test_db.commit()

        with patch('services.settings.keyring') as mock_keyring:
            result = delete_setting("github_token", test_db)

            mock_keyring.delete_password.assert_called_once_with(
                "starscope", "github_token"
            )
            assert result is True

    def test_the_keyring_is_left_alone_when_the_database_copy_cannot_be_deleted(self, test_db, test_session_local):
        """資料庫那一份刪不掉就不動 Keyring：刪了 Keyring 的，之後讀 token 會把資料庫那一份搬回去用，它可能是別的帳號的"""
        test_db.add(AppSetting(key="github_token", value="ghp_old_token"))
        test_db.commit()

        with _keyring_holding({_TOKEN_SLOT: "ghp_new_token"}) as mock_keyring, \
                patch('services.settings.SessionLocal', _sessions_failing_on("commit", test_session_local)), \
                pytest.raises(OperationalError):
            delete_setting(AppSettingKey.GITHUB_TOKEN)

        mock_keyring.delete_password.assert_not_called()
        assert _tokens_in_the_database(test_db) == ["ghp_old_token"]


# 刪除失敗的樣子。keyring 25.7.0 的 macOS backend 把刪除碰到的任何錯誤（找不到、拒絕存取、鑰匙圈鎖著）都包成
# PasswordDeleteError；Secret Service 的鑰匙圈鎖著、使用者關掉解鎖視窗時丟 KeyringLocked；Windows 找不到以外的錯誤
# 照原樣往上丟（不是 KeyringError）
DELETE_FAILURES = [
    pytest.param(PasswordDeleteError("Can't delete password in keychain: (-128, 'Keychain Access Denied')"),
                 id="macos"),
    pytest.param(KeyringLocked("Failed to unlock the collection!"), id="locked"),
    pytest.param(OSError("unexpected"), id="unexpected"),
]


class TestDeleteSettingTokenThatFails:
    """刪不掉不等於本來就沒有：當成刪掉的話，中斷連結說斷開了，token 其實還在，讀得到時 app 又用它。
    資料庫那一份在這之前就刪了：使用者要的是中斷，留著的話之後可能又搬進 Keyring 用"""

    @staticmethod
    def _legacy_token(db) -> None:
        """Keyring 之前的舊版留在資料庫的 token"""
        db.add(AppSetting(key="github_token", value="ghp_db_token"))
        db.commit()

    @staticmethod
    def _legacy_token_left(db) -> bool:
        return db.query(AppSetting).filter(AppSetting.key == "github_token").first() is not None

    @pytest.mark.parametrize("delete_failure", DELETE_FAILURES)
    def test_nothing_left_after_a_failed_delete_counts_as_deleted(self, test_db, delete_failure):
        """再讀一次是 None：本來就沒有（macOS 找不到也丟 PasswordDeleteError），或其實已經刪掉"""
        self._legacy_token(test_db)
        with patch('services.settings.keyring') as mock_keyring:
            mock_keyring.delete_password.side_effect = delete_failure
            mock_keyring.get_password.return_value = None

            assert delete_setting(AppSettingKey.GITHUB_TOKEN, test_db) is True

            mock_keyring.get_password.assert_called_once_with("starscope", "github_token")
        assert not self._legacy_token_left(test_db)

    def test_an_empty_value_left_behind_counts_as_no_token(self, test_db):
        """空字串跟讀取時一樣當成沒有 token（見 get_setting）"""
        with patch('services.settings.keyring') as mock_keyring:
            mock_keyring.delete_password.side_effect = PasswordDeleteError("Can't delete password in keychain")
            mock_keyring.get_password.return_value = ""

            assert delete_setting(AppSettingKey.GITHUB_TOKEN, test_db) is False

    @pytest.mark.parametrize("delete_failure", DELETE_FAILURES)
    def test_a_token_still_there_is_not_deleted(self, test_db, delete_failure):
        self._legacy_token(test_db)
        with patch('services.settings.keyring') as mock_keyring:
            mock_keyring.delete_password.side_effect = delete_failure
            mock_keyring.get_password.return_value = "ghp_kept"

            with pytest.raises(TokenDeleteError):
                delete_setting(AppSettingKey.GITHUB_TOKEN, test_db)

        assert not self._legacy_token_left(test_db)

    @pytest.mark.parametrize("delete_failure", DELETE_FAILURES)
    @pytest.mark.parametrize("read_failure", [
        pytest.param(KeyringLocked("Can't get password from keychain: (-128, 'Keychain Access Denied')"), id="locked"),
        pytest.param(OSError("unexpected"), id="unexpected"),
    ])
    def test_a_failed_delete_that_cannot_be_checked_is_not_deleted(self, test_db, delete_failure, read_failure):
        """再讀一次也讀不到：確認不了還在不在，不能說刪掉了"""
        self._legacy_token(test_db)
        with patch('services.settings.keyring') as mock_keyring:
            mock_keyring.delete_password.side_effect = delete_failure
            mock_keyring.get_password.side_effect = read_failure

            with pytest.raises(TokenDeleteError):
                delete_setting(AppSettingKey.GITHUB_TOKEN, test_db)

        assert not self._legacy_token_left(test_db)

    def test_other_settings_are_not_read_back(self, test_db):
        """只有 token 存在 Keyring"""
        with patch('services.settings.keyring') as mock_keyring:
            assert delete_setting(AppSettingKey.GITHUB_USERNAME, test_db) is False

            mock_keyring.delete_password.assert_not_called()
            mock_keyring.get_password.assert_not_called()


class TestNoCredentialStore:
    """這台電腦沒有可用的密碼儲存（keyring 丟 NoKeyringError）：當成沒有 token，不丟 TokenUnreadableError。
    丟這個例外的話，用環境變數的 token 連過、存過 username 或同步結果之後拿掉環境變數，要寫 GitHub 的操作會一直回「讀不到」
    （503），而這台電腦沒有鑰匙圈可以解鎖（見 test_token_unreadable_writes）"""

    def test_the_backend_raises_no_keyring_error(self, no_credential_store):
        """前提：這種電腦上讀取丟的是 NoKeyringError（它也是 KeyringError）"""
        import keyring

        with pytest.raises(NoKeyringError):
            keyring.get_password("starscope", "github_token")

    def test_reading_the_token_is_no_token(self, test_db, no_credential_store):
        assert get_setting(AppSettingKey.GITHUB_TOKEN, test_db) is None

    def test_deleting_the_token_is_nothing_to_delete(self, test_db, no_credential_store):
        assert delete_setting(AppSettingKey.GITHUB_TOKEN, test_db) is False

    def test_storing_the_token_still_fails(self, test_db, no_credential_store):
        """存不進去要讓連結失敗：當成存好了的話，卡片說已連線，token 其實沒存下來"""
        with pytest.raises(NoKeyringError):
            set_setting(AppSettingKey.GITHUB_TOKEN, "ghp_new", test_db)

    def test_a_new_token_has_nowhere_to_go(self, no_credential_store):
        with pytest.raises(TokenStoreMissingError):
            ensure_token_can_be_stored()

    def test_a_store_that_refuses_everything_is_still_a_store(self, monkeypatch):
        """鎖著、沒有允許存取的不是沒有密碼儲存：說成沒有的話，使用者會去裝一個。也不真的讀寫：一碰就可能跳授權視窗"""
        touched: list[str] = []

        class LockedStore(KeyringBackend):
            priority = 1

            def get_password(self, service, username):
                touched.append("get")
                raise KeyringLocked("locked")

            def set_password(self, service, username, password):
                touched.append("set")
                raise KeyringLocked("locked")

            def delete_password(self, service, username):
                touched.append("delete")
                raise KeyringLocked("locked")

        # 換掉 keyring 選到的 backend 本身：get_password 這些也會走到它，真的讀寫時 touched 才看得到
        monkeypatch.setattr("keyring.core._keyring_backend", LockedStore())

        ensure_token_can_be_stored()

        assert touched == []
