"""services/backup.py（BackupService 與 backup_database）的測試。"""

import os
import sqlite3
import time
from pathlib import Path
from unittest.mock import patch

import pytest

from services.backup import BackupService, backup_database, find_latest_backup


@pytest.fixture
def temp_db(tmp_path):
    """建立一個真實 SQLite DB 用於測試（sqlite3.backup() 需要有效的 SQLite 檔案）。"""
    db_file = tmp_path / "test.db"
    conn = sqlite3.connect(str(db_file))
    conn.execute("CREATE TABLE test (id INTEGER PRIMARY KEY, value TEXT)")
    conn.execute("INSERT INTO test VALUES (1, 'hello')")
    conn.commit()
    conn.close()
    return db_file


@pytest.fixture
def backup_dir(tmp_path):
    """備份目錄。"""
    d = tmp_path / "backups"
    d.mkdir()
    return d


@pytest.fixture
def service(temp_db, backup_dir):
    """建立 BackupService 實例。"""
    return BackupService(str(temp_db), str(backup_dir))


# ── 失敗的備份 ─────────────────────────────────────────────


class TestFailedBackupsLeaveNothingBehind:
    """失敗的備份不能留下會被當成備份的檔案：find_latest_backup 只看檔名，留著的半成品會讓
    collector 24 小時內不補跑、診斷頁也說有備份——而同目錄的備份是本機資料唯一的保護。"""

    def test_a_backup_that_fails_midway_returns_none_and_leaves_no_file(self, service, temp_db, backup_dir):
        """sqlite3.Error（磁碟滿、I/O 錯誤）不是 OSError：沒接住的話會往外拋，把整輪 collector 變成 FAILED。"""
        real_connect = sqlite3.connect

        class _FailsHalfway:
            def backup(self, target):
                target.execute("CREATE TABLE half_written (x)")
                target.commit()
                raise sqlite3.OperationalError("disk I/O error")

            def close(self):
                pass

        def connect(path, *args, **kwargs):
            if str(path) == str(temp_db):
                return _FailsHalfway()
            return real_connect(path, *args, **kwargs)

        with patch("services.backup.sqlite3.connect", side_effect=connect):
            result = service.create_backup()

        assert result is None
        assert list(Path(backup_dir).iterdir()) == []

    def test_an_empty_backup_is_rejected_and_removed(self, service, temp_db, backup_dir):
        """備份跑完卻是空檔（驗證失敗）：同樣不能留下會被找到的檔案。"""
        real_connect = sqlite3.connect

        class _WritesNothing:
            def backup(self, target):
                # 只留下一個 0 byte 的目標檔
                Path(target.execute("PRAGMA database_list").fetchone()[2]).touch()

            def close(self):
                pass

        def connect(path, *args, **kwargs):
            if str(path) == str(temp_db):
                return _WritesNothing()
            return real_connect(path, *args, **kwargs)

        with patch("services.backup.sqlite3.connect", side_effect=connect):
            result = service.create_backup()

        assert result is None
        assert list(Path(backup_dir).iterdir()) == []

    def test_a_backup_cut_off_before_it_finished_is_never_counted(self, service, temp_db, backup_dir):
        """行程在備份寫完、還沒定案前被砍掉（關機、kill）：留下的檔案不能被認成最新備份。"""
        with patch.object(Path, "replace", side_effect=KeyboardInterrupt), \
             pytest.raises(KeyboardInterrupt):
            service.create_backup()

        assert find_latest_backup(str(temp_db), str(backup_dir)) is None

    def test_leftovers_of_cut_off_backups_are_cleaned_up_like_old_backups(self, service, backup_dir):
        """中途被砍留下的檔案不算備份，也就不會被當成過期備份清掉：不另外處理的話會一直累積。"""
        import os

        with patch.object(Path, "replace", side_effect=KeyboardInterrupt), \
             pytest.raises(KeyboardInterrupt):
            service.create_backup()
        leftovers = list(Path(backup_dir).iterdir())
        assert len(leftovers) == 1
        # 寫入途中被砍時，SQLite 的 rollback journal 也會留在旁邊
        journal = leftovers[0].with_name(leftovers[0].name + "-journal")
        journal.write_bytes(b"\0" * 512)
        month_ago = time.time() - 86400 * 30
        for leftover in (leftovers[0], journal):
            os.utime(leftover, (month_ago, month_ago))

        service.cleanup_old_backups(retention_days=7)

        assert list(Path(backup_dir).iterdir()) == []


# ── BackupService.__init__ ────────────────────────────────


class TestBackupServiceInit:
    def test_raises_on_missing_db(self, tmp_path):
        """DB 檔案不存在時應拋出 FileNotFoundError。"""
        with pytest.raises(FileNotFoundError):
            BackupService(str(tmp_path / "nonexistent.db"))

    def test_creates_default_backup_dir(self, temp_db):
        """未指定 backup_dir 時應在 DB 同目錄下建立 backups/。"""
        svc = BackupService(str(temp_db))
        assert svc.backup_dir == temp_db.parent / "backups"
        assert svc.backup_dir.exists()

    def test_uses_custom_backup_dir(self, temp_db, backup_dir):
        """指定 backup_dir 時應使用該目錄。"""
        svc = BackupService(str(temp_db), str(backup_dir))
        assert svc.backup_dir == backup_dir


# ── create_backup ─────────────────────────────────────────


class TestCreateBackup:
    def test_creates_backup_file(self, service, backup_dir):
        """應建立備份檔案並回傳路徑。"""
        result = service.create_backup()

        assert result is not None
        assert result.exists()
        assert result.parent == backup_dir
        assert result.name.startswith("test_")
        assert result.name.endswith(".db")

    def test_backup_content_matches(self, service, temp_db):
        """備份內容應與原始 DB 一致（透過 sqlite3 查詢驗證）。"""
        result = service.create_backup()

        conn = sqlite3.connect(str(result))
        rows = conn.execute("SELECT id, value FROM test").fetchall()
        conn.close()
        assert rows == [(1, "hello")]

    def test_backup_is_isolated_from_subsequent_writes(self, service, temp_db):
        """備份應為時間點快照，後續寫入不應影響備份內容。"""
        result = service.create_backup()

        conn_src = sqlite3.connect(str(temp_db))
        conn_src.execute("INSERT INTO test VALUES (2, 'world')")
        conn_src.commit()
        conn_src.close()

        # 備份裡不能有那一列新資料
        conn_bak = sqlite3.connect(str(result))
        rows = conn_bak.execute("SELECT id, value FROM test").fetchall()
        conn_bak.close()
        assert rows == [(1, "hello")]

    def test_multiple_backups_unique_names(self, service):
        """多次備份應產生不同檔案名稱。"""
        from unittest.mock import patch
        from datetime import datetime, timezone

        t1 = datetime(2024, 1, 1, 12, 0, 0, tzinfo=timezone.utc)
        t2 = datetime(2024, 1, 1, 12, 0, 1, tzinfo=timezone.utc)

        with patch('services.backup.datetime') as mock_dt:
            mock_dt.now.side_effect = [t1, t2]
            b1 = service.create_backup()
            b2 = service.create_backup()

        assert b1 != b2
        assert b1 is not None
        assert b2 is not None
        assert b1.exists()
        assert b2.exists()


# ── cleanup_old_backups ───────────────────────────────────


class TestCleanupOldBackups:
    def test_removes_old_backups(self, service, backup_dir, temp_db):
        """應刪除超過保留天數的備份。"""
        # 建立一個「舊」備份（修改 mtime）
        old_backup = backup_dir / "test_20200101_000000.db"
        old_backup.write_text("old-backup")
        old_time = time.time() - 86400 * 30  # 30 天前
        os.utime(old_backup, (old_time, old_time))

        # 建立一個「新」備份
        new_backup = service.create_backup()

        deleted = service.cleanup_old_backups(retention_days=7)

        assert deleted == 1
        assert not old_backup.exists()
        assert new_backup is not None
        assert new_backup.exists()

    def test_keeps_recent_backups(self, service):
        """不應刪除保留期限內的備份。"""
        service.create_backup()

        deleted = service.cleanup_old_backups(retention_days=7)

        assert deleted == 0

    def test_returns_zero_on_empty_dir(self, service):
        """空目錄時應回傳 0。"""
        deleted = service.cleanup_old_backups()
        assert deleted == 0


# ── backup_database 便利函式 ──────────────────────────────


class TestBackupDatabase:
    @staticmethod
    def _aged_backup(temp_db: Path, days_old: int) -> Path:
        """預設的備份目錄裡放一個 N 天前的備份（清理看的是檔案的修改時間）。"""
        backup = temp_db.parent / "backups" / f"{temp_db.stem}_2020010{days_old}_000000.db"
        backup.parent.mkdir(exist_ok=True)
        backup.write_text("old-backup")
        modified = time.time() - 86400 * days_old
        os.utime(backup, (modified, modified))
        return backup

    def test_creates_and_cleans(self, temp_db):
        """建立備份，再刪掉超過保留天數的。看的是傳進來的天數：5 天前那個照預設的 7 天會留著。"""
        expired = self._aged_backup(temp_db, days_old=5)
        recent = self._aged_backup(temp_db, days_old=2)

        result = backup_database(str(temp_db), retention_days=3)

        assert result is not None
        assert result.exists()
        assert not expired.exists()
        assert recent.exists()

    def test_a_failed_backup_keeps_the_old_ones(self, temp_db):
        """這次備份失敗就不清舊的：照清的話，連著失敗幾天之後一個備份都不剩。"""
        expired = self._aged_backup(temp_db, days_old=5)

        with patch.object(BackupService, "create_backup", return_value=None):
            result = backup_database(str(temp_db), retention_days=3)

        assert result is None
        assert expired.exists()

    def test_raises_on_missing_db(self, tmp_path):
        """DB 不存在時應拋出例外。"""
        with pytest.raises(FileNotFoundError):
            backup_database(str(tmp_path / "missing.db"))


class TestFindLatestBackup:
    """
    診斷頁的「最近備份」要看檔案系統，不是記憶體旗標。

    _scheduler_health["last_backup"] 是記憶體狀態、重啟就歸零；
    而備份是每天凌晨兩點的 cron。實測：02:00 成功備份了
    （starscope_20260822_180000.db 就在目錄裡），但之後重開過 App 的話，
    讀記憶體旗標的畫面顯示「—」——告訴使用者沒有備份，實際上有一個 12 小時前的。
    """

    @staticmethod
    def _make(tmp_path, *names):
        db = tmp_path / "starscope.db"
        db.write_bytes(b"x")
        backups = tmp_path / "backups"
        backups.mkdir()
        for n in names:
            (backups / n).write_bytes(b"x")
        return str(db)

    def test_returns_newest_of_several(self, tmp_path):
        from datetime import datetime, timezone
        from services.backup import find_latest_backup

        db = self._make(tmp_path,
                        "starscope_20260821_180000.db",
                        "starscope_20260822_180000.db",
                        "starscope_20260820_180000.db")

        assert find_latest_backup(db) == datetime(2026, 8, 22, 18, 0, tzinfo=timezone.utc)

    def test_no_backups_returns_none(self, tmp_path):
        from services.backup import find_latest_backup

        assert find_latest_backup(self._make(tmp_path)) is None

    def test_missing_directory_returns_none(self, tmp_path):
        from services.backup import find_latest_backup

        db = tmp_path / "starscope.db"
        db.write_bytes(b"x")

        assert find_latest_backup(str(db)) is None

    def test_ignores_files_that_are_not_app_backups(self, tmp_path):
        """使用者自己丟進去的東西不算——那不是這個 App 產生的備份。"""
        from services.backup import find_latest_backup

        db = self._make(tmp_path,
                        "starscope_20260821_180000.db",
                        "starscope_manual_copy.db",
                        "something_20991231_235959.db")
        result = find_latest_backup(db)

        from datetime import datetime, timezone
        assert result == datetime(2026, 8, 21, 18, 0, tzinfo=timezone.utc), (
            "撿到了不是 create_backup 產生的檔案"
        )

    def test_ignores_directories(self, tmp_path):
        """名字剛好符合備份檔名格式的目錄，不算備份。"""
        from services.backup import find_latest_backup

        db = self._make(tmp_path, "starscope_20260821_180000.db")
        (tmp_path / "backups" / "starscope_20991231_235959.db").mkdir()

        from datetime import datetime, timezone
        assert find_latest_backup(db) == datetime(2026, 8, 21, 18, 0, tzinfo=timezone.utc)

    def test_time_comes_from_filename_not_mtime(self, tmp_path):
        """
        mtime 會被複製／同步工具改掉，檔名是備份當下寫死的。
        """
        import os
        from datetime import datetime, timezone
        from services.backup import find_latest_backup

        db = self._make(tmp_path, "starscope_20260821_180000.db")
        # 把 mtime 改成很久以後——若讀 mtime，結果會跟著跑掉
        future = datetime(2030, 1, 1, tzinfo=timezone.utc).timestamp()
        os.utime(tmp_path / "backups" / "starscope_20260821_180000.db", (future, future))

        assert find_latest_backup(db) == datetime(2026, 8, 21, 18, 0, tzinfo=timezone.utc)


class TestWriteReadRoundTrip:
    """create_backup 寫出來的檔案，find_latest_backup 必須找得到。

    TestFindLatestBackup 的檔名是手工拼的（例如 starscope_20260822_180000.db），只驗讀取端：寫入端的格式改了，
    它們照樣過（實測：只把 create_backup 的 strftime 換成 "%Y-%m-%d_%H-%M-%S"，本檔只有這個 class 的兩條紅），
    診斷頁卻會在有備份時顯示沒有備份。
    """

    def test_a_freshly_created_backup_is_found(self, service, temp_db, backup_dir):
        created = service.create_backup()
        assert created is not None
        assert created.exists()

        from services.backup import find_latest_backup

        found = find_latest_backup(str(temp_db), str(backup_dir))
        assert found is not None, "剛寫出來的備份必須找得到——找不到就是兩端格式不一致"

        # 檔名解析出的時間要對得上檔案本身，不能只是「有回傳東西」
        from datetime import datetime, timezone
        from services.backup import BACKUP_TIMESTAMP_FORMAT

        stamp = created.stem[len(temp_db.stem) + 1:]
        expected = datetime.strptime(stamp, BACKUP_TIMESTAMP_FORMAT).replace(tzinfo=timezone.utc)
        assert found == expected

    def test_the_newest_of_several_real_backups_wins(self, service, temp_db, backup_dir):
        """連續建立多份，回傳的必須是最後那份。

        create_backup 的時間戳精度到秒，連做兩次可能同名，所以中間等 1 秒多。
        """
        import time

        first = service.create_backup()
        time.sleep(1.05)
        second = service.create_backup()
        assert first is not None
        assert second is not None
        assert first != second

        from services.backup import find_latest_backup
        from datetime import datetime, timezone
        from services.backup import BACKUP_TIMESTAMP_FORMAT

        stamp = second.stem[len(temp_db.stem) + 1:]
        expected = datetime.strptime(stamp, BACKUP_TIMESTAMP_FORMAT).replace(tzinfo=timezone.utc)
        assert find_latest_backup(str(temp_db), str(backup_dir)) == expected
