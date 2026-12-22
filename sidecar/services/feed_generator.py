"""
For You feed 產生管線。

每日流程：讀興趣 → 每個興趣打一次 GitHub search →
去重/黑名單/seen/watchlist 過濾 → 評分排序 → 多樣性上限 → 寫 feed_items + seen_repos。
"""
import hashlib
import json
import re
import logging
import math
from datetime import date, datetime, timedelta
from typing import Literal, TypeGuard

from sqlalchemy.exc import IntegrityError, SQLAlchemyError
from sqlalchemy.orm import Session

from db.soft_delete import include_archived
from db.models import (
    AppSettingKey, Interest, InterestKind, ExcludeTerm, FeedCandidate, FeedItem, SeenRepo, Repo,
)
from services.feed_defaults import ensure_default_exclude_terms
from services.github import GitHubAPIError, GitHubRateLimitError, github_rejection_code
from services.feed_scoring import score_candidate
from services.settings import get_setting, set_setting
from utils.errors import describe_failure
from utils.time import utc_now

logger = logging.getLogger(__name__)

FEED_SIZE = 20
MAX_PER_TERM = math.ceil(FEED_SIZE / 3)  # 同一 term 來源的多樣性上限（=7）

# 只搜此天數內建立的 repo。
#
# 設成 60 的話 feed 在第八天就枯竭：實測每天 20 / 20 / 20 / 19 /
# 16 / 7 / 4 筆，單調下降。原因不是 GitHub 沒東西——當時 7 個興趣在 60 天窗口
# 內合計有 3033 個符合條件的 repo，而候選池從頭到尾只累積 167 個。
#
# 真正的瓶頸是「每個興趣只取 sort=stars desc 的前 PER_QUERY_RESULTS 名」：
# 星數排名一天之內幾乎不變，所以每次查詢回來的是同一批，全部已 seen 而被濾掉。
#
# 7 天同時解掉兩件事：
#   1. **不再被截斷**——實測 7 天窗口下每個興趣的總數都 < PER_QUERY_RESULTS
#      （claude-code 22、ai-agents 26、mcp 9），第一頁就是全部，沒有候選被藏起來。
#      14 天就會回到 87 / 105 / 51，截斷與凍結一起回來。
#   2. **抓取端與評分端同向**——score_candidate 的 momentum 是
#      log1p(stars / age_days)，偏好年輕的 repo；而 sort=stars desc 偏好星數總量高的
#      （通常也就是比較老的）。窗口只有 7 天時每個候選的 age_days 都很小，
#      抓回來的正好是評分器想要的那一層。
#
# ⚠️ 調大這個值之前先確認供給量仍 < PER_QUERY_RESULTS，否則截斷與凍結會一起回來。
#    test_feed_generator 有一條測試擋住調大（超過 7 就紅）；調小 PER_QUERY_RESULTS 沒有測試擋。
#
# 註：GitHub 的 search API **不支援 sort=created**（無效值會被靜默忽略、
#    退回 best match，實測 sort=created / sort=stars / 無 sort 回傳完全相同），
#    所以「改用建立時間排序」不是可行的替代方案。
CANDIDATE_WINDOW_DAYS = 7
MIN_STARS = 20               # 過濾雜訊下限
PER_QUERY_RESULTS = 30


def collect_watchlist_keys(db: Session) -> tuple[set[int], set[str]]:
    """建立 feed 候選的排除集。

    必須含封存的 repo：使用者刻意取消 star 的東西不該重新被推薦，而 SeenRepo
    擋不住當初從 star 匯入、未經 feed 的那些——它們沒有 SeenRepo 記錄。
    """
    rows = include_archived(db.query(Repo)).all()
    return ({r.github_id for r in rows if r.github_id},
            {r.full_name.lower() for r in rows})


def _parse_dt(value: str | None) -> datetime | None:
    if not value:
        return None
    return datetime.strptime(value, "%Y-%m-%dT%H:%M:%SZ")


def _normalize_words(text: str) -> str:
    """把分隔符（含底線）換成單一空白，讓黑名單詞與比對目標用同一套切分規則。"""
    return re.sub(r"[\W_]+", " ", text, flags=re.UNICODE).strip()


def normalize_exclude_term(term: str) -> str:
    """把黑名單詞正規化成比對用的形式（小寫、分隔符收斂為空白）。"""
    return _normalize_words(term.lower())


def is_usable_exclude_term(term: str) -> bool:
    """這個黑名單詞正規化後是否還有比對能力。

    「至少 2 字元」的門檻是入口驗證（routers/interests.py）與比對層
    （compile_exclusions）共用的單一來源——分成兩份各自維護時，改一邊會讓
    另一邊靜默失準：入口放行、比對層卻默默忽略。
    """
    return len(normalize_exclude_term(term)) >= 2


def compile_exclusions(exclude: set[str]) -> list[re.Pattern[str]]:
    """把黑名單詞預先編成 regex（每輪 feed 只做一次，不要在每個候選上重編）。

    規約（改動前先看 test_exclude_matching_rules）：

    - 前後都要是詞界：`ai` 既不吃 tailwind**css** 也不吃 **ai**rbnb，
      只有整個詞是 ai 才擋。裸子字串與「前綴比對」都試過，兩者都會誤殺
    - 允許複數字尾，且**只涵蓋 s / es / y→ies**：否則 `interview` 擋不掉
      coding-interviews、`library` 擋不掉 python-libraries。代價是不含分隔符的
      複合字（awesomelist、tutorialspoint）擋不到——那是不做前綴比對的必然取捨
    - 兩側用同一套正規化：否則 `machine-learning`、`node.js` 這種含分隔符的詞
      永遠對不上，變成靜默 no-op
    - 正規化後**短於 2 字元的詞一律丟棄**：`c++`、`c#` 都會塌成 `c`，留著會擋掉
      awesome-c、c-sharp 這類無關專案。純標點的詞（`++`）同樣被丟棄
    """
    patterns = []
    for term in exclude:
        norm = normalize_exclude_term(term)
        if not is_usable_exclude_term(term):
            logger.warning(f"[Feed] 黑名單詞 {term!r} 正規化後過短（{norm!r}），已忽略")
            continue
        # y → ies（library/libraries）需要單獨處理，不能只靠 (?:e?s)?
        stem = (rf"{re.escape(norm[:-1])}(?:y|ys|ies)" if norm.endswith("y")
                else rf"{re.escape(norm)}(?:e?s)?")
        patterns.append(re.compile(rf"(?<!\w){stem}(?!\w)"))
    return patterns


def _is_excluded(item: dict, patterns: list[re.Pattern[str]]) -> bool:
    haystacks = [item["full_name"].lower(), *[t.lower() for t in item.get("topics", [])]]
    # 正規化放外層：放進 any() 的內層子句會變成每個 pattern 都重算一次
    return any(p.search(norm) for norm in map(_normalize_words, haystacks) for p in patterns)


class InterestsRejectedError(GitHubAPIError):
    """每個興趣都沒搜到，而且全是 GitHub 不收的條件（搜尋回 422，例如關鍵字興趣寫了 user: 不存在的帳號）。
    重試永遠不會好，要到設定頁改興趣。main.py 轉成 400＋code（4xx 前端不自動重試）；
    繼承 GitHubAPIError：排程把它當成 GitHub 那端的失敗記下，不當成未預期的錯誤"""

    def __init__(self) -> None:
        super().__init__("GitHub rejected every interest as a search query", status_code=422)


def _is_query_rejected(error: Exception) -> bool:
    """GitHub 不收這個興趣的搜尋條件（422）：當成同一個條件再搜也一樣。GitHub 文件說打得太密（spammed）也回 422，
    那種過一會可能就好，但 GitHubAPIError 沒帶回應內容、這裡分不出來：每個興趣都碰到時，那一天會一直說要改興趣，
    改了興趣或隔天才再搜"""
    return isinstance(error, GitHubAPIError) and error.status_code == 422


def _is_token_rejected(error: Exception) -> TypeGuard[GitHubAPIError]:
    """GitHub 不接受這個 token（401，授權失效）：每個興趣帶的都是它，搜下一個也一樣"""
    return isinstance(error, GitHubAPIError) and error.status_code == 401


def _explain_unsearched(errors: list[Exception]) -> Exception:
    """每個興趣都沒搜到時，挑最說得出怎麼處理的那個錯誤：授權失效不管排在哪裡都最優先（要到設定頁重新連結；
    被拒絕的說明是過一分鐘再試，token 不行時再試也一樣）；其次是被拒絕（要使用者處理）；再其次是 GitHub 出錯、
    連不上這類暫時的（再試可能就好）；全部都是條件被拒才說要改興趣"""
    for error in errors:
        if _is_token_rejected(error):
            return error
    for error in errors:
        if isinstance(error, GitHubAPIError) and github_rejection_code(error) is not None:
            return error
    for error in errors:
        if not _is_query_rejected(error):
            return error
    rejected = InterestsRejectedError()
    rejected.__cause__ = errors[-1]
    return rejected


async def _fetch_candidates(
    github, interests: list[Interest], created_after: str,
) -> tuple[dict[int, dict], bool, GitHubAPIError | None, Exception | None, bool]:
    """每個興趣打一次 search，以 github_id 去重合併。

    Returns:
        ``(merged, quota_tripped, token_rejected, unsearched_error, incomplete)``。``quota_tripped`` 為 True 表示
        fan-out 是被 GitHub 配額中止的——呼叫端必須據此決定要不要讓錯誤浮出去，否則前端會把「配額用盡」說成
        今天沒有新的推薦。``token_rejected`` 是 fan-out 因為 GitHub 不接受 token（401）而中止時的那個錯誤，
        沒有就是 None，理由同上。``unsearched_error`` 是每個興趣都因為配額以外的原因沒搜到時要拋出的錯誤
        （見 _explain_unsearched；有任何一個搜到就是 None），理由同上。``incomplete`` 是有興趣沒搜完、
        而且再搜可能就有結果（配額中止、GitHub 出錯、連不上、授權失效、GitHub 搜尋逾時只回了一部分）；
        條件被 GitHub 拒收的再搜也一樣，不算
    """
    merged: dict[int, dict] = {}
    searched_any = False
    cut_short = False
    errors: list[Exception] = []
    token_rejected: GitHubAPIError | None = None
    for interest in interests:
        base_q = f"created:>{created_after}"
        kwargs: dict = {
            "query": base_q, "min_stars": MIN_STARS,
            "sort": "stars", "order": "desc",
            "page": 1, "per_page": PER_QUERY_RESULTS, "hide_archived": True,
        }
        if interest.kind == InterestKind.TOPIC:
            kwargs["topic"] = interest.term
        elif interest.kind == InterestKind.LANGUAGE:
            kwargs["language"] = interest.term
        else:  # keyword
            kwargs["query"] = f"{interest.term} {base_q}"
        try:
            result = await github.search_repos(**kwargs)
        except GitHubRateLimitError:
            # 配額耗盡時繼續打剩下的興趣只會更快燒光配額，所以中止 fan-out；
            # 但**保留已經取得的候選**而非整輪丟棄——寫得出幾筆，當日的 existing>0
            # 短路才會成立，否則前端每次重新掛載又會從第一個興趣重跑一整輪。
            logger.warning(
                f"[Feed] GitHub 配額耗盡，於興趣 {interest.term!r} 中止；"
                f"保留已取得的 {len(merged)} 個候選")
            return merged, True, None, None, True
        except Exception as e:  # 單一查詢失敗不拖垮整批
            logger.warning(f"[Feed] 興趣 {interest.term} 搜尋失敗: {describe_failure(e)}")
            errors.append(e)
            if _is_token_rejected(e):
                # 剩下的興趣帶的是同一個 token，一樣被拒。不再送出：GitHub 短時間內收到多次無效的憑證時，會暫時擋下
                # 這個帳號的所有驗證（連有效的 token 也被拒）。同配額中止：保留已取得的候選
                logger.warning(
                    f"[Feed] GitHub 不接受 token，於興趣 {interest.term!r} 中止；保留已取得的 {len(merged)} 個候選")
                token_rejected = e
                break
            continue
        searched_any = True
        # GitHub 搜尋超過它的時間上限時照樣回 200，只給逾時前找到的，incomplete_results 是 true
        cut_short = cut_short or bool(result.get("incomplete_results"))
        for item in result.get("items", []):
            merged.setdefault(item["id"], item)
    unsearched_error = None if searched_any or not errors else _explain_unsearched(errors)
    incomplete = cut_short or any(not _is_query_rejected(e) for e in errors)
    return merged, False, token_rejected, unsearched_error, incomplete


def _upsert_candidate(db: Session, item: dict) -> FeedCandidate:
    cand = db.query(FeedCandidate).filter(
        FeedCandidate.github_id == item["id"]).first()
    if cand is None:
        cand = FeedCandidate(github_id=item["id"])
        db.add(cand)
    cand.full_name = item["full_name"]
    cand.owner = item["owner"]["login"]
    cand.name = item["name"]
    cand.description = (item.get("description") or "")[:2048] or None
    cand.language = item.get("language")
    cand.topics = json.dumps(item.get("topics", []))
    cand.stars = item.get("stargazers_count", 0)
    cand.forks = item.get("forks_count", 0)
    cand.url = item["html_url"]
    cand.owner_avatar_url = item["owner"].get("avatar_url")
    cand.repo_created_at = _parse_dt(item.get("created_at"))
    cand.repo_pushed_at = _parse_dt(item.get("pushed_at"))
    return cand


def feed_inputs_fingerprint(db: Session) -> str:
    """興趣（種類、字詞、權重）與排除字詞的指紋。每日推薦的記號帶著它：之後新增、刪除或改了任何一個就對不上"""
    interests = sorted((i.kind, i.term, i.weight) for i in db.query(Interest).all())
    excludes = sorted(e.term for e in db.query(ExcludeTerm).all())
    raw = json.dumps({"interests": interests, "excludes": excludes}, ensure_ascii=False)
    return hashlib.sha256(raw.encode()).hexdigest()


# 用一組興趣與排除字詞做完一天的推薦之後的結果：產生過（一筆都沒寫也算），或每個興趣都被 GitHub 拒收
_Outcome = Literal["generated", "rejected"]


def _outcome_with(db: Session, feed_date: date, inputs: str) -> _Outcome | None:
    """這一天用這組興趣與排除字詞做完的結果。還沒做完、換了日、改過興趣或排除字詞的都是 None"""
    raw = get_setting(AppSettingKey.FEED_GENERATED_FOR, db)
    if not raw:
        return None
    try:
        mark = json.loads(raw)
    except ValueError:
        return None
    if not isinstance(mark, dict) or mark.get("date") != feed_date.isoformat() or mark.get("inputs") != inputs:
        return None
    # 被拒收的才帶 rejected：只有 date 與 inputs 的是產生過
    return "rejected" if mark.get("rejected") is True else "generated"


def is_feed_generated(db: Session, feed_date: date) -> bool:
    """這一天已經用目前的興趣與排除字詞產生過（做完了，一筆都沒寫也算）。前端靠它決定空的推薦要不要再產生"""
    return _outcome_with(db, feed_date, feed_inputs_fingerprint(db)) == "generated"


def is_feed_rejected(db: Session, feed_date: date) -> bool:
    """這一天用目前的興趣與排除字詞搜過，每個興趣都被 GitHub 拒收（見 InterestsRejectedError）。前端靠它直接說到設定頁
    改興趣、不再產生；跟產生過分開，說成產生過的話畫面會說今天沒有新的推薦"""
    return _outcome_with(db, feed_date, feed_inputs_fingerprint(db)) == "rejected"


def _record_outcome(db: Session, feed_date: date, inputs: str, outcome: _Outcome) -> None:
    mark: dict[str, str | bool] = {"date": feed_date.isoformat(), "inputs": inputs}
    if outcome == "rejected":
        mark["rejected"] = True
    try:
        set_setting(AppSettingKey.FEED_GENERATED_FOR, json.dumps(mark), db)
    except SQLAlchemyError:
        # 這次的結果不受影響（推薦已經寫進去了，或照樣說興趣都被拒收）：沒記到的話，今天是空的時下次進探索頁會再搜一遍
        logger.warning(f"[Feed] {feed_date} 做完但沒記下結果（{outcome}），今天的推薦是空的時會再搜一遍")


async def generate_feed(db: Session, github, feed_date: date,
                        now: datetime | None = None) -> int:
    """產生指定日期的 feed。當日已存在則回傳既有數量（不重打 API）。

    做完、每個興趣都搜過（條件被 GitHub 拒收的除外，再搜也一樣）就記下這一天與當時的興趣、排除字詞：
    寫入 0 筆（搜到的都推薦過、已追蹤或被排除）時，之後同一天、興趣與排除字詞沒變就直接回 0，不再把每個興趣搜一遍
    （只用「當日已有 FeedItem」短路的話，前端每次掛上探索頁都會再產生一次）。有興趣沒搜完、再搜可能就有結果
    （見 _fetch_candidates 的 incomplete）時不記：今天是空的話，下次進探索頁再搜

    每個興趣都被 GitHub 拒收（InterestsRejectedError）也照同樣的規則記下，另外標成被拒收：之後同一天、興趣與排除字詞
    沒變就直接再拋一次，不再搜
    """
    existing = db.query(FeedItem).filter(FeedItem.feed_date == feed_date).count()
    if existing > 0:
        return existing

    now = now or utc_now()
    interests = db.query(Interest).all()
    if not interests:
        return 0

    ensure_default_exclude_terms(db)
    # 補完預設排除字詞之後才算：GET /feed 算的時候它們已經在了
    inputs = feed_inputs_fingerprint(db)
    outcome = _outcome_with(db, feed_date, inputs)
    if outcome is not None:
        if outcome == "rejected":
            raise InterestsRejectedError()
        return 0
    exclude_patterns = compile_exclusions({e.term.lower() for e in db.query(ExcludeTerm).all()})
    seen_ids = {s.github_id for s in db.query(SeenRepo).all()}
    watchlist_ids, watchlist_names = collect_watchlist_keys(db)

    created_after = (now - timedelta(days=CANDIDATE_WINDOW_DAYS)).date().isoformat()
    merged, quota_tripped, token_rejected, unsearched_error, incomplete = await _fetch_candidates(
        github, interests, created_after)
    if unsearched_error is not None:
        # 一個興趣都沒搜到（授權失效、GitHub 出錯、連不上、條件都被拒）：回 0 的話前端會說今天沒有新的推薦，
        # 真正的原因在 GitHub 那端。拋出去由 main.py 的 handler 回應（授權失效、被拒絕、條件都被拒帶 code）。
        # 只有部分沒搜到時照常往下：某個興趣的條件 GitHub 永遠不收時，每天都報錯會誤導。
        # 只有條件全部被拒才記：混了其他原因的，_explain_unsearched 會挑那個原因，恢復之後可能就搜得到
        if isinstance(unsearched_error, InterestsRejectedError):
            _record_outcome(db, feed_date, inputs, "rejected")
        raise unsearched_error

    scored: list[tuple[float, dict, list[str]]] = []
    for item in merged.values():
        if item["id"] in seen_ids or item["id"] in watchlist_ids:
            continue
        if item["full_name"].lower() in watchlist_names:
            continue
        if _is_excluded(item, exclude_patterns):
            continue
        breakdown = score_candidate(
            topics=item.get("topics", []),
            language=item.get("language"),
            name=item["name"],
            description=item.get("description"),
            stars=item.get("stargazers_count", 0),
            created_at=_parse_dt(item.get("created_at")),
            pushed_at=_parse_dt(item.get("pushed_at")),
            interests=interests,
            now=now,
        )
        if breakdown.score <= 0:
            continue
        scored.append((breakdown.score, item, breakdown.matched_terms))

    scored.sort(key=lambda t: t[0], reverse=True)

    # 多樣性上限：以首個命中 term 為該項目的來源分組
    per_term_count: dict[str, int] = {}
    written = 0
    # try 必須涵蓋「整個寫入迴圈」而不只是 db.commit()：迴圈內的 db.flush()
    # 會把上一輪 pending 的 FeedItem/SeenRepo INSERT 送進 DB，競態下的
    # IntegrityError 多數是在那裡爆的，只包 commit 等於只保護到最後一筆。
    try:
        for score, item, matched in scored:
            if written >= FEED_SIZE:
                break
            primary = matched[0] if matched else "unknown"
            if per_term_count.get(primary, 0) >= MAX_PER_TERM:
                continue
            cand = _upsert_candidate(db, item)
            db.flush()  # 取得 cand.id
            age_days = None
            if cand.repo_created_at:
                age_days = int((now - cand.repo_created_at).total_seconds() // 86400)
            reason = {
                "matched": matched,
                "stars": cand.stars,
                "age_days": age_days,
                "pushed_at": item.get("pushed_at"),
            }
            db.add(FeedItem(candidate_id=cand.id, feed_date=feed_date,
                            score=score, reason_json=json.dumps(reason)))
            db.add(SeenRepo(github_id=cand.github_id, full_name=cand.full_name,
                            last_shown_at=now))
            per_term_count[primary] = per_term_count.get(primary, 0) + 1
            written += 1

        db.commit()
    except IntegrityError:
        # cron 與 API on-demand 同時觸發時，count==0 檢查與寫入之間的 await
        # 讓兩個 writer 都通過了「當日無 feed」的檢查；先 commit 的一方會成功，
        # 後 commit 的一方在此撞 uq_feed_items_candidate_date 或
        # seen_repos.github_id unique constraint。視為「別人已產生」，
        # rollback 後回傳既有數量，不讓使用者看到 500。
        db.rollback()
        existing_after_race = db.query(FeedItem).filter(
            FeedItem.feed_date == feed_date).count()
        logger.warning(
            f"[Feed] {feed_date} 併發寫入衝突，已由其他 writer 產生 "
            f"{existing_after_race} 條，捨棄本次結果"
        )
        return existing_after_race

    if quota_tripped and written == 0:
        # 一筆都沒寫入時必須讓錯誤浮出去：回 200 {generated: 0} 會讓前端
        # 說今天沒有新的推薦——真因是配額用盡。
        # 有寫入時則不拋（保留部分結果，當日 existing>0 短路才會成立）。
        raise GitHubRateLimitError(
            "GitHub API rate limit exceeded during feed generation")
    if token_rejected is not None and written == 0:
        # 搜到一部分之後 GitHub 不接受 token、一筆都沒寫入：同配額，說授權失效，不說今天沒有新的推薦
        raise token_rejected

    if quota_tripped:
        logger.warning(
            f"[Feed] {feed_date} 因配額中止，僅產生 {written} 條（部分結果已保留）")
    if not incomplete:
        _record_outcome(db, feed_date, inputs, "generated")
    logger.info(f"[Feed] {feed_date} 產生 {written} 條（候選 {len(merged)}）")
    return written
