"""訊號摘要說得出偵測跑過了沒：沒有訊號時，儀表板要分得出「檢查過、沒有」與「還沒檢查過」。

偵測掛在全量抓取的尾巴（App 啟動、定時更新、全部重新整理、launchd 收集器），完成時間記在資料庫：App 重開之後、第一輪抓取跑完之前，
也知道之前檢查過。摘要回跑過了沒、上次檢查了幾個（畫面只需要這兩個）；同步狀態另外帶原字串，前端只比對變了沒、用來重讀摘要。
還沒抓到過星數的 repo 只檢查得到 HN 熱門，不算檢查過。
"""

from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
from sqlalchemy.exc import OperationalError

from constants import ContextSignalType, EarlySignalType
from db.models import AppSettingKey, ContextSignal, EarlySignal, Repo, RepoSnapshot
from services import anomaly_detector
from services.settings import get_setting, set_setting
from utils.time import utc_now, utc_today


def _detection_ran(client) -> bool:
    value: bool = client.get("/api/early-signals/summary").json()["data"]["detection_ran"]
    return value


def _repos_checked(client) -> int:
    value: int = client.get("/api/early-signals/summary").json()["data"]["repos_checked"]
    return value


def _repo(db, full_name: str, *, snapshot: bool = True) -> None:
    """snapshot=False：星標同步剛匯入、抓取還沒成功過的 repo"""
    owner, name = full_name.split("/")
    repo = Repo(owner=owner, name=name, full_name=full_name, url=f"https://github.com/{full_name}")
    db.add(repo)
    db.commit()
    if snapshot:
        db.add(RepoSnapshot(repo_id=repo.id, stars=10, snapshot_date=utc_today()))
        db.commit()


def _each_repo_detects(monkeypatch, detect) -> None:
    """換掉逐個 repo 的偵測：detect(repo) 回傳訊號清單或丟例外（detect_all_counting_checked 逐個接住、寫進日誌就繼續）"""
    monkeypatch.setattr(anomaly_detector.AnomalyDetector, "detect_all_for_repo",
                        staticmethod(lambda repo, **_kwargs: detect(repo)))


def _nothing(_repo) -> list:
    return []


def test_never_ran(client):
    assert _detection_ran(client) is False
    assert _repos_checked(client) == 0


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
    # 偵測器有 bug、每個 repo 都丟例外：detect_all_counting_checked 逐個接住，回來的訊號清單是空的，看起來跟「檢查過、沒有」一樣
    _repo(test_db, "a/one")
    _repo(test_db, "a/two")

    def broken(_repo):
        raise TypeError("bug")
    _each_repo_detects(monkeypatch, broken)

    anomaly_detector.run_detection(test_db)

    assert _detection_ran(client) is False


def test_recorded_when_some_repos_could_be_checked(client, test_db, monkeypatch):
    # 不要求每個 repo 都檢查成功：要求的話，只要有一個 repo 資料壞掉，就一直記不下完成時間
    _repo(test_db, "a/one")
    _repo(test_db, "a/broken")

    def one_broken(repo):
        if repo.full_name == "a/broken":
            raise TypeError("bad data")
        return []
    _each_repo_detects(monkeypatch, one_broken)

    anomaly_detector.run_detection(test_db)

    assert _detection_ran(client) is True
    assert _repos_checked(client) == 1


def test_counts_what_the_last_detection_checked_not_what_is_tracked_now(client, test_db, monkeypatch):
    # 「上次檢查了 N 個」：偵測之後才加入的專案還沒檢查過，不能算進去
    _repo(test_db, "a/one")
    _repo(test_db, "a/two")
    _each_repo_detects(monkeypatch, _nothing)
    anomaly_detector.run_detection(test_db)

    _repo(test_db, "a/three")

    assert _repos_checked(client) == 2


def test_a_repo_without_snapshots_is_not_counted_as_checked(client, test_db, monkeypatch):
    # 還沒抓到過星數：星標同步剛匯入、那一輪抓取又失敗的 repo
    _repo(test_db, "a/one")
    _repo(test_db, "a/new", snapshot=False)
    _each_repo_detects(monkeypatch, _nothing)

    anomaly_detector.run_detection(test_db)

    assert _repos_checked(client) == 1


def test_a_repo_without_snapshots_is_not_counted_even_when_it_is_viral_on_hn(client, test_db):
    # 真的偵測器（不換掉）：沒有快照的 repo 照樣檢查得到 HN 熱門（不需要星數），訊號也存進去；
    # 但「上次檢查了 N 個」說的是看星數變化的檢查，它不算
    _repo(test_db, "a/one")
    _repo(test_db, "a/new", snapshot=False)
    new = test_db.query(Repo).filter(Repo.full_name == "a/new").one()
    now = utc_now()
    test_db.add(ContextSignal(repo_id=new.id, signal_type=ContextSignalType.HACKER_NEWS, external_id="1",
                              title="Show HN: new", url="https://news.ycombinator.com/item?id=1", score=500,
                              published_at=now - timedelta(hours=1), fetched_at=now))
    test_db.commit()

    anomaly_detector.run_detection(test_db)

    saved = test_db.query(EarlySignal).filter(EarlySignal.repo_id == new.id).all()
    assert [s.signal_type for s in saved] == [EarlySignalType.VIRAL_HN]
    assert _repos_checked(client) == 1


def test_not_recorded_when_no_repo_has_snapshots(client, test_db, monkeypatch):
    # 每個都沒有快照：看星數變化的檢查一個都沒做，說「上次檢查了 N 個專案，目前沒有訊號」就錯了
    _repo(test_db, "a/one", snapshot=False)
    _repo(test_db, "a/two", snapshot=False)
    _each_repo_detects(monkeypatch, _nothing)

    anomaly_detector.run_detection(test_db)

    assert _detection_ran(client) is False
    assert _repos_checked(client) == 0


@pytest.mark.parametrize("keys", [
    pytest.param({AppSettingKey.LAST_SIGNAL_DETECTION_AT: "2026-12-01T00:00:00+00:00"}, id="time-only"),
    pytest.param({AppSettingKey.LAST_SIGNAL_DETECTION_CHECKED: "3"}, id="count-only"),
    pytest.param({AppSettingKey.LAST_SIGNAL_DETECTION_AT: "2026-12-01T00:00:00+00:00",
                  AppSettingKey.LAST_SIGNAL_DETECTION_CHECKED: "three"}, id="count-not-a-number"),
    # 上標的 3：str.isdigit() 認得、int() 讀不了
    pytest.param({AppSettingKey.LAST_SIGNAL_DETECTION_AT: "2026-12-01T00:00:00+00:00",
                  AppSettingKey.LAST_SIGNAL_DETECTION_CHECKED: chr(0xB3)}, id="count-superscript-digit"),
])
def test_ran_only_when_both_the_time_and_the_count_were_recorded(client, test_db, keys):
    # 檢查數與完成時間各自 commit，可能只記下一個：沒有完成時間就不知道有沒有做完，
    # 沒有檢查數（或不是數字）就說不出檢查了幾個，兩種都當成還沒檢查過
    for key, value in keys.items():
        set_setting(key, value, test_db)

    assert _detection_ran(client) is False
    assert _repos_checked(client) == 0


def test_not_recorded_without_repos(client, test_db):
    # 沒有 repo 就沒有檢查任何東西：記了的話，之後加入的專案在第一次偵測之前就被說成「上次檢查了 N 個」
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
    # 偵測本身丟例外（逐個 repo 偵測之前的預載查詢失敗；排程接住、記進日誌，不讓整輪抓取算失敗）：沒有檢查完，一樣不能說檢查過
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
    # 重設後加入的專案還沒檢查過：留著舊的時間與檢查數的話，畫面會說「上次檢查了 N 個」
    _repo(test_db, "a/one")
    _each_repo_detects(monkeypatch, _nothing)
    anomaly_detector.run_detection(test_db)
    assert _detection_ran(client) is True

    client.post("/api/settings/reset-data", json={"confirm": "RESET"})

    assert _detection_ran(client) is False
    assert _repos_checked(client) == 0
    assert get_setting(AppSettingKey.LAST_SIGNAL_DETECTION_CHECKED, test_db) is None


def test_sync_status_moves_when_detection_finishes(client, test_db, monkeypatch):
    # 前端每分鐘讀同步狀態、有欄位變了才重讀摘要。一輪抓取裡每個 repo 都剛抓過（30 分鐘內）時快照時間不變，
    # 只有偵測做完：沒有這個欄位的話，畫面要等重新掛載、或下一輪有寫快照的抓取才換成檢查過的說法
    def detection_at() -> str | None:
        value: str | None = client.get("/api/repos/sync/status").json()["data"]["last_signal_detection_at"]
        return value

    assert detection_at() is None
    _repo(test_db, "a/one")
    _each_repo_detects(monkeypatch, _nothing)

    anomaly_detector.run_detection(test_db)

    assert detection_at() == get_setting(AppSettingKey.LAST_SIGNAL_DETECTION_AT, test_db)
    assert detection_at() is not None
