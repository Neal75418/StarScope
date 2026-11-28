"""
Tests for alerts endpoints.
"""

from datetime import datetime, timedelta, timezone

import pytest

from constants import SignalType
from db.models import AlertRule, TriggeredAlert
from utils.time import utc_now


def _create_rule(test_db, mock_repo=None, **overrides):
    """Helper to create an AlertRule in the database."""
    defaults = {
        "name": "Test Rule",
        "description": "A test alert rule",
        "repo_id": mock_repo.id if mock_repo else None,
        "signal_type": SignalType.STARS_DELTA_7D,
        "operator": ">",
        "threshold": 100.0,
        "enabled": True,
    }
    defaults.update(overrides)
    rule = AlertRule(**defaults)
    test_db.add(rule)
    test_db.commit()
    test_db.refresh(rule)
    return rule


def _create_triggered_alert(test_db, rule, repo):
    """Helper to create a TriggeredAlert in the database."""
    alert = TriggeredAlert(
        rule_id=rule.id,
        repo_id=repo.id,
        signal_value=150.0,
        triggered_at=utc_now(),
        acknowledged=False,
    )
    test_db.add(alert)
    test_db.commit()
    test_db.refresh(alert)
    return alert


class TestSignalTypes:
    """Test cases for GET /api/alerts/signal-types."""

    def test_list_signal_types(self, client):
        """Endpoint must list exactly the types create/update accepts (ValidSignalType)."""
        from typing import get_args

        from routers.alerts import ValidSignalType

        response = client.get("/api/alerts/signal-types")
        assert response.status_code == 200
        resp = response.json()
        assert resp["success"] is True
        data = resp["data"]
        assert isinstance(data, list)

        # 與 ValidSignalType 集合完全相等 — 清單漂移（多列或漏列）都要炸
        type_values = {item["type"] for item in data}
        assert type_values == set(get_args(ValidSignalType))

        # Verify each item has required fields
        for item in data:
            assert "type" in item
            assert "name" in item
            assert "description" in item

    def test_signal_types_all_creatable(self, client):
        """Every advertised signal type must be accepted by rule creation (anti-422 guard)."""
        response = client.get("/api/alerts/signal-types")
        for item in response.json()["data"]:
            create = client.post("/api/alerts/rules", json={
                "name": f"probe-{item['type']}",
                "signal_type": item["type"],
                "operator": ">",
                "threshold": 1,
            })
            assert create.status_code == 200, f"{item['type']} advertised but rejected"


class TestAlertRules:
    """Test cases for /api/alerts/rules endpoints."""

    def test_list_rules_empty(self, client):
        """Test listing rules when none exist."""
        response = client.get("/api/alerts/rules")
        assert response.status_code == 200
        resp = response.json()
        assert resp["success"] is True
        assert resp["data"] == []

    def test_create_rule(self, client, mock_repo):
        """Test creating a new alert rule."""
        payload = {
            "name": "Star Spike Alert",
            "description": "Alert when stars delta exceeds threshold",
            "repo_id": mock_repo.id,
            "signal_type": "stars_delta_7d",
            "operator": ">",
            "threshold": 50.0,
            "enabled": True,
        }
        response = client.post("/api/alerts/rules", json=payload)
        assert response.status_code == 200
        resp = response.json()
        assert resp["success"] is True
        data = resp["data"]
        assert data["name"] == "Star Spike Alert"
        assert data["repo_id"] == mock_repo.id
        assert data["repo_name"] == mock_repo.full_name
        assert data["signal_type"] == "stars_delta_7d"
        assert data["operator"] == ">"
        assert data["threshold"] == pytest.approx(50.0)
        assert data["enabled"] is True
        assert "id" in data
        assert "created_at" in data

    def test_create_rule_invalid_signal_type(self, client):
        """Test creating a rule with invalid signal type returns 422."""
        payload = {
            "name": "Bad Rule",
            "signal_type": "invalid_type",
            "operator": ">",
            "threshold": 50.0,
        }
        response = client.post("/api/alerts/rules", json=payload)
        assert response.status_code == 422

    def test_create_rule_invalid_operator(self, client):
        """Test creating a rule with invalid operator returns 422."""
        payload = {
            "name": "Bad Rule",
            "signal_type": "velocity",
            "operator": "!=",
            "threshold": 50.0,
        }
        response = client.post("/api/alerts/rules", json=payload)
        assert response.status_code == 422

    def test_get_rule(self, client, test_db, mock_repo):
        """Test getting a specific rule by ID."""
        rule = _create_rule(test_db, mock_repo)
        response = client.get(f"/api/alerts/rules/{rule.id}")
        assert response.status_code == 200
        resp = response.json()
        assert resp["success"] is True
        data = resp["data"]
        assert data["id"] == rule.id
        assert data["name"] == rule.name
        assert data["signal_type"] == rule.signal_type

    def test_get_rule_not_found(self, client):
        """Test getting a nonexistent rule returns 404."""
        response = client.get("/api/alerts/rules/99999")
        assert response.status_code == 404
        assert response.json()["code"] == "ALERT_RULE_NOT_FOUND"

    def test_update_rule(self, client, test_db, mock_repo):
        """Test updating an existing rule."""
        rule = _create_rule(test_db, mock_repo)
        update_payload = {
            "name": "Updated Rule Name",
            "threshold": 200.0,
            "enabled": False,
        }
        response = client.patch(f"/api/alerts/rules/{rule.id}", json=update_payload)
        assert response.status_code == 200
        resp = response.json()
        assert resp["success"] is True
        data = resp["data"]
        assert data["name"] == "Updated Rule Name"
        assert data["threshold"] == pytest.approx(200.0)
        assert data["enabled"] is False
        # Other fields should remain unchanged
        assert data["signal_type"] == rule.signal_type
        assert data["operator"] == rule.operator

    def test_update_rule_applies_to_all_repos_when_repo_id_is_null(self, client, test_db, mock_repo):
        """編輯表單把「指定儲存庫」改成「所有儲存庫」時送 repo_id: null。"""
        rule = _create_rule(test_db, mock_repo)

        response = client.patch(f"/api/alerts/rules/{rule.id}", json={"repo_id": None})

        assert response.status_code == 200
        assert response.json()["data"]["repo_id"] is None

    def test_update_rule_clears_description_sent_as_null(self, client, test_db, mock_repo):
        """編輯表單清空描述時送 description: null，要真的清掉。"""
        rule = _create_rule(test_db, mock_repo)

        response = client.patch(f"/api/alerts/rules/{rule.id}", json={"description": None})

        assert response.status_code == 200
        assert response.json()["data"]["description"] is None

    def test_update_rule_leaves_fields_it_was_not_sent(self, client, test_db, mock_repo):
        """開關規則只送 enabled：沒送的描述與套用範圍都不動。"""
        rule = _create_rule(test_db, mock_repo)

        response = client.patch(f"/api/alerts/rules/{rule.id}", json={"enabled": False})

        data = response.json()["data"]
        assert data["description"] == "A test alert rule"
        assert data["repo_id"] == mock_repo.id

    def test_update_rule_not_found(self, client):
        """Test updating a nonexistent rule returns 404."""
        response = client.patch("/api/alerts/rules/99999", json={"name": "X"})
        assert response.status_code == 404
        assert response.json()["code"] == "ALERT_RULE_NOT_FOUND"

    def test_update_rule_with_missing_repo_is_not_reported_as_missing_rule(self, client, test_db, mock_repo):
        """更新時指定的 repo 不在，也是 404：不能帶規則不在的 code，前端靠它分辨要不要當成規則已經不在。"""
        rule = _create_rule(test_db, mock_repo)

        response = client.patch(f"/api/alerts/rules/{rule.id}", json={"repo_id": 99999})

        assert response.status_code == 404
        assert response.json()["detail"] == "Repo not found: 99999"
        assert response.json().get("code") is None

    def test_create_rule_with_missing_repo_has_no_code(self, client):
        """建立時指定的 repo 不在回不帶 code 的 404：前端靠「404 且沒有 code」說選的儲存庫已不在追蹤清單。"""
        payload = {"name": "x", "signal_type": "velocity", "operator": ">", "threshold": 1.0, "repo_id": 99999}

        response = client.post("/api/alerts/rules", json=payload)

        assert response.status_code == 404
        assert response.json()["detail"] == "Repo not found: 99999"
        assert response.json().get("code") is None

    def test_update_rule_whose_repo_was_deleted_reports_the_rule_gone(self, client, test_db, mock_repo):
        """永久刪除 repo 會連帶刪掉綁在上面的規則。編輯框存檔整包送出、帶著那個 repo：要先查規則，
        回規則不在的 code，不能回 repo 不在（那樣前端會當成規則還在、存檔失敗）。"""
        rule = _create_rule(test_db, mock_repo)
        rule_id, repo_id = rule.id, mock_repo.id
        # 永久刪除只接受已封存的 repo：先取消追蹤
        assert client.post(f"/api/repos/{repo_id}/unstar").status_code == 200
        assert client.delete(f"/api/repos/{repo_id}").status_code == 204
        test_db.expire_all()

        full = {"name": "renamed", "description": None, "repo_id": repo_id, "signal_type": "velocity",
                "operator": ">", "threshold": 5.0, "enabled": True}
        response = client.patch(f"/api/alerts/rules/{rule_id}", json=full)

        assert response.status_code == 404
        assert response.json()["code"] == "ALERT_RULE_NOT_FOUND"

    def test_delete_rule(self, client, test_db, mock_repo):
        """Test deleting a rule."""
        rule = _create_rule(test_db, mock_repo)
        response = client.delete(f"/api/alerts/rules/{rule.id}")
        assert response.status_code == 200
        resp = response.json()
        assert resp["success"] is True
        data = resp["data"]
        assert data["status"] == "deleted"
        assert data["id"] == rule.id

        # Verify rule is actually deleted
        response = client.get(f"/api/alerts/rules/{rule.id}")
        assert response.status_code == 404

    def test_delete_rule_not_found(self, client):
        """Test deleting a nonexistent rule returns 404."""
        response = client.delete("/api/alerts/rules/99999")
        assert response.status_code == 404
        assert response.json()["code"] == "ALERT_RULE_NOT_FOUND"


class TestTriggeredAlerts:
    """Test cases for /api/alerts/triggered endpoints."""

    def test_list_triggered_empty(self, client):
        """Test listing triggered alerts when none exist."""
        response = client.get("/api/alerts/triggered")
        assert response.status_code == 200
        resp = response.json()
        assert resp["success"] is True
        assert resp["data"] == []

    def test_list_triggered_with_alerts(self, client, test_db, mock_repo):
        """Test listing triggered alerts."""
        rule = _create_rule(test_db, mock_repo)
        alert = _create_triggered_alert(test_db, rule, mock_repo)

        response = client.get("/api/alerts/triggered")
        assert response.status_code == 200
        resp = response.json()
        assert resp["success"] is True
        data = resp["data"]
        assert len(data) == 1
        assert data[0]["id"] == alert.id
        assert data[0]["rule_id"] == rule.id
        assert data[0]["repo_id"] == mock_repo.id
        assert data[0]["rule_name"] == rule.name
        assert data[0]["repo_name"] == mock_repo.full_name
        assert data[0]["acknowledged"] is False

    def test_acknowledge_single_alert(self, client, test_db, mock_repo):
        """Test acknowledging a single triggered alert."""
        rule = _create_rule(test_db, mock_repo)
        alert = _create_triggered_alert(test_db, rule, mock_repo)

        response = client.post(f"/api/alerts/triggered/{alert.id}/acknowledge")
        assert response.status_code == 200
        resp = response.json()
        assert resp["success"] is True
        data = resp["data"]
        assert data["status"] == "acknowledged"
        assert data["id"] == alert.id

    def test_acknowledge_alert_not_found(self, client):
        """Test acknowledging a nonexistent alert returns 404."""
        response = client.post("/api/alerts/triggered/99999/acknowledge")
        assert response.status_code == 404
        assert response.json()["code"] == "TRIGGERED_ALERT_NOT_FOUND"

    def test_acknowledge_alert_of_a_deleted_rule_says_it_is_gone(self, client, test_db, mock_repo):
        """規則刪掉時觸發紀錄跟著刪：之後確認它（通知中心還留著那則）回帶 code 的 404，前端才能當成已經不在。"""
        rule = _create_rule(test_db, mock_repo)
        alert = _create_triggered_alert(test_db, rule, mock_repo)
        alert_id = alert.id
        assert client.delete(f"/api/alerts/rules/{rule.id}").status_code == 200
        test_db.expire_all()

        response = client.post(f"/api/alerts/triggered/{alert_id}/acknowledge")

        assert response.status_code == 404
        assert response.json()["code"] == "TRIGGERED_ALERT_NOT_FOUND"

    def test_acknowledge_with_the_trigger_time_it_was_listed_with(self, client, test_db, mock_repo):
        """前端把清單上看到的 triggered_at 原樣送回：對得上就確認。"""
        rule = _create_rule(test_db, mock_repo)
        alert = _create_triggered_alert(test_db, rule, mock_repo)
        listed = client.get("/api/alerts/triggered").json()["data"][0]

        response = client.post(
            f"/api/alerts/triggered/{alert.id}/acknowledge", params={"triggered_at": listed["triggered_at"]}
        )

        assert response.status_code == 200
        test_db.refresh(alert)
        assert alert.acknowledged

    def test_acknowledge_a_reused_id_says_the_listed_one_is_gone(self, client, test_db, mock_repo):
        """id 會重用：舊的那則刪掉後新警報拿到同一個 id。拿舊的觸發時間確認時回「不在」，新警報不被確認。"""
        rule_a = _create_rule(test_db, mock_repo, name="A")
        old = _create_triggered_alert(test_db, rule_a, mock_repo)
        old_id = old.id
        listed_at = client.get("/api/alerts/triggered").json()["data"][0]["triggered_at"]
        assert client.delete(f"/api/alerts/rules/{rule_a.id}").status_code == 200
        test_db.expire_all()
        rule_b = _create_rule(test_db, mock_repo, name="B")
        new = _create_triggered_alert(test_db, rule_b, mock_repo)
        assert new.id == old_id  # 前提：id 真的被重用

        response = client.post(
            f"/api/alerts/triggered/{old_id}/acknowledge", params={"triggered_at": listed_at}
        )

        assert response.status_code == 404
        assert response.json()["code"] == "TRIGGERED_ALERT_NOT_FOUND"
        test_db.refresh(new)
        assert not new.acknowledged

    @pytest.mark.parametrize("rewrite", [
        lambda listed: listed.replace("+00:00", "Z"),
        # 同一個時間點換成台灣時間寫（+08:00）
        lambda listed: datetime.fromisoformat(listed).astimezone(timezone(timedelta(hours=8))).isoformat(),
    ], ids=["z", "plus_eight"])
    def test_acknowledge_accepts_the_same_moment_written_another_way(self, client, test_db, mock_repo, rewrite):
        """同一個時間點用 Z 或別的時區寫都算對得上：比的是時間點，不是字串。"""
        rule = _create_rule(test_db, mock_repo)
        alert = _create_triggered_alert(test_db, rule, mock_repo)
        listed = client.get("/api/alerts/triggered").json()["data"][0]["triggered_at"]
        assert listed.endswith("+00:00")

        response = client.post(
            f"/api/alerts/triggered/{alert.id}/acknowledge", params={"triggered_at": rewrite(listed)}
        )

        assert response.status_code == 200
        test_db.refresh(alert)
        assert alert.acknowledged

    def test_dismiss_acknowledges_it_and_takes_it_out_of_the_bell_list(self, client, test_db, mock_repo):
        """通知中心按清除：確認並記下清除時間；鈴鐺的清單（exclude_dismissed）不再列出，儀表板用的預設清單照列。"""
        rule = _create_rule(test_db, mock_repo)
        kept = _create_triggered_alert(test_db, rule, mock_repo)
        alert = _create_triggered_alert(test_db, rule, mock_repo)
        listed = {a["id"]: a["triggered_at"] for a in client.get("/api/alerts/triggered").json()["data"]}

        response = client.post(
            f"/api/alerts/triggered/{alert.id}/dismiss", params={"triggered_at": listed[alert.id]}
        )

        assert response.status_code == 200
        data = response.json()["data"]
        assert (data["status"], data["id"]) == ("dismissed", alert.id)
        test_db.refresh(alert)
        assert alert.acknowledged
        assert alert.acknowledged_at is not None
        assert alert.dismissed_at is not None
        # 只排除清除過的那則，沒清除的照列
        bell = client.get("/api/alerts/triggered", params={"exclude_dismissed": "true"}).json()["data"]
        assert [a["id"] for a in bell] == [kept.id]
        everything = client.get("/api/alerts/triggered").json()["data"]
        assert sorted(a["id"] for a in everything) == sorted([kept.id, alert.id])

    def test_bell_list_leaves_out_dismissed_ones_before_taking_the_newest(self, client, test_db, mock_repo):
        """先排除清除過的再取前 limit 則：最新的那則清除後，鈴鐺補上下一則，不會少一格。"""
        rule = _create_rule(test_db, mock_repo)
        older = _create_triggered_alert(test_db, rule, mock_repo)
        newest = _create_triggered_alert(test_db, rule, mock_repo)
        assert client.post(f"/api/alerts/triggered/{newest.id}/dismiss").status_code == 200

        bell = client.get(
            "/api/alerts/triggered", params={"exclude_dismissed": "true", "limit": 1}
        ).json()["data"]

        assert [a["id"] for a in bell] == [older.id]

    def test_dismiss_keeps_the_time_it_was_first_acknowledged(self, client, test_db, mock_repo):
        rule = _create_rule(test_db, mock_repo)
        alert = _create_triggered_alert(test_db, rule, mock_repo)
        assert client.post(f"/api/alerts/triggered/{alert.id}/acknowledge").status_code == 200
        test_db.refresh(alert)
        first_acknowledged_at = alert.acknowledged_at

        assert client.post(f"/api/alerts/triggered/{alert.id}/dismiss").status_code == 200

        test_db.refresh(alert)
        assert alert.acknowledged_at == first_acknowledged_at

    def test_dismiss_a_reused_id_says_the_listed_one_is_gone(self, client, test_db, mock_repo):
        """和確認一樣：拿舊的觸發時間清除，回「不在」，拿到同一個 id 的新警報不被清除。"""
        rule_a = _create_rule(test_db, mock_repo, name="A")
        old = _create_triggered_alert(test_db, rule_a, mock_repo)
        old_id = old.id
        listed_at = client.get("/api/alerts/triggered").json()["data"][0]["triggered_at"]
        assert client.delete(f"/api/alerts/rules/{rule_a.id}").status_code == 200
        test_db.expire_all()
        new = _create_triggered_alert(test_db, _create_rule(test_db, mock_repo, name="B"), mock_repo)
        assert new.id == old_id  # 前提：id 真的被重用

        response = client.post(f"/api/alerts/triggered/{old_id}/dismiss", params={"triggered_at": listed_at})

        assert response.status_code == 404
        assert response.json()["code"] == "TRIGGERED_ALERT_NOT_FOUND"
        test_db.refresh(new)
        assert new.dismissed_at is None
        assert not new.acknowledged

    def test_dismiss_alert_not_found(self, client):
        response = client.post("/api/alerts/triggered/99999/dismiss")
        assert response.status_code == 404
        assert response.json()["code"] == "TRIGGERED_ALERT_NOT_FOUND"

    def test_acknowledge_all_alerts(self, client, test_db, mock_repo):
        """Test acknowledging all unacknowledged alerts."""
        rule = _create_rule(test_db, mock_repo)
        _create_triggered_alert(test_db, rule, mock_repo)
        _create_triggered_alert(test_db, rule, mock_repo)

        response = client.post("/api/alerts/triggered/acknowledge-all")
        assert response.status_code == 200
        resp = response.json()
        assert resp["success"] is True
        data = resp["data"]
        assert data["status"] == "acknowledged"
        assert data["count"] == 2


class TestAlertCheck:
    """Test cases for POST /api/alerts/check."""

    def test_check_alerts_reports_rules_it_could_not_check(self, client, test_db, mock_repo, monkeypatch):
        """某條規則讀寫失敗時照樣回 200，但要帶出沒檢查完的規則數：畫面才不會說成檢查完成。"""
        from sqlalchemy.exc import SQLAlchemyError
        import services.alerts as alerts_service

        _create_rule(test_db, mock_repo)

        def locked(*_args, **_kwargs):
            raise SQLAlchemyError("database is locked")

        monkeypatch.setattr(alerts_service, "_check_rule_batch", locked)

        response = client.post("/api/alerts/check")

        assert response.status_code == 200
        data = response.json()["data"]
        assert data["triggered_count"] == 0
        assert data["failed_rule_count"] == 1

    @staticmethod
    def _trigger_then(test_db, mock_repo, monkeypatch, after_check):
        """觸發一則警報；check_all_alerts 回來之後、router 組回應之前先做 after_check（模擬別處的寫入）。

        測試的 session 設了 expire_on_commit=False，正式環境沒有：commit 之後 ORM 物件都會過期、再讀會重新查詢。
        這裡先 expire_all 才是正式環境組回應時的樣子
        """
        from sqlalchemy import text
        from db.models import Signal
        import routers.alerts as alerts_router

        test_db.add(Signal(
            repo_id=mock_repo.id, signal_type=SignalType.STARS_DELTA_7D, value=200.0, calculated_at=utc_now(),
        ))
        test_db.commit()
        rule_id = _create_rule(test_db, mock_repo, threshold=100.0, operator=">").id
        real_check = alerts_router.check_all_alerts

        def check_then_write_elsewhere(db):
            result = real_check(db)
            db.expire_all()
            after_check(db, text)
            return result

        monkeypatch.setattr(alerts_router, "check_all_alerts", check_then_write_elsewhere)
        return rule_id

    def test_check_alerts_answers_when_the_alert_is_deleted_before_the_response(
        self, client, test_db, mock_repo, monkeypatch
    ):
        """這一輪觸發的警報在回應組出來之前被別處刪掉（刪規則、刪 repo 會連帶刪）：照樣回這一輪做了什麼，不回 500。"""
        def delete_elsewhere(db, text):
            db.execute(text("DELETE FROM triggered_alerts"))
            db.commit()

        self._trigger_then(test_db, mock_repo, monkeypatch, delete_elsewhere)

        response = client.post("/api/alerts/check")

        assert response.status_code == 200
        data = response.json()["data"]
        assert data["triggered_count"] == 1
        assert data["triggered"][0]["signal_value"] == pytest.approx(200.0)

    def test_check_alerts_reports_what_it_triggered_even_if_the_row_id_is_reused(
        self, client, test_db, mock_repo, monkeypatch
    ):
        """刪掉後 SQLite 重用了同一個 rowid：回應要是這一輪觸發的那則，不是後來寫進同一個 id 的別則。"""
        other_rule = _create_rule(test_db, mock_repo, name="Other", enabled=False)
        other_rule_id = other_rule.id
        seen: dict[str, int] = {}

        def delete_and_reuse(db, text):
            row = db.execute(text("SELECT id FROM triggered_alerts")).scalar_one()
            seen["row_id"] = row
            db.execute(text("DELETE FROM triggered_alerts"))
            db.execute(
                text(
                    "INSERT INTO triggered_alerts (id, rule_id, repo_id, signal_value, triggered_at, acknowledged) "
                    "VALUES (:id, :rule, :repo, 1.0, :at, 0)"
                ),
                {"id": row, "rule": other_rule_id, "repo": mock_repo.id, "at": utc_now()},
            )
            db.commit()

        rule_id = self._trigger_then(test_db, mock_repo, monkeypatch, delete_and_reuse)

        response = client.post("/api/alerts/check")

        assert response.status_code == 200
        assert response.json()["data"]["triggered"] == [
            {"id": seen["row_id"], "rule_id": rule_id, "repo_id": mock_repo.id, "signal_value": pytest.approx(200.0)}
        ]

    def test_check_alerts_no_rules(self, client):
        """Test manual alert check with no rules returns empty."""
        response = client.post("/api/alerts/check")
        assert response.status_code == 200
        resp = response.json()
        assert resp["success"] is True
        data = resp["data"]
        assert data["status"] == "checked"
        assert data["triggered_count"] == 0
        assert data["triggered"] == []
        assert data["failed_rule_count"] == 0

    def test_check_alerts_with_matching_rule(self, client, test_db, mock_repo):
        """Test manual alert check that triggers matching rules."""
        from db.models import Signal
        # Create a signal that meets the rule condition
        signal = Signal(
            repo_id=mock_repo.id,
            signal_type=SignalType.STARS_DELTA_7D,
            value=200.0,
            calculated_at=utc_now(),
        )
        test_db.add(signal)
        test_db.commit()

        _create_rule(test_db, mock_repo, threshold=100.0, operator=">")

        response = client.post("/api/alerts/check")
        assert response.status_code == 200
        resp = response.json()
        assert resp["success"] is True
        data = resp["data"]
        assert data["status"] == "checked"
        assert data["triggered_count"] == 1
        assert data["failed_rule_count"] == 0
        triggered = data["triggered"][0]
        assert "id" in triggered
        assert "rule_id" in triggered
        assert "repo_id" in triggered
        assert "signal_value" in triggered
