"""start-dev.sh：清 8008 時只清在上面 LISTEN 的行程；tauri dev 結束、失敗、中斷時結束碼照實回報，並收掉 sidecar。

在暫存目錄放一份腳本，lsof、kill、curl、npm、python、sleep 都是假的（PATH 最前面），
所以不會碰到開發者自己在 8008 上跑的 sidecar。lsof 旗標的實際語意另外用真的 lsof
在隨機 port 上重放腳本傳出的參數來驗。
"""

import os
import re
import shutil
import signal
import socket
import subprocess
import sys
import time
from pathlib import Path

import pytest

# 每條測試都要開三十幾個行程：機器很忙時（例如同時跑好幾份全套）光開行程就要好幾秒。
# 下面的等待都是「一完成就返回」，上限放寬不會讓正常情況變慢，真的卡住照樣會紅
pytestmark = pytest.mark.timeout(180)
WAIT_SECONDS = 60.0
REPO = Path(__file__).resolve().parents[2]
REAL_LSOF = shutil.which("lsof")
BASH = shutil.which("bash") or "/bin/bash"
# pytest 在忽略 SIGINT 的環境跑時（非互動 shell 的背景工作 `cmd &`），子行程繼承忽略；bash 不能 trap 進來時就被忽略的訊號，
# 自己也重設不了。先用 Python 設回預設再 exec bash（不用 preexec_fn：TestClient 開的執行緒在時可能死結）。
# SIGPIPE 也是：Python 自己忽略它、exec 之後照樣忽略，終端機裡跑的腳本卻是預設
_LAUNCH = (
    "import os, signal, sys\n"
    "signal.signal(signal.SIGINT, signal.SIG_DFL)\n"
    "signal.signal(signal.SIGTERM, signal.SIG_DFL)\n"
    "signal.signal(signal.SIGPIPE, signal.SIG_DFL)\n"
    "os.execv(sys.argv[1], sys.argv[1:])\n"
)
FAKES = ("lsof", "kill", "curl", "npm", "python", "sleep")


@pytest.fixture(scope="module")
def shared_fake_bin(tmp_path_factory: pytest.TempPathFactory) -> Path:
    """整個模組共用一份假指令：行為都由環境變數控制。macOS 對剛寫出來的執行檔第一次執行要掃描（實測約 0.4 秒），
    每條測試各寫一份的話光這個就一兩秒，機器忙的時候更久"""
    fake_bin = tmp_path_factory.mktemp("fake-bin")
    _executable(
        fake_bin / "lsof",
        '#!/bin/sh\nprintf \'%s\\n\' "$@" > "$LSOF_ARGS"\n'
        "[ -n \"$FAKE_LSOF_PIDS\" ] || exit 1\nprintf '%s\\n' $FAKE_LSOF_PIDS\n",
    )
    _executable(
        fake_bin / "kill", '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$KILL_CALLS"\n'
    )
    # 設了 FAKE_CURL_GATE 時等那個檔出現才回答（最多等 3000 次、每次 0.01 秒）：讀端關掉之後才讓主流程的下一個 echo 執行
    _executable(
        fake_bin / "curl",
        '#!/bin/sh\nif [ -n "$FAKE_CURL_GATE" ]; then\n'
        "    n=0\n"
        '    while [ ! -e "$FAKE_CURL_GATE" ] && [ "$n" -lt 3000 ]; do /bin/sleep 0.01; n=$((n + 1)); done\n'
        "fi\n"
        '[ "$FAKE_SIDECAR_READY" = 1 ] && exit 0\nexit 7\n',
    )
    # 等 sidecar 就緒的 `sleep 1` 立刻結束（等不到的測試才不用真的等 10 秒）。cleanup 等 sidecar 結束用的小數秒
    # 交給真的 sleep，假 sidecar 才有時間處理補送的 TERM；設了 SLEEP_CALLS 時把秒數記進那個檔（數 cleanup 等了幾輪），
    # 設了 FAKE_SLEEP_SECONDS 時改睡那麼久（等滿上限的測試不用真的等 10 秒）
    _executable(
        fake_bin / "sleep",
        '#!/bin/sh\ncase "$1" in *.*)\n'
        '    [ -z "$SLEEP_CALLS" ] || echo "$1" >> "$SLEEP_CALLS"\n'
        '    exec /bin/sleep "${FAKE_SLEEP_SECONDS:-$1}" ;;\nesac\nexit 0\n',
    )
    # 假 sidecar 跟腳本同一個 process group：腳本結束後 group 裡還有行程＝sidecar 沒被收掉。
    # 設了 FAKE_SIDECAR_ARMED 時吞掉第一個 TERM、第二個才把自己與 sleep 子行程一起收掉；掛好 trap 後寫那個記號。
    # 再設 FAKE_SIDECAR_IGNORES_TERM 時 TERM 一律無效（忽略的設定 exec 之後照樣在），忽略之後寫同一個記號
    _executable(
        fake_bin / "python",
        "#!/bin/sh\nexec >/dev/null 2>&1\n"
        'if [ -n "$FAKE_SIDECAR_IGNORES_TERM" ]; then\n'
        "    trap '' TERM\n"
        '    : > "$FAKE_SIDECAR_ARMED"\n'
        "    exec /bin/sleep 300\n"
        "fi\n"
        'if [ -n "$FAKE_SIDECAR_ARMED" ]; then\n'
        "    /bin/sleep 300 &\n"
        "    child=$!\n"
        "    trap 'trap \"kill $child; exit 0\" TERM' TERM\n"
        '    : > "$FAKE_SIDECAR_ARMED"\n'
        '    while kill -0 "$child" 2>/dev/null; do wait "$child"; done\n'
        "    exit 0\n"
        "fi\n"
        "exec /bin/sleep 300\n",
    )
    _executable(
        fake_bin / "npm",
        # 用內建的重導向寫記號，不用 touch：macOS 的 sh（bash 3.2）在等子行程時收到 SIGINT、子行程又正常結束，
        # 會當成子行程自己處理掉了而繼續往下，假 npm 就不會死。
        # 設了 FAKE_SIDECAR_ARMED 時等假 sidecar 掛好 trap 才結束（最多等 3000 次、每次 0.01 秒），cleanup 的 TERM 才不會早到
        '#!/bin/sh\n: > "$NPM_STARTED"\n'
        'if [ -n "$FAKE_SIDECAR_ARMED" ]; then\n'
        "    n=0\n"
        '    while [ ! -e "$FAKE_SIDECAR_ARMED" ] && [ "$n" -lt 3000 ]; do /bin/sleep 0.01; n=$((n + 1)); done\n'
        "fi\n"
        '[ "$FAKE_NPM" = block ] && exec /bin/sleep 30\nexit "$FAKE_NPM"\n',
    )
    return fake_bin


@pytest.fixture
def sandbox(tmp_path: Path, shared_fake_bin: Path) -> Path:
    shutil.copy2(REPO / "start-dev.sh", tmp_path / "start-dev.sh")
    (tmp_path / ".python-version").write_text("3.13\n", encoding="utf-8")
    venv_bin = tmp_path / "sidecar" / ".venv" / "bin"
    venv_bin.mkdir(parents=True)
    (venv_bin / "activate").write_text("", encoding="utf-8")
    (tmp_path / "fake-bin").symlink_to(shared_fake_bin, target_is_directory=True)
    return tmp_path


def _executable(path: Path, content: str) -> None:
    path.write_text(content, encoding="utf-8")
    path.chmod(0o755)


def _env(sandbox: Path, **extra: str) -> dict[str, str]:
    # BASH_ENV／ENV 會在腳本之前被 source，export 出去的函式比 PATH 優先：都會繞過下面的守門
    inherited = {
        key: value
        for key, value in os.environ.items()
        if key not in ("BASH_ENV", "ENV") and not key.startswith("BASH_FUNC_")
    }
    env = {
        **inherited,
        "PATH": f"{sandbox / 'fake-bin'}{os.pathsep}{os.environ['PATH']}",
        "LSOF_ARGS": str(sandbox / "lsof-args"),
        "KILL_CALLS": str(sandbox / "kill-calls"),
        "NPM_STARTED": str(sandbox / "npm-started"),
        "FAKE_SIDECAR_READY": "1",
        "FAKE_NPM": "0",
        **extra,
    }
    # 假的沒排在最前面就不能跑：真的 lsof | xargs kill -9 會殺掉開發者正在用的 8008
    for name in FAKES:
        assert shutil.which(name, path=env["PATH"]) == str(sandbox / "fake-bin" / name)
    return env


@pytest.fixture
def run(sandbox: Path):
    started: list[subprocess.Popen[str]] = []

    def start(**extra: str) -> subprocess.Popen[str]:
        proc = subprocess.Popen(
            [sys.executable, "-c", _LAUNCH, BASH, str(sandbox / "start-dev.sh")],
            env=_env(sandbox, **extra),
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            start_new_session=True,
        )
        started.append(proc)
        return proc

    yield start
    # 腳本沒收掉的背景行程（假的 sidecar）跟它同一個 process group。也要收掉 pipe 與行程本身：
    # 留給 GC 的話 ResourceWarning 會算到之後別的測試頭上
    for proc in started:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except OSError:  # 已經沒有行程（ProcessLookupError），或只剩 zombie（macOS 回 EPERM）
            pass
        # 測試自己關掉了 stdout（模擬沒人讀的 pipe）時，communicate 會去讀已經關掉的檔
        if proc.stdout is not None and proc.stdout.closed:
            proc.wait()
        else:
            proc.communicate()


def _finish(proc: subprocess.Popen[str]) -> tuple[int, str]:
    output, _ = proc.communicate(timeout=WAIT_SECONDS)
    return proc.returncode, output


def _group_gone(pgid: int, timeout: float = WAIT_SECONDS) -> bool:
    """腳本結束後，它那個 process group 裡已經沒有行程（假 sidecar 被收掉了）。

    不讓假 sidecar 在 TERM 時自己寫記號：負載高時 cleanup 的 kill 可能比它掛上 trap 還早到，
    sidecar 其實停了、記號卻沒寫，測試就會不穩
    """
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            os.killpg(pgid, 0)
        except (ProcessLookupError, PermissionError):
            # PermissionError：macOS 上 group 裡只剩還沒被收的 zombie，也就是都已經結束了
            return True
        time.sleep(0.02)
    return False


def _wait_for(path: Path, timeout: float = WAIT_SECONDS) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if path.exists():
            return True
        time.sleep(0.02)
    return path.exists()


def _lsof_args(sandbox: Path) -> list[str]:
    return (sandbox / "lsof-args").read_text(encoding="utf-8").splitlines()


def _sleep_calls(path: Path) -> list[str]:
    """cleanup 每一輪 sleep 的秒數（假 sleep 記下的；一輪都沒等時沒有這個檔）"""
    return path.read_text(encoding="utf-8").split() if path.exists() else []


def test_kills_whatever_lsof_reports_on_the_sidecar_port(sandbox: Path, run):
    """殘留在 8008 上的 sidecar（含安裝版的）照樣清掉：lsof 給的 PID 都交給 kill -9。"""
    shutil.rmtree(sandbox / "sidecar" / ".venv")

    _finish(run(FAKE_LSOF_PIDS="4242 4343"))

    assert (sandbox / "kill-calls").read_text(encoding="utf-8").split() == [
        "-9",
        "4242",
        "4343",
    ]
    assert any("8008" in arg for arg in _lsof_args(sandbox))


@pytest.mark.skipif(REAL_LSOF is None, reason="這台機器沒有 lsof")
def test_the_lsof_arguments_leave_clients_of_the_port_alone(sandbox: Path, run):
    """連到 8008 的用戶端（瀏覽器、安裝版 app）不能被 kill -9：只選在 port 上 LISTEN 的行程。

    把腳本實際傳給 lsof 的參數，在隨機 port 上對真的 lsof 重放一次。
    """
    assert REAL_LSOF is not None
    shutil.rmtree(sandbox / "sidecar" / ".venv")
    _finish(run())

    with socket.create_server(("127.0.0.1", 0)) as listener:
        port = listener.getsockname()[1]
        client = subprocess.Popen(
            [
                sys.executable,
                "-c",
                "import socket, sys, time\n"
                f"s = socket.create_connection(('127.0.0.1', {port}))\n"
                "sys.stdout.write('connected\\n'); sys.stdout.flush(); time.sleep(30)\n",
            ],
            stdout=subprocess.PIPE,
            text=True,
        )
        try:
            assert client.stdout is not None
            assert client.stdout.readline() == "connected\n"
            conn, _ = listener.accept()
            with conn:
                replayed = [
                    arg.replace("8008", str(port)) for arg in _lsof_args(sandbox)
                ]
                selected = _pids(REAL_LSOF, *replayed)
                everyone = _pids(REAL_LSOF, "-t", f"-iTCP:{port}")
        finally:
            client.kill()
            client.communicate()  # 也關掉 stdout pipe

    assert client.pid in everyone  # 用戶端確實看得到，下面的斷言才有意義
    assert selected == {os.getpid()}


def _pids(lsof: str, *args: str) -> set[int]:
    result = subprocess.run([lsof, *args], capture_output=True, text=True, timeout=30)
    return {int(line) for line in result.stdout.split()}


def test_missing_venv_exits_with_failure(sandbox: Path, run):
    shutil.rmtree(sandbox / "sidecar" / ".venv")

    status, output = _finish(run())

    assert status == 1
    assert "Virtual environment not found" in output


@pytest.mark.parametrize(
    "inherited",
    [
        pytest.param({}, id="clean-env"),
        # 環境變數剛好有 cleanup 的旗標：腳本要先清空，否則 cleanup 以為已經在收、sidecar 沒人收
        pytest.param({"_cleanup_started": "1"}, id="inherited-cleanup-flag"),
    ],
)
def test_sidecar_not_ready_exits_with_failure_and_stops_it(sandbox: Path, run, inherited: dict[str, str]):
    proc = run(FAKE_SIDECAR_READY="0", **inherited)
    status, output = _finish(proc)

    assert status == 1
    assert "Sidecar failed to start" in output
    assert _group_gone(proc.pid)


def test_an_inherited_sidecar_pid_is_left_alone(sandbox: Path, run):
    """環境變數剛好有 SIDECAR_PID、腳本又在啟動 sidecar 之前就結束（例如 venv 不在）時，cleanup 不能去殺那個 PID。"""
    # 活得比等待上限久：不然負載下腳本拖太久時，它自己結束也會被當成被殺了
    bystander = subprocess.Popen(["/bin/sleep", "300"])
    try:
        shutil.rmtree(sandbox / "sidecar" / ".venv")

        status, _ = _finish(run(SIDECAR_PID=str(bystander.pid)))

        assert status == 1
        # 腳本結束前 kill 就已經送出：再等一秒還活著＝沒被殺
        with pytest.raises(subprocess.TimeoutExpired):
            bystander.wait(timeout=1)
    finally:
        bystander.kill()
        bystander.wait()


def test_tauri_exiting_normally_ends_the_script_and_stops_the_sidecar(sandbox: Path, run):
    """tauri dev 正常結束（例如關掉 app）時，腳本跟著結束並收掉 sidecar，不停下來等它。"""
    proc = run(FAKE_NPM="0")
    status, output = _finish(proc)

    assert status == 0
    assert _group_gone(proc.pid)
    assert output.count("Shutting down...") == 1


def test_a_term_without_effect_is_sent_again(sandbox: Path, run):
    """緊接著背景啟動送出的 TERM 偶爾沒有效果，sidecar 之後照樣跑起來（`| head -2` 這類讀的那端在啟動途中關掉時）：
    cleanup 要補送 TERM，不能送一次就走。假 sidecar 吞掉第一個 TERM、第二個才結束；補送有效時一兩輪就收掉，
    cleanup 隨即離開，不等滿 50 輪。"""
    armed = sandbox / "sidecar-armed"
    calls = sandbox / "sleep-calls"
    proc = run(FAKE_NPM="0", FAKE_SIDECAR_ARMED=str(armed), SLEEP_CALLS=str(calls))
    assert _wait_for(armed)
    status, _ = _finish(proc)

    assert status == 0
    # 沒有補送時 sidecar 一直不結束，這裡就紅
    assert _group_gone(proc.pid)
    # 收掉之後就離開，不等滿 50 輪
    assert len(_sleep_calls(calls)) < 50


def test_a_sidecar_that_never_stops_is_waited_for_a_limited_time(sandbox: Path, run):
    """sidecar 一直不結束時（例如正常關閉卡在不回的請求），腳本每 0.2 秒看一次、等滿 50 輪（約 10 秒）後照實結束：
    不 kill -9，也不永遠等下去。假 sidecar 對 TERM 一律無效；補送本身由上一條守。
    每輪的 sleep 換成很短的，只數 cleanup 等了幾輪、每輪等幾秒，不真的等 10 秒。"""
    armed = sandbox / "sidecar-armed"
    calls = sandbox / "sleep-calls"
    proc = run(
        FAKE_NPM="3",
        FAKE_SIDECAR_ARMED=str(armed),
        FAKE_SIDECAR_IGNORES_TERM="1",
        SLEEP_CALLS=str(calls),
        FAKE_SLEEP_SECONDS="0.01",
    )
    assert _wait_for(armed)
    status, _ = _finish(proc)

    assert status == 3
    # 等待沒有盡頭時 _finish 會逾時
    assert _sleep_calls(calls) == ["0.2"] * 50
    # 腳本離開時 sidecar 還在＝沒有 kill -9（留給 fixture 收掉）
    assert not _group_gone(proc.pid, timeout=0.5)


def test_signals_go_to_the_sidecar_by_job_number_only():
    """每個非註解行裡出現的 kill（含子 shell、命令替換、trap 字串裡的），對象都要是 job 編號（kill %1）：
    sidecar 結束後被 bash 收走時，PID 可能已經換人，寫明 PID 的 kill（$SIDECAR_PID、它的副本、$!）會送到不相干的行程上。
    對象由 xargs 給、原始碼裡沒有寫明的，只准是清 8008 那行。
    這件事在測試裡觀察不到，只能看原始碼：送到已經收走的 PID 只會失敗（錯誤訊息被 2>/dev/null 吞掉），
    測試裡也不會剛好有 PID 被重用。"""
    # kill 這個字（/bin/kill、(kill 也算，pkill 不算）跳過選項之後，到這個指令結束為止的每個字都是對象：
    # 重導向（含 `2> /dev/null` 分開寫的檔名）與行尾註解不算；kill 在引號字串裡（trap '…'、bash -c "…"）時到字串結束為止。
    # re.ASCII：預設的 \b 把中文也當成字的一部分，kill 緊貼中文時會認不出來
    kill = re.compile(r"\bkill\b(?:\s+-[sn]\s+\S+|\s+-\S+)*", re.ASCII)
    word = re.compile(r"\s*([^\s;|&)]+)", re.ASCII)
    redirection = re.compile(r"[0-9&]?[<>]", re.ASCII)
    targets: list[str] = []
    for line in (REPO / "start-dev.sh").read_text(encoding="utf-8").splitlines():
        if line.lstrip().startswith("#"):
            continue
        for match in kill.finditer(line):
            quote = next((q for q in "'\"" if line[: match.start()].count(q) % 2), None)
            operands: list[str] = []
            pos, skip = match.end(), False
            while found := word.match(line, pos):
                pos, token = found.end(), found.group(1)
                closing = False
                if quote is not None and quote in token:
                    token, closing = token.split(quote, 1)[0], True
                if skip:
                    skip = False
                elif token.startswith("#"):
                    break
                elif redirection.match(token):
                    skip = token.endswith(("<", ">"))
                elif token:
                    operands.append(token)
                if closing:
                    break
            if not operands:
                assert line.startswith("lsof "), line
                assert "| xargs kill" in line, line
                continue
            targets += operands

    # 一個對象都沒讀到時，下一條會空過
    assert targets
    assert all(target.startswith("%") for target in targets), targets


def test_tauri_failure_keeps_its_exit_status_and_stops_the_sidecar(sandbox: Path, run):
    proc = run(FAKE_NPM="3")
    status, _ = _finish(proc)

    assert status == 3
    assert _group_gone(proc.pid)


@pytest.mark.parametrize(
    ("sig", "expected_status"),
    [
        pytest.param(signal.SIGINT, 130, id="ctrl-c"),
        pytest.param(signal.SIGTERM, 143, id="sigterm"),
    ],
)
def test_interrupt_stops_the_sidecar_once_and_reports_the_signal(
    sandbox: Path, run, sig: signal.Signals, expected_status: int
):
    """終端機按 Ctrl+C 時整個前景 process group 都收到 SIGINT；TERM 也照同一條路收尾。"""
    proc = run(FAKE_NPM="block")
    try:
        assert _wait_for(sandbox / "npm-started")
        os.killpg(proc.pid, sig)
    finally:
        status, output = _finish(proc)

    assert status == expected_status
    assert _group_gone(proc.pid)
    assert output.count("Shutting down...") == 1


def test_interrupt_stops_the_sidecar_even_when_nobody_reads_the_output(sandbox: Path, run):
    """輸出接到 pipe（例如 `./start-dev.sh | tee log`）時按 Ctrl+C，tee 先結束：收尾印字碰到沒人讀的 pipe
    （SIGPIPE），腳本不能在收掉 sidecar 之前就死，結束碼也照樣是 130；寫不出去的字也不能讓 cleanup 以為 sidecar 還在、
    等滿等待上限。"""
    calls = sandbox / "sleep-calls"
    proc = run(FAKE_NPM="block", SLEEP_CALLS=str(calls))
    try:
        assert _wait_for(sandbox / "npm-started")
        assert proc.stdout is not None
        proc.stdout.close()
        os.killpg(proc.pid, signal.SIGINT)
    finally:
        status = proc.wait(timeout=WAIT_SECONDS)

    assert _group_gone(proc.pid)
    assert status == 130
    # sidecar 第一個 TERM 就結束：收掉之後就離開，不等滿 50 輪
    assert len(_sleep_calls(calls)) < 50


def test_output_closed_during_startup_does_not_wait_out_the_limit(sandbox: Path, run):
    """讀輸出的那端在啟動途中關掉（例如 `./start-dev.sh | head -3`）：主流程的 echo 收到 SIGPIPE、由 EXIT 收尾。
    那個 echo 沒寫出去的字留在 bash 3.2 的輸出緩衝；sidecar 要補送 TERM 才結束時，收掉之後照樣要離開，不等滿 50 輪。
    bash 5 不會留下沒寫出去的字：拿掉沖緩衝那行，這條在 bash 5 上也是綠的。"""
    armed = sandbox / "sidecar-armed"
    gate = sandbox / "curl-gate"
    calls = sandbox / "sleep-calls"
    proc = run(
        FAKE_NPM="block",
        FAKE_SIDECAR_ARMED=str(armed),
        FAKE_CURL_GATE=str(gate),
        SLEEP_CALLS=str(calls),
    )
    try:
        assert proc.stdout is not None
        for line in proc.stdout:
            if "Waiting for sidecar to start" in line:
                break
        assert _wait_for(armed)
        # 讀端關掉之後才讓假 curl 回答：下一個 echo（Sidecar is ready!）一定寫不出去
        proc.stdout.close()
        gate.write_text("", encoding="utf-8")
    finally:
        status = proc.wait(timeout=WAIT_SECONDS)

    assert status == -signal.SIGPIPE
    assert _group_gone(proc.pid)
    assert len(_sleep_calls(calls)) < 50
