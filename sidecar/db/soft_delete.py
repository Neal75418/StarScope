"""讓「排除已封存的 repo」成為所有 SELECT 的預設。

為什麼不是在每個查詢加條件：絕大多數的 repo 查詢都要排除封存的（列表、計數、依 id 取
單一 repo），少數卻必須看得到它們，例如加入或同步時找既有的列（看不到封存的那一列，
重新 star 會被當成新的 repo 再 INSERT，撞 full_name 唯一鍵）、封存清單的檢視與復原。
每個查詢各判斷一次，漏一個就會把封存的 repo 顯示出來；預設排除之後，要記得的只剩少數
要加 include_archived 的查詢。

兩個已實測的邊界，改動前先讀：

- 只攔截 SELECT。bulk delete/update 不受影響——「重置所有資料」必須真的清空。
- 關聯載入會回 None 而不是滲漏。指向封存 repo 的 relationship 取得 None，
  呼叫端若直接當成物件使用會拋 AttributeError（見 services/recommender.py）。
"""
from typing import Any

from sqlalchemy import event
from sqlalchemy.orm import Session, with_loader_criteria

from db.models import Repo
from utils.time import utc_now

INCLUDE_ARCHIVED = "include_archived"

_installed = False


def install_archive_filter() -> None:
    """註冊事件。應用程式啟動時呼叫一次；重複呼叫是安全的。"""
    global _installed
    if _installed:
        return

    @event.listens_for(Session, "do_orm_execute")
    def _exclude_archived(state: Any) -> None:
        if not state.is_select or state.execution_options.get(INCLUDE_ARCHIVED):
            return
        state.statement = state.statement.options(
            with_loader_criteria(Repo, Repo.unstarred_at.is_(None), include_aliases=True)
        )

    _installed = True


def include_archived(query: Any) -> Any:
    """讓這一次查詢看得到封存的 repo。"""
    return query.execution_options(**{INCLUDE_ARCHIVED: True})


def restore(repo: Repo) -> None:
    """把封存的 repo 放回追蹤清單，並記下放回的時間；本來就在追蹤中的什麼都不做。

    放回只能走這裡（tests/test_check_coverage.py 守著）：加入時間沿用第一次加入的，封存期間的檢查都沒有涵蓋它，
    不記放回的時間，畫面會把它算成已經檢查過（見 services/check_coverage）。
    呼叫端不一定先確認過有沒有封存（首次同步的待決清單是追蹤中的列、restar 重按）：
    讀到時已經在追蹤中的也記的話，早就檢查過的會被說成還沒檢查
    """
    if repo.unstarred_at is None:
        return
    repo.unstarred_at = None
    repo.restored_at = utc_now()
