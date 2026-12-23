"""Feed API 端點測試。generate 以 patch generate_feed 隔離，不打真 API。"""
import asyncio
import json
from datetime import date
from unittest.mock import AsyncMock, patch

import pytest

from db.models import FeedCandidate, FeedItem, Interest, InterestKind, SeenRepo
from services.feed_generator import InterestsRejectedError, generate_feed, is_feed_generated
from services.github import GitHubAPIError

TODAY = date(2026, 8, 1)


def _seed_item(db, gid=1, full_name="a/one", feedback=None):
    cand = FeedCandidate(github_id=gid, full_name=full_name, owner="a",
                         name=full_name.split("/")[1],
                         url=f"https://github.com/{full_name}",
                         stars=100, forks=2, topics=json.dumps(["tauri"]))
    db.add(cand)
    db.flush()
    item = FeedItem(candidate_id=cand.id, feed_date=TODAY, score=2.5,
                    reason_json=json.dumps({"matched": ["topic:tauri"],
                                            "stars": 100, "age_days": 45,
                                            "pushed_at": "2026-07-31T14:43:41Z"}),
                    feedback=feedback)
    db.add(item)
    db.add(SeenRepo(github_id=gid, full_name=full_name))
    db.commit()
    return item


def test_get_feed_empty(client):
    resp = client.get("/api/feed", params={"feed_date": "2026-08-01"})
    assert resp.status_code == 200
    assert resp.json()["data"]["items"] == []


def test_get_feed_says_there_are_no_interests(client):
    """沒有興趣時前端不自動產生、空的時說去新增興趣：要從這裡知道有沒有"""
    resp = client.get("/api/feed", params={"feed_date": "2026-08-01"})
    assert resp.json()["data"]["has_interests"] is False


def test_get_feed_says_there_are_interests(client, test_db):
    test_db.add(Interest(term="rust", kind=InterestKind.TOPIC, weight=2))
    test_db.commit()
    resp = client.get("/api/feed", params={"feed_date": "2026-08-01"})
    assert resp.json()["data"]["has_interests"] is True


class _NothingFound:
    async def search_repos(self, **_kwargs):
        return {"items": [], "total_count": 0}


def test_get_feed_says_whether_today_was_generated(client, test_db):
    """有興趣、今天卻是空的時，前端看它決定要不要產生：產生過（一筆都沒寫）就不再產生"""
    test_db.add(Interest(term="rust", kind=InterestKind.TOPIC, weight=2))
    test_db.commit()

    def generated(feed_date: str) -> object:
        return client.get("/api/feed", params={"feed_date": feed_date}).json()["data"]["generated"]

    assert generated("2026-08-01") is False
    asyncio.run(generate_feed(test_db, _NothingFound(), TODAY))
    assert generated("2026-08-01") is True
    assert generated("2026-08-02") is False

    test_db.add(Interest(term="go", kind=InterestKind.TOPIC, weight=2))
    test_db.commit()
    assert generated("2026-08-01") is False


class _EveryTermRejected:
    async def search_repos(self, **_kwargs):
        raise GitHubAPIError("Validation Failed", status_code=422)


def test_get_feed_says_every_interest_was_rejected_today(client, test_db):
    """前端看它直接說到設定頁改興趣、不再產生。generated 照樣是 false：說成產生過的話，畫面會說今天沒有新的推薦"""
    test_db.add(Interest(term="user:nobody-here", kind=InterestKind.KEYWORD, weight=2))
    test_db.commit()

    def read(feed_date: str) -> tuple[object, object]:
        data = client.get("/api/feed", params={"feed_date": feed_date}).json()["data"]
        return data["interests_rejected"], data["generated"]

    assert read("2026-08-01") == (False, False)
    with pytest.raises(InterestsRejectedError):
        asyncio.run(generate_feed(test_db, _EveryTermRejected(), TODAY))
    assert read("2026-08-01") == (True, False)
    assert read("2026-08-02") == (False, False)

    test_db.add(Interest(term="go", kind=InterestKind.TOPIC, weight=2))
    test_db.commit()
    assert read("2026-08-01") == (False, False)


def test_reset_data_lets_today_be_generated_again(client, test_db):
    """追蹤清單清空後，之前因為已在追蹤而沒推薦的專案可以推了：記號留著的話今天不會再產生"""
    test_db.add(Interest(term="rust", kind=InterestKind.TOPIC, weight=2))
    test_db.commit()
    asyncio.run(generate_feed(test_db, _NothingFound(), TODAY))
    assert is_feed_generated(test_db, TODAY)

    client.post("/api/settings/reset-data", json={"confirm": "RESET"})

    assert not is_feed_generated(test_db, TODAY)


def test_generate_with_every_interest_rejected_says_so_with_a_code(client):
    """每個興趣都被 GitHub 拒收：400＋code，前端說到設定頁改興趣（4xx 前端也不會自動重試）"""
    with patch("routers.feed.generate_feed", new=AsyncMock(side_effect=InterestsRejectedError())):
        resp = client.post("/api/feed/generate")
    assert resp.status_code == 400
    assert resp.json()["code"] == "INTERESTS_REJECTED"


def test_generate_failure_from_github_is_answered_by_the_global_handler(client):
    """每個搜尋都失敗時 generate_feed 拋出的錯誤，由全域 handler 回 502＋code，前端才說得出原因"""
    with patch("routers.feed.generate_feed",
               new=AsyncMock(side_effect=GitHubAPIError("bad credentials", status_code=401))):
        resp = client.post("/api/feed/generate")
    assert resp.status_code == 502
    assert resp.json()["code"] == "GITHUB_AUTH_FAILED"


def test_get_feed_returns_items_with_reason(client, test_db):
    _seed_item(test_db)
    resp = client.get("/api/feed", params={"feed_date": "2026-08-01"})
    items = resp.json()["data"]["items"]
    assert len(items) == 1
    assert items[0]["full_name"] == "a/one"
    assert items[0]["reason"]["matched"] == ["topic:tauri"]
    assert items[0]["topics"] == ["tauri"]


def test_get_feed_query_count_does_not_grow_with_the_items(client, test_db, count_queries):
    """每則推薦的候選資料跟著推薦一起讀，不是每則各查一次。"""
    def read_feed() -> tuple[int, list[str]]:
        # 還有變數留著候選的話，多出來的查詢會量不到（見 conftest 的 count_queries）。現在沒有變數留著，這行是保險
        test_db.expunge_all()
        with count_queries() as statements:
            items = client.get("/api/feed", params={"feed_date": "2026-08-01"}).json()["data"]["items"]
        return len(statements), [item["full_name"] for item in items]

    _seed_item(test_db, gid=1, full_name="a/one")
    one_item, names = read_feed()
    assert names == ["a/one"]

    for gid in range(2, 6):
        _seed_item(test_db, gid=gid, full_name=f"a/n{gid}")
    five_items, names = read_feed()
    assert sorted(names) == ["a/n2", "a/n3", "a/n4", "a/n5", "a/one"]

    assert five_items == one_item


def test_get_feed_exposes_pushed_at_for_liveness_judgement(client, test_db):
    # 「這專案還活著嗎」是決定要不要追蹤的關鍵；pushed_at 早就寫在 reason_json，
    # 這個測試釘住它必須被輸出給前端。
    _seed_item(test_db)
    items = client.get("/api/feed", params={"feed_date": "2026-08-01"}).json()["data"]["items"]
    assert items[0]["reason"]["pushed_at"] == "2026-07-31T14:43:41Z"


def test_get_feed_pushed_at_is_none_when_absent(client, test_db):
    # 舊資料或 GitHub 未回傳 pushed_at 時不得炸掉，回 None 即可。
    cand = FeedCandidate(github_id=9, full_name="b/two", owner="b", name="two",
                         url="https://github.com/b/two", stars=5, forks=0)
    test_db.add(cand)
    test_db.flush()
    test_db.add(FeedItem(candidate_id=cand.id, feed_date=TODAY, score=1.0,
                         reason_json=json.dumps({"matched": [], "stars": 5})))
    test_db.commit()
    items = client.get("/api/feed", params={"feed_date": "2026-08-01"}).json()["data"]["items"]
    assert items[0]["reason"]["pushed_at"] is None


def test_get_feed_invalid_date_422(client):
    assert client.get("/api/feed", params={"feed_date": "not-a-date"}).status_code == 422


def test_get_feed_defaults_to_local_today_not_utc(client, test_db):
    # feed_date 的預設值必須來自 local_today()，而不是 UTC 日期
    # （兩者在時區偏移的時段會錯配，見 utils/time.local_today 的說明）。
    _seed_item(test_db)  # feed_date=TODAY=2026-08-01
    with patch("routers.feed.local_today", return_value=TODAY):
        resp = client.get("/api/feed")
    assert resp.json()["data"]["feed_date"] == "2026-08-01"
    assert len(resp.json()["data"]["items"]) == 1


def test_generate_calls_pipeline(client):
    with patch("routers.feed.generate_feed", new=AsyncMock(return_value=7)) as mock_gen:
        resp = client.post("/api/feed/generate")
    assert resp.status_code == 200
    assert resp.json()["data"]["generated"] == 7
    mock_gen.assert_awaited_once()


def test_generate_uses_local_today_as_feed_date(client):
    # trigger_generate 的 feed_date 同樣必須來自 local_today()
    with patch("routers.feed.local_today", return_value=TODAY), \
         patch("routers.feed.generate_feed", new=AsyncMock(return_value=3)) as mock_gen:
        resp = client.post("/api/feed/generate")
    assert resp.json()["data"]["feed_date"] == "2026-08-01"
    _db_arg, _github_arg, feed_date_arg = mock_gen.call_args.args
    assert feed_date_arg == TODAY


def test_feedback_dismiss_marks_seen_dismissed(client, test_db):
    item = _seed_item(test_db)
    resp = client.post(f"/api/feed/items/{item.id}/feedback",
                       json={"action": "dismissed"})
    assert resp.status_code == 200
    assert resp.json()["data"]["feedback"] == "dismissed"
    assert test_db.query(SeenRepo).one().dismissed is True


def test_feedback_starred(client, test_db):
    item = _seed_item(test_db)
    resp = client.post(f"/api/feed/items/{item.id}/feedback",
                       json={"action": "starred"})
    assert resp.json()["data"]["feedback"] == "starred"


def test_feedback_invalid_action_422(client, test_db):
    item = _seed_item(test_db)
    assert client.post(f"/api/feed/items/{item.id}/feedback",
                       json={"action": "meh"}).status_code == 422


def test_feedback_missing_item_404(client):
    assert client.post("/api/feed/items/999/feedback",
                       json={"action": "dismissed"}).status_code == 404


# --- 點開記錄與成效統計 ---


def test_opened_records_first_click_and_does_not_overwrite(client, test_db):
    """重複點只留第一次的時間。

    保留的資訊是「這則 feed 多久之後首次引起興趣」；若每次點都覆蓋，
    那個間隔就變成「最後一次點」，完全是另一件事。
    """
    item = _seed_item(test_db)
    assert client.post(f"/api/feed/items/{item.id}/opened").status_code == 200

    test_db.expire_all()
    row = test_db.get(FeedItem, item.id)
    assert row is not None
    first = row.opened_at
    assert first is not None

    assert client.post(f"/api/feed/items/{item.id}/opened").status_code == 200
    test_db.expire_all()
    row = test_db.get(FeedItem, item.id)
    assert row is not None
    assert row.opened_at == first


def test_opened_and_feedback_coexist(client, test_db):
    """點開與加入必須能並存。

    這是「點開」不共用 feedback 欄位的全部理由：先點開看一眼、再決定要不要加，
    是最常見的路徑。共用一欄的話，加入會把點開記錄蓋掉，等於自己弄丟資料。
    """
    item = _seed_item(test_db)
    client.post(f"/api/feed/items/{item.id}/opened")
    client.post(f"/api/feed/items/{item.id}/feedback", json={"action": "starred"})

    test_db.expire_all()
    row = test_db.get(FeedItem, item.id)
    assert row is not None
    assert row.opened_at is not None, "加入追蹤不該抹掉點開記錄"
    assert row.feedback == "starred"


def test_opened_missing_item_404(client):
    assert client.post("/api/feed/items/999/opened").status_code == 404


def test_stats_counts_every_action_type(client, test_db):
    from utils.time import local_today

    today = local_today()
    opened = _seed_item(test_db, gid=11, full_name="a/opened")
    opened.feed_date = today
    starred = _seed_item(test_db, gid=12, full_name="a/starred", feedback="starred")
    starred.feed_date = today
    dismissed = _seed_item(test_db, gid=13, full_name="a/dismissed", feedback="dismissed")
    dismissed.feed_date = today
    test_db.commit()
    client.post(f"/api/feed/items/{opened.id}/opened")

    data = client.get("/api/feed/stats", params={"days": 30}).json()["data"]
    assert data == {"days": 30, "shown": 3, "opened": 1, "starred": 1, "dismissed": 1}


def test_stats_window_includes_the_oldest_day_and_excludes_the_one_before(client, test_db):
    """視窗邊界：days=7 要涵蓋今天在內的 7 個日曆日，第 8 天要被排除。

    差一天的錯誤在這種統計上不會報錯，只會讓數字悄悄偏掉。
    """
    from datetime import timedelta

    from utils.time import local_today

    today = local_today()
    inside = _seed_item(test_db, gid=21, full_name="a/inside")
    inside.feed_date = today - timedelta(days=6)
    outside = _seed_item(test_db, gid=22, full_name="a/outside")
    outside.feed_date = today - timedelta(days=7)
    test_db.commit()

    data = client.get("/api/feed/stats", params={"days": 7}).json()["data"]
    assert data["shown"] == 1
