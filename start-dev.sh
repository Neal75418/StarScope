#!/bin/bash
# StarScope 開發環境的啟動腳本
# 在背景啟動 Python sidecar（後端），再在前景跑 Tauri GUI（前端）

set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SIDECAR_DIR="$SCRIPT_DIR/sidecar"

# cleanup：腳本結束時收掉 sidecar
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
    # 讀輸出的那端已經關掉時，寫不出去的字 bash 3.2 會留在自己的輸出緩衝（主流程更早寫不出去的字也在），
    # 之後 fork 出去的 $(jobs -rp) 會連它一起印出來，下面看 job 表的檢查就一直以為 sidecar 還在、白等滿約 10 秒。
    # 對 /dev/null 印一次 echo 會把整個緩衝沖掉（printf '' 不會）；只在 bash 3.2 量過，bash 5.2 本來就不會留
    echo -n >/dev/null
    # 結束後被 bash 收走的 sidecar，PID 可能已換人，不能再對它送任何訊號：
    # 結束了沒有看 bash 的 job 表（jobs -r），判斷本身不送訊號；TERM 用 job 編號送（kill %1），由 bash 跳過已經收走的行程。
    # 腳本裡的背景工作只有 sidecar 一個，所以它是 %1；jobs -r 列不出任何工作就是它已經結束
    if [ -n "$SIDECAR_PID" ] && [ -n "$(jobs -rp)" ]; then
        kill %1 2>/dev/null || true
        # 等它結束，每 0.2 秒先看 job 表、它還在執行才補送一次 TERM：緊接著背景啟動送出的 TERM 偶爾沒有效果，
        # sidecar 之後照樣跑起來（讀輸出的那端在啟動途中關掉，SIGPIPE 落在啟動後第一個 echo 時就會這樣）。
        # uvicorn 重複收到 TERM 只是再設一次 should_exit，不會打斷正常關閉。
        # 最多等約 10 秒，到了也不 kill -9：uvicorn 收到 TERM 後要等進行中的請求回完、lifespan 的關閉跑完才結束，
        # 不能從中打斷；熱重載模式下 kill -9 只殺得到 reloader，worker 收不到 TERM 會留下來。
        # 到時還佔著 8008 的，下次啟動時清 8008 那行會收掉
        for _ in {1..50}; do
            sleep 0.2
            [ -n "$(jobs -rp)" ] || break
            kill %1 2>/dev/null || break
        done
    fi
    exit "$status"
}
trap cleanup EXIT
trap 'cleanup 130' INT
trap 'cleanup 143' TERM

# 清掉正在 8008 上 LISTEN 的行程（只選 LISTEN：連到 8008 的瀏覽器、app 不能被 kill -9）
lsof -tiTCP:8008 -sTCP:LISTEN | xargs kill -9 2>/dev/null || true

echo "=== Starting StarScope Development Environment ==="

# 確認 sidecar 的 venv 存在
if [ ! -d "$SIDECAR_DIR/.venv" ]; then
    echo "Error: Virtual environment not found. Please run:"
    # 版本以 repo 根目錄的 .python-version 為準（系統 python3 在 macOS 是 3.9，缺 StrEnum）
    echo "  cd $SIDECAR_DIR && python$(cat "$SCRIPT_DIR/.python-version") -m venv .venv && source .venv/bin/activate && pip install -r requirements-dev.txt pyinstaller -c constraints.txt"
    exit 1
fi

# 在背景啟動 sidecar
echo "[1/2] Starting Python sidecar..."
cd "$SIDECAR_DIR"
source .venv/bin/activate
python main.py &
SIDECAR_PID=$!

# 等 sidecar 就緒（/api/health 有回應），最多約 10 秒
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

# 啟動 Tauri 開發模式
echo "[2/2] Starting Tauri GUI..."
cd "$SCRIPT_DIR"
# tauri dev 結束（關掉 app）時腳本跟著結束，由 EXIT 的 trap 收掉 sidecar。後面不能接 wait：背景的 sidecar 不會自己結束，腳本會停住
npm run tauri dev
