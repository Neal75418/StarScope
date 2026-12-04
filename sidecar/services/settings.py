"""應用程式設定服務，管理鍵值對設定與 Keyring 整合。"""

from collections.abc import Generator, Sequence
from contextlib import contextmanager
import logging

import keyring
from keyring.errors import KeyringError, PasswordDeleteError
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from db.database import SessionLocal
from db.models import AppSetting, AppSettingKey

logger = logging.getLogger(__name__)

SERVICE_NAME = "starscope"


class TokenUnreadableError(RuntimeError):
    """存放 GitHub token 的鑰匙圈讀不到（被鎖住、沒有允許存取，或沒有可用的鑰匙圈），資料庫裡也沒有：
    分不出有沒有 token。"""


@contextmanager
def _ensure_db(db: Session | None) -> Generator[Session, None, None]:
    """確保有可用的 DB session，結束時自動關閉自行建立的 session。"""
    if db is not None:
        yield db
    else:
        session = SessionLocal()
        try:
            yield session
        except Exception:
            session.rollback()
            raise
        finally:
            session.close()


def _is_token_key(key: str) -> bool:
    """檢查 key 是否為敏感 token。"""
    return key == AppSettingKey.GITHUB_TOKEN


def get_setting(key: str, db: Session | None = None) -> str | None:
    """
    依 key 取得設定值。
    GITHUB_TOKEN 優先從 Keyring 取得，再從 DB 取得（若找到則自動遷移）。

    Raises:
        TokenUnreadableError: GITHUB_TOKEN 在 Keyring 讀不到、DB 裡也沒有
    """
    keyring_failure: Exception | None = None
    # GITHUB_TOKEN 使用 Keyring 特殊處理
    if _is_token_key(key):
        try:
            token = keyring.get_password(SERVICE_NAME, key)
            if token:
                return token
        except KeyringError as e:
            logger.warning(f"[設定] 存取 keyring 失敗 ({key}): {e}")
            keyring_failure = e
        except Exception as e:
            logger.critical(f"[設定] 存取 keyring 未預期錯誤 ({key}): {e}", exc_info=True)
            keyring_failure = e

    # 回退至 DB（或非 token 設定）
    with _ensure_db(db) as session:
        setting = session.query(AppSetting).filter(AppSetting.key == key).first()
        # noinspection PyTypeChecker
        value: str | None = setting.value if setting else None

        # 遷移邏輯：若在 DB 找到 token 但 Keyring 中沒有，則遷移！
        if value and _is_token_key(key):
            try:
                logger.debug("[設定] 遷移敏感設定至安全儲存")
                keyring.set_password(SERVICE_NAME, key, value)

                # 刪除前先驗證是否已儲存
                stored_value = keyring.get_password(SERVICE_NAME, key)
                if stored_value != value:
                    session.rollback()
                    raise ValueError("Keyring 驗證失敗：儲存的值與原始值不一致")

                session.delete(setting)
                session.commit()
                logger.info(f"[設定] Token {key} 成功遷移至 Keyring")
            except (KeyringError, SQLAlchemyError, ValueError) as e:
                session.rollback()
                logger.exception(f"[設定] Token 遷移失敗: {e}")
                raise RuntimeError(f"Token 遷移失敗: {e}") from e
            except Exception as e:
                session.rollback()
                logger.critical(f"[設定] Token 遷移未預期錯誤: {e}", exc_info=True)
                raise RuntimeError(f"Token 遷移未預期錯誤: {e}") from e

        if not value and keyring_failure is not None:
            # 遷移過的 token 只在 Keyring 裡：讀不到時回 None 的話，會被當成沒連結 GitHub
            raise TokenUnreadableError(f"Keyring 讀不到 {key}") from keyring_failure
        return value


def set_setting(key: str, value: str, db: Session | None = None) -> None:
    """
    設定一個設定值。
    GITHUB_TOKEN 儲存至 Keyring 並從 DB 刪除。
    """
    # GITHUB_TOKEN 使用 Keyring 特殊處理
    if _is_token_key(key):
        try:
            keyring.set_password(SERVICE_NAME, key, value)

            # 驗證儲存成功
            stored_value = keyring.get_password(SERVICE_NAME, key)
            if stored_value != value:
                raise ValueError("Keyring 驗證失敗：儲存的值與原始值不一致")

            # 確保刪除 DB 中的舊值
            delete_setting_from_db(key, db)
            logger.debug(f"[設定] 敏感設定 '{key}' 已成功儲存至安全儲存")
            return
        except (KeyringError, ValueError, SQLAlchemyError) as e:
            logger.exception(f"[設定] 儲存 {key} 至 keyring 失敗: {e}")
            raise
        except Exception as e:
            logger.critical(f"[設定] 儲存 {key} 至 keyring 未預期錯誤: {e}", exc_info=True)
            raise

    # 一般 DB 路徑
    with _ensure_db(db) as session:
        try:
            setting = session.query(AppSetting).filter(AppSetting.key == key).first()
            if setting:
                setting.value = value
            else:
                setting = AppSetting(key=key, value=value)
                session.add(setting)
            session.commit()
            logger.info(f"[設定] 設定 '{key}' 已成功儲存")
        except SQLAlchemyError as e:
            session.rollback()
            logger.exception(f"[設定] 儲存設定 '{key}' 資料庫錯誤: {e}")
            raise
        except Exception as e:
            session.rollback()
            logger.critical(f"[設定] 儲存設定 '{key}' 未預期錯誤: {e}", exc_info=True)
            raise


def hold_setting_if_equal(key: str, expected: str, db: Session) -> bool:
    """值還是 expected 時回 True。不 commit，失敗時也不 rollback（交給呼叫端）。不用在 token 類（存在 Keyring）。

    用一條把 value 設回自己的 UPDATE 確認（對到時 value 不變，updated_at 會被 onupdate 改成現在）。沒有對到任何列也一樣，
    執行後這個 session 的交易拿著 SQLite 的寫入鎖，
    別的連線要等它 commit 或 rollback 才寫得進來，所以確認跟之後同一個交易裡的寫入是原子的。
    """
    held = (
        db.query(AppSetting)
        .filter(AppSetting.key == key, AppSetting.value == expected)
        .update({AppSetting.value: AppSetting.value}, synchronize_session=False)
    )
    return held > 0


def delete_settings_in_transaction(keys: Sequence[str], db: Session) -> None:
    """在這個 session 目前的交易裡刪掉這些設定。不 commit，失敗時也不 rollback（交給呼叫端）：跟同一個交易裡的其他寫入
    一起生效或一起丟掉。不用在 token 類（存在 Keyring）。"""
    if any(_is_token_key(key) for key in keys):
        raise ValueError("token 存在 Keyring，用 delete_setting")
    db.query(AppSetting).filter(AppSetting.key.in_(keys)).delete(synchronize_session=False)


def clear_setting_if_equal(key: str, expected: str, db: Session) -> bool:
    """值還是 expected 時清成空字串，回傳有沒有清；會 commit 這個 session。不用在 token 類（存在 Keyring）。

    比對與清除在同一條 UPDATE 裡：先讀再寫的話，讀完到寫之前另一個行程可能已經換了值，就會清掉別人的。
    """
    try:
        cleared = (
            db.query(AppSetting)
            .filter(AppSetting.key == key, AppSetting.value == expected)
            .update({AppSetting.value: ""}, synchronize_session=False)
        )
        db.commit()
    except SQLAlchemyError:
        db.rollback()
        raise
    return cleared > 0


def delete_setting(key: str, db: Session | None = None) -> bool:
    """
    依 key 刪除設定。
    GITHUB_TOKEN 同時從 Keyring 與 DB 刪除。
    """
    deleted = False

    # 若為 token 則從 Keyring 刪除
    if _is_token_key(key):
        try:
            keyring.delete_password(SERVICE_NAME, key)
            deleted = True
            logger.info(f"[設定] 設定 '{key}' 已從 Keyring 刪除")
        except PasswordDeleteError:
            # Keyring 中找不到密碼
            pass
        except KeyringError as e:
            logger.warning(f"[設定] 刪除 {key} 時存取 keyring 失敗: {e}")
        except Exception as e:
            logger.critical(f"[設定] 刪除 {key} 時 keyring 未預期錯誤: {e}", exc_info=True)

    # 從 DB 刪除
    db_deleted = delete_setting_from_db(key, db)
    return deleted or db_deleted


def delete_setting_from_db(key: str, db: Session | None = None) -> bool:
    """無論 key 存取方式如何，皆從 DB 刪除的輔助函式。"""
    with _ensure_db(db) as session:
        try:
            setting = session.query(AppSetting).filter(AppSetting.key == key).first()
            if setting:
                session.delete(setting)
                session.commit()
                logger.info(f"[設定] 設定 '{key}' 已從資料庫刪除")
                return True
            return False
        except SQLAlchemyError as e:
            session.rollback()
            logger.exception(f"[設定] 從資料庫刪除設定 '{key}' 資料庫錯誤: {e}")
            raise
        except Exception as e:
            session.rollback()
            logger.critical(f"[設定] 從資料庫刪除設定 '{key}' 未預期錯誤: {e}", exc_info=True)
            raise
