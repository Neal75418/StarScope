"""Feed 產生管線整合測試 — fake GitHubService，不打真 API。"""
import json
import os
import tempfile
from datetime import date, datetime, timedelta
from pathlib import Path

import httpx
import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from db.database import sqlite_url

from db.models import (
    AppSettingKey, Base, Interest, InterestKind, ExcludeTerm, FeedItem, SeenRepo, Repo, FeedCandidate,
)
from services.feed_generator import (
    feed_inputs_fingerprint, generate_feed, is_feed_generated, is_feed_rejected, FEED_SIZE, MAX_PER_TERM,
    InterestsRejectedError,
)
from services.github import GitHubAPIError, GitHubRateLimitError
from services.settings import set_setting
from sqlalchemy.exc import SQLAlchemyError

NOW = datetime(2026, 8, 1, 12, 0, 0)
TODAY = date(2026, 8, 1)


def _gh_item(gid: int, full_name: str, *, topics: list[str] | None = None, language: str | None = "Rust",
             stars=200, days_old=30, days_since_push=3):
    owner, name = full_name.split("/")
    return {
        "id": gid, "full_name": full_name, "name": name,
        "owner": {"login": owner, "avatar_url": f"https://a/{owner}"},
        "description": f"desc of {name}", "language": language,
        "topics": topics or [], "stargazers_count": stars, "forks_count": 5,
        "html_url": f"https://github.com/{full_name}",
        "created_at": (NOW - timedelta(days=days_old)).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "pushed_at": (NOW - timedelta(days=days_since_push)).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "updated_at": NOW.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "open_issues_count": 0, "license": None,
    }


class FakeGitHub:
    def __init__(self, items_by_term: dict[str, list[dict]]):
        self.items_by_term = items_by_term
        self.calls: list[dict] = []

    async def search_repos(self, **kwargs):
        self.calls.append(kwargs)
        term = kwargs.get("topic") or kwargs.get("language") or kwargs.get("query", "").split()[0]
        return {"items": self.items_by_term.get(term, []), "total_count": 0}


@pytest.mark.asyncio
async def test_no_interests_returns_zero(test_db):
    count = await generate_feed(test_db, FakeGitHub({}), TODAY, now=NOW)
    assert count == 0


@pytest.mark.asyncio
async def test_generates_scored_items_with_reason(test_db):
    test_db.add(Interest(term="tauri", kind=InterestKind.TOPIC, weight=3))
    test_db.commit()
    gh = FakeGitHub({"tauri": [_gh_item(1, "a/one", topics=["tauri"])]})
    count = await generate_feed(test_db, gh, TODAY, now=NOW)
    assert count == 1
    item = test_db.query(FeedItem).one()
    assert item.score > 0
    assert "topic:tauri" in item.reason_json
    assert test_db.query(SeenRepo).count() == 1  # 進 feed 即記入 seen


@pytest.mark.asyncio
async def test_seen_repo_not_recommended_again(test_db):
    test_db.add(Interest(term="tauri", kind=InterestKind.TOPIC, weight=3))
    test_db.add(SeenRepo(github_id=1, full_name="a/one"))
    test_db.commit()
    gh = FakeGitHub({"tauri": [_gh_item(1, "a/one", topics=["tauri"])]})
    assert await generate_feed(test_db, gh, TODAY, now=NOW) == 0


@pytest.mark.asyncio
async def test_excluded_term_filtered(test_db):
    test_db.add(Interest(term="tauri", kind=InterestKind.TOPIC, weight=3))
    test_db.add(ExcludeTerm(term="awesome"))
    test_db.commit()
    gh = FakeGitHub({"tauri": [
        _gh_item(1, "a/awesome-tauri", topics=["tauri"]),           # 名稱命中黑名單
        _gh_item(2, "a/ok", topics=["tauri", "awesome-list"]),      # topic 命中黑名單
        _gh_item(3, "a/fine", topics=["tauri"]),
    ]})
    assert await generate_feed(test_db, gh, TODAY, now=NOW) == 1
    assert test_db.query(FeedItem).one().candidate.full_name == "a/fine"


@pytest.mark.asyncio
async def test_watchlist_repo_excluded(test_db):
    test_db.add(Interest(term="tauri", kind=InterestKind.TOPIC, weight=3))
    test_db.add(Repo(owner="a", name="one", full_name="a/one",
                     url="https://github.com/a/one", github_id=1))
    test_db.commit()
    gh = FakeGitHub({"tauri": [_gh_item(1, "a/one", topics=["tauri"])]})
    assert await generate_feed(test_db, gh, TODAY, now=NOW) == 0


@pytest.mark.asyncio
async def test_single_term_capped_at_max_per_term(test_db):
    # 只有一個興趣時，多樣性上限就是 feed 上限
    test_db.add(Interest(term="rust", kind=InterestKind.LANGUAGE, weight=3))
    test_db.commit()
    items = [_gh_item(i, f"a/r{i}", language="Rust", stars=100 + i) for i in range(40)]
    gh = FakeGitHub({"rust": items})
    assert await generate_feed(test_db, gh, TODAY, now=NOW) == MAX_PER_TERM


@pytest.mark.asyncio
async def test_feed_size_cap_with_multiple_terms(test_db):
    # 三個興趣各給 40 個候選 → 各自被 MAX_PER_TERM 截斷後仍超過 FEED_SIZE → 總數 = FEED_SIZE
    for lang in ("rust", "go", "python"):
        test_db.add(Interest(term=lang, kind=InterestKind.LANGUAGE, weight=2))
    test_db.commit()
    gh = FakeGitHub({
        lang: [_gh_item(base + i, f"{lang}/r{i}", language=lang.capitalize(),
                        stars=100 + i) for i in range(40)]
        for base, lang in ((0, "rust"), (100, "go"), (200, "python"))
    })
    assert await generate_feed(test_db, gh, TODAY, now=NOW) == FEED_SIZE


@pytest.mark.asyncio
async def test_diversity_cap_per_term(test_db):
    # tauri 來源給 20 個、rust 來源給 20 個 → tauri 最多 MAX_PER_TERM 條
    test_db.add(Interest(term="tauri", kind=InterestKind.TOPIC, weight=3))
    test_db.add(Interest(term="rust", kind=InterestKind.LANGUAGE, weight=1))
    test_db.commit()
    gh = FakeGitHub({
        "tauri": [_gh_item(i, f"t/r{i}", topics=["tauri"], language=None, stars=500)
                  for i in range(20)],
        "rust": [_gh_item(100 + i, f"r/r{i}", language="Rust", stars=50)
                 for i in range(20)],
    })
    await generate_feed(test_db, gh, TODAY, now=NOW)
    items = test_db.query(FeedItem).all()
    tauri_count = sum(1 for it in items if "topic:tauri" in it.reason_json)
    assert tauri_count == MAX_PER_TERM


@pytest.mark.asyncio
async def test_idempotent_same_day(test_db):
    test_db.add(Interest(term="tauri", kind=InterestKind.TOPIC, weight=3))
    test_db.commit()
    gh = FakeGitHub({"tauri": [_gh_item(1, "a/one", topics=["tauri"])]})
    assert await generate_feed(test_db, gh, TODAY, now=NOW) == 1
    assert await generate_feed(test_db, gh, TODAY, now=NOW) == 1  # 回既有數量
    assert len(gh.calls) == 1  # 第二次不再打 API


@pytest.mark.asyncio
async def test_zero_score_items_dropped(test_db):
    # 只命中興趣但 momentum=0（zero stars）→ score 0 → 不進 feed
    test_db.add(Interest(term="tauri", kind=InterestKind.TOPIC, weight=3))
    test_db.commit()
    gh = FakeGitHub({"tauri": [_gh_item(1, "a/dead", topics=["tauri"], stars=0)]})
    assert await generate_feed(test_db, gh, TODAY, now=NOW) == 0


@pytest.mark.asyncio
async def test_keyword_interest_generates_item_with_reason(test_db):
    # KEYWORD kind 走 query 拼接分支（非 topic/language 參數），需獨立回歸保護
    test_db.add(Interest(term="quant", kind=InterestKind.KEYWORD, weight=2))
    test_db.commit()
    gh = FakeGitHub({"quant": [_gh_item(1, "a/quant-lib", topics=[])]})
    count = await generate_feed(test_db, gh, TODAY, now=NOW)
    assert count == 1
    item = test_db.query(FeedItem).one()
    assert "keyword:quant" in item.reason_json
    assert gh.calls[0]["query"].startswith("quant ")


@pytest.mark.asyncio
async def test_concurrent_generate_returns_existing_count_instead_of_500():
    """count==0 檢查與最終 db.commit() 之間隔著多個 await（GitHub search、
    scoring）。當 cron 排程與 API on-demand 同時進入 generate_feed，兩者都
    通過 count==0 檢查後，先 commit 的一方成功、後 commit 的一方會在自己的
    db.commit() 撞上 uq_feed_items_candidate_date / seen_repos.github_id
    unique constraint。預期行為：捕捉 IntegrityError、rollback，回傳「別人
    已產生」的既有數量，而不是讓 IntegrityError 冒到 API 層變成 500。

    用檔案型 SQLite（而非 :memory: + StaticPool）搭配兩個獨立 session，
    讓「另一個 writer」的 commit 是真實獨立的交易，藉此重現真正的競態，
    而不是單純 mock 掉 db.commit()。
    """
    fd, db_path = tempfile.mkstemp(suffix=".db")
    os.close(fd)
    engine = create_engine(sqlite_url(Path(db_path)), connect_args={"check_same_thread": False})
    session_local = sessionmaker(
        autocommit=False, autoflush=False, expire_on_commit=False, bind=engine)
    # session 與 engine 都要關：dispose 不會關借出中的連線，測試中途失敗時 db 那條會留到整次執行結束
    db = session_local()
    try:
        Base.metadata.create_all(bind=engine)
        db.add(Interest(term="tauri", kind=InterestKind.TOPIC, weight=3))
        db.commit()

        race_state = {"other_writer_committed": False}

        class RaceGitHub:
            """在第一次 search_repos 的 await 期間，模擬另一個 writer
            搶先為同一天、同一 candidate 寫入 feed_item + seen_repo 並真的
            commit — 對應真實情境中 cron job 與 API 同時進入的窗口。"""

            def __init__(self, items_by_term: dict[str, list[dict]]):
                self.items_by_term = items_by_term

            async def search_repos(self, **kwargs):
                if not race_state["other_writer_committed"]:
                    other = session_local()
                    try:
                        cand = FeedCandidate(
                            github_id=1, full_name="a/one", owner="a", name="one",
                            url="https://github.com/a/one", stars=200, forks=5,
                            topics=json.dumps(["tauri"]))
                        other.add(cand)
                        other.flush()
                        other.add(FeedItem(candidate_id=cand.id, feed_date=TODAY,
                                           score=1.0, reason_json="{}"))
                        other.add(SeenRepo(github_id=1, full_name="a/one"))
                        other.commit()
                    finally:
                        other.close()
                    race_state["other_writer_committed"] = True

                term = kwargs.get("topic") or kwargs.get("language") or kwargs.get("query", "").split()[0]
                return {"items": self.items_by_term.get(term, []), "total_count": 0}

        gh = RaceGitHub({"tauri": [_gh_item(1, "a/one", topics=["tauri"])]})

        count = await generate_feed(db, gh, TODAY, now=NOW)

        # 回傳的是另一個 writer 已經 commit 的既有數量，不是拋出例外
        assert count == 1
        assert db.query(FeedItem).count() == 1
        assert db.query(FeedCandidate).count() == 1
    finally:
        db.close()
        engine.dispose()
        os.remove(db_path)


@pytest.mark.asyncio
async def test_concurrent_generate_race_with_multiple_candidates():
    """同一競態、候選 >= 2（FEED_SIZE=20 下的常態規模，單候選才是特例）。

    上面那條單候選測試守不住真正的失效模式：只有一筆待寫入時，INSERT 是被
    db.commit() 送出的，剛好落在 try 內。候選 >= 2 時，迴圈第二輪的
    db.flush() 會先把第一筆 FeedItem/SeenRepo 送進 DB —— 若 IntegrityError
    的保護沒有涵蓋整個寫入迴圈，例外會從 flush 逃出去變成 500。
    """
    fd, db_path = tempfile.mkstemp(suffix=".db")
    os.close(fd)
    engine = create_engine(sqlite_url(Path(db_path)), connect_args={"check_same_thread": False})
    session_local = sessionmaker(
        autocommit=False, autoflush=False, expire_on_commit=False, bind=engine)
    # session 與 engine 都要關：dispose 不會關借出中的連線，測試中途失敗時 db 那條會留到整次執行結束
    db = session_local()
    try:
        Base.metadata.create_all(bind=engine)
        db.add(Interest(term="tauri", kind=InterestKind.TOPIC, weight=3))
        db.commit()
        race_state = {"done": False}

        class RaceGitHub:
            @staticmethod
            async def search_repos(**_kwargs):
                if not race_state["done"]:
                    other = session_local()
                    try:
                        cand = FeedCandidate(
                            github_id=1, full_name="a/one", owner="a", name="one",
                            url="https://github.com/a/one", stars=200, forks=5,
                            topics=json.dumps(["tauri"]))
                        other.add(cand)
                        other.flush()
                        other.add(FeedItem(candidate_id=cand.id, feed_date=TODAY,
                                           score=1.0, reason_json="{}"))
                        other.add(SeenRepo(github_id=1, full_name="a/one"))
                        other.commit()
                    finally:
                        other.close()
                    race_state["done"] = True
                return {"items": [_gh_item(1, "a/one", topics=["tauri"]),
                                  _gh_item(2, "b/two", topics=["tauri"])], "total_count": 0}

        count = await generate_feed(db, RaceGitHub(), TODAY, now=NOW)
        assert count == 1
    finally:
        db.close()
        engine.dispose()
        os.remove(db_path)


def test_exclude_matching_rules():
    """黑名單比對規約：改動實作前先讓這些 assert 通過。"""
    from services.feed_generator import _is_excluded, compile_exclusions

    def check(terms, full_name="x/y", topics=None):
        return _is_excluded({"full_name": full_name, "topics": topics or []},
                            compile_exclusions(set(terms)))

    # ① 詞中間出現不算：ai 不該吃掉 tailwindcss（t-ai-lwindlabs）
    assert check(["ai"], "tailwindlabs/tailwindcss", ["css"]) is False
    # ② 詞開頭出現也不算：ai 不該吃掉 airbnb、go 不該吃掉 google
    assert check(["ai"], "airbnb/javascript") is False
    assert check(["go"], "google/guava") is False
    # ③ 整個詞出現才算
    assert check(["ai"], "someone/ai") is True
    # ④ 允許複數字尾：黑名單最該擋的就是這些清單型 repo
    assert check(["interview"], topics=["coding-interviews"]) is True
    assert check(["tutorial"], topics=["python-tutorials"]) is True
    assert check(["roadmap"], "dev/awesome-roadmaps") is True
    # ⑤ 底線也是分隔符
    assert check(["awesome"], "user/my_awesome_list") is True
    # ⑥ 含分隔符的詞組要能匹配（兩側同一套正規化）
    assert check(["machine-learning"], topics=["machine-learning"]) is True
    assert check(["node.js"], "a/node.js-starter") is True
    # ⑦ 正規化後短於 2 字元的詞一律丟棄：c++ / c# 都塌成 c，留著會擋掉無關專案
    assert check(["c++"], "cli-tool/chrome") is False
    assert check(["c++"], "foo/awesome-c") is False      # 「c」是獨立詞也不該中
    assert check(["c#"], "foo/c-sharp") is False
    assert check(["++"], "foo/anything") is False        # 純標點正規化為空
    # ⑧ y → ies 也算複數（只靠 (?:e?s)? 涵蓋不到）
    assert check(["library"], topics=["python-libraries"]) is True
    assert check(["library"], topics=["a-library"]) is True
    # ⑨ y 結尾的詞：ies 與單純 s 都要涵蓋（library/libraries、gateway/gateways）
    assert check(["gateway"], topics=["api-gateways"]) is True
    assert check(["gateway"], topics=["gateway"]) is True
    # ⑩ 已知取捨：不含分隔符的複合字擋不到（不做前綴比對的必然代價）
    assert check(["awesome"], "user/awesomelist") is False


@pytest.mark.asyncio
async def test_rate_limit_stops_fanout_but_keeps_what_it_got(test_db):
    """配額耗盡時停止 fan-out，但保留已取得的候選。

    兩個目的缺一不可：不繼續打（否則更快燒光配額）、要寫得出東西（否則當日
    existing>0 短路不成立，前端每次重新掛載又從第一個興趣重跑一整輪）。
    """
    from services.github import GitHubRateLimitError

    for term in ("rust", "tauri", "flutter"):
        test_db.add(Interest(term=term, kind=InterestKind.TOPIC, weight=2))
    test_db.commit()

    calls = []

    class PartiallyRateLimitedGitHub:
        @staticmethod
        async def search_repos(**kwargs):
            calls.append(kwargs)
            if len(calls) == 1:
                return {"items": [_gh_item(1, "a/one", topics=["rust"])]}
            raise GitHubRateLimitError("quota exhausted")

    written = await generate_feed(test_db, PartiallyRateLimitedGitHub(), TODAY)

    assert len(calls) == 2, "撞到配額後不應繼續打第三個興趣"
    assert written >= 1, "已取得的候選必須寫入，當日短路才會成立"
    assert test_db.query(FeedItem).count() == written


@pytest.mark.asyncio
async def test_quota_exhaustion_with_nothing_written_surfaces_as_rate_limit(test_db):
    """配額在第一個興趣就耗盡、一筆都寫不出來時，必須讓 429 浮到 API 層。

    若吞掉改回 200 {generated: 0}，前端會說今天沒有新的推薦——真因是配額用盡，
    要說出來（等多久就好）。
    """
    from services.github import GitHubRateLimitError

    test_db.add(Interest(term="rust", kind=InterestKind.TOPIC, weight=2))
    test_db.commit()

    class FullyRateLimitedGitHub:
        async def search_repos(self, **kwargs):
            raise GitHubRateLimitError("quota exhausted")

    github = FullyRateLimitedGitHub()
    with pytest.raises(GitHubRateLimitError):
        await generate_feed(test_db, github, TODAY)

    assert test_db.query(FeedItem).count() == 0


@pytest.mark.asyncio
async def test_no_interests_still_returns_zero_without_raising(test_db):
    """沒有興趣是「零成本、非錯誤」的情境：必須維持回 0，空狀態才會是可行動的提示。"""

    class NeverCalledGitHub:
        async def search_repos(self, **kwargs):  # pragma: no cover - 不該被呼叫
            raise AssertionError("沒有興趣時不應打 GitHub")

    assert await generate_feed(test_db, NeverCalledGitHub(), TODAY) == 0


class _FailingSearch:
    """搜尋丟同一種例外（配額以外的失敗）；succeed_for 裡的興趣照常回結果"""

    def __init__(self, error: Exception, succeed_for: dict[str, list[dict]] | None = None):
        self.error = error
        self.succeed_for = succeed_for or {}
        self.calls = 0

    async def search_repos(self, **kwargs):
        self.calls += 1
        term = kwargs.get("topic") or kwargs.get("language") or kwargs.get("query", "").split()[0]
        if term in self.succeed_for:
            return {"items": self.succeed_for[term], "total_count": 0}
        raise self.error


@pytest.mark.asyncio
@pytest.mark.parametrize("error_factory", [
    lambda: GitHubAPIError("server error", status_code=502),
    lambda: httpx.ConnectError("connection refused"),
    lambda: GitHubAPIError("forbidden", status_code=403),
], ids=["5xx", "connect-error", "403"])
async def test_every_search_failing_surfaces_the_error_instead_of_an_empty_feed(test_db, error_factory):
    """每個興趣都沒搜到（不是配額）時讓錯誤浮出去：回 0 的話畫面說今天沒有新的推薦，真正的原因在 GitHub 那端"""
    for term in ("rust", "tauri"):
        test_db.add(Interest(term=term, kind=InterestKind.TOPIC, weight=2))
    test_db.commit()
    error = error_factory()
    github = _FailingSearch(error)

    with pytest.raises(type(error)) as raised:
        await generate_feed(test_db, github, TODAY, now=NOW)

    assert raised.value is error
    assert github.calls == 2, "單一查詢失敗不拖垮整批：兩個興趣都要試過"
    assert test_db.query(FeedItem).count() == 0


@pytest.mark.asyncio
async def test_a_search_that_timed_out_says_so_in_the_log(test_db, caplog):
    """httpx 的逾時 str() 是空字串：搜尋失敗那一行要寫出例外型別，不能只剩「搜尋失敗: 」"""
    import logging

    test_db.add(Interest(term="rust", kind=InterestKind.TOPIC, weight=2))
    test_db.commit()

    with caplog.at_level(logging.WARNING, logger="services.feed_generator"), \
         pytest.raises(httpx.ReadTimeout):
        await generate_feed(test_db, _FailingSearch(httpx.ReadTimeout("")), TODAY, now=NOW)

    failed = [r.getMessage() for r in caplog.records if "搜尋失敗" in r.getMessage()]
    assert failed
    assert "ReadTimeout" in failed[0]


class _Scripted:
    """每一次搜尋照順序拿一個結果：例外就丟出，list 就當成搜到的 items"""

    def __init__(self, *outcomes):
        self.outcomes = list(outcomes)
        self.calls = 0

    async def search_repos(self, **_kwargs):
        outcome = self.outcomes[self.calls]
        self.calls += 1
        if isinstance(outcome, Exception):
            raise outcome
        return {"items": outcome, "total_count": 0}


def _three_interests(test_db):
    for term in ("rust", "tauri", "flutter"):
        test_db.add(Interest(term=term, kind=InterestKind.TOPIC, weight=2))
    test_db.commit()


@pytest.mark.asyncio
async def test_a_rejected_token_stops_at_the_first_search_and_is_reported(test_db):
    """授權失效（401）：每個興趣帶的是同一個 token，剩下的一樣被拒。不再送出：GitHub 短時間內收到多次無效的憑證時，
    會暫時擋下這個帳號的所有驗證（連有效的 token 也被拒）。一個都沒搜到：說授權失效，不說今天沒有新的推薦"""
    _three_interests(test_db)
    rejected = GitHubAPIError("bad credentials", status_code=401)
    github = _Scripted(rejected, [], [])

    with pytest.raises(GitHubAPIError) as raised:
        await generate_feed(test_db, github, TODAY, now=NOW)

    assert raised.value is rejected
    assert github.calls == 1
    assert test_db.query(FeedItem).count() == 0
    assert not is_feed_generated(test_db, TODAY)


@pytest.mark.asyncio
@pytest.mark.parametrize("first", [
    GitHubAPIError("server error", status_code=502),
    # 403 也帶 code（GITHUB_FORBIDDEN），但說的是「GitHub 拒絕了這個操作、過一分鐘再試」：token 不行時再試也一樣，
    # 要到設定頁重新連結
    GitHubAPIError("forbidden", status_code=403),
    GitHubAPIError("Validation Failed", status_code=422),
], ids=["5xx", "403", "422"])
async def test_a_rejected_token_after_a_failed_search_stops_there(test_db, first):
    """前面的興趣沒搜到（GitHub 出錯、拒絕、條件不收），接著授權失效：停在授權失效，說的也是它"""
    _three_interests(test_db)
    rejected = GitHubAPIError("bad credentials", status_code=401)
    github = _Scripted(first, rejected, [])

    with pytest.raises(GitHubAPIError) as raised:
        await generate_feed(test_db, github, TODAY, now=NOW)

    assert raised.value is rejected
    assert github.calls == 2


@pytest.mark.asyncio
async def test_a_rejected_token_partway_keeps_what_was_found_and_searches_again_later(test_db):
    """搜到一部分之後授權失效：同配額中止，停下、保留已取得的寫進去，不記產生過。
    當天有了推薦之後再呼叫會直接回既有數量、不再搜：那一段這條沒有驗，在 test_idempotent_same_day 測"""
    _three_interests(test_db)
    github = _Scripted([_gh_item(1, "a/one", topics=["rust"])],
                       GitHubAPIError("bad credentials", status_code=401), [])

    assert await generate_feed(test_db, github, TODAY, now=NOW) == 1
    assert github.calls == 2
    assert not is_feed_generated(test_db, TODAY)


@pytest.mark.asyncio
async def test_a_rejected_token_partway_with_nothing_new_is_reported(test_db):
    """搜到的都推薦過、之後授權失效：一筆都沒寫，同配額中止時一樣說原因（授權失效），不說今天沒有新的推薦"""
    _three_interests(test_db)
    test_db.add(SeenRepo(github_id=1, full_name="a/one"))
    test_db.commit()
    rejected = GitHubAPIError("bad credentials", status_code=401)
    github = _Scripted([_gh_item(1, "a/one", topics=["rust"])], rejected, [])

    with pytest.raises(GitHubAPIError) as raised:
        await generate_feed(test_db, github, TODAY, now=NOW)

    assert raised.value is rejected
    assert github.calls == 2
    assert not is_feed_generated(test_db, TODAY)


@pytest.mark.asyncio
async def test_a_refused_search_does_not_stop_the_others(test_db):
    """GitHub 拒絕（403）不是憑證無效：限流的 403 已經是 GitHubRateLimitError（會停），其餘的不一定每個興趣都一樣，照常搜下去"""
    for term in ("rust", "tauri"):
        test_db.add(Interest(term=term, kind=InterestKind.TOPIC, weight=2))
    test_db.commit()
    github = _Scripted(GitHubAPIError("forbidden", status_code=403),
                       [_gh_item(2, "b/two", topics=["tauri"])])

    assert await generate_feed(test_db, github, TODAY, now=NOW) == 1
    assert github.calls == 2


@pytest.mark.asyncio
async def test_every_interest_rejected_by_github_says_to_edit_interests(test_db):
    """每個興趣都被 GitHub 當成不收的條件（422，例如 user: 後面的帳號不存在）：重試永遠不會好，說成 GitHub 出錯會誤導"""
    test_db.add(Interest(term="user:nobody-here", kind=InterestKind.KEYWORD, weight=2))
    test_db.add(Interest(term="org:not-mine", kind=InterestKind.KEYWORD, weight=2))
    test_db.commit()
    github = _FailingSearch(GitHubAPIError("Validation Failed", status_code=422))

    with pytest.raises(InterestsRejectedError):
        await generate_feed(test_db, github, TODAY, now=NOW)
    assert github.calls == 2


@pytest.mark.asyncio
@pytest.mark.parametrize(("errors", "expected_status"), [
    # 授權失效、被拒絕每個興趣都一樣，而且要使用者處理：排在後面的連不上不能蓋掉它
    ([GitHubAPIError("bad credentials", status_code=401), httpx.ConnectError("refused")], 401),
    ([httpx.ConnectError("refused"), GitHubAPIError("forbidden", status_code=403)], 403),
    # 有一個是暫時的（GitHub 出錯、連不上）：再試可能就好，不說成要改興趣
    ([GitHubAPIError("Validation Failed", status_code=422), GitHubAPIError("server error", status_code=502)], 502),
    ([GitHubAPIError("server error", status_code=502), GitHubAPIError("Validation Failed", status_code=422)], 502),
], ids=["401-then-unreachable", "unreachable-then-403", "422-then-5xx", "5xx-then-422"])
async def test_every_search_failing_reports_the_most_useful_reason(test_db, errors, expected_status):
    for term in ("rust", "tauri"):
        test_db.add(Interest(term=term, kind=InterestKind.TOPIC, weight=2))
    test_db.commit()
    pending = list(errors)

    class Failing:
        async def search_repos(self, **_kwargs):
            raise pending.pop(0)

    with pytest.raises(GitHubAPIError) as raised:
        await generate_feed(test_db, Failing(), TODAY, now=NOW)
    assert raised.value.status_code == expected_status


@pytest.mark.asyncio
async def test_some_searches_failing_with_nothing_new_is_still_an_empty_feed(test_db):
    """有搜到的興趣、只是沒有新的可推：照舊回 0。只看「有沒有寫入」的話，某個興趣的條件 GitHub 永遠不收時每天都會報錯"""
    for term in ("rust", "tauri"):
        test_db.add(Interest(term=term, kind=InterestKind.TOPIC, weight=2))
    test_db.add(SeenRepo(github_id=1, full_name="a/one"))
    test_db.commit()
    github = _FailingSearch(GitHubAPIError("validation failed", status_code=422),
                            succeed_for={"rust": [_gh_item(1, "a/one", topics=["rust"])]})

    assert await generate_feed(test_db, github, TODAY, now=NOW) == 0
    assert github.calls == 2


@pytest.mark.asyncio
async def test_quota_after_a_failed_search_is_reported_as_quota(test_db):
    """前面的興趣出錯、接著配額用完、一筆都沒寫：說配額用完（等多久就好），不說前面那個 GitHub 出錯"""
    from services.github import GitHubRateLimitError

    for term in ("rust", "tauri"):
        test_db.add(Interest(term=term, kind=InterestKind.TOPIC, weight=2))
    test_db.commit()

    class FailThenRateLimited:
        def __init__(self):
            self.calls = 0

        async def search_repos(self, **kwargs):
            self.calls += 1
            if self.calls == 1:
                raise GitHubAPIError("server error", status_code=502)
            raise GitHubRateLimitError("quota exhausted")

    with pytest.raises(GitHubRateLimitError):
        await generate_feed(test_db, FailThenRateLimited(), TODAY, now=NOW)
    assert test_db.query(FeedItem).count() == 0


@pytest.mark.asyncio
async def test_some_searches_failing_still_writes_what_the_others_found(test_db):
    for term in ("rust", "tauri"):
        test_db.add(Interest(term=term, kind=InterestKind.TOPIC, weight=2))
    test_db.commit()
    github = _FailingSearch(GitHubAPIError("server error", status_code=502),
                            succeed_for={"rust": [_gh_item(1, "a/one", topics=["rust"])]})

    assert await generate_feed(test_db, github, TODAY, now=NOW) == 1


class TestCandidateWindowMustNotTruncate:
    """
    候選窗口不能大到讓單一興趣的結果被 PER_QUERY_RESULTS 截斷。

    實例：窗口是 60 天時，feed 從第八天起枯竭
    （20 / 20 / 20 / 19 / 16 / 7 / 4 筆，單調下降）。原因不是 GitHub 沒東西
    ——實測 7 個興趣在 60 天窗口內合計有 3033 個符合條件的 repo，候選池卻只
    累積 167 個 ≈ 7 興趣 × 前 30 名去重。

    每次查詢都取 `sort=stars desc` 的前 30 名，而星數排名一天之內幾乎不變，
    所以回來的是同一批、全部已 seen。窗口縮到 7 天之後每個興趣的總數都
    小於 30（實測 claude-code 22、ai-agents 26、mcp 9），第一頁就是全部。
    """

    def test_window_is_small_enough_that_page_one_is_the_whole_set(self):
        from services.feed_generator import CANDIDATE_WINDOW_DAYS, PER_QUERY_RESULTS

        # 只擋得住把窗口放大。實測各興趣在 7 天窗口下的供給量最高是 26 < 30（PER_QUERY_RESULTS）；
        # 14 天會跳到 105，遠超過上限，截斷與凍結都會出現。
        # 調小 PER_QUERY_RESULTS 這條不會紅，要自己重新確認供給量。
        assert CANDIDATE_WINDOW_DAYS <= 7, (
            f"窗口放大到 {CANDIDATE_WINDOW_DAYS} 天之前，先實測各興趣的供給量是否仍"
            f"小於 PER_QUERY_RESULTS={PER_QUERY_RESULTS}；超過就會有候選被藏在第二頁，"
            "而第一頁的排名穩定不變，feed 會再次枯竭"
        )

    @pytest.mark.asyncio
    async def test_query_asks_github_for_the_window(self, test_db):
        """窗口真的有進到送給 GitHub 的查詢字串裡——改了常數卻沒生效就白改了。"""
        from datetime import timedelta
        from services.feed_generator import CANDIDATE_WINDOW_DAYS

        test_db.add(Interest(term="ai", kind=InterestKind.TOPIC, weight=2))
        test_db.commit()
        gh = FakeGitHub({"ai": []})

        await generate_feed(test_db, gh, TODAY, now=NOW)

        expected = (NOW - timedelta(days=CANDIDATE_WINDOW_DAYS)).date().isoformat()
        assert gh.calls, "沒有對 GitHub 發出任何查詢"
        assert f"created:>{expected}" in gh.calls[0]["query"]


# ── 寫 0 筆的那一天：記下產生過，同一天、興趣與排除字詞沒變就不再把每個興趣搜一遍 ──

def _seed_nothing_new(db) -> FakeGitHub:
    """兩個興趣，搜到的都推薦過：產生會寫 0 筆"""
    db.add(Interest(term="rust", kind=InterestKind.TOPIC, weight=2))
    db.add(Interest(term="go", kind=InterestKind.TOPIC, weight=2))
    db.add(SeenRepo(github_id=1, full_name="a/one"))
    db.commit()
    return FakeGitHub({"rust": [_gh_item(1, "a/one", topics=["rust"])], "go": []})


@pytest.mark.asyncio
async def test_a_day_with_nothing_new_is_not_searched_again(test_db):
    """前端每次掛上探索頁、今天又是空的就會產生：不記的話每次都把每個興趣搜一遍、計入本機限流"""
    gh = _seed_nothing_new(test_db)

    assert await generate_feed(test_db, gh, TODAY, now=NOW) == 0
    assert is_feed_generated(test_db, TODAY)
    assert await generate_feed(test_db, gh, TODAY, now=NOW) == 0
    assert len(gh.calls) == 2  # 第一次兩個興趣各一次，第二次沒有


@pytest.mark.asyncio
async def test_the_next_day_is_generated_again(test_db):
    gh = _seed_nothing_new(test_db)
    await generate_feed(test_db, gh, TODAY, now=NOW)
    tomorrow = TODAY + timedelta(days=1)

    assert not is_feed_generated(test_db, tomorrow)
    await generate_feed(test_db, gh, tomorrow, now=NOW + timedelta(days=1))
    assert len(gh.calls) == 4


def _add_interest(db):
    db.add(Interest(term="zig", kind=InterestKind.TOPIC, weight=2))


def _remove_interest(db):
    db.delete(db.query(Interest).filter_by(term="go").one())


def _rename_interest(db):
    db.query(Interest).filter_by(term="go").one().term = "golang"


def _change_kind(db):
    db.query(Interest).filter_by(term="go").one().kind = InterestKind.LANGUAGE


def _change_weight(db):
    db.query(Interest).filter_by(term="go").one().weight = 3


def _add_exclusion(db):
    db.add(ExcludeTerm(term="zzz-not-a-default"))


def _remove_exclusion(db):
    db.delete(db.query(ExcludeTerm).first())


@pytest.mark.asyncio
@pytest.mark.parametrize("change", [
    _add_interest, _remove_interest, _rename_interest, _change_kind, _change_weight,
    _add_exclusion, _remove_exclusion,
], ids=lambda f: f.__name__.lstrip("_"))
async def test_changing_interests_or_exclusions_generates_again(test_db, change):
    """新增興趣、拿掉排除字詞可能就有新的可推；不分哪一種改動，改了就再產生一次"""
    gh = _seed_nothing_new(test_db)
    await generate_feed(test_db, gh, TODAY, now=NOW)
    searched = len(gh.calls)

    change(test_db)
    test_db.commit()

    assert not is_feed_generated(test_db, TODAY)
    await generate_feed(test_db, gh, TODAY, now=NOW)
    assert len(gh.calls) > searched
    assert is_feed_generated(test_db, TODAY)


@pytest.mark.asyncio
@pytest.mark.parametrize("error", [
    GitHubAPIError("server error", status_code=502),
    GitHubRateLimitError("quota exhausted"),
], ids=["every-search-failed", "quota-before-anything-written"])
async def test_a_failed_generation_is_tried_again(test_db, error):
    """拋出去的（每個興趣都沒搜到、配額用完一筆都沒寫）不算產生過：前端說原因，重試或下次進探索頁再產生"""
    test_db.add(Interest(term="rust", kind=InterestKind.TOPIC, weight=2))
    test_db.commit()
    github = _FailingSearch(error)

    for _ in range(2):
        with pytest.raises(type(error)):
            await generate_feed(test_db, github, TODAY, now=NOW)

    assert github.calls == 2
    assert not is_feed_generated(test_db, TODAY)


@pytest.mark.asyncio
async def test_a_condition_github_never_accepts_does_not_keep_the_day_open(test_db):
    """有興趣的條件被 GitHub 拒收（422）、其餘沒有新的：再搜也一樣，照樣記下產生過"""
    for term in ("rust", "tauri"):
        test_db.add(Interest(term=term, kind=InterestKind.TOPIC, weight=2))
    test_db.add(SeenRepo(github_id=1, full_name="a/one"))
    test_db.commit()
    github = _FailingSearch(GitHubAPIError("validation failed", status_code=422),
                            succeed_for={"rust": [_gh_item(1, "a/one", topics=["rust"])]})

    assert await generate_feed(test_db, github, TODAY, now=NOW) == 0
    assert await generate_feed(test_db, github, TODAY, now=NOW) == 0
    assert github.calls == 2


@pytest.mark.asyncio
@pytest.mark.parametrize("error", [
    GitHubAPIError("server error", status_code=502),
    httpx.ConnectError("connection refused"),
    GitHubAPIError("forbidden", status_code=403),
], ids=["5xx", "connect-error", "403"])
async def test_an_interest_that_could_not_be_searched_is_searched_again(test_db, error):
    """部分興趣沒搜成（例如喚醒後網路還在重連時補跑排程）、其餘沒有新的：不記，下次進探索頁再搜，恢復了就找得到。
    授權失效的見 test_a_rejected_token_partway_with_nothing_new_is_reported"""
    for term in ("rust", "tauri"):
        test_db.add(Interest(term=term, kind=InterestKind.TOPIC, weight=2))
    test_db.add(SeenRepo(github_id=1, full_name="a/one"))
    test_db.commit()
    flaky = _FailingSearch(error, succeed_for={"rust": [_gh_item(1, "a/one", topics=["rust"])]})

    assert await generate_feed(test_db, flaky, TODAY, now=NOW) == 0
    assert not is_feed_generated(test_db, TODAY)

    recovered = FakeGitHub({"tauri": [_gh_item(2, "b/two", topics=["tauri"])]})
    assert await generate_feed(test_db, recovered, TODAY, now=NOW) == 1


@pytest.mark.asyncio
async def test_not_recording_the_day_still_answers_and_generates_next_time(test_db, monkeypatch):
    """推薦已經寫進去了，記不下產生過不能讓這次失敗；下次照沒有記號時一樣再產生"""
    gh = _seed_nothing_new(test_db)

    def broken(*_args, **_kwargs):
        raise SQLAlchemyError("database is locked")

    with monkeypatch.context() as patched:
        patched.setattr("services.feed_generator.set_setting", broken)
        assert await generate_feed(test_db, gh, TODAY, now=NOW) == 0

    assert not is_feed_generated(test_db, TODAY)
    await generate_feed(test_db, gh, TODAY, now=NOW)
    assert len(gh.calls) == 4


@pytest.mark.parametrize("raw", ["not json", "null", "[]", '{"date": "2026-08-01"}'])
def test_an_unreadable_mark_counts_as_not_generated(test_db, raw):
    test_db.add(Interest(term="rust", kind=InterestKind.TOPIC, weight=2))
    test_db.commit()
    set_setting(AppSettingKey.FEED_GENERATED_FOR, raw, test_db)

    assert not is_feed_generated(test_db, TODAY)


@pytest.mark.asyncio
async def test_a_mark_without_an_outcome_means_generated(test_db):
    """資料庫裡已經存著的記號只有 date 與 inputs：那是產生過，不是被拒收"""
    gh = _seed_nothing_new(test_db)
    test_db.add(ExcludeTerm(term="awesome"))
    test_db.commit()
    raw = json.dumps({"date": TODAY.isoformat(), "inputs": feed_inputs_fingerprint(test_db)})
    set_setting(AppSettingKey.FEED_GENERATED_FOR, raw, test_db)

    assert is_feed_generated(test_db, TODAY)
    assert not is_feed_rejected(test_db, TODAY)
    assert await generate_feed(test_db, gh, TODAY, now=NOW) == 0
    assert gh.calls == []


# ── 每個興趣都被 GitHub 拒收的那一天：記下被拒收，同一天、興趣與排除字詞沒變就直接說被拒收，不再搜一遍 ──

def _rejected() -> GitHubAPIError:
    return GitHubAPIError("Validation Failed", status_code=422)


async def _generate_with_every_interest_rejected(db) -> _FailingSearch:
    """兩個興趣都被拒收的一次產生"""
    for term in ("rust", "go"):
        db.add(Interest(term=term, kind=InterestKind.TOPIC, weight=2))
    db.commit()
    github = _FailingSearch(_rejected())
    with pytest.raises(InterestsRejectedError):
        await generate_feed(db, github, TODAY, now=NOW)
    assert github.calls == 2
    return github


@pytest.mark.asyncio
async def test_a_day_with_every_interest_rejected_is_not_searched_again(test_db):
    """再搜一遍照樣被拒，只會多打 GitHub。記號跟產生過分得開：算成產生過的話，畫面會說今天沒有新的推薦"""
    github = await _generate_with_every_interest_rejected(test_db)

    assert is_feed_rejected(test_db, TODAY)
    assert not is_feed_generated(test_db, TODAY)
    with pytest.raises(InterestsRejectedError):
        await generate_feed(test_db, github, TODAY, now=NOW)
    assert github.calls == 2


@pytest.mark.asyncio
async def test_rejected_interests_are_searched_again_the_next_day(test_db):
    github = await _generate_with_every_interest_rejected(test_db)
    tomorrow = TODAY + timedelta(days=1)

    assert not is_feed_rejected(test_db, tomorrow)
    with pytest.raises(InterestsRejectedError):
        await generate_feed(test_db, github, tomorrow, now=NOW + timedelta(days=1))
    assert github.calls == 4


@pytest.mark.asyncio
@pytest.mark.parametrize("change", [_rename_interest, _add_exclusion], ids=lambda f: f.__name__.lstrip("_"))
async def test_changing_rejected_interests_or_exclusions_searches_again(test_db, change):
    """照說明到設定頁改了興趣：被拒收的記號跟著失效，搜得到就記成產生過"""
    await _generate_with_every_interest_rejected(test_db)

    change(test_db)
    test_db.commit()

    assert not is_feed_rejected(test_db, TODAY)
    accepted = FakeGitHub({})
    assert await generate_feed(test_db, accepted, TODAY, now=NOW) == 0
    assert len(accepted.calls) == 2
    assert is_feed_generated(test_db, TODAY)
    assert not is_feed_rejected(test_db, TODAY)


@pytest.mark.asyncio
@pytest.mark.parametrize("other", [
    GitHubAPIError("server error", status_code=502),
    httpx.ConnectError("connection refused"),
    GitHubAPIError("forbidden", status_code=403),
    GitHubAPIError("bad credentials", status_code=401),
    GitHubRateLimitError("quota exhausted"),
], ids=["5xx", "connect-error", "403", "401", "quota"])
async def test_a_rejection_mixed_with_another_failure_is_tried_again(test_db, other):
    """有一個興趣不是因為條件被拒才沒搜到：恢復之後可能就有結果，不記"""
    for term in ("rust", "go"):
        test_db.add(Interest(term=term, kind=InterestKind.TOPIC, weight=2))
    test_db.commit()

    with pytest.raises(type(other)) as raised:
        await generate_feed(test_db, _Scripted(_rejected(), other), TODAY, now=NOW)

    assert not isinstance(raised.value, InterestsRejectedError)
    assert not is_feed_rejected(test_db, TODAY)
    recovered = FakeGitHub({"go": [_gh_item(2, "b/two", topics=["go"])]})
    assert await generate_feed(test_db, recovered, TODAY, now=NOW) == 1


@pytest.mark.asyncio
async def test_not_recording_the_rejection_still_says_rejected_and_searches_next_time(test_db, monkeypatch, caplog):
    """記不下被拒收時照樣說到設定頁改興趣，不能變成資料庫錯誤；下次照沒有記號時一樣再搜"""
    def broken(*_args, **_kwargs):
        raise SQLAlchemyError("database is locked")

    with monkeypatch.context() as patched:
        patched.setattr("services.feed_generator.set_setting", broken)
        github = await _generate_with_every_interest_rejected(test_db)

    assert any("沒記下" in r.getMessage() for r in caplog.records)
    assert not is_feed_rejected(test_db, TODAY)
    with pytest.raises(InterestsRejectedError):
        await generate_feed(test_db, github, TODAY, now=NOW)
    assert github.calls == 4


class _CutShortSearch(FakeGitHub):
    """GitHub 搜尋超過它的時間上限：照樣回 200，只給逾時前找到的，incomplete_results 是 true"""

    def __init__(self, items_by_term: dict[str, list[dict]], cut_short: set[str]):
        super().__init__(items_by_term)
        self.cut_short = cut_short

    async def search_repos(self, **kwargs):
        result = await super().search_repos(**kwargs)
        term = kwargs.get("topic") or kwargs.get("language") or kwargs.get("query", "").split()[0]
        return {**result, "incomplete_results": term in self.cut_short}


@pytest.mark.asyncio
@pytest.mark.parametrize("cut_term", ["rust", "tauri"], ids=["first-searched", "last-searched"])
async def test_a_search_github_cut_short_is_searched_again(test_db, cut_term):
    """GitHub 那端逾時只回了一部分：沒有例外，但其餘的可能還在，不記，下次進探索頁再搜。
    先搜的、後搜的被截斷都要算：後面完整的那次不能蓋掉前面的"""
    for term in ("rust", "tauri"):
        test_db.add(Interest(term=term, kind=InterestKind.TOPIC, weight=2))
    test_db.add(SeenRepo(github_id=1, full_name="a/one"))
    test_db.commit()
    rust_items = [_gh_item(1, "a/one", topics=["rust"])]
    cut = _CutShortSearch({"rust": rust_items, "tauri": []}, cut_short={cut_term})

    assert await generate_feed(test_db, cut, TODAY, now=NOW) == 0
    assert not is_feed_generated(test_db, TODAY)

    whole = _CutShortSearch({"rust": rust_items, "tauri": [_gh_item(2, "b/two", topics=["tauri"])]}, cut_short=set())
    assert await generate_feed(test_db, whole, TODAY, now=NOW) == 1
    assert is_feed_generated(test_db, TODAY)
