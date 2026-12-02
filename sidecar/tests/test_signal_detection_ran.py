"""訊號摘要說得出偵測跑過了沒：沒有訊號時，儀表板要分得出「檢查過、沒有」與「還沒檢查過」。

偵測掛在全量抓取的尾巴（App 啟動、定時更新、全部重新整理、launchd 收集器），完成時間記在資料庫：App 重開之後、第一輪抓取跑完之前，
也知道之前檢查過。摘要只回跑過了沒（畫面只需要這個）；同步狀態另外帶原字串，前端只比對變了沒、用來重讀摘要。
"""

from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
from sqlalchemy.exc import OperationalError

from db.models import AppSettingKey, Repo
from services import anomaly_detector
from services.settings import get_setting


def _detection_ran(client) -> bool:
    value: bool = client.get("/api/early-signals/summary").json()["data"]["detection_ran"]
    return value


def _repo(db, full_name: str) -> None:
    owner, name = full_name.split("/")
    db.add(Repo(owner=owner, name=name, full_name=full_name, url=f"https://github.com/{full_name}"))
    db.commit()


def _each_repo_detects(monkeypatch, detect) -> None:
    """換掉逐個 repo 的偵測：detect(repo) 回傳訊號清單或丟例外（detect_all 逐個接住、記一行就繼續）"""
    monkeypatch.setattr(anomaly_detector.AnomalyDetector, "detect_all_for_repo",
                        staticmethod(lambda repo, _db, **_kwargs: detect(repo)))


def _nothing(_repo) -> list:
    return []


def test_never_ran(client):
    assert _detection_ran(client) is False


def test_records_when_detection_finished(client, test_db, monkeypatch):
    _repo(test_db, "a/one")
    _each_repo_detects(monkeypatch, _nothing)
    before = datetime.now(timezone.utc)

    anomaly_detector.run_detection(test_db)

    assert _detection_ran(client) is True
    recorded = get_setting(AppSettingKey.LAST_SIGNAL_DETECTION_AT, test_db)
    assert recorded is not None
    # 帶時區：查問題時讀到的是哪個時區不用猜（utc_now() 是 naive UTC）
    at = datetime.fromisoformat(recorded)
    assert at.tzinfo is not None
    assert before - timedelta(seconds=1) <= at <= datetime.now(timezone.utc)


def test_not_recorded_when_no_repo_could_be_checked(client, test_db, monkeypatch):
    # 偵測器有 bug、每個 repo 都丟例外：detect_all 逐個接住，回來的是空的，看起來跟「檢查過、沒有」一樣
    _repo(test_db, "a/one")
    _repo(test_db, "a/two")

    def broken(_repo):
        raise TypeError("bug")
    _each_repo_detects(monkeypatch, broken)

    anomaly_detector.run_detection(test_db)

    assert _detection_ran(client) is False


def test_recorded_when_some_repos_could_be_checked(client, test_db, monkeypatch):
    # 不要求全部成功：一個資料壞掉的 repo 會讓畫面一直說還沒檢查過
    _repo(test_db, "a/one")
    _repo(test_db, "a/broken")

    def one_broken(repo):
        if repo.full_name == "a/broken":
            raise TypeError("bad data")
        return []
    _each_repo_detects(monkeypatch, one_broken)

    anomaly_detector.run_detection(test_db)

    assert _detection_ran(client) is True


def test_not_recorded_without_repos(client, test_db):
    # 沒有 repo 就沒有檢查任何東西：記了的話，之後加入的專案在第一次偵測之前就被說成「已檢查 N 個」
    # （例如重設資料時剛好有一輪抓取在途中，而那一輪的請求失敗時：重設清掉時間之後，那一輪的偵測掃到 0 個 repo）
    anomaly_detector.run_detection(test_db)

    assert _detection_ran(client) is False


def test_not_recorded_when_the_signals_could_not_be_saved(client, test_db, monkeypatch):
    # 偵測到了但存不進去：畫面上一樣沒有訊號，說「檢查過、沒有」就錯了
    _repo(test_db, "a/one")
    _each_repo_detects(monkeypatch, lambda _repo: [SimpleNamespace(signal_type="sudden_spike")])
    monkeypatch.setattr(anomaly_detector, "save_detected_signals", lambda signals, db: None)

    anomaly_detector.run_detection(test_db)

    assert _detection_ran(client) is False


def test_not_recorded_when_detection_failed(client, test_db, monkeypatch):
    # 偵測本身丟例外（逐個 repo 偵測之前的預載查詢失敗；排程那邊接住、只記一行）：沒有檢查完，一樣不能說檢查過
    _repo(test_db, "a/one")

    def boom(*_args, **_kwargs):
        raise RuntimeError("boom")
    monkeypatch.setattr(anomaly_detector, "build_signal_map", boom)

    with pytest.raises(RuntimeError):
        anomaly_detector.run_detection(test_db)

    assert _detection_ran(client) is False


def test_detection_still_reports_its_result_when_the_time_cannot_be_recorded(test_db, monkeypatch):
    # 訊號已經存進去了，只是時間記不下：不能讓排程把整次偵測報成失敗
    _repo(test_db, "a/one")
    _each_repo_detects(monkeypatch, _nothing)

    def fail(*_args, **_kwargs):
        raise OperationalError("UPDATE app_settings", {}, Exception("database is locked"))
    monkeypatch.setattr(anomaly_detector, "set_setting", fail)

    result = anomaly_detector.run_detection(test_db)

    assert result["save_failed"] is False


def test_reset_data_forgets_that_detection_ran(client, test_db, monkeypatch):
    # 重設後加入的專案還沒檢查過：留著舊的時間的話，畫面會說「已檢查 N 個」
    _repo(test_db, "a/one")
    _each_repo_detects(monkeypatch, _nothing)
    anomaly_detector.run_detection(test_db)
    assert _detection_ran(client) is True

    client.post("/api/settings/reset-data", json={"confirm": "RESET"})

    assert _detection_ran(client) is False


def test_sync_status_moves_when_detection_finishes(client, test_db, monkeypatch):
    # 前端每分鐘讀同步狀態、有欄位變了才重讀摘要。一輪抓取裡每個 repo 都剛抓過（30 分鐘內）時快照時間不變，
    # 只有偵測做完：沒有這個欄位的話，畫面要等重新掛載、或下一輪有寫快照的抓取才換成「已檢查」
    def detection_at() -> str | None:
        value: str | None = client.get("/api/repos/sync/status").json()["data"]["last_signal_detection_at"]
        return value

    assert detection_at() is None
    _repo(test_db, "a/one")
    _each_repo_detects(monkeypatch, _nothing)

    anomaly_detector.run_detection(test_db)

    assert detection_at() == get_setting(AppSettingKey.LAST_SIGNAL_DETECTION_AT, test_db)
    assert detection_at() is not None
