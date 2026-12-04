"""HN 用 GitHub 上現在的名稱找與比對。

改名被本機另一列擋住時（那個名稱被它佔著，例如舊版本留下的重複列，或已封存的另一個儲存庫），這一列的名稱還是舊的、連結已經是 GitHub 上
現在的名稱（rename_to_github）。拿舊名比對的話，連到它現在名稱的故事被當成別的 repo 否決，連到舊名（可能已經是
別人的）的反而照收。
"""

from datetime import datetime
from unittest.mock import AsyncMock, patch

import pytest

from db.models import ContextSignal, Repo
from services.context_fetcher import (
    cleanup_old_context_signals,
    fetch_all_context_signals,
    fetch_context_signals_for_repo,
)
from utils.time import utc_now

NOW_ON_GITHUB = "https://github.com/acme/newtool"


def _repo(db, github_id: int, full_name: str, url: str, archived: bool = False) -> Repo:
    owner, name = full_name.split("/")
    repo = Repo(owner=owner, name=name, full_name=full_name, url=url, github_id=github_id,
                unstarred_at=utc_now() if archived else None)
    db.add(repo)
    db.commit()
    return repo


@pytest.fixture(params=[
    pytest.param(("acme/newtool", "acme/newtool", "acme/newtool"), id="same-case"),
    pytest.param(("Acme/NewTool", "Acme/NewTool", "acme/newtool"), id="the-old-row-in-another-case"),
    pytest.param(("acme/newtool", "acme/newtool", "Acme/NewTool"), id="github-in-another-case"),
    # 舊版本只改了大小寫：名稱改了、連結沒改，還是同一個名稱
    pytest.param(("Acme/NewTool", "acme/newtool", "acme/newtool"), id="the-old-rows-link-in-another-case"),
])
def renamed_but_blocked(request, test_db) -> Repo:
    """GitHub 上已改名為 acme/newtool，這個名稱被本機一個封存的舊列佔著（名稱比對不分大小寫，見 rename_to_github）"""
    held, held_link, on_github = request.param
    _repo(test_db, 2, held, f"https://github.com/{held_link}", archived=True)
    return _repo(test_db, 1, "acme/oldtool", f"https://github.com/{on_github}")


def _asked_hn_for(hn: AsyncMock) -> list[tuple[str, ...]]:
    """HN 的查詢與比對不分大小寫"""
    return [tuple(arg.lower() for arg in call.args) for call in hn.await_args_list]


@pytest.fixture
def link_older_than_name(test_db) -> Repo:
    """舊版本改名時沒改連結：名稱已經是 GitHub 上現在的，連結還是改名前的，而且沒有別的列叫那個名字"""
    return _repo(test_db, 1, "acme/newtool", "https://github.com/acme/oldtool")


def _stories(db, repo: Repo) -> None:
    db.add_all([
        ContextSignal(repo_id=repo.id, signal_type="hacker_news", external_id="now",
                      title="Newtool 2.0 released", url=NOW_ON_GITHUB, score=10,
                      published_at=datetime(2026, 11, 1)),
        ContextSignal(repo_id=repo.id, signal_type="hacker_news", external_id="old-name",
                      title="Oldtool, a new project by someone else", url="https://github.com/acme/oldtool",
                      score=10, published_at=datetime(2026, 11, 1)),
    ])
    db.commit()


def _kept(db) -> list[str]:
    return sorted(s.external_id for s in db.query(ContextSignal).all())


class TestARenameBlockedByAnotherRow:
    async def test_fetching_one_repo_asks_hn_for_the_name_on_github(self, test_db, renamed_but_blocked):
        with patch("services.context_fetcher.fetch_hn_mentions", new_callable=AsyncMock, return_value=[]) as hn:
            await fetch_context_signals_for_repo(renamed_but_blocked, test_db)

        assert _asked_hn_for(hn) == [("acme", "newtool")]

    async def test_the_scheduled_fetch_asks_hn_for_the_name_on_github(self, test_db, renamed_but_blocked):
        with patch("services.context_fetcher.fetch_hn_mentions", new_callable=AsyncMock, return_value=[]) as hn:
            await fetch_all_context_signals(test_db)

        assert _asked_hn_for(hn) == [("acme", "newtool")]

    def test_cleanup_keeps_stories_about_it_and_drops_the_old_names(self, test_db, renamed_but_blocked):
        _stories(test_db, renamed_but_blocked)

        cleanup_old_context_signals(test_db)

        assert _kept(test_db) == ["now"]


class TestALinkOlderThanTheName:
    """連結上的名稱不是本機任何一列的：用這一列的名稱"""

    async def test_fetching_uses_the_name(self, test_db, link_older_than_name):
        with patch("services.context_fetcher.fetch_hn_mentions", new_callable=AsyncMock, return_value=[]) as hn:
            await fetch_context_signals_for_repo(link_older_than_name, test_db)
            await fetch_all_context_signals(test_db)

        assert [c.args for c in hn.await_args_list] == [("acme", "newtool"), ("acme", "newtool")]

    def test_cleanup_keeps_stories_about_the_name(self, test_db, link_older_than_name):
        _stories(test_db, link_older_than_name)

        cleanup_old_context_signals(test_db)

        assert _kept(test_db) == ["now"]


@pytest.fixture
def chain_renamed_by_an_older_version(test_db) -> Repo:
    """舊版本的連鎖改名（acme/tool 改成 acme/tool-legacy、acme/tool-next 改成 acme/tool）：兩列都只改了名稱、
    連結還是改名前的，這一列連結上的名稱被另一列佔著"""
    legacy = _repo(test_db, 1, "acme/tool-legacy", "https://github.com/acme/tool")
    _repo(test_db, 2, "acme/tool", "https://github.com/acme/tool-next")
    return legacy


class TestAChainRenameLeftByAnOlderVersion:
    """佔著連結上那個名稱的列，自己的連結也還是改名前的：兩列都用自己的名稱"""

    async def test_fetching_uses_each_rows_name(self, test_db, chain_renamed_by_an_older_version):
        with patch("services.context_fetcher.fetch_hn_mentions", new_callable=AsyncMock, return_value=[]) as hn:
            await fetch_context_signals_for_repo(chain_renamed_by_an_older_version, test_db)
            await fetch_all_context_signals(test_db)

        assert _asked_hn_for(hn)[0] == ("acme", "tool-legacy")
        assert sorted(_asked_hn_for(hn)[1:]) == [("acme", "tool"), ("acme", "tool-legacy")]

    def test_cleanup_keeps_stories_about_the_rows_name(self, test_db, chain_renamed_by_an_older_version):
        test_db.add(ContextSignal(repo_id=chain_renamed_by_an_older_version.id, signal_type="hacker_news",
                                  external_id="legacy", title="acme/tool-legacy is archived",
                                  url="https://github.com/acme/tool-legacy", score=10,
                                  published_at=datetime(2026, 11, 1)))
        test_db.commit()

        cleanup_old_context_signals(test_db)

        assert _kept(test_db) == ["legacy"]
