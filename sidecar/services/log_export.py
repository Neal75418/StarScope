"""匯出日誌：讀最近的 log，遮掉家目錄、GitHub 帳號與 token。使用者會把匯出的日誌貼給別人看。"""

import os
import re

from utils.home_path import mask_home_dir

# 約兩萬行（一行平均約 100 位元組）。多數 API 請求都寫兩行 log，使用 app 時很快就上百行。
# 不整個檔都給：匯出檔在 Tauri 裡以數字陣列走 IPC（前端的 src/utils/saveFile.ts），2 MiB 約是 7、8 MB 的 JSON
RECENT_LOG_MAX_BYTES = 2 * 1024 * 1024

# 使用者的 log 檔裡可能留有 1.1.1 與更早的版本寫的行：連結成功那一行的行尾是帳號。只換這一種寫法：
# repo 名稱裡的擁有者（追蹤自己的 repo 時就是帳號）不換，換了就看不出是哪個 repo
_CONNECTED_AS = re.compile(r"(GitHub 已成功連結，帳號: @)\S+")

# log 檔裡也可能留有 token：1.2.0 與更早的版本遇到環境變數的 token 夾著空白或換行時，httpx 的錯誤帶著整個 Authorization 標頭。
# 這句後面整行都遮，不認 token 也不認引號：2021 年 4 月以前發的 token 沒有固定開頭，中間可能夾著換行；
# 錯誤被截短時沒有結尾的引號，用 repr 印的錯誤，開頭的引號前面可能多一個反斜線
_BAD_HEADER_VALUE = re.compile(r"(Illegal header value ).*")
# 第二道：上面那句以外的地方，認 GitHub token 的固定開頭。目前沒有已知會寫出 token 的，擋的是還沒發現的。
# 前面不要求是字的開頭：換行印成 \n 時，緊接在後面的 token 前一個字元是字母 n。
# 長度下限讓名稱剛好像 ghp_tools 的 repo 不被遮掉（固定開頭後面至少有 36 個字元）。
# GitHub App 的 token（ghs_）後半段是 JWT，夾著 . 與 -
_GITHUB_TOKEN = re.compile(r"(?:gh[opusr]|github_pat)_[A-Za-z0-9_]{20,}[A-Za-z0-9_.-]*")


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
    """最後 RECENT_LOG_MAX_BYTES 的 log，家目錄換成 ~，舊版寫下的帳號與 token 換成 ***。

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
    text = _CONNECTED_AS.sub(r"\1***", mask_home_dir(text))
    return _GITHUB_TOKEN.sub("***", _BAD_HEADER_VALUE.sub(r"\1***", text))
