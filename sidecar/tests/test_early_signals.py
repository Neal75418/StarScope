"""
早期訊號端點的測試。
"""

from datetime import datetime, timedelta, timezone

import pytest

from db.models import EarlySignal
from utils.time import utc_now


class TestEarlySignalsEndpoints:
    """/api/early-signals 端點的測試。"""

    def test_list_signals_empty(self, client):
        """沒有訊號時列出空清單。"""
        response = client.get("/api/early-signals")
        assert response.status_code == 200
        data = response.json()
        assert data["success"] is True
        assert data["data"]["signals"] == []
        assert data["data"]["total"] == 0

    def test_list_signals_with_filters(self, client, test_db, mock_repo):
        """類型與嚴重度各自單獨帶、或一起帶，都只回符合的。"""
        signal_match = EarlySignal(
            repo_id=mock_repo.id,
            signal_type="rising_star",
            severity="high",
            description="Matching signal",
            velocity_value=50.0,
            star_count=1000,
            percentile_rank=85.0,
            baseline_value=36.0,
            context_title="HN title",
            detected_at=utc_now(),
        )
        # 其他三筆：只合類型、只合嚴重度、兩個都不合
        others = [
            EarlySignal(repo_id=mock_repo.id, signal_type=signal_type, severity=severity, description=description,
                        detected_at=utc_now())
            for signal_type, severity, description in (
                ("rising_star", "medium", "Type only"), ("breakout", "high", "Severity only"),
                ("breakout", "medium", "Neither"),
            )
        ]
        test_db.add_all([signal_match, *others])
        test_db.commit()

        def listed(query: str) -> set[str]:
            signals = client.get(f"/api/early-signals?{query}").json()["data"]["signals"]
            return {s["description"] for s in signals}

        assert listed("signal_type=rising_star") == {"Matching signal", "Type only"}
        assert listed("severity=high") == {"Matching signal", "Severity only"}

        # 篩 rising_star + high，只回符合的那一筆
        response = client.get("/api/early-signals?signal_type=rising_star&severity=high")
        assert response.status_code == 200
        data = response.json()
        assert data["success"] is True
        assert data["data"]["total"] == 1
        assert data["data"]["signals"][0]["signal_type"] == "rising_star"
        assert data["data"]["signals"][0]["severity"] == "high"
        # 前端依這兩個欄位用模板渲染文案，少了就靜默退回英文 description
        assert data["data"]["signals"][0]["baseline_value"] == 36.0
        assert data["data"]["signals"][0]["context_title"] == "HN title"

    def test_get_signal_summary(self, client):
        """資料庫是空的時，訊號摘要回傳正確的值。"""
        response = client.get("/api/early-signals/summary")
        assert response.status_code == 200
        data = response.json()
        assert data["success"] is True
        summary = data["data"]
        assert summary["total_active"] == 0
        assert summary["by_type"] == {}
        assert summary["by_severity"] == {}
        assert summary["repos_with_signals"] == 0

    def test_get_repo_signals_not_found(self, client):
        """取不存在的 repo 的訊號回 404。"""
        response = client.get("/api/early-signals/repo/99999")
        assert response.status_code == 404

    def test_acknowledge_signal_not_found(self, client):
        """確認不存在的訊號回 404。"""
        response = client.post("/api/early-signals/99999/acknowledge",
                               params={"detected_at": "2026-12-01T00:00:00+00:00"})
        assert response.status_code == 404



class TestArchivedReposAreExcluded:
    """取消追蹤＝封存（unstarred_at 不為 null），而封存前偵測到的訊號還會活 3–7 天。

    EarlySignal 的查詢若不 join Repo，soft_delete 的封存條件只會套在 joinedload 的
    ON 子句上：訊號照樣被撈出來、repo 卻是 None——清單直接 500，摘要多算。
    """

    @staticmethod
    def _seed(test_db):
        from datetime import timedelta
        from db.models import Repo

        live = Repo(owner="o", name="live", full_name="o/live", url="https://github.com/o/live")
        gone = Repo(owner="o", name="gone", full_name="o/gone", url="https://github.com/o/gone",
                    unstarred_at=utc_now())
        test_db.add_all([live, gone])
        test_db.flush()
        for repo in (live, gone):
            test_db.add(EarlySignal(
                repo_id=repo.id, signal_type="sudden_spike", severity="low", description="d",
                detected_at=utc_now(), expires_at=utc_now() + timedelta(days=3), acknowledged=False,
            ))
        test_db.commit()
        return live, gone

    def test_list_skips_signals_of_archived_repos(self, client, test_db):
        live, _ = self._seed(test_db)

        response = client.get("/api/early-signals/?limit=10")

        assert response.status_code == 200
        assert [s["repo_id"] for s in response.json()["data"]["signals"]] == [live.id]

    def test_summary_does_not_count_archived_repos(self, client, test_db):
        self._seed(test_db)

        data = client.get("/api/early-signals/summary").json()["data"]

        assert data["repos_with_signals"] == 1
        assert data["total_active"] == 1

    def test_batch_skips_archived_repos(self, client, test_db):
        # 批次請求在途時剛好取消追蹤：請求裡仍帶著那個 repo 的 id
        live, gone = self._seed(test_db)

        response = client.post("/api/early-signals/batch", json={"repo_ids": [live.id, gone.id]})

        assert response.status_code == 200
        results = response.json()["data"]["results"]
        assert results[str(live.id)]["total"] == 1
        # 每個請求的 id 都有一筆結果（空的也回），封存的那個要是空的
        assert results[str(gone.id)] == {"signals": [], "total": 0}


class TestAcknowledgingTheSignalThatWasListed:
    """訊號的 id 會重用：永久刪除封存的 repo 或重設資料之後，還沒重讀的儀表板按確認，可能確認到拿了同一個 id 的新訊號。
    帶著清單上看到的偵測時間（原字串），對不上就當成看到的那則已經不在（同已觸發警報的確認）"""

    @staticmethod
    def _signal(test_db, repo_id: int, *, signal_id: int | None = None, detected_at=None) -> EarlySignal:
        from datetime import timedelta

        signal = EarlySignal(
            repo_id=repo_id, signal_type="sudden_spike", severity="low", description="d",
            detected_at=detected_at or utc_now(), expires_at=utc_now() + timedelta(days=3), acknowledged=False,
        )
        if signal_id is not None:
            signal.id = signal_id
        test_db.add(signal)
        test_db.commit()
        return signal

    @staticmethod
    def _listed(client) -> dict:
        signals: list[dict] = client.get("/api/early-signals/?limit=10").json()["data"]["signals"]
        assert len(signals) == 1
        return signals[0]

    def test_the_listed_signal_is_acknowledged(self, client, test_db, mock_repo):
        self._signal(test_db, mock_repo.id)
        listed = self._listed(client)

        response = client.post(f"/api/early-signals/{listed['id']}/acknowledge",
                               params={"detected_at": listed["detected_at"]})

        assert response.status_code == 200
        test_db.expire_all()
        assert test_db.get(EarlySignal, listed["id"]).acknowledged

    @pytest.mark.parametrize("rewrite", [
        lambda listed: listed.replace("+00:00", "Z"),
        # 同一個時間點換成台灣時間寫（+08:00）
        lambda listed: datetime.fromisoformat(listed).astimezone(timezone(timedelta(hours=8))).isoformat(),
    ], ids=["z", "plus_eight"])
    def test_the_same_moment_written_another_way_is_the_listed_signal(self, client, test_db, mock_repo, rewrite):
        """比的是時間點，不是字串"""
        self._signal(test_db, mock_repo.id)
        listed = self._listed(client)
        assert listed["detected_at"].endswith("+00:00")

        response = client.post(f"/api/early-signals/{listed['id']}/acknowledge",
                               params={"detected_at": rewrite(listed["detected_at"])})

        assert response.status_code == 200
        test_db.expire_all()
        assert test_db.get(EarlySignal, listed["id"]).acknowledged

    def test_a_new_signal_that_got_the_same_id_is_left_alone(self, client, test_db, mock_repo):
        from datetime import timedelta

        old = self._signal(test_db, mock_repo.id)
        listed = self._listed(client)
        test_db.delete(old)
        test_db.commit()
        self._signal(test_db, mock_repo.id, signal_id=listed["id"], detected_at=utc_now() + timedelta(seconds=1))

        response = client.post(f"/api/early-signals/{listed['id']}/acknowledge",
                               params={"detected_at": listed["detected_at"]})

        assert response.status_code == 404
        test_db.expire_all()
        assert not test_db.get(EarlySignal, listed["id"]).acknowledged

    def test_without_the_listed_time_nothing_is_acknowledged(self, client, test_db, mock_repo):
        signal = self._signal(test_db, mock_repo.id)

        response = client.post(f"/api/early-signals/{signal.id}/acknowledge")

        assert response.status_code == 422
        test_db.expire_all()
        assert not test_db.get(EarlySignal, signal.id).acknowledged
