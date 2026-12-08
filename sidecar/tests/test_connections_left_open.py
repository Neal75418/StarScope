"""整次執行結束時還開著、還有人引用著的 SQLite 連線，要讓測試失敗（conftest 的 no_sqlite_connection_left_open）。

pytest.ini 的 error::ResourceWarning 只在連線被回收時才看得到：到結束都還被引用著的不會被回收，也就不會報。
例如用 client 的測試，engine 被 FastAPI 的依賴快取留住，test_engine 少了 dispose() 時這一類全部漏掉。
這裡另開一個 pytest，載入同一份 conftest 與 pytest.ini 跑一個小測試檔，看整次執行的結果。
錯誤訊息裡列堆疊的那段（要開 tracemalloc，另開的 pytest 會慢很多）直接呼叫 _where_they_were_opened 測。
"""

import contextlib
import os
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

from tests.conftest import _where_they_were_opened

SIDECAR_DIR = Path(__file__).resolve().parents[1]

_KEEPS_AN_OPEN_CONNECTION = """
import sqlite3

HELD = []


def test_keeps_a_connection():
    HELD.append(sqlite3.connect(":memory:"))
"""

_KEEPS_A_CLOSED_CONNECTION_AND_A_MOCK = """
import sqlite3
from unittest.mock import MagicMock

HELD = []


def test_keeps_a_closed_connection_and_a_mock():
    connection = sqlite3.connect(":memory:")
    connection.close()
    HELD.append(connection)
    HELD.append(MagicMock(spec=sqlite3.Connection))
"""

# 關掉自動回收：沒人引用的連線只會在檢查自己回收時才關
_DROPS_AN_OPEN_CONNECTION_IN_A_CYCLE = """
import gc
import sqlite3


class _Cycle:
    pass


def test_drops_an_open_connection_in_a_cycle():
    gc.disable()
    holder = _Cycle()
    holder.self = holder
    holder.connection = sqlite3.connect(":memory:")
"""


def _run_pytest_on(tmp_path: Path, source: str) -> subprocess.CompletedProcess[str]:
    test_file = tmp_path / "test_inner.py"
    test_file.write_text(source, encoding="utf-8")
    env = {**os.environ, "STARSCOPE_DATA_DIR": str(tmp_path / "data")}
    # 開發者 shell 裡設了的話，訊息列的是堆疊而不是怎麼開追蹤，這個 pytest 也會慢很多（每一次配置都要記堆疊）
    env.pop("PYTHONTRACEMALLOC", None)
    return subprocess.run(
        [
            sys.executable, "-m", "pytest", str(test_file), "-q",
            "-p", "tests.conftest", "-p", "no:cacheprovider",
            "-c", str(SIDECAR_DIR / "pytest.ini"), "--rootdir", str(tmp_path),
        ],
        cwd=SIDECAR_DIR,
        env=env,
        capture_output=True, text=True, timeout=120,
    )


def test_a_connection_still_open_at_the_end_fails_the_run(tmp_path):
    result = _run_pytest_on(tmp_path, _KEEPS_AN_OPEN_CONNECTION)

    assert result.returncode == 1, result.stdout
    assert "1 個 SQLite 連線" in result.stdout
    assert "1 passed, 1 error" in result.stdout
    # 沒開 tracemalloc：告訴你怎麼開，不是列一個空的堆疊
    assert "PYTHONTRACEMALLOC=60" in result.stdout


def test_a_closed_connection_or_a_mock_still_referenced_is_fine(tmp_path):
    # 對照組：引用著但關掉了的不算（不然上面那條紅的也可能是別的原因）；spec 成 Connection 的 mock 也不算
    result = _run_pytest_on(tmp_path, _KEEPS_A_CLOSED_CONNECTION_AND_A_MOCK)

    assert result.returncode == 0, result.stdout


def test_a_connection_nobody_references_is_left_to_the_resource_warning(tmp_path):
    """沒人引用的先回收：回收時 pytest.ini 那條（ResourceWarning 當錯誤）就會報，這個檢查不再算成「還有人引用著」"""
    result = _run_pytest_on(tmp_path, _DROPS_AN_OPEN_CONNECTION_IN_A_CYCLE)

    assert result.returncode == 1, result.stdout
    assert "PytestUnraisableExceptionWarning" in result.stdout
    assert "SQLite 連線開著" not in result.stdout


def _frame(filename: str, lineno: int) -> SimpleNamespace:
    return SimpleNamespace(filename=filename, lineno=lineno)


def test_the_stack_lists_only_frames_outside_installed_packages():
    """tracemalloc 記的堆疊由外往內：python -m pytest 的 <frozen runpy> 沒有原始檔、pytest 與 SQLAlchemy 的層在套件裡，
    都略過；其餘的層（測試、sidecar 的程式，以及標準函式庫）留著"""
    traceback = [
        _frame("<frozen runpy>", 88),
        _frame("/repo/sidecar/.venv/lib/python3.14/site-packages/_pytest/python.py", 157),
        _frame("/repo/sidecar/tests/test_something.py", 12),
        _frame(contextlib.__file__, 141),
        _frame("/repo/sidecar/db/database.py", 40),
        _frame("/repo/sidecar/.venv/lib/python3.14/site-packages/sqlalchemy/engine/default.py", 616),
    ]

    where = _where_they_were_opened([traceback])

    assert where.splitlines()[1:] == [
        "  /repo/sidecar/tests/test_something.py:12", f"  {contextlib.__file__}:141", "  /repo/sidecar/db/database.py:40",
    ]


def test_with_no_frame_of_ours_it_says_why():
    only_library_frames = [_frame("/repo/sidecar/.venv/lib/python3.14/site-packages/sqlalchemy/engine/default.py", 616)]
    opened_before_tracing_started = None

    where = _where_they_were_opened([only_library_frames, opened_before_tracing_started])

    assert where.count("看不到套件以外的層") == 2
