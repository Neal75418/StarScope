"""後端 star 寫入的間隔，前端也用來替逐筆加星的請求加長逾時：兩邊要是同一個數字。

前端的逾時每筆多給這個間隔，才保證「沒有間隔時做得完的，有了間隔照樣做得完」；
後端改了間隔、前端沒跟著改，筆數多的批次就會在伺服器還在做的時候先顯示失敗。
"""

import re
from pathlib import Path

from services.github import STAR_WRITE_MIN_INTERVAL_SECONDS

REPO = Path(__file__).resolve().parents[2]


def test_frontend_allows_the_same_write_interval_as_the_backend():
    text = (REPO / "src" / "constants" / "api.ts").read_text(encoding="utf-8")
    found = re.findall(r"export const STAR_WRITE_INTERVAL_MS = ([\d_]+);", text)
    assert len(found) == 1
    assert int(found[0].replace("_", "")) == round(STAR_WRITE_MIN_INTERVAL_SECONDS * 1000)
