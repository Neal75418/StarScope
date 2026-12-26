"""main.py 的啟動：lifespan 的步驟、run_server 的各種模式與父行程看門、.env 什麼時候讀、啟動失敗要進日誌。"""
import logging
import os
import sqlite3
import subprocess
import sys
from contextlib import asynccontextmanager
from pathlib import Path
from unittest.mock import AsyncMock, patch

import pytest
import uvicorn
from fastapi import FastAPI
from keyring.errors import KeyringLocked

from sqlalchemy.orm import sessionmaker
from uvicorn.supervisors.watchfilesreload import FileFilter

from constants import APP_VERSION
from db.database import create_app_engine
from db.models import AppSetting, AppSettingKey, Base
from services.settings import get_setting


def test_record_app_version_writes_current_version(test_db, test_session_local):
    from main import _record_app_version

    with patch("db.database.SessionLocal", test_session_local):
        _record_app_version()

    assert get_setting(AppSettingKey.LAST_OPENED_APP_VERSION, test_db) == APP_VERSION


def test_record_app_version_failure_is_logged_at_warning(test_session_local, caplog):
    """失敗不擋啟動，但執行期 level 是 INFO——記在 DEBUG 等於沒記。這個值是使用者回報
    問題時唯一的升級路徑線索，寫不進去時留下的是錯的舊版號，比沒線索更糟。"""
    from main import _record_app_version

    with patch("db.database.SessionLocal", test_session_local), \
         patch("services.settings.get_setting", side_effect=RuntimeError("database is locked")), \
         caplog.at_level(logging.WARNING, logger="main"):
        _record_app_version()  # 不該拋

    assert any(
        r.levelno == logging.WARNING and "記錄 app 版本失敗" in r.getMessage()
        for r in caplog.records
    ), "失敗要在 WARNING 以上留下痕跡"


def test_github_token_check_runs_after_init_db(test_session_local, inert_lifespan):
    """token 檢查會讀 app_settings；全新安裝時那張表要等 init_db() 才存在。

    檢查若排在 init_db() 之前，每次首次啟動都會記一條「no such table」的 WARNING。
    """
    from fastapi.testclient import TestClient
    from main import app

    order: list[object] = []
    # 排程器與啟動時那一輪由 inert_lifespan 擋下（patch 打在 main 上；只 patch services.scheduler 的話，
    # main 早就被 import 過時 lifespan 用的是真的）
    with patch("main.init_db", side_effect=lambda: order.append("init_db")), \
         patch("db.database.SessionLocal", test_session_local), \
         patch("services.settings.SessionLocal", test_session_local), \
         patch("services.settings.get_setting",
               side_effect=lambda key, *a, **k: order.append(("get_setting", key))):
        with TestClient(app):
            pass

    # 啟動的是 inert_lifespan 的 mock：真的排程器與啟動時那一輪不能在測試裡跑
    inert_lifespan.start_scheduler.assert_called_once()
    token_read = ("get_setting", AppSettingKey.GITHUB_TOKEN)
    assert "init_db" in order, order
    assert token_read in order, order
    assert order.index("init_db") < order.index(token_read), order



@pytest.mark.parametrize(("env_token", "says"), [("  ", "未設定 GitHub token"), ("ghp_env", "GitHub token 已設定")])
def test_startup_says_whether_a_token_is_set(test_session_local, inert_lifespan, monkeypatch, caplog, env_token, says):
    """環境變數只有空白時跟沒設一樣（見 services.github.github_token_from_env），啟動日誌要說沒有設定"""
    from fastapi.testclient import TestClient
    from main import app

    monkeypatch.setenv("GITHUB_TOKEN", env_token)
    with patch("main.init_db"), \
         patch("db.database.SessionLocal", test_session_local), \
         patch("services.settings.SessionLocal", test_session_local), \
         caplog.at_level(logging.INFO, logger="main"):
        with TestClient(app):
            pass

    lines = [r.getMessage() for r in caplog.records if r.name == "main" and "GitHub token" in r.getMessage()]
    assert len(lines) == 1, lines
    assert says in lines[0]


@pytest.mark.parametrize("state", ["row-left", "not-connected", "keyring-locked"])
def test_startup_leaves_no_plaintext_token_in_the_database_file(tmp_path, state):
    """啟動之後，舊版存的明文 token 不在資料庫檔、也不在它的 WAL 裡：
    - row-left：Keyring 已經有 token、資料庫還留著那一列。先讀 token（這時補刪）再重整；順序反過來的話，重整時那一列
      還在，這次啟動不會做
    - not-connected、keyring-locked：列以前就刪掉了，內容還在檔案裡。沒有 token 或讀不到時也要重整
    都在排程器啟動之前做完：排程器與啟動那一輪收集開始寫資料庫之後，重整可能碰到鎖。
    另一條連線一直開著（像背景收集器）：全部的連線都關掉時 SQLite 會自己清掉 WAL，看不出重整有沒有清"""
    from fastapi.testclient import TestClient
    from main import app

    plaintext = "ghp_left_in_the_database"
    db_file = tmp_path / "startup.db"
    engine = create_app_engine(f"sqlite:///{db_file}")
    Base.metadata.create_all(engine)
    sessions = sessionmaker(bind=engine)
    with sessions() as seeding:
        seeding.add(AppSetting(key=AppSettingKey.GITHUB_TOKEN, value=plaintext))
        seeding.commit()
        # app_settings 長過一頁：原本那一頁留著 token 的舊副本，只刪列、不重整的話一定還在檔案裡
        seeding.add_all([AppSetting(key=f"filler_{i}", value="x" * 100) for i in range(60)])
        seeding.commit()
    other = sqlite3.connect(db_file, isolation_level=None)
    if state != "row-left":
        other.execute("PRAGMA secure_delete = OFF")
        other.execute("DELETE FROM app_settings WHERE key = 'github_token'")
    other.execute("SELECT count(*) FROM app_settings").fetchall()
    keys_when_the_scheduler_started: list[set[str]] = []

    def _record_keys(**_kwargs) -> None:
        with sessions() as session:
            keys_when_the_scheduler_started.append({key for (key,) in session.query(AppSetting.key)})

    try:
        with patch("main.init_db"), \
             patch("main.start_scheduler", side_effect=_record_keys), \
             patch("main.stop_scheduler", new_callable=AsyncMock), \
             patch("main.run_collection_cycle", new_callable=AsyncMock), \
             patch("db.database.SessionLocal", sessions), \
             patch("services.settings.SessionLocal", sessions), \
             patch("services.settings.keyring") as keyring:
            keyring.get_password.return_value = plaintext if state == "row-left" else None
            if state == "keyring-locked":
                keyring.get_password.side_effect = KeyringLocked("locked")
            with TestClient(app):
                files = [db_file, db_file.with_name(db_file.name + "-wal")]
                still_holding = [f.name for f in files if plaintext.encode() in f.read_bytes()]
    finally:
        other.close()
        engine.dispose()

    assert len(keys_when_the_scheduler_started) == 1
    assert AppSettingKey.GITHUB_TOKEN not in keys_when_the_scheduler_started[0]
    assert AppSettingKey.PLAINTEXT_TOKEN_SCRUBBED in keys_when_the_scheduler_started[0]
    assert still_holding == []


def test_debug_mode_keeps_hot_reload():
    """reload 需要 import 字串：reloader 在子行程裡重新 import 這個模組。"""
    import main

    with patch.object(main, "DEBUG", True), patch("main.uvicorn.run") as run:
        main.run_server()

    assert run.call_args.args[0] == "main:app"
    assert run.call_args.kwargs["reload"] is True


def test_installing_a_package_does_not_restart_the_dev_server():
    """套件裝在 venv 底下好幾層：只擋得住最上層的話，開著時裝套件就會重啟，還可能讀到裝到一半的套件。"""
    import httpx
    import main

    with patch.object(main, "DEBUG", True), patch("main.uvicorn.run") as run:
        main.run_server()

    excludes = run.call_args.kwargs["reload_excludes"]
    restarts_for = FileFilter(uvicorn.Config("main:app", reload=True, reload_excludes=excludes, log_config=None))
    assert not restarts_for(Path(httpx.__file__))
    assert restarts_for(Path(main.__file__))


def test_release_mode_passes_the_app_object_not_an_import_string():
    """PyInstaller 打包後入口模組叫 __main__，沒有可以 import 的 "main"——
    傳 "main:app" 會讓發行版一啟動就 `Could not import module "main"` 退出。"""
    import main

    with patch.object(main, "DEBUG", False), patch("main.uvicorn.Server") as server_cls, \
            patch("main.uvicorn.run") as run:
        main.run_server()

    config = server_cls.call_args.args[0]
    assert config.app is main.app
    assert not config.reload
    server_cls.return_value.run.assert_called_once()
    run.assert_not_called()


def test_frozen_binary_ignores_debug(monkeypatch):
    """打包後的 binary 就算從使用者的環境變數讀到 DEBUG=true 也不能開 reload：
    reloader 會先佔住 port，子行程再跑一次入口又綁同一個 port，結果行程活著卻永遠不服務。"""
    import main

    # sys.frozen 只有 PyInstaller 打包後才存在，型別存根裡沒有
    # noinspection PyUnresolvedReferences
    monkeypatch.setattr("sys.frozen", True, raising=False)
    with patch.object(main, "DEBUG", True), patch("main.uvicorn.Server") as server_cls, \
            patch("main.uvicorn.run") as run:
        main.run_server()

    assert server_cls.call_args.args[0].app is main.app
    run.assert_not_called()


def test_release_mode_starts_the_parent_watchdog_when_told_the_parent_pid(monkeypatch):
    import main

    monkeypatch.setenv("STARSCOPE_PARENT_PID", "4242")
    with patch.object(main, "DEBUG", False), patch("main.uvicorn.Server") as server_cls, \
            patch("main.uvicorn.run"), patch("main.start_parent_watchdog") as watchdog:
        main.run_server()

    pid, on_parent_gone = watchdog.call_args.args
    assert pid == 4242
    server = server_cls.return_value
    server.should_exit = False
    on_parent_gone()
    assert server.should_exit is True  # 走 uvicorn 的正常關閉，不是直接殺掉


def test_release_mode_without_a_parent_pid_has_no_watchdog(monkeypatch):
    import main

    monkeypatch.delenv("STARSCOPE_PARENT_PID", raising=False)
    with patch.object(main, "DEBUG", False), patch("main.uvicorn.Server"), \
            patch("main.uvicorn.run"), patch("main.start_parent_watchdog") as watchdog:
        main.run_server()

    watchdog.assert_not_called()


def test_frozen_binary_does_not_read_dotenv_from_the_working_directory(tmp_path):
    """打包後的 python-dotenv 改從 cwd 往上找 .env：從終端機啟動安裝版時，cwd 上層任何一個 .env
    都能帶進 HTTPS_PROXY、SSL_CERT_FILE、GITHUB_TOKEN 這類變數。

    在子行程裡真的 import main：讀 .env 發生在 import 的那一刻，直接呼叫 helper 守不住
    「模組層改回直接呼叫 load_dotenv()」。
    """
    probe = "STARSCOPE_TEST_DOTENV_PROBE"
    (tmp_path / ".env").write_text(f"{probe}=from-cwd\n", encoding="utf-8")
    sidecar_dir = str(Path(__file__).resolve().parents[1])
    code = (
        f"import os, sys; sys.path.insert(0, {sidecar_dir!r}); sys.frozen = True; "
        f"import main; print('PROBE=' + os.environ.get({probe!r}, ''))"
    )
    env = {**os.environ, "STARSCOPE_DATA_DIR": str(tmp_path / "data"),
           "PYTHON_KEYRING_BACKEND": "keyring.backends.null.Keyring", "GITHUB_TOKEN": ""}
    env.pop(probe, None)
    # conftest 讓測試不讀 .env 的變數會被子行程繼承：留著的話 python-dotenv 本來就不讀，看不出打包版自己有沒有略過
    env.pop("PYTHON_DOTENV_DISABLED", None)

    proc = subprocess.run([sys.executable, "-c", code], cwd=tmp_path, env=env,
                          capture_output=True, text=True, timeout=60)
    assert proc.returncode == 0, proc.stderr

    # main import 時的 logging 也寫 stdout，只看探針那一行
    assert [line for line in proc.stdout.splitlines() if line.startswith("PROBE=")] == ["PROBE="]


def test_source_runs_still_read_dotenv(monkeypatch):
    """從原始碼執行（開發模式）仍要讀 sidecar/.env：開發者的 GITHUB_TOKEN、PORT 等設定從這裡來。

    mock 掉 load_dotenv：真的讀的話會從 main.py 所在目錄往上找，讀到開發者放著真 token 的 .env。
    """
    import main

    monkeypatch.delattr("sys.frozen", raising=False)
    with patch("main.load_dotenv") as load:
        main._load_dotenv_unless_frozen()

    load.assert_called_once_with()


@pytest.fixture
def uvicorn_loggers_as_in_a_fresh_process():
    """正式環境的行程裡，建 Config 之前 uvicorn 的 logger 沒有自己的 handler、會往 root 傳；
    setup_logging 只調了 uvicorn.access 的等級。其他測試用預設 log_config 建過 Config 的話
    會留下 propagate=False，這裡先還原成那個狀態，結束後放回原樣。"""
    names = ("uvicorn", "uvicorn.error", "uvicorn.access")
    saved = {name: (lg.handlers[:], lg.propagate, lg.level)
             for name in names for lg in [logging.getLogger(name)]}
    for name in names:
        lg = logging.getLogger(name)
        lg.handlers = []
        lg.propagate = True
        lg.setLevel(logging.NOTSET)
    yield
    for name, (handlers, propagate, level) in saved.items():
        lg = logging.getLogger(name)
        lg.handlers = handlers
        lg.propagate = propagate
        lg.setLevel(level)


@pytest.mark.asyncio
async def test_release_mode_startup_failure_reaches_the_app_log(
    monkeypatch, caplog, uvicorn_loggers_as_in_a_fresh_process,
):
    """lifespan 失敗時 uvicorn 以 uvicorn.error 記下 traceback 再 exit(3)。那筆紀錄要傳到 root 的
    handler（starscope.log）：安裝版的 stderr 沒有人收，使用者只會看到「結束代碼 3」。"""
    import main

    def fail_like_a_schema_check() -> None:
        raise RuntimeError("schema needs migration (test)")

    @asynccontextmanager
    async def failing_lifespan(_app):
        fail_like_a_schema_check()
        yield

    monkeypatch.delenv("STARSCOPE_PARENT_PID", raising=False)
    with patch.object(main, "DEBUG", False), \
            patch.object(main, "app", FastAPI(lifespan=failing_lifespan)), \
            patch("main.uvicorn.Server") as server_cls:
        main.run_server()
    config = server_cls.call_args.args[0]

    with caplog.at_level(logging.ERROR), pytest.raises(SystemExit):
        await uvicorn.Server(config).serve()

    assert any(
        r.name == "uvicorn.error" and "schema needs migration (test)" in r.getMessage()
        for r in caplog.records
    ), "啟動失敗的 traceback 沒有傳到 root 的 handler"


def test_the_startup_runs_one_collection_cycle(client, inert_lifespan):
    """啟動時跑一輪收集，標記是「啟動」（那一輪做什麼在 test_collection 守）"""
    import time

    deadline = time.monotonic() + 5
    while inert_lifespan.run_collection_cycle.await_count == 0 and time.monotonic() < deadline:
        time.sleep(0.01)

    inert_lifespan.run_collection_cycle.assert_awaited_once_with(caller="啟動")

