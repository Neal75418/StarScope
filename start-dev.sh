#!/bin/bash
# StarScope Development Startup Script
# Starts both the Python sidecar (backend) and Tauri GUI (frontend)

set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SIDECAR_DIR="$SCRIPT_DIR/sidecar"

# Cleanup function to kill sidecar when script exits
# 結束碼照實留下：失敗照原本的碼，中斷是 130／143。訊號的 trap 直接呼叫、不靠 exit 再觸發 EXIT：
# bash 3.2 在訊號 trap 裡 exit 時偶爾不跑 EXIT trap（負載下 Ctrl+C 實測約 3%），sidecar 就沒人收
# 先清空：環境變數剛好有同名的值時，cleanup 會以為已經在收而直接 return，或去殺一個不相干的 PID
_cleanup_started=
SIDECAR_PID=
cleanup() {
    local status=${1:-$?}
    # 只收一次：從訊號的 trap 進來時，下面的 exit 不要再觸發 EXIT
    trap - EXIT
    # 先走 EXIT（set -e 看到 npm 被訊號殺掉）、訊號的 trap 晚到時會在收的途中再進來一次：
    # 用 return 交回外層把 sidecar 收完，不在這裡 exit
    [ -z "$_cleanup_started" ] || return 0
    _cleanup_started=1
    # 輸出接到 pipe、讀的那端先結束時（`| tee` 按 Ctrl+C），下面印字會收到 SIGPIPE、寫入也會失敗：
    # 忽略 SIGPIPE、關掉 set -e，不然 bash 在收掉 sidecar 之前就結束，結束碼也不對；寫入失敗的錯誤訊息也不印
    trap '' PIPE
    set +e
    { echo ""; echo "Shutting down..."; } 2>/dev/null
    if [ -n "$SIDECAR_PID" ]; then
        kill $SIDECAR_PID 2>/dev/null || true
    fi
    exit "$status"
}
trap cleanup EXIT
trap 'cleanup 130' INT
trap 'cleanup 143' TERM

# Kill any existing process listening on port 8008（只選 LISTEN：連到 8008 的瀏覽器、app 不能被 kill -9）
lsof -tiTCP:8008 -sTCP:LISTEN | xargs kill -9 2>/dev/null || true

echo "=== Starting StarScope Development Environment ==="

# Check if virtual environment exists
if [ ! -d "$SIDECAR_DIR/.venv" ]; then
    echo "Error: Virtual environment not found. Please run:"
    # 版本以 repo 根目錄的 .python-version 為準（系統 python3 在 macOS 是 3.9，缺 StrEnum）
    echo "  cd $SIDECAR_DIR && python$(cat "$SCRIPT_DIR/.python-version") -m venv .venv && source .venv/bin/activate && pip install -r requirements-dev.txt pyinstaller -c constraints.txt"
    exit 1
fi

# Start sidecar in background
echo "[1/2] Starting Python sidecar..."
cd "$SIDECAR_DIR"
source .venv/bin/activate
python main.py &
SIDECAR_PID=$!

# Wait for sidecar to be ready
echo "Waiting for sidecar to start..."
SIDECAR_READY=false
for _ in {1..10}; do
    if curl -s http://127.0.0.1:8008/api/health > /dev/null 2>&1; then
        echo "Sidecar is ready!"
        SIDECAR_READY=true
        break
    fi
    sleep 1
done

if [ "$SIDECAR_READY" = false ]; then
    echo "Error: Sidecar failed to start within 10 seconds"
    exit 1
fi

# Start Tauri dev
echo "[2/2] Starting Tauri GUI..."
cd "$SCRIPT_DIR"
# tauri dev 結束（關掉 app）時腳本跟著結束，由 EXIT 的 trap 收掉 sidecar。後面不能接 wait：背景的 sidecar 不會自己結束，腳本會停住
npm run tauri dev
