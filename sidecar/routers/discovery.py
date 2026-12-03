"""
探索 API 端點，用於搜尋 GitHub repo。
"""

import logging
from enum import Enum
from typing import Annotated

from fastapi import APIRouter, Query, Request

from middleware.rate_limit import limiter
from services.github import get_github_service, GitHubAPIError
from schemas.discovery import DiscoveryRepo, SearchResponse
from schemas.response import ApiResponse, success_response

logger = logging.getLogger(__name__)

class SortField(str, Enum):
    """搜尋結果排序欄位。"""
    STARS = "stars"
    FORKS = "forks"
    UPDATED = "updated"


class OrderDirection(str, Enum):
    """排序方向。"""
    ASC = "asc"
    DESC = "desc"


# GitHub search API 只給起點在前 1000 筆以內的頁（再往後回 422），那一頁照樣整頁給（per_page 30 的第 34 頁是
# 第 991–1020 筆）。所以下一頁的起點 page × per_page（從 0 算）到了 1000 就沒有下一頁
GITHUB_SEARCH_RESULT_LIMIT = 1000

router = APIRouter(prefix="/api/discovery", tags=["discovery"])


class SearchQueryRejectedError(Exception):
    """GitHub 不收這組搜尋條件（回 422）：超過 256 字、AND／OR／NOT 超過五個、user: 指定的使用者不存在、篩選值不對等。
    重試永遠不會好，要改搜尋條件。main.py 轉成 400＋code（HTTPException 帶不了 code）：4xx 前端才不會自動重試。
    起點超過前 1000 筆的頁 GitHub 也回 422，但 has_more 不讓前端要到那一頁（見 GITHUB_SEARCH_RESULT_LIMIT）"""


@router.get("/search", response_model=ApiResponse[SearchResponse])
@limiter.limit("30/minute")
async def search_repos(
    request: Request,
    q: Annotated[str, Query(min_length=1, description="Search query")],
    language: Annotated[str | None, Query(description="Filter by language")] = None,
    min_stars: Annotated[int | None, Query(ge=0, description="Minimum star count")] = None,
    topic: Annotated[str | None, Query(description="Filter by topic")] = None,
    sort: Annotated[SortField, Query(description="Sort field")] = SortField.STARS,
    order: Annotated[OrderDirection, Query(description="Sort order")] = OrderDirection.DESC,
    license_spdx: Annotated[str | None, Query(alias="license", description="Filter by license (SPDX ID)")] = None,
    max_stars: Annotated[int | None, Query(ge=0, description="Maximum star count")] = None,
    hide_archived: Annotated[bool, Query(description="Exclude archived repositories")] = False,
    page: Annotated[int, Query(ge=1, le=100, description="Page number")] = 1,
    per_page: Annotated[int, Query(ge=1, le=100, description="Results per page")] = 20,
) -> dict:
    """
    使用 GitHub Search API 搜尋 repo。

    回傳符合搜尋條件的 repo（含可選篩選條件）。
    結果不快取 — 每次請求直接呼叫 GitHub API。

    本端點限流固定 30 次/分鐘（見 @limiter.limit）；GitHub Search API
    上游另有自己的配額（未認證 10 次/分鐘、已認證 30 次/分鐘）。
    """
    _ = request  # 由 @limiter.limit decorator 隱式使用
    github = get_github_service()

    try:
        result = await github.search_repos(
            query=q,
            language=language,
            min_stars=min_stars,
            max_stars=max_stars,
            topic=topic,
            sort=sort,
            order=order,
            license_spdx=license_spdx,
            hide_archived=hide_archived,
            page=page,
            per_page=per_page,
        )
    except GitHubAPIError as e:
        # 其餘的（限流、授權失效、被拒絕、GitHub 自己的錯誤）照常往外拋，由 main.py 的全域 handler 回應，跟其他端點一樣：
        # 限流、授權失效、被拒絕帶 code，限流另帶 Retry-After（GitHub 沒說要等多久時給一分鐘）
        if e.status_code == 422:
            logger.warning(f"[探索] GitHub 不收這組搜尋條件: {e}")
            raise SearchQueryRejectedError() from e
        raise

    # 將 GitHub API 回應轉換為我們的 schema
    repos = [
        DiscoveryRepo(
            id=item["id"],
            full_name=item["full_name"],
            owner=item["owner"]["login"],
            name=item["name"],
            description=item.get("description"),
            language=item.get("language"),
            stars=item["stargazers_count"],
            forks=item["forks_count"],
            url=item["html_url"],
            topics=item.get("topics", []),
            created_at=item["created_at"],
            updated_at=item["updated_at"],
            owner_avatar_url=item["owner"].get("avatar_url"),
            open_issues_count=item.get("open_issues_count", 0),
            license_spdx=item["license"]["spdx_id"] if item.get("license") else None,
            license_name=item["license"]["name"] if item.get("license") else None,
            archived=item.get("archived", False),
        )
        for item in result.get("items", [])
    ]

    total_count = result.get("total_count", 0)

    search_response = SearchResponse(
        repos=repos,
        total_count=total_count,
        page=page,
        per_page=per_page,
        # 起點在前 1000 筆以外的頁 GitHub 不給（見 GITHUB_SEARCH_RESULT_LIMIT）：超過時 total_count 仍是全部的數量，
        # 照它算的話前端會去要那一頁、GitHub 回 422。上面把搜尋的 422 一律當成條件被拒（SearchQueryRejectedError），
        # 靠的就是這裡不讓前端要到那一頁
        has_more=page * per_page < min(total_count, GITHUB_SEARCH_RESULT_LIMIT),
    )

    return success_response(
        data=search_response,
        message=f"Found {total_count} repositories matching your search"
    )
