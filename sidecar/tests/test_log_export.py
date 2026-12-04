"""匯出日誌的範圍與 GitHub 帳號：多數 API 請求都寫兩行 log，匯出要涵蓋夠長的時間。"""

import pytest

import routers.app_settings as app_settings
import services.log_export as log_export

# 一行 100 位元組（含換行）：好算截斷點
LINE_BYTES = 100


def _line(n: int) -> str:
    text = f"2026-12-04 10:00:00 | INFO     | starscope.x | 第 {n:05d} 行 "
    return text + "x" * (LINE_BYTES - 1 - len(text.encode("utf-8"))) + "\n"


def _lines(first: int, last: int) -> str:
    return "".join(_line(n) for n in range(first, last + 1))


@pytest.fixture
def log_dir(monkeypatch, tmp_path):
    monkeypatch.setattr(app_settings, "get_app_data_dir", lambda: tmp_path)
    return tmp_path


def _export(client) -> str:
    body = client.get("/api/settings/logs").json()["data"]
    assert body["success"] is True
    logs: str = body["logs"]
    return logs


class TestHowMuchIsExported:
    def test_more_than_the_last_200_lines(self, client, log_dir):
        (log_dir / "starscope.log").write_text(_lines(1, 500), encoding="utf-8")
        assert _export(client) == _lines(1, 500)

    def test_a_long_log_is_cut_at_a_line_start(self, client, log_dir, monkeypatch):
        monkeypatch.setattr(log_export, "RECENT_LOG_MAX_BYTES", 10 * LINE_BYTES + 50)
        (log_dir / "starscope.log").write_text(_lines(1, 30), encoding="utf-8")
        # 截斷處落在第 20 行中間：那一行不完整，不要
        assert _export(client) == _lines(21, 30)

    def test_a_cut_right_at_a_line_start_keeps_that_line(self, client, log_dir, monkeypatch):
        monkeypatch.setattr(log_export, "RECENT_LOG_MAX_BYTES", 10 * LINE_BYTES)
        (log_dir / "starscope.log").write_text(_lines(1, 30), encoding="utf-8")
        assert _export(client) == _lines(21, 30)

    def test_right_after_a_rotation_the_previous_file_fills_up(self, client, log_dir, monkeypatch):
        monkeypatch.setattr(log_export, "RECENT_LOG_MAX_BYTES", 10 * LINE_BYTES + 50)
        (log_dir / "starscope.log.1").write_text(_lines(1, 27), encoding="utf-8")
        (log_dir / "starscope.log").write_text(_lines(28, 30), encoding="utf-8")
        assert _export(client) == _lines(21, 30)

    def test_a_current_file_over_the_limit_does_not_reach_into_the_previous_one(
        self, client, log_dir, monkeypatch
    ):
        # 目前的檔被截斷時，前一個檔的結尾與截出來的開頭中間隔著被丟掉的那段：接上去會像是連續的。
        # 截斷處落在一行很長的 log 裡，丟掉的部分剛好兩行長，用剩的額度補得進前一個檔的兩行
        monkeypatch.setattr(log_export, "RECENT_LOG_MAX_BYTES", 5 * LINE_BYTES)
        long_line = "2026-12-04 10:00:00 | ERROR    | starscope.x | " + "y" * 600 + "\n"
        (log_dir / "starscope.log.1").write_text(_lines(1, 5), encoding="utf-8")
        (log_dir / "starscope.log").write_text(long_line + _lines(6, 8), encoding="utf-8")
        assert _export(client) == _lines(6, 8)

    def test_a_log_exactly_at_the_limit_is_exported_whole(self, client, log_dir, monkeypatch):
        monkeypatch.setattr(log_export, "RECENT_LOG_MAX_BYTES", 30 * LINE_BYTES)
        (log_dir / "starscope.log").write_text(_lines(1, 30), encoding="utf-8")
        assert _export(client) == _lines(1, 30)

    def test_a_last_line_longer_than_the_limit_gives_nothing_rather_than_half_a_line(
        self, client, log_dir, monkeypatch
    ):
        # 寫到一半的那一行還沒有換行
        monkeypatch.setattr(log_export, "RECENT_LOG_MAX_BYTES", 10 * LINE_BYTES)
        (log_dir / "starscope.log").write_text("y" * (30 * LINE_BYTES), encoding="utf-8")
        assert _export(client) == ""

    def test_without_a_previous_file_only_the_current_one(self, client, log_dir, monkeypatch):
        monkeypatch.setattr(log_export, "RECENT_LOG_MAX_BYTES", 10 * LINE_BYTES)
        (log_dir / "starscope.log").write_text(_lines(1, 3), encoding="utf-8")
        assert _export(client) == _lines(1, 3)


class TestGitHubAccount:
    def test_the_account_in_the_connected_line_is_masked(self, client, log_dir):
        # 1.1.1 與更早的版本連結成功時寫的一行
        line = "2026-11-01 09:00:00 | INFO     | services.github_auth | [GitHub 驗證] GitHub 已成功連結，帳號: @octo-cat\n"
        (log_dir / "starscope.log").write_text(line, encoding="utf-8")
        assert _export(client) == line.replace("octo-cat", "***")

    def test_an_account_with_an_underscore_is_masked_whole(self, client, log_dir):
        # 企業管理的帳號（Enterprise Managed Users）是 handle_shortcode
        line = "2026-11-01 09:00:00 | INFO     | services.github_auth | [GitHub 驗證] GitHub 已成功連結，帳號: @octo_acme\n"
        (log_dir / "starscope.log").write_text(line, encoding="utf-8")
        assert _export(client) == line.replace("octo_acme", "***")

    def test_repo_names_are_left_alone(self, client, log_dir):
        # 追蹤自己的 repo 時擁有者就是帳號，但遮了就看不出是哪個 repo 出錯
        line = "2026-11-01 09:00:00 | WARNING  | services.snapshot | [快照] octo-cat/dotfiles 抓取失敗\n"
        (log_dir / "starscope.log").write_text(line, encoding="utf-8")
        assert _export(client) == line
