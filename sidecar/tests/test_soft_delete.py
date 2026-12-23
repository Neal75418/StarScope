"""封存的 repo 預設不該出現在任何查詢裡，除非顯式 opt-out。

為什麼把預設反過來而不是逐處加條件：絕大多數的 repo 查詢都要排除封存的（列表、計數、依 id 取
單一 repo），少數卻必須看得到它們（例如加入或同步時找既有的列、封存清單的操作）。每個查詢各判斷
一次，漏一個就會把封存的 repo 顯示出來。
"""
from datetime import datetime

from sqlalchemy import text

from db.models import Repo
from db.soft_delete import include_archived


def _seed(db):
    db.add(Repo(owner="a", name="live", full_name="a/live",
                url="https://github.com/a/live", github_id=1))
    db.add(Repo(owner="a", name="gone", full_name="a/gone",
                url="https://github.com/a/gone", github_id=2,
                unstarred_at=datetime(2026, 8, 16)))
    db.commit()


def test_archived_repo_is_absent_by_default(test_db):
    _seed(test_db)
    names = {r.full_name for r in test_db.query(Repo).all()}
    assert names == {"a/live"}
    assert test_db.query(Repo).count() == 1


def test_lookup_by_full_name_misses_archived_by_default(test_db):
    """依名稱查也看不到封存的。新增 repo 前的存在性檢查因此要用 include_archived：封存的列還佔著 full_name 的唯一鍵"""
    _seed(test_db)
    assert test_db.query(Repo).filter(Repo.full_name == "a/gone").first() is None


def test_opt_out_sees_archived(test_db):
    _seed(test_db)
    assert {r.full_name for r in include_archived(test_db.query(Repo)).all()} == \
        {"a/live", "a/gone"}
    assert include_archived(
        test_db.query(Repo)).filter(Repo.full_name == "a/gone").first() is not None


def test_bulk_delete_is_not_filtered(test_db):
    """事件只攔 SELECT。清空所有資料必須真的清空，包含封存的。"""
    _seed(test_db)
    test_db.query(Repo).delete()
    test_db.commit()
    assert test_db.execute(text("select count(*) from repos")).scalar() == 0
