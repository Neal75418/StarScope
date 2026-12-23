"""
StarScope 的訊號計算引擎：從每日快照算出 star 的 1／7／30 天變化量、fork 與 issue 的 7／30 天變化量、
velocity（每日 star 增量）、acceleration（本週 velocity 相對上週的變化比例）與 trend（動能方向 -1／0／1）。
訊號種類見 constants.SignalType。
"""

from datetime import date, timedelta
from typing import TypeVar

from sqlalchemy.orm import Session
from sqlalchemy import delete
from sqlalchemy.dialects.sqlite import insert as sqlite_insert

from db.models import RepoSnapshot, Signal
from utils.time import utc_now, utc_today
from constants import (
    SignalType,
    TREND_VELOCITY_UPWARD_THRESHOLD,
    TREND_VELOCITY_DOWNWARD_THRESHOLD,
    TREND_ACCELERATION_DECLINE_THRESHOLD,
    TREND_STRONG_DECLINE_THRESHOLD,
)


def calculate_delta(
    snap_by_date: dict[date, "RepoSnapshot"],
    days: int,
    field: str = "stars",
) -> float | None:
    """
    計算指定天數的指標差值。
    field 可為 "stars"、"forks"、"open_issues"。
    資料不足時回傳 None。
    snap_by_date: calculate_signals 預載的快照 dict（date → RepoSnapshot）。
    """
    pair = _snapshot_pair(snap_by_date, days)
    if pair is None:
        return None
    current_snapshot, past_snapshot = pair

    # 走不到：days >= 1 時過去那一端一定早於今天。留著當防禦，兩端撞在同一天時當成沒有變化（0），不當成資料不足（None）
    if _span_days(current_snapshot, past_snapshot) < 1:
        return 0.0

    # 刻意不按實際跨距縮放：這是「我實際有的兩個快照之間增加了多少」的計數，
    # 把 9 天的真實成長縮成 7 天等於發明資料。回溯上限就是這個近似的界線
    # （weekly_summary._fetch_snapshot_deltas 有同款的取捨說明）。
    # 速率類（velocity / acceleration）不同，它們必須除以實際跨距。
    return float(getattr(current_snapshot, field) - getattr(past_snapshot, field))


# calculate_signals 算的最長窗口（stars/forks/issues 的 30 日差值），只用來算預載範圍（SIGNAL_SNAPSHOT_LOOKBACK_DAYS）。
# calculate_signals 裡各個窗口是各自寫的數字，加了更長的窗口時這裡要一起改
MAX_SIGNAL_WINDOW_DAYS = 30


def _backtrack_days(days: int) -> int:
    """days 日窗的過去那一端最多回溯幾天（_snapshot_pair 用）。

    與窗口成比例，但有 7 天的絕對上限：只寫 days // 2 的話，三十日窗的過去端
    可以回溯十五天，差值最多跨 45 天卻仍算作三十日的差值
    """
    return min(days // 2, 7)


# 算訊號最遠要讀到幾天前的快照：最長的窗口加上它的回溯上限。calculate_signals 的預載與
# 異常偵測重找 breakout 兩端時的範圍都用它，回溯規則一改兩邊跟著變
SIGNAL_SNAPSHOT_LOOKBACK_DAYS = MAX_SIGNAL_WINDOW_DAYS + _backtrack_days(MAX_SIGNAL_WINDOW_DAYS)

# 快照 dict 的值：calculate_signals 給 RepoSnapshot；異常偵測只需要日期時給 snapshot_date 本身
_Snap = TypeVar("_Snap")


def _find_snapshot(
    snap_by_date: dict[date, _Snap],
    target_date: date,
    max_backtrack_days: int,
) -> _Snap | None:
    """從預載的快照 dict 找到最接近 target_date 的快照（等於或更早）。

    回溯上限由呼叫端給，因為它必須跟窗口成比例（見 _backtrack_days）：假設一律回溯七天，七日窗的誤差最多一倍，
    單日窗是七倍，而那個被放大的成長會直接變成排行的第一名。
    """
    snap = snap_by_date.get(target_date)
    if snap:
        return snap
    for offset in range(1, max_backtrack_days + 1):
        earlier = target_date - timedelta(days=offset)
        snap = snap_by_date.get(earlier)
        if snap:
            return snap
    return None


def _snapshot_pair(
    snap_by_date: dict[date, _Snap],
    days: int,
    *,
    today: date | None = None,
) -> tuple[_Snap, _Snap] | None:
    """取出 (今天, days 天前) 這一對快照；任一端缺就回 None。

    ⚠️ 今天那一端要剛好是今天，過去那一端可以回溯到更早的快照，所以**實際間隔不一定等於 days**。
    需要速率的呼叫端一律用 _span_days 取實際間隔，不要拿 days 當分母。

    today 不給就是現在的 UTC 日期（calculate_delta 與 calculate_velocity 都這樣叫）。異常偵測要重找訊號當時用的兩端，
    給的是訊號 calculated_at 的 UTC 日期
    """
    if today is None:
        today = utc_today()
    past_date = today - timedelta(days=days)

    current_snapshot = _find_snapshot(snap_by_date, today, 0)
    past_snapshot = _find_snapshot(snap_by_date, past_date, _backtrack_days(days))

    if not current_snapshot or not past_snapshot:
        return None
    return current_snapshot, past_snapshot


def _span_days(newer: "RepoSnapshot", older: "RepoSnapshot") -> int:
    """兩個快照之間的實際天數。速率的分母只能是這個，不能是名目窗口。"""
    return (newer.snapshot_date - older.snapshot_date).days


def calculate_velocity(
    snap_by_date: dict[date, "RepoSnapshot"],
    days: int = 7,
) -> float | None:
    """
    計算指定期間的 velocity（每日 star 數）。

    分母是兩個快照的**實際間隔**，不是 days：抓取只在 App 或 collector 執行時進行，
    快照缺口是常態，而回溯之後跨距經常大於名目窗口。除以名目的 days 會**高估**
    速率——跨 9 天的成長除以 7 得到的數字比真實值大 29%，而畫面上看不出任何異常。
    """
    pair = _snapshot_pair(snap_by_date, days)
    if pair is None:
        return None
    current_snapshot, past_snapshot = pair

    span = _span_days(current_snapshot, past_snapshot)
    if span < 1:
        return 0.0
    return float(current_snapshot.stars - past_snapshot.stars) / span


def calculate_acceleration(
    snap_by_date: dict[date, "RepoSnapshot"],
) -> float | None:
    """
    計算 acceleration：本週 velocity 相對上週的變化比例（0.5 代表 +50%）。
    缺快照時回 None；上週實質為零時比例沒有定義，本週也是零回 0、否則回 None。
    """
    today = utc_today()
    one_week_ago = today - timedelta(days=7)
    two_weeks_ago = today - timedelta(days=14)

    current_snapshot = _find_snapshot(snap_by_date, today, 0)
    week_ago_snapshot = _find_snapshot(snap_by_date, one_week_ago, 3)
    two_week_ago_snapshot = _find_snapshot(snap_by_date, two_weeks_ago, 7)

    if current_snapshot is None or week_ago_snapshot is None or two_week_ago_snapshot is None:
        return None

    # 每一週各自除以自己的實際跨距，不是寫死的 7.0。today-14、today-15 都沒有快照而 today-16 有時，
    # 過去端回溯到 today-16，除以 7 的話上週 velocity 被灌水 9/7 倍。實測：這樣算的話
    # 97 個 repo 有 55 個被標成「動能下降」（三天前是 30 個）——一個完全不存在的集體衰退。
    this_span = _span_days(current_snapshot, week_ago_snapshot)
    last_span = _span_days(week_ago_snapshot, two_week_ago_snapshot)
    if this_span < 1 or last_span < 1:
        # 照現在的回溯範圍兩端最近也隔 4 天，走不到這裡。防的是範圍改了之後兩端撞在同一筆快照上：
        # 比不出「週對週」，除以零會丟例外，這個 repo 這次的更新寫不進去
        return None

    this_week_velocity = (current_snapshot.stars - week_ago_snapshot.stars) / this_span
    last_week_velocity = (week_ago_snapshot.stars - two_week_ago_snapshot.stars) / last_span

    # 上週實質為零時比例沒有定義。本週也是零就是沒變，回 0；否則回 None：前端顯示「—」，
    # calculate_trend 當成沒有 acceleration 可看。不能回 ±1.0 代替：前端會顯示成 ±100%，
    # 跟「每天 5 顆變 10 顆」的真實 +100% 分不出來（實測 3/94 個 repo 會遇到）；回 -1.0 還會讓 calculate_trend 判成動能下降
    if abs(last_week_velocity) < 0.001:  # 實質為零
        if abs(this_week_velocity) < 0.001:
            return 0.0
        return None

    return (this_week_velocity - last_week_velocity) / abs(last_week_velocity)


def calculate_trend(
    velocity: float | None,
    acceleration: float | None
) -> int:
    """
    根據 velocity 與 acceleration 判斷「動能」方向。

    ⚠️ 方向講的是成長率的變化，不是星數增減。星數持續增加、但增速明顯放緩的
    專案會回 -1，這是刻意的：實測 deepseek-harness 上週每日 +10,140、本週
    +2,541，acceleration -0.75（成長率掉 75%）⇒ -1，即使 7 天仍 +17.7K。

    acceleration 是 calculate_acceleration 算出的「週對週成長率變化比例」
    （不是 stars/day²），所以下面的門檻與它量綱一致，不需要再除以 velocity。

    Returns:
        1：動能上升（每天多超過 0.5 顆星，而且還在加速、減速幅度不到 10%，或沒有 acceleration 可看）
        0：穩定（velocity 缺值時也是 0）
        -1：動能下降（每天少超過 0.5 顆星，或成長率掉超過 30%）
    """
    if velocity is None:
        return 0

    # 上升：velocity 高於門檻，且未明顯減速（acceleration 缺值時視為未減速放行）
    if velocity > TREND_VELOCITY_UPWARD_THRESHOLD and (
        acceleration is None or acceleration > TREND_ACCELERATION_DECLINE_THRESHOLD
    ):
        return 1

    # 強勢下降：velocity 低於下降門檻，或強烈負向 acceleration
    if velocity < TREND_VELOCITY_DOWNWARD_THRESHOLD or (
        acceleration is not None and acceleration < TREND_STRONG_DECLINE_THRESHOLD
    ):
        return -1

    # 穩定
    return 0


def calculate_signals(repo_id: int, db: Session) -> dict:
    """
    計算 repo 的所有訊號，寫進目前的交易；不 commit，由呼叫端（update_repo_from_github）跟快照一起 commit。
    算不出來的訊號從資料庫刪掉，也不在回傳的 {訊號類型: 值} 裡。
    快照以一次查詢預載，避免逐訊號查 DB。
    """
    signals = {}

    # 一次查詢預載這個 repo 的快照，範圍要包含 30 日窗的回溯（SIGNAL_SNAPSHOT_LOOKBACK_DAYS，往前 37 天）。
    # 只取 31 天的話，today-30 與 today-31 同時缺快照（24 天內發生過兩次）時三個 30d 訊號會算不出來
    today = utc_today()
    snapshots = (
        db.query(RepoSnapshot)
        .filter(
            RepoSnapshot.repo_id == repo_id,
            RepoSnapshot.snapshot_date >= today - timedelta(days=SIGNAL_SNAPSHOT_LOOKBACK_DAYS),
        )
        .all()
    )
    snap_by_date = {s.snapshot_date: s for s in snapshots}

    # 計算各項訊號（使用預載快照，無額外 DB 查詢）
    delta_1d = calculate_delta(snap_by_date, 1)
    delta_7d = calculate_delta(snap_by_date, 7)
    delta_30d = calculate_delta(snap_by_date, 30)
    velocity = calculate_velocity(snap_by_date)
    acceleration = calculate_acceleration(snap_by_date)
    trend = calculate_trend(velocity, acceleration)

    # Fork 與 Issue 差值：只用抓取寫下的列，回填的列這兩欄寫 0（RepoSnapshot.observed）
    observed_by_date = {d: s for d, s in snap_by_date.items() if s.observed}
    forks_delta_7d = calculate_delta(observed_by_date, 7, "forks")
    forks_delta_30d = calculate_delta(observed_by_date, 30, "forks")
    issues_delta_7d = calculate_delta(observed_by_date, 7, "open_issues")
    issues_delta_30d = calculate_delta(observed_by_date, 30, "open_issues")

    # 儲存訊號
    signal_values = [
        (SignalType.STARS_DELTA_1D, delta_1d),
        (SignalType.STARS_DELTA_7D, delta_7d),
        (SignalType.STARS_DELTA_30D, delta_30d),
        (SignalType.VELOCITY, velocity),
        (SignalType.ACCELERATION, acceleration),
        (SignalType.TREND, float(trend)),
        (SignalType.FORKS_DELTA_7D, forks_delta_7d),
        (SignalType.FORKS_DELTA_30D, forks_delta_30d),
        (SignalType.ISSUES_DELTA_7D, issues_delta_7d),
        (SignalType.ISSUES_DELTA_30D, issues_delta_30d),
    ]

    # 這一輪算不出來的訊號（例如 acceleration 的基準線為零、快照不足 30 天）不能只是
    # 「不寫」：上一輪寫進去的值會留著，畫面一直顯示過時的數字。明確刪掉，消費端才會
    # 拿到「沒有值」
    stale_types = [signal_type for signal_type, value in signal_values if value is None]
    if stale_types:
        db.execute(
            delete(Signal).where(Signal.repo_id == repo_id, Signal.signal_type.in_(stale_types))
        )

    for signal_type, value in signal_values:
        if value is not None:
            signals[signal_type] = value

            # 用一條 upsert 寫，不先查再寫：App 與背景收集器是兩個行程，可能同時更新同一個 repo。先查再寫的話，兩邊都查不到、
            # 都去新增，後寫的一方就撞唯一鍵（uq_signal_repo_type）。現在唯一的呼叫端（update_repo_from_github）先在同一個
            # 交易裡寫了快照、已經拿著寫入鎖，所以撞不到；upsert 讓「不撞鍵」不必靠那個順序
            stmt = sqlite_insert(Signal).values(
                repo_id=repo_id,
                signal_type=signal_type,
                value=value,
                calculated_at=utc_now(),
            )
            stmt = stmt.on_conflict_do_update(
                index_elements=["repo_id", "signal_type"],
                set_={
                    "value": stmt.excluded.value,
                    "calculated_at": stmt.excluded.calculated_at,
                },
            )
            db.execute(stmt)

    return signals
