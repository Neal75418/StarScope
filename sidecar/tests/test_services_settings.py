"""
services/settings.py（應用程式設定服務）的測試。
"""

import pytest
from unittest.mock import patch, MagicMock

from keyring.backend import KeyringBackend
from keyring.errors import KeyringError, KeyringLocked, NoKeyringError, PasswordDeleteError

from services.settings import (
    TokenDeleteError, TokenStoreMissingError, TokenUnreadableError, delete_setting, ensure_token_can_be_stored, get_setting,
    set_setting,
)
from db.models import AppSetting, AppSettingKey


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

    def test_token_from_keyring(self):
        """GITHUB_TOKEN 先從 keyring 讀。"""
        with patch('services.settings.keyring') as mock_keyring:
            mock_keyring.get_password.return_value = "ghp_keyring_token"

            result = get_setting("github_token")

            mock_keyring.get_password.assert_called_once_with("starscope", "github_token")
            assert result == "ghp_keyring_token"

    @pytest.mark.parametrize("failure", [
        pytest.param(KeyringError("locked"), id="keyring-error"),
        # keyring 25.7.0 的 macOS backend：鑰匙圈鎖著、拒絕存取（-128）時丟這個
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

    def test_a_token_still_in_the_database_is_returned_when_the_keyring_read_fails(self, test_db):
        """Keyring 讀一次失敗、資料庫還有舊版留下的 token：有 token 就不是讀不到，遷移成功時照常回它"""
        test_db.add(AppSetting(key="github_token", value="ghp_db_token"))
        test_db.commit()

        with patch('services.settings.keyring') as mock_keyring:
            mock_keyring.get_password.side_effect = [KeyringError("locked"), "ghp_db_token"]

            assert get_setting(AppSettingKey.GITHUB_TOKEN, test_db) == "ghp_db_token"
            mock_keyring.set_password.assert_called_once_with("starscope", "github_token", "ghp_db_token")

    @pytest.mark.parametrize("migration_failure", [
        pytest.param(KeyringError("locked"), id="keyring-error"),
        pytest.param(OSError("unexpected"), id="unexpected"),
    ])
    def test_a_database_token_that_cannot_be_moved_while_the_keyring_is_unreadable_is_unreadable(
            self, test_db, migration_failure):
        """Keyring 讀不到、資料庫還有 Keyring 之前的舊版留下的 token、搬進 Keyring 也失敗：跟資料庫沒有 token 時一樣是
        讀不到。丟一般的 RuntimeError 的話，resolve_github_token 把它當成一般的錯誤、回 None，連線狀態說未連線"""
        test_db.add(AppSetting(key="github_token", value="ghp_db_token"))
        test_db.commit()

        with patch('services.settings.keyring') as mock_keyring:
            mock_keyring.get_password.side_effect = KeyringError("locked")
            mock_keyring.set_password.side_effect = migration_failure

            with pytest.raises(TokenUnreadableError):
                get_setting(AppSettingKey.GITHUB_TOKEN, test_db)

        assert test_db.query(AppSetting).filter(AppSetting.key == "github_token").one().value == "ghp_db_token"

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

    def test_a_database_token_that_cannot_be_moved_resolves_as_unreadable(self, test_db, test_session_local):
        """接到 resolve_github_token：沒有環境變數的 token 時說讀不到，不是沒有 token"""
        from services.github import resolve_github_token

        test_db.add(AppSetting(key="github_token", value="ghp_db_token"))
        test_db.commit()

        with patch('services.settings.SessionLocal', test_session_local), \
             patch('services.settings.keyring') as mock_keyring:
            mock_keyring.get_password.side_effect = KeyringError("locked")
            mock_keyring.set_password.side_effect = KeyringError("locked")

            with pytest.raises(TokenUnreadableError):
                resolve_github_token()

    def test_token_migration_from_db_to_keyring(self, test_db):
        """token 在 DB 裡、keyring 裡沒有時，從 DB 遷移到 keyring。"""
        setting = AppSetting(key="github_token", value="ghp_migrate_me")
        test_db.add(setting)
        test_db.commit()

        with patch('services.settings.keyring') as mock_keyring:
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

    def test_token_migration_verification_failure(self, test_db):
        """keyring 裡存進去的值對不上時遷移失敗。"""
        setting = AppSetting(key="github_token", value="ghp_original")
        test_db.add(setting)
        test_db.commit()

        with patch('services.settings.keyring') as mock_keyring:
            mock_keyring.get_password.side_effect = [None, "ghp_different"]

            with pytest.raises(RuntimeError, match="Token 遷移失敗"):
                get_setting("github_token", test_db)


class TestSetSettingToken:
    """set_setting 寫 GITHUB_TOKEN 的測試（keyring 整合）。"""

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

    def test_set_token_keyring_verification_failure(self):
        """keyring 裡存進去的值對不上時拋錯。"""
        with patch('services.settings.keyring') as mock_keyring:
            mock_keyring.get_password.return_value = "wrong_value"

            with pytest.raises(ValueError, match="Keyring 驗證失敗"):
                set_setting("github_token", "ghp_correct")

    def test_set_token_keyring_error(self):
        """keyring 出錯時拋錯。"""
        from keyring.errors import KeyringError

        with patch('services.settings.keyring') as mock_keyring:
            mock_keyring.set_password.side_effect = KeyringError("Access denied")

            with pytest.raises(KeyringError):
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
    """刪不掉不等於本來就沒有：當成刪掉的話，中斷連結說斷開了，token 其實還在，讀得到時 app 又用它"""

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

        assert self._legacy_token_left(test_db)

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

        assert self._legacy_token_left(test_db)

    def test_other_settings_are_not_read_back(self, test_db):
        """只有 token 存在 Keyring"""
        with patch('services.settings.keyring') as mock_keyring:
            assert delete_setting(AppSettingKey.GITHUB_USERNAME, test_db) is False

            mock_keyring.delete_password.assert_not_called()
            mock_keyring.get_password.assert_not_called()


class TestNoCredentialStore:
    """token 從來存不進去：讀不到就是沒有，不當成讀不到。當成讀不到的話，用環境變數的 token 連過、存過 username 或
    同步結果之後拿掉環境變數，要寫 GitHub 的操作一直回讀不到，解鎖也解不了（見 test_token_unreadable_writes）"""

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
