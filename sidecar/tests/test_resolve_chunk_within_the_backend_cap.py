"""前端處理首次同步待決清單時一批送 RESOLVE_LOCAL_ONLY_CHUNK 筆，不能超過後端一個請求的上限
RESOLVE_MAX_NAMES_PER_REQUEST：超過的請求整個被拒絕（422），清單永遠處理不完。上限本身為什麼是這個數見
test_star_sync_outcome 的 test_a_resolve_request_fits_in_the_sync_lock。
"""

import re
from pathlib import Path

from services.star_sync import RESOLVE_MAX_NAMES_PER_REQUEST

REPO = Path(__file__).resolve().parents[2]


def test_the_frontend_chunk_is_within_the_backend_cap():
    text = (REPO / "src" / "constants" / "api.ts").read_text(encoding="utf-8")
    found = re.findall(r"export const RESOLVE_LOCAL_ONLY_CHUNK = ([\d_]+);", text)
    assert len(found) == 1
    chunk = int(found[0].replace("_", ""))

    assert 0 < chunk <= RESOLVE_MAX_NAMES_PER_REQUEST
