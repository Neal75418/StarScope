"""匯出日誌：讀最近的 log，遮掉家目錄與 GitHub 帳號。使用者會把匯出的日誌貼給別人看。"""

import os
import re

from utils.home_path import mask_home_dir

# 約兩萬行（一行平均約 100 位元組）。多數 API 請求都寫兩行 log，使用 app 時很快就上百行。
# 不整個檔都給：匯出檔在 Tauri 裡以數字陣列走 IPC（前端的 src/utils/saveFile.ts），2 MiB 約是 7、8 MB 的 JSON
RECENT_LOG_MAX_BYTES = 2 * 1024 * 1024

# 1.1.1 與更早的版本連結成功時寫的那一行帶著帳號（在行尾），現在不寫了，但舊的 log 還留著。只換這一種寫法：
# repo 名稱裡的擁有者（追蹤自己的 repo 時就是帳號）不換，換了就看不出是哪個 repo
_CONNECTED_AS = re.compile(r"(GitHub 已成功連結，帳號: @)\S+")


def _tail(path: str, max_bytes: int) -> tuple[bytes, bool]:
    """檔案最後至多 max_bytes 個位元組，從完整的一行開始；第二個值是有沒有讀到檔頭（整個檔都在裡面）。

    截出來的範圍裡沒有換行（最後一行比 max_bytes 還長）時得到空的。
    """
    with open(path, "rb") as f:
        size = f.seek(0, os.SEEK_END)
        if size <= max_bytes:
            f.seek(0)
            return f.read(), True
        # 多讀截斷處的前一個位元組：它是換行的話，截斷處剛好是一行的開頭，那一行留著
        f.seek(size - max_bytes - 1)
        data = f.read(max_bytes + 1)
    newline = data.find(b"\n")
    return (data[newline + 1:] if newline != -1 else b""), False


def read_recent_log(log_file: str) -> str:
    """最後 RECENT_LOG_MAX_BYTES 的 log，家目錄換成 ~、舊版寫下的帳號換成 ***。

    剛輪替過的時候目前的檔很短：整個檔都讀到了還有額度，就從前一個輪替檔（.1）的結尾補。
    目前的檔被截斷時不補，前一個檔的結尾跟截出來的開頭中間隔著被丟掉的那段。
    """
    current, whole = _tail(log_file, RECENT_LOG_MAX_BYTES)
    previous_file = f"{log_file}.1"
    earlier = b""
    if whole and os.path.exists(previous_file):
        earlier, _ = _tail(previous_file, RECENT_LOG_MAX_BYTES - len(current))
    # 照寫入的編碼解（logging_config 的 RotatingFileHandler 用 UTF-8）
    text = (earlier + current).decode("utf-8", errors="ignore")
    return _CONNECTED_AS.sub(r"\1***", mask_home_dir(text))
