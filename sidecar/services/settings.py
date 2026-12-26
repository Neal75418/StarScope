"""應用程式設定服務，管理鍵值對設定與 Keyring 整合。"""

from collections.abc import Generator, Sequence
from contextlib import contextmanager
import logging

import keyring
from keyring.backends.fail import Keyring as MissingCredentialStore
from keyring.errors import KeyringError, NoKeyringError
from sqlalchemy import Connection, insert, text
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from db.database import SessionLocal
from db.models import AppSetting, AppSettingKey

logger = logging.getLogger(__name__)

SERVICE_NAME = "starscope"


class TokenUnreadableError(RuntimeError):
    """存放 GitHub token 的鑰匙圈讀不到（被鎖住、沒有允許存取，或讀取出錯）：分不出有沒有 token。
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


@contextmanager
def _not_waiting_for_locks(connection: Session | Connection) -> Generator[None, None, None]:
    """區塊內這條連線碰到鎖就放棄，不等（連線設定最多等 30 秒，見 create_app_engine）。

    等多久是連線的設定，離開時設回去：連線被重用的話（正式的 engine 用完就關，測試的會重用），之後的寫入照常等鎖。
    """
    lock_wait_ms = connection.execute(text("PRAGMA busy_timeout")).scalar_one()
    connection.execute(text("PRAGMA busy_timeout = 0"))
    try:
        yield
    finally:
        connection.execute(text(f"PRAGMA busy_timeout = {int(lock_wait_ms)}"))


def _is_token_key(key: str) -> bool:
    """檢查 key 是否為敏感 token。"""
    return key == AppSettingKey.GITHUB_TOKEN


def get_setting(key: str, db: Session | None = None) -> str | None:
    """
    依 key 取得設定值。
    GITHUB_TOKEN 優先從 Keyring 取得，Keyring 裡沒有才從 DB 取得（若找到則自動遷移）。
    Keyring 有的時候不是純讀取：資料庫裡要是還留著一份，會刪掉（見 _drop_token_left_in_db）。

    Raises:
        TokenUnreadableError: GITHUB_TOKEN 在 Keyring 讀不到，不論 DB 裡有沒有
        RuntimeError: Keyring 不算讀不到（裡面沒有 GITHUB_TOKEN，或沒有可用的密碼儲存），
            而 DB 裡舊版留下的 token 存不進 Keyring（見 _move_token_to_keyring）
    """
    # GITHUB_TOKEN 使用 Keyring 特殊處理
    if _is_token_key(key):
        try:
            token = keyring.get_password(SERVICE_NAME, key)
            if token:
                _drop_token_left_in_db(key)
                return token
        except NoKeyringError:
            # keyring 找不到能用的 backend，選到的 fail backend 每個操作都丟這個：這台電腦沒有可用的密碼儲存，或 sidecar
            # 啟動時偵測不到（例如 Linux 的 Secret Service 還沒起來；keyring 偵測一次就固定，之後不再偵測）。
            # 整個 process 都當成沒有 token，不當成讀不到。鑰匙圈鎖著、拒絕存取時 backend 丟的是別的 KeyringError
            logger.debug(f"[設定] 沒有可用的密碼儲存，{key} 當成沒有")
        # 讀不到不等於沒有，不往下看資料庫：那裡只可能有舊版留下的，Keyring 裡可能是之後重新連結的，搬進去會蓋掉它。
        # 也不能回 None：會被當成沒連結 GitHub
        except KeyringError as e:
            logger.warning(f"[設定] 存取 keyring 失敗 ({key}): {e}")
            raise TokenUnreadableError(f"Keyring 讀不到 {key}") from e
        except Exception as e:
            logger.critical(f"[設定] 存取 keyring 未預期錯誤 ({key}): {e}", exc_info=True)
            raise TokenUnreadableError(f"Keyring 讀不到 {key}") from e

    # 回退至 DB（或非 token 設定）
    with _ensure_db(db) as session:
        setting = session.query(AppSetting).filter(AppSetting.key == key).first()
        # noinspection PyTypeChecker
        value: str | None = setting.value if setting else None

    # Keyring 裡沒有、DB 裡有：舊版留下的，搬過去
    if value and _is_token_key(key):
        _move_token_to_keyring(key, value)
    return value


def _store_token_in_keyring(key: str, token: str) -> bool:
    """把 token 存進 Keyring，再讀一次確認；回傳確認了沒有。
    存的時候沒有出錯、只是讀不回來（例如剛好鎖上）時回 False，不算失敗：token 多半已經在 Keyring 裡，當成失敗的話
    剛好在這時讀它的 GitHub service 會一直當成沒有 token，設定卡之後讀得到卻說已連結。

    Raises:
        ValueError: 讀回來的不是這個 token
        其他例外：存不進去，keyring 丟的（例如 KeyringError）
    """
    keyring.set_password(SERVICE_NAME, key, token)
    try:
        stored_value = keyring.get_password(SERVICE_NAME, key)
    except Exception as e:
        logger.warning(f"[設定] {key} 存進 Keyring 之後讀不回來確認: {type(e).__name__}: {e}")
        return False
    if stored_value != token:
        raise ValueError("Keyring 驗證失敗：儲存的值與原始值不一致")
    return True


def _move_token_to_keyring(key: str, token: str) -> None:
    """把舊版存在資料庫的 token 搬進 Keyring。存進去就算搬成：資料庫那一份刪不掉時留著，下次讀取時再刪。
    沒辦法確認存進去了沒有時也先留著：下次讀取時 Keyring 有就刪掉，沒有就再搬一次。

    Raises:
        RuntimeError: 存不進 Keyring，或讀回來的不是這個 token。資料庫那一份不動
    """
    try:
        confirmed = _store_token_in_keyring(key, token)
    except Exception as e:
        logger.exception(f"[設定] Token 遷移失敗: {e}")
        raise RuntimeError(f"Token 遷移失敗: {e}") from e
    if confirmed:
        logger.info(f"[設定] Token {key} 成功遷移至 Keyring")
        _drop_token_left_in_db(key)


def _drop_token_left_in_db(key: str) -> None:
    """token 存進 Keyring 之後、與每次讀到 Keyring 的 token 時呼叫：資料庫裡還留著一份的話（Keyring 之前的舊版存的明文）刪掉。

    存進去之後那一次可能刪不掉（例如資料庫鎖著），之後的 get_setting 讀到 Keyring 的就回傳、不再走到搬移那段，
    所以每次讀到都看一次。沒有那一列時只查一次、不寫。
    留著的不一定是同一個 token（重新連結過），不比對值。
    用自己開的 session，不用呼叫端給 get_setting 的那個：這裡的 commit、rollback 不該動到呼叫端還沒 commit 的寫入。
    查不了、刪不掉只記 warning、不往上丟：token 已經存好或讀到了，下一次讀再試。
    列刪掉之後內容還在資料庫檔案裡，要等 scrub_deleted_token_from_db_file 重整。
    """
    try:
        with _ensure_db(None) as session:
            # 只查 key：用不到留著的那個值，不把它讀進來
            if session.query(AppSetting.key).filter(AppSetting.key == key).first() is None:
                return
            # 這是順手做的：資料庫被別的連線鎖著就放棄，不讓讀 token 的人等
            with _not_waiting_for_locks(session):
                session.query(AppSetting).filter(AppSetting.key == key).delete(synchronize_session=False)
            session.commit()
            logger.info(f"[設定] Keyring 已經有 {key}，資料庫裡留著的那一份已刪除")
    except Exception as e:
        # 只記例外的型別與訊息：這裡的 SQL 沒有帶值的參數，engine 也不把參數寫進錯誤字串（hide_parameters）
        logger.warning(f"[設定] 資料庫裡留著的 {key} 刪不掉，下一次讀取時再試: {type(e).__name__}: {e}")


def scrub_deleted_token_from_db_file() -> None:
    """把以前刪掉的 token 還留在資料庫檔案裡的內容清掉：整個檔案重整一次（VACUUM）。做過就記在 app_settings，不再做。

    SQLite 刪掉一列時不抹內容，app_settings 長過一頁時原本那一頁還留著一份舊的副本：token 那一列刪掉之後
    （搬進 Keyring 時、_drop_token_left_in_db 補刪時），明文還在檔案裡，每天的備份也帶著。VACUUM 照現有的列重寫整個檔案。
    token 那一列還在時不做、也不記：重整不會刪列，做了明文照樣在，等它被搬走或補刪之後再做。
    現在的版本不把 token 寫進資料庫，做一次就夠。
    不等鎖：別的行程（背景收集器）正在寫，或讀到一半時，這次不算做過。沒做完只記 warning、不往上丟，下次呼叫再試。
    """
    try:
        with _ensure_db(None) as session:
            if session.query(AppSetting.key).filter(
                AppSetting.key.in_([AppSettingKey.GITHUB_TOKEN, AppSettingKey.PLAINTEXT_TOKEN_SCRUBBED])
            ).first() is not None:
                return
            engine = session.connection().engine
        # VACUUM 不能在交易裡跑
        with engine.connect().execution_options(isolation_level="AUTOCOMMIT") as connection, \
                _not_waiting_for_locks(connection):
            connection.execute(text("VACUUM"))
            # 重整完的內容先寫進 WAL，主檔裡舊的頁面要等 checkpoint 才被蓋掉；別的連線開著時，這條連線關掉不會 checkpoint。
            # 用 TRUNCATE：FULL、RESTART 做完不清空 WAL，刪掉那一列時寫進去的舊內容可能還在裡面。
            # 別的連線讀到一半時 checkpoint 做不完，不丟例外，只在結果的第一欄回 1
            if connection.execute(text("PRAGMA wal_checkpoint(TRUNCATE)")).scalar_one() != 0:
                raise RuntimeError("別的連線正在用資料庫，重整完的內容還沒全部寫回主檔")
            # 用這條連線寫，不用 set_setting：它自己開連線，會等鎖
            connection.execute(insert(AppSetting).values(key=AppSettingKey.PLAINTEXT_TOKEN_SCRUBBED, value="1"))
        logger.info("[設定] 資料庫檔已重整：以前刪掉的 token 不會還留在檔案裡")
    except Exception as e:
        logger.warning(f"[設定] 資料庫檔重整沒有做完，下次啟動再試: {type(e).__name__}: {e}")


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
    GITHUB_TOKEN 儲存至 Keyring，並刪掉 DB 裡舊版留下的那一份（用自己開的 session，不用 db）。存進 Keyring 就算存好：
    讀不回來確認、或 DB 那一份刪不掉時只記 warning。
    """
    # GITHUB_TOKEN 使用 Keyring 特殊處理
    if _is_token_key(key):
        try:
            _store_token_in_keyring(key, value)
        except (KeyringError, ValueError) as e:
            logger.exception(f"[設定] 儲存 {key} 至 keyring 失敗: {e}")
            raise
        except Exception as e:
            logger.critical(f"[設定] 儲存 {key} 至 keyring 未預期錯誤: {e}", exc_info=True)
            raise
        logger.debug(f"[設定] 敏感設定 '{key}' 已成功儲存至安全儲存")
        # 沒辦法確認存進去了沒有時也刪：DB 那一份已經被新的換掉，留著的話，萬一 Keyring 裡沒有存成，下次讀取會把它搬進去用
        _drop_token_left_in_db(key)
        return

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
    GITHUB_TOKEN 先刪 DB 裡舊版留下的那一份，再刪 Keyring 裡的。反過來的話，Keyring 的刪掉了、DB 的刪不掉時，之後讀
    token 會把 DB 那一份搬回 Keyring 用（見 get_setting），它可能是別的帳號的。

    Raises:
        TokenDeleteError: GITHUB_TOKEN 在 Keyring 裡刪不掉，或確認不了刪掉了沒有。DB 裡的已經刪了
        其他例外：從 DB 刪除時出錯（例如資料庫鎖著）。GITHUB_TOKEN 的話 Keyring 還沒動
    """
    deleted = delete_setting_from_db(key, db)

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

    return deleted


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
