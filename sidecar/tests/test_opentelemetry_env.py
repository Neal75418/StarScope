"""使用者環境裡的 OTEL_* 不能讓資料引擎起不來。

fastapi 會帶進 opentelemetry-api，它照這些變數找外掛：propagator 沒安裝時 import 就拋錯，provider 沒安裝時每個請求都 500。
這些變數多半是使用者在 shell 裡替別的專案設的。都在子行程裡帶著它們真的 import 進入點，main 的再打一個請求：
propagator 在 import fastapi 時就讀，直接呼叫清理的函式看不出它是不是排在那之前；provider 到處理請求時才讀。
"""

import os
import subprocess
import sys
from pathlib import Path

import pytest

SIDECAR_DIR = Path(__file__).resolve().parents[1]
NOT_INSTALLED = "not_installed_anywhere"
# 不跑 lifespan（不啟動排程）：TestClient 沒有用 with
ASK_HEALTH = (
    "import main; from fastapi.testclient import TestClient; "
    "client = TestClient(main.app, base_url='http://127.0.0.1', raise_server_exceptions=False); "
    "print('RESULT=%d' % client.get('/api/health').status_code)"
)


def _results(code: str, tmp_path: Path, env: dict[str, str]) -> list[str]:
    """在子行程裡跑 code，回傳它每次印的 RESULT= 後面那一段（main import 時的 logging 也寫 stdout）。"""
    proc = subprocess.run(
        [sys.executable, "-c", code], cwd=SIDECAR_DIR, capture_output=True, text=True, timeout=60,
        env={**os.environ, "STARSCOPE_DATA_DIR": str(tmp_path / "data"), "GITHUB_TOKEN": "",
             "PYTHON_KEYRING_BACKEND": "keyring.backends.null.Keyring", **env},
    )
    assert proc.returncode == 0, proc.stderr
    return [line.removeprefix("RESULT=") for line in proc.stdout.splitlines() if line.startswith("RESULT=")]


@pytest.mark.parametrize("name", [
    "OTEL_PROPAGATORS",
    "OTEL_PYTHON_TRACER_PROVIDER",
    "OTEL_PYTHON_METER_PROVIDER",
    "OTEL_PYTHON_LOGGER_PROVIDER",
])
def test_the_engine_answers_with_an_opentelemetry_plugin_that_is_not_installed(tmp_path, name):
    assert _results(ASK_HEALTH, tmp_path, {name: NOT_INSTALLED}) == ["200"]


def test_a_dotenv_file_cannot_bring_them_back(tmp_path):
    # .env 換成這裡寫的假檔，碰不到開發者的；同一個檔裡的另一個變數證明它真的被讀了
    canary = "STARSCOPE_TEST_OTEL_CANARY"
    dotenv_file = tmp_path / ".env"
    dotenv_file.write_text(f"OTEL_PYTHON_TRACER_PROVIDER={NOT_INSTALLED}\n{canary}=loaded\n", encoding="utf-8")
    code = (
        f"import os, dotenv.main; dotenv.main.find_dotenv = lambda *args, **kwargs: {str(dotenv_file)!r}; "
        f"{ASK_HEALTH}; print('RESULT=' + os.environ[{canary!r}])"
    )

    assert _results(code, tmp_path, {"PYTHON_DOTENV_DISABLED": ""}) == ["200", "loaded"]


def test_the_background_collector_runs_with_a_propagator_that_is_not_installed(tmp_path):
    # 收集器不 import fastapi，所以 run_jobs.py 不用清這些變數；哪天某個 service 帶進 fastapi，這條會紅。
    # 清單是空的、沒有 token，這一輪不會有對外請求；GitHub 的網址另外指到沒人聽的 port
    code = "import asyncio, run_jobs; run_jobs._online = lambda: True; print('RESULT=' + asyncio.run(run_jobs.run_once()))"
    env = {"OTEL_PROPAGATORS": NOT_INSTALLED, "STARSCOPE_GITHUB_API_BASE": "http://127.0.0.1:9"}

    assert _results(code, tmp_path, env) == ["ok"]
