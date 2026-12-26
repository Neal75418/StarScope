"""
app_settings 端點的測試。
"""

from datetime import datetime, timedelta, timezone

import pytest
from unittest.mock import patch, MagicMock

from constants import EarlySignalType, SignalType
from db.models import AppSetting, AppSettingKey, Repo, RepoSnapshot, Signal
from db.soft_delete import include_archived
from utils.time import utc_now, utc_today


class TestGetFetchInterval:
    """GET /api/settings/fetch-interval 的測試。"""

    def test_returns_default_when_not_set(self, client):
        resp = client.get("/api/settings/fetch-interval")
        assert resp.status_code == 200
        assert resp.json()["data"]["interval_minutes"] == 60

    def test_default_is_the_interval_the_scheduler_starts_with(self, client, inert_lifespan):
        """沒設過時設定頁顯示的，就是排程器實際用的間隔：兩邊各寫一份預設值時，排程器可以照另一個間隔跑"""
        shown = client.get("/api/settings/fetch-interval").json()["data"]["interval_minutes"]

        inert_lifespan.start_scheduler.assert_called_once()
        assert inert_lifespan.start_scheduler.call_args.kwargs["fetch_interval_minutes"] == shown

    def test_returns_stored_value(self, client, test_db):
        setting = AppSetting(key=AppSettingKey.FETCH_INTERVAL_MINUTES, value="360")
        test_db.add(setting)
        test_db.commit()
        resp = client.get("/api/settings/fetch-interval")
        assert resp.status_code == 200
        assert resp.json()["data"]["interval_minutes"] == 360


class TestUpdateFetchInterval:
    """PUT /api/settings/fetch-interval 的測試。"""

    def test_updates_interval(self, client):
        resp = client.put("/api/settings/fetch-interval", json={"interval_minutes": 720})
        assert resp.status_code == 200
        assert resp.json()["data"]["interval_minutes"] == 720

    def test_persists_to_db(self, client, test_db):
        client.put("/api/settings/fetch-interval", json={"interval_minutes": 1440})
        setting = test_db.query(AppSetting).filter_by(key=AppSettingKey.FETCH_INTERVAL_MINUTES).first()
        assert setting is not None
        assert setting.value == "1440"

    def test_rejects_invalid_interval(self, client):
        resp = client.put("/api/settings/fetch-interval", json={"interval_minutes": 999})
        assert resp.status_code == 422

    def test_all_valid_intervals_accepted(self, client):
        for minutes in [60, 360, 720, 1440]:
            resp = client.put("/api/settings/fetch-interval", json={"interval_minutes": minutes})
            assert resp.status_code == 200

    def test_scheduler_reschedule_failure_is_logged_not_raised(self, client):
        """排程器重排失敗時，端點照樣成功。"""
        mock_scheduler = MagicMock()
        mock_scheduler.running = True
        mock_scheduler.reschedule_job.side_effect = Exception("scheduler error")
        with patch("services.scheduler.get_scheduler", return_value=mock_scheduler):
            resp = client.put("/api/settings/fetch-interval", json={"interval_minutes": 360})
        assert resp.status_code == 200

    def test_scheduler_not_running_is_skipped(self, client):
        mock_scheduler = MagicMock()
        mock_scheduler.running = False
        with patch("services.scheduler.get_scheduler", return_value=mock_scheduler):
            resp = client.put("/api/settings/fetch-interval", json={"interval_minutes": 360})
        assert resp.status_code == 200
        mock_scheduler.reschedule_job.assert_not_called()

    @staticmethod
    def _rescheduled_triggers(client, interval_minutes: int) -> dict:
        """改間隔，回傳排程器收到的觸發器（job id → trigger）。"""
        mock_scheduler = MagicMock()
        mock_scheduler.running = True
        with patch("services.scheduler.get_scheduler", return_value=mock_scheduler):
            resp = client.put("/api/settings/fetch-interval", json={"interval_minutes": interval_minutes})
        assert resp.status_code == 200
        return {call.args[0]: call.kwargs["trigger"] for call in mock_scheduler.reschedule_job.call_args_list}

    def test_fetch_and_alert_check_both_move_to_the_new_interval(self, client):
        triggers = self._rescheduled_triggers(client, 360)

        assert {job_id: trigger.interval for job_id, trigger in triggers.items()} == {
            "fetch_all_repos": timedelta(minutes=360),
            "check_alerts": timedelta(minutes=360),
        }

    @pytest.mark.parametrize("utc_offset_hours", [-5, 8])
    def test_alert_check_first_runs_one_minute_after_the_change_in_any_timezone(
        self, client, machine_utc_offset, utc_offset_hours
    ):
        machine_utc_offset(utc_offset_hours)

        before = datetime.now(timezone.utc)
        trigger = self._rescheduled_triggers(client, 360)["check_alerts"]
        after = datetime.now(timezone.utc)

        first_run = trigger.get_next_fire_time(None, after)
        assert before + timedelta(minutes=1) <= first_run <= after + timedelta(minutes=1)


class TestGetSnapshotRetention:
    """GET /api/settings/snapshot-retention 的測試。"""

    def test_returns_default_when_not_set(self, client):
        resp = client.get("/api/settings/snapshot-retention")
        assert resp.status_code == 200
        assert resp.json()["data"]["retention_days"] == 90

    def test_returns_stored_value(self, client, test_db):
        setting = AppSetting(key=AppSettingKey.SNAPSHOT_RETENTION_DAYS, value="180")
        test_db.add(setting)
        test_db.commit()
        resp = client.get("/api/settings/snapshot-retention")
        assert resp.json()["data"]["retention_days"] == 180


class TestUpdateSnapshotRetention:
    """PUT /api/settings/snapshot-retention 的測試。"""

    def test_updates_retention(self, client):
        resp = client.put("/api/settings/snapshot-retention", json={"retention_days": 180})
        assert resp.status_code == 200
        assert resp.json()["data"]["retention_days"] == 180

    def test_rejects_below_minimum(self, client):
        resp = client.put("/api/settings/snapshot-retention", json={"retention_days": 29})
        assert resp.status_code == 422

    def test_rejects_above_maximum(self, client):
        resp = client.put("/api/settings/snapshot-retention", json={"retention_days": 731})
        assert resp.status_code == 422

    def test_accepts_boundary_values(self, client):
        for days in [30, 730]:
            resp = client.put("/api/settings/snapshot-retention", json={"retention_days": days})
            assert resp.status_code == 200


class TestGetSignalThresholds:
    """GET /api/settings/signal-thresholds 的測試。"""

    def test_returns_defaults_when_not_set(self, client):
        resp = client.get("/api/settings/signal-thresholds")
        assert resp.status_code == 200
        data = resp.json()["data"]
        assert data["rising_star_min_velocity"] == 10.0
        assert data["sudden_spike_multiplier"] == 3.0
        assert data["breakout_velocity_threshold"] == 2.0
        assert data["viral_hn_min_score"] == 100

    def test_returns_stored_values(self, client, test_db):
        for key, value in [
            (AppSettingKey.SIGNAL_RISING_STAR_MIN_VELOCITY, "20"),
            (AppSettingKey.SIGNAL_SUDDEN_SPIKE_MULTIPLIER, "5"),
            (AppSettingKey.SIGNAL_BREAKOUT_VELOCITY_THRESHOLD, "3"),
            (AppSettingKey.SIGNAL_VIRAL_HN_MIN_SCORE, "200"),
        ]:
            test_db.add(AppSetting(key=key, value=value))
        test_db.commit()
        resp = client.get("/api/settings/signal-thresholds")
        data = resp.json()["data"]
        assert data["rising_star_min_velocity"] == 20.0
        assert data["sudden_spike_multiplier"] == 5.0
        assert data["breakout_velocity_threshold"] == 3.0
        assert data["viral_hn_min_score"] == 200


class TestUpdateSignalThresholds:
    """PUT /api/settings/signal-thresholds 的測試。"""

    def test_updates_all_thresholds(self, client):
        payload = {
            "rising_star_min_velocity": 15.0,
            "sudden_spike_multiplier": 4.0,
            "breakout_velocity_threshold": 3.0,
            "viral_hn_min_score": 150,
        }
        resp = client.put("/api/settings/signal-thresholds", json=payload)
        assert resp.status_code == 200
        data = resp.json()["data"]
        assert data["rising_star_min_velocity"] == 15.0
        assert data["sudden_spike_multiplier"] == 4.0

    def test_partial_update(self, client):
        resp = client.put("/api/settings/signal-thresholds", json={"rising_star_min_velocity": 25.0})
        assert resp.status_code == 200
        assert resp.json()["data"]["rising_star_min_velocity"] == 25.0

    def test_empty_body_is_no_op(self, client):
        resp = client.put("/api/settings/signal-thresholds", json={})
        assert resp.status_code == 200

    def test_rejects_zero_velocity(self, client):
        resp = client.put("/api/settings/signal-thresholds", json={"rising_star_min_velocity": 0})
        assert resp.status_code == 422

    def test_rejects_negative_multiplier(self, client):
        resp = client.put("/api/settings/signal-thresholds", json={"sudden_spike_multiplier": -1.0})
        assert resp.status_code == 422

    def test_rejects_zero_hn_score(self, client):
        resp = client.put("/api/settings/signal-thresholds", json={"viral_hn_min_score": 0})
        assert resp.status_code == 422

    def test_rejects_negative_breakout_threshold(self, client):
        resp = client.put("/api/settings/signal-thresholds", json={"breakout_velocity_threshold": -0.5})
        assert resp.status_code == 422

    @pytest.mark.parametrize(("velocity", "new_minimum", "fires_before", "fires_after"), [
        pytest.param(12.0, 15.0, True, False, id="raised_above_the_velocity"),
        pytest.param(8.0, 5.0, False, True, id="lowered_below_the_velocity"),
    ])
    def test_the_next_detection_uses_the_saved_threshold(
        self, client, test_db, mock_repo, velocity, new_minimum, fires_before, fires_after,
    ):
        """偵測每一輪開頭從資料庫讀門檻：存進去之後的下一次 run_detection 就用新值。"""
        from services.anomaly_detector import AnomalyDetector, run_detection

        # 4000 星：velocity/stars 不到 0.01，新星觸不觸發只看最低 velocity（預設 10）
        test_db.add_all([
            RepoSnapshot(repo_id=mock_repo.id, snapshot_date=utc_today(), stars=4000),
            Signal(repo_id=mock_repo.id, signal_type=SignalType.VELOCITY, value=velocity, calculated_at=utc_now()),
        ])
        test_db.commit()
        rising_before = [s for s in AnomalyDetector().detect_all(test_db)[0] if s.signal_type == EarlySignalType.RISING_STAR]
        assert bool(rising_before) is fires_before, "前提：用預設門檻時的結果"

        resp = client.put("/api/settings/signal-thresholds", json={"rising_star_min_velocity": new_minimum})
        assert resp.status_code == 200

        result = run_detection(test_db)

        assert (EarlySignalType.RISING_STAR in result["by_type"]) is fires_after


class TestClearCache:
    """POST /api/settings/clear-cache 的測試。"""

    def test_returns_ok(self, client):
        resp = client.post("/api/settings/clear-cache")
        assert resp.status_code == 200
        assert resp.json()["data"]["status"] == "ok"


class TestResetAllData:
    """POST /api/settings/reset-data 的測試。"""

    def test_resets_empty_db(self, client):
        resp = client.post("/api/settings/reset-data", json={"confirm": "RESET"})
        assert resp.status_code == 200
        assert resp.json()["data"]["status"] == "reset"
        assert resp.json()["data"]["deleted_repos"] == 0

    def test_deletes_repos_and_returns_count(self, client, test_db, mock_repo):
        resp = client.post("/api/settings/reset-data", json={"confirm": "RESET"})
        assert resp.status_code == 200
        assert resp.json()["data"]["deleted_repos"] == 1
        assert test_db.query(Repo).count() == 0

    def test_the_count_includes_archived_repos(self, client, test_db, mock_repo):
        """封存的也一起刪，回報的數量要算進去。"""
        test_db.add(Repo(owner="a", name="gone", full_name="a/gone", url="https://github.com/a/gone",
                         unstarred_at=utc_now()))
        test_db.commit()

        resp = client.post("/api/settings/reset-data", json={"confirm": "RESET"})

        assert resp.json()["data"]["deleted_repos"] == 2
        assert include_archived(test_db.query(Repo)).count() == 0

    def test_deletes_related_data(self, client, test_db, mock_repo_with_snapshots):
        resp = client.post("/api/settings/reset-data", json={"confirm": "RESET"})
        assert resp.status_code == 200
        assert test_db.query(RepoSnapshot).count() == 0
        assert test_db.query(Repo).count() == 0

    def test_preserves_app_settings(self, client, test_db):
        setting = AppSetting(key=AppSettingKey.FETCH_INTERVAL_MINUTES, value="720")
        test_db.add(setting)
        test_db.commit()
        client.post("/api/settings/reset-data", json={"confirm": "RESET"})
        assert test_db.query(AppSetting).filter_by(key=AppSettingKey.FETCH_INTERVAL_MINUTES).count() == 1

    def test_clears_the_digest_cursor(self, client, test_db):
        # 摘要的三張來源表（情境訊號、早期訊號、已觸發警報）清空後 id 從頭算；游標留著的話，摘要會空到 id 追上舊值為止
        from services.digest import DigestCursor, load_cursor, save_cursor
        save_cursor(DigestCursor(500, 40, 3), test_db)

        client.post("/api/settings/reset-data", json={"confirm": "RESET"})

        test_db.expire_all()
        assert load_cursor(test_db) == (None, None)


class TestDiagnosticsAlertCheckProblem:
    """「最近做完的定時警報檢查」只有時間時，分不出排程沒跑與每輪都有規則沒檢查完：最近一輪沒做完就說出來"""

    @staticmethod
    def _health(failure, failed_rules):
        return lambda: {
            "last_fetch_failure": None, "last_fetch_error": None,
            "last_alert_check": None, "last_backup": None,
            "last_alert_check_failure": failure, "last_alert_check_failed_rules": failed_rules,
        }

    def test_reports_how_many_rules_the_last_round_missed(self, client, monkeypatch):
        monkeypatch.setattr("services.scheduler.get_scheduler_health", self._health(1_700_000_000.0, 2))
        body = client.get("/api/settings/diagnostics").json()["data"]
        assert body["last_alert_check_problem"] == {"at": "2023-11-14T22:13:20+00:00", "failed_rule_count": 2}

    def test_a_round_that_failed_as_a_whole_has_no_rule_count(self, client, monkeypatch):
        monkeypatch.setattr("services.scheduler.get_scheduler_health", self._health(1_700_000_000.0, None))
        body = client.get("/api/settings/diagnostics").json()["data"]
        assert body["last_alert_check_problem"] == {"at": "2023-11-14T22:13:20+00:00", "failed_rule_count": None}

    def test_no_problem_when_the_last_round_completed(self, client, monkeypatch):
        monkeypatch.setattr("services.scheduler.get_scheduler_health", self._health(None, None))
        body = client.get("/api/settings/diagnostics").json()["data"]
        assert body["last_alert_check_problem"] is None


class TestDiagnosticsBackupSurvivesRestart:
    """
    診斷的 last_backup 必須反映檔案系統，不是記憶體旗標——
    否則每次重開 App 都會謊稱「沒有備份」。
    """

    def test_reports_backup_from_disk_even_with_empty_health(self, client, monkeypatch):
        # get_scheduler_health 在函式內 import，要 patch 來源模組
        monkeypatch.setattr("services.scheduler.get_scheduler_health", lambda: {
            "last_fetch_failure": None,
            "last_fetch_error": None, "last_alert_check": None, "last_backup": None,
        })
        monkeypatch.setattr("services.backup.find_latest_backup",
                            lambda *a, **k: datetime(2026, 8, 22, 18, 0, tzinfo=timezone.utc))

        body = client.get("/api/settings/diagnostics").json()["data"]

        assert body["last_backup"] is not None, (
            "記憶體旗標空著就回報沒有備份——但磁碟上有一個"
        )
        assert body["last_backup"].startswith("2026-08-22")

    def test_exposes_whether_a_fetch_is_running_right_now(self, client):
        """前端的「正在從 GitHub 抓取…」除了自己的 promise，也看這個欄位。

        手動觸發撞到排程中的抓取時，POST 立刻回 409，本機 promise 當場結束，
        但抓取還在跑——實測 POST 14ms 就回應，真正的抓取 12 秒後才完成。少了這個
        欄位，畫面在那 12 秒裡會謊稱已完成。
        """
        import asyncio
        from services.scheduler import fetch_all_lock

        assert client.get("/api/settings/diagnostics").json()["data"]["fetch_in_progress"] is False

        async def _while_locked():
            async with fetch_all_lock:
                return client.get("/api/settings/diagnostics").json()["data"]

        assert asyncio.run(_while_locked())["fetch_in_progress"] is True

        # 鎖放掉之後要跟著變回 False，否則按鈕會永遠停用
        assert client.get("/api/settings/diagnostics").json()["data"]["fetch_in_progress"] is False

    def test_reports_none_when_disk_has_no_backup(self, client, monkeypatch):
        monkeypatch.setattr("services.scheduler.get_scheduler_health", lambda: {
            "last_fetch_failure": None,
            "last_fetch_error": None, "last_alert_check": None,
            # 記憶體說有，但磁碟沒有——以磁碟為準
            "last_backup": 1_700_000_000.0,
        })
        monkeypatch.setattr("services.backup.find_latest_backup", lambda *a, **k: None)

        body = client.get("/api/settings/diagnostics").json()["data"]

        assert body["last_backup"] is None


class TestDiagnosticsLastFetch:
    """「最近成功抓取」（儀表板的新鮮度標籤也讀它）：追蹤中的 repo 至少有一半在這個時間之後抓過。

    從快照算：記在記憶體的話，重開 app 就歸零，背景收集器那個行程抓的也看不到。"""

    NOW = datetime(2026, 8, 29, 13, 39, 11)

    def _repo(self, db, name, hours_ago=(), backfilled_hours_ago=None, archived=False):
        """hours_ago：抓取寫下的列各是幾小時前寫的；backfilled_hours_ago：另有一列回填的舊日子，幾小時前補的"""
        repo = Repo(owner="a", name=name, full_name=f"a/{name}", url=f"https://github.com/a/{name}",
                    unstarred_at=self.NOW if archived else None)
        db.add(repo)
        db.flush()
        rows = [(at.date(), at) for at in (self.NOW - timedelta(hours=h) for h in hours_ago)]
        if backfilled_hours_ago is not None:
            rows.append((self.NOW.date() - timedelta(days=30), self.NOW - timedelta(hours=backfilled_hours_ago)))
        db.add_all([RepoSnapshot(repo_id=repo.id, stars=1, forks=0, watchers=0, open_issues=0, snapshot_date=day, fetched_at=at)
                    for day, at in rows])
        db.commit()

    def _shown(self, client):
        """畫面拿到的時間是幾小時前；沒有時是 None。字串一定要標 UTC：不標的話 JS 當成本地時間"""
        raw = client.get("/api/settings/diagnostics").json()["data"]["last_fetch_success"]
        if raw is None:
            return None
        at = datetime.fromisoformat(raw)
        assert at.utcoffset() == timedelta(0)
        return (self.NOW - at.replace(tzinfo=None)) / timedelta(hours=1)

    @pytest.mark.parametrize(("hours_ago", "shown"), [
        pytest.param([1], 1, id="one"),
        pytest.param([1, 1, 1, 300], 1, id="one_that_can_no_longer_be_fetched"),
        pytest.param([1, 1, None], 1, id="one_never_fetched"),
        pytest.param([1, 9, 9], 9, id="only_one_was_refreshed"),
        pytest.param([1, 1, 9, 9, 9], 9, id="stopped_before_reaching_half"),
        pytest.param([1, 2, 9, 9], 2, id="exactly_half"),
        pytest.param([1, None, None], None, id="most_never_fetched"),
        pytest.param([], None, id="nothing_tracked"),
    ])
    def test_is_when_at_least_half_of_the_tracked_repos_had_been_fetched(self, client, test_db, hours_ago, shown):
        for i, hours in enumerate(hours_ago):
            self._repo(test_db, f"r{i}", () if hours is None else (hours,))

        assert self._shown(client) == shown

    def test_counts_repos_not_the_days_they_were_fetched_on(self, client, test_db):
        """同一個 repo 每天一列：三個裡只有一個最近抓過，它前一天那一列不能湊成第二個"""
        self._repo(test_db, "often", (1, 25))
        self._repo(test_db, "stale", (200,))
        self._repo(test_db, "stale-too", (200,))

        assert self._shown(client) == 200

    def test_takes_the_latest_fetch_of_each_repo(self, client, test_db):
        """每個 repo 都留著前幾天的列：算的是最近一次，不是第一次"""
        for i in range(3):
            self._repo(test_db, f"r{i}", (73, 49, 25, 1))

        assert self._shown(client) == 1

    def test_filling_in_history_is_not_a_fetch(self, client, test_db):
        """回填的列 fetched_at 是按下去的時間，但 forks、issue 數都沒有更新"""
        self._repo(test_db, "one", (9,), backfilled_hours_ago=1)

        assert self._shown(client) == 9

    def test_archived_repos_do_not_count(self, client, test_db):
        """封存的不再抓：算進來的話，封存的多了時間就停住，剛封存的又會讓它看起來比較新"""
        self._repo(test_db, "tracked", (5,))
        self._repo(test_db, "just-archived", (1,), archived=True)
        for i in range(3):
            self._repo(test_db, f"archived-{i}", (900,), archived=True)

        assert self._shown(client) == 5


class TestDiagnosticsSnapshotFreshness:
    """「最近快照」要回答『資料多久前寫入』，而不是『距今天午夜多久』。"""

    def test_reports_write_time_not_the_calendar_date(self, client, test_db):
        """取 MAX(snapshot_date) 的話，那是 Date 欄位，序列化成 "2026-08-29" 後
        前端當午夜解析。於是這一格整天增長、午夜歸零，跟收集器有沒有在工作無關：
        當日停滯看起來與健康時一模一樣。實測畫面說「14h」時，
        實際最後一次寫入是 30 分鐘前。"""
        from datetime import date

        repo = Repo(owner="a", name="one", full_name="a/one",
                    url="https://github.com/a/one")
        test_db.add(repo)
        test_db.flush()

        written_at = datetime(2026, 8, 29, 13, 39, 11)
        test_db.add(RepoSnapshot(
            repo_id=repo.id, stars=1, forks=0, watchers=0, open_issues=0,
            snapshot_date=date(2026, 8, 29), fetched_at=written_at,
        ))
        test_db.commit()

        raw = client.get("/api/settings/diagnostics").json()["data"]["last_snapshot_at"]
        parsed = datetime.fromisoformat(raw)

        assert parsed.tzinfo is not None, (
            "沒有時區的字串會被 JS 當本地時間解析：UTC+8 之下年齡變負數，"
            "formatRelativeTime 的 guard 會讓它永遠顯示「剛剛」——"
            "從一個假數字換成另一個假數字"
        )
        assert parsed.replace(tzinfo=None) == written_at, (
            "回報的必須是寫入時刻，不是快照日期的午夜"
        )

    def test_offset_is_utc_and_backfilled_rows_report_their_write_time(self, client, test_db):
        """fetched_at 存的是 naive UTC，回報必須標 +00:00——標成別的時區（例如本機的 +08:00）
        會讓畫面差 8 小時，又是一個看起來合理的假數字。另外要取的是 max(fetched_at)：
        回填舊日期的快照 snapshot_date 較早、fetched_at 較晚，「最近寫入」必須是它。"""
        from datetime import date

        repo = Repo(owner="a", name="one", full_name="a/one", url="https://github.com/a/one")
        test_db.add(repo)
        test_db.flush()
        test_db.add_all([
            RepoSnapshot(repo_id=repo.id, stars=1, forks=0, watchers=0, open_issues=0,
                         snapshot_date=date(2026, 8, 29), fetched_at=datetime(2026, 8, 29, 13, 39, 11)),
            RepoSnapshot(repo_id=repo.id, stars=1, forks=0, watchers=0, open_issues=0,
                         snapshot_date=date(2026, 8, 20), fetched_at=datetime(2026, 8, 29, 14, 0, 0)),
        ])
        test_db.commit()

        raw = client.get("/api/settings/diagnostics").json()["data"]["last_snapshot_at"]
        parsed = datetime.fromisoformat(raw)

        assert parsed.utcoffset() == timedelta(0), "必須是 UTC，不是任何本機時區"
        assert parsed.replace(tzinfo=None) == datetime(2026, 8, 29, 14, 0, 0), \
            "要的是最後一次寫入（回填那筆），不是 snapshot_date 最大那筆"
