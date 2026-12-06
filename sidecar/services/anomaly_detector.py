"""
異常偵測服務，用於識別早期訊號。
偵測 rising star、突然暴漲、breakout 及其他異常。
"""

import bisect
import logging
import threading
from datetime import timedelta
from typing import Any

from sqlalchemy import func
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from constants import SignalType, EarlySignalType, EarlySignalSeverity, ContextSignalType
from db.models import (
    AppSettingKey, Repo, RepoSnapshot, Signal,
    EarlySignal, ContextSignal,
)
from services.queries import (
    build_signal_map,
    get_snapshot_for_repo, get_signal_value,
)
from schemas.time import to_utc_iso
from services.settings import get_setting, set_setting
from utils.time import utc_now

logger = logging.getLogger(__name__)

# 偵測門檻（可透過 app_settings 覆寫）
# ⚠️ 這個數字被設定頁的 risingStarHint 文案引用（en 與 zh-TW 各一份，寫死
# 「5,000」）。改這裡就要一起改那兩則文案，否則畫面會說一個不成立的條件，
# 而使用者會照著它調 velocity 卻永遠等不到訊號。
RISING_STAR_MAX_STARS = 5000  # 視為「新星」的最大星數
RISING_STAR_MIN_VELOCITY = 10  # 值得注意的最低速度
RISING_STAR_VELOCITY_RATIO = 0.01  # velocity/stars 比率門檻

SUDDEN_SPIKE_MULTIPLIER = 3  # 日增長須為平均值的 3 倍
SUDDEN_SPIKE_MIN_ABSOLUTE = 100  # 最低絕對增長量
# 突然暴漲看最近幾筆快照。是筆數不是天數：快照只在 App 開著或背景收集器執行時抓（關機、睡眠時沒有），
# 有缺口時這幾筆跨的天數比較長
SUDDEN_SPIKE_LOOKBACK_SNAPSHOTS = 30

BREAKOUT_VELOCITY_THRESHOLD = 2  # 當週速度須 > 2

VIRAL_HN_MIN_SCORE = 100  # 觸發的最低 HN 分數
VIRAL_HN_CUTOFF_HOURS = 48  # HN 訊號有效期（小時）

# 預設門檻值（作為備用）
_DEFAULT_THRESHOLDS = {
    "rising_star_min_velocity": float(RISING_STAR_MIN_VELOCITY),
    "sudden_spike_multiplier": float(SUDDEN_SPIKE_MULTIPLIER),
    "breakout_velocity_threshold": float(BREAKOUT_VELOCITY_THRESHOLD),
    "viral_hn_min_score": int(VIRAL_HN_MIN_SCORE),
}


def get_thresholds(db: "Session") -> dict:
    """從 app_settings 讀取門檻設定，不存在或讀取失敗則回傳預設值。"""
    from db.models import AppSettingKey
    from services.settings import get_setting

    try:
        return {
            "rising_star_min_velocity": float(
                get_setting(AppSettingKey.SIGNAL_RISING_STAR_MIN_VELOCITY, db)
                or _DEFAULT_THRESHOLDS["rising_star_min_velocity"]
            ),
            "sudden_spike_multiplier": float(
                get_setting(AppSettingKey.SIGNAL_SUDDEN_SPIKE_MULTIPLIER, db)
                or _DEFAULT_THRESHOLDS["sudden_spike_multiplier"]
            ),
            "breakout_velocity_threshold": float(
                get_setting(AppSettingKey.SIGNAL_BREAKOUT_VELOCITY_THRESHOLD, db)
                or _DEFAULT_THRESHOLDS["breakout_velocity_threshold"]
            ),
            "viral_hn_min_score": int(
                get_setting(AppSettingKey.SIGNAL_VIRAL_HN_MIN_SCORE, db)
                or _DEFAULT_THRESHOLDS["viral_hn_min_score"]
            ),
        }
    except Exception as e:
        logger.warning(f"[偵測門檻] 讀取失敗，使用預設值: {e}")
        return dict(_DEFAULT_THRESHOLDS)


def save_thresholds(updates: dict, db: "Session") -> None:
    """將門檻設定寫入 app_settings。"""
    from db.models import AppSettingKey
    from services.settings import set_setting

    key_map = {
        "rising_star_min_velocity": AppSettingKey.SIGNAL_RISING_STAR_MIN_VELOCITY,
        "sudden_spike_multiplier": AppSettingKey.SIGNAL_SUDDEN_SPIKE_MULTIPLIER,
        "breakout_velocity_threshold": AppSettingKey.SIGNAL_BREAKOUT_VELOCITY_THRESHOLD,
        "viral_hn_min_score": AppSettingKey.SIGNAL_VIRAL_HN_MIN_SCORE,
    }
    for field, value in updates.items():
        if field in key_map:
            set_setting(key_map[field], str(value), db)


_thresholds_lock = threading.Lock()  # 防止併發寫入


def reload_thresholds_from_db(db: "Session") -> None:
    """從 DB 重新載入門檻，更新此模組的全域變數（供排程器呼叫）。"""
    global RISING_STAR_MIN_VELOCITY, SUDDEN_SPIKE_MULTIPLIER
    global BREAKOUT_VELOCITY_THRESHOLD, VIRAL_HN_MIN_SCORE
    thresholds = get_thresholds(db)
    with _thresholds_lock:
        RISING_STAR_MIN_VELOCITY = thresholds["rising_star_min_velocity"]
        SUDDEN_SPIKE_MULTIPLIER = thresholds["sudden_spike_multiplier"]
        BREAKOUT_VELOCITY_THRESHOLD = thresholds["breakout_velocity_threshold"]
        VIRAL_HN_MIN_SCORE = thresholds["viral_hn_min_score"]


# 嚴重度門檻（各偵測器）
RISING_STAR_SEVERITY_HIGH = 50
RISING_STAR_SEVERITY_MEDIUM = 20
RISING_STAR_VELOCITY_RATIO_HIGH = 0.05
RISING_STAR_VELOCITY_RATIO_MEDIUM = 0.02
SUDDEN_SPIKE_SEVERITY_HIGH = 1000
SUDDEN_SPIKE_SEVERITY_MEDIUM = 500
BREAKOUT_SEVERITY_HIGH = 10
BREAKOUT_SEVERITY_MEDIUM = 5
VIRAL_HN_SEVERITY_HIGH = 500
VIRAL_HN_SEVERITY_MEDIUM = 200


def _determine_severity(
    value: float,
    high_threshold: float,
    medium_threshold: float,
) -> str:
    """根據值與門檻判斷嚴重等級。"""
    if value >= high_threshold:
        return EarlySignalSeverity.HIGH
    if value >= medium_threshold:
        return EarlySignalSeverity.MEDIUM
    return EarlySignalSeverity.LOW


# 去重的語意（同告警系統）：同一件事、同一個等級只算一次，不論是否已處理——
# 按掉之後重建的那筆會拿到新 id，在「自上次以來」摘要裡以新訊號身分再出現；
# 嚴重度升高則是新狀況，要重新出現（save_detected_signals 會讓被取代的那筆過期）
_SEVERITY_RANK: dict[str, int] = {
    EarlySignalSeverity.LOW: 0, EarlySignalSeverity.MEDIUM: 1, EarlySignalSeverity.HIGH: 2,
}


def _severity_rank(severity: str) -> int:
    return _SEVERITY_RANK.get(severity, 0)


def _active_severity(repo_id: int, signal_type: str, db: Session) -> str | None:
    """未過期的同類型 signal 中最高的嚴重度（含已處理）；沒有則 None。單次查詢 fallback。"""
    rows = db.query(EarlySignal.severity).filter(
        EarlySignal.repo_id == repo_id,
        EarlySignal.signal_type == signal_type,
        EarlySignal.expires_at > utc_now(),
    ).all()
    severities: list[str] = [row[0] for row in rows]
    return max(severities, key=_severity_rank, default=None)


def _build_active_severity_map(db: Session) -> dict[tuple[int, str], str]:
    """一次性預載 {(repo_id, signal_type): 未過期訊號中最高的嚴重度}（含已處理）。"""
    rows = db.query(
        EarlySignal.repo_id, EarlySignal.signal_type, EarlySignal.severity
    ).filter(
        EarlySignal.expires_at > utc_now(),
    ).all()
    active: dict[tuple[int, str], str] = {}
    for repo_id, signal_type, severity in rows:
        key = (int(repo_id), signal_type)
        if key not in active or _severity_rank(severity) > _severity_rank(active[key]):
            active[key] = severity
    return active


def _determine_rising_star_severity(velocity: float, velocity_ratio: float) -> str:
    """根據 velocity 與 velocity/stars 比例判斷 rising star 嚴重等級。"""
    if velocity >= RISING_STAR_SEVERITY_HIGH or velocity_ratio >= RISING_STAR_VELOCITY_RATIO_HIGH:
        return EarlySignalSeverity.HIGH
    if velocity >= RISING_STAR_SEVERITY_MEDIUM or velocity_ratio >= RISING_STAR_VELOCITY_RATIO_MEDIUM:
        return EarlySignalSeverity.MEDIUM
    return EarlySignalSeverity.LOW


def _calculate_velocity_percentile(
    velocity: float,
    velocity_values: list[float] | None,
    db: Session,
) -> float:
    """計算 velocity 的百分位排名。"""
    if velocity_values is not None:
        total = len(velocity_values)
        below = bisect.bisect_left(velocity_values, velocity)
    else:
        from sqlalchemy import func as sa_func
        total = db.query(sa_func.count(Signal.id)).filter(
            Signal.signal_type == SignalType.VELOCITY
        ).scalar() or 0
        below = db.query(sa_func.count(Signal.id)).filter(
            Signal.signal_type == SignalType.VELOCITY,
            Signal.value < velocity
        ).scalar() or 0
    return (below / total * 100) if total > 0 else 0


class AnomalyDetector:
    """偵測早期訊號與異常的服務。"""

    @staticmethod
    def detect_rising_star(
        repo: "Repo",
        db: Session,
        snapshot_map: dict[int, "RepoSnapshot"] | None = None,
        signal_map: dict[int, dict[str, float]] | None = None,
        velocity_values: list[float] | None = None,
    ) -> "EarlySignal | None":
        """
        偵測 rising star 模式。
        條件：stars < 5000 且（velocity > 10 或 velocity/stars > 0.01）
        """
        repo_id: int = repo.id

        snapshot = get_snapshot_for_repo(repo_id, db, snapshot_map)
        if not snapshot or snapshot.stars is None:
            return None

        stars = snapshot.stars

        # 僅處理門檻以下的 repo
        if stars >= RISING_STAR_MAX_STARS:
            return None

        velocity = get_signal_value(repo_id, SignalType.VELOCITY, db, signal_map)
        if velocity is None:
            return None

        # 檢查條件
        velocity_ratio = velocity / stars if stars > 0 else 0
        is_rising = velocity >= RISING_STAR_MIN_VELOCITY or velocity_ratio >= RISING_STAR_VELOCITY_RATIO

        if not is_rising:
            return None

        severity = _determine_rising_star_severity(velocity, velocity_ratio)
        percentile = _calculate_velocity_percentile(velocity, velocity_values, db)

        return EarlySignal(
            repo_id=repo.id,
            signal_type=EarlySignalType.RISING_STAR,
            severity=severity,
            description=f"Rising star: {stars:,} stars with {velocity:.1f} stars/day velocity",
            velocity_value=float(velocity),
            # noinspection PyTypeChecker
            star_count=int(stars),
            percentile_rank=float(percentile),
            detected_at=utc_now(),
            expires_at=utc_now() + timedelta(days=7),
        )

    @staticmethod
    def _calculate_star_deltas(snapshots: list["RepoSnapshot"]) -> tuple[float, float]:
        """
        計算**每日**平均 star 差值（snapshots 由新到舊）。

        每一對相鄰快照要除以它們實際相隔的天數。抓取只在 App 執行時進行，
        所以快照序列本來就會有缺口——把跨三天的增量當成單日，數字會被膨脹三倍。

        2026-08-26 的真實誤報：tensorflow/tensorflow 在 08-23 → 08-26 之間
        增加 266 顆星，偵測器當成「今天 +266」而平均是 65，266 > 65×3 於是觸發
        「暴增」。按實際天數歸一化之後是 88.7/天，而平均是 44/天——88.7 < 44×3，
        根本不該觸發。那是 early_signals 表有史以來的第一筆訊號，而它是錯的。

        回傳 (latest_daily, avg_daily)，兩者都是「每天」。
        """
        rates: list[float] = []
        for i in range(len(snapshots) - 1):
            newer, older = snapshots[i], snapshots[i + 1]
            span = (newer.snapshot_date - older.snapshot_date).days
            if span < 1:
                # 同一天有兩筆（或日期順序異常）：除以零會炸，而且那一對沒有意義
                continue
            rates.append((newer.stars - older.stars) / span)

        if not rates:
            return 0.0, 0.0

        latest_daily = rates[0]
        avg_daily = sum(rates[1:]) / len(rates[1:]) if len(rates) > 1 else 0.0
        return latest_daily, avg_daily

    @staticmethod
    def detect_sudden_spike(
        repo: "Repo",
        db: Session,
        recent_snapshots: list["RepoSnapshot"] | None = None,
    ) -> "EarlySignal | None":
        """
        偵測突然暴漲模式。
        條件：today_delta > 3 倍 avg_daily 且絕對值 > 100
        recent_snapshots: 預載的最近 SUDDEN_SPIKE_LOOKBACK_SNAPSHOTS 筆快照（desc），避免 N+1 查詢。
        """
        # 優先使用預載的快照序列（由 detect_all 批次載入），避免 N+1
        if recent_snapshots is not None:
            snapshots = recent_snapshots
        else:
            snapshots = db.query(RepoSnapshot).filter(
                RepoSnapshot.repo_id == repo.id
            ).order_by(RepoSnapshot.snapshot_date.desc()).limit(SUDDEN_SPIKE_LOOKBACK_SNAPSHOTS).all()

        if len(snapshots) < 3:
            # 至少需要 3 筆快照才能計算歷史平均；2 筆只有 1 個 delta，無法比較
            return None

        # 計算每日差值
        latest_delta, avg_delta = AnomalyDetector._calculate_star_deltas(snapshots)

        if latest_delta == 0:
            return None

        # 檢查暴漲條件
        is_spike = (
            latest_delta > avg_delta * SUDDEN_SPIKE_MULTIPLIER and
            latest_delta >= SUDDEN_SPIKE_MIN_ABSOLUTE
        )

        if not is_spike:
            return None

        severity = _determine_severity(
            latest_delta, SUDDEN_SPIKE_SEVERITY_HIGH, SUDDEN_SPIKE_SEVERITY_MEDIUM
        )

        # noinspection PyTypeChecker
        latest_stars: int = snapshots[0].stars

        return EarlySignal(
            repo_id=repo.id,
            signal_type=EarlySignalType.SUDDEN_SPIKE,
            severity=severity,
            # 不能說 "today"：latest_delta 現在是日均值，而它跨越的可能是好幾天
            description=f"Sudden spike: +{latest_delta:,.0f} stars/day (vs avg {avg_delta:.0f}/day)",
            velocity_value=float(latest_delta),
            baseline_value=float(avg_delta),
            star_count=latest_stars if latest_stars else None,
            detected_at=utc_now(),
            expires_at=utc_now() + timedelta(days=3),  # 短期訊號
        )

    @staticmethod
    def detect_breakout(
        repo: "Repo",
        db: Session,
        snapshot_map: dict[int, "RepoSnapshot"] | None = None,
        signal_map: dict[int, dict[str, float]] | None = None,
    ) -> "EarlySignal | None":
        """
        偵測 breakout 模式。
        條件：前幾週停滯或下滑，且本週 velocity >= 門檻。

        本週 velocity 直接讀 VELOCITY 訊號，**不要**自己拿 delta_7d 除以名目的 7：
        快照有缺口時回溯會讓「7 日窗」實際跨 8–10 天（對正式資料庫實測 25% 的觀測
        不是 7 天），而 calculate_delta 刻意不縮放計數，所以 delta_7d/7 會把 velocity
        高估最多 29%——真實日增 1.56 顆的 repo 被算成 2.0 而觸發不存在的 breakout。
        analyzer.calculate_velocity 已經是「除以兩個快照實際間隔」的單一真相。
        （同一個 bug class 的另外兩處：analyzer 的速率函式、本檔的
        _calculate_star_deltas，都已修正。）
        """
        repo_id: int = repo.id

        current_weekly_velocity = get_signal_value(repo_id, SignalType.VELOCITY, db, signal_map)
        delta_7d_val = get_signal_value(repo_id, SignalType.STARS_DELTA_7D, db, signal_map)
        delta_30d_val = get_signal_value(repo_id, SignalType.STARS_DELTA_30D, db, signal_map)

        if current_weekly_velocity is None or delta_7d_val is None or delta_30d_val is None:
            return None

        # 前幾週的星數變化「量」。閘門只看正負號，所以不需要（在這一層也拿不到）
        # 那段窗口的實際跨距——用差值本身判斷，不要先除出一個假的每日速率
        prev_weeks_delta = delta_30d_val - delta_7d_val

        # 顯示用的每日速率。分母是名目的 23 天（30 − 7）：真正的跨距要有兩端的快照
        # 日期才算得出來，而這一層只有訊號值。這是近似值，不是量測值——它只進
        # description 與 baseline_value，不參與上面的判定
        prev_weeks_velocity = prev_weeks_delta / 23

        # 檢查 breakout 條件
        is_breakout = (
            prev_weeks_delta <= 0 and
            current_weekly_velocity >= BREAKOUT_VELOCITY_THRESHOLD
        )

        if not is_breakout:
            return None

        snapshot = get_snapshot_for_repo(repo_id, db, snapshot_map)

        severity = _determine_severity(
            current_weekly_velocity, BREAKOUT_SEVERITY_HIGH, BREAKOUT_SEVERITY_MEDIUM
        )

        return EarlySignal(
            repo_id=repo.id,
            signal_type=EarlySignalType.BREAKOUT,
            severity=severity,
            description=f"Breakout: velocity went from {prev_weeks_velocity:.1f} to {current_weekly_velocity:.1f} stars/day",
            velocity_value=float(current_weekly_velocity),
            baseline_value=float(prev_weeks_velocity),
            star_count=int(snapshot.stars) if snapshot and snapshot.stars else None,
            detected_at=utc_now(),
            expires_at=utc_now() + timedelta(days=7),
        )

    @staticmethod
    def detect_viral_hn(
        repo: "Repo",
        db: Session,
        snapshot_map: dict[int, "RepoSnapshot"] | None = None,
    ) -> "EarlySignal | None":
        """
        偵測 Hacker News 爆紅訊號。
        條件：48 小時內 HN 貼文分數 >= 100
        """
        cutoff = utc_now() - timedelta(hours=VIRAL_HN_CUTOFF_HOURS)

        # 篩 published_at 而不是 fetched_at：後者是「StarScope 什麼時候抓的」，
        # 而抓取排程每隔幾小時就刷新它一次，所以「48 小時內」這個條件恆真。
        # 2026-08-23 實測：用 fetched_at 篩出 348 筆（含 2021 年的 uBlock Origin
        # 與 TensorFlow 舊聞），用 published_at 篩出 0 筆。
        hn_signal = db.query(ContextSignal).filter(
            ContextSignal.repo_id == repo.id,
            ContextSignal.signal_type == ContextSignalType.HACKER_NEWS,
            ContextSignal.published_at >= cutoff,
            ContextSignal.score >= VIRAL_HN_MIN_SCORE
        ).order_by(ContextSignal.score.desc()).first()

        if not hn_signal:
            return None

        # noinspection PyTypeChecker
        severity = _determine_severity(
            hn_signal.score, VIRAL_HN_SEVERITY_HIGH, VIRAL_HN_SEVERITY_MEDIUM
        )

        repo_id: int = repo.id
        snapshot = get_snapshot_for_repo(repo_id, db, snapshot_map)

        return EarlySignal(
            repo_id=repo.id,
            signal_type=EarlySignalType.VIRAL_HN,
            severity=severity,
            description=f"Viral on HN: \"{hn_signal.title[:50]}{'...' if len(hn_signal.title) > 50 else ''}\" ({hn_signal.score} points)",
            velocity_value=float(hn_signal.score) if hn_signal.score is not None else None,
            context_title=hn_signal.title[:255] if hn_signal.title else None,
            # noinspection PyTypeChecker
            star_count=int(snapshot.stars) if snapshot and snapshot.stars else None,
            detected_at=utc_now(),
            expires_at=utc_now() + timedelta(days=3),
        )

    @staticmethod
    def _build_viral_hn_signal(
        repo: "Repo",
        db: Session,
        hn_signal: "ContextSignal",
        snapshot_map: dict[int, "RepoSnapshot"] | None = None,
    ) -> "EarlySignal":
        """從預載的 HN 訊號建立 EarlySignal（無 DB 查詢）。"""
        # noinspection PyTypeChecker
        severity = _determine_severity(
            hn_signal.score, VIRAL_HN_SEVERITY_HIGH, VIRAL_HN_SEVERITY_MEDIUM
        )
        repo_id: int = repo.id
        snapshot = get_snapshot_for_repo(repo_id, db, snapshot_map)
        return EarlySignal(
            repo_id=repo.id,
            signal_type=EarlySignalType.VIRAL_HN,
            severity=severity,
            description=f"Viral on HN: \"{hn_signal.title[:50]}{'...' if len(hn_signal.title) > 50 else ''}\" ({hn_signal.score} points)",
            velocity_value=float(hn_signal.score) if hn_signal.score is not None else None,
            context_title=hn_signal.title[:255] if hn_signal.title else None,
            # noinspection PyTypeChecker
            star_count=int(snapshot.stars) if snapshot and snapshot.stars else None,
            detected_at=utc_now(),
            expires_at=utc_now() + timedelta(days=3),
        )

    @staticmethod
    def detect_all_for_repo(
        repo: "Repo",
        db: Session,
        snapshot_map: dict[int, "RepoSnapshot"] | None = None,
        signal_map: dict[int, dict[str, float]] | None = None,
        velocity_values: list[float] | None = None,
        active_signals: dict[tuple[int, str], str] | None = None,
        recent_snapshots_map: dict[int, list["RepoSnapshot"]] | None = None,
        hn_signal_map: dict[int, "ContextSignal"] | None = None,
    ) -> list["EarlySignal"]:
        """
        對單一 repo 執行所有偵測演算法。
        回傳偵測到的訊號列表（尚未儲存）。

        預載的 map 是對整批 repo 讀的：給了就只看它，裡面沒有這個 repo（或這種訊號）就是沒有資料，不再逐筆回查。

        Args:
            repo: 要偵測的 repo。
            db: 資料庫 session；沒有給預載的 map 時逐筆查詢用。
            snapshot_map: 預載的 {repo_id: 最新一筆快照}。
            signal_map: 預載的 {repo_id: {signal_type: value}}。
            velocity_values: 全部 repo 的 velocity 值（由小到大排序，供 bisect 算百分位）。
            active_signals: 預載的 {(repo_id, signal_type): 最高嚴重度}，避免 N+1 查詢。
                            若為 None 則 fallback 至逐次 DB 查詢。
            recent_snapshots_map: 預載的 {repo_id: 最近 SUDDEN_SPIKE_LOOKBACK_SNAPSHOTS 筆快照，由新到舊}，供 sudden_spike。
            hn_signal_map: 預載的 {repo_id: VIRAL_HN_CUTOFF_HOURS 內、score >= VIRAL_HN_MIN_SCORE
                           的最高分 HN 訊號}；命中就不再檢查門檻，若為 None 則 detect_viral_hn 自己查詢。
        """
        signals: list["EarlySignal"] = []
        repo_id = int(repo.id)

        def _is_suppressed(new: "EarlySignal") -> bool:
            if active_signals is not None:
                existing = active_signals.get((repo_id, new.signal_type))
            else:
                existing = _active_severity(repo_id, new.signal_type, db)
            return existing is not None and _severity_rank(existing) >= _severity_rank(new.severity)

        # rising_star 需要 velocity_values 做百分位計算
        try:
            signal = AnomalyDetector.detect_rising_star(
                repo, db,
                snapshot_map=snapshot_map,
                signal_map=signal_map,
                velocity_values=velocity_values,
            )
            if signal and not _is_suppressed(signal):
                signals.append(signal)
        except SQLAlchemyError as e:
            logger.exception(f"[異常偵測] {repo.full_name} rising_star 錯誤: {e}")

        # detect_sudden_spike 需要最近幾筆快照的序列
        try:
            repo_recent = recent_snapshots_map.get(repo.id, []) if recent_snapshots_map is not None else None
            signal = AnomalyDetector.detect_sudden_spike(repo, db, recent_snapshots=repo_recent)
            if signal and not _is_suppressed(signal):
                signals.append(signal)
        except SQLAlchemyError as e:
            logger.exception(f"[異常偵測] {repo.full_name} sudden_spike 錯誤: {e}")

        # detect_breakout 使用單筆 snapshot_map
        try:
            signal = AnomalyDetector.detect_breakout(
                repo, db, snapshot_map=snapshot_map, signal_map=signal_map
            )
            if signal and not _is_suppressed(signal):
                signals.append(signal)
        except SQLAlchemyError as e:
            logger.exception(f"[異常偵測] {repo.full_name} breakout 錯誤: {e}")

        # detect_viral_hn：優先使用預載的 HN 訊號，避免 N+1
        try:
            if hn_signal_map is not None:
                hn_signal = hn_signal_map.get(repo.id)
                if hn_signal:
                    signal = AnomalyDetector._build_viral_hn_signal(
                        repo, db, hn_signal, snapshot_map
                    )
                    if signal and not _is_suppressed(signal):
                        signals.append(signal)
            else:
                signal = AnomalyDetector.detect_viral_hn(repo, db, snapshot_map=snapshot_map)
                if signal and not _is_suppressed(signal):
                    signals.append(signal)
        except SQLAlchemyError as e:
            logger.exception(f"[異常偵測] {repo.full_name} viral_hn 錯誤: {e}")

        return signals

    def run_detection(self, db: Session) -> dict[str, Any]:
        """
        對所有 repo 執行異常偵測並儲存結果。
        回傳偵測到的訊號摘要。
        """
        all_signals, checked = self.detect_all_counting_checked(db)
        saved = save_detected_signals(all_signals, db)
        save_failed = saved is None

        signals_by_type: dict[str, int] = {}
        for s in all_signals:
            signals_by_type[s.signal_type] = signals_by_type.get(s.signal_type, 0) + 1

        if save_failed:
            logger.error(f"[異常偵測] 偵測到 {len(all_signals)} 個訊號但儲存失敗")
        else:
            logger.info(f"[異常偵測] 異常偵測完成: 偵測到 {saved} 個訊號")
        # 存進去了、而且至少一個 repo 檢查完才記。存不進去時畫面上一樣沒有訊號；沒有 repo、每個都還沒抓到過星數（只檢查得到
        # HN 熱門）、或每個 repo 都失敗（例外已逐個記下）時不算檢查過：記了就會說「上次檢查了 N 個、沒有訊號」。
        # 不要求全部成功：一個資料壞掉的 repo 會讓畫面一直說還沒檢查過
        if not save_failed and checked:
            try:
                # 兩個鍵各自 commit，時間寫入失敗時只記下檢查數：摘要以完成時間為準（last_detection_checked）
                set_setting(AppSettingKey.LAST_SIGNAL_DETECTION_CHECKED, str(checked), db)
                set_setting(AppSettingKey.LAST_SIGNAL_DETECTION_AT, to_utc_iso(utc_now()), db)
            except SQLAlchemyError:
                # 訊號已經存進去了，只是檢查數或時間沒記下（set_setting 已 rollback 並記下原因）：不讓排程把這次偵測報成失敗。
                # 之前沒記過的話，沒有訊號時儀表板照舊說還沒檢查過，到下一次記得下為止（兩個行程第一次同時記、撞唯一鍵時是對方記下了）
                logger.warning("[異常偵測] 偵測完成但記不下檢查數或完成時間")
        elif not save_failed:
            logger.warning("[異常偵測] 沒有任何 repo 檢查完（沒有 repo、都沒有快照，或每個都失敗），不記完成時間")

        repos_count = db.query(Repo).count()
        return {
            "repos_scanned": repos_count,
            "signals_detected": saved or 0,
            "by_type": signals_by_type,
            "save_failed": save_failed,
        }

    def detect_all(self, db: Session) -> list["EarlySignal"]:
        """
        對所有 repo 執行異常偵測，回傳偵測到的訊號列表。
        不寫入 DB。
        """
        signals, _ = self.detect_all_counting_checked(db)
        return signals

    def detect_all_counting_checked(self, db: Session) -> tuple[list["EarlySignal"], int]:
        """同 detect_all，另外回傳檢查完的 repo 數：有快照、detect_all_for_repo 也沒丟例外的（個別偵測器在裡面接住的資料庫錯誤
        仍算在內）。某個 repo 失敗時只記一行就繼續，回來的訊號清單看不出有沒有真的檢查過（每個都失敗時跟「都沒有訊號」一樣是空的）；
        沒有快照的（星標同步剛匯入、抓取還沒成功過）照樣跑偵測，但只檢查得到 HN 熱門（不需要星數），不算檢查過：
        「上次檢查了 N 個」說的是看星數變化的那幾種檢查"""
        # noinspection PyTypeChecker
        repos: list[Repo] = db.query(Repo).all()

        # 預載快照與訊號資料，避免 N+1 查詢
        # noinspection PyTypeChecker
        repo_ids: list[int] = [r.id for r in repos]
        signal_map = build_signal_map(db, repo_ids)

        # 批次預載每個 repo 最近 SUDDEN_SPIKE_LOOKBACK_SNAPSHOTS 筆快照（供 detect_sudden_spike 使用），
        # 同時從中取最新一筆作為 snapshot_map（供其他偵測器使用）。
        # 在資料庫裡就只取這幾筆：快照保留 90 天（可調），全部讀出來再截斷的話每輪多讀好幾倍用不到的列。
        # 依筆數取、不用日期下界，跟逐筆路徑的 limit 一致
        rank = func.row_number().over(
            partition_by=RepoSnapshot.repo_id,
            order_by=RepoSnapshot.snapshot_date.desc(),
        ).label("rn")
        ranked = (
            db.query(RepoSnapshot.id, rank)
            .filter(RepoSnapshot.repo_id.in_(repo_ids))
            .subquery()
        )
        all_recent_snapshots = (
            db.query(RepoSnapshot)
            .join(ranked, RepoSnapshot.id == ranked.c.id)
            .filter(ranked.c.rn <= SUDDEN_SPIKE_LOOKBACK_SNAPSHOTS)
            .order_by(RepoSnapshot.repo_id, RepoSnapshot.snapshot_date.desc())
            .all()
        )
        recent_snapshots_map: dict[int, list[RepoSnapshot]] = {}
        for snap in all_recent_snapshots:
            recent_snapshots_map.setdefault(snap.repo_id, []).append(snap)
        # snapshot_map 保留原始介面（最新一筆），供 rising_star/breakout/viral_hn 使用
        snapshot_map: dict[int, RepoSnapshot] = {
            rid: snaps[0] for rid, snaps in recent_snapshots_map.items() if snaps
        }

        # 預載並排序所有 velocity 值，供 rising_star 百分位計算（1 次查詢取代 2N 次）
        rows = db.query(Signal.value).filter(
            Signal.signal_type == SignalType.VELOCITY
        ).all()
        # noinspection PyTypeChecker
        velocity_values: list[float] = sorted(row[0] for row in rows)

        # 預載所有 active early signals，避免 detect_all_for_repo 中的 N+1 查詢
        active_signals = _build_active_severity_map(db)

        # 批次預載所有 repo 的 HN 訊號（供 detect_viral_hn 使用，1 次查詢取代 N 次）。
        # 條件必須與 detect_viral_hn 的單筆查詢逐字一致——兩條路徑不同步的話，
        # 批次跑出來的結果會和逐筆 fallback 不一樣，而且不會有任何錯誤浮出來
        cutoff_hn = utc_now() - timedelta(hours=VIRAL_HN_CUTOFF_HOURS)
        hn_signals_raw = db.query(ContextSignal).filter(
            ContextSignal.signal_type == ContextSignalType.HACKER_NEWS,
            ContextSignal.published_at >= cutoff_hn,
            ContextSignal.score >= VIRAL_HN_MIN_SCORE,
        ).order_by(ContextSignal.score.desc()).all()
        # hn_signal_map: {repo_id: 最高分 HN 訊號}
        hn_signal_map: dict[int, ContextSignal] = {}
        for hn in hn_signals_raw:
            if hn.repo_id not in hn_signal_map:
                hn_signal_map[hn.repo_id] = hn

        all_signals: list["EarlySignal"] = []
        checked = 0

        for repo in repos:
            try:
                signals = self.detect_all_for_repo(
                    repo, db,
                    snapshot_map=snapshot_map,
                    signal_map=signal_map,
                    velocity_values=velocity_values,
                    active_signals=active_signals,
                    recent_snapshots_map=recent_snapshots_map,
                    hn_signal_map=hn_signal_map,
                )
                all_signals.extend(signals)
                if repo.id in snapshot_map:
                    checked += 1
            except Exception as e:  # 單一 repo 偵測失敗不應中斷整個批次
                logger.exception(f"[異常偵測] {repo.full_name} 訊號偵測失敗: {e}")

        return all_signals, checked


def last_detection_checked(db: Session) -> int | None:
    """上次偵測做完時檢查了幾個 repo；沒做完過時回 None。

    以完成時間為準：沒有完成時間就算沒做完過（第一次偵測只記下檢查數時也是）。有完成時間、檢查數卻沒有或不是數字時，
    說不出檢查了幾個，也當成沒做完過
    """
    if get_setting(AppSettingKey.LAST_SIGNAL_DETECTION_AT, db) is None:
        return None
    checked = get_setting(AppSettingKey.LAST_SIGNAL_DETECTION_CHECKED, db)
    # isdecimal 而不是 isdigit：上標的 ³ 是 digit，int() 卻讀不了
    if checked is None or not checked.isdecimal():
        return None
    return int(checked)


def save_detected_signals(signals: list["EarlySignal"], db: Session) -> int | None:
    """將偵測到的 signals 寫入 DB。回傳寫入筆數；儲存失敗回 None。

    失敗不能回 0——「偵測到 5 個但一個都沒存進去」與「今天真的沒訊號」
    對呼叫端必須可區分，否則 job 摘要會把儲存失敗報成「寫入 0 個訊號」。
    """
    try:
        now = utc_now()
        for s in signals:
            # 升級：讓被取代的（嚴重度較低的）過期，SignalSpotlight 只剩新的一筆。
            # 只動較低的——collector 與 app 各自偵測時，依舊資料算出的 LOW 可能晚於別人寫進的 HIGH
            lower = [sev for sev, rank in _SEVERITY_RANK.items() if rank < _severity_rank(s.severity)]
            db.query(EarlySignal).filter(
                EarlySignal.repo_id == s.repo_id,
                EarlySignal.signal_type == s.signal_type,
                EarlySignal.severity.in_(lower),
                EarlySignal.expires_at > now,
            ).update({EarlySignal.expires_at: now}, synchronize_session=False)
            db.add(s)
        db.commit()
        return len(signals)
    except SQLAlchemyError as e:
        db.rollback()
        logger.exception(f"[異常偵測] 儲存 signals 失敗: {e}")
        return None


# 模組層級 singleton
_detector: AnomalyDetector | None = None
_detector_lock = threading.Lock()


def get_anomaly_detector() -> AnomalyDetector:
    """取得預設的異常偵測器實例。"""
    global _detector
    # 走區域變數：模組全域是 Optional，型別檢查看不到 with 區塊裡的收窄
    detector = _detector
    if detector is None:
        with _detector_lock:
            detector = _detector
            if detector is None:
                detector = _detector = AnomalyDetector()
                logger.info("[異常偵測] 異常偵測器已初始化")
    return detector


def run_detection(db: Session) -> dict[str, Any]:
    """執行偵測的便利函式。"""
    detector = get_anomaly_detector()
    return detector.run_detection(db)
