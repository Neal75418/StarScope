"""整套測試不能碰到真實的 ~/.starscope，也不能讀開發者的 .env。

APScheduler 的 jobstore 用的是真的 DATABASE_URL（services/scheduler.py 的 get_scheduler），
沒 mock 排程器就跑 main.py lifespan 的測試會把排程寫進去：下次執行時間、間隔都換成測試用的值。
~/.starscope 是安裝版、開發模式、collector 共用的真實資料，所以 conftest 沒拿到
STARSCOPE_DATA_DIR 時要自己指到暫存目錄。
"""

import os
import subprocess
import sys
from pathlib import Path

from db import database

SIDECAR_DIR = Path(__file__).resolve().parents[1]


def test_the_database_is_not_the_real_one():
    real = Path.home() / ".starscope"

    assert database.APP_DATA_DIR != real
    assert real not in database.DATABASE_PATH.parents


def test_importing_main_after_the_conftest_reads_no_dotenv(tmp_path):
    """main.py 在 import 時呼叫 load_dotenv()：開發者的 .env 會把 DEBUG 這類設定帶進測試，本機走的路徑就跟沒有 .env 的
    CI 不同（DEBUG 為 true 時不寫 log 檔）。

    在子行程裡照 pytest 的順序跑一次：先 conftest、再 import main。環境裡拿掉 PYTHON_DOTENV_DISABLED，看 conftest
    自己有沒有設。python-dotenv 要找的 .env 換成這裡寫的假檔，碰不到開發者的；先不經 conftest 讀一次，確認換過的
    假檔真的讀得到，不然 import main 之後沒讀到也不代表什麼。
    """
    canary = "STARSCOPE_TEST_DOTENV_CANARY"
    dotenv_file = tmp_path / ".env"
    dotenv_file.write_text(f"{canary}=loaded\n", encoding="utf-8")
    code = (
        "import os, dotenv, dotenv.main; "
        f"dotenv.main.find_dotenv = lambda *args, **kwargs: {str(dotenv_file)!r}; "
        "dotenv.load_dotenv(); "
        f"print('BEFORE=' + os.environ.pop({canary!r}, '')); "
        "import tests.conftest; import main; "
        f"print('AFTER=' + os.environ.get({canary!r}, ''))"
    )
    env = {key: value for key, value in os.environ.items() if key not in ("PYTHON_DOTENV_DISABLED", canary)}
    env["STARSCOPE_DATA_DIR"] = str(tmp_path / "data")

    proc = subprocess.run([sys.executable, "-c", code], cwd=SIDECAR_DIR, env=env,
                          capture_output=True, text=True, timeout=60)
    assert proc.returncode == 0, proc.stderr

    # main import 時的 logging 也寫 stdout，只看探針那兩行
    assert [line for line in proc.stdout.splitlines() if line.startswith(("BEFORE=", "AFTER="))] == [
        "BEFORE=loaded", "AFTER=",
    ]
