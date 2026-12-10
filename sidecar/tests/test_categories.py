"""
分類端點的測試。
"""

# 測試資料庫裡一定不存在的 ID
NONEXISTENT_CATEGORY_ID = 99999


class TestCategoryEndpoints:
    """/api/categories 端點的測試。"""

    def test_get_category_tree_empty(self, client):
        """沒有分類時取得空的分類樹。"""
        response = client.get("/api/categories/tree")
        assert response.status_code == 200
        response_data = response.json()
        # 驗證統一的 API 回應格式
        assert response_data["success"] is True
        assert "data" in response_data
        data = response_data["data"]
        assert data["total"] == 0
        assert data["tree"] == []

    def test_create_category(self, client):
        """建立分類。"""
        response = client.post("/api/categories", json={
            "name": "Test Category",
            "description": "A test category",
            "icon": "folder",
            "color": "#ff0000"
        })
        assert response.status_code == 200
        response_data = response.json()
        # 驗證統一的 API 回應格式
        assert response_data["success"] is True
        assert "data" in response_data
        data = response_data["data"]
        assert data["name"] == "Test Category"
        assert data["description"] == "A test category"
        assert "id" in data

    def test_create_category_minimal(self, client):
        """只給名稱也能建立分類。"""
        response = client.post("/api/categories", json={
            "name": "Minimal Category"
        })
        assert response.status_code == 200
        response_data = response.json()
        # 驗證統一的 API 回應格式
        assert response_data["success"] is True
        assert "data" in response_data
        data = response_data["data"]
        assert data["name"] == "Minimal Category"

    def test_create_category_missing_name(self, client):
        """沒給名稱時建立分類失敗。"""
        response = client.post("/api/categories", json={
            "description": "No name"
        })
        assert response.status_code == 422  # 驗證錯誤

    def test_get_category_not_found(self, client):
        """取得不存在的分類回 404。"""
        response = client.get(f"/api/categories/{NONEXISTENT_CATEGORY_ID}")
        assert response.status_code == 404

    def test_delete_category_not_found(self, client):
        """刪除不存在的分類回 404。"""
        response = client.delete(f"/api/categories/{NONEXISTENT_CATEGORY_ID}")
        assert response.status_code == 404

    def test_update_category_not_found(self, client):
        """更新不存在的分類回 404。"""
        response = client.put(f"/api/categories/{NONEXISTENT_CATEGORY_ID}", json={
            "name": "Updated Name"
        })
        assert response.status_code == 404

    def test_category_with_parent(self, client):
        """建立有父分類的分類。"""
        parent_response = client.post("/api/categories", json={
            "name": "Parent Category"
        })
        assert parent_response.status_code == 200
        parent_id = parent_response.json()["data"]["id"]

        child_response = client.post("/api/categories", json={
            "name": "Child Category",
            "parent_id": parent_id
        })
        assert child_response.status_code == 200
        child_data = child_response.json()["data"]
        assert child_data["parent_id"] == parent_id

    def test_category_tree_structure(self, client):
        """分類樹要反映父子關係。"""
        parent_response = client.post("/api/categories", json={
            "name": "Tree Parent"
        })
        parent_id = parent_response.json()["data"]["id"]

        client.post("/api/categories", json={
            "name": "Tree Child",
            "parent_id": parent_id
        })

        tree_response = client.get("/api/categories/tree")
        assert tree_response.status_code == 200
        tree_data = tree_response.json()["data"]
        tree = tree_data["tree"]

        parents = [n for n in tree if n["name"] == "Tree Parent"]
        assert len(parents) == 1
        parent_node = parents[0]
        assert len(parent_node["children"]) == 1
        assert parent_node["children"][0]["name"] == "Tree Child"

    def test_tree_reports_how_many_repos_each_category_holds(self, client, test_db):
        """每個分類的 repo_count 是自己底下的 repo 數量，沒有 repo 的是 0（_build_repo_count_map 算的）。"""
        from db.models import Repo

        repos = [
            Repo(owner="o", name=f"r{i}", full_name=f"o/r{i}", url=f"https://github.com/o/r{i}", github_id=9000 + i)
            for i in range(3)
        ]
        test_db.add_all(repos)
        test_db.commit()
        ids = {name: client.post("/api/categories", json={"name": name}).json()["data"]["id"]
               for name in ("Two", "One", "Empty")}
        for repo in repos[:2]:
            assert client.post(f"/api/categories/{ids['Two']}/repos/{repo.id}").status_code == 200
        assert client.post(f"/api/categories/{ids['One']}/repos/{repos[2].id}").status_code == 200

        tree = client.get("/api/categories/tree").json()["data"]["tree"]

        assert {node["name"]: node["repo_count"] for node in tree} == {"Two": 2, "One": 1, "Empty": 0}

class TestCategoryUpdate:
    """更新分類的測試。"""

    def test_update_category_name(self, client, mock_category):
        """更新分類名稱。"""
        response = client.put(f"/api/categories/{mock_category.id}", json={
            "name": "Updated Name"
        })
        assert response.status_code == 200
        assert response.json()["data"]["name"] == "Updated Name"

    def test_update_category_partial_fields(self, client, mock_category):
        """只更新有送的欄位（看 model_fields_set）。"""
        response = client.put(f"/api/categories/{mock_category.id}", json={
            "icon": "star",
            "color": "#00ff00"
        })
        assert response.status_code == 200
        data = response.json()["data"]
        assert data["icon"] == "star"
        assert data["color"] == "#00ff00"
        # 沒送的名稱維持原值
        assert data["name"] == "Frontend Frameworks"

    def test_update_category_leaves_unsent_fields_and_clears_fields_sent_as_null(self, client, mock_category):
        """沒送的欄位不動、送 null 的清掉：拖曳排序只送 sort_order，編輯框只送改過的欄位、清空的送 null。"""
        url = f"/api/categories/{mock_category.id}"
        filled = client.put(url, json={"description": "UI", "icon": "star", "color": "#00ff00"})
        assert filled.status_code == 200

        reordered = client.put(url, json={"sort_order": 5}).json()["data"]
        assert (reordered["description"], reordered["icon"], reordered["color"]) == ("UI", "star", "#00ff00")

        response = client.put(url, json={"description": None, "icon": None, "color": None})

        assert response.status_code == 200
        data = response.json()["data"]
        assert (data["description"], data["icon"], data["color"]) == (None, None, None)
        assert data["name"] == "Frontend Frameworks"

    def test_update_category_with_nothing_to_change_is_a_no_op(self, client, mock_category):
        """編輯框什麼都沒改時送空的 body：要回 200、不動任何欄位。"""
        url = f"/api/categories/{mock_category.id}"
        before = client.put(url, json={"icon": "star", "color": "#00ff00"}).json()["data"]

        response = client.put(url, json={})

        assert response.status_code == 200
        after = response.json()["data"]
        for field in ("name", "description", "icon", "color", "parent_id", "sort_order"):
            assert after[field] == before[field], field

    def test_update_category_parent(self, client):
        """更新分類的 parent_id。"""
        parent = client.post("/api/categories", json={"name": "Parent"}).json()["data"]
        child = client.post("/api/categories", json={"name": "Child"}).json()["data"]

        response = client.put(f"/api/categories/{child['id']}", json={
            "parent_id": parent["id"]
        })
        assert response.status_code == 200
        assert response.json()["data"]["parent_id"] == parent["id"]

    def test_update_category_circular_reference(self, client):
        """父分類形成循環時拒絕。"""
        parent = client.post("/api/categories", json={"name": "A"}).json()["data"]
        child = client.post("/api/categories", json={
            "name": "B", "parent_id": parent["id"]
        }).json()["data"]

        # 把 A 的父分類設成 B（循環：A -> B -> A）
        response = client.put(f"/api/categories/{parent['id']}", json={
            "parent_id": child["id"]
        })
        assert response.status_code == 400
        assert "Circular reference" in response.json()["detail"]

    def test_update_category_indirect_circular_reference(self, client):
        """間接的循環（A->B->C->A）也要偵測出來。"""
        a = client.post("/api/categories", json={"name": "A"}).json()["data"]
        b = client.post("/api/categories", json={
            "name": "B", "parent_id": a["id"]
        }).json()["data"]
        c = client.post("/api/categories", json={
            "name": "C", "parent_id": b["id"]
        }).json()["data"]

        # 把 A 的父分類設成 C（循環：A -> B -> C -> A）
        response = client.put(f"/api/categories/{a['id']}", json={
            "parent_id": c["id"]
        })
        assert response.status_code == 400
        assert "Circular reference" in response.json()["detail"]

    def test_update_category_nonexistent_parent(self, client, mock_category):
        """parent_id 設成不存在的分類時回 404。"""
        response = client.put(f"/api/categories/{mock_category.id}", json={
            "parent_id": NONEXISTENT_CATEGORY_ID
        })
        assert response.status_code == 404
        assert "Parent category not found" in response.json()["detail"]


class TestCategoryDelete:
    """刪除分類的測試。"""

    def test_delete_category_success(self, client, mock_category):
        """刪除既有的分類。"""
        response = client.delete(f"/api/categories/{mock_category.id}")
        assert response.status_code == 200
        assert response.json()["data"]["status"] == "ok"

        response = client.get(f"/api/categories/{mock_category.id}")
        assert response.status_code == 404

    def test_delete_category_keeps_its_repos_tracked(self, client, mock_category, mock_repo):
        """刪除分類只拿掉成員關係，repo 仍在追蹤清單——刪除確認框就是這樣告訴使用者的。"""
        assert client.post(
            f"/api/categories/{mock_category.id}/repos/{mock_repo.id}"
        ).status_code == 200
        tracked = client.get("/api/repos").json()["data"]["repos"]
        assert [r["category_ids"] for r in tracked if r["id"] == mock_repo.id] == [[mock_category.id]]

        assert client.delete(f"/api/categories/{mock_category.id}").status_code == 200

        tracked = client.get("/api/repos").json()["data"]["repos"]
        assert [r["category_ids"] for r in tracked if r["id"] == mock_repo.id] == [[]]


class TestCategoryRepoOperations:
    """repo 與分類關聯操作的測試。"""

    def test_add_repo_to_category(self, client, mock_category, mock_repo):
        """把 repo 加進分類。"""
        response = client.post(
            f"/api/categories/{mock_category.id}/repos/{mock_repo.id}"
        )
        assert response.status_code == 200
        assert response.json()["data"]["status"] == "ok"

    def test_add_repo_to_category_duplicate(self, client, mock_category, mock_repo):
        """同一個 repo 再加一次回 409。"""
        client.post(f"/api/categories/{mock_category.id}/repos/{mock_repo.id}")

        response = client.post(
            f"/api/categories/{mock_category.id}/repos/{mock_repo.id}"
        )
        assert response.status_code == 409
        assert "already in category" in response.json()["detail"]

    def test_remove_repo_from_category(self, client, mock_category, mock_repo):
        """把 repo 從分類移除。"""
        client.post(f"/api/categories/{mock_category.id}/repos/{mock_repo.id}")

        response = client.delete(
            f"/api/categories/{mock_category.id}/repos/{mock_repo.id}"
        )
        assert response.status_code == 200

    def test_remove_an_archived_repo_from_a_category(self, client, test_db, mock_category, mock_repo):
        """封存不刪分類歸屬：畫面上還看得到它的卡片時（背景同步剛封存、取消追蹤逾時其實做完了）移出，要真的移出。

        回 404 的話前端會說它已經不在這個分類，復原之後卻又回到這個分類。
        """
        from db.models import RepoCategory
        from utils.time import utc_now

        client.post(f"/api/categories/{mock_category.id}/repos/{mock_repo.id}")
        mock_repo.unstarred_at = utc_now()
        test_db.commit()

        response = client.delete(f"/api/categories/{mock_category.id}/repos/{mock_repo.id}")

        assert response.status_code == 200
        test_db.expire_all()
        remaining = test_db.query(RepoCategory).filter(
            RepoCategory.category_id == mock_category.id, RepoCategory.repo_id == mock_repo.id
        ).count()
        assert remaining == 0

    def test_remove_repo_not_in_category(self, client, mock_category, mock_repo):
        """移除不在分類裡的 repo 回 404。"""
        response = client.delete(
            f"/api/categories/{mock_category.id}/repos/{mock_repo.id}"
        )
        assert response.status_code == 404
        assert "not in this category" in response.json()["detail"]
