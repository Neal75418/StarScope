"""Repo 相關 API 端點的 Pydantic schemas。"""

import re
from typing import Annotated, Literal

from schemas.time import UtcDateTime

from pydantic import BaseModel, Field, StringConstraints, field_validator, model_validator


class RepoCreate(BaseModel):
    """建立新 Repo 的請求 schema。

    名稱的格式與長度不在這裡驗，由端點驗（routers/repos._validate_github_identifier）：
    在這裡驗的話，批次加入裡有一筆不對就整批回 422，其他的都加不進去。
    """
    owner: Annotated[str, StringConstraints(strip_whitespace=True)] | None = None
    name: Annotated[str, StringConstraints(strip_whitespace=True)] | None = None
    url: str | None = None  # 替代方式：提供完整 GitHub URL

    @field_validator("url")
    @classmethod
    def parse_github_url(cls, v: str | None) -> str | None:
        """驗證並正規化 GitHub URL。"""
        if v is None:
            return None
        v = v.strip()
        # 開頭要是 github.com/<owner>/<repo>（前面可以有 http:// 或 https://）；再往後的路徑、?、# 都丟掉
        match = re.match(r"(?:https?://)?github\.com/([^/]+)/([^/?#]+)", v)
        if match:
            # git clone 用的網址結尾是 .git，不是名稱的一部分
            return f"https://github.com/{match.group(1)}/{match.group(2).removesuffix('.git')}"
        raise ValueError("Invalid GitHub URL format. Expected: https://github.com/owner/repo")

    @model_validator(mode="after")
    def validate_input(self) -> "RepoCreate":
        """確保提供 owner+name 或 url 其一。"""
        has_owner_name = self.owner is not None and self.name is not None
        has_url = self.url is not None
        if not has_owner_name and not has_url:
            raise ValueError("Must provide either owner+name or a valid GitHub URL")
        return self

    def get_owner_name(self) -> tuple[str, str]:
        """從輸入中提取 owner 和 name。"""
        if self.owner and self.name:
            return self.owner, self.name
        if self.url:
            match = re.match(r"https?://github\.com/([^/]+)/([^/]+)/?", self.url)
            if match:
                return match.group(1), match.group(2)
        raise ValueError("Must provide either owner+name or a valid GitHub URL")


class RepoResponse(BaseModel):
    """Repo 回應 schema。"""
    id: int
    owner: str
    name: str
    full_name: str
    url: str
    description: str | None = None
    language: str | None = None
    # GitHub 的 repo id。名稱會過期（本機那一列可能還是改名前的名字），id 不會：前端靠它認出已經追蹤的 repo
    github_id: int | None = None
    added_at: UtcDateTime
    updated_at: UtcDateTime

    model_config = {"from_attributes": True}


class RepoWithSignals(RepoResponse):
    """Repo 含最新訊號的回應 schema。"""
    # 目前的統計。stars 取最新快照；forks 取最新一次抓取寫下的快照（回填的列沒有 forks，見 RepoSnapshot.observed）
    stars: int | None = None
    forks: int | None = None

    # 訊號
    stars_delta_1d: float | None = None
    stars_delta_7d: float | None = None
    stars_delta_30d: float | None = None
    velocity: float | None = None  # 每日星數
    acceleration: float | None = None
    trend: int | None = None  # -1, 0, 1

    # Fork 與 Issue 趨勢
    forks_delta_7d: float | None = None
    forks_delta_30d: float | None = None
    issues_delta_7d: float | None = None
    issues_delta_30d: float | None = None

    # 上次從 GitHub 抓取的時間；沒有抓取寫下的快照（只有回填的，或一筆都沒有）時是 None
    last_fetched: UtcDateTime | None = None

    # 所屬分類（id 由小到大）：前端用它篩選分類，不另查分類成員
    category_ids: list[int] = []


class RepoListResponse(BaseModel):
    """Repo 列表回應 schema。"""
    repos: list[RepoWithSignals]
    total: int
    page: int | None = None
    per_page: int | None = None
    total_pages: int | None = None
    # fetch-all 專用：部分（甚至全部）失敗必須在 data 裡，不能只放 message——
    # 前端的 apiCall 只取 data，message 會被丟掉。
    # 一般列表端點不帶這兩個欄位（None）。
    success_count: int | None = None
    failed_count: int | None = None


class BatchRepoCreate(BaseModel):
    """批次匯入 repo 的請求（上限 100 筆）。"""
    repos: list[RepoCreate] = Field(..., max_length=100)


# 沒加入的原因。GITHUB_NOT_FOUND、GITHUB_RATE_LIMIT、GITHUB_AUTH_FAILED、GITHUB_FORBIDDEN 與 NAME_HELD
# （名稱被本機另一列佔著）跟單筆加入回應的 code 同名；GITHUB_UNAVAILABLE 是其餘的 GitHub 錯誤與連不上，
# INVALID_NAME 是名稱不可能是 GitHub 的名稱（沒問 GitHub），UNEXPECTED 是沒預期到的例外
BatchFailureCode = Literal[
    "INVALID_NAME", "NAME_HELD", "GITHUB_NOT_FOUND", "GITHUB_RATE_LIMIT",
    "GITHUB_AUTH_FAILED", "GITHUB_FORBIDDEN", "GITHUB_UNAVAILABLE", "UNEXPECTED",
]


class BatchAddFailure(BaseModel):
    """批次加入裡沒加入的一筆。"""
    full_name: str
    code: BatchFailureCode


class BatchImportResult(BaseModel):
    """批次匯入結果。"""
    total: int
    success: int
    skipped: int
    failed: int
    # 原因用 code、不寫句子：畫面上的說法由前端依語系決定
    failures: list[BatchAddFailure] = []
    # GitHub 說限流之後就停止送出：後面已在追蹤的算 skipped，其餘算 failed
    rate_limited: bool = False
