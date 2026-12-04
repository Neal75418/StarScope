"""匯出的日誌與診斷畫面把家目錄換成 ~：使用者會把它們貼給別人看，家目錄路徑帶著帳號名稱。"""

import builtins
import os
from typing import IO, Any

import pytest

import routers.app_settings as app_settings
import services.log_export as log_export
from utils.home_path import mask_home_dir

HOME = "/home/someone"

LOG_LINES = [
    "2026-12-02 10:00:00 | INFO     | starscope.backup | [備份] 備份建立成功: /home/someone/.starscope/backups/starscope_20261202.db (1024 bytes)\n",
    '  File "/home/someone/proj/sidecar/services/backup.py", line 71, in create_backup\n',
    "2026-12-02 10:00:01 | INFO     | starscope.x | 別的帳號 /home/someone2/data\n",
]


def _set_home(monkeypatch, home: str) -> None:
    # posixpath.expanduser 看 HOME、ntpath 看 USERPROFILE
    monkeypatch.setenv("HOME", home)
    monkeypatch.setenv("USERPROFILE", home)


class TestExportedLogs:
    def _logs(self, client, monkeypatch, tmp_path) -> str:
        _set_home(monkeypatch, HOME)
        monkeypatch.setattr(app_settings, "get_app_data_dir", lambda: tmp_path)
        (tmp_path / "starscope.log").write_text("".join(LOG_LINES), encoding="utf-8")
        body = client.get("/api/settings/logs").json()["data"]
        assert body["success"] is True
        logs: str = body["logs"]
        return logs

    def test_home_dir_becomes_tilde(self, client, monkeypatch, tmp_path):
        logs = self._logs(client, monkeypatch, tmp_path)
        assert "~/.starscope/backups/starscope_20261202.db" in logs
        assert 'File "~/proj/sidecar/services/backup.py"' in logs
        assert "/home/someone/" not in logs

    def test_another_dir_starting_with_the_same_name_is_left_alone(self, client, monkeypatch, tmp_path):
        logs = self._logs(client, monkeypatch, tmp_path)
        assert "/home/someone2/data" in logs

    def test_read_as_utf_8_whatever_the_platform_default(self, client, monkeypatch, tmp_path):
        # log 用 UTF-8 寫（logging_config 的 RotatingFileHandler）；用文字模式讀又沒指定編碼就用平台預設，
        # Windows 上是 ANSI 字碼頁，中文全變亂碼。這裡把文字模式下沒指定編碼的 open 當成 cp1252。
        # 攔的是 log_export 模組裡 open 這個名稱：改用別的方式讀檔（例如 Path.read_text）時要跟著改這裡，不然會空過
        real_open = builtins.open

        def open_with_windows_default(file: str, mode: str = "r", encoding: str | None = None,
                                      errors: str | None = None) -> IO[Any]:
            if "b" in mode:
                return real_open(file, mode)
            return real_open(file, mode, encoding=encoding or "cp1252", errors=errors)

        monkeypatch.setattr(log_export, "open", open_with_windows_default, raising=False)
        logs = self._logs(client, monkeypatch, tmp_path)
        assert "[備份] 備份建立成功" in logs


class TestDiagnosticsDbPath:
    def _db_path(self, client, monkeypatch, home: str) -> str:
        _set_home(monkeypatch, home)
        monkeypatch.setattr(app_settings, "DATABASE_URL", "sqlite:////home/someone/.starscope/starscope.db")
        db_path: str = client.get("/api/settings/diagnostics").json()["data"]["db_path"]
        return db_path

    def test_home_dir_becomes_tilde(self, client, monkeypatch):
        assert self._db_path(client, monkeypatch, HOME) == "~/.starscope/starscope.db"

    def test_home_that_is_only_a_prefix_of_the_dir_name_is_left_alone(self, client, monkeypatch):
        # 家目錄 /home/some 不是 /home/someone 的上層：換掉的話會顯示成 ~one/...
        assert self._db_path(client, monkeypatch, "/home/some") == "/home/someone/.starscope/starscope.db"


class TestMaskHomeDir:
    def _home(self, monkeypatch, home: str) -> None:
        monkeypatch.setattr(os.path, "expanduser", lambda path: home if path == "~" else path)

    def test_windows_home_with_backslashes(self, monkeypatch):
        self._home(monkeypatch, "C:\\Users\\someone")
        assert mask_home_dir("C:\\Users\\someone\\.starscope\\starscope.db") == "~\\.starscope\\starscope.db"

    def test_home_given_with_a_trailing_separator(self, monkeypatch):
        self._home(monkeypatch, "C:\\Users\\someone\\")
        assert mask_home_dir("C:\\Users\\someone\\.starscope") == "~\\.starscope"

    def test_windows_paths_in_exception_messages(self, monkeypatch):
        # OSError 的訊息用 repr 印檔名，反斜線變成兩個；replace 失敗時帶兩個檔名
        self._home(monkeypatch, "C:\\Users\\someone")
        error = PermissionError(13, "Permission denied", "C:\\Users\\someone\\.starscope\\a.partial", None,
                                "C:\\Users\\someone\\.starscope\\a.db")
        masked = mask_home_dir(f"[備份] 建立失敗: {error}")
        assert "someone" not in masked
        assert masked.count("'~\\\\.starscope\\\\") == 2

    @pytest.mark.parametrize("home", ["/", "C:\\", "~", ""], ids=["posix-root", "windows-root", "unresolved", "empty"])
    def test_left_alone_when_home_is_a_root_or_unknown(self, monkeypatch, home):
        self._home(monkeypatch, home)
        text = "/Users/someone/.starscope/x C:\\Users\\someone\\x ~/x"
        assert mask_home_dir(text) == text
