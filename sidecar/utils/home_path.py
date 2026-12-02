"""把文字裡的家目錄換成 ~：匯出的日誌與診斷畫面會被貼給別人看，家目錄路徑帶著帳號名稱。"""

import os
import re


def mask_home_dir(text: str) -> str:
    """家目錄後面接著路徑分隔符的地方換成 ~。

    只換後面接分隔符的：/home/some 不是 /home/someone 的上層，換掉會變成 ~one/...。
    OSError 自己帶檔名（filename／filename2）時，訊息用 repr 印路徑，Windows 的反斜線變成兩個，這種寫法也換。
    家目錄是根目錄（/、C:\\）時不換，不然每一段絕對路徑的開頭都會被換掉。
    """
    home = os.path.expanduser("~").rstrip("/\\")
    if not home or home.endswith(":"):
        return text
    shapes = sorted({home, home.replace("\\", "\\\\")}, key=len, reverse=True)
    return re.sub("(?:" + "|".join(map(re.escape, shapes)) + r")(?=[/\\])", "~", text)
