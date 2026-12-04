"""
早期訊號 API 端點。
提供偵測到的異常與早期訊號存取。
"""

from datetime import date, datetime
from typing import Annotated

from fastapi import APIRouter, Depends, Query, HTTPException
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy.orm import Session, joinedload
from sqlalchemy import case, func

from schemas.time import UtcDateTime
from db.database import get_db
from db.models import EarlySignal, Repo, RepoSnapshot
from services.anomaly_detector import last_detection_checked
from utils.time import as_naive_utc, utc_now, utc_today
from schemas.response import ApiResponse, success_response, StatusResponse

router = APIRouter(prefix="/api/early-signals", tags=["early-signals"])

# severity 欄位是字串，字母序 ≠ 語意順序，需用 CASE 映射
_SEVERITY_ORDER = case(
    (EarlySignal.severity == "high", 0),
    (EarlySignal.severity == "medium", 1),
    (EarlySignal.severity == "low", 2),
    else_=3,
)


# 回應 schema
class EarlySignalResponse(BaseModel):
    """早期訊號的 schema。"""
    id: int
    repo_id: int
    repo_name: str
    signal_type: str
    severity: str
    description: str
    velocity_value: float | None
    star_count: int | None
    baseline_value: float | None = None
    context_title: str | None = None
    percentile_rank: float | None
    detected_at: UtcDateTime
    expires_at: UtcDateTime | None
    acknowledged: bool
    acknowledged_at: UtcDateTime | None

    model_config = ConfigDict(from_attributes=True)


class EarlySignalListResponse(BaseModel):
    """訊號列表的回應。"""
    signals: list[EarlySignalResponse]
    total: int


class SignalSummary(BaseModel):
    """依類型與嚴重等級的訊號摘要。"""
    total_active: int
    by_type: dict
    by_severity: dict
    repos_with_signals: int
    # 「沒有訊號」有兩種：檢查跑過但沒東西，以及某些檢查還沒有足夠歷史。
    # breakout 需要 stars_delta_30d，而那需要 30 天前的快照——追蹤新專案的
    # 頭一個月裡它永遠算不出來。少了這個數字，畫面無法區分這兩種情況。
    snapshot_days_covered: int
    # 偵測做完（至少一個 repo 檢查完）、訊號也存進去過沒有。偵測在每一輪抓取全部 repo 的最後才跑（App 啟動、定時更新、
    # 全部重新整理、launchd 收集器；追蹤清單空著時那一輪直接跳過、不偵測）：沒跑過時不能說「已檢查、沒有訊號」，
    # 新安裝後加入第一批專案、還沒經過這幾種抓取，或偵測每次都失敗時就是這樣
    detection_ran: bool
    # 上次偵測檢查了幾個 repo（沒做完過時是 0）。不用現在的追蹤數：偵測之後才加入的還沒檢查過、之後移除的檢查過
    repos_checked: int


# 輔助函式
def _signal_to_response(signal: EarlySignal) -> EarlySignalResponse:
    """將 EarlySignal model 轉換為回應。"""
    return EarlySignalResponse(
        id=signal.id,
        repo_id=signal.repo_id,
        repo_name=signal.repo.full_name,
        signal_type=signal.signal_type,
        severity=signal.severity,
        description=signal.description,
        velocity_value=signal.velocity_value,
        star_count=signal.star_count,
        baseline_value=signal.baseline_value,
        context_title=signal.context_title,
        percentile_rank=signal.percentile_rank,
        detected_at=signal.detected_at,
        expires_at=signal.expires_at,
        acknowledged=bool(signal.acknowledged),
        acknowledged_at=signal.acknowledged_at,
    )


# 端點
@router.get("/", response_model=ApiResponse[EarlySignalListResponse])
def list_early_signals(
    db: Annotated[Session, Depends(get_db)],
    signal_type: Annotated[str | None, Query(description="Filter by signal type")] = None,
    severity: Annotated[str | None, Query(description="Filter by severity")] = None,
    include_acknowledged: Annotated[bool, Query(description="Include acknowledged signals")] = False,
    include_expired: Annotated[bool, Query(description="Include expired signals")] = False,
    limit: Annotated[int, Query(ge=1, le=200)] = 50,
) -> dict:
    """
    列出所有早期訊號。
    預設僅顯示活躍且未確認的訊號。
    """
    # inner join 才會讓 soft_delete 的封存條件過濾掉訊號本身；只靠 joinedload（LEFT JOIN）
    # 條件落在 ON 子句，封存 repo 的訊號照樣撈出來、repo 卻是 None
    query = db.query(EarlySignal).join(EarlySignal.repo).options(joinedload(EarlySignal.repo))

    if signal_type:
        query = query.filter(EarlySignal.signal_type == signal_type)

    if severity:
        query = query.filter(EarlySignal.severity == severity)

    if not include_acknowledged:
        query = query.filter(EarlySignal.acknowledged.is_(False))

    if not include_expired:
        query = query.filter(
            (EarlySignal.expires_at.is_(None)) | (EarlySignal.expires_at > utc_now())
        )

    # noinspection PyTypeChecker
    signals: list[EarlySignal] = query.order_by(
        _SEVERITY_ORDER,  # 高嚴重度優先
        EarlySignal.detected_at.desc()
    ).limit(limit).all()

    signal_responses = [_signal_to_response(s) for s in signals]
    list_response = EarlySignalListResponse(
        signals=signal_responses,
        total=len(signal_responses),
    )
    return success_response(
        data=list_response,
        message=f"Found {len(signal_responses)} early signals"
    )


@router.get("/repo/{repo_id}", response_model=ApiResponse[EarlySignalListResponse])
def get_repo_signals(
    repo_id: int,
    db: Annotated[Session, Depends(get_db)],
    include_acknowledged: Annotated[bool, Query()] = False,
    include_expired: Annotated[bool, Query()] = False,
    limit: Annotated[int, Query(ge=1, le=500)] = 100,
) -> dict:
    """
    取得特定 repo 的早期訊號。
    """
    repo = db.query(Repo).filter(Repo.id == repo_id).first()
    if not repo:
        raise HTTPException(status_code=404, detail="Repository not found")

    query = db.query(EarlySignal).options(joinedload(EarlySignal.repo)).filter(EarlySignal.repo_id == repo_id)

    if not include_acknowledged:
        query = query.filter(EarlySignal.acknowledged.is_(False))

    if not include_expired:
        query = query.filter(
            (EarlySignal.expires_at.is_(None)) | (EarlySignal.expires_at > utc_now())
        )

    # noinspection PyTypeChecker
    signals: list[EarlySignal] = query.order_by(EarlySignal.detected_at.desc()).limit(limit).all()

    signal_responses = [_signal_to_response(s) for s in signals]
    list_response = EarlySignalListResponse(
        signals=signal_responses,
        total=len(signal_responses),
    )
    return success_response(
        data=list_response,
        message=f"Found {len(signal_responses)} signals for repository {repo.full_name}"
    )


def _snapshot_days_covered(db: Session) -> int:
    """最早的快照到今天涵蓋幾天。

    用最早而非筆數：抓取中斷過的話筆數會少於天數，而決定 30 天增量算不算得出來
    的是「有沒有那麼久以前的快照」，不是「累積了幾筆」。
    """
    # scalar() 的回傳型別是 Any，不註記的話整個運算式都是 Any，mypy 會擋下
    # 「宣告回 int 卻回 Any」——CI 的 mypy 步驟就是這樣紅的
    # join：封存 repo 的舊快照還在資料庫裡，不 join 的話只有它夠久時提示會說歷史已經夠了
    earliest: date | None = db.query(func.min(RepoSnapshot.snapshot_date)).join(RepoSnapshot.repo).scalar()
    if earliest is None:
        return 0
    return (utc_today() - earliest).days


@router.get("/summary", response_model=ApiResponse[SignalSummary])
def get_signal_summary(
    db: Annotated[Session, Depends(get_db)]
) -> dict:
    """
    取得活躍訊號的摘要統計。
    """
    now = utc_now()

    # 活躍訊號（未確認、未過期）
    # join 的理由同 list_early_signals：取消追蹤的 repo 不算「有訊號」
    active_query = db.query(EarlySignal).join(EarlySignal.repo).filter(
        EarlySignal.acknowledged.is_(False),
        (EarlySignal.expires_at.is_(None)) | (EarlySignal.expires_at > now)
    )

    total_active = active_query.count()

    # 依類型
    by_type = {}
    type_counts = active_query.with_entities(
        EarlySignal.signal_type,
        func.count(EarlySignal.id)
    ).group_by(EarlySignal.signal_type).all()
    for signal_type, count in type_counts:
        by_type[signal_type] = count

    # 依嚴重等級
    by_severity = {}
    severity_counts = active_query.with_entities(
        EarlySignal.severity,
        func.count(EarlySignal.id)
    ).group_by(EarlySignal.severity).all()
    for severity, count in severity_counts:
        by_severity[severity] = count

    # 有訊號的 repo
    repos_with_signals = active_query.with_entities(
        EarlySignal.repo_id
    ).distinct().count()

    repos_checked = last_detection_checked(db)
    summary = SignalSummary(
        total_active=total_active,
        by_type=by_type,
        by_severity=by_severity,
        repos_with_signals=repos_with_signals,
        snapshot_days_covered=_snapshot_days_covered(db),
        detection_ran=repos_checked is not None,
        repos_checked=repos_checked or 0,
    )
    return success_response(
        data=summary,
        message=f"{total_active} active signals across {repos_with_signals} repositories"
    )


@router.post("/{signal_id}/acknowledge", response_model=ApiResponse[StatusResponse])
def acknowledge_signal(
    signal_id: int,
    detected_at: Annotated[datetime, Query()],
    db: Annotated[Session, Depends(get_db)],
) -> dict:
    """
    確認早期訊號（標記為已檢視）。

    detected_at 是清單上看到的偵測時間。id 會重用：永久刪除 repo 或重設資料之後，新訊號可能拿到同一個 id，
    對不上就當成看到的那則已經不在、回 404，不去確認別的訊號（同已觸發警報的確認）
    """
    signal = db.query(EarlySignal).filter(EarlySignal.id == signal_id).first()
    if not signal or signal.detected_at != as_naive_utc(detected_at):
        raise HTTPException(status_code=404, detail="Signal not found")

    signal.acknowledged = True
    signal.acknowledged_at = utc_now()
    db.commit()

    return success_response(
        data=StatusResponse(status="ok", id=signal_id),
        message="Signal acknowledged"
    )


class BatchSignalsRequest(BaseModel):
    """批次取得訊號的請求。"""
    repo_ids: list[int] = Field(..., max_length=100)


class BatchSignalsResponse(BaseModel):
    """批次取得訊號的回應，key 為 repo_id 字串。"""
    results: dict[str, EarlySignalListResponse]


@router.post("/batch", response_model=ApiResponse[BatchSignalsResponse])
def get_repo_signals_batch(
    request: BatchSignalsRequest,
    db: Annotated[Session, Depends(get_db)]
) -> dict:
    """
    批次取得多個 repo 的早期訊號。
    用單一查詢取代 N 次個別請求。
    """
    repo_ids = request.repo_ids
    if not repo_ids:
        return success_response(
            data=BatchSignalsResponse(results={}),
            message="No repositories requested"
        )

    now = utc_now()
    # noinspection PyTypeChecker
    # join 的理由同 list_early_signals；請求在途時剛好被取消追蹤的 repo 也會在 repo_ids 裡
    signals: list[EarlySignal] = db.query(EarlySignal).join(EarlySignal.repo).options(
        joinedload(EarlySignal.repo)
    ).filter(
        EarlySignal.repo_id.in_(repo_ids),
        EarlySignal.acknowledged.is_(False),
        (EarlySignal.expires_at.is_(None)) | (EarlySignal.expires_at > now)
    ).order_by(
        _SEVERITY_ORDER,
        EarlySignal.detected_at.desc()
    ).all()

    # 按 repo_id 分組
    grouped: dict[int, list[EarlySignalResponse]] = {}
    for s in signals:
        rid: int = s.repo_id
        if rid not in grouped:
            grouped[rid] = []
        grouped[rid].append(_signal_to_response(s))

    # 組裝結果（含空結果 repo），每個 repo 用 EarlySignalListResponse 包裝
    results: dict[str, EarlySignalListResponse] = {}
    for rid in repo_ids:
        signal_list = grouped.get(rid, [])
        results[str(rid)] = EarlySignalListResponse(
            signals=signal_list,
            total=len(signal_list),
        )

    batch_response = BatchSignalsResponse(results=results)
    total_signals = sum(r.total for r in results.values())
    return success_response(
        data=batch_response,
        message=f"Retrieved signals for {len(repo_ids)} repositories ({total_signals} total signals)"
    )
