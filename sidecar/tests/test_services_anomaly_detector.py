"""
services/anomaly_detector.py（異常偵測服務）的測試。
"""

import dataclasses
import inspect

import pytest
from datetime import date, datetime, time, timedelta
from typing import Any

from db.models import (
    AppSetting,
    AppSettingKey,
    Repo,
    RepoSnapshot,
    Signal,
    EarlySignal,
    ContextSignal,
)
from constants import (
    SignalType,
    EarlySignalType,
    EarlySignalSeverity,
    ContextSignalType,
)
from services.analyzer import SIGNAL_SNAPSHOT_LOOKBACK_DAYS, _snapshot_pair, calculate_signals
from services.anomaly_detector import (
    AnomalyDetector,
    DetectionThresholds,
    _build_active_severity_map,
    _build_hn_signal_map,
    _build_prev_weeks_span_map,
    _build_snapshot_maps,
    _build_velocity_values,
    load_thresholds,
    run_detection,
    BREAKOUT_SEVERITY_HIGH,
    BREAKOUT_SEVERITY_MEDIUM,
    RISING_STAR_MAX_STARS,
    RISING_STAR_MIN_VELOCITY,
    SUDDEN_SPIKE_MULTIPLIER,
    SUDDEN_SPIKE_MIN_ABSOLUTE,
    SUDDEN_SPIKE_SEVERITY_HIGH,
    SUDDEN_SPIKE_SEVERITY_MEDIUM,
    VIRAL_HN_SEVERITY_HIGH,
    VIRAL_HN_SEVERITY_MEDIUM,
)
from services.queries import build_signal_map
from utils.time import utc_now, utc_today


def _preloaded(db, thresholds: DetectionThresholds | None = None) -> dict[str, Any]:
    """detect_all 傳給 detect_all_for_repo 的必填預載：用 detect_all 的同一批建構函式，從資料庫現況讀。

    thresholds 不給時跟 detect_all 一樣從設定讀（測試資料庫沒寫過設定，就是預設值）
    """
    repo_ids = [r.id for r in db.query(Repo).all()]
    recent_snapshots_map, snapshot_map = _build_snapshot_maps(db, repo_ids)
    if thresholds is None:
        thresholds = load_thresholds(db)
    return {
        "snapshot_map": snapshot_map,
        "signal_map": build_signal_map(db, repo_ids),
        "recent_snapshots_map": recent_snapshots_map,
        "hn_signal_map": _build_hn_signal_map(db, thresholds),
        "velocity_values": _build_velocity_values(db),
        "active_signals": _build_active_severity_map(db),
        "prev_weeks_span_map": _build_prev_weeks_span_map(db, repo_ids),
        "thresholds": thresholds,
    }


def _rising_star(db, repo, thresholds: DetectionThresholds | None = None):
    maps = _preloaded(db, thresholds)
    return AnomalyDetector.detect_rising_star(
        repo, snapshot_map=maps["snapshot_map"], signal_map=maps["signal_map"],
        velocity_values=maps["velocity_values"], thresholds=maps["thresholds"],
    )


def _sudden_spike(db, repo, thresholds: DetectionThresholds | None = None):
    maps = _preloaded(db, thresholds)
    return AnomalyDetector.detect_sudden_spike(
        repo, maps["recent_snapshots_map"].get(repo.id, []), thresholds=maps["thresholds"],
    )


def _breakout(db, repo, thresholds: DetectionThresholds | None = None):
    maps = _preloaded(db, thresholds)
    return AnomalyDetector.detect_breakout(
        repo, snapshot_map=maps["snapshot_map"], signal_map=maps["signal_map"],
        prev_weeks_span_map=maps["prev_weeks_span_map"], thresholds=maps["thresholds"],
    )


def _detect_all_for_repo(db, repo, thresholds: DetectionThresholds | None = None):
    return AnomalyDetector.detect_all_for_repo(repo, **_preloaded(db, thresholds))


def _viral_hn(db, repo, thresholds: DetectionThresholds | None = None) -> list[EarlySignal]:
    """viral_hn 沒有單獨的偵測函式：detect_all_for_repo 拿預載的 hn_signal_map 建訊號。"""
    return [s for s in _detect_all_for_repo(db, repo, thresholds) if s.signal_type == EarlySignalType.VIRAL_HN]


def _with(db, **changes) -> DetectionThresholds:
    """預設門檻改掉其中幾個（測試資料庫沒寫過設定，load_thresholds 讀到的就是預設值）。"""
    return dataclasses.replace(load_thresholds(db), **changes)


class TestDetectRisingStar:
    """detect_rising_star 方法的測試。"""

    def test_returns_none_when_no_snapshot(self, test_db, mock_repo):
        """沒有快照時回 None。"""
        # 清掉這個 repo 的快照
        test_db.query(RepoSnapshot).filter(RepoSnapshot.repo_id == mock_repo.id).delete()
        test_db.commit()

        result = _rising_star(test_db, mock_repo)
        assert result is None

    def test_returns_none_when_stars_too_high(self, test_db, mock_repo):
        """星數超過門檻時回 None。"""
        # 星數很高的快照
        snapshot = RepoSnapshot(
            repo_id=mock_repo.id,
            snapshot_date=utc_today(),
            stars=10000,  # 超過 RISING_STAR_MAX_STARS
        )
        test_db.add(snapshot)
        # velocity 與比率都過門檻：擋下它的只剩星數上限
        test_db.add(Signal(repo_id=mock_repo.id, signal_type=SignalType.VELOCITY, value=100.0,
                           calculated_at=utc_now()))
        test_db.commit()

        result = _rising_star(test_db, mock_repo)
        assert result is None

    def test_returns_none_without_velocity_signal(self, test_db, mock_repo):
        """沒有 velocity 訊號時回 None。"""
        snapshot = RepoSnapshot(
            repo_id=mock_repo.id,
            snapshot_date=utc_today(),
            stars=1000,
        )
        test_db.add(snapshot)
        test_db.commit()

        result = _rising_star(test_db, mock_repo)
        assert result is None

    def test_detects_rising_star_by_velocity(self, test_db, mock_repo):
        """velocity 夠高時偵測出 rising star。"""
        # 清掉既有的快照與訊號
        test_db.query(RepoSnapshot).filter(RepoSnapshot.repo_id == mock_repo.id).delete()
        test_db.query(Signal).filter(Signal.repo_id == mock_repo.id).delete()

        snapshot = RepoSnapshot(
            repo_id=mock_repo.id,
            snapshot_date=utc_today(),
            stars=2000,
        )
        test_db.add(snapshot)

        # 高於門檻的 velocity 訊號
        signal = Signal(
            repo_id=mock_repo.id,
            signal_type=SignalType.VELOCITY,
            value=15.0,  # 高於 RISING_STAR_MIN_VELOCITY
            calculated_at=utc_now(),
        )
        test_db.add(signal)
        test_db.commit()

        result = _rising_star(test_db, mock_repo)

        assert result is not None
        assert result.signal_type == EarlySignalType.RISING_STAR
        assert result.repo_id == mock_repo.id
        assert result.velocity_value == pytest.approx(15.0)
        assert result.star_count == 2000

    def test_high_severity_for_high_velocity(self, test_db, mock_repo):
        """velocity 很高時嚴重度是 HIGH。"""
        test_db.query(RepoSnapshot).filter(RepoSnapshot.repo_id == mock_repo.id).delete()
        test_db.query(Signal).filter(Signal.repo_id == mock_repo.id).delete()

        snapshot = RepoSnapshot(repo_id=mock_repo.id, snapshot_date=utc_today(), stars=1000)
        test_db.add(snapshot)

        signal = Signal(
            repo_id=mock_repo.id,
            signal_type=SignalType.VELOCITY,
            value=60.0,  # 很高
            calculated_at=utc_now(),
        )
        test_db.add(signal)
        test_db.commit()

        result = _rising_star(test_db, mock_repo)

        assert result is not None
        assert result.severity == EarlySignalSeverity.HIGH


class TestDetectSuddenSpike:
    """detect_sudden_spike 方法的測試。"""

    def test_returns_none_with_insufficient_snapshots(self, test_db, mock_repo):
        """不到 3 筆快照 → None（2 筆只有 1 個 delta，無法與歷史平均比較）。"""
        test_db.query(RepoSnapshot).filter(RepoSnapshot.repo_id == mock_repo.id).delete()

        snapshot = RepoSnapshot(repo_id=mock_repo.id, snapshot_date=utc_today(), stars=1000)
        test_db.add(snapshot)
        test_db.commit()

        result = _sudden_spike(test_db, mock_repo)
        assert result is None

    def test_returns_none_with_exactly_two_snapshots(self, test_db, mock_repo):
        """邊界：恰好 2 筆快照仍不足（門檻是 ≥3）。"""
        from datetime import timedelta

        test_db.query(RepoSnapshot).filter(RepoSnapshot.repo_id == mock_repo.id).delete()
        test_db.add_all([
            RepoSnapshot(repo_id=mock_repo.id, snapshot_date=utc_today() - timedelta(days=1), stars=1000),
            RepoSnapshot(repo_id=mock_repo.id, snapshot_date=utc_today(), stars=2000),
        ])
        test_db.commit()

        result = _sudden_spike(test_db, mock_repo)
        assert result is None

    def test_detects_spike(self, test_db, mock_repo):
        """偵測出突然暴漲。"""
        test_db.query(RepoSnapshot).filter(RepoSnapshot.repo_id == mock_repo.id).delete()

        # 最後一天暴漲的快照序列
        today = utc_today()
        snapshots = [
            RepoSnapshot(repo_id=mock_repo.id, snapshot_date=today, stars=2000),
            RepoSnapshot(repo_id=mock_repo.id, snapshot_date=today - timedelta(days=1), stars=1500),
            RepoSnapshot(repo_id=mock_repo.id, snapshot_date=today - timedelta(days=2), stars=1450),
            RepoSnapshot(repo_id=mock_repo.id, snapshot_date=today - timedelta(days=3), stars=1400),
        ]
        test_db.add_all(snapshots)
        test_db.commit()

        result = _sudden_spike(test_db, mock_repo)

        assert result is not None
        assert result.signal_type == EarlySignalType.SUDDEN_SPIKE
        # 模板參數：velocity_value 是最近兩筆快照之間平均每天增加幾顆，baseline_value 是更早那幾段的平均。
        # 前端用它們套各語系的文案，description 只是備援
        assert result.velocity_value == pytest.approx(500)
        assert result.baseline_value == pytest.approx(50)

    def test_returns_none_without_spike(self, test_db, mock_repo):
        """穩定成長時不觸發。"""
        test_db.query(RepoSnapshot).filter(RepoSnapshot.repo_id == mock_repo.id).delete()

        # 每天穩定成長
        today = utc_today()
        snapshots = [
            RepoSnapshot(repo_id=mock_repo.id, snapshot_date=today, stars=1050),
            RepoSnapshot(repo_id=mock_repo.id, snapshot_date=today - timedelta(days=1), stars=1000),
            RepoSnapshot(repo_id=mock_repo.id, snapshot_date=today - timedelta(days=2), stars=950),
        ]
        test_db.add_all(snapshots)
        test_db.commit()

        result = _sudden_spike(test_db, mock_repo)
        assert result is None


class TestDetectBreakout:
    """detect_breakout 方法的測試。"""

    def test_returns_none_without_signals(self, test_db, mock_repo):
        """沒有差值訊號時回 None。"""
        test_db.query(Signal).filter(Signal.repo_id == mock_repo.id).delete()
        test_db.commit()

        result = _breakout(test_db, mock_repo)
        assert result is None

    def test_detects_breakout(self, test_db, mock_repo):
        """偵測出 breakout；detect_all_for_repo 用同一份資料也會建出它。"""
        test_db.query(Signal).filter(Signal.repo_id == mock_repo.id).delete()

        # 往前 30、31 天沒有快照：30 日差值的過去端回溯到往前 32 天，7 日差值的過去端剛好在往前 7 天，兩端相隔 25 天。
        # 星數跟下面的訊號一致（今天比往前 7 天多 35、比往前 32 天多 30）
        today = utc_today()
        for days_ago, stars in ((32, 1005), (7, 1000), (0, 1035)):
            test_db.add(RepoSnapshot(repo_id=mock_repo.id, snapshot_date=today - timedelta(days=days_ago), stars=stars))

        # 符合 breakout 的訊號
        signals = [
            Signal(
                repo_id=mock_repo.id,
                signal_type=SignalType.STARS_DELTA_7D,
                value=35,  # 本週：35/7 = 每天 5
                calculated_at=utc_now(),
            ),
            Signal(
                repo_id=mock_repo.id,
                signal_type=SignalType.STARS_DELTA_30D,
                value=30,  # 30 天總量：(30-35) < 0，前幾週是負的
                calculated_at=utc_now(),
            ),
            Signal(
                repo_id=mock_repo.id,
                signal_type=SignalType.VELOCITY,
                value=5.0,  # 本週 velocity 直接讀這個訊號，不由 delta_7d/7 推導
                calculated_at=utc_now(),
            ),
        ]
        test_db.add_all(signals)
        test_db.commit()

        result = _breakout(test_db, mock_repo)

        assert result is not None
        assert result.signal_type == EarlySignalType.BREAKOUT
        assert result.baseline_value is not None
        assert result.velocity_value is not None
        assert result.baseline_value < result.velocity_value
        assert result.baseline_value == pytest.approx((30 - 35) / 25), \
            "前幾週每天幾顆：(30 日差值 − 7 日差值) / 兩個過去端快照之間的天數（往前 32 天到往前 7 天，25 天）"
        assert EarlySignalType.BREAKOUT in {s.signal_type for s in _detect_all_for_repo(test_db, mock_repo)}


class TestDetectViralHN:
    """viral_hn：預載的 hn_signal_map（_build_hn_signal_map）經 detect_all_for_repo 建成訊號。"""

    def test_returns_none_without_hn_signals(self, test_db, mock_repo):
        """沒有 HN 訊號時不觸發。"""
        assert _viral_hn(test_db, mock_repo) == []

    def test_detects_viral_hn(self, test_db, mock_repo):
        """48 小時內發文、分數夠高的 HN 貼文會觸發。"""
        hn_signal = ContextSignal(
            repo_id=mock_repo.id,
            signal_type=ContextSignalType.HACKER_NEWS,
            external_id="hn123",
            title="Amazing project on HN",
            url="https://news.ycombinator.com/item?id=123",
            score=200,
            # published_at 是判斷依據；fetched_at 只是「我們什麼時候抓的」，
            # 排程每 30 分鐘就更新它，拿它當時間窗口會恆真
            published_at=utc_now(),
            fetched_at=utc_now(),
        )
        test_db.add(hn_signal)
        test_db.commit()

        found = _viral_hn(test_db, mock_repo)

        assert len(found) == 1
        assert found[0].signal_type == EarlySignalType.VIRAL_HN
        assert found[0].velocity_value == pytest.approx(200)
        assert found[0].context_title == "Amazing project on HN"

    def test_ignores_old_hn_signals(self, test_db, mock_repo):
        """發文超過 48 小時的 HN 貼文不觸發。"""
        old_time = utc_now() - timedelta(hours=72)
        hn_signal = ContextSignal(
            repo_id=mock_repo.id,
            signal_type=ContextSignalType.HACKER_NEWS,
            external_id="hn_old",
            title="Old HN post",
            url="https://news.ycombinator.com/item?id=old",
            score=500,
            # 關鍵：發文很舊，但「剛剛才抓到」——正是排程重抓後的真實狀態。
            # 若判斷依據錯用 fetched_at，這個貼文就會被誤判成「48 小時內爆紅」
            published_at=old_time,
            fetched_at=utc_now(),
        )
        test_db.add(hn_signal)
        test_db.commit()

        assert _viral_hn(test_db, mock_repo) == []

    def test_a_score_exactly_at_the_minimum_counts(self, test_db, mock_repo):
        """分數剛好等於傳進去的門檻就觸發，少 1 分不觸發。

        門檻取預設值（100）以外的數：_build_hn_signal_map 讀模組常數的話，149 分會被當成過了門檻
        """
        thresholds = _with(test_db, viral_hn_min_score=150)

        def add_post(external_id: str, score: int) -> None:
            test_db.add(ContextSignal(
                repo_id=mock_repo.id, signal_type=ContextSignalType.HACKER_NEWS, external_id=external_id,
                title=external_id, url=f"https://news.ycombinator.com/item?id={external_id}", score=score,
                published_at=utc_now(), fetched_at=utc_now(),
            ))
            test_db.commit()

        add_post("hn_below", 149)
        assert _viral_hn(test_db, mock_repo, thresholds) == []

        add_post("hn_at", 150)
        found = _viral_hn(test_db, mock_repo, thresholds)
        assert [signal.velocity_value for signal in found] == [pytest.approx(150)]


class TestDetectAllForRepo:
    """detect_all_for_repo 方法的測試。"""

    def test_returns_empty_list_when_no_signals(self, test_db, mock_repo):
        """沒有任何異常時回空清單。"""
        test_db.query(RepoSnapshot).filter(RepoSnapshot.repo_id == mock_repo.id).delete()
        test_db.query(Signal).filter(Signal.repo_id == mock_repo.id).delete()
        test_db.commit()

        result = _detect_all_for_repo(test_db, mock_repo)
        assert result == []

    def test_skips_duplicate_signals(self, test_db, mock_repo):
        """已經有一筆未過期的同級訊號時不再建立。"""
        existing = EarlySignal(
            repo_id=mock_repo.id,
            signal_type=EarlySignalType.RISING_STAR,
            severity=EarlySignalSeverity.LOW,
            description="Existing",
            detected_at=utc_now(),
            expires_at=utc_now() + timedelta(days=7),
            acknowledged=False,
        )
        test_db.add(existing)
        test_db.commit()

        # 造出 rising star 的條件
        test_db.query(RepoSnapshot).filter(RepoSnapshot.repo_id == mock_repo.id).delete()
        test_db.query(Signal).filter(Signal.repo_id == mock_repo.id).delete()

        snapshot = RepoSnapshot(repo_id=mock_repo.id, snapshot_date=utc_today(), stars=1000)
        signal = Signal(
            repo_id=mock_repo.id,
            signal_type=SignalType.VELOCITY,
            value=12.0,  # 同樣是 low；20 會偵測出 medium＝升級
            calculated_at=utc_now(),
        )
        test_db.add_all([snapshot, signal])
        test_db.commit()

        result = _detect_all_for_repo(test_db, mock_repo)

        # 已經有一筆了，不該再出現 rising star
        rising_stars = [s for s in result if s.signal_type == EarlySignalType.RISING_STAR]
        assert len(rising_stars) == 0

    def test_acknowledged_signal_is_not_recreated_before_it_expires(self, test_db, mock_repo):
        # 使用者按掉的訊號，條件仍成立時下一次抓取不能重建一筆——新的一筆會拿到新 id，
        # 在「自上次以來」摘要裡以新項目身分再出現一次
        acknowledged = EarlySignal(
            repo_id=mock_repo.id,
            signal_type=EarlySignalType.RISING_STAR,
            severity=EarlySignalSeverity.LOW,
            description="Acknowledged",
            detected_at=utc_now(),
            expires_at=utc_now() + timedelta(days=7),
            acknowledged=True,
            acknowledged_at=utc_now(),
        )
        test_db.add(acknowledged)
        test_db.query(RepoSnapshot).filter(RepoSnapshot.repo_id == mock_repo.id).delete()
        test_db.query(Signal).filter(Signal.repo_id == mock_repo.id).delete()
        test_db.add_all([
            RepoSnapshot(repo_id=mock_repo.id, snapshot_date=utc_today(), stars=1000),
            # velocity 12 → 同樣是 low；20 會偵測出 medium，那是升級，應該要建（見 TestEscalation）
            Signal(repo_id=mock_repo.id, signal_type=SignalType.VELOCITY, value=12.0,
                   calculated_at=utc_now()),
        ])
        test_db.commit()

        result = _detect_all_for_repo(test_db, mock_repo)

        assert [s for s in result if s.signal_type == EarlySignalType.RISING_STAR] == []

    def test_expired_acknowledged_signal_can_be_detected_again(self, test_db, mock_repo):
        # 對照組：過期之後條件仍成立就該重新偵測，否則按掉一次就永遠消失。
        # 新偵測要跟過期那筆同級（都是 low）：高一級就是升級，過期的算不算進抑制都會建，測不出過期條件。
        # 抑制看的是預載的 map（_build_active_severity_map），它要排除過期的
        expired = EarlySignal(
            repo_id=mock_repo.id,
            signal_type=EarlySignalType.RISING_STAR,
            severity=EarlySignalSeverity.LOW,
            description="Expired",
            detected_at=utc_now() - timedelta(days=8),
            expires_at=utc_now() - timedelta(days=1),
            acknowledged=True,
            acknowledged_at=utc_now() - timedelta(days=7),
        )
        test_db.add(expired)
        test_db.query(RepoSnapshot).filter(RepoSnapshot.repo_id == mock_repo.id).delete()
        test_db.query(Signal).filter(Signal.repo_id == mock_repo.id).delete()
        test_db.add_all([
            RepoSnapshot(repo_id=mock_repo.id, snapshot_date=utc_today(), stars=1000),
            # velocity 12、1000 星 → low，跟過期那筆同級
            Signal(repo_id=mock_repo.id, signal_type=SignalType.VELOCITY, value=12.0,
                   calculated_at=utc_now()),
        ])
        test_db.commit()

        result = _detect_all_for_repo(test_db, mock_repo)

        assert len([s for s in result if s.signal_type == EarlySignalType.RISING_STAR]) == 1


class TestRunDetection:
    """run_detection 方法與同名便利函式的測試。"""

    def test_every_repo_is_checked_and_its_signal_saved(self, test_db, mock_multiple_repos):
        """每個 repo 都符合 rising star 的條件：每個都存下一筆訊號，摘要的三個數字也對。"""
        for repo in mock_multiple_repos:
            _rising_star_conditions(test_db, repo, velocity=12.0)

        result = AnomalyDetector().run_detection(test_db)

        assert result["repos_scanned"] == 3
        assert result["signals_detected"] == 3
        assert result["by_type"] == {EarlySignalType.RISING_STAR: 3}
        saved = [(s.repo_id, s.signal_type) for s in test_db.query(EarlySignal).all()]
        assert sorted(saved) == sorted((r.id, EarlySignalType.RISING_STAR) for r in mock_multiple_repos)

    def test_convenience_function(self, test_db, mock_repo):
        """模組層級的 run_detection 便利函式。"""
        result = run_detection(test_db)

        assert "repos_scanned" in result
        assert "signals_detected" in result


class TestDetectAllBatchPath:
    """生產路徑（detect_all 批次預載）：偵測得到、訊號帶齊模板參數、只讀它用得到的資料。"""

    @pytest.fixture
    def spiking_repo(self, test_db, mock_repo):
        """給 mock_repo 灌出一個 sudden spike + viral HN 的資料形狀。"""
        test_db.query(RepoSnapshot).filter(RepoSnapshot.repo_id == mock_repo.id).delete()

        today = utc_today()
        stars = 1000
        # 連續 10 天各一筆快照：前 9 筆逐日 +10，最後一天 +500（超過平均的 3 倍，也 >= 100）
        for i in range(10, 0, -1):
            stars += 500 if i == 1 else 10
            test_db.add(RepoSnapshot(
                repo_id=mock_repo.id,
                snapshot_date=today - timedelta(days=i - 1),
                fetched_at=utc_now() - timedelta(days=i - 1),
                stars=stars, forks=10, watchers=5, open_issues=1,
            ))

        # 兩筆 HN 訊號：批次 map 要取最高分（150）
        for ext_id, score in [("hn-1", 120), ("hn-2", 150)]:
            test_db.add(ContextSignal(
                repo_id=mock_repo.id,
                signal_type=ContextSignalType.HACKER_NEWS,
                external_id=ext_id,
                title=f"Post {ext_id}",
                url="https://news.ycombinator.com/item",
                score=score,
                published_at=utc_now(),
                fetched_at=utc_now(),
            ))
        test_db.commit()
        return mock_repo

    def test_batch_path_detects_the_spike_and_the_viral_hn(self, test_db, spiking_repo):
        """spiking_repo 的資料只偵測出暴漲與 HN 爆紅兩種。"""
        batch_types = {(s.repo_id, s.signal_type) for s in AnomalyDetector().detect_all(test_db)}

        assert batch_types == {
            (spiking_repo.id, EarlySignalType.SUDDEN_SPIKE),
            (spiking_repo.id, EarlySignalType.VIRAL_HN),
        }

    def test_batch_viral_hn_uses_highest_score(self, test_db, spiking_repo):
        """批次 hn_signal_map 對同 repo 多筆 HN 訊號必須取最高分（150 非 120）。"""
        detector = AnomalyDetector()
        batch_signals = detector.detect_all(test_db)

        viral = [s for s in batch_signals
                 if s.repo_id == spiking_repo.id and s.signal_type == EarlySignalType.VIRAL_HN]
        assert len(viral) == 1
        assert "(150 points)" in viral[0].description
        assert viral[0].velocity_value == 150.0  # 批次路徑也要帶模板參數（分數存在 velocity_value）
        assert viral[0].context_title is not None


    # ── 每種型別各自要帶的模板參數 ──
    # 前端依 signal_type 用這些參數套文案，缺一個就退回英文的 description，畫面上沒有任何標記
    REQUIRED_TEMPLATE_PARAMS: dict[str, tuple[str, str]] = {
        EarlySignalType.RISING_STAR: ("velocity_value", "star_count"),
        EarlySignalType.SUDDEN_SPIKE: ("velocity_value", "baseline_value"),
        EarlySignalType.BREAKOUT: ("velocity_value", "baseline_value"),
        EarlySignalType.VIRAL_HN: ("velocity_value", "context_title"),
    }

    def test_every_signal_type_carries_its_template_params(self, test_db, spiking_repo):
        # spiking_repo 本來就會觸發 sudden_spike 與 viral_hn；再給這三筆，rising_star（星數不到 5000、velocity 12）
        # 與 breakout（前幾週 80 − 84 < 0）也會觸發
        for signal_type, value in (
            (SignalType.STARS_DELTA_7D, 84.0), (SignalType.STARS_DELTA_30D, 80.0), (SignalType.VELOCITY, 12.0),
        ):
            test_db.add(Signal(repo_id=spiking_repo.id, signal_type=signal_type, value=value, calculated_at=utc_now()))
        test_db.commit()

        signals = AnomalyDetector().detect_all(test_db)

        assert {s.signal_type for s in signals} == set(self.REQUIRED_TEMPLATE_PARAMS) == set(EarlySignalType)
        for s in signals:
            for field in self.REQUIRED_TEMPLATE_PARAMS[s.signal_type]:
                assert getattr(s, field) is not None, f"{s.signal_type} 缺 {field}"

    # ── 預載的份量：讀得到的才讀，沒有的不回查 ──

    def test_batch_path_loads_only_the_snapshots_sudden_spike_looks_at(self, test_db, mock_repo):
        """抓取的快照留 90 天（可調）、回填的一直留著，突然暴漲只看每個 repo 最近 30 筆：其餘的不從資料庫讀出來"""
        from sqlalchemy import event

        other = Repo(owner="o", name="other", full_name="o/other", url="https://github.com/o/other")
        test_db.add(other)
        test_db.commit()
        today = utc_today()
        # 兩個 repo 的快照日期錯開：只取全部 repo 裡最新的 30 筆的話，兩個各分到一部分
        for repo_id, offset in ((mock_repo.id, 0), (other.id, 1)):
            for days_ago in range(offset, offset + 45):
                test_db.add(RepoSnapshot(
                    repo_id=repo_id, snapshot_date=today - timedelta(days=days_ago),
                    fetched_at=utc_now() - timedelta(days=days_ago),
                    stars=5000 - days_ago, forks=0, watchers=0, open_issues=0,
                ))
        test_db.commit()
        expected = {
            mock_repo.id: [today - timedelta(days=d) for d in range(30)],
            other.id: [today - timedelta(days=d) for d in range(1, 31)],
        }
        test_db.expunge_all()

        loaded: dict[int, list] = {}

        def _on_load(target, _context) -> None:
            loaded.setdefault(target.repo_id, []).append(target.snapshot_date)

        event.listen(RepoSnapshot, "load", _on_load)
        try:
            AnomalyDetector().detect_all(test_db)
        finally:
            event.remove(RepoSnapshot, "load", _on_load)

        assert {repo_id: sorted(dates, reverse=True) for repo_id, dates in loaded.items()} == expected

    def test_batch_path_takes_the_latest_30_snapshots_even_when_they_span_more_than_30_days(
        self, test_db, mock_repo
    ):
        """取的是筆數不是天數：快照只在 App 開著或背景收集器執行時抓，有缺口，最近 30 筆可能跨兩個月。
        只看最近 30 筆算平均，更早的不算進去"""
        today = utc_today()
        # 每兩天一筆。最近 30 筆跨 58 天，由舊到新：前 15 段每天 +5、接著 13 段每天 +50、最後一段每天 +1000
        rates = [5] * 15 + [50] * 13 + [1000]
        stars = 20000
        # 再早 10 筆每天 +400：多算進一筆平均就變了
        for k in range(10, -1, -1):
            days_ago = 58 + 2 * k
            test_db.add(RepoSnapshot(repo_id=mock_repo.id, snapshot_date=today - timedelta(days=days_ago),
                                     fetched_at=utc_now() - timedelta(days=days_ago), stars=stars - 800 * k,
                                     forks=0, watchers=0, open_issues=0))
        for i, rate in enumerate(rates):
            stars += rate * 2
            days_ago = 58 - 2 * (i + 1)
            test_db.add(RepoSnapshot(repo_id=mock_repo.id, snapshot_date=today - timedelta(days=days_ago),
                                     fetched_at=utc_now() - timedelta(days=days_ago), stars=stars,
                                     forks=0, watchers=0, open_issues=0))
        test_db.commit()

        batch = [s for s in AnomalyDetector().detect_all(test_db) if s.signal_type == EarlySignalType.SUDDEN_SPIKE]

        assert len(batch) == 1, "前提：要偵測到暴漲，不然比不出平均"
        # 30 筆、扣掉最新一段後 28 段平均：(15×5 + 13×50) / 28 ≈ 25.9；只取近 30 天的話剩 14 段（13×50 + 5）、平均約 46.8
        assert batch[0].baseline_value == pytest.approx((15 * 5 + 13 * 50) / 28)

    def test_batch_path_reads_the_newest_snapshot_not_the_oldest(self, test_db, mock_repo):
        """預載的 snapshot_map 是每個 repo 最新的一筆（rising_star／breakout／viral_hn 都讀它），這裡用 rising_star 的星數驗。

        刻意讓最舊的那筆星數最高、而且超過 rising star 的上限，這樣「取錯」不會剛好也答對：
        取到最舊的 9000 就不算新星，取到今天的 2000 才是。
        """
        test_db.query(RepoSnapshot).filter(RepoSnapshot.repo_id == mock_repo.id).delete()
        for days_ago, stars in ((10, 9000), (5, 1500), (0, 2000)):
            test_db.add(RepoSnapshot(repo_id=mock_repo.id, stars=stars, forks=0, watchers=0, open_issues=0,
                                     snapshot_date=utc_today() - timedelta(days=days_ago),
                                     fetched_at=utc_now() - timedelta(days=days_ago)))
        test_db.add(Signal(repo_id=mock_repo.id, signal_type=SignalType.VELOCITY, value=60.0,
                           calculated_at=utc_now()))
        test_db.commit()

        rising = [s for s in AnomalyDetector().detect_all(test_db)
                  if s.repo_id == mock_repo.id and s.signal_type == EarlySignalType.RISING_STAR]

        assert [s.star_count for s in rising] == [2000], "應取今天那筆，不是最舊的 9000"

    @pytest.mark.parametrize("another_repo_has_snapshots", [False, True])
    def test_batch_path_does_not_query_per_repo_that_has_no_data_yet(
        self, test_db, count_queries, another_repo_has_snapshots
    ):
        """預載的 map 裡沒有的 repo（星標同步剛匯入、還沒抓到快照與訊號）就是沒有資料，不再逐筆回查：查詢數跟這種 repo 的數量無關。
        另一個 repo 有快照時預載的 map 不是空的，沒有快照的照樣不回查"""
        def track(name: str) -> Repo:
            repo = Repo(owner="o", name=name, full_name=f"o/{name}", url=f"https://github.com/o/{name}")
            test_db.add(repo)
            test_db.commit()
            return repo

        if another_repo_has_snapshots:
            tracked = track("with-snapshots")
            for days_ago in range(3):
                test_db.add(RepoSnapshot(repo_id=tracked.id, snapshot_date=utc_today() - timedelta(days=days_ago),
                                         fetched_at=utc_now(), stars=100, forks=0, watchers=0, open_issues=0))
            test_db.commit()

        def detect() -> int:
            test_db.expunge_all()
            with count_queries() as statements:
                AnomalyDetector().detect_all_counting_checked(test_db)
            return len(statements)

        track("new-0")
        with_one = detect()
        for i in range(1, 5):
            track(f"new-{i}")
        with_five = detect()

        assert with_five == with_one

    def test_batch_path_ranks_percentile_among_velocity_signals_only(self, test_db, mock_repo):
        """rising star 的百分位：跟資料庫裡所有 VELOCITY 訊號比，嚴格小於它的佔幾 %；別種訊號不算。

        其他 repo 的 velocity 由大到小寫入、這個 repo 的最後寫入，資料庫讀出來的順序不是排好的：
        沒排序就拿去 bisect 會得到 75%，反過來排是 0%；別種訊號的值都比 12 小，算進去會變 4/7（約 57%）。
        """
        for i, (velocity, delta_7d) in enumerate(((50.0, 1.0), (30.0, 2.0), (3.0, 4.0))):
            other = Repo(owner="o", name=f"other-{i}", full_name=f"o/other-{i}",
                         url=f"https://github.com/o/other-{i}")
            test_db.add(other)
            test_db.commit()
            test_db.add_all([
                Signal(repo_id=other.id, signal_type=SignalType.VELOCITY, value=velocity, calculated_at=utc_now()),
                Signal(repo_id=other.id, signal_type=SignalType.STARS_DELTA_7D, value=delta_7d,
                       calculated_at=utc_now()),
            ])
        test_db.commit()
        _rising_star_conditions(test_db, mock_repo, velocity=12.0)

        rising = [s for s in AnomalyDetector().detect_all(test_db)
                  if s.repo_id == mock_repo.id and s.signal_type == EarlySignalType.RISING_STAR]

        # velocity 由小到大是 3、12、30、50：嚴格小於 12 的只有 3 ⇒ 1/4
        assert [s.percentile_rank for s in rising] == [pytest.approx(25.0)]

    def test_archived_repos_do_not_count_in_the_percentile(self, test_db, mock_repo):
        """取消追蹤的專案留著最後一次算的 velocity：百分位只跟還在追蹤的比。"""
        for name, velocity, unstarred_at in (("tracked", 50.0, None), ("archived", 3.0, utc_now())):
            other = Repo(owner="o", name=name, full_name=f"o/{name}", url=f"https://github.com/o/{name}",
                         unstarred_at=unstarred_at)
            test_db.add(other)
            test_db.flush()
            test_db.add(Signal(repo_id=other.id, signal_type=SignalType.VELOCITY, value=velocity,
                               calculated_at=utc_now()))
        test_db.commit()
        _rising_star_conditions(test_db, mock_repo, velocity=12.0)

        rising = [s for s in AnomalyDetector().detect_all(test_db)
                  if s.repo_id == mock_repo.id and s.signal_type == EarlySignalType.RISING_STAR]

        # 還在追蹤的是 12、50：沒有比 12 小的。封存的 3 算進去會是 1/3
        assert [s.percentile_rank for s in rising] == [pytest.approx(0.0)]

    def test_batch_path_suppresses_an_unexpired_signal_of_the_same_severity(self, test_db, mock_repo):
        """detect_all 把預載的抑制 map 傳下去：已經有一筆未過期的同級 rising star，就不再建一筆。"""
        _existing(test_db, mock_repo, EarlySignalSeverity.LOW)
        _rising_star_conditions(test_db, mock_repo, velocity=12.0)  # 1000 星、velocity 12 → low

        rising = [s for s in AnomalyDetector().detect_all(test_db)
                  if s.repo_id == mock_repo.id and s.signal_type == EarlySignalType.RISING_STAR]

        assert rising == []


class TestConstants:
    """模組常數的測試：驗證行為不變式而非具體值。"""

    def test_rising_star_thresholds_are_reasonable(self):
        """rising star 的門檻符合邏輯上的不變式。"""
        assert RISING_STAR_MIN_VELOCITY > 0
        assert RISING_STAR_MAX_STARS > 0

    def test_spike_thresholds_are_reasonable(self):
        """sudden spike 的門檻符合邏輯上的不變式。"""
        assert SUDDEN_SPIKE_MULTIPLIER > 1
        assert SUDDEN_SPIKE_MIN_ABSOLUTE > 0


class TestViralHnUsesPublishTimeNotFetchTime:
    """
    「48 小時內上 HN」要看發文時間，不是 StarScope 的抓取時間。

    篩 ContextSignal.fetched_at 的話，抓取排程每 30 分鐘就更新它一次，
    那個條件恆真。實測：用 fetched_at 篩出 348 筆（含 2021 年的
    uBlock Origin 與 TensorFlow 舊聞），用 published_at 篩出 0 筆。

    weekly_summary 的 HN 區塊有同樣的約束：看發文時間，不看抓取時間。
    """

    @staticmethod
    def _repo_with_hn(test_db, published_days_ago: int, score: int = 500):
        from db.models import Repo, ContextSignal, RepoSnapshot
        from constants import ContextSignalType
        from utils.time import utc_now
        from datetime import timedelta, date

        repo = Repo(owner="a", name=f"r{published_days_ago}",
                    full_name=f"a/r{published_days_ago}",
                    url="https://github.com/a/r", added_at=utc_now(), updated_at=utc_now())
        test_db.add(repo)
        test_db.flush()
        test_db.add(RepoSnapshot(repo_id=repo.id, stars=10_000, forks=1, open_issues=1,
                                 snapshot_date=date(2026, 8, 23), fetched_at=utc_now()))
        test_db.add(ContextSignal(
            repo_id=repo.id, signal_type=ContextSignalType.HACKER_NEWS,
            external_id=f"hn{published_days_ago}", title="Some post",
            url="https://news.ycombinator.com/item?id=1", score=score,
            # 關鍵：發文很久以前，但「剛剛才抓到」——正是排程重抓後的真實狀態
            published_at=utc_now() - timedelta(days=published_days_ago),
            fetched_at=utc_now(),
        ))
        test_db.commit()
        return repo

    def test_old_post_fetched_just_now_does_not_fire(self, test_db):
        repo = self._repo_with_hn(test_db, published_days_ago=1000)

        assert _viral_hn(test_db, repo) == [], (
            "1000 天前的 HN 貼文因為剛被重新抓取就觸發了——篩的是 fetched_at 而不是 published_at"
        )

    def test_recent_post_fires(self, test_db):
        repo = self._repo_with_hn(test_db, published_days_ago=1)

        assert len(_viral_hn(test_db, repo)) == 1, "24 小時前發布、500 分的貼文應該觸發"


def _severity_cases(medium: int, high: int) -> list[tuple[int, str]]:
    """兩個門檻各取剛好到與差 1：呼叫端把 high 與 medium 傳反時，剛好到 medium 的那一筆會變成 high。"""
    return [
        (medium - 1, EarlySignalSeverity.LOW), (medium, EarlySignalSeverity.MEDIUM),
        (high - 1, EarlySignalSeverity.MEDIUM), (high, EarlySignalSeverity.HIGH),
    ]


class TestSeverityAndPercentileAreNotJustPlausibleNumbers:
    """三個算錯了多半不會丟例外的計算：嚴重度分級、百分位、velocity 比率。

    high 與 medium 的門檻對調、百分位算成 100-x、比率的分子分母顛倒，通常只是算成另一個值，所以各用知道答案的例子驗。
    """

    @pytest.mark.parametrize(
        ("per_day", "severity"), _severity_cases(SUDDEN_SPIKE_SEVERITY_MEDIUM, SUDDEN_SPIKE_SEVERITY_HIGH))
    def test_sudden_spike_severity(self, test_db, mock_repo, per_day, severity):
        today = utc_today()
        for days_ago, stars in ((3, 1000), (2, 1010), (1, 1020), (0, 1020 + per_day)):
            test_db.add(RepoSnapshot(repo_id=mock_repo.id, snapshot_date=today - timedelta(days=days_ago), stars=stars))
        test_db.commit()

        result = _sudden_spike(test_db, mock_repo)

        assert result is not None
        assert result.severity == severity

    @pytest.mark.parametrize(
        ("velocity", "severity"), _severity_cases(BREAKOUT_SEVERITY_MEDIUM, BREAKOUT_SEVERITY_HIGH))
    def test_breakout_severity(self, test_db, mock_repo, velocity, severity):
        # 前幾週 30 − 35 < 0，停滯的條件成立
        for signal_type, value in (
            (SignalType.STARS_DELTA_7D, 35), (SignalType.STARS_DELTA_30D, 30), (SignalType.VELOCITY, velocity),
        ):
            test_db.add(Signal(repo_id=mock_repo.id, signal_type=signal_type, value=value, calculated_at=utc_now()))
        test_db.commit()

        result = _breakout(test_db, mock_repo)

        assert result is not None
        assert result.severity == severity

    @pytest.mark.parametrize(
        ("score", "severity"), _severity_cases(VIRAL_HN_SEVERITY_MEDIUM, VIRAL_HN_SEVERITY_HIGH))
    def test_viral_hn_severity(self, test_db, mock_repo, score, severity):
        test_db.add(ContextSignal(
            repo_id=mock_repo.id, signal_type=ContextSignalType.HACKER_NEWS, external_id="hn1", title="A post",
            url="https://news.ycombinator.com/item?id=1", score=score, published_at=utc_now(), fetched_at=utc_now(),
        ))
        test_db.commit()

        assert [s.severity for s in _viral_hn(test_db, mock_repo)] == [severity]

    def test_severity_bands_are_not_interchangeable(self):
        from services.anomaly_detector import _determine_severity
        from constants import EarlySignalSeverity

        # 邊界值取在門檻上：>= 而非 > 這件事本身也要釘住
        assert _determine_severity(100.0, 100.0, 50.0) == EarlySignalSeverity.HIGH
        assert _determine_severity(99.9, 100.0, 50.0) == EarlySignalSeverity.MEDIUM
        assert _determine_severity(50.0, 100.0, 50.0) == EarlySignalSeverity.MEDIUM
        assert _determine_severity(49.9, 100.0, 50.0) == EarlySignalSeverity.LOW

    def test_percentile_counts_those_below_not_above(self):
        """百分位是「贏過多少比例」。算成 100-x 的話，最慢的會顯示為最快。"""
        from services.anomaly_detector import _calculate_velocity_percentile

        values = [1.0, 2.0, 3.0, 4.0]  # 由小到大，跟 _build_velocity_values 給的一樣
        # 3.0 贏過 1.0 與 2.0 兩筆 ⇒ 2/4 = 50%
        assert _calculate_velocity_percentile(3.0, values) == pytest.approx(50.0)
        # 最低的一筆贏過 0 筆，不是贏過全部
        assert _calculate_velocity_percentile(1.0, values) == pytest.approx(0.0)
        assert _calculate_velocity_percentile(5.0, values) == pytest.approx(100.0)

    def test_ratio_path_fires_for_a_small_repo_the_absolute_threshold_would_miss(self, test_db):
        """velocity/stars 這條路存在的理由：小專案的絕對速度可能達不到門檻，只看絕對速度會漏掉它們。"""
        from db.models import Repo, RepoSnapshot, Signal
        from constants import SignalType
        from utils.time import utc_now, utc_today

        repo = Repo(owner="tiny", name="rocket", full_name="tiny/rocket",
                    url="https://github.com/tiny/rocket", github_id=90001)
        test_db.add(repo)
        test_db.commit()

        # 200 顆星、每天 +5：絕對速度 5 < 10（達不到門檻），
        # 但比率 5/200 = 0.025 > 0.01 ⇒ 應該要被抓出來
        test_db.add(RepoSnapshot(repo_id=repo.id, stars=200, forks=0, watchers=0,
                                 open_issues=0, snapshot_date=utc_today(),
                                 fetched_at=utc_now()))
        test_db.add(Signal(repo_id=repo.id, signal_type=SignalType.VELOCITY,
                           value=5.0, calculated_at=utc_now()))
        test_db.commit()

        signal = _rising_star(test_db, repo)
        assert signal is not None, "小專案靠比率這條路應該要觸發"
        assert signal.star_count == 200

    def test_ratio_does_not_fire_for_a_bigger_repo_at_the_same_absolute_speed(self, test_db):
        """同樣每天 +5，4000 顆星的專案不該被當成 rising star。

        上一條的對照：分子分母顛倒時，上一條照樣會觸發、照樣綠。這一條顛倒後是 4000/5 = 800，遠大於 0.01，
        會觸發，就紅了。
        """
        from db.models import Repo, RepoSnapshot, Signal
        from constants import SignalType
        from utils.time import utc_now, utc_today

        repo = Repo(owner="mid", name="steady", full_name="mid/steady",
                    url="https://github.com/mid/steady", github_id=90002)
        test_db.add(repo)
        test_db.commit()

        # 4000 星、每天 +5：絕對速度 5 < 10，比率 5/4000 = 0.00125 < 0.01 ⇒ 兩條都不過
        test_db.add(RepoSnapshot(repo_id=repo.id, stars=4000, forks=0, watchers=0,
                                 open_issues=0, snapshot_date=utc_today(),
                                 fetched_at=utc_now()))
        test_db.add(Signal(repo_id=repo.id, signal_type=SignalType.VELOCITY,
                           value=5.0, calculated_at=utc_now()))
        test_db.commit()

        assert _rising_star(test_db, repo) is None


class TestDeltasAreNormalisedByActualDaySpan:
    """快照序列有缺口時，每一對的增量要除以實際相隔天數。

    快照只在 App 開著或背景收集器執行時抓（關機、睡眠時沒有），本來就會有缺口。把跨三天的增量當成單日，
    數字會變成三倍；每天都有快照的資料除不除都一樣，用那種資料測，看不出有沒有除。

    真實資料裡的誤報：tensorflow/tensorflow 相隔三天的兩筆快照之間增加 266 顆星，
    沒有除以天數的偵測器會報「今天 +266，平均 65」而觸發暴增。
    """

    @staticmethod
    def _snaps(pairs) -> list[RepoSnapshot]:
        """(日期, 星數) 由新到舊，與 detect_sudden_spike 收到的順序一致。"""
        from datetime import date

        return [RepoSnapshot(repo_id=1, stars=n, snapshot_date=date.fromisoformat(d)) for d, n in pairs]

    @staticmethod
    def _detect(db, snaps: list[RepoSnapshot]) -> EarlySignal | None:
        return AnomalyDetector.detect_sudden_spike(Repo(id=1), snaps, thresholds=load_thresholds(db))

    def test_the_real_false_positive_no_longer_fires(self, test_db):
        # 取自正式資料庫的實際序列
        snaps = self._snaps([
            ("2026-08-26", 197634), ("2026-08-23", 197368), ("2026-08-22", 197330),
            ("2026-08-21", 197210), ("2026-08-18", 197022), ("2026-08-16", 197059),
            ("2026-08-15", 197041),
        ])
        latest, avg = AnomalyDetector._calculate_star_deltas(snaps)

        # 266 顆星跨三天 = 88.7/天，不是 266/天
        assert latest == pytest.approx(266 / 3, abs=0.1)
        assert avg == pytest.approx(44.0, abs=0.5)
        assert self._detect(test_db, snaps) is None

    def test_a_genuine_single_day_spike_still_fires(self, test_db):
        """對照組：真的在一天內暴增時照樣觸發。"""
        # 每天穩定 +20，最後一天 +400
        snaps = self._snaps([
            ("2026-08-26", 10500), ("2026-08-25", 10100), ("2026-08-24", 10080),
            ("2026-08-23", 10060), ("2026-08-22", 10040), ("2026-08-21", 10020),
        ])
        result = self._detect(test_db, snaps)

        assert result is not None
        assert result.velocity_value == pytest.approx(400.0)
        assert result.baseline_value == pytest.approx(20.0)

    def test_same_day_duplicates_are_skipped_not_divided_by_zero(self):
        """同一天兩筆快照 span=0，直接除會炸。"""
        from services.anomaly_detector import AnomalyDetector

        snaps = self._snaps([
            ("2026-08-26", 10500), ("2026-08-26", 10490), ("2026-08-25", 10400),
            ("2026-08-24", 10300),
        ])
        latest, avg = AnomalyDetector._calculate_star_deltas(snaps)

        # 第一對（同一天，span=0）被跳過，於是：
        #   最新 = 10490 → 10400 跨 1 天 = +90/天
        #   平均 = 其餘的 10400 → 10300 跨 1 天 = +100/天
        assert latest == pytest.approx(90.0)
        assert avg == pytest.approx(100.0)

    def test_a_gap_that_would_have_tripled_the_number_is_not_inflated(self):
        """同樣的絕對增量，跨越天數不同就該得到不同的日均。"""
        from services.anomaly_detector import AnomalyDetector

        one_day = self._snaps([("2026-08-26", 1300), ("2026-08-25", 1000), ("2026-08-24", 900)])
        three_day = self._snaps([("2026-08-26", 1300), ("2026-08-23", 1000), ("2026-08-22", 900)])

        assert AnomalyDetector._calculate_star_deltas(one_day)[0] == pytest.approx(300.0)
        assert AnomalyDetector._calculate_star_deltas(three_day)[0] == pytest.approx(100.0)


class TestSaveFailureIsDistinguishableFromNoSignals:
    """「偵測到 5 個但存不進去」與「今天真的沒訊號」必須可區分。

    save_detected_signals 失敗時回 0 的話，job 摘要讀起來就是「今天很平靜」——
    early_signals 表可以空上幾個月都沒人發現，這條路徑就是這種黑洞的一個入口。
    """

    def test_save_failure_returns_none_not_zero(self, test_db, monkeypatch):
        from unittest.mock import MagicMock
        from sqlalchemy.exc import SQLAlchemyError
        from services.anomaly_detector import save_detected_signals

        db = MagicMock()
        db.commit.side_effect = SQLAlchemyError("disk full")

        assert save_detected_signals([MagicMock()], db) is None
        db.rollback.assert_called_once()

    def test_run_detection_reports_save_failed(self, test_db, monkeypatch):
        from unittest.mock import MagicMock
        from services import anomaly_detector as mod

        fake_signal = MagicMock(signal_type="sudden_spike")
        monkeypatch.setattr(mod.AnomalyDetector, "detect_all_counting_checked", lambda _self, _db: ([fake_signal], 1))
        monkeypatch.setattr(mod, "save_detected_signals", lambda signals, db: None)

        result = mod.AnomalyDetector().run_detection(test_db)

        # 前提：這一輪真的偵測到一筆
        assert result["by_type"] == {"sudden_spike": 1}
        assert result["save_failed"] is True
        # 沒存進去就不能宣稱寫入了任何東西
        assert result["signals_detected"] == 0

    def test_successful_save_reports_clean(self, test_db, monkeypatch):
        from services import anomaly_detector as mod

        monkeypatch.setattr(mod.AnomalyDetector, "detect_all_counting_checked", lambda _self, _db: ([], 1))

        result = mod.AnomalyDetector().run_detection(test_db)

        assert result["save_failed"] is False
        assert result["signals_detected"] == 0


class TestBreakoutUsesTheNormalisedVelocitySignal:
    """本週 velocity 讀 VELOCITY 訊號，不要自己拿 delta_7d 除以名目的 7。

    「用假設的天數當分母」這個 bug class 的另外兩處也都除以實際天數：
    analyzer.calculate_velocity/calculate_acceleration 與 _calculate_star_deltas。

    快照有缺口時回溯會讓「7 日窗」實際跨 8–10 天（對正式資料庫實測：1507 個
    觀測有 376 個、25% 不是 7 天），而 calculate_delta 刻意不縮放，所以
    delta_7d/7 會高估本週 velocity：跨 9 天時高估 29%，最多跨 10 天、高估 43%。例如真實日增 1.56 顆、
    跨 9 天的 repo 被算成 2.0，剛好達到 BREAKOUT_VELOCITY_THRESHOLD，觸發不存在的 breakout。
    """

    @staticmethod
    def _signals(db, repo_id, *, delta_7d, delta_30d, velocity):
        from db.models import Signal
        db.query(Signal).filter(Signal.repo_id == repo_id).delete()
        for st, v in (
            (SignalType.STARS_DELTA_7D, delta_7d),
            (SignalType.STARS_DELTA_30D, delta_30d),
            (SignalType.VELOCITY, velocity),
        ):
            db.add(Signal(repo_id=repo_id, signal_type=st, value=v, calculated_at=utc_now()))
        db.commit()

    def test_gap_inflated_week_does_not_trigger_a_false_breakout(self, test_db, mock_repo):
        """缺快照的日子：delta_7d 涵蓋 9 天，真實 velocity 1.78 < 門檻 2。

        除以名目 7 會得到 2.29 而觸發；讀 VELOCITY 訊號則不會。
        """
        self._signals(test_db, mock_repo.id, delta_7d=16, delta_30d=10, velocity=16 / 9)

        assert _breakout(test_db, mock_repo) is None, (
            "真實日增 1.78 顆沒有越過門檻 2，不該因為分母寫死 7 就觸發"
        )

    def test_genuine_breakout_still_triggers(self, test_db, mock_repo):
        """對照組：真的每天漲 5 顆、前幾週在掉——必須觸發。

        少了這條，把 is_breakout 直接改成 False 也會讓上面那條通過。
        """
        self._signals(test_db, mock_repo.id, delta_7d=35, delta_30d=30, velocity=5.0)

        result = _breakout(test_db, mock_repo)
        assert result is not None
        assert result.velocity_value == pytest.approx(5.0)

    def test_missing_velocity_signal_is_insufficient_data(self, test_db, mock_repo):
        """VELOCITY 算不出來（快照不足）時不能退回自己用 delta 推導。"""
        from db.models import Signal
        test_db.query(Signal).filter(Signal.repo_id == mock_repo.id).delete()
        for st, v in ((SignalType.STARS_DELTA_7D, 35), (SignalType.STARS_DELTA_30D, 30)):
            test_db.add(Signal(repo_id=mock_repo.id, signal_type=st, value=v, calculated_at=utc_now()))
        test_db.commit()

        assert _breakout(test_db, mock_repo) is None

    def test_flat_previous_weeks_count_as_stalled(self, test_db, mock_repo):
        """前幾週剛好持平（差值為 0）也算停滯，要觸發：條件是 <= 0，不是 < 0。"""
        self._signals(test_db, mock_repo.id, delta_7d=35, delta_30d=35, velocity=5.0)

        assert _breakout(test_db, mock_repo) is not None


def _existing(db, repo, severity, *, acknowledged=False, signal_type=EarlySignalType.RISING_STAR):
    signal = EarlySignal(
        repo_id=repo.id, signal_type=signal_type, severity=severity, description="existing",
        detected_at=utc_now(), expires_at=utc_now() + timedelta(days=7),
        acknowledged=acknowledged, acknowledged_at=utc_now() if acknowledged else None,
    )
    db.add(signal)
    db.commit()
    return signal


def _rising_star_conditions(db, repo, velocity):
    # stars=1000：velocity 12 → low、20 → medium、60 → high（見 RISING_STAR_SEVERITY_*）
    db.query(RepoSnapshot).filter(RepoSnapshot.repo_id == repo.id).delete()
    db.query(Signal).filter(Signal.repo_id == repo.id).delete()
    db.add_all([
        RepoSnapshot(repo_id=repo.id, snapshot_date=utc_today(), stars=1000),
        Signal(repo_id=repo.id, signal_type=SignalType.VELOCITY, value=velocity,
               calculated_at=utc_now()),
    ])
    db.commit()


def _rising_stars(result):
    return [s for s in result if s.signal_type == EarlySignalType.RISING_STAR]


class TestEscalation:
    """同一件事、同一個等級只算一次；嚴重度升高是新狀況，要重新出現（告警系統的標準語意）。"""

    def test_acknowledged_low_does_not_hide_an_escalation(self, test_db, mock_repo):
        _existing(test_db, mock_repo, EarlySignalSeverity.LOW, acknowledged=True)
        _rising_star_conditions(test_db, mock_repo, velocity=60.0)

        found = _rising_stars(_detect_all_for_repo(test_db, mock_repo))

        assert [s.severity for s in found] == [EarlySignalSeverity.HIGH]

    def test_unacknowledged_medium_does_not_hide_an_escalation(self, test_db, mock_repo):
        _existing(test_db, mock_repo, EarlySignalSeverity.MEDIUM)
        _rising_star_conditions(test_db, mock_repo, velocity=60.0)

        found = _rising_stars(_detect_all_for_repo(test_db, mock_repo))

        assert [s.severity for s in found] == [EarlySignalSeverity.HIGH]

    def test_same_severity_is_still_suppressed(self, test_db, mock_repo):
        _existing(test_db, mock_repo, EarlySignalSeverity.LOW, acknowledged=True)
        _rising_star_conditions(test_db, mock_repo, velocity=12.0)

        assert _rising_stars(_detect_all_for_repo(test_db, mock_repo)) == []

    def test_lower_severity_is_still_suppressed(self, test_db, mock_repo):
        _existing(test_db, mock_repo, EarlySignalSeverity.HIGH)
        _rising_star_conditions(test_db, mock_repo, velocity=12.0)

        assert _rising_stars(_detect_all_for_repo(test_db, mock_repo)) == []

    def test_map_keeps_the_highest_severity_and_a_higher_one_still_escalates(self, test_db, mock_repo):
        """同一個 repo、同一種訊號有多筆未過期的時，抑制 map 記最高的那個；新訊號比它高仍要建立。"""
        _existing(test_db, mock_repo, EarlySignalSeverity.LOW, acknowledged=True)
        _existing(test_db, mock_repo, EarlySignalSeverity.MEDIUM)
        _rising_star_conditions(test_db, mock_repo, velocity=60.0)

        active = _build_active_severity_map(test_db)

        assert active[(mock_repo.id, EarlySignalType.RISING_STAR)] == EarlySignalSeverity.MEDIUM
        found = _rising_stars(_detect_all_for_repo(test_db, mock_repo))
        assert [s.severity for s in found] == [EarlySignalSeverity.HIGH]

    def test_saving_never_expires_a_more_severe_signal(self, test_db, mock_repo):
        # collector 與 app 各自偵測：一邊依舊資料建好 map 後，另一邊先寫進了 HIGH；
        # 前者晚到的 LOW 不能把 HIGH 設成過期
        from services.anomaly_detector import save_detected_signals
        high = _existing(test_db, mock_repo, EarlySignalSeverity.HIGH)
        late_low = EarlySignal(repo_id=mock_repo.id, signal_type=EarlySignalType.RISING_STAR,
                               severity=EarlySignalSeverity.LOW, description="late",
                               detected_at=utc_now(), expires_at=utc_now() + timedelta(days=7))

        save_detected_signals([late_low], test_db)

        test_db.refresh(high)
        assert high.expires_at is not None
        assert high.expires_at > utc_now()

    def test_saving_an_escalation_expires_what_it_replaces(self, test_db, mock_repo):
        # 舊的那筆過期，SignalSpotlight 只剩一筆；新的一筆拿新 id，出現在摘要裡
        from services.anomaly_detector import save_detected_signals
        old = _existing(test_db, mock_repo, EarlySignalSeverity.LOW)
        other_type = _existing(test_db, mock_repo, EarlySignalSeverity.LOW,
                               signal_type=EarlySignalType.SUDDEN_SPIKE)
        other_repo = Repo(owner="o", name="other", full_name="o/other",
                          url="https://github.com/o/other", github_id=424242)
        test_db.add(other_repo)
        test_db.commit()
        other_repos_signal = _existing(test_db, other_repo, EarlySignalSeverity.LOW)
        _rising_star_conditions(test_db, mock_repo, velocity=60.0)
        found = _rising_stars(_detect_all_for_repo(test_db, mock_repo))

        assert save_detected_signals(found, test_db) == 1

        test_db.refresh(old)
        test_db.refresh(other_type)
        test_db.refresh(other_repos_signal)
        assert old.expires_at is not None
        assert other_type.expires_at is not None
        assert other_repos_signal.expires_at is not None
        assert old.expires_at <= utc_now()
        assert other_type.expires_at > utc_now()  # 別的類型不受影響
        assert other_repos_signal.expires_at > utc_now()  # 別的 repo 不受影響


class TestDetectorsUseThePassedThresholds:
    """設定頁可調的四個門檻在每一輪開頭讀一次、傳給偵測器：偵測器用傳進來的值，模組常數只是預設值。

    前三條都取預設值以外的門檻，邊界兩側各一筆：偵測器讀模組常數的話，不該觸發的那一筆會觸發。
    viral_hn 的同一件事守在 TestDetectViralHN::test_a_score_exactly_at_the_minimum_counts
    """

    @pytest.mark.parametrize(("velocity", "fires"), [(15.0, True), (14.9, False)])
    def test_rising_star_uses_the_passed_minimum_velocity(self, test_db, mock_repo, velocity, fires):
        # 4000 星：velocity/stars 不到 0.01，觸不觸發只看最低 velocity
        test_db.add_all([
            RepoSnapshot(repo_id=mock_repo.id, snapshot_date=utc_today(), stars=4000),
            Signal(repo_id=mock_repo.id, signal_type=SignalType.VELOCITY, value=velocity, calculated_at=utc_now()),
        ])
        test_db.commit()

        result = _rising_star(test_db, mock_repo, _with(test_db, rising_star_min_velocity=15.0))

        assert (result is not None) is fires

    @pytest.mark.parametrize(("latest", "fires"), [(301, True), (300, False)])
    def test_sudden_spike_uses_the_passed_multiplier(self, test_db, mock_repo, latest, fires):
        # 之前兩天每天 +50，最後一天 +latest：門檻 6 倍是 300，要嚴格超過才算
        today = utc_today()
        for days_ago, stars in ((3, 1000), (2, 1050), (1, 1100), (0, 1100 + latest)):
            test_db.add(RepoSnapshot(repo_id=mock_repo.id, snapshot_date=today - timedelta(days=days_ago), stars=stars))
        test_db.commit()

        result = _sudden_spike(test_db, mock_repo, _with(test_db, sudden_spike_multiplier=6.0))

        assert (result is not None) is fires

    @pytest.mark.parametrize(("velocity", "fires"), [(6.0, True), (5.9, False)])
    def test_breakout_uses_the_passed_velocity_threshold(self, test_db, mock_repo, velocity, fires):
        # 前幾週 40 − 42 = −2，停滯的條件成立：觸不觸發只看本週 velocity
        for signal_type, value in (
            (SignalType.STARS_DELTA_7D, 42.0), (SignalType.STARS_DELTA_30D, 40.0), (SignalType.VELOCITY, velocity),
        ):
            test_db.add(Signal(repo_id=mock_repo.id, signal_type=signal_type, value=value, calculated_at=utc_now()))
        test_db.commit()

        result = _breakout(test_db, mock_repo, _with(test_db, breakout_velocity_threshold=6.0))

        assert (result is not None) is fires

    @pytest.mark.parametrize("function", [
        AnomalyDetector.detect_rising_star,
        AnomalyDetector.detect_sudden_spike,
        AnomalyDetector.detect_breakout,
        AnomalyDetector.detect_all_for_repo,
        _build_hn_signal_map,
    ], ids=lambda function: function.__name__)
    def test_thresholds_have_no_default(self, function):
        """呼叫端漏傳門檻時要當場丟 TypeError（型別檢查也抓得到），不能默默用預設值。"""
        assert inspect.signature(function).parameters["thresholds"].default is inspect.Parameter.empty


class TestThresholdsAreReadEachRound:
    """門檻在每一輪偵測開頭從設定讀一次，傳到每個偵測器與 HN 預載。經過 PUT /signal-thresholds 改 rising star 的門檻、
    下一輪用新值，守在 test_app_settings_router 的 TestUpdateSignalThresholds；其他三個門檻從設定傳下去的接線守在這裡"""

    @pytest.mark.parametrize(("key", "value", "signal_type"), [
        (AppSettingKey.SIGNAL_SUDDEN_SPIKE_MULTIPLIER, "6", EarlySignalType.SUDDEN_SPIKE),
        (AppSettingKey.SIGNAL_BREAKOUT_VELOCITY_THRESHOLD, "6", EarlySignalType.BREAKOUT),
        (AppSettingKey.SIGNAL_VIRAL_HN_MIN_SCORE, "150", EarlySignalType.VIRAL_HN),
    ])
    def test_the_saved_threshold_reaches_its_detector(self, test_db, mock_repo, key, value, signal_type):
        """同一份資料在預設門檻下 sudden spike、breakout、viral HN 都觸發；設定裡存了較嚴的其中一個門檻之後，
        run_detection 只少那一種：從設定讀到的值有傳到那個偵測器（viral HN 是傳到 HN 預載）"""
        today = utc_today()
        # 每日增量依序 +50、+50、+300：最新一段剛好是平均的 6 倍，倍率 6 時不算暴漲（要超過）
        for days_ago, stars in ((3, 1000), (2, 1050), (1, 1100), (0, 1400)):
            test_db.add(RepoSnapshot(repo_id=mock_repo.id, snapshot_date=today - timedelta(days=days_ago), stars=stars))
        # 前幾週 40 − 42 = −2（停滯），本週 velocity 5.9：門檻 6 時不算 breakout
        for st, v in ((SignalType.STARS_DELTA_7D, 42.0), (SignalType.STARS_DELTA_30D, 40.0), (SignalType.VELOCITY, 5.9)):
            test_db.add(Signal(repo_id=mock_repo.id, signal_type=st, value=v, calculated_at=utc_now()))
        # 剛發文、149 分：最低分 150 時不算
        test_db.add(ContextSignal(
            repo_id=mock_repo.id, signal_type=ContextSignalType.HACKER_NEWS, external_id="hn", title="hn",
            url="https://news.ycombinator.com/item?id=hn", score=149, published_at=utc_now(), fetched_at=utc_now(),
        ))
        test_db.commit()
        all_three = {EarlySignalType.SUDDEN_SPIKE, EarlySignalType.BREAKOUT, EarlySignalType.VIRAL_HN}
        assert all_three <= {s.signal_type for s in AnomalyDetector().detect_all(test_db)}, "前提：預設門檻下三種都觸發"

        test_db.add(AppSetting(key=key, value=value))
        test_db.commit()
        by_type = run_detection(test_db)["by_type"]

        assert signal_type not in by_type
        # 另外兩種照舊：不是整輪什麼都沒偵測到
        assert all_three - {signal_type} <= set(by_type)

    def test_a_failed_settings_read_uses_the_defaults_and_detection_completes(self, test_db, mock_repo, monkeypatch):
        from sqlalchemy.exc import OperationalError

        # 設定裡存的是 15，讀得到的話 velocity 10 不會觸發；讀不到時用預設的 10，剛好觸發。4000 星：比率那條不成立
        test_db.add(AppSetting(key=AppSettingKey.SIGNAL_RISING_STAR_MIN_VELOCITY, value="15"))
        test_db.add_all([
            RepoSnapshot(repo_id=mock_repo.id, snapshot_date=utc_today(), stars=4000),
            Signal(repo_id=mock_repo.id, signal_type=SignalType.VELOCITY, value=10.0, calculated_at=utc_now()),
        ])
        test_db.commit()

        def locked(*_args, **_kwargs):
            raise OperationalError("SELECT app_settings", {}, Exception("database is locked"))
        monkeypatch.setattr("services.settings.get_setting", locked)

        result = run_detection(test_db)

        assert result["save_failed"] is False
        assert result["by_type"] == {EarlySignalType.RISING_STAR: 1}


def _breakout_history(db, repo, monkeypatch, *, calculated_on: date, month_end_days_ago: int = 34) -> None:
    """種一個會觸發 breakout 的 repo，差值訊號由 analyzer 在 calculated_on 那天算出（calculated_at 是那天中午）。

    快照只有 calculated_on、往前 7 天、往前 month_end_days_ago 天（31–37）：往前 30 天到那天之前沒有快照，
    30 日差值的過去端回溯到那天，兩個過去端相隔 month_end_days_ago − 7 天（預設 34，相隔 27 天）。
    星數 1000 → 946 → 981：7 日差值 35（velocity 5）、30 日差值 −19，前幾週 −54
    """
    for days_ago, stars in ((month_end_days_ago, 1000), (7, 946), (0, 981)):
        day = calculated_on - timedelta(days=days_ago)
        db.add(RepoSnapshot(repo_id=repo.id, snapshot_date=day, stars=stars, forks=0, watchers=0, open_issues=0,
                            fetched_at=datetime.combine(day, time(12))))
    db.commit()
    with monkeypatch.context() as clock:
        clock.setattr("services.analyzer.utc_today", lambda: calculated_on)
        clock.setattr("services.analyzer.utc_now", lambda: datetime.combine(calculated_on, time(12)))
        calculate_signals(repo.id, db)
    db.commit()


def _breakouts(db) -> list[EarlySignal]:
    return [s for s in AnomalyDetector().detect_all(db) if s.signal_type == EarlySignalType.BREAKOUT]


def _set_calculated_at(db, repo, signal_type: str, at: datetime) -> None:
    db.query(Signal).filter(Signal.repo_id == repo.id, Signal.signal_type == signal_type).update(
        {Signal.calculated_at: at}, synchronize_session=False,
    )
    db.commit()


class TestBreakoutPrevWeeksRateUsesTheActualSpan:
    """breakout 顯示的「前幾週每天幾顆」：分子是判定用的 30 日差值 − 7 日差值，分母是 analyzer 算這兩個差值時
    兩個過去端快照之間的實際天數（快照有缺口時不一定是名目的 23 天）。重找不到兩端時退回 23 天，判定不變。

    _breakout_history 種的前幾週是 −54：除以 27 天是每天 −2.0，除以 23 天是 −2.3
    """

    def test_a_gap_makes_the_span_27_days(self, test_db, mock_repo, monkeypatch):
        _breakout_history(test_db, mock_repo, monkeypatch, calculated_on=utc_today())

        [breakout] = _breakouts(test_db)

        assert breakout.velocity_value == pytest.approx(5.0)
        assert breakout.baseline_value == pytest.approx(-54 / 27)
        assert breakout.description == "Breakout: velocity went from -2.0 to 5.0 stars/day"

    def test_signals_calculated_days_ago_find_their_ends_from_that_day(self, test_db, mock_repo, monkeypatch):
        """這一輪沒抓到的 repo，訊號是之前某天算的：兩端從 calculated_at 那天往回找，不是從偵測當天。
        從今天往回找的話今天沒有快照，只能退回 23 天；30 日那一端在今天往前 39 天，也在從今天算的範圍外"""
        _breakout_history(test_db, mock_repo, monkeypatch, calculated_on=utc_today() - timedelta(days=5))

        [breakout] = _breakouts(test_db)

        assert breakout.baseline_value == pytest.approx(-54 / 27)

    def test_each_repo_finds_its_ends_from_its_own_signals_day(self, test_db, mock_repo, monkeypatch):
        """同一輪裡各 repo 的訊號可能是不同天算的（有的 repo 這一輪沒抓到）：每個 repo 用自己那兩筆訊號的日期找兩端。

        前兩天算的那個 repo，三筆快照都落在今天算的那個 repo 的範圍裡：拿到別的 repo 的訊號日期就會找錯端點或退回 23 天
        """
        other = Repo(owner="o", name="other", full_name="o/other", url="https://github.com/o/other")
        test_db.add(other)
        test_db.commit()
        _breakout_history(test_db, mock_repo, monkeypatch, calculated_on=utc_today())
        _breakout_history(test_db, other, monkeypatch, calculated_on=utc_today() - timedelta(days=2),
                          month_end_days_ago=32)

        assert _build_prev_weeks_span_map(test_db, [mock_repo.id, other.id]) == {mock_repo.id: 27, other.id: 25}

    def test_falls_back_to_23_days_when_retention_removed_the_30_day_end(self, test_db, mock_repo, monkeypatch):
        """保留天數設成最少的 30 天時，快照清理會刪掉往前 30 天以前的快照，往前 34 天那一端就不見了。
        這個 repo 之後沒有抓成功、訊號沒重算的話，偵測時重找不到兩端：分母退回 23 天，判定照舊"""
        from contextlib import contextmanager
        from unittest.mock import patch

        from services.scheduler import cleanup_old_snapshots

        @contextmanager
        def session():
            yield test_db

        _breakout_history(test_db, mock_repo, monkeypatch, calculated_on=utc_today())
        with patch("services.scheduler.get_db_session", new=session):
            assert cleanup_old_snapshots(retention_days=30) == 1

        [breakout] = _breakouts(test_db)

        assert breakout.velocity_value == pytest.approx(5.0)
        assert breakout.baseline_value == pytest.approx(-54 / 23)
        assert breakout.description == "Breakout: velocity went from -2.3 to 5.0 stars/day"

    @pytest.mark.parametrize(("week_at", "month_at"), [
        # calculated_at 是每一筆寫入當下的 utc_now()，7 日那筆先寫：午夜落在兩筆之間。隔天沒有快照，「今天」那一端也找不到
        pytest.param("before", "after", id="midnight_between_the_two_writes"),
        # 兩筆都在午夜之後寫入：analyzer 當時的今天是前一天，從隔天往回找不到「今天」那一端
        pytest.param("after", "after", id="midnight_before_both_writes"),
        # 時鐘在兩筆之間往回調、跨回前一天：30 日那筆的日期就是當時的今天，兩端都找得到，但兩筆不是同一天，分不出哪天才對
        pytest.param("after", "before", id="clock_set_back_between_the_two_writes"),
    ])
    def test_falls_back_to_23_days_when_the_two_signals_are_not_from_the_same_day(
        self, test_db, mock_repo, monkeypatch, week_at, month_at,
    ):
        yesterday = utc_today() - timedelta(days=1)
        moments = {
            "before": datetime.combine(yesterday, time(23, 59, 59, 999999)),
            "after": datetime.combine(utc_today(), time(0, 0, 0, 1)),
        }
        # 多放一筆往前 1 天的快照，1 日差值就算得出來、排在 7 日那筆之前寫入。預載只用每個 repo 第一列帶的訊號時間：
        # 7 日那個 join 漏了訊號種類的條件、又剛好照寫入順序列出時，少了這筆的話第一列就是 7 日那筆，漏了也看不出來
        test_db.add(RepoSnapshot(repo_id=mock_repo.id, snapshot_date=yesterday - timedelta(days=1), stars=981,
                                 forks=0, watchers=0, open_issues=0,
                                 fetched_at=datetime.combine(yesterday - timedelta(days=1), time(12))))
        test_db.commit()
        _breakout_history(test_db, mock_repo, monkeypatch, calculated_on=yesterday)
        _set_calculated_at(test_db, mock_repo, SignalType.STARS_DELTA_7D, moments[week_at])
        _set_calculated_at(test_db, mock_repo, SignalType.STARS_DELTA_30D, moments[month_at])

        [breakout] = _breakouts(test_db)

        assert breakout.velocity_value == pytest.approx(5.0)
        assert breakout.baseline_value == pytest.approx(-54 / 23)

    def test_a_missing_7_day_end_alone_leaves_the_repo_out(self, test_db, mock_repo, monkeypatch):
        """只少 7 日那一端時也不在預載裡，不拿 None 當端點。

        30 日那一端單獨不見的情況見 test_falls_back_to_23_days_when_retention_removed_the_30_day_end
        """
        _breakout_history(test_db, mock_repo, monkeypatch, calculated_on=utc_today())
        test_db.query(RepoSnapshot).filter(
            RepoSnapshot.repo_id == mock_repo.id, RepoSnapshot.snapshot_date == utc_today() - timedelta(days=7),
        ).delete()
        test_db.commit()

        assert _build_prev_weeks_span_map(test_db, [mock_repo.id]) == {}

    def test_the_span_preload_reads_only_the_days_analyzer_looks_at(self, test_db, mock_repo, monkeypatch):
        """每個 repo 只讀訊號那天往前 SIGNAL_SNAPSHOT_LOOKBACK_DAYS 天到那天的快照：
        抓取的快照留 90 天（可調）、回填的一直留著，範圍外的讀出來也用不到。訊號那天之後的快照（回填補的）也不讀"""
        from services import anomaly_detector

        calculated_on = utc_today() - timedelta(days=3)
        for days_ago in range(-3, SIGNAL_SNAPSHOT_LOOKBACK_DAYS + 9):
            test_db.add(RepoSnapshot(repo_id=mock_repo.id, snapshot_date=calculated_on - timedelta(days=days_ago),
                                     stars=1000, forks=0, watchers=0, open_issues=0))
        for signal_type in (SignalType.STARS_DELTA_7D, SignalType.STARS_DELTA_30D):
            test_db.add(Signal(repo_id=mock_repo.id, signal_type=signal_type, value=0.0,
                               calculated_at=datetime.combine(calculated_on, time(12))))
        test_db.commit()
        seen: list[set[date]] = []

        def spy(snap_by_date, days, *, today=None):
            seen.append(set(snap_by_date))
            return _snapshot_pair(snap_by_date, days, today=today)
        monkeypatch.setattr(anomaly_detector, "_snapshot_pair", spy)

        assert _build_prev_weeks_span_map(test_db, [mock_repo.id]) == {mock_repo.id: 23}
        expected = {calculated_on - timedelta(days=d) for d in range(SIGNAL_SNAPSHOT_LOOKBACK_DAYS + 1)}
        assert seen == [expected, expected]

    def test_the_span_preload_does_not_query_per_repo(self, test_db, count_queries, monkeypatch):
        """兩端的快照與訊號日期一次查詢預載：查詢數跟有差值訊號的 repo 數無關"""
        def track(name: str) -> int:
            repo = Repo(owner="o", name=name, full_name=f"o/{name}", url=f"https://github.com/o/{name}")
            test_db.add(repo)
            test_db.commit()
            _breakout_history(test_db, repo, monkeypatch, calculated_on=utc_today())
            return int(repo.id)

        def detect() -> int:
            test_db.expunge_all()
            with count_queries() as statements:
                AnomalyDetector().detect_all_counting_checked(test_db)
            return len(statements)

        ids = [track("r-0")]
        with_one = detect()
        ids += [track(f"r-{i}") for i in range(1, 5)]
        with_five = detect()

        # 前提：五個 repo 都真的找到了兩端，不是全部退回名目值
        assert _build_prev_weeks_span_map(test_db, ids) == dict.fromkeys(ids, 27)
        assert with_five == with_one
