"""應用程式設定服務，管理鍵值對設定與 Keyring 整合。"""

from collections.abc import Generator, Sequence
from contextlib import contextmanager
import logging

import keyring
from keyring.backends.fail import Keyring as MissingCredentialStore
from keyring.errors import KeyringError, NoKeyringError
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from db.database import SessionLocal
from db.models import AppSetting, AppSettingKey

logger = logging.getLogger(__name__)

SERVICE_NAME = "starscope"


class TokenUnreadableError(RuntimeError):
    """存放 GitHub token 的鑰匙圈讀不到（被鎖住、沒有允許存取，或讀取出錯）：分不出有沒有 token。
    資料庫裡沒有 token，或只有 Keyring 之前的舊版留下、這次又搬不進鑰匙圈的 token 時丟出。
    沒有可用的密碼儲存（或 sidecar 啟動時偵測不到）時不算讀不到（見 get_setting）。"""


class TokenDeleteError(RuntimeError):
    """鑰匙圈裡的 GitHub token 刪不掉（被拒絕、被鎖住），或刪除失敗之後讀不到鑰匙圈、確認不了還在不在。
    不能當成刪掉了：token 還在的話，之後讀得到時 app 又會用它。"""


class TokenStoreMissingError(RuntimeError):
    """這台電腦沒有可用的密碼儲存（或 sidecar 啟動時偵測不到）：新的 GitHub token 沒有地方存。"""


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
        TokenUnreadableError: GITHUB_TOKEN 在 Keyring 讀不到，DB 裡沒有、或有舊版留下的 token 卻搬不進 Keyring
        RuntimeError: Keyring 不算讀不到（裡面沒有 GITHUB_TOKEN，或沒有可用的密碼儲存），
            而 DB 裡舊版留下的 token 搬不進 Keyring
    """
    keyring_failure: Exception | None = None
    # GITHUB_TOKEN 使用 Keyring 特殊處理
    if _is_token_key(key):
        try:
            token = keyring.get_password(SERVICE_NAME, key)
            if token:
                return token
        except NoKeyringError:
            # keyring 找不到能用的 backend，選到的 fail backend 每個操作都丟這個：這台電腦沒有可用的密碼儲存，或 sidecar
            # 啟動時偵測不到（例如 Linux 的 Secret Service 還沒起來；keyring 偵測一次就固定，之後不再偵測）。
            # 整個 process 都當成沒有 token，不當成讀不到。鑰匙圈鎖著、拒絕存取時 backend 丟的是別的 KeyringError
            logger.debug(f"[設定] 沒有可用的密碼儲存，{key} 當成沒有")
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
                if keyring_failure is not None:
                    # 一開始就讀不到 Keyring：跟資料庫沒有 token 時一樣是讀不到。丟一般的錯誤的話，
                    # resolve_github_token 把它當成沒有 token
                    raise TokenUnreadableError(f"Keyring 讀不到 {key}，資料庫裡的也搬不進去: {e}") from e
                raise RuntimeError(f"Token 遷移失敗: {e}") from e
            except Exception as e:
                session.rollback()
                logger.critical(f"[設定] Token 遷移未預期錯誤: {e}", exc_info=True)
                if keyring_failure is not None:
                    raise TokenUnreadableError(f"Keyring 讀不到 {key}，資料庫裡的也搬不進去: {e}") from e
                raise RuntimeError(f"Token 遷移未預期錯誤: {e}") from e

        if not value and keyring_failure is not None:
            # 遷移過的 token 只在 Keyring 裡：讀不到時回 None 的話，會被當成沒連結 GitHub
            raise TokenUnreadableError(f"Keyring 讀不到 {key}") from keyring_failure
        return value


def ensure_token_can_be_stored() -> None:
    """
    確認有密碼儲存可以放 GitHub token。跟 GitHub 要授權之前先問：授權完才發現存不起來的話，token 只能丟掉
    （不退成存進資料庫，那是明文），GitHub 上卻留著使用者剛給的授權。

    只看 keyring 選到的 backend，不讀也不寫：鑰匙圈鎖著時一碰就可能跳出授權視窗。所以鎖著、拒絕存取
    這裡看不出來，要到真的存的時候才知道。

    Raises:
        TokenStoreMissingError: keyring 找不到能用的 backend（main.py 回 503）
    """
    if isinstance(keyring.get_keyring(), MissingCredentialStore):
        raise TokenStoreMissingError("keyring 沒有可用的 backend")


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

    Raises:
        TokenDeleteError: GITHUB_TOKEN 在 Keyring 裡刪不掉，或確認不了刪掉了沒有。這時 DB 裡的不刪
    """
    deleted = False

    # 若為 token 則從 Keyring 刪除
    if _is_token_key(key):
        try:
            keyring.delete_password(SERVICE_NAME, key)
            deleted = True
            logger.info(f"[設定] 設定 '{key}' 已從 Keyring 刪除")
        except NoKeyringError:
            # 沒有可用的密碼儲存，或 sidecar 啟動時偵測不到（見 get_setting）：整個 process 都當成沒有 token，也就沒有
            # 要刪的。偵測不到的那種，之前存的 token 其實還在密碼儲存裡，這裡刪不到；之後啟動時偵測得到就又讀得到
            pass
        except Exception as e:
            # 刪除失敗不等於本來就沒有：keyring 的 macOS backend 把找不到、拒絕存取、鑰匙圈鎖著都包成
            # PasswordDeleteError，其他 backend 鎖著時丟別的錯誤。再讀一次才分得出來
            _confirm_token_gone(key, e)

    # 從 DB 刪除
    db_deleted = delete_setting_from_db(key, db)
    return deleted or db_deleted


def _confirm_token_gone(key: str, delete_error: Exception) -> None:
    """Keyring 刪除失敗之後再讀一次：讀到沒有（本來就沒有，或其實已經刪掉）才算數，讀到值或讀不到都丟 TokenDeleteError。
    讀的時候系統可能再跳一次授權視窗。空字串跟 get_setting 一樣當成沒有"""
    try:
        remaining = keyring.get_password(SERVICE_NAME, key)
    except Exception as e:
        logger.warning(f"[設定] 刪除 {key} 失敗（{delete_error!r}），再讀 Keyring 也失敗: {e!r}")
        raise TokenDeleteError(f"Keyring 刪除 {key} 失敗，也確認不了還在不在") from e
    if remaining:
        logger.warning(f"[設定] Keyring 裡的 {key} 刪不掉: {delete_error!r}")
        raise TokenDeleteError(f"Keyring 裡的 {key} 刪不掉") from delete_error


def delete_setting_from_db(key: str, db: Session | None = None) -> bool:
    """只刪資料庫裡的這個 key，不碰 Keyring；回傳有沒有刪到。"""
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
