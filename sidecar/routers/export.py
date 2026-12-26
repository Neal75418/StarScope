"""
匯出 API 端點。
追蹤清單與趨勢榜，各有 JSON 與 CSV 兩種格式。
"""

import codecs
import csv
import io
import re
import json
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, Query
# 匯出一律用 Response 而非 StreamingResponse：內容在回傳前就已完整存在記憶體
# （json.dumps / StringIO），串流沒有記憶體效益，卻會讓 Starlette 逐「行」送出——
# 200 個 repo 的 indent=2 JSON 是 3,805 行＝3,805 個 chunk，實測 449ms vs 13ms。
from fastapi.responses import Response
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy.orm import Session

from schemas.time import to_utc_iso
from db.database import get_db
from constants import SignalType
from db.models import Repo, RepoSnapshot
from services.queries import build_snapshot_map, build_signal_map, build_stars_map, query_trending_repos
from utils.time import local_today, utc_now

router = APIRouter(prefix="/api/export", tags=["export"])

CSV_MEDIA_TYPE = "text/csv"


def _csv_bytes(text: str) -> bytes:
    """CSV 內容前面加 UTF-8 BOM：Excel 直接打開 CSV 時要看到 BOM 才當成 UTF-8 讀，沒有的話中文說明可能變亂碼。
    代價是不認 BOM 的程式會把它當成第一個欄名的一部分（Python 要用 utf-8-sig 讀）。JSON 不加（RFC 8259 不允許）"""
    return codecs.BOM_UTF8 + text.encode("utf-8")


_EXPORTED_REPO_EXAMPLE: dict[str, Any] = {
    "example": {
        "id": 1,
        "owner": "torvalds",
        "name": "linux",
        "full_name": "torvalds/linux",
        "url": "https://github.com/torvalds/linux",
        "description": "Linux kernel source tree",
        "language": "C",
        "topics": '["kernel", "linux", "operating-system"]',
        "added_at": "2024-01-01T00:00:00+00:00",
        "updated_at": "2024-01-02T00:00:00+00:00",
        "stars": 150000,
        "forks": 50000,
        "stars_delta_7d": 500.0,
        "stars_delta_30d": 2000.0,
        "velocity": 71.4,
        "acceleration": 0.25,
        "trend": 1.0,
    }
}

_WATCHLIST_EXAMPLE: dict[str, Any] = {
    "example": {
        "exported_at": "2024-01-15T12:00:00+00:00",
        "total": 42,
        "repos": [
            {
                "id": 1,
                "owner": "torvalds",
                "name": "linux",
                "full_name": "torvalds/linux",
                "url": "https://github.com/torvalds/linux",
                "description": "Linux kernel source tree",
                "language": "C",
                "stars": 150000,
                "velocity": 71.4,
            }
        ]
    }
}


# OpenAPI 文件用回應模型
class ExportedRepo(BaseModel):
    """匯出的 Repo 資料結構（包含訊號）。"""
    id: int = Field(..., description="Repo ID")
    owner: str = Field(..., description="擁有者")
    name: str = Field(..., description="專案名稱")
    full_name: str = Field(..., description="完整名稱（owner/name）")
    url: str = Field(..., description="GitHub URL")
    description: str | None = Field(None, description="專案描述")
    language: str | None = Field(None, description="主要程式語言")
    topics: str | None = Field(None, description="Topics JSON 字串")
    added_at: str | None = Field(None, description="加入追蹤時間（ISO 格式）")
    updated_at: str | None = Field(None, description="最後更新時間（ISO 格式）")
    stars: int | None = Field(None, description="Star 數量")
    forks: int | None = Field(None, description="Fork 數量")
    stars_delta_7d: float | None = Field(None, description="7 日 Star 增量")
    stars_delta_30d: float | None = Field(None, description="30 日 Star 增量")
    velocity: float | None = Field(None, description="近 7 天平均每天增加幾顆 star")
    acceleration: float | None = Field(None, description="velocity 跟上週比的變化比例（0.25 是 +25%）")
    trend: float | None = Field(None, description="動能方向：1 上升、0 持平、-1 下降")

    model_config = ConfigDict(json_schema_extra=_EXPORTED_REPO_EXAMPLE)


class WatchlistExportResponse(BaseModel):
    """Watchlist JSON 匯出回應。"""
    exported_at: str = Field(..., description="匯出時間（ISO 格式）")
    total: int = Field(..., description="Repo 總數")
    repos: list[ExportedRepo] = Field(..., description="Repo 列表（含訊號）")

    model_config = ConfigDict(json_schema_extra=_WATCHLIST_EXAMPLE)


def _build_repo_dict(
    repo: "Repo",
    snapshot: "RepoSnapshot | None",
    observed: "RepoSnapshot | None",
    signals: dict[str, float]
) -> dict:
    """從預先載入的資料建立 repo 字典。星數取最新一列，forks 取最新的抓取寫下的列（回填的列寫 0，見 RepoSnapshot.observed）。"""
    return {
        "id": repo.id,
        "owner": repo.owner,
        "name": repo.name,
        "full_name": repo.full_name,
        "url": repo.url,
        "description": repo.description,
        "language": repo.language,
        "topics": repo.topics,
        "added_at": to_utc_iso(repo.added_at) if repo.added_at else None,
        "updated_at": to_utc_iso(repo.updated_at) if repo.updated_at else None,
        "stars": snapshot.stars if snapshot else None,
        "forks": observed.forks if observed else None,
        "stars_delta_7d": signals.get(SignalType.STARS_DELTA_7D),
        "stars_delta_30d": signals.get(SignalType.STARS_DELTA_30D),
        "velocity": signals.get(SignalType.VELOCITY),
        "acceleration": signals.get(SignalType.ACCELERATION),
        "trend": signals.get(SignalType.TREND),
    }


def _get_repos_with_signals(repos: list["Repo"], db: Session) -> list[dict]:
    """使用批次載入建立含訊號的 repo 字典以避免 N+1 查詢。"""
    if not repos:
        return []

    repo_ids = [r.id for r in repos]

    snapshots_map = build_snapshot_map(db, repo_ids)
    observed_map = build_snapshot_map(db, repo_ids, observed_only=True)
    signals_map = build_signal_map(db, repo_ids)

    return [
        _build_repo_dict(
            repo,
            snapshots_map.get(repo.id),
            observed_map.get(repo.id),
            signals_map.get(repo.id, {})
        )
        for repo in repos
    ]


_WATCHLIST_JSON_RESPONSES: dict[int | str, dict[str, Any]] = {
    200: {
        "description": "JSON 格式的 watchlist 匯出",
        "model": WatchlistExportResponse,
    }
}

_WATCHLIST_CSV_RESPONSES: dict[int | str, dict[str, Any]] = {
    200: {
        "description": "CSV 格式的 watchlist 匯出",
        "content": {
            CSV_MEDIA_TYPE: {
                "schema": {
                    "type": "string",
                    "format": "binary",
                    "description": "CSV 檔案，包含欄位：full_name, owner, name, url, language, description, stars, forks, velocity, stars_delta_7d, stars_delta_30d, acceleration, trend, added_at"
                },
                "example": (
                    "full_name,owner,name,url,language,description,stars,forks,velocity,"
                    "stars_delta_7d,stars_delta_30d,acceleration,trend,added_at\n"
                    "torvalds/linux,torvalds,linux,https://github.com/torvalds/linux,C,Linux kernel source tree,150000,50000,71.4,"
                    "500.0,2000.0,0.25,1.0,2024-01-01T00:00:00+00:00\n"
                )
            }
        }
    }
}


@router.get("/watchlist.json", response_class=Response, responses=_WATCHLIST_JSON_RESPONSES)
def export_watchlist_json(
    db: Annotated[Session, Depends(get_db)]
) -> Response:
    """
    將整個追蹤清單匯出為 JSON。

    回傳包含所有追蹤 repo 及其訊號（velocity、delta 等）的 JSON 檔案。
    檔名格式：starscope_watchlist_YYYYMMDD.json
    """
    # noinspection PyTypeChecker
    repos: list[Repo] = db.query(Repo).order_by(Repo.added_at.desc()).all()
    data = {
        "exported_at": to_utc_iso(utc_now()),
        "total": len(repos),
        "repos": _get_repos_with_signals(repos, db),
    }

    return Response(
        content=json.dumps(data, indent=2, ensure_ascii=False),
        media_type="application/json",
        headers={
            "Content-Disposition": f'attachment; filename="starscope_watchlist_{local_today():%Y%m%d}.json"'
        }
    )


# OWASP 的 CSV Injection 列的儲存格開頭字元：試算表打開 CSV 時可能當成公式（全形的只在部分語系，例如日文）。
# tab、CR、LF 本身不是公式，但會讓後面的字成為另一格或另一列的開頭。前面隔著空白也算：有些讀法會先修剪空白
_FORMULA_TRIGGERS = ("=", "+", "-", "@", "\t", "\r", "\n", "＝", "＋", "－", "＠")
# 分號（部分語系的試算表用它分格）、tab、換行在某些讀法下是分格或換列的字元：它們之後接公式字元，用那種讀法打開時
# 就是一格以公式開頭的新儲存格。引號擋不住：用分號分格時，用逗號分隔的整列被當成一格讀，欄位的引號落在格子中間。
# 中間隔著引號或空白也算
_FORMULA_AFTER_SEPARATOR = re.compile(r"([;\t\r\n])(?=[\"'\s]*[=+\-@＝＋－＠])")


def _neutralize_formula(value: str) -> str:
    """在會被試算表當成公式開頭的地方（字串開頭、分隔字元之後）前面加單引號。"""
    value = _FORMULA_AFTER_SEPARATOR.sub(r"\1'", value)
    starts_like_formula = value.startswith(_FORMULA_TRIGGERS) or value.lstrip().startswith(_FORMULA_TRIGGERS)
    return "'" + value if starts_like_formula else value


def _csv_safe(row: dict) -> dict:
    """CSV 的一列：字串欄裡會被試算表當成公式開頭的地方前面加單引號，讓它當成文字。

    repo 的說明是 repo 擁有者在 GitHub 上自己填的，會原樣寫進 CSV。只處理字串：負的增量是數字，
    加了單引號就變成文字。JSON 匯出不經過這裡。已知限制：OWASP 指出 Excel 另存再打開後這類中和可能失效。
    """
    return {key: _neutralize_formula(value) if isinstance(value, str) else value for key, value in row.items()}


CSV_COLUMNS = [
    "full_name", "owner", "name", "url", "language", "description",
    "stars", "forks", "velocity", "stars_delta_7d", "stars_delta_30d",
    "acceleration", "trend", "added_at",
]


@router.get("/watchlist.csv", response_class=Response, responses=_WATCHLIST_CSV_RESPONSES)
def export_watchlist_csv(
    db: Annotated[Session, Depends(get_db)]
) -> Response:
    """
    將整個追蹤清單匯出為 CSV。

    回傳包含所有追蹤 repo 及其訊號的 CSV 檔案。
    欄位：full_name, owner, name, url, language, description, stars, forks, velocity, stars_delta_7d, stars_delta_30d, acceleration, trend, added_at
    檔名格式：starscope_watchlist_YYYYMMDD.csv
    """
    # noinspection PyTypeChecker
    repos: list[Repo] = db.query(Repo).order_by(Repo.added_at.desc()).all()
    repo_dicts = _get_repos_with_signals(repos, db)

    output = io.StringIO()
    writer = csv.DictWriter(output, fieldnames=CSV_COLUMNS, extrasaction="ignore")
    writer.writeheader()
    for repo_dict in repo_dicts:
        writer.writerow(_csv_safe(repo_dict))

    return Response(
        content=_csv_bytes(output.getvalue()),
        media_type=CSV_MEDIA_TYPE,
        headers={
            "Content-Disposition": f'attachment; filename="starscope_watchlist_{local_today():%Y%m%d}.csv"'
        }
    )


# --- 趨勢匯出 ---

TrendsSortBy = Literal[
    "velocity", "stars_delta_7d", "stars_delta_30d",
    "acceleration", "forks_delta_7d", "issues_delta_7d",
]


def _build_trending_repo_dicts(
    repos: list,
    db: Session,
) -> list[dict]:
    """Repos 列表 → 含訊號的 dict 列表（供 JSON/CSV 匯出）。"""
    if not repos:
        return []
    repo_ids = [r.id for r in repos]
    signals_map = build_signal_map(db, repo_ids)
    stars_map = build_stars_map(db, repo_ids)
    return [
        {
            "rank": rank,
            "full_name": repo.full_name,
            "owner": repo.owner,
            "name": repo.name,
            "url": repo.url,
            "description": repo.description,
            "language": repo.language,
            "stars": stars_map.get(int(repo.id)),
            "velocity": signals_map.get(int(repo.id), {}).get(SignalType.VELOCITY),
            "stars_delta_7d": signals_map.get(int(repo.id), {}).get(SignalType.STARS_DELTA_7D),
            "stars_delta_30d": signals_map.get(int(repo.id), {}).get(SignalType.STARS_DELTA_30D),
            "acceleration": signals_map.get(int(repo.id), {}).get(SignalType.ACCELERATION),
            "forks_delta_7d": signals_map.get(int(repo.id), {}).get(SignalType.FORKS_DELTA_7D),
            "issues_delta_7d": signals_map.get(int(repo.id), {}).get(SignalType.ISSUES_DELTA_7D),
        }
        for rank, repo in enumerate(repos, start=1)
    ]


TRENDS_CSV_COLUMNS = [
    "rank", "full_name", "owner", "name", "url", "language", "description",
    "stars", "velocity", "stars_delta_7d", "stars_delta_30d",
    "acceleration", "forks_delta_7d", "issues_delta_7d",
]


@router.get("/trends.json", response_class=Response)
def export_trends_json(
    db: Annotated[Session, Depends(get_db)],
    sort_by: Annotated[TrendsSortBy, Query(description="Sort metric")] = "velocity",
    limit: Annotated[int, Query(ge=1, le=200, description="Maximum results")] = 50,
    language: Annotated[str | None, Query(description="Filter by language")] = None,
    min_stars: Annotated[int | None, Query(ge=0, description="Minimum stars")] = None,
) -> Response:
    """匯出趨勢 repo 為 JSON。"""
    repos = _build_trending_repo_dicts(query_trending_repos(db, sort_by, limit, language, min_stars), db)
    data = {
        "exported_at": to_utc_iso(utc_now()),
        "sort_by": sort_by,
        "total": len(repos),
        "repos": repos,
    }
    return Response(
        content=json.dumps(data, indent=2, ensure_ascii=False),
        media_type="application/json",
        headers={
            "Content-Disposition": f'attachment; filename="starscope_trends_{local_today():%Y%m%d}.json"'
        }
    )


@router.get("/trends.csv", response_class=Response)
def export_trends_csv(
    db: Annotated[Session, Depends(get_db)],
    sort_by: Annotated[TrendsSortBy, Query(description="Sort metric")] = "velocity",
    limit: Annotated[int, Query(ge=1, le=200, description="Maximum results")] = 50,
    language: Annotated[str | None, Query(description="Filter by language")] = None,
    min_stars: Annotated[int | None, Query(ge=0, description="Minimum stars")] = None,
) -> Response:
    """匯出趨勢 repo 為 CSV。"""
    repos = _build_trending_repo_dicts(query_trending_repos(db, sort_by, limit, language, min_stars), db)
    output = io.StringIO()
    writer = csv.DictWriter(output, fieldnames=TRENDS_CSV_COLUMNS, extrasaction="ignore")
    writer.writeheader()
    for repo_dict in repos:
        writer.writerow(_csv_safe(repo_dict))
    return Response(
        content=_csv_bytes(output.getvalue()),
        media_type=CSV_MEDIA_TYPE,
        headers={
            "Content-Disposition": f'attachment; filename="starscope_trends_{local_today():%Y%m%d}.csv"'
        }
    )


