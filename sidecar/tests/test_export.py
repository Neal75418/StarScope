"""
測試匯出端點功能，包含 JSON 和 CSV 格式。
"""

import codecs
import csv
import io
import json
from datetime import datetime, timedelta, timezone

import pytest

from constants import SignalType
from db.models import Repo, RepoSnapshot, Signal
from utils.time import utc_now, utc_today


class _HalfPastOneInTaipei(datetime):
    """台灣 8 月 2 日凌晨 1:30，UTC 還是 8 月 1 日。"""

    @classmethod
    def now(cls, tz=None):
        return datetime(2026, 8, 2, 1, 30) if tz is None else datetime(2026, 8, 1, 17, 30, tzinfo=timezone.utc)


@pytest.mark.parametrize("path, filename", [
    ("watchlist.json", "starscope_watchlist_20260802.json"),
    ("watchlist.csv", "starscope_watchlist_20260802.csv"),
    ("trends.json", "starscope_trends_20260802.json"),
    ("trends.csv", "starscope_trends_20260802.csv"),
])
def test_the_file_name_carries_the_date_on_this_computer(client, monkeypatch, path, filename):
    """四種匯出都以附件回傳，檔名的日期是這台電腦上的日期：用 UTC 的話，台灣早上 8 點前存的檔案會是前一天。"""
    monkeypatch.setattr("utils.time.datetime", _HalfPastOneInTaipei)

    response = client.get(f"/api/export/{path}")

    assert response.headers["content-disposition"] == f'attachment; filename="{filename}"'


class TestExportWatchlistJson:
    """/api/export/watchlist.json 端點的測試。"""

    def test_export_watchlist_json_empty(self, client):
        """追蹤清單是空的時匯出 JSON。"""
        response = client.get("/api/export/watchlist.json")
        assert response.status_code == 200
        assert response.headers["content-type"] == "application/json"

        data = response.json()
        assert "exported_at" in data
        assert "total" in data
        assert "repos" in data
        assert data["total"] == 0
        assert data["repos"] == []

    def test_export_watchlist_json_with_single_repo(
        self, client, test_db, mock_repo
    ):
        """追蹤清單只有一個 repo（沒有快照、沒有訊號）時匯出。"""
        response = client.get("/api/export/watchlist.json")
        assert response.status_code == 200

        data = response.json()
        assert data["total"] == 1
        assert len(data["repos"]) == 1

        repo = data["repos"][0]
        assert repo["id"] == mock_repo.id
        assert repo["owner"] == "testowner"
        assert repo["name"] == "testrepo"
        assert repo["full_name"] == "testowner/testrepo"
        assert repo["url"] == "https://github.com/testowner/testrepo"
        assert repo["language"] == "Python"

        # 無 snapshot 時應為 None
        assert repo["stars"] is None
        assert repo["forks"] is None

        # 無 signal 時應為 None
        assert repo["stars_delta_7d"] is None
        assert repo["stars_delta_30d"] is None
        assert repo["velocity"] is None
        assert repo["acceleration"] is None
        assert repo["trend"] is None

    def test_export_watchlist_json_with_snapshots(
        self, client, test_db, mock_repo
    ):
        """匯出有快照資料的 repo。"""
        snapshot = RepoSnapshot(
            repo_id=mock_repo.id,
            snapshot_date=utc_today(),
            stars=15000,
            forks=5000,
            watchers=1000,
            open_issues=100,
            fetched_at=utc_now(),
        )
        test_db.add(snapshot)
        test_db.commit()

        response = client.get("/api/export/watchlist.json")
        assert response.status_code == 200

        data = response.json()
        repo = data["repos"][0]

        assert repo["stars"] == 15000
        assert repo["forks"] == 5000

    def test_export_watchlist_json_with_signals(
        self, client, test_db, mock_repo
    ):
        """匯出有訊號資料的 repo。"""
        signal = Signal(
            repo_id=mock_repo.id,
            signal_type=SignalType.VELOCITY,
            value=125.5,
            calculated_at=utc_now(),
        )
        test_db.add(signal)
        test_db.commit()

        signals_data = [
            (SignalType.STARS_DELTA_7D, 500.0),
            (SignalType.STARS_DELTA_30D, 2000.0),
            (SignalType.ACCELERATION, 15.5),
            (SignalType.TREND, 0.85),
        ]
        for signal_type, value in signals_data:
            sig = Signal(
                repo_id=mock_repo.id,
                signal_type=signal_type,
                value=value,
                calculated_at=utc_now(),
            )
            test_db.add(sig)
        test_db.commit()

        response = client.get("/api/export/watchlist.json")
        assert response.status_code == 200

        data = response.json()
        repo = data["repos"][0]

        assert repo["velocity"] == 125.5
        assert repo["stars_delta_7d"] == 500.0
        assert repo["stars_delta_30d"] == 2000.0
        assert repo["acceleration"] == 15.5
        assert repo["trend"] == 0.85

    def test_export_watchlist_json_with_complete_data(
        self, client, test_db, mock_repo
    ):
        """匯出同時有快照與訊號的 repo。"""
        snapshot = RepoSnapshot(
            repo_id=mock_repo.id,
            snapshot_date=utc_today(),
            stars=20000,
            forks=8000,
            watchers=1500,
            open_issues=200,
            fetched_at=utc_now(),
        )
        test_db.add(snapshot)

        signals_data = [
            (SignalType.VELOCITY, 200.0),
            (SignalType.STARS_DELTA_7D, 1000.0),
            (SignalType.STARS_DELTA_30D, 4000.0),
            (SignalType.ACCELERATION, 25.0),
            (SignalType.TREND, 0.92),
        ]
        for signal_type, value in signals_data:
            sig = Signal(
                repo_id=mock_repo.id,
                signal_type=signal_type,
                value=value,
                calculated_at=utc_now(),
            )
            test_db.add(sig)
        test_db.commit()

        response = client.get("/api/export/watchlist.json")
        assert response.status_code == 200

        data = response.json()
        repo = data["repos"][0]

        assert repo["stars"] == 20000
        assert repo["forks"] == 8000
        assert repo["velocity"] == 200.0
        assert repo["stars_delta_7d"] == 1000.0
        assert repo["stars_delta_30d"] == 4000.0
        assert repo["acceleration"] == 25.0
        assert repo["trend"] == 0.92

    def test_export_watchlist_json_multiple_repos(self, client, test_db):
        """匯出多個 repo，每個 repo 的快照與訊號都對得上（只驗資料，沒有量查詢次數）。"""
        from utils.time import utc_now

        repos = []
        for i in range(3):
            repo = Repo(
                owner=f"owner{i}",
                name=f"repo{i}",
                full_name=f"owner{i}/repo{i}",
                url=f"https://github.com/owner{i}/repo{i}",
                language="Python",
                added_at=utc_now(),
                updated_at=utc_now(),
            )
            test_db.add(repo)
            test_db.flush()

            snapshot = RepoSnapshot(
                repo_id=repo.id,
                snapshot_date=utc_today(),
                stars=1000 * (i + 1),
                forks=100 * (i + 1),
                watchers=50,
                open_issues=10,
                fetched_at=utc_now(),
            )
            test_db.add(snapshot)

            signal = Signal(
                repo_id=repo.id,
                signal_type=SignalType.VELOCITY,
                value=50.0 * (i + 1),
                calculated_at=utc_now(),
            )
            test_db.add(signal)
            repos.append(repo)

        test_db.commit()

        response = client.get("/api/export/watchlist.json")
        assert response.status_code == 200

        data = response.json()
        assert data["total"] == 3
        assert len(data["repos"]) == 3

        # 用 owner 對應，不依賴匯出的順序
        by_owner = {r["owner"]: r for r in data["repos"]}
        for i in range(3):
            repo_data = by_owner[f"owner{i}"]
            assert repo_data["stars"] == 1000 * (i + 1)
            assert repo_data["velocity"] == 50.0 * (i + 1)

    def test_export_watchlist_json_uses_latest_snapshot(
        self, client, test_db, mock_repo
    ):
        """有多筆快照時，匯出用最新的那筆。"""
        old_snapshot = RepoSnapshot(
            repo_id=mock_repo.id,
            snapshot_date=utc_today() - timedelta(days=7),
            stars=10000,
            forks=3000,
            watchers=500,
            open_issues=50,
            fetched_at=utc_now(),
        )
        test_db.add(old_snapshot)

        new_snapshot = RepoSnapshot(
            repo_id=mock_repo.id,
            snapshot_date=utc_today(),
            stars=15000,
            forks=5000,
            watchers=800,
            open_issues=100,
            fetched_at=utc_now(),
        )
        test_db.add(new_snapshot)
        test_db.commit()

        response = client.get("/api/export/watchlist.json")
        assert response.status_code == 200

        data = response.json()
        repo = data["repos"][0]

        # 應該使用最新的 snapshot
        assert repo["stars"] == 15000
        assert repo["forks"] == 5000


class TestExportWatchlistCsv:
    """/api/export/watchlist.csv 端點的測試。"""

    def test_export_watchlist_csv_empty(self, client):
        """追蹤清單是空的時匯出 CSV。"""
        response = client.get("/api/export/watchlist.csv")
        assert response.status_code == 200
        assert response.headers["content-type"] == "text/csv; charset=utf-8"

        content = response.content.decode("utf-8-sig")
        reader = csv.DictReader(io.StringIO(content))
        rows = list(reader)

        # 應該只有 header，無資料行
        assert len(rows) == 0

    def test_the_documented_example_has_the_exported_columns(self, client):
        """API 說明裡的範例是手寫的：欄位改了要一起改"""
        response = client.app.openapi()["paths"]["/api/export/watchlist.csv"]["get"]["responses"]["200"]
        [media] = [m for m in response["content"].values() if "example" in m]
        header, *rows = csv.reader(io.StringIO(media["example"]))
        exported = next(csv.reader(io.StringIO(client.get("/api/export/watchlist.csv").content.decode("utf-8-sig"))))

        assert header == exported
        assert [len(row) for row in rows] == [len(exported)]

    def test_export_watchlist_csv_column_headers(self, client, test_db, mock_repo):
        """CSV 匯出的欄位標題正確。"""
        response = client.get("/api/export/watchlist.csv")
        assert response.status_code == 200

        content = response.content.decode("utf-8-sig")
        reader = csv.DictReader(io.StringIO(content))

        expected_columns = [
            "full_name",
            "owner",
            "name",
            "url",
            "language",
            "description",
            "stars",
            "forks",
            "velocity",
            "stars_delta_7d",
            "stars_delta_30d",
            "acceleration",
            "trend",
            "added_at",
        ]
        assert reader.fieldnames == expected_columns

    def test_export_watchlist_csv_with_data(self, client, test_db, mock_repo):
        """CSV 匯出的資料正確。"""
        snapshot = RepoSnapshot(
            repo_id=mock_repo.id,
            snapshot_date=utc_today(),
            stars=25000,
            forks=10000,
            watchers=2000,
            open_issues=300,
            fetched_at=utc_now(),
        )
        test_db.add(snapshot)

        signals_data = [
            (SignalType.VELOCITY, 150.0),
            (SignalType.STARS_DELTA_7D, 800.0),
            (SignalType.STARS_DELTA_30D, 3000.0),
            (SignalType.ACCELERATION, 20.0),
            (SignalType.TREND, 0.88),
        ]
        for signal_type, value in signals_data:
            sig = Signal(
                repo_id=mock_repo.id,
                signal_type=signal_type,
                value=value,
                calculated_at=utc_now(),
            )
            test_db.add(sig)
        test_db.commit()

        response = client.get("/api/export/watchlist.csv")
        assert response.status_code == 200

        content = response.content.decode("utf-8-sig")
        reader = csv.DictReader(io.StringIO(content))
        rows = list(reader)

        assert len(rows) == 1
        row = rows[0]

        assert row["full_name"] == "testowner/testrepo"
        assert row["owner"] == "testowner"
        assert row["name"] == "testrepo"
        assert row["url"] == "https://github.com/testowner/testrepo"
        assert row["language"] == "Python"
        assert row["stars"] == "25000"
        assert row["forks"] == "10000"
        assert row["velocity"] == "150.0"
        assert row["stars_delta_7d"] == "800.0"
        assert row["stars_delta_30d"] == "3000.0"
        assert row["acceleration"] == "20.0"
        assert row["trend"] == "0.88"

    def test_export_watchlist_csv_handles_none_values(
        self, client, test_db, mock_repo
    ):
        """CSV 匯出正確處理 None 值。"""
        # mock_repo 沒有 snapshot 和 signal，應該有空值
        response = client.get("/api/export/watchlist.csv")
        assert response.status_code == 200

        content = response.content.decode("utf-8-sig")
        reader = csv.DictReader(io.StringIO(content))
        rows = list(reader)

        assert len(rows) == 1
        row = rows[0]

        # None 值應該轉為空字串
        assert row["stars"] == ""
        assert row["forks"] == ""
        assert row["velocity"] == ""

    def test_export_watchlist_csv_multiple_repos(self, client, test_db):
        """多個 repo 的 CSV 匯出。"""
        from utils.time import utc_now

        for i in range(2):
            repo = Repo(
                owner=f"user{i}",
                name=f"project{i}",
                full_name=f"user{i}/project{i}",
                url=f"https://github.com/user{i}/project{i}",
                language="Go",
                description=f"Test project {i}",
                added_at=utc_now(),
                updated_at=utc_now(),
            )
            test_db.add(repo)
            test_db.flush()

            snapshot = RepoSnapshot(
                repo_id=repo.id,
                snapshot_date=utc_today(),
                stars=5000 * (i + 1),
                forks=1000 * (i + 1),
                watchers=100,
                open_issues=20,
                fetched_at=utc_now(),
            )
            test_db.add(snapshot)

        test_db.commit()

        response = client.get("/api/export/watchlist.csv")
        assert response.status_code == 200

        content = response.content.decode("utf-8-sig")
        reader = csv.DictReader(io.StringIO(content))
        rows = list(reader)

        assert len(rows) == 2

        # 用 owner 對應，不依賴匯出的順序
        by_owner = {r["owner"]: r for r in rows}
        assert by_owner["user0"]["stars"] == "5000"
        assert by_owner["user1"]["stars"] == "10000"


@pytest.mark.parametrize("extension", ["json", "csv"])
def test_watchlist_export_lists_the_newest_added_first(client, test_db, extension):
    """最近加入追蹤的排前面。三個的建立順序跟新到舊、舊到新都不一樣：沒有排序時也會紅"""
    for name, days_ago in (("middle", 5), ("newest", 1), ("oldest", 9)):
        test_db.add(Repo(owner="org", name=name, full_name=f"org/{name}", url=f"https://github.com/org/{name}",
                         added_at=utc_now() - timedelta(days=days_ago), updated_at=utc_now()))
    test_db.commit()

    response = client.get(f"/api/export/watchlist.{extension}")
    rows = response.json()["repos"] if extension == "json" else list(
        csv.DictReader(io.StringIO(response.content.decode("utf-8-sig"))))

    assert [r["name"] for r in rows] == ["newest", "middle", "oldest"]


class TestExportMultiRepoCorrectness:
    """多 repo 匯出的結果正確性（不數查詢次數，驗不出是不是批次載入）。"""

    def test_each_repo_gets_its_own_snapshot(self, client, test_db):
        """多個 repo 的快照都匯出正確。"""
        from utils.time import utc_now

        repo_ids = []
        for i in range(5):
            repo = Repo(
                owner=f"org{i}",
                name=f"lib{i}",
                full_name=f"org{i}/lib{i}",
                url=f"https://github.com/org{i}/lib{i}",
                language="Rust",
                added_at=utc_now(),
                updated_at=utc_now(),
            )
            test_db.add(repo)
            test_db.flush()

            snapshot = RepoSnapshot(
                repo_id=repo.id,
                snapshot_date=utc_today(),
                stars=100 * (i + 1),
                forks=10 * (i + 1),
                watchers=5,
                open_issues=3,
                fetched_at=utc_now(),
            )
            test_db.add(snapshot)
            repo_ids.append(repo.id)

        test_db.commit()

        response = client.get("/api/export/watchlist.json")
        assert response.status_code == 200

        data = response.json()
        assert data["total"] == 5

        # 用 owner 對應，不依賴匯出的順序
        by_owner = {r["owner"]: r for r in data["repos"]}
        for i in range(5):
            assert by_owner[f"org{i}"]["stars"] == 100 * (i + 1)

    def test_each_repo_gets_its_own_signals(self, client, test_db):
        """多個 repo、每個多筆訊號都匯出正確。"""
        from utils.time import utc_now

        for i in range(3):
            repo = Repo(
                owner=f"team{i}",
                name=f"app{i}",
                full_name=f"team{i}/app{i}",
                url=f"https://github.com/team{i}/app{i}",
                language="TypeScript",
                added_at=utc_now(),
                updated_at=utc_now(),
            )
            test_db.add(repo)
            test_db.flush()

            signals_data = [
                (SignalType.VELOCITY, 30.0 * (i + 1)),
                (SignalType.STARS_DELTA_7D, 200.0 * (i + 1)),
            ]
            for signal_type, value in signals_data:
                sig = Signal(
                    repo_id=repo.id,
                    signal_type=signal_type,
                    value=value,
                    calculated_at=utc_now(),
                )
                test_db.add(sig)

        test_db.commit()

        response = client.get("/api/export/watchlist.json")
        assert response.status_code == 200

        data = response.json()
        assert data["total"] == 3

        # 用 owner 對應，不依賴匯出的順序
        by_owner = {r["owner"]: r for r in data["repos"]}
        for i in range(3):
            assert by_owner[f"team{i}"]["velocity"] == 30.0 * (i + 1)
            assert by_owner[f"team{i}"]["stars_delta_7d"] == 200.0 * (i + 1)


def test_export_filename_is_readable_cross_origin(client):
    """前端（Tauri 或 Vite）對 sidecar 是跨來源請求：CORS 沒有 expose 的話，fetch 讀不到
    Content-Disposition，存檔對話框就拿不到後端給的檔名。"""
    resp = client.get("/api/export/watchlist.json", headers={"Origin": "http://localhost:1420"})

    assert resp.status_code == 200
    exposed = [h.strip().lower() for h in resp.headers.get("access-control-expose-headers", "").split(",")]
    assert "content-disposition" in exposed


# repo 的說明是 repo 擁有者在 GitHub 上自己填的：開頭是 = + - @、tab、CR、LF 或全形公式字元的字串，試算表打開 CSV 時可能當公式算
# 開頭像公式的說明 → 匯出後的說明
FORMULA_LIKE = [
    ('=HYPERLINK("https://evil.example","click")', '\'=HYPERLINK("https://evil.example","click")'),
    ("+1+1", "'+1+1"),
    ("-2+3", "'-2+3"),
    ("@SUM(1,1)", "'@SUM(1,1)"),
    # tab、CR、LF 開頭：開頭加一次；它們也是分隔字元，被拆成兩格時後面那格也不能以公式開頭，所以後面再加一次
    ("\t=1+1", "'\t'=1+1"),
    ("\r=1+1", "'\r'=1+1"),
    ("\n=1+1", "'\n'=1+1"),
    # 全形的公式字元：部分語系（例如日文）的試算表也當公式
    ("＝1+1", "'＝1+1"),
    ("＋1+1", "'＋1+1"),
    ("－1+1", "'－1+1"),
    ("＠SUM(1;1)", "'＠SUM(1;1)"),
    # 前面隔著空白：有些讀法會先修剪空白，修剪後就是公式
    (" =1+1", "' =1+1"),
    ("\xa0=1+1", "'\xa0=1+1"),
]

# 分號（部分語系的試算表用它分格）、tab、換行之後接公式字元，會開出一格以公式開頭的新儲存格；
# 中間隔著引號或空白也算。輸入 → 匯出後的說明
FORMULA_AFTER_SEPARATOR = [
    ("x;=1+1;", "x;'=1+1;"),
    ("x;=cmd|' /C calc'!A0;", "x;'=cmd|' /C calc'!A0;"),
    ('x; "=1+1', "x;' \"=1+1"),
    ("x\n@SUM(1;1)", "x\n'@SUM(1;1)"),
    ("x\t-2+3", "x\t'-2+3"),
    ("x;＝1+1", "x;'＝1+1"),
    ("x;+1+1", "x;'+1+1"),
    ('x;"=1+1', 'x;\'"=1+1'),
    ("x;＋1", "x;'＋1"),
    ("x;－1", "x;'－1"),
    ("x;＠SUM(1)", "x;'＠SUM(1)"),
    # 每一個都要處理：只處理第一個的話，先放一個誘餌就能繞過
    ("x;=1;=2;", "x;'=1;'=2;"),
]


def _csv_rows(client, path):
    response = client.get(path)
    assert response.status_code == 200
    return list(csv.DictReader(io.StringIO(response.content.decode("utf-8-sig"))))


class TestCsvExportOpensAsUtf8InSpreadsheets:
    """CSV 開頭帶 UTF-8 BOM：Excel 直接打開 CSV 時要看到 BOM 才當成 UTF-8 讀，沒有時中文說明可能變亂碼。"""

    @pytest.mark.parametrize("path, first_column", [
        ("/api/export/watchlist.csv", "full_name"),
        ("/api/export/trends.csv", "rank"),
    ])
    def test_starts_with_one_utf8_bom_followed_by_the_header(self, client, test_db, path, first_column):
        response = client.get(path)

        assert response.status_code == 200
        assert response.content.startswith(codecs.BOM_UTF8 + f"{first_column},".encode())

    @pytest.mark.parametrize("path", ["/api/export/watchlist.json", "/api/export/trends.json"])
    def test_json_has_no_bom(self, client, test_db, path):
        # JSON 不加（RFC 8259：產生 JSON 的一方不可以加 BOM）
        response = client.get(path)

        assert response.status_code == 200
        assert not response.content.startswith(codecs.BOM_UTF8)


class TestCsvExportDoesNotRunFormulas:
    """CSV 匯出把開頭像公式的字串欄加上單引號，讓試算表當成文字；數值欄與 JSON 照原樣。"""

    @pytest.mark.parametrize("description, expected", FORMULA_LIKE)
    def test_watchlist_csv_neutralizes_text_that_starts_like_a_formula(
        self, client, test_db, mock_repo, description, expected
    ):
        mock_repo.description = description
        test_db.commit()

        rows = _csv_rows(client, "/api/export/watchlist.csv")

        assert rows[0]["description"] == expected

    @pytest.mark.parametrize("description, expected", FORMULA_LIKE)
    def test_trends_csv_neutralizes_text_that_starts_like_a_formula(
        self, client, test_db, mock_repo, description, expected
    ):
        mock_repo.description = description
        test_db.add(Signal(
            repo_id=mock_repo.id, signal_type=SignalType.VELOCITY, value=5.0, calculated_at=utc_now(),
        ))
        test_db.commit()

        rows = _csv_rows(client, "/api/export/trends.csv")

        assert rows[0]["description"] == expected

    @pytest.mark.parametrize("path", ["/api/export/watchlist.csv", "/api/export/trends.csv"])
    @pytest.mark.parametrize("description, expected", FORMULA_AFTER_SEPARATOR)
    def test_neutralizes_a_formula_that_starts_after_a_separator_in_the_middle(
        self, client, test_db, mock_repo, path, description, expected
    ):
        mock_repo.description = description
        test_db.add(Signal(
            repo_id=mock_repo.id, signal_type=SignalType.VELOCITY, value=5.0, calculated_at=utc_now(),
        ))
        test_db.commit()

        rows = _csv_rows(client, path)

        assert rows[0]["description"] == expected

    @pytest.mark.parametrize("path", ["/api/export/watchlist.csv", "/api/export/trends.csv"])
    def test_neutralizes_any_text_column_not_only_the_description(self, client, test_db, mock_repo, path):
        # repo 名稱可以用 - 開頭：每個字串欄都要處理，不只說明
        mock_repo.name = "-2-3"
        test_db.add(Signal(
            repo_id=mock_repo.id, signal_type=SignalType.VELOCITY, value=5.0, calculated_at=utc_now(),
        ))
        test_db.commit()

        assert _csv_rows(client, path)[0]["name"] == "'-2-3"

    @pytest.mark.parametrize("path", ["/api/export/watchlist.csv", "/api/export/trends.csv"])
    def test_keeps_plain_text_and_negative_numbers_as_they_are(self, client, test_db, mock_repo, path):
        # 負的增量是數字：加了單引號就變成文字，試算表不能算。只看開頭與分隔字元之後：
        # 字中間的 -、沒接公式字元的分號，以及時間（2026-…）都不動
        mock_repo.description = "A well-known tool; fast - and small"
        test_db.add_all([
            Signal(repo_id=mock_repo.id, signal_type=SignalType.VELOCITY, value=5.0, calculated_at=utc_now()),
            Signal(
                repo_id=mock_repo.id, signal_type=SignalType.STARS_DELTA_7D, value=-12.0, calculated_at=utc_now(),
            ),
        ])
        test_db.commit()

        row = _csv_rows(client, path)[0]

        assert row["description"] == "A well-known tool; fast - and small"
        assert row["stars_delta_7d"] == "-12.0"
        assert row["full_name"] == "testowner/testrepo"
        if "added_at" in row:
            assert row["added_at"][:1].isdigit()

    @pytest.mark.parametrize("path", ["/api/export/watchlist.json", "/api/export/trends.json"])
    def test_json_export_keeps_the_original_text(self, client, test_db, mock_repo, path):
        # JSON 給 StarScope 自己重新匯入：照原樣，不加單引號
        mock_repo.description = "x;" + FORMULA_LIKE[0][0]
        test_db.add(Signal(
            repo_id=mock_repo.id, signal_type=SignalType.VELOCITY, value=5.0, calculated_at=utc_now(),
        ))
        test_db.commit()

        data = json.loads(client.get(path).text)

        assert data["repos"][0]["description"] == "x;" + FORMULA_LIKE[0][0]
