"""/api/digest：GET 取這批、POST 推進游標；游標只進不退。"""

from datetime import timedelta

from constants import ContextSignalType, EarlySignalSeverity, EarlySignalType
from db.models import ContextSignal, EarlySignal
from utils.time import utc_now


def _add_release(db, repo, external_id):
    row = ContextSignal(repo_id=repo.id, signal_type=ContextSignalType.RELEASE,
                        external_id=external_id, title=f"v{external_id}",
                        url="https://example.com", published_at=utc_now())
    db.add(row)
    db.commit()
    return row


def test_get_returns_the_batch_and_cursor(client, test_db, mock_repo):
    row = _add_release(test_db, mock_repo, "1")

    data = client.get("/api/digest").json()["data"]

    assert [i["key"] for i in data["items"]] == [f"release:{row.id}"]
    assert data["cursor"]["context_signal_id"] == row.id
    assert data["last_seen_at"] is None
    assert data["other_total"] == 1


def test_a_signal_has_every_field_the_signals_endpoint_returns(client, test_db, mock_repo):
    """摘要與訊號清單用同一個前端函式（formatSignalDescription）套文案：缺了文案要用的欄位，那一則就退回英文說明"""
    test_db.add(EarlySignal(
        id=7,  # 跟 repo_id 不同，兩欄互相填錯才看得出來
        repo_id=mock_repo.id, signal_type=EarlySignalType.VIRAL_HN, severity=EarlySignalSeverity.HIGH,
        description="d", velocity_value=300.0, baseline_value=40.0, star_count=5000, context_title="Show HN: thing",
        percentile_rank=85.0, detected_at=utc_now(), expires_at=utc_now() + timedelta(days=3),
    ))
    test_db.commit()

    [item] = client.get("/api/digest").json()["data"]["items"]
    [listed] = client.get("/api/early-signals/").json()["data"]["signals"]

    assert item["signal"] == listed
    # 沒按掉的訊號只有這一欄是空的：其他欄位都有值，少帶哪一欄上面那行都會紅
    assert [field for field, value in listed.items() if value is None] == ["acknowledged_at"]
    # 兩邊的回應用同一個 schema（EarlySignalResponse），從那裡拿掉欄位時兩邊一起少：文案要用的四個另外守
    assert {"velocity_value", "star_count", "baseline_value", "context_title"} <= listed.keys()


def test_seen_hides_the_batch_next_time(client, test_db, mock_repo):
    _add_release(test_db, mock_repo, "1")
    data = client.get("/api/digest").json()["data"]

    client.post("/api/digest/seen", json={"cursor": data["cursor"]})
    again = client.get("/api/digest").json()["data"]

    assert again["items"] == []
    assert again["last_seen_at"].endswith("+00:00")


def test_row_written_between_get_and_post_still_shows_next_time(client, test_db, mock_repo):
    _add_release(test_db, mock_repo, "1")
    cursor = client.get("/api/digest").json()["data"]["cursor"]
    late = _add_release(test_db, mock_repo, "2")  # collector 在使用者看的時候寫進來

    client.post("/api/digest/seen", json={"cursor": cursor})

    keys = [i["key"] for i in client.get("/api/digest").json()["data"]["items"]]
    assert keys == [f"release:{late.id}"]


def test_seen_never_moves_the_cursor_backwards(client, test_db, mock_repo):
    _add_release(test_db, mock_repo, "1")
    cursor = client.get("/api/digest").json()["data"]["cursor"]
    client.post("/api/digest/seen", json={"cursor": cursor})

    resp = client.post("/api/digest/seen", json={"cursor": {
        "context_signal_id": 0, "early_signal_id": 0, "triggered_alert_id": 0}})

    assert resp.json()["data"]["context_signal_id"] == cursor["context_signal_id"]
    assert client.get("/api/digest").json()["data"]["items"] == []


def test_seen_rejects_negative_ids(client):
    resp = client.post("/api/digest/seen", json={"cursor": {
        "context_signal_id": -1, "early_signal_id": 0, "triggered_alert_id": 0}})

    assert resp.status_code == 422


def test_seen_with_ids_beyond_what_exists_is_clamped(client, test_db, mock_repo):
    # 送錯或 reset 之後送來的舊 cursor：寫進去的話摘要會空到 id 追上它；
    # 超出 SQLite INTEGER 的值更會讓之後每次 GET 都 500
    client.post("/api/digest/seen", json={"cursor": {
        "context_signal_id": 2**63, "early_signal_id": 10**9, "triggered_alert_id": 0}})

    row = _add_release(test_db, mock_repo, "1")
    resp = client.get("/api/digest")

    assert resp.status_code == 200
    assert [i["key"] for i in resp.json()["data"]["items"]] == [f"release:{row.id}"]
