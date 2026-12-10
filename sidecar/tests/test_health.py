"""
健康檢查端點的測試。
"""


def test_health_check(client):
    """健康檢查回 OK。"""
    response = client.get("/api/health")
    assert response.status_code == 200
    data = response.json()
    # 驗證統一的 API 回應格式
    assert data["success"] is True
    assert data["data"]["status"] == "ok"
    assert "timestamp" in data["data"]
    assert data["message"] == "Service is healthy"


def test_root_endpoint(client):
    """根端點回傳訊息。"""
    response = client.get("/")
    assert response.status_code == 200
    data = response.json()
    assert "message" in data
    assert "StarScope" in data["message"]
